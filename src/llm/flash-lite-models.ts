import { Logger } from '@nestjs/common';
import { z } from 'zod';

export const AUTO_FLASH_LITE_MODEL = 'auto:google/gemini-flash-lite';
const FALLBACK_MODEL = 'google/gemini-3.5-flash-lite';
const CATALOG_URL = 'https://openrouter.ai/api/v1/models/user';
const CATALOG_TTL_MS = 60 * 60 * 1000;
const RETRY_DELAY_MS = 5 * 60 * 1000;
const STABLE_FLASH_LITE = /^google\/gemini-\d+(?:\.\d+)*-flash-lite$/;
const REQUIRED_INPUTS = ['text', 'image', 'audio'];
const catalogSchema = z.object({
  data: z.array(z.object({
    id: z.string(),
    architecture: z.object({ input_modalities: z.array(z.string()).nullish() }).nullish(),
    supported_parameters: z.array(z.string()).nullish(),
  })),
});

export class FlashLiteModels {
  private readonly logger = new Logger(FlashLiteModels.name);
  private models = [FALLBACK_MODEL];
  private refreshAt = 0;
  private pendingRefresh?: Promise<void>;

  constructor(
    private readonly request: typeof fetch,
    private readonly apiKey: string,
  ) {}

  async candidates(): Promise<readonly string[]> {
    if (Date.now() >= this.refreshAt) {
      this.pendingRefresh ??= this.refresh().finally(() => {
        this.pendingRefresh = undefined;
      });
      await this.pendingRefresh;
    }
    return this.models;
  }

  unavailable(model: string): void {
    if (!this.models.includes(model)) return;
    if (this.models.length > 1) {
      this.models = this.models.filter((candidate) => candidate !== model);
    }
    this.refreshAt = Math.min(this.refreshAt, Date.now() + RETRY_DELAY_MS);
  }

  private async refresh(): Promise<void> {
    try {
      const response = await this.request(CATALOG_URL, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`OpenRouter catalog returned HTTP ${response.status}`);
      }

      const catalog = catalogSchema.parse(await response.json());
      const compatible = catalog.data
        .filter(({ id, architecture, supported_parameters }) =>
          STABLE_FLASH_LITE.test(id)
          && REQUIRED_INPUTS.every((input) => architecture?.input_modalities?.includes(input))
          && supported_parameters?.includes('response_format'),
        )
        .map(({ id }) => id);
      if (!compatible.length) throw new Error('No compatible Flash-Lite models');

      this.models = [...new Set(compatible)]
        .sort((left, right) => right.localeCompare(left, 'en', { numeric: true }));
      this.refreshAt = Date.now() + CATALOG_TTL_MS;
    } catch {
      this.logger.warn(`Could not refresh the Flash-Lite catalog, using ${this.models[0]}`);
      this.refreshAt = Date.now() + RETRY_DELAY_MS;
    }
  }
}
