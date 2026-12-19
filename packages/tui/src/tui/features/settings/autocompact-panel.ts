import {
  COMPACTION_BACKGROUND_PERCENT_MAX,
  COMPACTION_BACKGROUND_PERCENT_MIN,
  COMPACTION_BLOCKING_PERCENT_MAX,
  COMPACTION_BLOCKING_PERCENT_MIN,
  COMPACTION_KEEP_RECENT_TOKENS_DEFAULT,
  COMPACTION_KEEP_RECENT_TOKENS_MAX,
  COMPACTION_KEEP_RECENT_TOKENS_MIN,
  type CompactionAutoSettingsWriteInput,
  type CompactionRequestShape,
} from '@mavis/config';
import {
  MAX_READY_TAIL_SHARE,
  resolveBlockingKeepRecentTokens,
  resolveDefaultCompactionThresholds,
  resolveRetainedUserMessageBudget,
  type ContextCompressionStrategyId,
} from '@mavis/context-compaction';
import type { SessionContextStrategyPayload } from '@mavis/protocol/local';
import { getKeybindings, matchesKey } from '../../engine/public.js';
import type { Component, Focusable } from '../../rendering/component.js';
import { truncateToWidth, wrapTextWithAnsi } from '../../rendering/text.js';
import {
  getTuiThemeSnapshot,
  tuiChalk as chalk,
  tuiColors as colors,
} from '../../theme/runtime.js';
import { panelLayout } from '../../widgets/panel-frame.js';

export type TuiAutoCompactMode = 'auto' | 'always' | 'blocking' | 'off';

export interface TuiAutoCompactSettings {
  readonly mode: TuiAutoCompactMode;
  /** Custom cut-depth / background pre-compaction trigger in integer percent (40..94), or undefined for adaptive default. */
  readonly backgroundPercent?: number;
  /** Custom blocking / auto-swap trigger in integer percent (50..96), or undefined for adaptive default. */
  readonly blockingPercent?: number;
  /** Custom base recent-tail token budget kept verbatim before adding the bg→swap runway (4_000..80_000), or undefined for 20k default. */
  readonly keepRecentTokens?: number;
  /** Deterministic verbatim user-message retention toggle across compactions. Omitted (`undefined`) = enabled (default). */
  readonly retainUserMessages?: boolean;
  /** Summary prompt request shape. Omitted (`undefined`) = `'shared_prefix'` (shared KV cache, default). */
  readonly requestShape?: CompactionRequestShape;
}

export const AUTO_COMPACT_MIN_GAP_PERCENT = 3;
export const AUTO_COMPACT_KEEP_RECENT_STEP = 4_000;
export const AUTO_COMPACT_KEEP_RECENT_BIG_STEP = 12_000;

/**
 * Lowest `Cut depth (bg) %` whose runway `(swap - bg)` stays within the runtime's
 * 40% admission cap (`MAX_READY_TAIL_SHARE`), so the prepared buffer is never discarded.
 */
export function resolveMinBackgroundPercentForSwap(swapPercent: number): number {
  return Math.max(
    COMPACTION_BACKGROUND_PERCENT_MIN,
    Math.ceil(swapPercent * (1 - MAX_READY_TAIL_SHARE)),
  );
}

const DEFAULT_WINDOW_TOKENS = 400_000;
const MODE_ORDER: readonly TuiAutoCompactMode[] = ['auto', 'always', 'blocking', 'off'];

type FocusedRow =
  | 'mode'
  | 'background'
  | 'blocking'
  | 'keepRecent'
  | 'retainUsers'
  | 'reset';

export interface TuiAutoCompactPanelOptions {
  readonly initial: TuiAutoCompactSettings;
  readonly contextWindowTokens?: number;
  readonly save: (settings: TuiAutoCompactSettings) => Promise<void>;
  readonly onClose: () => void;
  readonly requestRender: () => void;
}

export function resolveAdaptiveAutoCompactPercents(contextWindowTokens?: number): {
  readonly backgroundPercent: number;
  readonly blockingPercent: number;
} {
  const windowTokens =
    typeof contextWindowTokens === 'number' &&
    Number.isFinite(contextWindowTokens) &&
    contextWindowTokens > 0
      ? contextWindowTokens
      : DEFAULT_WINDOW_TOKENS;
  const resolved = resolveDefaultCompactionThresholds(windowTokens);
  return {
    backgroundPercent: Math.round(resolved.backgroundThresholdRatio * 100),
    blockingPercent: Math.round(resolved.blockingThresholdRatio * 100),
  };
}

export function normalizeAutoCompactSettings(
  input: Partial<TuiAutoCompactSettings> | undefined,
): TuiAutoCompactSettings {
  const mode: TuiAutoCompactMode =
    input?.mode === 'off' ||
    input?.mode === 'blocking' ||
    input?.mode === 'always' ||
    input?.mode === 'auto'
      ? input.mode
      : 'auto';
  const blockingPercent = clampOptionalInt(
    input?.blockingPercent,
    COMPACTION_BLOCKING_PERCENT_MIN,
    COMPACTION_BLOCKING_PERCENT_MAX,
  );
  const rawBackground = clampOptionalInt(
    input?.backgroundPercent,
    COMPACTION_BACKGROUND_PERCENT_MIN,
    COMPACTION_BACKGROUND_PERCENT_MAX,
  );
  const backgroundPercent =
    rawBackground !== undefined && blockingPercent !== undefined
      ? Math.max(
          resolveMinBackgroundPercentForSwap(blockingPercent),
          Math.min(
            rawBackground,
            Math.max(COMPACTION_BACKGROUND_PERCENT_MIN, blockingPercent - AUTO_COMPACT_MIN_GAP_PERCENT),
          ),
        )
      : rawBackground;
  const rawKeepRecent = clampOptionalInt(
    input?.keepRecentTokens,
    COMPACTION_KEEP_RECENT_TOKENS_MIN,
    COMPACTION_KEEP_RECENT_TOKENS_MAX,
  );
  const keepRecentTokens =
    rawKeepRecent === COMPACTION_KEEP_RECENT_TOKENS_DEFAULT ? undefined : rawKeepRecent;
  const retainUserMessages = input?.retainUserMessages === false ? false : undefined;
  const requestShape: CompactionRequestShape | undefined =
    input?.requestShape === 'isolated' ? 'isolated' : undefined;
  return {
    mode,
    ...(backgroundPercent !== undefined ? { backgroundPercent } : {}),
    ...(blockingPercent !== undefined ? { blockingPercent } : {}),
    ...(keepRecentTokens !== undefined ? { keepRecentTokens } : {}),
    ...(retainUserMessages === false ? { retainUserMessages: false } : {}),
    ...(requestShape !== undefined ? { requestShape } : {}),
  };
}

