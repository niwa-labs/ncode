import { describe, expect, it, vi } from 'vitest';

import type { LocalRuntimeConfig } from '../../service/model-system/index.js';
import { bunnyDispatchModelOverride, bunnyTaskModel } from './bunny-task-model-selection.js';
import { listLocalRuntimeModels } from '../../service/model-system/index.js';

function createConfig(): LocalRuntimeConfig {
  return {
    dataDir: '/tmp/ncode-test',
    defaultModel: 'custom_provider:work/fast-model',
    provider: {},
    custom_provider: {
      work: {
        name: 'Work',
        options: { baseURL: 'https://api.example.com/v1', apiKey: 'test-key' },
        models: {
          'fast-model': {
            name: 'Fast Model',
            enabled: true,
            thinking: { effortOptions: ['low', 'medium', 'high'] },
          },
          'deep-model': {
            name: 'Deep Model',
            enabled: true,
            thinking: { effortOptions: ['medium', 'high', 'max'] },
          },
          'disabled-model': {
            name: 'Disabled Model',
            enabled: false,
          },
        },
      },
    },
  };
}

function createLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
}

describe('bunny-task-model-selection per-task model/effort overrides', () => {
  it('resolves a valid per-task model and effort override against the active catalog', async () => {
    const config = createConfig();
    const logger = createLogger();
    const resolver = bunnyTaskModel(
      {
        taskModelState: vi.fn(async () => ({
          stored: true,
          model: { providerId: 'custom_provider:work', modelId: 'fast-model' },
        })),
      },
      { modelConfig: () => config },
      logger,
      () => undefined,
    );

    const selected = await resolver('bunny', {
      providerId: 'custom_provider:work',
      modelId: 'deep-model',
      thinking: { effort: 'medium' },
    });

    expect(selected).toEqual({
      providerId: 'custom_provider:work',
      modelId: 'deep-model',
      thinking: { effort: 'medium' },
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  function createOverride(
    config: LocalRuntimeConfig,
    logger: ReturnType<typeof createLogger>,
    model = { providerId: 'custom_provider:work', modelId: 'fast-model' },
  ) {
    return bunnyDispatchModelOverride({
      taskModel: bunnyTaskModel(
        { taskModelState: vi.fn(async () => ({ stored: true, model })) },
        { modelConfig: () => config },
        logger,
        () => undefined,
      ),
      listModels: async () => listLocalRuntimeModels(config, undefined),
      modelConfig: () => config,
      logger,
    });
  }

  it('refuses an unavailable override model instead of dispatching on another one', async () => {
    const override = createOverride(createConfig(), createLogger());

    await expect(
      override('bunny', { model: 'custom_provider:work/disabled-model' }),
    ).rejects.toThrow('disabled-model');
  });

  it('refuses an unsupported effort override and names the supported ones', async () => {
    const override = createOverride(createConfig(), createLogger());

    await expect(
      override('bunny', { model: 'custom_provider:work/fast-model', effort: 'max' }),
    ).rejects.toThrow('low、medium、high');
  });

  it('applies an effort-only override onto the saved Bunny task model when supported', async () => {
    const override = createOverride(createConfig(), createLogger());

    await expect(override('bunny', { effort: 'low' })).resolves.toEqual({
      providerId: 'custom_provider:work',
      modelId: 'fast-model',
      thinking: { effort: 'low' },
    });
  });
});
