import { describe, expect, it, vi } from 'vitest';
import type { TuiModel } from '../../../runtime/port.js';
import { TuiModelPicker } from './picker.js';

const MODELS: readonly TuiModel[] = [
  {
    providerId: 'minimax',
    modelId: 'DeepSeek-Flash',
    displayName: 'DeepSeek-Flash',
    selected: true,
    effortOptions: ['low', 'medium', 'high'],
    defaultEffort: 'high',
    contextLimit: 400_000,
    contextWindowOptions: [400_000, 1_000_000],
  },
  {
    providerId: 'minimax',
    modelId: 'MiniMax-M4',
    displayName: 'MiniMax-M4',
    selected: false,
    effortOptions: ['low', 'medium', 'high', 'max'],
    defaultEffort: 'high',
    contextLimit: 400_000,
    contextWindowOptions: [400_000, 1_000_000],
  },
];

describe('TuiModelPicker KV-cache break confirmation', () => {
  it('arms a warning banner on first Enter when cache-breaking parameters change, and confirms on second Enter', () => {
    const onSelectModel = vi.fn();
    const onCancel = vi.fn();
    const picker = new TuiModelPicker(
      MODELS,
      onSelectModel,
      onCancel,
      {
        describeCacheBreak: (candidate, effort) =>
          candidate.modelId === 'DeepSeek-Flash' && effort === 'low'
            ? 'effort high → low'
            : undefined,
      },
      'high',
    );

    // Switch effort high -> low (left arrow cycles high -> medium -> low)
    picker.handleInput('\x1b[D');
    picker.handleInput('\x1b[D');

    // First Enter arms confirmation instead of applying immediately.
    picker.handleInput('\r');
    expect(onSelectModel).not.toHaveBeenCalled();
    const renderedArmed = picker.renderViewport(100, 24).join('\n');
    expect(renderedArmed).toContain('Cache reset (effort high → low)');

    // Second Enter confirms and applies.
    picker.handleInput('\r');
    expect(onSelectModel).toHaveBeenCalledTimes(1);
    expect(onSelectModel.mock.calls[0]?.[1]).toBe('low');
  });

  it('disarms confirmation on Esc without closing the picker', () => {
    const onSelectModel = vi.fn();
    const onCancel = vi.fn();
    const picker = new TuiModelPicker(
      MODELS,
      onSelectModel,
      onCancel,
      {
        describeCacheBreak: () => 'model',
      },
      'high',
    );

    // First Enter arms confirmation.
    picker.handleInput('\r');
    expect(onSelectModel).not.toHaveBeenCalled();

    // Esc disarms confirmation rather than closing picker.
    picker.handleInput('\x1b');
    expect(onCancel).not.toHaveBeenCalled();
    expect(picker.renderViewport(100, 24).join('\n')).not.toContain('Cache reset');

    // Next Esc closes picker cleanly.
    picker.handleInput('\x1b');
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('applies immediately without confirmation when describeCacheBreak returns undefined', () => {
    const onSelectModel = vi.fn();
    const picker = new TuiModelPicker(
      MODELS,
      onSelectModel,
      vi.fn(),
      {
        describeCacheBreak: () => undefined,
      },
      'high',
    );

    picker.handleInput('\r');
    expect(onSelectModel).toHaveBeenCalledTimes(1);
  });
});