export function isDefaultAutoCompactSettings(settings: TuiAutoCompactSettings): boolean {
  const normalized = normalizeAutoCompactSettings(settings);
  return (
    normalized.mode === 'auto' &&
    normalized.backgroundPercent === undefined &&
    normalized.blockingPercent === undefined &&
    normalized.keepRecentTokens === undefined &&
    normalized.retainUserMessages === undefined &&
    normalized.requestShape === undefined
  );
}

export function resolveAutoCompactSettingsFromSources(input: {
  readonly sessionStrategy?: SessionContextStrategyPayload;
  readonly configDefaults?: TuiAutoCompactSettings;
}): TuiAutoCompactSettings {
  const strategy = input.sessionStrategy;
  const fallback = input.configDefaults;
  let mode: TuiAutoCompactMode;
  if (strategy?.workerCompaction === 'off') {
    mode = 'off';
  } else if (strategy?.proactiveCompaction === false) {
    mode = 'blocking';
  } else if (strategy?.proactiveCompaction === true) {
    mode = 'always';
  } else if (strategy?.proactiveCompaction === null) {
    mode = 'auto';
  } else if (strategy?.workerCompaction !== undefined) {
    mode =
      fallback?.mode === 'always' || fallback?.mode === 'blocking' ? fallback.mode : 'auto';
  } else {
    mode = fallback?.mode ?? 'auto';
  }
  const backgroundPercent =
    typeof strategy?.compactionBackgroundPercent === 'number'
      ? strategy.compactionBackgroundPercent
      : strategy?.compactionBackgroundPercent === null
        ? undefined
        : fallback?.backgroundPercent;
  const blockingPercent =
    typeof strategy?.compactionBlockingPercent === 'number'
      ? strategy.compactionBlockingPercent
      : strategy?.compactionBlockingPercent === null
        ? undefined
        : fallback?.blockingPercent;
  const keepRecentTokens =
    typeof strategy?.compactionKeepRecentTokens === 'number'
      ? strategy.compactionKeepRecentTokens
      : strategy?.compactionKeepRecentTokens === null
        ? undefined
        : fallback?.keepRecentTokens;
  const retainUserMessages =
    typeof strategy?.compactionRetainUserMessages === 'boolean'
      ? strategy.compactionRetainUserMessages
      : strategy?.compactionRetainUserMessages === null
        ? undefined
        : fallback?.retainUserMessages;
  const requestShape =
    strategy?.compactionRequestShape === 'isolated' ||
    strategy?.compactionRequestShape === 'shared_prefix'
      ? strategy.compactionRequestShape
      : strategy?.compactionRequestShape === null
        ? undefined
        : fallback?.requestShape;
  return normalizeAutoCompactSettings({
    mode,
    backgroundPercent,
    blockingPercent,
    keepRecentTokens,
    retainUserMessages,
    requestShape,
  });
}

export function toAutoCompactStrategyPatch(
  settings: TuiAutoCompactSettings,
  currentWorkerCompaction?: ContextCompressionStrategyId,
): SessionContextStrategyPayload {
  const normalized = normalizeAutoCompactSettings(settings);
  const sharedFields = {
    compactionBackgroundPercent: normalized.backgroundPercent ?? null,
    compactionBlockingPercent: normalized.blockingPercent ?? null,
    compactionKeepRecentTokens: normalized.keepRecentTokens ?? null,
    compactionRetainUserMessages: normalized.retainUserMessages === false ? false : null,
    compactionRequestShape: normalized.requestShape === 'isolated' ? ('isolated' as const) : null,
  };
  if (normalized.mode === 'off') {
    return {
      workerCompaction: 'off',
      proactiveCompaction: false,
      ...sharedFields,
    };
  }
  return {
    ...(currentWorkerCompaction === 'off' ? { workerCompaction: 'wire_verbatim' } : {}),
    proactiveCompaction:
      normalized.mode === 'always' ? true : normalized.mode === 'blocking' ? false : null,
    ...sharedFields,
  };
}

export function toCompactionConfigWriteInput(
  settings: TuiAutoCompactSettings,
): CompactionAutoSettingsWriteInput {
  const normalized = normalizeAutoCompactSettings(settings);
  if (isDefaultAutoCompactSettings(normalized)) {
    return {
      autoCompact: undefined,
      proactive: undefined,
      backgroundPercent: undefined,
      blockingPercent: undefined,
      keepRecentTokens: undefined,
      retainUserMessages: undefined,
      requestShape: undefined,
    };
  }
  return {
    autoCompact: normalized.mode === 'off' ? false : undefined,
    proactive:
      normalized.mode === 'auto'
        ? undefined
        : normalized.mode === 'always',
    backgroundPercent: normalized.backgroundPercent,
    blockingPercent: normalized.blockingPercent,
    keepRecentTokens: normalized.keepRecentTokens,
    retainUserMessages: normalized.retainUserMessages,
    requestShape: normalized.requestShape,
  };
}

export function formatAutoCompactSummary(
  settings: TuiAutoCompactSettings,
  contextWindowTokens?: number,
): string {
  const normalized = normalizeAutoCompactSettings(settings);
  const adaptive = resolveAdaptiveAutoCompactPercents(contextWindowTokens);
  const bg = normalized.backgroundPercent ?? adaptive.backgroundPercent;
  const swap = normalized.blockingPercent ?? adaptive.blockingPercent;
  const extras: string[] = [];
  if (normalized.keepRecentTokens !== undefined) {
    extras.push(`tail ${formatCompactTokens(normalized.keepRecentTokens)}`);
  }
  if (normalized.retainUserMessages === false) {
    extras.push('user msgs off');
  }
  if (normalized.requestShape === 'isolated') {
    extras.push('isolated prompt');
  }
  const suffix = extras.length > 0 ? ` · ${extras.join(' · ')}` : '';
  const custom =
    normalized.backgroundPercent !== undefined || normalized.blockingPercent !== undefined;
  const tag = custom ? 'custom' : 'adaptive';
  if (normalized.mode === 'off') {
    return `Auto-compaction: Off (agent stops at context limit; manual /compact)${suffix}`;
  }
  if (normalized.mode === 'blocking') {
    return `Auto-compaction: On swap at ${swap}% (cut ${bg}%, ${tag})${suffix}`;
  }
  if (normalized.mode === 'always') {
    return `Auto-compaction: Always bg ${bg}% → Swap ${swap}% (${tag})${suffix}`;
  }
  return `Auto-compaction: Auto · cut ${bg}% → Swap ${swap}% (${tag})${suffix}`;
}

