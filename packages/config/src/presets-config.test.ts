import { describe, expect, it } from 'vitest';
import {
  findTaskPreset,
  MINIMAX_BUILTIN_TASK_PRESETS,
  parseTaskPresetsConfig,
  resolveAvailableTaskPresets,
  shouldSuppressDefaultPtcForModel,
} from './presets-config.js';

describe('presets-config', () => {
  it('exposes all 5 empirically calibrated MiniMax built-in presets when subscribed', () => {
    const presets = resolveAvailableTaskPresets(undefined, { minimaxSubscribed: true });
    expect(presets.map((p) => p.id)).toEqual(['pr', 'coder', 'deep', 'explore', 'fast']);
    expect(presets.find((p) => p.id === 'pr')).toMatchObject({
      mode: 'standard',
      model: 'minimax/DeepSeek-Flash',
      effort: 'high',
      contextLimit: 1_000_000,
      advisor: 'minimax/MiniMax-M4',
      advisorEffort: 'max',
      ptc: false,
    });
    expect(presets.find((p) => p.id === 'coder')).toMatchObject({
      mode: 'coder',
      model: 'minimax/DeepSeek-Flash',
      effort: 'high',
      contextLimit: 1_000_000,
      advisor: 'minimax/MiniMax-M4',
      advisorEffort: 'max',
      ptc: false,
    });
    expect(presets.find((p) => p.id === 'deep')).toMatchObject({
      mode: 'coder',
      model: 'minimax/MiniMax-M4',
      effort: 'max',
      contextLimit: 1_000_000,
      advisor: 'off',
      ptc: false,
    });
    expect(presets.find((p) => p.id === 'fast')).toMatchObject({
      mode: 'standard',
      model: 'minimax/DeepSeek-Flash',
      effort: 'low',
      contextLimit: 400_000,
      advisor: 'off',
      ptc: true,
    });
    expect(presets.find((p) => p.id === 'explore')).toMatchObject({
      mode: 'mini',
      model: 'minimax/DeepSeek-Flash',
      effort: 'high',
      contextLimit: 1_000_000,
      advisor: 'off',
      ptc: false,
    });
  });

  it('hides built-in MiniMax presets when not subscribed, while keeping user custom presets', () => {
    const parsed = parseTaskPresetsConfig({
      'my-codex': {
        label: 'Codex Deep',
        mode: 'coder',
        model: 'openai-codex/gpt-6.3-astra',
        effort: 'high',
        advisor: 'off',
        ptc: false,
      },
    });
    const withoutSub = resolveAvailableTaskPresets(parsed, { minimaxSubscribed: false });
    expect(withoutSub.map((p) => p.id)).toEqual(['my-codex']);
    expect(withoutSub[0]).toMatchObject({
      id: 'my-codex',
      label: 'Codex Deep',
      mode: 'coder',
      model: 'openai-codex/gpt-6.3-astra',
      source: 'user',
    });

    const withSub = resolveAvailableTaskPresets(parsed, { minimaxSubscribed: true });
    expect(withSub.map((p) => p.id)).toEqual([
      ...MINIMAX_BUILTIN_TASK_PRESETS.map((p) => p.id),
      'my-codex',
    ]);
  });

  it('supports disabling and overriding built-in presets from config.yaml', () => {
    const parsed = parseTaskPresetsConfig({
      smartPtcDefault: false,
      cacheBreakConfirm: false,
      fast: { enabled: false },
      pr: { effort: 'medium', contextLimit: '400k', advisorEffort: 'medium', ptc: false },
    });
    expect(parsed.smartPtcDefault).toBe(false);
    expect(parsed.cacheBreakConfirm).toBe(false);
    const presets = resolveAvailableTaskPresets(parsed, { minimaxSubscribed: true });
    expect(presets.map((p) => p.id)).toEqual(['pr', 'coder', 'deep', 'explore']);
    expect(findTaskPreset('PR', parsed, { minimaxSubscribed: true })).toMatchObject({
      id: 'pr',
      effort: 'medium',
      contextLimit: 400_000,
      advisorEffort: 'medium',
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
