import { describe, expect, it, vi } from 'vitest';
import { MINIMAX_BUILTIN_TASK_MODES, type TaskModeDefinition } from '@mavis/config';
import { formatModeSpec, TuiModePicker } from './picker.js';

function stripAnsi(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/\u001b\[[0-9;]*m/g, '');
}

describe('TuiModePicker', () => {
  it('renders aligned columns, header, extras, and applies immediately on welcome screen', () => {
    const onApply = vi.fn();
    const onClose = vi.fn();
    const picker = new TuiModePicker({
      modes: MINIMAX_BUILTIN_TASK_MODES,
      activeModeId: 'default',
      hasConversationTurns: false,
      minimaxSubscribed: true,
      onApply,
      onClose,
    });

    const lines = picker.render(96).map(stripAnsi);
    const rendered = lines.join('\n');
    expect(rendered).toContain('Modes');
    expect(rendered).toMatch(/MODE\s+PROMPT\s+MODEL\s+CTX\s+EXTRAS/u);
    expect(rendered).toContain('Default');
    expect(rendered).toContain('Build');
    expect(rendered).toContain('Deep');
    expect(rendered).toContain('Explore');
    expect(rendered).toContain('Fast');
    expect(rendered).toContain('1M');
    expect(rendered).toContain('400K');
    expect(rendered).toContain('+ adv M4 max');
    expect(rendered).toContain('PTC');

    // Verify all 5 rows align PROMPT, MODEL, CTX, and EXTRAS columns to the exact header column indices.
    const headerLine = lines.find((line) => line.includes('MODE') && line.includes('EXTRAS'))!;
    const promptCol = headerLine.indexOf('PROMPT');
    const modelCol = headerLine.indexOf('MODEL');
    const ctxCol = headerLine.indexOf('CTX');
    const extrasCol = headerLine.indexOf('EXTRAS');
    expect(promptCol).toBeGreaterThan(0);
    expect(modelCol).toBeGreaterThan(promptCol);
    expect(ctxCol).toBeGreaterThan(modelCol);
    expect(extrasCol).toBeGreaterThan(ctxCol);

    for (const [label, prompt, modelPrefix, ctx, extras] of [
      ['Default', 'full', 'DeepSeek-Flash xhigh', '1M', '+ adv M4 max'],
      ['Build', 'core', 'DeepSeek-Flash xhigh', '400K', '+ adv M4 max'],
      ['Deep', 'core', 'DeepSeek-Flash max', '1M', '+ adv M4 max ◈verify'],
      ['Explore', 'mini', 'DeepSeek-Flash high', '400K', '—'],
      ['Fast', 'mini', 'DeepSeek-Flash low', '400K', 'PTC'],
    ] as const) {
      const row = lines.find((line) => line.includes(label) && line.includes(modelPrefix))!;
      expect(row).toBeDefined();
      expect(row.slice(promptCol).startsWith(prompt)).toBe(true);
      expect(row.slice(modelCol).startsWith(modelPrefix)).toBe(true);
      expect(row.slice(ctxCol).startsWith(ctx)).toBe(true);
      expect(row.slice(extrasCol).startsWith(extras)).toBe(true);
    }

    // Only the focused mode expands its description below the table without duplicating the full route on wide screens.
    expect(rendered).toContain('Full tools, skills & MCP');
    expect(rendered).toContain('id default · PTC off');
    expect(rendered).not.toContain('prompt full · model');
    expect(rendered).not.toContain('Focused coding prompt');

    // Narrow terminals fall back cleanly and keep full route metadata in the detail block.
    const narrow = stripAnsi(picker.render(48).join('\n'));
    expect(narrow).toContain('prompt full');
    expect(narrow).toContain('id default');

    // Moving focus moves the detail block to the newly focused mode (`build`).
    picker.handleInput('\u001b[B');
    const refocused = stripAnsi(picker.render(96).join('\n'));
    expect(refocused).toContain('Focused coding prompt');
    expect(refocused).not.toContain('Full tools, skills & MCP');
    picker.handleInput('\u001b[A');

    // Move to second item (`build`) and confirm.
    picker.handleInput('\u001b[B');
    picker.handleInput('\r');

    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply.mock.calls[0]?.[0]?.id).toBe('build');
  });

  it('renders custom modes with both advisor and PTC cleanly aligned', () => {
    const customMode: TaskModeDefinition = {
      id: 'hybrid',
      label: 'Hybrid',
      description: 'Custom hybrid mode with both advisor and PTC.',
      prompt: 'core',
      model: 'openai-codex/gpt-5',
      effort: 'high',
      contextLimit: 512_000,
      advisor: 'anthropic/claude-opus-4-6',
      advisorEffort: 'max',
      ptc: true,
      source: 'user',
    };
    const picker = new TuiModePicker({
      modes: [...MINIMAX_BUILTIN_TASK_MODES, customMode],
      hasConversationTurns: false,
      minimaxSubscribed: true,
      onApply: vi.fn(),
      onClose: vi.fn(),
    });
    const rendered = stripAnsi(picker.render(120).join('\n'));
    expect(rendered).toContain('+ adv claude-opus-4-6 max · PTC');
  });

  it('asks a simple yes/no cache-reset confirmation mid-session and defaults to switching', () => {
    const applied: string[] = [];
    const onClose = vi.fn();
    const picker = new TuiModePicker({
      modes: MINIMAX_BUILTIN_TASK_MODES,
      activeModeId: 'default',
      hasConversationTurns: true,
      minimaxSubscribed: true,
      onApply: (mode) => applied.push(mode.id),
      onClose,
    });

    // Move to `build` and press Enter -> opens concise confirmation frame.
    picker.handleInput('\u001b[B');
    picker.handleInput('\r');
    expect(applied).toHaveLength(0);

    const confirmFrame = stripAnsi(picker.render(100).join('\n'));
    expect(confirmFrame).toContain('Switch mode → build');
    expect(confirmFrame).toContain('Switching to Build resets the prompt cache on the next turn.');
    expect(confirmFrame).toContain('› Yes, switch to Build');
    expect(confirmFrame).toContain('No, keep current');
    expect(confirmFrame).not.toContain('Start fresh session');
    expect(confirmFrame).not.toContain('Changes:');
    expect(confirmFrame).not.toContain('wait for next new session');

    // Esc backs out to the modes table instead of closing or applying.
    picker.handleInput('\u001b');
    expect(stripAnsi(picker.render(100).join('\n'))).toContain('Modes');
    expect(applied).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();

    // Selecting "No, keep current" closes the picker without switching.
    picker.handleInput('\r');
    picker.handleInput('\u001b[B');
    picker.handleInput('\r');
    expect(applied).toHaveLength(0);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Default option (`Yes, switch to Build`) applies immediately on Enter.
    picker.handleInput('\r');
    picker.handleInput('\r');
    expect(applied).toEqual(['build']);
  });

  it('closes directly on Esc when opened in direct mid-session confirmation mode', () => {
    const onClose = vi.fn();
    const picker = new TuiModePicker({
      modes: MINIMAX_BUILTIN_TASK_MODES,
      hasConversationTurns: true,
      minimaxSubscribed: true,
      initialConfirmMode: MINIMAX_BUILTIN_TASK_MODES[2],
      onApply: vi.fn(),
      onClose,
    });

    expect(stripAnsi(picker.render(96).join('\n'))).toContain('Switch mode → deep');
    picker.handleInput('\u001b');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows MiniMax subscription and config.yaml guidance when no modes are available', () => {
    const onClose = vi.fn();
    const picker = new TuiModePicker({
      modes: [],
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

  it('formats concise mode spec strings', () => {
    expect(formatModeSpec(MINIMAX_BUILTIN_TASK_MODES[0]!)).toBe(
      'full · DeepSeek-Flash xhigh (1M) + adv MiniMax-M4 max · PTC off',
    );
    expect(formatModeSpec(MINIMAX_BUILTIN_TASK_MODES[2]!)).toBe(
      'core · DeepSeek-Flash max (1M) + adv MiniMax-M4 max + verify · PTC off',
    );
    expect(formatModeSpec(MINIMAX_BUILTIN_TASK_MODES[4]!)).toBe(
      'mini · DeepSeek-Flash low (400K) solo · PTC on',
    );
  });
});