export function autoCompactSettingsEqual(
  a: TuiAutoCompactSettings,
  b: TuiAutoCompactSettings,
): boolean {
  const na = normalizeAutoCompactSettings(a);
  const nb = normalizeAutoCompactSettings(b);
  return (
    na.mode === nb.mode &&
    na.backgroundPercent === nb.backgroundPercent &&
    na.blockingPercent === nb.blockingPercent &&
    na.keepRecentTokens === nb.keepRecentTokens &&
    na.retainUserMessages === nb.retainUserMessages &&
    na.requestShape === nb.requestShape
  );
}

/**
 * Interactive framed settings dialog for `/autocompact`: lets the user configure
 * auto-compaction mode, adaptive/custom trigger thresholds, recent-tail budget,
 * verbatim user-message preservation, summary KV-cache prompt shape, and reset
 * everything back to adaptive defaults.
 */
export class TuiAutoCompactPanel implements Component, Focusable {
  readonly fullscreenViewport = true;
  readonly capturesViewportInput = true;
  focused = true;

  private draft: TuiAutoCompactSettings;
  private focus: FocusedRow = 'mode';
  private busy = false;
  private errorMessage: string | undefined;
  private disposed = false;

  constructor(private readonly options: TuiAutoCompactPanelOptions) {
    this.draft = normalizeAutoCompactSettings(options.initial);
  }

  currentSettings(): TuiAutoCompactSettings {
    return { ...this.draft };
  }

  handleInput(data: string): void {
    if (this.busy || this.disposed) return;
    const keys = getKeybindings();
    if (keys.matches(data, 'tui.select.cancel') || matchesKey(data, 'ctrl+c')) {
      this.options.onClose();
      return;
    }
    if (matchesKey(data, 'ctrl+r')) {
      this.resetDraftToDefaults();
      return;
    }
    if (keys.matches(data, 'tui.select.confirm')) {
      if (this.focus === 'reset') {
        this.resetDraftToDefaults();
        return;
      }
      void this.save();
      return;
    }

    const focusable = this.focusableRows();
    if (keys.matches(data, 'tui.select.up') || data === 'k') {
      const idx = Math.max(0, focusable.indexOf(this.focus));
      this.focus = focusable[(idx - 1 + focusable.length) % focusable.length] ?? 'mode';
      this.options.requestRender();
      return;
    }
    if (keys.matches(data, 'tui.select.down') || data === 'j' || matchesKey(data, 'tab')) {
      const idx = Math.max(0, focusable.indexOf(this.focus));
      this.focus = focusable[(idx + 1) % focusable.length] ?? 'mode';
      this.options.requestRender();
      return;
    }

    if (data === '1') {
      this.setMode('auto');
      return;
    }
    if (data === '2') {
      this.setMode('always');
      return;
    }
    if (data === '3') {
      this.setMode('blocking');
      return;
    }
    if (data === '4') {
      this.setMode('off');
      return;
    }

    if (this.focus === 'reset') {
      if (matchesKey(data, 'space')) {
        this.resetDraftToDefaults();
      }
      return;
    }

    if (this.focus === 'mode') {
      if (matchesKey(data, 'space') || matchesKey(data, 'right') || data === 'l') {
        this.cycleMode(1);
        return;
      }
      if (matchesKey(data, 'left') || data === 'h') {
        this.cycleMode(-1);
        return;
      }
      return;
    }

    if (this.focus === 'retainUsers') {
      if (
        matchesKey(data, 'space') ||
        matchesKey(data, 'left') ||
        matchesKey(data, 'right') ||
        data === 'h' ||
        data === 'l'
      ) {
        this.draft = normalizeAutoCompactSettings({
          ...this.draft,
          retainUserMessages: this.draft.retainUserMessages === false ? undefined : false,
        });
        this.reconcileFocus();
        this.errorMessage = undefined;
        this.options.requestRender();
      }
      return;
    }

    const step = this.resolveStepDelta(data);
    if (step !== 0) {
      if (this.focus === 'background') {
        this.adjustBackgroundPercent(step);
      } else if (this.focus === 'blocking') {
        this.adjustBlockingPercent(step);
      } else if (this.focus === 'keepRecent') {
        this.adjustKeepRecentTokens(step);
      }
      this.reconcileFocus();
      this.errorMessage = undefined;
      this.options.requestRender();
    }
  }

  dispose(): void {
    this.disposed = true;
  }

  invalidate(): void {}

  render(width: number): string[] {
    return this.renderViewport(width, 26);
  }

