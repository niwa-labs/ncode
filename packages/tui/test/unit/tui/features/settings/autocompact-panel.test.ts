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
    initial: { mode: 'auto' } as TuiAutoCompactSettings,
    contextWindowTokens: 400_000,
    save: vi.fn(async () => undefined),
    onClose: vi.fn(),
    requestRender: vi.fn(),
    ...overrides,
  } satisfies TuiAutoCompactPanelOptions;
  return { panel: new TuiAutoCompactPanel(options), options };
}

describe('TuiAutoCompactPanel', () => {
  it('renders Auto default, unified 80k tail across Auto/Always bg/On swap, and timing differences', () => {
    const { panel } = createPanel();
    const out = stripAnsi(panel.renderViewport(104, 26).join('\n'));
    expect(out).toContain('Auto-Compaction');
    expect(out).toContain('Auto · adaptive defaults');
    expect(out).toContain('● Auto');
    expect(out).toContain('○ Always bg');
    expect(out).toContain('○ On swap');
    expect(out).toContain('○ Off');
    expect(out).toContain('Cut depth (bg)');
    expect(out).toContain('70%');
    expect(out).toContain('280k/400k');
    expect(out).toContain('85%');
    expect(out).toContain('340k/400k');
    expect(out).toContain('60k reserve');
    expect(out).toContain('Keep recent tail');
    expect(out).toContain('20k');
    expect(out).toContain('Preserve user msgs');
    expect(out).toContain('● On');
    expect(out).not.toContain('Summary prompt');
    expect(out).toContain('Already using adaptive defaults');
    expect(out).toContain('Before');
    expect(out).toContain('After');
    expect(out).toContain('TUI: 0ms bg · ACP: on swap');
    expect(out).toContain('keeps 80k raw tail (20k + 60k runway)');
    expect(out).toContain('+runway');
    expect(out).toContain('user msgs');
    expect(out).not.toContain('Preview');

    // Switching to Always bg shows background prep everywhere with the exact same 80k raw tail.
    panel.handleInput('2');
    const alwaysOut = stripAnsi(panel.renderViewport(104, 26).join('\n'));
    expect(alwaysOut).toContain('● Always bg');
    expect(alwaysOut).toContain('0ms bg swap (TUI + ACP)');
    expect(alwaysOut).toContain('keeps 80k raw tail (20k + 60k runway)');

    // Switching to On swap keeps the EXACT same 80k raw tail and keeps Cut depth horizon editable!
    panel.handleInput('3');
    const swapOut = stripAnsi(panel.renderViewport(104, 26).join('\n'));
    expect(swapOut).toContain('● On swap');
    expect(swapOut).toContain('Cut depth horizon');
    expect(swapOut).toContain('on swap (0 wasted bg runs)');
    expect(swapOut).toContain('keeps 80k raw tail (20k + 60k runway)');
    expect(swapOut).toContain('+runway');

    // Toggling Preserve user msgs Off drops user msgs from the legend.
    panel.handleInput('\x1b[B'); // cut depth horizon
    panel.handleInput('\x1b[B'); // blocking
    panel.handleInput('\x1b[B'); // keepRecent
    panel.handleInput('\x1b[B'); // retainUsers
    panel.handleInput(' ');
    const noUsersOut = stripAnsi(panel.renderViewport(104, 26).join('\n'));
    expect(noUsersOut).not.toContain('■ user msgs');
  });

  it('clears custom back to adaptive/default when dialed back to the default value', () => {
    const { panel } = createPanel();
    // Focus Cut depth (bg) -> 70 -> 71 (custom) -> 70 (adaptive)
    panel.handleInput('\x1b[B');
    panel.handleInput('\x1b[C');
    expect(panel.currentSettings().backgroundPercent).toBe(71);
    expect(stripAnsi(panel.renderViewport(104, 20).join('\n'))).toContain('71%');
    expect(stripAnsi(panel.renderViewport(104, 20).join('\n'))).toContain('custom');

    panel.handleInput('\x1b[D');
    expect(panel.currentSettings().backgroundPercent).toBeUndefined();
    const bgBack = stripAnsi(panel.renderViewport(104, 20).join('\n'));
    expect(bgBack).toContain('Already using adaptive defaults');
    expect(bgBack).not.toContain('custom');

    // Focus Auto-swap limit -> 85 -> 83 (custom) -> 85 (adaptive)
    panel.handleInput('\x1b[B');
    panel.handleInput('\x1b[D');
    panel.handleInput('\x1b[D');
    expect(panel.currentSettings().blockingPercent).toBe(83);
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

  it('adjusts cut depth, swap limit, recent tail, and user retention, including in On swap mode, and resets via the button', async () => {
    const { panel, options } = createPanel();
    // Cut depth (bg): 70 - 5 - 2 = 63%
    panel.handleInput('\x1b[B');
    panel.handleInput('[');
    panel.handleInput('\x1b[D');
    panel.handleInput('\x1b[D');
    // Auto-swap limit: 85 - 5 = 80%
    panel.handleInput('\x1b[B');
    panel.handleInput('[');
    // Keep recent tail: 20k + 12k = 32k
    panel.handleInput('\x1b[B');
    panel.handleInput(']');
    // Preserve user msgs: toggle Off
    panel.handleInput('\x1b[B');
    panel.handleInput(' ');

    expect(panel.currentSettings()).toEqual({
      mode: 'auto',
      backgroundPercent: 63,
      blockingPercent: 80,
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
    expect(panel.currentSettings()).toEqual({ mode: 'auto' });

    // Re-customize swap below bg+3 to verify minimum gap enforcement, then save.
    panel.handleInput('\x1b[B'); // cut depth (bg)
    panel.handleInput('['); // 70 -> 65
    panel.handleInput('\x1b[B'); // swap
    for (let i = 0; i < 5; i += 1) panel.handleInput('['); // 85 -> 60, nudges bg to 57
    expect(panel.currentSettings().blockingPercent).toBe(60);
    expect(panel.currentSettings().backgroundPercent).toBe(57);

    panel.handleInput('\r');
    await vi.waitFor(() => expect(options.onClose).toHaveBeenCalledOnce());
    expect(options.save).toHaveBeenCalledWith({
      mode: 'auto',
      backgroundPercent: 57,
      blockingPercent: 60,
    });
  });

  it('clamps Cut depth (bg) at the 40% runway admission floor so it never falls into fresh-cut fallback', () => {
    const { panel } = createPanel({ contextWindowTokens: 1_000_000 });
    // 1M default: bg 79%, swap 85% -> floor is ceil(85 * 0.6) = 51%
    panel.handleInput('\x1b[B'); // focus Cut depth (bg)
    for (let i = 0; i < 20; i += 1) panel.handleInput('[');
    expect(panel.currentSettings().backgroundPercent).toBe(51);
    const out = stripAnsi(panel.renderViewport(104, 26).join('\n'));
    expect(out).toContain('51%');
    expect(out).toContain('TUI: 0ms bg · ACP: on swap');
    expect(out).not.toContain('runway >40%');

    // Raising Auto-swap limit from 85% to 90% nudges Cut depth (bg) up to ceil(90 * 0.6) = 54%.
    panel.handleInput('\x1b[B'); // focus Auto-swap limit
    panel.handleInput(']'); // 85 -> 90
    expect(panel.currentSettings().blockingPercent).toBe(90);
    expect(panel.currentSettings().backgroundPercent).toBe(54);
  });

  it('renders Off mode in red with an explicit agent-stop warning while keeping manual options editable', async () => {
    const prevLevel = tuiChalk.level;
    tuiChalk.level = 3;
    try {
      const { panel, options } = createPanel();
      panel.handleInput('4');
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

      // Down skips disabled Cut depth/Swap and lands directly on Keep recent tail
      panel.handleInput('\x1b[B');
      panel.handleInput('\x1b[C');
      expect(panel.currentSettings().keepRecentTokens).toBe(24_000);

      // Ctrl+R resets everything back to Auto adaptive defaults
      panel.handleInput('\x12');
      expect(panel.currentSettings()).toEqual({ mode: 'auto' });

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
    second.panel.handleInput('4');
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
  it('maps all four modes to strategy patches, config writes, and summaries accurately', () => {
    expect(
      toAutoCompactStrategyPatch(
        {
          mode: 'always',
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

    expect(toAutoCompactStrategyPatch({ mode: 'auto' })).toEqual({
      proactiveCompaction: null,
      compactionBackgroundPercent: null,
      compactionBlockingPercent: null,
      compactionKeepRecentTokens: null,
      compactionRetainUserMessages: null,
      compactionRequestShape: null,
    });

    expect(toAutoCompactStrategyPatch({ mode: 'blocking' })).toEqual({
      proactiveCompaction: false,
      compactionBackgroundPercent: null,
      compactionBlockingPercent: null,
      compactionKeepRecentTokens: null,
      compactionRetainUserMessages: null,
      compactionRequestShape: null,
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

    expect(toCompactionConfigWriteInput({ mode: 'auto' })).toEqual({
      autoCompact: undefined,
      proactive: undefined,
      backgroundPercent: undefined,
      blockingPercent: undefined,
      keepRecentTokens: undefined,
      retainUserMessages: undefined,
      requestShape: undefined,
    });
    expect(toCompactionConfigWriteInput({ mode: 'always' }).proactive).toBe(true);
    expect(toCompactionConfigWriteInput({ mode: 'always' }).autoCompact).toBeUndefined();
    expect(toCompactionConfigWriteInput({ mode: 'blocking' }).proactive).toBe(false);
    expect(toCompactionConfigWriteInput({ mode: 'blocking' }).autoCompact).toBeUndefined();
    expect(toCompactionConfigWriteInput({ mode: 'off' }).autoCompact).toBe(false);
    expect(toCompactionConfigWriteInput({ mode: 'off' }).proactive).toBe(false);

    expect(
      resolveAutoCompactSettingsFromSources({
        sessionStrategy: {
          proactiveCompaction: false,
          compactionBlockingPercent: 86,
          compactionKeepRecentTokens: 32_000,
          compactionRetainUserMessages: false,
          compactionRequestShape: 'isolated',
        },
        configDefaults: { mode: 'always', backgroundPercent: 70, blockingPercent: 92 },
      }),
    ).toEqual({
      mode: 'blocking',
      backgroundPercent: 70,
      blockingPercent: 86,
      keepRecentTokens: 32_000,
      retainUserMessages: false,
      requestShape: 'isolated',
    });

    // Clearing proactiveCompaction back to null falls back to Auto, not configDefaults.
    expect(
      resolveAutoCompactSettingsFromSources({
        sessionStrategy: { proactiveCompaction: null },
        configDefaults: { mode: 'always' },
      }).mode,
    ).toBe('auto');

    expect(formatAutoCompactSummary({ mode: 'auto' }, 400_000)).toContain('Auto · cut 70% → Swap 85%');
    expect(formatAutoCompactSummary({ mode: 'always' }, 400_000)).toContain('Always bg 70% → Swap 85%');
    expect(formatAutoCompactSummary({ mode: 'blocking' }, 400_000)).toContain('On swap at 85% (cut 70%');
    expect(formatAutoCompactSummary({ mode: 'off' }, 400_000)).toContain('stops at context limit');
  });

  it('registers /autocompact without argument completions so Tab+Enter opens the settings dialog directly', () => {
    const catalog = createTuiCommandCatalog([], { autocompact: () => undefined });
    const entry = catalog.commands.find((cmd) => cmd.name === 'autocompact');
    expect(entry).toBeDefined();
    expect(entry?.aliases).toContain('auto-compact');
    expect(entry?.argumentHint).toBe('[auto | always | on-swap | off]');
    expect(entry?.submitOnEnter).toBeUndefined();
    expect(entry?.getArgumentCompletions).toBeUndefined();
    expect(catalog.resolve('/autocompact')?.name).toBe('autocompact');
    expect(catalog.resolve('/auto-compact')?.name).toBe('autocompact');
    expect(catalog.inputCommands.some((cmd) => cmd.name === 'autocompact')).toBe(true);
  });
});
