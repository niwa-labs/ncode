import { parseRequestMediaConfig } from '@mavis/config';
import { describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({
  options: undefined as Record<string, unknown> | undefined,
}));

vi.mock('../../service/browser-use/index.js', () => ({
  initializeBrowserUseService: (options: Record<string, unknown>) => {
    captured.options = options;
    return {
      admitQuestionnaireRequest: vi.fn(),
      close: vi.fn(),
    };
  },
}));

import { createRuntimeBrowserUseComposition } from './runtime-browser-use-composition.js';

describe('createRuntimeBrowserUseComposition', () => {
  it('falls back to default parseRequestMediaConfig limits when configBuilder.config() throws', () => {
    captured.options = undefined;
    const composition = createRuntimeBrowserUseComposition({
      compatibility: {
        agentHost: {
          preparation: {
            configBuilder: {
              config: () => {
                throw new Error('config unavailable');
              },
            },
          },
        },
        generatedAssets: {
          registerGeneratedAsset: vi.fn(),
        },
        questionnaires: {
          bindRequestAdmission: vi.fn(),
        },
      },
    });

    const getImageEncoding = captured.options?.['getImageEncoding'] as () => {
      maxWidth: number;
      maxHeight: number;
      maxBase64Bytes: number;
    };
    const defaults = parseRequestMediaConfig(undefined).image;
    expect(getImageEncoding()).toEqual({
      maxWidth: defaults.max_width,
      maxHeight: defaults.max_height,
      maxBase64Bytes: defaults.max_base64_bytes,
    });
    composition.close();
  });

  it('preserves Ncode default-on browserUseTooling and explicit requestMedia encoding', () => {
    captured.options = undefined;
    const composition = createRuntimeBrowserUseComposition({
      compatibility: {
        agentHost: {
          preparation: {
            configBuilder: {
              config: () => ({
                beta: {},
                requestMedia: {
                  image: {
                    max_width: 1024,
                    max_height: 768,
                    max_base64_bytes: 512_000,
                  },
                },
              }),
            },
          },
        },
        generatedAssets: {
          registerGeneratedAsset: vi.fn(),
        },
        questionnaires: {
          bindRequestAdmission: vi.fn(),
        },
      },
    });

    const readConfig = captured.options?.['readConfig'] as () => {
      browserUseToolingEnabled?: boolean;
    };
    const getImageEncoding = captured.options?.['getImageEncoding'] as () => {
      maxWidth: number;
      maxHeight: number;
      maxBase64Bytes: number;
    };
    expect(readConfig().browserUseToolingEnabled).toBe(true);
    expect(getImageEncoding()).toEqual({
      maxWidth: 1024,
      maxHeight: 768,
      maxBase64Bytes: 512_000,
    });
    composition.close();
  });
});
