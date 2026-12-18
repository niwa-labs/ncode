import { describe, expect, it, vi } from 'vitest';
import {
  formatAutoCompactSummary,
  isDefaultAutoCompactSettings,
  resolveAutoCompactSettingsFromSources,
  toAutoCompactStrategyPatch,
  toCompactionConfigWriteInput,
  TuiAutoCompactPanel,
  type TuiAutoCompactPanelOptions,
  type TuiAutoCompactSettings,
} from '../../../../../src/tui/features/settings/autocompact-panel.js';
import { createTuiCommandCatalog } from '../../../../../src/tui/commands/catalog.js';
import { stripAnsi } from '../../../../../src/tui/rendering/text.js';
import { tuiChalk, tuiColors } from '../../../../../src/tui/theme/runtime.js';

function createPanel(overrides: Partial<TuiAutoCompactPanelOptions> = {}) {
  const options = {
    initial: { mode: 'background' } as TuiAutoCompactSettings,
    contextWindowTokens: 400_000,
    save: vi.fn(async () => undefined),
    onClose: vi.fn(),
    requestRender: vi.fn(),
    ...overrides,
  } satisfies TuiAutoCompactPanelOptions;
  return { panel: new TuiAutoCompactPanel(options), options };
}

describe('TuiAutoCompactPanel', () => {
  it('renders adaptive defaults, compaction policy controls, and the Before ↓ After compression diagram', () => {
    const { panel } = createPanel();
    const out = stripAnsi(panel.renderViewport(104, 26).join('\n'));
    expect(out).toContain('Auto-Compaction');
    expect(out).toContain('Adaptive defaults');
    expect(out).toContain('● Adaptive (bg + swap)');
    expect(out).toContain('65%');
    expect(out).toContain('260k/400k');
    expect(out).toContain('80%');
    expect(out).toContain('320k/400k');
    expect(out).toContain('80k reserve');
    expect(out).toContain('Keep recent tail');
    expect(out).toContain('20k');
    expect(out).toContain('Preserve user msgs');
    expect(out).toContain('● On');
    expect(out).not.toContain('Summary prompt');
    expect(out).toContain('Already using adaptive defaults');
    expect(out).toContain('Before');
    expect(out).toContain('After');
    expect(out).toContain('instant 0ms swap');
    expect(out).toContain('keeps 80k raw tail (20k + 60k bg)');
    expect(out).toContain('+bg runway');
    expect(out).toContain('user msgs');
    expect(out).not.toContain('Preview');

    // Switching to Swap only immediately removes the +bg runway and shows only 20k raw tail kept.
    panel.handleInput('2');
    const swapOut = stripAnsi(panel.renderViewport(104, 26).join('\n'));
    expect(swapOut).toContain('blocking pause');
    expect(swapOut).toContain('keeps only 20k raw tail');
    expect(swapOut).not.toContain('+bg runway');

    // Toggling Preserve user msgs Off drops user msgs from the legend.
    panel.handleInput('\x1b[B'); // blocking
    panel.handleInput('\x1b[B'); // keepRecent
    panel.handleInput('\x1b[B'); // retainUsers
    panel.handleInput(' ');
    const noUsersOut = stripAnsi(panel.renderViewport(104, 26).join('\n'));
    expect(noUsersOut).not.toContain('■ user msgs');
  });

  it('clears custom back to adaptive/default when dialed back to the default value', () => {
    const { panel } = createPanel();
    // Focus Background start -> 65 -> 66 (custom) -> 65 (adaptive)
    panel.handleInput('\x1b[B');
    panel.handleInput('\x1b[C');
    expect(panel.currentSettings().backgroundPercent).toBe(66);
    expect(stripAnsi(panel.renderViewport(104, 20).join('\n'))).toContain('66%');
    expect(stripAnsi(panel.renderViewport(104, 20).join('\n'))).toContain('custom');

    panel.handleInput('\x1b[D');
    expect(panel.currentSettings().backgroundPercent).toBeUndefined();
    const bgBack = stripAnsi(panel.renderViewport(104, 20).join('\n'));
    expect(bgBack).toContain('Already using adaptive defaults');
    expect(bgBack).not.toContain('custom');

    // Focus Auto-swap limit -> 80 -> 78 (custom) -> 80 (adaptive)
    panel.handleInput('\x1b[B');
    panel.handleInput('\x1b[D');
    panel.handleInput('\x1b[D');
    expect(panel.currentSettings().blockingPercent).toBe(78);
    panel.handleInput('\x1b[C');
    panel.handleInput('\x1b[C');
    expect(panel.currentSettings().blockingPercent).toBeUndefined();

    // Focus Keep recent tail -> 20k -> 24k (custom) -> 20k (default)
    panel.handleInput('\x1b[B');
    panel.handleInput('\x1b[C');
    expect(panel.currentSettings().keepRecentTokens).toBe(24_000);
    panel.handleInput('\x1b[D');
    expect(panel.currentSettings().keepRecentTokens).toBeUndefined();
    expect(isDefaultAutoCompactSettings(panel.currentSettings())).toBe(true);
  });

  it('adjusts thresholds, recent tail, user retention, and prompt shape, and resets via the in-dialog button', async () => {
    const { panel, options } = createPanel();
    // Background start: 65 - 5 - 2 = 58%
    panel.handleInput('\x1b[B');
    panel.handleInput('[');
    panel.handleInput('\x1b[D');
    panel.handleInput('\x1b[D');
    // Auto-swap limit: 80 - 5 = 75%
    panel.handleInput('\x1b[B');
    panel.handleInput('[');
    // Keep recent tail: 20k + 12k = 32k
    panel.handleInput('\x1b[B');
    panel.handleInput(']');
    // Preserve user msgs: toggle Off
    panel.handleInput('\x1b[B');
    panel.handleInput(' ');

    expect(panel.currentSettings()).toEqual({
      mode: 'background',
      backgroundPercent: 58,
      blockingPercent: 75,
      keepRecentTokens: 32_000,
      retainUserMessages: false,
    });

    // Move focus to the Reset button row and press Enter -> resets draft without saving/closing!
    panel.handleInput('\x1b[B');
    const onReset = stripAnsi(panel.renderViewport(104, 20).join('\n'));
    expect(onReset).toContain('[ ↺ Reset all to adaptive defaults ]');
    expect(onReset).toContain('Enter reset');

    panel.handleInput('\r');
    expect(options.save).not.toHaveBeenCalled();
    expect(options.onClose).not.toHaveBeenCalled();
    expect(panel.currentSettings()).toEqual({ mode: 'background' });

    // Re-customize swap below bg+3 to verify minimum gap enforcement, then save.
    panel.handleInput('\x1b[B'); // bg
    panel.handleInput('['); // 65 -> 60
    panel.handleInput('\x1b[B'); // swap
    for (let i = 0; i < 5; i += 1) panel.handleInput('['); // 80 -> 55, nudges bg to 52
    expect(panel.currentSettings().blockingPercent).toBe(55);
    expect(panel.currentSettings().backgroundPercent).toBe(52);

    panel.handleInput('\r');
    await vi.waitFor(() => expect(options.onClose).toHaveBeenCalledOnce());
    expect(options.save).toHaveBeenCalledWith({
      mode: 'background',
      backgroundPercent: 52,
      blockingPercent: 55,
    });
  });

  it('clamps Background start at the 40% runway admission floor so it never falls into fresh-cut fallback', () => {
    const { panel } = createPanel({ contextWindowTokens: 1_000_000 });
    // 1M default: bg 74%, swap 80% -> floor is ceil(80 * 0.6) = 48%
    panel.handleInput('\x1b[B'); // focus Background start
    for (let i = 0; i < 20; i += 1) panel.handleInput('[');
    expect(panel.currentSettings().backgroundPercent).toBe(48);
    const out = stripAnsi(panel.renderViewport(104, 26).join('\n'));
    expect(out).toContain('48%');
    expect(out).toContain('instant 0ms swap');
    expect(out).not.toContain('runway >40%');

    // Raising Auto-swap limit from 80% to 85% nudges Background start up to ceil(85 * 0.6) = 51%.
    panel.handleInput('\x1b[B'); // focus Auto-swap limit
    panel.handleInput(']'); // 80 -> 85
    expect(panel.currentSettings().blockingPercent).toBe(85);
    expect(panel.currentSettings().backgroundPercent).toBe(51);
  });

  it('renders Off mode in red with an explicit agent-stop warning while keeping manual options editable', async () => {
    const prevLevel = tuiChalk.level;
    tuiChalk.level = 3;
    try {
      const { panel, options } = createPanel();
      panel.handleInput('3');
      expect(panel.currentSettings().mode).toBe('off');
      const raw = panel.renderViewport(104, 20).join('\n');
      const out = stripAnsi(raw);
      expect(out).toContain('● Off');
      expect(out).toContain('Off · stops at limit');
      expect(out).toContain('Auto-compaction is OFF');
      expect(out).toContain('STOP with an overflow error');
      expect(out).toContain('disabled');
      // Error red ANSI color is emitted on header/pill/warning
      const errRed = tuiChalk.bold.hex(tuiColors.error)('● Off');
      expect(raw).toContain(errRed);

      // Down skips disabled Background/Swap and lands directly on Keep recent tail
      panel.handleInput('\x1b[B');
      panel.handleInput('\x1b[C');
      expect(panel.currentSettings().keepRecentTokens).toBe(24_000);

      // Ctrl+R resets everything back to adaptive defaults
      panel.handleInput('\x12');
      expect(panel.currentSettings()).toEqual({ mode: 'background' });

      // Unchanged from initial -> Enter closes without saving
      panel.handleInput('\r');
      expect(options.save).not.toHaveBeenCalled();
      expect(options.onClose).toHaveBeenCalledOnce();
    } finally {
      tuiChalk.level = prevLevel;
    }
  });

  it('cancels without saving on Esc and stays open to retry when save rejects', async () => {
    const first = createPanel();
    first.panel.handleInput(' ');
    first.panel.handleInput('\x1b');
    expect(first.options.save).not.toHaveBeenCalled();
    expect(first.options.onClose).toHaveBeenCalledOnce();

    const save = vi
      .fn()
      .mockRejectedValueOnce(new Error('Disk full'))
      .mockResolvedValueOnce(undefined);
    const second = createPanel({ save });
    second.panel.handleInput('3');
    second.panel.handleInput('\r');
    await vi.waitFor(() =>
      expect(stripAnsi(second.panel.renderViewport(104, 20).join('\n'))).toContain('Disk full'),
    );
    expect(second.options.onClose).not.toHaveBeenCalled();

    second.panel.handleInput('\r');
    await vi.waitFor(() => expect(second.options.onClose).toHaveBeenCalledOnce());
    expect(save).toHaveBeenCalledTimes(2);
  });
});