  renderViewport(width: number, height: number): string[] {
    const rows = Math.max(0, Math.floor(height));
    if (width <= 0 || rows === 0) return [];
    const confirmLabel = this.focus === 'reset' ? 'Enter reset' : 'Enter save';
    const footer = this.busy
      ? 'Saving auto-compaction settings…'
      : width >= 82
        ? `↑↓ select · ←/→ adjust · [/] big step · Space toggle · Ctrl+R reset · ${confirmLabel} · Esc cancel`
        : width >= 58
          ? `↑↓ select · ←/→ adjust · Space toggle · ${confirmLabel} · Esc`
          : `↑↓/←→ · ${confirmLabel} · Esc`;
    const layout = panelLayout(width, rows, footer);
    const contentWidth = layout.contentWidth;
    const windowTokens = this.effectiveWindowTokens();
    const adaptive = resolveAdaptiveAutoCompactPercents(windowTokens);
    const effectiveBg = this.effectiveBackgroundPercent(adaptive);
    const effectiveSwap = this.effectiveBlockingPercent(adaptive);
    const effectiveKeepRecent =
      this.draft.keepRecentTokens ?? COMPACTION_KEEP_RECENT_TOKENS_DEFAULT;
    const isDefault = isDefaultAutoCompactSettings(this.draft);
    const meta =
      this.draft.mode === 'off'
        ? 'Off · stops at limit'
        : isDefault
          ? 'Auto · adaptive defaults'
          : this.draft.mode === 'blocking'
            ? `On swap · ${effectiveBg}% / ${effectiveSwap}%`
            : this.draft.mode === 'always'
              ? `Always bg · ${effectiveBg}% / ${effectiveSwap}%`
              : `Auto · ${effectiveBg}% / ${effectiveSwap}%`;

    const modeRow = this.renderModeRow(contentWidth);
    const bgRow = this.renderThresholdRow({
      focused: this.focus === 'background',
      enabled: this.draft.mode !== 'off',
      label: this.draft.mode === 'blocking' ? 'Cut depth horizon ' : 'Cut depth (bg)    ',
      percent: effectiveBg,
      isCustom: this.draft.backgroundPercent !== undefined,
      windowTokens,
      accentHex: '#f59e0b',
      detailExtra: undefined,
      width: contentWidth,
    });
    const swapRow = this.renderThresholdRow({
      focused: this.focus === 'blocking',
      enabled: this.draft.mode !== 'off',
      label: 'Auto-swap limit   ',
      percent: effectiveSwap,
      isCustom: this.draft.blockingPercent !== undefined,
      windowTokens,
      accentHex: '#fb7185',
      detailExtra: `${formatCompactTokens(Math.max(0, windowTokens - Math.floor((windowTokens * effectiveSwap) / 100)))} reserve`,
      width: contentWidth,
    });
    const keepRecentRow = this.renderKeepRecentRow(contentWidth, effectiveKeepRecent);
    const retainUsersRow = this.renderBooleanPillRow({
      focused: this.focus === 'retainUsers',
      label: 'Preserve user msgs',
      firstActive: this.draft.retainUserMessages !== false,
      firstLabel: 'On',
      secondLabel: 'Off',
      isCustom: this.draft.retainUserMessages === false,
      hint: contentWidth >= 78 ? 'keep verbatim prompts' : undefined,
    });
    const resetRow = this.renderResetRow(isDefault);

    const body: string[] = [
      modeRow,
      bgRow,
      swapRow,
      keepRecentRow,
      retainUsersRow,
    ];
    if (rows >= 12) {
      body.push('', resetRow);
    } else {
      body.push(resetRow);
    }

    if (rows >= 16) {
      const chunky = rows >= 23;
      const diagramLines = renderCompressionDiagram({
        mode: this.draft.mode,
        windowTokens,
        bgPercent: effectiveBg,
        swapPercent: effectiveSwap,
        keepRecentTokens: effectiveKeepRecent,
        retainUserMessages: this.draft.retainUserMessages !== false,
        width: contentWidth,
        barRows: chunky ? 2 : 1,
      });
      body.push('', ...diagramLines);
    }

    if (this.errorMessage) {
      body.push('', chalk.hex(colors.warning)(this.errorMessage));
    } else if (this.draft.mode === 'off') {
      const warningText =
        '⚠ Auto-compaction is OFF. When context fills up, the agent will STOP with an overflow error until you run /compact manually.';
      const warningLines = wrapTextWithAnsi(chalk.bold.hex(colors.error)(warningText), contentWidth);
      if (rows >= 20 || (rows >= 14 && rows < 17)) body.push('', ...warningLines);
      else if (rows >= 18 || (rows >= 12 && rows < 14)) body.push(...warningLines);
      if (rows >= 28 && this.focus !== 'mode') {
        const focusNote = this.describeFocusedControl(effectiveBg, effectiveSwap, effectiveKeepRecent);
        if (focusNote) {
          body.push(...wrapTextWithAnsi(chalk.hex(colors.muted)(focusNote), contentWidth));
        }
      }
    } else if (rows >= 20 || (rows >= 14 && rows < 17)) {
      const explanationText = this.describeFocusedControl(
        effectiveBg,
        effectiveSwap,
        effectiveKeepRecent,
      );
      if (explanationText) {
        body.push('', ...wrapTextWithAnsi(chalk.hex(colors.muted)(explanationText), contentWidth));
      }
    }

    return layout.render(
      {
        title: 'Auto-Compaction',
        meta,
        body: body.map((line) => truncateToWidth(line, contentWidth, chalk.hex(colors.dim)('…'))),
      },
      this.draft.mode === 'off' ? 'error' : 'signal',
    );
  }

  private effectiveWindowTokens(): number {
    const raw = this.options.contextWindowTokens;
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
      ? raw
      : DEFAULT_WINDOW_TOKENS;
  }

  private effectiveBlockingPercent(adaptive: {
    readonly backgroundPercent: number;
    readonly blockingPercent: number;
  }): number {
    return this.draft.blockingPercent ?? adaptive.blockingPercent;
  }

  private effectiveBackgroundPercent(adaptive: {
    readonly backgroundPercent: number;
    readonly blockingPercent: number;
  }): number {
    const swap = this.effectiveBlockingPercent(adaptive);
    const minBg = resolveMinBackgroundPercentForSwap(swap);
    const maxBg = Math.max(minBg, swap - AUTO_COMPACT_MIN_GAP_PERCENT);
    const raw = this.draft.backgroundPercent ?? adaptive.backgroundPercent;
    return Math.max(minBg, Math.min(raw, maxBg));
  }

  private focusableRows(): FocusedRow[] {
    const rows: FocusedRow[] = ['mode'];
    if (this.draft.mode !== 'off') rows.push('background', 'blocking');
    rows.push('keepRecent', 'retainUsers');
    if (!isDefaultAutoCompactSettings(this.draft)) rows.push('reset');
    return rows;
  }

  private reconcileFocus(): void {
    if (!this.focusableRows().includes(this.focus)) {
      this.focus = 'mode';
    }
  }

  private resetDraftToDefaults(): void {
    this.draft = { mode: 'auto' };
    this.reconcileFocus();
    this.errorMessage = undefined;
    this.options.requestRender();
  }

  private setMode(mode: TuiAutoCompactMode): void {
    this.draft = normalizeAutoCompactSettings({ ...this.draft, mode });
    this.reconcileFocus();
    this.errorMessage = undefined;
    this.options.requestRender();
  }

  private cycleMode(delta: -1 | 1): void {
    const idx = MODE_ORDER.indexOf(this.draft.mode);
    const next = MODE_ORDER[(idx + delta + MODE_ORDER.length) % MODE_ORDER.length] ?? 'auto';
    this.setMode(next);
  }

  private resolveStepDelta(data: string): number {
    if (matchesKey(data, 'shift+right') || data === ']') return 5;
    if (matchesKey(data, 'shift+left') || data === '[') return -5;
    if (matchesKey(data, 'right') || data === '+' || data === '=' || data === 'l') return 1;
    if (matchesKey(data, 'left') || data === '-' || data === 'h') return -1;
    return 0;
  }

