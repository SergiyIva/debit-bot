import { setTimeout as delay } from 'node:timers/promises';
import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { Bot, type Context, GrammyError, HttpError } from 'grammy';
import { AppConfigService } from '../config/app-config.service.js';
import { ExpensesService } from '../expenses/expenses.service.js';
import type { RawExpenseInput } from '../llm/expense.schema.js';
import { createTelegramBot } from './telegram-bot.factory.js';

const INITIAL_POLL_RETRY_SECONDS = 5;
const MAX_POLL_RETRY_SECONDS = 60;

@Injectable()
export class TelegramService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(TelegramService.name);
  private readonly bot: Bot;
  private readonly transport: ReturnType<typeof createTelegramBot>['transport'];
  private readonly pollingShutdown = new AbortController();

  constructor(
    private readonly config: AppConfigService,
    private readonly expenses: ExpensesService,
  ) {
    const proxyUrls = this.config.telegramProxyUrls;
    const { bot, transport } = createTelegramBot(this.config.telegramBotToken, proxyUrls);
    this.bot = bot;
    this.transport = transport;
    if (proxyUrls) this.logger.log('Telegram proxy routing enabled');
  }

  async onApplicationBootstrap(): Promise<void> {
    this.registerMiddlewares();
    this.registerHandlers();
    this.bot.catch((err) => {
      const ctx = err.ctx;
      const e = err.error;
      if (e instanceof GrammyError) {
        this.logger.error(
          `Telegram API error in update ${ctx.update.update_id}: ${e.description}`,
        );
      } else if (e instanceof HttpError) {
        this.logger.error(`Telegram HTTP error: ${e.message}`);
      } else {
        this.logger.error(`Unexpected bot error: ${(e as Error).message}`);
      }
    });

    let pollingReady = false;
    this.bot.api.config.use(async (call, method, payload, signal) => {
      if (method !== 'getUpdates' || !signal) return call(method, payload, signal);

      // grammY treats 409 as terminal. Retry the poll with the same offset.
      let result = await call(method, payload, signal);
      let retrySeconds = INITIAL_POLL_RETRY_SECONDS;
      while (!result.ok && result.error_code === 409 && !signal.aborted) {
        this.logger.warn(`Telegram polling conflict (409), retrying in ${retrySeconds}s`);
        await delay(retrySeconds * 1000, undefined, { signal: this.pollingShutdown.signal });
        retrySeconds = Math.min(retrySeconds * 2, MAX_POLL_RETRY_SECONDS);
        result = await call(method, payload, signal);
      }

      if (result.ok) {
        if (!pollingReady) this.logger.log('Telegram long polling confirmed');
        else if (retrySeconds > INITIAL_POLL_RETRY_SECONDS) this.logger.log('Telegram long polling recovered');
        pollingReady = true;
      }
      return result;
    });

    // Start long polling without awaiting (start() resolves only on bot.stop()).
    void this.bot.start({
      onStart: (info) => this.logger.log(`Telegram bot @${info.username} started`),
    }).catch((error: unknown) => {
      const reason = error instanceof GrammyError ? ` (Telegram ${error.error_code})` : '';
      this.logger.error(`Telegram polling stopped unexpectedly${reason}`);
    });
  }

  async onModuleDestroy(): Promise<void> {
    this.pollingShutdown.abort();
    await this.bot.stop();
    this.logger.log('Telegram bot stopped');
  }

  private registerMiddlewares(): void {
    const allowed = this.config.allowedUserIds;
    if (allowed.length > 0) {
      const allowedSet = new Set(allowed);
      this.bot.use(async (ctx, next) => {
        const userId = ctx.from?.id;
        if (!userId || !allowedSet.has(userId)) {
          this.logger.warn(`Rejected update from user ${userId ?? 'unknown'}`);
          return;
        }
        await next();
      });
    }
  }

  private registerHandlers(): void {
    this.bot.command('start', (ctx) =>
      ctx.reply(
        'Привет! Пришли мне трату текстом, голосом или фото чека — я запишу её в таблицу.',
      ),
    );

    this.bot.on('message:text', async (ctx) => {
      // Skip commands
      if (ctx.message.text.startsWith('/')) return;
      await this.handle(ctx, { kind: 'text', text: ctx.message.text });
    });

    this.bot.on('message:voice', async (ctx) => {
      const file = await ctx.getFile();
      const buffer = await this.downloadFile(file.file_path);
      await this.handle(ctx, {
        kind: 'audio',
        buffer,
        mime: ctx.message.voice.mime_type ?? 'audio/ogg',
        format: 'ogg',
        caption: ctx.message.caption,
      });
    });

    this.bot.on('message:audio', async (ctx) => {
      const file = await ctx.getFile();
      const buffer = await this.downloadFile(file.file_path);
      const mime = ctx.message.audio.mime_type ?? 'audio/mpeg';
      await this.handle(ctx, {
        kind: 'audio',
        buffer,
        mime,
        format: this.detectAudioFormat(mime),
        caption: ctx.message.caption,
      });
    });

    this.bot.on('message:photo', async (ctx) => {
      const file = await ctx.getFile();
      const buffer = await this.downloadFile(file.file_path);
      await this.handle(ctx, {
        kind: 'image',
        buffer,
        mime: 'image/jpeg',
        caption: ctx.message.caption,
      });
    });
  }

  private async handle(ctx: Context, input: RawExpenseInput): Promise<void> {
    await ctx.replyWithChatAction('typing').catch(() => undefined);
    const result = await this.expenses.process(input);

    if (!result.ok) {
      await ctx.reply(`⚠️ ${result.reason}`);
      return;
    }

    const { date, purpose, amount, comment } = result.expense;
    const lines = [
      '✅ Записал:',
      `• Дата: ${date}`,
      `• Назначение: ${purpose}`,
      `• Сумма: ${amount}`,
    ];
    if (comment) {
      lines.push(`• Комментарий: ${comment}`);
    }
    await ctx.reply(lines.join('\n'));
  }

  private async downloadFile(filePath: string | undefined): Promise<Buffer> {
    if (!filePath) throw new Error('Telegram did not provide a file path');
    const path = filePath.split('/').map(encodeURIComponent).join('/');
    const url = `https://api.telegram.org/file/bot${this.bot.token}/${path}`;
    const response = await this.transport(url, { signal: AbortSignal.timeout(45_000) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Telegram file download failed (HTTP ${response.status})`);
    }
    return Buffer.from(await response.arrayBuffer());
  }

  private detectAudioFormat(mime: string): string {
    if (mime.includes('ogg')) return 'ogg';
    if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3';
    if (mime.includes('wav')) return 'wav';
    if (mime.includes('webm')) return 'webm';
    if (mime.includes('m4a') || mime.includes('mp4')) return 'm4a';
    return 'ogg';
  }
}
