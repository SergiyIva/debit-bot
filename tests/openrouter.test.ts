import { afterEach, beforeEach, expect, spyOn, test, type Mock } from 'bun:test';
import { ConfigService } from '@nestjs/config';
import { AppConfigService } from '../src/config/app-config.service.js';
import type { Env } from '../src/config/env.schema.js';
import { AUTO_FLASH_LITE_MODEL, FlashLiteModels } from '../src/llm/flash-lite-models.js';
import { OpenrouterService } from '../src/llm/openrouter.service.js';

const newest = 'google/gemini-3.10-flash-lite';
const previous = 'google/gemini-3.9-flash-lite';
const fallback = 'google/gemini-3.5-flash-lite';

function model(id: string, inputs = ['text', 'image', 'audio'], parameters = ['response_format']) {
  return { id, architecture: { input_modalities: inputs }, supported_parameters: parameters };
}

function service(modelId: string): OpenrouterService {
  const config = new ConfigService<Env, true>({
    OPENROUTER_MODEL: modelId,
    OPENROUTER_API_KEY: 'test-key',
    TZ: 'UTC',
  });
  config.skipProcessEnv = true;
  return new OpenrouterService(new AppConfigService(config));
}

let fetchMock: Mock<typeof fetch>;

beforeEach(() => {
  fetchMock = spyOn(globalThis, 'fetch');
});

afterEach(() => {
  fetchMock.mockRestore();
});

test('shares the catalog lookup and ranks compatible stable versions numerically', async () => {
  fetchMock.mockImplementation(async () => Response.json({
    data: [
      model(previous),
      model(newest),
      model('google/gemini-4-flash-lite-preview'),
      model('google/gemini-4-flash-lite:batch'),
      model('google/gemini-4-flash-lite-image'),
      model('google/gemini-4-flash'),
      model('google/gemini-4.1-flash-lite', ['text', 'image']),
      model('google/gemini-4.2-flash-lite', ['text', 'image', 'audio'], []),
    ],
  }));
  const resolver = new FlashLiteModels(fetch, 'test-key');

  const results = await Promise.all([resolver.candidates(), resolver.candidates()]);
  expect(results).toEqual([[newest, previous], [newest, previous]]);
  expect(await resolver.candidates()).toEqual([newest, previous]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test('starts with a stable fallback when the catalog is unavailable', async () => {
  fetchMock.mockImplementation(async () => new Response(null, { status: 503 }));
  const resolver = new FlashLiteModels(fetch, 'test-key');

  expect(await resolver.candidates()).toEqual([fallback]);
  expect(await resolver.candidates()).toEqual([fallback]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test('retries a missing automatic model once with the next compatible version', async () => {
  const posted: string[] = [];
  fetchMock.mockImplementation(async (url, init) => {
    if (String(url).endsWith('/models/user')) {
      expect(init?.headers).toEqual({ Authorization: 'Bearer test-key' });
      return Response.json({ data: [model(newest), model(previous)] });
    }
    const body = JSON.parse(String(init?.body));
    posted.push(body.model);
    if (body.model === newest) return new Response(null, { status: 404 });
    return Response.json({ choices: [{ message: {
      content: '{"date":null,"amount":250,"purpose":"Кофе","comment":null}',
    } }] });
  });
  const llm = service(AUTO_FLASH_LITE_MODEL);
  const input = { kind: 'text', text: 'Кофе 250' } as const;

  expect(await llm.extractExpense(input)).toMatchObject({ amount: 250, purpose: 'Кофе' });
  expect(await llm.extractExpense(input)).toMatchObject({ amount: 250, purpose: 'Кофе' });
  expect(posted).toEqual([newest, previous, previous]);
});

test('leaves a pinned model on the original single-request path', async () => {
  fetchMock.mockImplementation(async (_url, init) => {
    expect(JSON.parse(String(init?.body)).model).toBe(fallback);
    return new Response('missing model', { status: 404 });
  });

  await expect(service(fallback).extractExpense({ kind: 'text', text: 'Кофе 250' }))
    .rejects.toThrow('OpenRouter error 404');
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