  private adjustBackgroundPercent(delta: number): void {
    if (this.draft.mode === 'off') return;
    const adaptive = resolveAdaptiveAutoCompactPercents(this.effectiveWindowTokens());
    const swap = this.effectiveBlockingPercent(adaptive);
    const current = this.effectiveBackgroundPercent(adaptive);
    const minBg = resolveMinBackgroundPercentForSwap(swap);
    const maxBg = Math.min(
      COMPACTION_BACKGROUND_PERCENT_MAX,
      Math.max(minBg, swap - AUTO_COMPACT_MIN_GAP_PERCENT),
    );
    const next = Math.max(minBg, Math.min(maxBg, current + delta));
    this.draft = normalizeAutoCompactSettings({
      ...this.draft,
      backgroundPercent: next === adaptive.backgroundPercent ? undefined : next,
    });
  }

  private adjustBlockingPercent(delta: number): void {
    if (this.draft.mode === 'off') return;
    const adaptive = resolveAdaptiveAutoCompactPercents(this.effectiveWindowTokens());
    const currentSwap = this.effectiveBlockingPercent(adaptive);
    const nextSwap = Math.max(
      COMPACTION_BLOCKING_PERCENT_MIN,
      Math.min(COMPACTION_BLOCKING_PERCENT_MAX, currentSwap + delta),
    );
    let nextBg = this.draft.backgroundPercent;
    const effectiveBg = this.effectiveBackgroundPercent(adaptive);
    const minAllowedBg = resolveMinBackgroundPercentForSwap(nextSwap);
    const maxAllowedBg = Math.max(
      minAllowedBg,
      nextSwap - AUTO_COMPACT_MIN_GAP_PERCENT,
    );
    if (effectiveBg > maxAllowedBg) {
      nextBg = maxAllowedBg === adaptive.backgroundPercent ? undefined : maxAllowedBg;
    } else if (effectiveBg < minAllowedBg) {
      nextBg = minAllowedBg === adaptive.backgroundPercent ? undefined : minAllowedBg;
    }
    this.draft = normalizeAutoCompactSettings({
      ...this.draft,
      blockingPercent: nextSwap === adaptive.blockingPercent ? undefined : nextSwap,
      backgroundPercent: nextBg,
    });
  }

  private adjustKeepRecentTokens(stepUnits: number): void {
    const tokenDelta =
      Math.abs(stepUnits) >= 5
        ? Math.sign(stepUnits) * AUTO_COMPACT_KEEP_RECENT_BIG_STEP
        : Math.sign(stepUnits) * AUTO_COMPACT_KEEP_RECENT_STEP;
    const current = this.draft.keepRecentTokens ?? COMPACTION_KEEP_RECENT_TOKENS_DEFAULT;
    const next = Math.max(
      COMPACTION_KEEP_RECENT_TOKENS_MIN,
      Math.min(COMPACTION_KEEP_RECENT_TOKENS_MAX, current + tokenDelta),
    );
    this.draft = normalizeAutoCompactSettings({
      ...this.draft,
      keepRecentTokens: next === COMPACTION_KEEP_RECENT_TOKENS_DEFAULT ? undefined : next,
    });
  }

  private renderModeRow(width: number): string {
    const focused = this.focus === 'mode';
    const pointer = focused ? chalk.bold.hex(colors.signal)('›') : ' ';
    const label = (focused ? chalk.bold.hex(colors.signal) : chalk.hex(colors.text))(
      'Mode              ',
    );
    const compact = width < 72;
    const pills: Array<{ readonly id: TuiAutoCompactMode; readonly label: string }> = [
      { id: 'auto', label: 'Auto' },
      { id: 'always', label: compact ? 'Always' : 'Always bg' },
      { id: 'blocking', label: compact ? 'Swap' : 'On swap' },
      { id: 'off', label: 'Off' },
    ];
    const renderedPills = pills
      .map((pill) => {
        const active = this.draft.mode === pill.id;
        if (active) {
          const activeColor =
            pill.id === 'off' ? colors.error : focused ? colors.signal : colors.success;
          return chalk.bold.hex(activeColor)(`● ${pill.label}`);
        }
        return chalk.hex(colors.dim)(`○ ${pill.label}`);
      })
      .join(compact ? '  ' : '   ');
    return `${pointer} ${label}  ${renderedPills}`;
  }

  private renderThresholdRow(input: {
    readonly focused: boolean;
    readonly enabled: boolean;
    readonly label: string;
    readonly percent: number;
    readonly isCustom: boolean;
    readonly windowTokens: number;
    readonly accentHex: string;
    readonly detailExtra: string | undefined;
    readonly width: number;
  }): string {
    const pointer = input.focused ? chalk.bold.hex(colors.signal)('›') : ' ';
    const labelStyle = !input.enabled
      ? chalk.hex(colors.dim)
      : input.focused
        ? chalk.bold.hex(colors.signal)
        : chalk.hex(colors.text);
    const label = labelStyle(input.label);
    if (!input.enabled) {
      return `${pointer} ${label}  ${chalk.hex(colors.dim)('disabled')}`;
    }

    const valueColor = input.focused ? colors.signal : input.accentHex;
    const leftArrow = input.focused ? chalk.hex(colors.signal)('‹') : chalk.hex(colors.dim)('‹');
    const rightArrow = input.focused ? chalk.hex(colors.signal)('›') : chalk.hex(colors.dim)('›');
    const pctText = `${String(input.percent).padStart(2, ' ')}%`;
    const valueChip = `${leftArrow} ${chalk.bold.hex(valueColor)(pctText)} ${rightArrow}`;

    const sliderCells = input.width >= 76 ? 14 : input.width >= 60 ? 10 : 0;
    const slider =
      sliderCells > 0
        ? `  ${renderFractionSlider(input.percent / 100, sliderCells, input.focused ? colors.signal : input.accentHex)}`
        : '';

    const triggerTokens = Math.floor((input.windowTokens * input.percent) / 100);
    const tokenText = `${formatCompactTokens(triggerTokens)}/${formatCompactTokens(input.windowTokens)}`;
    const tag = input.isCustom
      ? chalk.hex(colors.warning)('custom')
      : chalk.hex(colors.dim)('adaptive');
    const metaParts = [
      chalk.hex(colors.muted)(tokenText),
      ...(input.detailExtra && input.width >= 78 ? [chalk.hex(colors.muted)(input.detailExtra)] : []),
      tag,
    ];
    return `${pointer} ${label}  ${valueChip}${slider}  ${metaParts.join(chalk.hex(colors.dim)(' · '))}`;
  }