describe('auto-compaction helpers and /autocompact catalog entry', () => {
  it('maps all settings to strategy patches, config writes, and summaries accurately', () => {
    expect(
      toAutoCompactStrategyPatch(
        {
          mode: 'background',
          backgroundPercent: 72,
          blockingPercent: 90,
          keepRecentTokens: 32_000,
          retainUserMessages: false,
          requestShape: 'isolated',
        },
        'off',
      ),
    ).toEqual({
      workerCompaction: 'wire_verbatim',
      proactiveCompaction: true,
      compactionBackgroundPercent: 72,
      compactionBlockingPercent: 90,
      compactionKeepRecentTokens: 32_000,
      compactionRetainUserMessages: false,
      compactionRequestShape: 'isolated',
    });

    expect(toAutoCompactStrategyPatch({ mode: 'off' })).toEqual({
      workerCompaction: 'off',
      proactiveCompaction: false,
      compactionBackgroundPercent: null,
      compactionBlockingPercent: null,
      compactionKeepRecentTokens: null,
      compactionRetainUserMessages: null,
      compactionRequestShape: null,
    });

    expect(toCompactionConfigWriteInput({ mode: 'background' })).toEqual({
      autoCompact: undefined,
      proactive: undefined,
      backgroundPercent: undefined,
      blockingPercent: undefined,
      keepRecentTokens: undefined,
      retainUserMessages: undefined,
      requestShape: undefined,
    });

    expect(
      resolveAutoCompactSettingsFromSources({
        sessionStrategy: {
          proactiveCompaction: false,
          compactionBlockingPercent: 86,
          compactionKeepRecentTokens: 32_000,
          compactionRetainUserMessages: false,
          compactionRequestShape: 'isolated',
        },
        configDefaults: { mode: 'background', backgroundPercent: 70, blockingPercent: 92 },
      }),
    ).toEqual({
      mode: 'blocking',
      backgroundPercent: 70,
      blockingPercent: 86,
      keepRecentTokens: 32_000,
      retainUserMessages: false,
      requestShape: 'isolated',
    });

    expect(formatAutoCompactSummary({ mode: 'background' }, 400_000)).toContain('65% → Swap 80%');
    expect(formatAutoCompactSummary({ mode: 'off' }, 400_000)).toContain('stops at context limit');
  });

  it('registers /autocompact without argument completions so Tab+Enter opens the settings dialog directly', () => {
    const catalog = createTuiCommandCatalog([], { autocompact: () => undefined });
    const entry = catalog.commands.find((cmd) => cmd.name === 'autocompact');
    expect(entry).toBeDefined();
    expect(entry?.aliases).toContain('auto-compact');
    expect(entry?.submitOnEnter).toBeUndefined();
    expect(entry?.getArgumentCompletions).toBeUndefined();
    expect(catalog.resolve('/autocompact')?.name).toBe('autocompact');
    expect(catalog.resolve('/auto-compact')?.name).toBe('autocompact');
    expect(catalog.inputCommands.some((cmd) => cmd.name === 'autocompact')).toBe(true);
  });
});
