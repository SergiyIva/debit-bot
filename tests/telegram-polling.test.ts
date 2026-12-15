import { expect, spyOn, test } from 'bun:test';
import type { AppConfigService } from '../src/config/app-config.service.js';
import type { ExpensesService } from '../src/expenses/expenses.service.js';
import { TelegramService } from '../src/telegram/telegram.service.js';

test('continues long polling and replies after Telegram returns 409', async () => {
  const reply = Promise.withResolvers<{ chat_id: number; text: string }>();
  const offsets: number[] = [];
  const ok = (result: unknown) => Response.json({ ok: true, result });
  const user = { id: 1, is_bot: false, first_name: 'Test user' };
  const chat = { id: 1, type: 'private', first_name: 'Test user' };
  const update = {
    update_id: 40,
    message: {
      message_id: 1,
      date: 1,
      from: user,
      chat,
      text: '/start',
      entities: [{ type: 'bot_command', offset: 0, length: 6 }],
    },
  };

  let webhookDeletes = 0;
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const method = new URL(String(input)).pathname.split('/').at(-1);
    const payload = JSON.parse(String(init?.body ?? '{}'));
    if (method === 'getMe') {
      return ok({ id: 2, is_bot: true, first_name: 'Test bot', username: 'test_bot' });
    }
    if (method === 'deleteWebhook') {
      webhookDeletes++;
      return ok(true);
    }
    if (method === 'sendMessage') {
      reply.resolve(payload);
      return ok({ message_id: 2, date: 1, chat, text: payload.text });
    }
    if (method !== 'getUpdates') throw new Error(`Unexpected Telegram method ${method}`);
    if (!payload.timeout) return ok([]); // Final offset confirmation during shutdown.

    offsets.push(payload.offset);
    if (offsets.length === 1) return ok([]);
    if (offsets.length === 2) {
      return Response.json({ ok: false, error_code: 409, description: 'Conflict' }, { status: 409 });
    }
    if (offsets.length === 3) return ok([update]);
    return new Promise<Response>((_, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) reject(signal.reason);
      else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });

  const service = new TelegramService(
    { telegramBotToken: '2:test', allowedUserIds: [user.id] } as AppConfigService,
    {} as ExpensesService,
  );
  try {
    await service.onApplicationBootstrap();
    expect(await reply.promise).toEqual({ chat_id: chat.id, text: expect.stringContaining('Привет!') });
    expect(offsets.slice(0, 3)).toEqual([1, 1, 1]);
    expect(webhookDeletes).toBe(1);
  } finally {
    await service.onModuleDestroy();
    fetch.mockRestore();
  }
}, 10_000);