  private renderKeepRecentRow(width: number, tokens: number): string {
    const focused = this.focus === 'keepRecent';
    const pointer = focused ? chalk.bold.hex(colors.signal)('›') : ' ';
    const label = (focused ? chalk.bold.hex(colors.signal) : chalk.hex(colors.text))(
      'Keep recent tail  ',
    );
    const valueColor = focused ? colors.signal : colors.text;
    const leftArrow = focused ? chalk.hex(colors.signal)('‹') : chalk.hex(colors.dim)('‹');
    const rightArrow = focused ? chalk.hex(colors.signal)('›') : chalk.hex(colors.dim)('›');
    const formatted = formatCompactTokens(tokens).padStart(3, ' ');
    const valueChip = `${leftArrow} ${chalk.bold.hex(valueColor)(formatted)} ${rightArrow}`;
    const ratio =
      (tokens - COMPACTION_KEEP_RECENT_TOKENS_MIN) /
      (COMPACTION_KEEP_RECENT_TOKENS_MAX - COMPACTION_KEEP_RECENT_TOKENS_MIN);
    const sliderCells = width >= 76 ? 14 : width >= 60 ? 10 : 0;
    const slider =
      sliderCells > 0
        ? `  ${renderFractionSlider(ratio, sliderCells, focused ? colors.signal : colors.muted)}`
        : '';
    const isCustom = this.draft.keepRecentTokens !== undefined;
    const tag = isCustom
      ? chalk.hex(colors.warning)('custom')
      : chalk.hex(colors.dim)('default');
    const metaParts = [
      ...(width >= 74 ? [chalk.hex(colors.muted)('verbatim tokens')] : []),
      tag,
    ];
    return `${pointer} ${label}  ${valueChip}${slider}  ${metaParts.join(chalk.hex(colors.dim)(' · '))}`;
  }

  private renderBooleanPillRow(input: {
    readonly focused: boolean;
    readonly label: string;
    readonly firstActive: boolean;
    readonly firstLabel: string;
    readonly secondLabel: string;
    readonly isCustom: boolean;
    readonly hint: string | undefined;
  }): string {
    const pointer = input.focused ? chalk.bold.hex(colors.signal)('›') : ' ';
    const label = (input.focused ? chalk.bold.hex(colors.signal) : chalk.hex(colors.text))(
      input.label,
    );
    const activeColor = input.focused ? colors.signal : colors.success;
    const first = input.firstActive
      ? chalk.bold.hex(activeColor)(`● ${input.firstLabel}`)
      : chalk.hex(colors.dim)(`○ ${input.firstLabel}`);
    const second = !input.firstActive
      ? chalk.bold.hex(input.focused ? colors.signal : colors.warning)(`● ${input.secondLabel}`)
      : chalk.hex(colors.dim)(`○ ${input.secondLabel}`);
    const tag = input.isCustom
      ? chalk.hex(colors.warning)('custom')
      : chalk.hex(colors.dim)('default');
    const tail = input.hint
      ? `${chalk.hex(colors.muted)(input.hint)} ${chalk.hex(colors.dim)('·')} ${tag}`
      : tag;
    return `${pointer} ${label}  ${first}   ${second}   ${tail}`;
  }

  private renderResetRow(isDefault: boolean): string {
    if (isDefault) {
      return `  ${chalk.hex(colors.dim)('↺ Already using adaptive defaults')}`;
    }
    const focused = this.focus === 'reset';
    const pointer = focused ? chalk.bold.hex(colors.signal)('›') : ' ';
    const button = focused
      ? chalk.bold.hex(colors.warning)('[ ↺ Reset all to adaptive defaults ]')
      : chalk.hex(colors.muted)('[ ↺ Reset all to adaptive defaults ]');
    const hint = focused ? `  ${chalk.hex(colors.dim)('Enter to reset')}` : '';
    return `${pointer} ${button}${hint}`;
  }

  private describeFocusedControl(bgPct: number, swapPct: number, keepRecentTokens: number): string {
    const windowTokens = this.effectiveWindowTokens();
    const retainedUserTokens =
      this.draft.retainUserMessages !== false ? resolveRetainedUserMessageBudget(windowTokens) : 0;
    const totalRawKept = resolveBlockingKeepRecentTokens({
      baseKeepRecentTokens: keepRecentTokens,
      tokenBudget: windowTokens,
      backgroundThresholdRatio: bgPct / 100,
      blockingThresholdRatio: swapPct / 100,
      retainedUserTokens,
    });
    const baseKept = Math.min(keepRecentTokens, totalRawKept);
    const runwayKept = Math.max(0, totalRawKept - baseKept);
    if (this.focus === 'reset') {
      return 'Restores Auto mode, adaptive window thresholds, 20k base tail, and verbatim user messages.';
    }
    if (this.focus === 'keepRecent') {
      return `Base verbatim tail (${formatCompactTokens(baseKept)}) before adding the ${formatCompactTokens(runwayKept)} runway (${formatCompactTokens(totalRawKept)} total live tail kept on swap; default 20k base).`;
    }
    if (this.focus === 'retainUsers') {
      return this.draft.retainUserMessages === false
        ? 'Verbatim user-message retention is off — older user prompts will only appear inside the generated summary.'
        : 'Preserves genuine user messages verbatim (<verbatim-user-messages>) across compactions so original requirements are never lost.';
    }
    if (this.focus === 'background') {
      if (this.draft.mode === 'blocking') {
        return `Sets the cut-depth horizon (${bgPct}%) used on swap with zero background runs. Keeps ${formatCompactTokens(baseKept)} base + ${formatCompactTokens(runwayKept)} runway = ${formatCompactTokens(totalRawKept)} raw tail.`;
      }
      const where = this.draft.mode === 'always' ? 'everywhere' : 'in TUI only';
      return `Sets the cut depth (${bgPct}%) and starts background prep there (${where}). Keeps ${formatCompactTokens(baseKept)} base + ${formatCompactTokens(runwayKept)} runway = ${formatCompactTokens(totalRawKept)} raw tail.`;
    }
    if (this.focus === 'blocking') {
      return `Swaps in the prepared buffer (or compacts synchronously) once context reaches ${swapPct}%, keeping ${formatCompactTokens(totalRawKept)} raw tail.`;
    }
    if (this.draft.mode === 'blocking') {
      return `On swap: compacts synchronously at ${swapPct}% everywhere with zero wasted background runs. Keeps the same ${formatCompactTokens(totalRawKept)} live tail.`;
    }
    if (this.draft.mode === 'always') {
      return `Always bg: prepares in the background at ${bgPct}% in both interactive TUI and ACP/exec, swapping at ${swapPct}% with ${formatCompactTokens(totalRawKept)} live tail.`;
    }
    return `Auto (default): interactive TUI prepares in the background at ${bgPct}% for 0ms swap; ACP/exec compacts on swap at ${swapPct}% with zero wasted runs. Both keep the same ${formatCompactTokens(totalRawKept)} live tail.`;
  }

