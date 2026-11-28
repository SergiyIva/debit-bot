import { Bot, type ApiClientOptions } from 'grammy';
import { createTelegramFetch } from '../proxy/telegram-transport.js';

export function createTelegramBot(token: string, proxyUrls?: string) {
  const transport = createTelegramFetch(proxyUrls);
  const bot = new Bot(token, {
    client: {
      // grammY types the Node transport as node-fetch. Bun handles the proxy
      // option and grammY consumes the response through json().
      fetch: transport as unknown as NonNullable<ApiClientOptions['fetch']>,
      timeoutSeconds: 45,
    },
  });
  return { bot, transport };
}
