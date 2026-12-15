import { describe, expect, it, vi } from 'vitest';
import { MINIMAX_BUILTIN_TASK_PRESETS } from '@mavis/config';
import { formatPresetSpec, TuiPresetPicker, type PresetApplyTarget } from './picker.js';

function stripAnsi(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/\u001b\[[0-9;]*m/g, '');
}

describe('TuiPresetPicker', () => {
  it('applies immediately on welcome screen without mid-session confirmation', () => {
    const onApply = vi.fn();
    const onClose = vi.fn();
    const picker = new TuiPresetPicker({
      presets: MINIMAX_BUILTIN_TASK_PRESETS,
      hasConversationTurns: false,
      minimaxSubscribed: true,
      onApply,
      onClose,
    });

    const rendered = stripAnsi(picker.render(96).join('\n'));
    expect(rendered).toContain('Task Presets');
    expect(rendered).toContain('PR (balanced)');
    expect(rendered).toContain('Coder (lean + tests)');
    expect(rendered).toContain('Deep (M4 max solo)');
    expect(rendered).toContain('Explore (repo audit)');
    expect(rendered).toContain('Fast (routine + PTC)');
    expect(rendered).toContain('1M');
    expect(rendered).toContain('400K');
    // Only the focused preset expands its description below the list without duplicating the full route on wide screens.
    expect(rendered).toContain('Full tools, skills & MCP');
    expect(rendered).toContain('id pr · PTC off');
    expect(rendered).not.toContain('mode standard · model');
    expect(rendered).not.toContain('Focused coding prompt');

    // Narrow terminals wrap the spec and keep full route metadata in the detail block.
    const narrow = stripAnsi(picker.render(48).join('\n'));
    expect(narrow).toContain('mode standard');
    expect(narrow).toContain('id pr');

    // Moving focus moves the detail block to the newly focused preset.
    picker.handleInput('\u001b[B');
    const refocused = stripAnsi(picker.render(96).join('\n'));
    expect(refocused).toContain('Focused coding prompt');
    expect(refocused).not.toContain('Full tools, skills & MCP');
    picker.handleInput('\u001b[A');

    // Move to second item (`coder`) and confirm.
    picker.handleInput('\u001b[B');
    picker.handleInput('\r');

    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply.mock.calls[0]?.[0]?.id).toBe('coder');
    expect(onApply.mock.calls[0]?.[1]).toBe('current');
  });

  it('requires explicit confirmation with 2 choices mid-session and defaults to fresh session', () => {
    const applied: Array<{ id: string; target: PresetApplyTarget }> = [];
    const picker = new TuiPresetPicker({
      presets: MINIMAX_BUILTIN_TASK_PRESETS,
      activePresetId: 'pr',
      hasConversationTurns: true,
      minimaxSubscribed: true,
      describeCacheImpact: () => 'model (MiniMax-M4 → DeepSeek-Flash), mode (standard → coder)',
      onApply: (preset, target) => applied.push({ id: preset.id, target }),
      onClose: vi.fn(),
    });

    // Move to `coder` and press Enter -> opens confirmation frame.
    picker.handleInput('\u001b[B');
    picker.handleInput('\r');
    expect(applied).toHaveLength(0);

    const confirmFrame = stripAnsi(picker.render(100).join('\n'));
    expect(confirmFrame).toContain('Switch preset → coder');
    expect(confirmFrame).toContain('resets KV prompt cache');
    expect(confirmFrame).toContain('Start fresh session with this preset (recommended)');
    expect(confirmFrame).toContain('Apply to current session (model & advisor only)');

    // Esc backs out to the preset list instead of closing or applying.
    picker.handleInput('\u001b');
    expect(stripAnsi(picker.render(100).join('\n'))).toContain('Task Presets');
    expect(applied).toHaveLength(0);

    // Confirm default option (`new-session`).
    picker.handleInput('\r');
    picker.handleInput('\r');
    expect(applied).toEqual([{ id: 'coder', target: 'new-session' }]);

    // Confirm second option (`current`).
    picker.handleInput('\r');
    picker.handleInput('\u001b[B');
    picker.handleInput('\r');
    expect(applied).toEqual([
      { id: 'coder', target: 'new-session' },
      { id: 'coder', target: 'current' },
    ]);
  });

  it('closes directly on Esc when opened in direct mid-session confirmation mode', () => {
    const onClose = vi.fn();
    const picker = new TuiPresetPicker({
      presets: MINIMAX_BUILTIN_TASK_PRESETS,
      hasConversationTurns: true,
      minimaxSubscribed: true,
      initialConfirmPreset: MINIMAX_BUILTIN_TASK_PRESETS[2],
      onApply: vi.fn(),
      onClose,
    });

    expect(stripAnsi(picker.render(96).join('\n'))).toContain('Switch preset → deep');
    picker.handleInput('\u001b');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows MiniMax subscription and config.yaml guidance when no presets are available', () => {
    const onClose = vi.fn();
    const picker = new TuiPresetPicker({
      presets: [],
      hasConversationTurns: false,
      minimaxSubscribed: false,
      onApply: vi.fn(),
      onClose,
    });

    const rendered = stripAnsi(picker.render(96).join('\n'));
    expect(rendered).toContain('MiniMax subscription');
    expect(rendered).toContain('config.yaml');
    picker.handleInput('\u001b');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('formats concise preset spec strings', () => {
    expect(formatPresetSpec(MINIMAX_BUILTIN_TASK_PRESETS[0]!)).toBe(
      'standard · DeepSeek-Flash high (1M) + adv MiniMax-M4 max · PTC off',
    );
    expect(formatPresetSpec(MINIMAX_BUILTIN_TASK_PRESETS[2]!)).toBe(
      'coder · MiniMax-M4 max (1M) solo · PTC off',
    );
    expect(formatPresetSpec(MINIMAX_BUILTIN_TASK_PRESETS[4]!)).toBe(
      'standard · DeepSeek-Flash low (400K) solo · PTC on',
    );
  });
});