  private async save(): Promise<void> {
    if (autoCompactSettingsEqual(this.draft, this.options.initial)) {
      this.options.onClose();
      return;
    }
    this.busy = true;
    this.errorMessage = undefined;
    this.options.requestRender();
    try {
      await this.options.save(this.draft);
      if (!this.disposed) this.options.onClose();
    } catch (error) {
      this.errorMessage =
        error instanceof Error && error.message.trim()
          ? error.message
          : 'Unable to save auto-compaction settings.';
    } finally {
      this.busy = false;
      if (!this.disposed) this.options.requestRender();
    }
  }
}

function clampOptionalInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const rounded = Math.round(value);
  return Math.max(min, Math.min(max, rounded));
}

function renderFractionSlider(fraction: number, cells: number, fillHex: string): string {
  const clamped = Math.max(0, Math.min(1, fraction));
  const filled = Math.max(0, Math.min(cells, Math.round(clamped * cells)));
  const empty = Math.max(0, cells - filled);
  return `${chalk.hex(fillHex)('━'.repeat(filled))}${chalk.hex(colors.dim)('─'.repeat(empty))}`;
}

interface DiagramSegment {
  readonly tokens: number;
  readonly color: string;
  readonly flexible?: boolean;
}

function renderCompressionDiagram(input: {
  readonly mode: TuiAutoCompactMode;
  readonly windowTokens: number;
  readonly bgPercent: number;
  readonly swapPercent: number;
  readonly keepRecentTokens: number;
  readonly retainUserMessages: boolean;
  readonly width: number;
  readonly barRows: 1 | 2;
}): string[] {
  const isLight = getTuiThemeSnapshot().appearance === 'light';
  const palette = isLight
    ? {
        summarized: '#4f46e5',
        summary: '#7c3aed',
        userMsgs: '#0284c7',
        tail: '#0d9488',
        bgRunway: '#059669',
        free: '#cbd5e1',
        overflow: '#e11d48',
        overflowAfter: '#be123c',
      }
    : {
        summarized: '#5b7cfa',
        summary: '#a78bfa',
        userMsgs: '#38bdf8',
        tail: '#2dd4bf',
        bgRunway: '#34d399',
        free: '#2e3748',
        overflow: '#fb7185',
        overflowAfter: '#9f1239',
      };

  const W = input.windowTokens;
  const compact = input.width < 72;
  const labelPrefix = '  Before  ';
  const afterPrefix = '  After   ';
  const blankPrefix = '          ';
  const barCells = Math.max(18, Math.min(46, input.width - (compact ? 26 : 36)));

  const buildStackedBar = (
    prefix: string,
    bar: string,
    topMeta: string,
    bottomMeta: string,
  ): string[] => {
    if (input.barRows === 2) {
      return [
        `${prefix}${bar}  ${topMeta}`,
        `${blankPrefix}${bar}  ${bottomMeta}`,
      ];
    }
    return [`${prefix}${bar}  ${topMeta}`];
  };

  if (input.mode === 'off') {
    const beforeBar = renderSolidSegmentedBar([{ tokens: W, color: palette.overflow }], W, barCells);
    const afterBar = renderSolidSegmentedBar(
      [{ tokens: W, color: palette.overflowAfter }],
      W,
      barCells,
    );
    const limitLabel = formatCompactTokens(W);
    return [
      ...buildStackedBar(
        chalk.bold.hex(colors.text)(labelPrefix),
        beforeBar,
        chalk.bold.hex(colors.error)(`${limitLabel}/${limitLabel} (100% full)`),
        chalk.hex(colors.muted)('hits hard context wall'),
      ),
      `${blankPrefix}${chalk.bold.hex(colors.error)('✕  NO auto-compaction · agent STOPS until manual /compact')}`,
      ...buildStackedBar(
        chalk.bold.hex(colors.error)(afterPrefix),
        afterBar,
        chalk.bold.hex(colors.error)('✕ STOP (overflow)'),
        chalk.hex(colors.dim)('0 free · run /compact'),
      ),
      `  ${chalk.hex(palette.overflow)('■')} ${chalk.hex(colors.muted)('context limit')}   ${chalk.hex(palette.overflowAfter)('■')} ${chalk.hex(colors.error)('stopped / overflow')}`,
    ];
  }

  const swapTokens = Math.max(1, Math.floor((W * input.swapPercent) / 100));
  const bgTokens = Math.max(1, Math.floor((W * input.bgPercent) / 100));
  const reserveTokens = Math.max(0, W - swapTokens);
  const retainedUserBudget = input.retainUserMessages
    ? resolveRetainedUserMessageBudget(W)
    : 0;
  const totalRawKept = resolveBlockingKeepRecentTokens({
    baseKeepRecentTokens: input.keepRecentTokens,
    tokenBudget: W,
    backgroundThresholdRatio: input.bgPercent / 100,
    blockingThresholdRatio: input.swapPercent / 100,
    retainedUserTokens: retainedUserBudget,
  });
  const keptTail = Math.min(input.keepRecentTokens, totalRawKept);
  const keptRunway = Math.max(0, totalRawKept - keptTail);
  const rawRunway = Math.max(0, swapTokens - bgTokens);
  const runwayExceedsCap =
    rawRunway > Math.floor(swapTokens * MAX_READY_TAIL_SHARE);
  const summarizedBefore = Math.max(0, swapTokens - totalRawKept);

  const summaryTokens = Math.max(4_000, Math.min(18_000, Math.round(summarizedBefore * 0.025)));
  const userMsgsTokens = input.retainUserMessages
    ? Math.max(4_000, Math.min(32_000, Math.round(summarizedBefore * 0.05)))
    : 0;
  const afterUsed = Math.min(W, summaryTokens + userMsgsTokens + totalRawKept);
  const afterFree = Math.max(0, W - afterUsed);
  const afterPct = Math.round((afterUsed / W) * 100);

  const beforeSegments: DiagramSegment[] = [
    { tokens: summarizedBefore, color: palette.summarized, flexible: true },
    { tokens: keptTail, color: palette.tail },
    ...(keptRunway > 0 ? [{ tokens: keptRunway, color: palette.bgRunway }] : []),
    { tokens: reserveTokens, color: palette.free, flexible: true },
  ];
  const afterSegments: DiagramSegment[] = [
    { tokens: summaryTokens, color: palette.summary },
    ...(userMsgsTokens > 0 ? [{ tokens: userMsgsTokens, color: palette.userMsgs }] : []),
    { tokens: keptTail, color: palette.tail },
    ...(keptRunway > 0 ? [{ tokens: keptRunway, color: palette.bgRunway }] : []),
    { tokens: afterFree, color: palette.free, flexible: true },
  ];

  const beforeBar = renderSolidSegmentedBar(beforeSegments, W, barCells);
  const afterBar = renderSolidSegmentedBar(afterSegments, W, barCells);

  const beforeTop = `${chalk.hex(colors.text)(`${formatCompactTokens(swapTokens)}/${formatCompactTokens(W)}`)} ${chalk.hex(colors.dim)(`(${input.swapPercent}% swap)`)}`;
  const beforeBottom = runwayExceedsCap
    ? chalk.hex(colors.warning)(`cut @${input.bgPercent}% · runway capped at 40%`)
    : input.mode === 'always'
      ? chalk.hex(palette.bgRunway)(
          `bg @${input.bgPercent}% · +${formatCompactTokens(keptRunway)} runway · TUI + ACP`,
        )
      : input.mode === 'blocking'
        ? chalk.hex(colors.muted)(
            `cut @${input.bgPercent}% · +${formatCompactTokens(keptRunway)} runway · no bg runs`,
          )
        : chalk.hex(palette.bgRunway)(
            `cut @${input.bgPercent}% · +${formatCompactTokens(keptRunway)} runway · bg in TUI only`,
          );

  const tailSummary = `${chalk.hex(colors.text)(`keeps ${formatCompactTokens(totalRawKept)} raw tail`)} ${chalk.hex(colors.dim)(`(${formatCompactTokens(keptTail)} + ${formatCompactTokens(keptRunway)} runway)`)}`;
  const arrowLine = runwayExceedsCap
    ? `${blankPrefix}${chalk.bold.hex(colors.warning)('▼')}  ${chalk.hex(colors.warning)('runway >40% of swap (capped)')} ${chalk.hex(colors.dim)('·')} ${tailSummary}`
    : input.mode === 'always'
      ? `${blankPrefix}${chalk.bold.hex(palette.bgRunway)('▼')}  ${chalk.hex(palette.bgRunway)('0ms bg swap (TUI + ACP)')} ${chalk.hex(colors.dim)('·')} ${tailSummary}`
      : input.mode === 'blocking'
        ? `${blankPrefix}${chalk.bold.hex(colors.warning)('▼')}  ${chalk.hex(colors.warning)('on swap (0 wasted bg runs)')} ${chalk.hex(colors.dim)('·')} ${tailSummary}`
        : `${blankPrefix}${chalk.bold.hex(palette.bgRunway)('▼')}  ${chalk.hex(palette.bgRunway)('TUI: 0ms bg · ACP: on swap')} ${chalk.hex(colors.dim)('·')} ${tailSummary}`;

  const afterTop = `${chalk.hex(colors.text)(`~${formatCompactTokens(afterUsed)}/${formatCompactTokens(W)}`)} ${chalk.hex(colors.dim)(`(${afterPct}% used)`)}`;
  const afterBottom = `${chalk.hex(colors.muted)(`~${formatCompactTokens(afterFree)} free`)} ${chalk.hex(colors.dim)('·')} ${chalk.hex(keptRunway > 0 ? palette.bgRunway : palette.tail)(`${formatCompactTokens(totalRawKept)} raw kept`)}`;

  const legendItems = [
    `${chalk.hex(palette.summarized)('■')} ${chalk.hex(colors.muted)('summarized')}`,
    `${chalk.hex(palette.summary)('■')} ${chalk.hex(colors.muted)('summary')}`,
    ...(input.retainUserMessages
      ? [`${chalk.hex(palette.userMsgs)('■')} ${chalk.hex(colors.muted)('user msgs')}`]
      : []),
    `${chalk.hex(palette.tail)('■')} ${chalk.hex(colors.muted)('base tail')}`,
    ...(keptRunway > 0
      ? [`${chalk.hex(palette.bgRunway)('■')} ${chalk.hex(colors.muted)('+runway')}`]
      : []),
    `${chalk.hex(palette.free)('■')} ${chalk.hex(colors.muted)('free')}`,
  ];

  return [
    ...buildStackedBar(chalk.bold.hex(colors.text)(labelPrefix), beforeBar, beforeTop, beforeBottom),
    arrowLine,
    ...buildStackedBar(chalk.bold.hex(colors.text)(afterPrefix), afterBar, afterTop, afterBottom),
    `  ${legendItems.join('  ')}`,
  ];
}

