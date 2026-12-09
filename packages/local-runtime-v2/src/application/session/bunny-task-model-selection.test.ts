import { describe, expect, it, vi } from 'vitest';

import type { LocalRuntimeConfig } from '../../service/model-system/index.js';
import {
  bunnyTaskModel,
  resolveBunnyTaskModelOverride,
} from './bunny-task-model-selection.js';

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

  it('falls back cleanly to the saved task model when the requested override model is unavailable', async () => {
    const config = createConfig();
    const logger = createLogger();
    const resolver = bunnyTaskModel(
      {
        taskModelState: vi.fn(async () => ({
          stored: true,
          model: { providerId: 'custom_provider:work', modelId: 'fast-model', effort: 'low' },
        })),
      },
      { modelConfig: () => config },
      logger,
      () => undefined,
    );

    const selected = await resolver('bunny', {
      providerId: 'custom_provider:work',
      modelId: 'disabled-model',
    });

    expect(selected).toEqual({
      providerId: 'custom_provider:work',
      modelId: 'fast-model',
      thinking: { effort: 'low' },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'bunny_task_model_override_unavailable',
        requested: 'custom_provider:work/disabled-model',
      }),
      expect.any(String),
    );
  });

  it('drops an unsupported per-task effort override and keeps the validated model with default effort', () => {
    const config = createConfig();
    const logger = createLogger();

    const override = resolveBunnyTaskModelOverride(
      config,
      {
        providerId: 'custom_provider:work',
        modelId: 'fast-model',
        thinking: { effort: 'max' },
      },
      logger,
    );

    expect(override).toEqual({
      providerId: 'custom_provider:work',
      modelId: 'fast-model',
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'bunny_task_effort_override_unsupported',
        effort: 'max',
      }),
      expect.any(String),
    );
  });

  it('applies an effort-only override onto the saved Bunny task model when supported', async () => {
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
      thinking: { effort: 'low' },
    });

    expect(selected).toEqual({
      providerId: 'custom_provider:work',
      modelId: 'fast-model',
      thinking: { effort: 'low' },
    });
  });
});
