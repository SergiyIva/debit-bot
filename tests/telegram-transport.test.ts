import { expect, test } from 'bun:test';
import { createTelegramFetch } from '../src/proxy/telegram-transport.js';

test('rotates a failing Telegram proxy without replaying the send', async () => {
  const attempts: Array<{ url: string; proxy: RequestInit['proxy']; redirect: RequestRedirect | undefined }> = [];
  const request = (async (url: string | URL, init?: RequestInit) => {
    attempts.push({ url: String(url), proxy: init?.proxy, redirect: init?.redirect });
    if (attempts.length === 1) throw new Error('http://user:secret@proxy1.example');
    return new Response('ok');
  }) as typeof fetch;
  const transport = createTelegramFetch('["http://user:secret@proxy1.example","http://proxy2.example"]', request);
  const send = 'https://api.telegram.org/bot123:token/sendMessage';
  const file = 'https://api.telegram.org/file/bot123:token/photos/file.jpg';

  await expect(transport(send)).rejects.toThrow(/^Telegram request failed$/);
  expect(attempts).toHaveLength(1);
  expect((await transport(file)).ok).toBe(true);
  expect(attempts).toEqual([
    { url: send, proxy: 'http://user:secret@proxy1.example/', redirect: 'error' },
    { url: file, proxy: 'http://proxy2.example/', redirect: 'error' },
  ]);
});

test('rejects non-Telegram requests and invalid proxy settings', async () => {
  expect(() => createTelegramFetch('socks5://user:secret@proxy.example'))
    .toThrow(/^Invalid Telegram proxy configuration$/);
  await expect(createTelegramFetch()('https://api.telegram.org.example/bot123:token/getMe'))
    .rejects.toThrow(/^Unexpected Telegram origin$/);
});
