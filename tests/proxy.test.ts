import { expect, test } from 'bun:test';
import { createProxyFetch } from '../src/proxy/proxy.js';

const proxies = JSON.stringify(['http://first.example', 'http://second.example', 'http://third.example']);
type Init = Parameters<typeof fetch>[1];

test('reads try every proxy and reuse the working connection', async () => {
  const attempts: string[] = [];
  const request = createProxyFetch(proxies, Object.assign(async (_url: unknown, init?: Init) => {
    attempts.push(String(init?.proxy));
    if (init?.proxy === 'http://first.example/') throw new Error('offline');
    if (init?.proxy === 'http://second.example/') return new Response(null, { status: 407 });
    return new Response('ok');
  }, { preconnect: fetch.preconnect }));
  await request('https://api.example/');
  await request('https://api.example/');
  expect(attempts).toEqual(['http://first.example/', 'http://second.example/', 'http://third.example/', 'http://third.example/']);
});

test('writes test unavailable proxies before sending and are never replayed after an ambiguous error', async () => {
  const attempts: string[] = [];
  const request = createProxyFetch(proxies, Object.assign(async (_url: unknown, init?: Init) => {
    attempts.push(init?.method + ' ' + init?.proxy);
    if (init?.proxy === 'http://first.example/' || init?.method === 'POST') throw new Error('offline');
    return new Response(null, { status: 404 });
  }, { preconnect: fetch.preconnect }));
  await expect(request('https://api.example/append', { method: 'POST', body: 'row' })).rejects.toThrow('Proxied request failed');
  expect(attempts).toEqual(['HEAD http://first.example/', 'HEAD http://second.example/', 'POST http://second.example/']);
});
