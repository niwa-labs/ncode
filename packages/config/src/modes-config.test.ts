import { describe, expect, it } from 'vitest';
import {
  findTaskMode,
  MINIMAX_BUILTIN_TASK_MODES,
  parseTaskModesConfig,
  resolveAvailableTaskModes,
  shouldSuppressDefaultPtcForModel,
} from './modes-config.js';

describe('modes-config', () => {
  it('exposes all 5 empirically calibrated MiniMax built-in modes when subscribed', () => {
    const modes = resolveAvailableTaskModes(undefined, { minimaxSubscribed: true });
    expect(modes.map((m) => m.id)).toEqual(['default', 'build', 'deep', 'explore', 'fast']);
    expect(modes.find((m) => m.id === 'default')).toMatchObject({
      label: 'Default',
      prompt: 'full',
      model: 'minimax/DeepSeek-Flash',
      effort: 'xhigh',
      contextLimit: 1_000_000,
      advisor: 'minimax/MiniMax-M4',
      advisorEffort: 'max',
      ptc: false,
    });
    expect(modes.find((m) => m.id === 'build')).toMatchObject({
      label: 'Build',
      prompt: 'core',
      model: 'minimax/DeepSeek-Flash',
      effort: 'xhigh',
      contextLimit: 400_000,
      advisor: 'minimax/MiniMax-M4',
      advisorEffort: 'max',
      ptc: false,
    });
    expect(modes.find((m) => m.id === 'deep')).toMatchObject({
      label: 'Deep',
      prompt: 'core',
      model: 'minimax/DeepSeek-Flash',
      effort: 'max',
      contextLimit: 1_000_000,
      advisor: 'minimax/MiniMax-M4',
      advisorEffort: 'max',
      advisorMode: 'verify',
      ptc: false,
    });
    expect(modes.find((m) => m.id === 'explore')).toMatchObject({
      label: 'Explore',
      prompt: 'mini',
      model: 'minimax/DeepSeek-Flash',
      effort: 'high',
      contextLimit: 400_000,
      advisor: 'off',
      ptc: false,
    });
    expect(modes.find((m) => m.id === 'fast')).toMatchObject({
      label: 'Fast',
      prompt: 'mini',
      model: 'minimax/DeepSeek-Flash',
      effort: 'low',
      contextLimit: 400_000,
      advisor: 'off',
      ptc: true,
    });
  });

  it('hides built-in MiniMax modes when not subscribed, while keeping user custom modes', () => {
    const parsed = parseTaskModesConfig({
      'my-codex': {
        label: 'Codex Deep',
        prompt: 'core',
        model: 'openai-codex/gpt-6.3-astra',
        effort: 'high',
        advisor: 'off',
        ptc: false,
      },
    });
    const withoutSub = resolveAvailableTaskModes(parsed, { minimaxSubscribed: false });
    expect(withoutSub.map((m) => m.id)).toEqual(['my-codex']);
    expect(withoutSub[0]).toMatchObject({
      id: 'my-codex',
      label: 'Codex Deep',
      prompt: 'core',
      model: 'openai-codex/gpt-6.3-astra',
      source: 'user',
    });

    const withSub = resolveAvailableTaskModes(parsed, { minimaxSubscribed: true });
    expect(withSub.map((m) => m.id)).toEqual([
      ...MINIMAX_BUILTIN_TASK_MODES.map((m) => m.id),
      'my-codex',
    ]);
  });

  it('supports disabling and overriding built-in modes from config.yaml', () => {
    const parsed = parseTaskModesConfig({
      smartPtcDefault: false,
      cacheBreakConfirm: false,
      fast: { enabled: false },
      default: {
        effort: 'medium',
        contextLimit: '400k',
        advisorEffort: 'medium',
        advisorMode: 'verify',
        ptc: false,
      },
    });
    expect(parsed.smartPtcDefault).toBe(false);
    expect(parsed.cacheBreakConfirm).toBe(false);
    const modes = resolveAvailableTaskModes(parsed, { minimaxSubscribed: true });
    expect(modes.map((m) => m.id)).toEqual(['default', 'build', 'deep', 'explore']);
    expect(findTaskMode('DEFAULT', parsed, { minimaxSubscribed: true })).toMatchObject({
      id: 'default',
      effort: 'medium',
      contextLimit: 400_000,
      advisorEffort: 'medium',
      advisorMode: 'verify',
    });
  });

  it('ignores legacy mode/prompt tier names in custom mode definitions', () => {
    const parsed = parseTaskModesConfig({
      legacy: {
        mode: 'coder',
        prompt: 'standard',
        model: 'openai-codex/gpt-5',
      },
    });
    const resolved = resolveAvailableTaskModes(parsed, { minimaxSubscribed: false });
    expect(resolved[0]).toMatchObject({
      id: 'legacy',
      prompt: 'full',
      model: 'openai-codex/gpt-5',
    });
  });

  it('suppresses default PTC only for minimax/DeepSeek-Flash at high/xhigh/max/default effort', () => {
    expect(
      shouldSuppressDefaultPtcForModel({
        providerId: 'minimax',
        modelId: 'DeepSeek-Flash',
        effort: 'high',
      }),
    ).toBe(true);
    expect(
      shouldSuppressDefaultPtcForModel({
        providerId: 'minimax',
        modelId: 'DeepSeek-Flash',
        effort: undefined,
      }),
    ).toBe(true);
    expect(
      shouldSuppressDefaultPtcForModel({
        providerId: 'minimax',
        modelId: 'DeepSeek-Flash',
        effort: 'low',
      }),
    ).toBe(false);
    expect(
      shouldSuppressDefaultPtcForModel({
        providerId: 'minimax',
        modelId: 'DeepSeek-Flash',
        effort: 'medium',
      }),
    ).toBe(false);
    expect(
      shouldSuppressDefaultPtcForModel({
        providerId: 'minimax',
        modelId: 'MiniMax-M4',
        effort: 'high',
      }),
    ).toBe(false);
    expect(
      shouldSuppressDefaultPtcForModel({
        providerId: 'custom-ds',
        modelId: 'DeepSeek-Flash',
        effort: 'high',
      }),
    ).toBe(false);
    expect(
      shouldSuppressDefaultPtcForModel({
        providerId: 'minimax',
        modelId: 'DeepSeek-Flash',
        effort: 'high',
        smartPtcDefault: false,
      }),
    ).toBe(false);
  });
});
