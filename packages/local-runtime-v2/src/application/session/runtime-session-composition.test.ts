import { coordinatorMayUseMinimaxAccount, recordSessionMinimaxServices } from '@mavis/config';
import { describe, expect, it, vi } from 'vitest';

import { SAFETY_SCENE } from '../../service/content-safety/index.js';
import type { LocalRuntimeConfig } from '../../service/model-system/index.js';
import { createCoordinatorAccess, withinCoordinatorAccess } from './bunny-memory-composition.js';
import {
  createConfigFieldSafetyReviewPort,
  isUnmanagedDefaultModel,
} from './runtime-session-composition.js';

function makeConfig(overrides: Partial<LocalRuntimeConfig> = {}): LocalRuntimeConfig {
  return {
    dataDir: '/tmp/runtime-session-composition-test',
    provider: {},
    ...overrides,
  };
}

describe('isUnmanagedDefaultModel and createConfigFieldSafetyReviewPort', () => {
  it('treats minimax_api, minimax_api_key, and enabled third-party custom_provider as unmanaged', () => {
    expect(
      isUnmanagedDefaultModel(
        makeConfig({
          defaultModel: 'minimax_api/MiniMax-M2.7',
        }),
      ),
    ).toBe(true);

    expect(
      isUnmanagedDefaultModel(
        makeConfig({
          defaultModel: 'minimax/MiniMax-M3',
          minimaxModelSource: 'minimax_api_key',
          provider: {
            minimax: {
              options: { authMode: 'managed-login' },
              models: { 'MiniMax-M3': {} },
            },
          },
        }),
      ),
    ).toBe(true);

    expect(
      isUnmanagedDefaultModel(
        makeConfig({
          defaultModel: 'custom_provider:work/claude-sonnet',
          custom_provider: {
            work: {
              options: { baseURL: 'https://api.example.invalid/v1' },
              models: { 'claude-sonnet': {} },
            },
          },
        }),
      ),
    ).toBe(true);

    expect(
      isUnmanagedDefaultModel(
        makeConfig({
          defaultModel: 'custom_provider:minimax-legacy-2/proxy-model',
          custom_provider: {
            'minimax-legacy-2': {
              options: { baseURL: 'https://proxy.example.invalid/v1' },
              models: { 'proxy-model': {} },
            },
          },
        }),
      ),
    ).toBe(true);
  });

  it('retains managed review for managed minimax login, managed legacy aliases, disabled custom providers, and missing defaults', () => {
    expect(isUnmanagedDefaultModel(makeConfig())).toBe(false);

    expect(
      isUnmanagedDefaultModel(
        makeConfig({
          defaultModel: 'minimax/MiniMax-M3',
          provider: {
            minimax: {
              options: {
                authMode: 'managed-login',
                baseURL: 'https://agent.minimax.io/mavis/api/v1/llm/v1',
              },
              models: { 'MiniMax-M3': {} },
            },
          },
        }),
      ),
    ).toBe(false);

    expect(
      isUnmanagedDefaultModel(
        makeConfig({
          defaultModel: 'custom_provider:minimax-legacy/MiniMax-M2.7',
          custom_provider: {
            'minimax-legacy': {
              options: { baseURL: 'https://agent.minimax.cn/mavis/api/v1/llm/v1' },
              models: { 'MiniMax-M2.7': {} },
            },
          },
        }),
      ),
    ).toBe(false);

    expect(
      isUnmanagedDefaultModel(
        makeConfig({
          defaultModel: 'minimax-legacy/MiniMax-M2.7',
        }),
      ),
    ).toBe(false);

    expect(
      isUnmanagedDefaultModel(
        makeConfig({
          defaultModel: 'custom_provider:work/claude-sonnet',
          custom_provider: {
            work: {
              enabled: false,
              options: { baseURL: 'https://api.example.invalid/v1' },
              models: { 'claude-sonnet': {} },
            },
          },
        }),
      ),
    ).toBe(false);
  });

  it('skips downstream safety review when active default model is unmanaged and delegates when managed', async () => {
    let activeConfig = makeConfig({
      defaultModel: 'custom_provider:byok/model-a',
      custom_provider: {
        byok: {
          options: { baseURL: 'https://api.example.invalid/v1' },
          models: { 'model-a': {} },
        },
      },
    });
    const review = vi.fn(async () => ({ pass: false as const, errorKind: 'rejected' as const }));
    const port = createConfigFieldSafetyReviewPort(() => activeConfig, { review });

    await expect(port.review('custom text', SAFETY_SCENE.BunnyItemName)).resolves.toEqual({
      pass: true,
    });
    expect(review).not.toHaveBeenCalled();

    activeConfig = makeConfig({
      defaultModel: 'minimax/MiniMax-M3',
      provider: {
        minimax: {
          options: { authMode: 'managed-login' },
          models: { 'MiniMax-M3': {} },
        },
      },
    });

    await expect(port.review('managed text', SAFETY_SCENE.BunnyItemName)).resolves.toEqual({
      pass: false,
      errorKind: 'rejected',
    });
    expect(review).toHaveBeenCalledTimes(1);
    expect(review).toHaveBeenCalledWith('managed text', SAFETY_SCENE.BunnyItemName);
  });

  it('passes text of a coordinator on a custom model without sending it to a review', async () => {
    const config = makeConfig({
      defaultModel: 'minimax/MiniMax-M3',
      provider: {
        minimax: { options: { authMode: 'managed-login' }, models: { 'MiniMax-M3': {} } },
      },
    });
    const review = vi.fn(async () => ({ pass: false as const, errorKind: 'rejected' as const }));
    const ports = [
      createConfigFieldSafetyReviewPort(() => config, { review }),
      withinCoordinatorAccess({ review }, async () => coordinatorMayUseMinimaxAccount(config)),
    ];
    recordSessionMinimaxServices('root', { account: false, matrix: false }, true);
    for (const port of ports) {
      await expect(port.review('text', SAFETY_SCENE.BunnyItemName)).resolves.toEqual({ pass: true });
    }
    expect(review).not.toHaveBeenCalled();
    recordSessionMinimaxServices('root', { account: true, matrix: true }, true);
    for (const port of ports) await port.review('text', SAFETY_SCENE.BunnyItemName);
    expect(review).toHaveBeenCalledTimes(2);
  });

  it('lets the saved model of a restored coordinator decide before its first Turn', async () => {
    const access = (id: string, model: string | null) =>
      createCoordinatorAccess({
        config: () => makeConfig({ defaultModel: 'minimax/MiniMax-M3' }),
        mainSessionId: () => id,
        savedModel: async () => model,
      })();
    await expect(access('unknown', null)).resolves.toBe(true);
    await expect(access('restored', 'minimax/MiniMax-M3')).resolves.toBe(true);
    await expect(access('restored-custom', 'custom_provider:own/m')).resolves.toBe(false);
    recordSessionMinimaxServices('restored-custom', { account: true, matrix: true }, true);
    await expect(access('restored-custom', 'custom_provider:own/m')).resolves.toBe(true);
  });
});