function renderSolidSegmentedBar(
  rawSegments: readonly DiagramSegment[],
  totalTokens: number,
  totalCells: number,
): string {
  const active = rawSegments.filter((seg) => seg.tokens > 0);
  if (active.length === 0 || totalTokens <= 0 || totalCells <= 0) {
    return '';
  }
  const counts = active.map((seg) =>
    Math.max(1, Math.round((seg.tokens / totalTokens) * totalCells)),
  );
  let sum = counts.reduce((acc, n) => acc + n, 0);
  while (sum > totalCells) {
    let bestIdx = -1;
    let bestCount = 1;
    for (let i = 0; i < counts.length; i += 1) {
      const c = counts[i]!;
      const seg = active[i]!;
      const score = c + (seg.flexible ? 1000 : 0);
      const bestScore = bestIdx >= 0 ? bestCount + (active[bestIdx]!.flexible ? 1000 : 0) : -1;
      if (c > 1 && score > bestScore) {
        bestIdx = i;
        bestCount = c;
      }
    }
    if (bestIdx < 0) break;
    counts[bestIdx] = bestCount - 1;
    sum -= 1;
  }
  while (sum < totalCells) {
    let bestIdx = 0;
    for (let i = 0; i < counts.length; i += 1) {
      const seg = active[i]!;
      if (seg.flexible && !active[bestIdx]!.flexible) {
        bestIdx = i;
      } else if (Boolean(seg.flexible) === Boolean(active[bestIdx]!.flexible) && counts[i]! > counts[bestIdx]!) {
        bestIdx = i;
      }
    }
    counts[bestIdx] = (counts[bestIdx] ?? 0) + 1;
    sum += 1;
  }
  return active
    .map((seg, i) => chalk.hex(seg.color).bgHex(seg.color)('█'.repeat(counts[i] ?? 0)))
    .join('');
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(Math.max(0, Math.round(tokens)));
}
