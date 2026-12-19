import {
  evaluateAdaptiveCompressionTrigger,
  type ContextCompressionStrategyId,
} from '@mavis/context-compaction';
import type {
  AdvisorSessionMode,
  AdvisorStreamSource,
  ContextStrategyPreset,
  SessionContextStrategyPayload,
  StageTrackingMode,
} from '@mavis/protocol/local';

import type {
  TuiAdvisor,
  TuiContextSnapshotResponse,
  TuiSessionUsage,
} from '../../../runtime/port.js';
import { formatTuiActionFailure } from '../../../user-facing-failure.js';
import { Key, matchesKey } from '../../engine/public.js';
import type { Component, Focusable } from '../../rendering/component.js';
import { sanitizeTerminalText } from '../../rendering/terminal-text.js';
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from '../../rendering/text.js';
import { tuiChalk as chalk, tuiColors as colors } from '../../theme/runtime.js';
import type { TuiTodoItem } from '../../todo/model.js';
import { ContextVisualization } from '../../transcript/context-visualization.js';
import { panelLayout } from '../../widgets/panel-frame.js';
import {
  createTuiContextInspection,
  formatTuiContextSnapshot,
  formatTuiStagesInspection,
} from './product-inspection.js';

export type TuiContextPageTab = 'overview' | 'thinker';

export const TUI_CONTEXT_PAGE_TABS: readonly TuiContextPageTab[] = ['overview', 'thinker'];

const TAB_NAMES: Readonly<Record<TuiContextPageTab, string>> = {
  overview: 'Overview',
  thinker: 'Thinker',
};

const CONTEXT_MODE_CYCLE: readonly ContextStrategyPreset[] = ['raw', 'graph', 'fold', 'tail'];
const STAGES_CYCLE: readonly StageTrackingMode[] = ['off', 'track', 'steer'];

const THINKER_RESET_FIELDS = ['contextMode', 'stages'] as const;

interface ChoiceMeta {
  readonly label: string;
  readonly heading: string;
  readonly detail: string;
  readonly tone?: 'default' | 'accent' | 'thinker' | 'warning' | 'danger';
}

const CONTEXT_MODE_META: Readonly<Record<ContextStrategyPreset, ChoiceMeta>> = {
  raw: {
    label: 'Off (raw)',
    heading: 'Context mode · Off (raw) [default]',
    detail:
      'Main model reads the normal conversation history directly. Thinker does not rewrite turns or add extra calls; differs from Graph, Fold, and Tail which run a companion Thinker session.',
    tone: 'default',
  },
  graph: {
    label: 'Graph',
    heading: 'Context mode · Graph (structured work graph)',
    detail:
      'Thinker maintains a live structured work-state graph alongside the main model and folds older Worker turns into compact verified summaries. Saves Worker context on long tasks; differs from Fold (nested summary tree) and Tail (never rewrites history).',
    tone: 'thinker',
  },
  fold: {
    label: 'Fold',
    heading: 'Context mode · Fold (hierarchical tree)',
    detail:
      'Thinker compresses older Worker turns into a hierarchical tree of summaries instead of one flat work graph. Suits long linear investigations; differs from Graph (single living state) and Tail (append-only, no rewrites).',
    tone: 'thinker',
  },
  tail: {
    label: 'Tail',
    heading: 'Context mode · Tail (append-only state)',
    detail:
      'Thinker observes in the background and appends compact state deltas without rewriting Worker history. Preserves 100% of the main model KV cache; differs from Graph and Fold which rewrite older turns to shrink Worker tokens.',
    tone: 'thinker',
  },
};

const STAGES_META: Readonly<Record<StageTrackingMode, ChoiceMeta>> = {
  off: {
    label: 'Off',
    heading: 'Stage tracking · Off [default in raw mode]',
    detail:
      'No stage plan or progress tracking is extracted. Differs from Track (passive checklist for visibility) and Steer (active focus reminders injected into turns).',
    tone: 'default',
  },
  track: {
    label: 'Track',
    heading: 'Stage tracking · Track (observe only)',
    detail:
      'Thinker tracks completed and active task stages in the background for progress visibility and evidence, without injecting guidance into the main model. Differs from Steer, which actively nudges the main model.',
    tone: 'accent',
  },
  steer: {
    label: 'Steer',
    heading: 'Stage tracking · Steer (track + guide)',
    detail:
      'Thinker tracks task stages and injects brief stage-focus reminders into Worker turns to keep long tasks on track. Differs from Track (passive observation only) and Off.',
    tone: 'thinker',
  },
};

const WORKER_COMPACTION_LABELS: Readonly<Record<ContextCompressionStrategyId, string>> = {
  wire_verbatim: 'Standard',
  structured_graph: 'Graph',
  structured_fold: 'Fold',
  structured_tail: 'Tail',
  hybrid_rollover: 'Hybrid rollover',
  segment: 'Segment',
  off: 'Off',
};

const ADVISOR_MODE_LABELS: Readonly<Record<AdvisorSessionMode, string>> = {
  off: 'Off',
  tool: 'On demand',
  verify: 'Verify',
  proactive: 'Regular',
  guarded: 'Commit gate',
  adaptive: 'Adaptive',
};

type ThinkerRowId = 'contextMode' | 'stages' | 'model' | 'reset';

const GRID_FILLED = '⛁';
const GRID_PARTIAL = '⛀';
const GRID_FREE = '⛶';
const GRID_COMPACTION = '⛝';
const COLOR_THINKER = '#2dd4bf';
const LABEL_WIDTH = 20;

export function parseTuiContextPageTab(raw: string | undefined): TuiContextPageTab | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'overview' || normalized === '1') return 'overview';
  if (normalized === 'thinker' || normalized === '2') return 'thinker';
  return undefined;
}

export interface TuiContextPageExtras {
  readonly todos?: readonly TuiTodoItem[];
  readonly usage?: TuiSessionUsage;
  readonly selectedAdvisor?: TuiAdvisor;
  readonly selectedThinker?: { readonly model?: string; readonly effort?: string };
  readonly ptcEnabled?: boolean;
}

export interface TuiContextPagePanelOptions {
  readonly initialTab?: TuiContextPageTab;
  readonly maxRows?: number | (() => number);
  readonly thinkerEnabled?: boolean;
  readonly requestRender: () => void;
  readonly onCancel: () => void;
  readonly onDispose?: () => void;
  readonly onUpdateStrategy?: (
    patch: SessionContextStrategyPayload,
  ) => Promise<SessionContextStrategyPayload | undefined>;
  readonly onOpenThinkerPicker?: () => void | Promise<void>;
}

type ContextPageState =
  | { readonly kind: 'loading'; readonly message: string }
  | { readonly kind: 'ready'; readonly snapshot: TuiContextSnapshotResponse }
  | { readonly kind: 'error'; readonly message: string };

/**
 * Interactive `/context` inspection panel.
 *
 * Shows the Context overview directly when Thinker is off; adds the Thinker
 * settings tab when Thinker is active.
 * - `Tab` / `Shift+Tab` / `1-2` switch tabs when Thinker is active (`←/→` also switch on Overview).
 * - `↑/↓` scroll Overview or select Thinker settings rows.
 * - `←/→` (or `Space`) adjust the focused Thinker setting, with live explanations below.
 * - `Enter` opens `/thinker` or triggers Reset.
 * - `Ctrl+R` resets Thinker session overrides back to defaults.
 */
export class TuiContextPagePanel implements Component, Focusable {
  readonly fullscreenViewport = true;
  readonly capturesViewportInput = true;
  private _focused = false;
  private disposed = false;
  private activeTab: TuiContextPageTab;
  private state: ContextPageState = { kind: 'loading', message: 'Loading context details…' };
  private extras: TuiContextPageExtras = {};
  private strategyOverride: SessionContextStrategyPayload = {};
  private statusMessage = '';
  private mutating = false;
  private scrollOffset = 0;
  private lastPageSize = 1;
  private lastMaxScrollOffset = 0;
  private focusedRowIndex = 0;

  constructor(private readonly options: TuiContextPagePanelOptions) {
    this.activeTab = options.initialTab ?? 'overview';
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
  }

  currentTab(): TuiContextPageTab {
    return this.activeTab;
  }

  setTab(tab: TuiContextPageTab): void {
    if (this.disposed || this.activeTab === tab) return;
    this.activeTab = tab;
    this.focusedRowIndex = 0;
    this.statusMessage = '';
    this.resetScroll();
    this.options.requestRender();
  }

  setSnapshot(snapshot: TuiContextSnapshotResponse, extras?: TuiContextPageExtras): void {
    if (this.disposed) return;
    const wasReady = this.state.kind === 'ready';
    this.state = { kind: 'ready', snapshot };
    if (extras) {
      this.extras = {
        ...this.extras,
        ...extras,
      };
    }
    if (snapshot.strategy !== undefined) {
      this.strategyOverride = { ...snapshot.strategy };
    }
    const visible = this.visibleTabs();
    if (!visible.includes(this.activeTab)) {
      this.activeTab = visible[0] ?? 'overview';
      this.focusedRowIndex = 0;
    }
    this.clampFocus();
    if (!wasReady) this.resetScroll();
    this.options.requestRender();
  }

  setError(message: string): void {
    if (this.disposed) return;
    this.state = { kind: 'error', message };
    this.resetScroll();
    this.options.requestRender();
  }

  handleInput(data: string): void {
    if (this.disposed) return;
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl('c'))) {
      this.options.onCancel();
      return;
    }
    if (matchesKey(data, Key.tab)) {
      if (this.visibleTabs().length > 1) this.cycleTab(1);
      return;
    }
    if (matchesKey(data, Key.shift('tab'))) {
      if (this.visibleTabs().length > 1) this.cycleTab(-1);
      return;
    }
    if (data >= '1' && data <= '9') {
      const tabs = this.visibleTabs();
      if (tabs.length <= 1) return;
      const targetTab = tabs[Number(data) - 1];
      if (targetTab) {
        this.setTab(targetTab);
        return;
      }
    }
    if (matchesKey(data, Key.pageUp)) {
      this.scrollByPage(-1);
      return;
    }
    if (matchesKey(data, Key.pageDown)) {
      this.scrollByPage(1);
      return;
    }

    const rows = this.focusableRows();
    if (rows.length === 0) {
      if (matchesKey(data, Key.right)) {
        if (this.visibleTabs().length > 1) this.cycleTab(1);
        return;
      }
      if (matchesKey(data, Key.left)) {
        if (this.visibleTabs().length > 1) this.cycleTab(-1);
        return;
      }
      if (matchesKey(data, Key.up)) {
        this.scrollByRows(-1);
        return;
      }
      if (matchesKey(data, Key.down)) {
        this.scrollByRows(1);
        return;
      }
      return;
    }

    if (matchesKey(data, Key.up)) {
      if (this.scrollOffset > 0 && this.focusedRowIndex === rows.length - 1) {
        this.scrollByRows(-1);
        return;
      }
      this.focusedRowIndex = Math.max(0, this.focusedRowIndex - 1);
      if (this.focusedRowIndex === 0 && this.scrollOffset > 0) {
        this.scrollOffset = 0;
      }
      this.options.requestRender();
      return;
    }
    if (matchesKey(data, Key.down)) {
      if (this.focusedRowIndex < rows.length - 1) {
        this.focusedRowIndex += 1;
        this.options.requestRender();
        return;
      }
      if (this.lastMaxScrollOffset > 0) {
        this.scrollByRows(1);
      }
      return;
    }

    if (this.mutating || this.state.kind !== 'ready') return;

    if (matchesKey(data, Key.ctrl('r'))) {
      void this.resetActiveTabToDefaults();
      return;
    }

    const focusedRow = rows[this.focusedRowIndex];
    if (!focusedRow) return;

    if (matchesKey(data, Key.left)) {
      this.adjustRow(focusedRow, -1);
      return;
    }
    if (matchesKey(data, Key.right)) {
      this.adjustRow(focusedRow, 1);
      return;
    }
    if (matchesKey(data, Key.space)) {
      this.activateOrCycleRow(focusedRow, true);
      return;
    }
    if (matchesKey(data, Key.enter)) {
      this.activateOrCycleRow(focusedRow, false);
    }
  }

  scrollByRows(delta: number): number {
    const before = this.scrollOffset;
    this.scrollOffset = Math.max(0, Math.min(this.scrollOffset + delta, this.lastMaxScrollOffset));
    if (this.scrollOffset !== before) this.options.requestRender();
    return this.scrollOffset - before;
  }

  scrollByPage(direction: -1 | 1): number {
    return this.scrollByRows(direction * this.lastPageSize);
  }

  invalidate(): void {}

  render(width: number): string[] {
    return this.renderFrame(width, resolveMaxRows(this.options.maxRows));
  }

  renderViewport(width: number, height: number): string[] {
    const viewportRows = Math.max(1, Math.floor(height));
    const configuredRows = resolveMaxRows(this.options.maxRows);
    return this.renderFrame(
      width,
      configuredRows === undefined ? viewportRows : Math.min(viewportRows, configuredRows),
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.options.onDispose?.();
  }

  private focusableRows(): readonly ThinkerRowId[] {
    if (this.state.kind !== 'ready' || this.activeTab !== 'thinker') return [];
    const rows: ThinkerRowId[] = ['contextMode', 'stages'];
    if (this.options.onOpenThinkerPicker) rows.push('model');
    rows.push('reset');
    return rows;
  }

  private clampFocus(): void {
    const rows = this.focusableRows();
    if (rows.length === 0) {
      this.focusedRowIndex = 0;
      return;
    }
    this.focusedRowIndex = Math.max(0, Math.min(this.focusedRowIndex, rows.length - 1));
  }

  private focusedRow(): ThinkerRowId | undefined {
    const rows = this.focusableRows();
    return rows[Math.max(0, Math.min(this.focusedRowIndex, Math.max(0, rows.length - 1)))];
  }

  private adjustRow(row: ThinkerRowId, delta: -1 | 1): void {
    if (row === 'contextMode') {
      const next = stepValue(CONTEXT_MODE_CYCLE, this.effectiveContextMode(), delta);
      void this.applyStrategyPatch(
        { contextMode: next },
        `Context mode → ${CONTEXT_MODE_META[next].label}`,
      );
      return;
    }
    if (row === 'stages') {
      const next = stepValue(STAGES_CYCLE, this.effectiveStages(), delta);
      void this.applyStrategyPatch({ stages: next }, `Stage tracking → ${STAGES_META[next].label}`);
    }
  }

  private activateOrCycleRow(row: ThinkerRowId, fromSpace: boolean): void {
    if (row === 'reset') {
      void this.resetActiveTabToDefaults();
      return;
    }
    if (row === 'model') {
      if (this.activeTab === 'thinker' && this.options.onOpenThinkerPicker) {
        this.options.onCancel();
        void this.options.onOpenThinkerPicker();
      }
      return;
    }
    if (fromSpace || row === 'contextMode' || row === 'stages') {
      this.adjustRow(row, 1);
    }
  }

  private async resetActiveTabToDefaults(): Promise<void> {
    if (this.activeTab !== 'thinker') return;
    if (!this.isThinkerCustomized()) {
      this.statusMessage = 'Thinker settings are already at defaults.';
      this.options.requestRender();
      return;
    }
    await this.applyStrategyPatch(
      { clearFields: [...THINKER_RESET_FIELDS] },
      'Thinker settings reset to defaults',
    );
  }

  private isThinkerActive(): boolean {
    if (this.options.thinkerEnabled === true) return true;
    if (this.state.kind === 'ready' && this.state.snapshot.structurer !== undefined) return true;
    if (this.effectiveContextMode() !== 'raw' || this.effectiveStages() !== 'off') return true;
    if (this.extras.usage?.bySource?.some((row) => row.source === 'thinker' && row.requests > 0)) {
      return true;
    }
    return false;
  }

  private isAdvisorActive(): boolean {
    if (this.effectiveAdvisorMode() !== 'off') return true;
    if (this.extras.selectedAdvisor?.enabled) return true;
    if (
      this.state.kind === 'ready' &&
      (this.state.snapshot.advisor?.enabled || (this.state.snapshot.advisor?.reviewCount ?? 0) > 0)
    ) {
      return true;
    }
    if (this.extras.usage?.bySource?.some((row) => row.source === 'advisor' && row.requests > 0)) {
      return true;
    }
    return false;
  }

  private defaultStagesForPreset(preset: ContextStrategyPreset): StageTrackingMode {
    return preset === 'tail' ? 'track' : preset !== 'raw' ? 'steer' : 'off';
  }

  private isThinkerCustomized(): boolean {
    const s = this.effectiveStrategy();
    const preset = this.effectiveContextMode();
    return (
      (s.contextMode !== undefined && s.contextMode !== 'raw') ||
      (s.stages !== undefined && s.stages !== this.defaultStagesForPreset(preset))
    );
  }

  private visibleTabs(): readonly TuiContextPageTab[] {
    return this.isThinkerActive() ? ['overview', 'thinker'] : ['overview'];
  }

  private cycleTab(delta: -1 | 1): void {
    const tabs = this.visibleTabs();
    if (tabs.length <= 1) return;
    const idx = tabs.indexOf(this.activeTab);
    const nextIdx = (idx + delta + tabs.length) % tabs.length;
    this.setTab(tabs[nextIdx] ?? 'overview');
  }

  private async applyStrategyPatch(
    patch: SessionContextStrategyPayload,
    label: string,
  ): Promise<void> {
    if (!this.options.onUpdateStrategy) {
      this.statusMessage = 'Session strategy updates are unavailable in this runtime.';
      this.options.requestRender();
      return;
    }
    this.mutating = true;
    this.statusMessage = `Updating ${label}…`;
    this.options.requestRender();
    try {
      const updated = await this.options.onUpdateStrategy(patch);
      if (this.disposed) return;
      const nextStrategy = mergeStrategyWithClear(this.effectiveStrategy(), patch, updated);
      this.strategyOverride = nextStrategy;
      if (this.state.kind === 'ready') {
        this.state = {
          kind: 'ready',
          snapshot: {
            ...this.state.snapshot,
            strategy: nextStrategy,
          },
        };
      }
      this.clampFocus();
      this.statusMessage = `Session updated: ${label}`;
    } catch (error) {
      if (this.disposed) return;
      this.statusMessage = formatTuiActionFailure(error, {
        summary: `Couldn't apply ${label}.`,
        nextStep: 'Retry.',
      });
    } finally {
      this.mutating = false;
      if (!this.disposed) this.options.requestRender();
    }
  }

  private effectiveStrategy(): SessionContextStrategyPayload {
    const base = this.state.kind === 'ready' ? this.state.snapshot.strategy : undefined;
    return {
      ...(base ?? {}),
      ...this.strategyOverride,
    };
  }

  private effectiveContextMode(): ContextStrategyPreset {
    const strategy = this.effectiveStrategy();
    if (strategy.contextMode) return strategy.contextMode;
    if (strategy.workerCompaction === 'structured_graph') return 'graph';
    if (strategy.workerCompaction === 'structured_fold') return 'fold';
    if (strategy.workerCompaction === 'structured_tail') return 'tail';
    const structMode = this.state.kind === 'ready' ? this.state.snapshot.structurer?.mode : undefined;
    if (structMode === 'tree_fold') return 'fold';
    if (structMode === 'living' || structMode === 'shelf') return 'graph';
    return 'raw';
  }

  private effectiveStages(): StageTrackingMode {
    const strategy = this.effectiveStrategy();
    if (strategy.stages) return strategy.stages;
    const snap = this.state.kind === 'ready' ? this.state.snapshot : undefined;
    if (snap?.structurer?.stageGuidance) return 'steer';
    if (snap?.structurer && snap.structurer.subtasks.length > 0) return 'track';
    const mode = this.effectiveContextMode();
    return mode === 'tail' ? 'track' : mode !== 'raw' ? 'steer' : 'off';
  }

  private effectiveWorkerCompaction(): ContextCompressionStrategyId {
    const strategy = this.effectiveStrategy();
    if (strategy.workerCompaction) return strategy.workerCompaction;
    const fromStruct =
      this.state.kind === 'ready'
        ? this.state.snapshot.structurer?.workerCompactionStrategy
        : undefined;
    if (fromStruct) return fromStruct;
    const mode = this.effectiveContextMode();
    if (mode === 'graph') return 'structured_graph';
    if (mode === 'fold') return 'structured_fold';
    if (mode === 'tail') return 'structured_tail';
    return 'wire_verbatim';
  }

  private effectiveAdvisorMode(): AdvisorSessionMode {
    const strategy = this.effectiveStrategy();
    if (strategy.advisorMode) return strategy.advisorMode;
    if (strategy.advisorModel === 'off') return 'off';
    const advisorSnap = this.state.kind === 'ready' ? this.state.snapshot.advisor : undefined;
    if (advisorSnap?.mode) return advisorSnap.mode;
    if (advisorSnap?.enabled || this.extras.selectedAdvisor?.enabled) return 'tool';
    return 'off';
  }

  private effectiveAdvisorSource(): AdvisorStreamSource {
    const strategy = this.effectiveStrategy();
    if (strategy.advisorSource) return strategy.advisorSource;
    const advisorSnap = this.state.kind === 'ready' ? this.state.snapshot.advisor : undefined;
    return advisorSnap?.source ?? 'auto';
  }

  private renderFrame(rawWidth: number, maxRows: number | undefined): string[] {
    const width = Math.max(0, Math.floor(rawWidth));
    if (width === 0) return [];
    this.clampFocus();
    const baseFooter = this.buildFooterHint(false);
    const initial = panelLayout(width, maxRows, baseFooter);
    const pinnedHeader = this.renderPinnedHeader(initial.contentWidth);
    const contentLines = this.renderTabContent(initial.contentWidth);
    const maxBodyVisible = Math.max(1, initial.bodyHeight - pinnedHeader.length);
    const scrollable = contentLines.length > maxBodyVisible;
    const progress = (start: number, end: number) =>
      `${start}-${end}/${contentLines.length} · ${this.buildFooterHint(true)}`;
    const layout = scrollable
      ? panelLayout(width, maxRows, progress(contentLines.length, contentLines.length))
      : initial;
    const pageSize = Math.max(1, layout.bodyHeight - pinnedHeader.length);
    this.scrollOffset = Math.max(
      0,
      Math.min(this.scrollOffset, Math.max(0, contentLines.length - pageSize)),
    );
    this.lastPageSize = pageSize;
    this.lastMaxScrollOffset = Math.max(0, contentLines.length - pageSize);
    const footer =
      this.lastMaxScrollOffset > 0
        ? progress(
            this.scrollOffset + 1,
            Math.min(contentLines.length, this.scrollOffset + pageSize),
          )
        : baseFooter;
    const visibleBody = [
      ...pinnedHeader,
      ...contentLines.slice(this.scrollOffset, this.scrollOffset + pageSize),
    ];
    return panelLayout(width, maxRows, footer).render({
      title: 'Context',
      ...(this.state.kind === 'ready'
        ? { meta: this.state.snapshot.status.toUpperCase() }
        : {}),
      body: visibleBody,
    });
  }

  private buildFooterHint(scrollable: boolean): string {
    const tabs = this.visibleTabs();
    const actions: string[] = [];
    if (this.activeTab === 'overview' || this.state.kind !== 'ready') {
      if (tabs.length > 1) actions.push(`Tab/←→/1-${String(tabs.length)} tabs`);
      if (scrollable) actions.push('↑↓ scroll');
      actions.push('Esc close');
      return actions.join(' · ');
    }
    const row = this.focusedRow();
    actions.push('↑↓ select');
    if (row === 'reset') {
      actions.push('Enter reset');
    } else if (row === 'model') {
      actions.push('Enter open');
    } else {
      actions.push('←/→ change');
    }
    actions.push('Ctrl+R reset', `Tab/1-${String(tabs.length)} tabs`, 'Esc close');
    return actions.join(' · ');
  }

  private renderPinnedHeader(width: number): string[] {
    const safeWidth = Math.max(1, width);
    const visibleTabs = this.visibleTabs();
    const lines: string[] = [];
    if (visibleTabs.length > 1) {
      const tabs = visibleTabs
        .map((tab, index) => {
          const label = `${String(index + 1)} ${TAB_NAMES[tab]}`;
          return tab === this.activeTab
            ? chalk.bold.hex(colors.signal)(`[${label}]`)
            : chalk.hex(colors.muted)(` ${label} `);
        })
        .join('  ');
      lines.push(
        truncateToWidth(tabs, safeWidth, '…'),
        chalk.hex(colors.line)('─'.repeat(safeWidth)),
      );
    }
    if (this.statusMessage) {
      lines.push(
        truncateToWidth(chalk.hex(colors.accent)(cleanInline(this.statusMessage)), safeWidth, '…'),
      );
    }
    return lines;
  }

  private renderTabContent(width: number): string[] {
    const safeWidth = Math.max(1, width);
    if (this.state.kind === 'loading') {
      return wrapMultiline(chalk.hex(colors.muted)(cleanText(this.state.message)), safeWidth);
    }
    if (this.state.kind === 'error') {
      return wrapMultiline(chalk.hex(colors.error)(cleanText(this.state.message)), safeWidth);
    }
    const snapshot = this.state.snapshot;
    if (this.activeTab === 'overview') return this.renderOverviewTab(snapshot, safeWidth);
    return this.renderThinkerTab(snapshot, safeWidth);
  }

  private renderOverviewTab(snapshot: TuiContextSnapshotResponse, width: number): string[] {
    const lines: string[] = [];
    const effectiveSnapshot: TuiContextSnapshotResponse = {
      ...snapshot,
      strategy: this.effectiveStrategy(),
    };
    const inspection = createTuiContextInspection(effectiveSnapshot);
    if (inspection?.visualization?.kind === 'context') {
      lines.push(...new ContextVisualization(inspection.visualization).render(width));
    } else {
      lines.push(
        ...wrapMultiline(chalk.hex(colors.muted)(formatTuiContextSnapshot(effectiveSnapshot)), width),
      );
    }

    lines.push('', ...this.renderThreeLayerStackCard(effectiveSnapshot, width));

    const usage = this.extras.usage;
    if (usage?.bySource && usage.bySource.length > 0) {
      lines.push('', ...renderUsageBySourceCard(usage, width));
    }

    return lines.map((line) => truncateToWidth(line, width, chalk.hex(colors.dim)('…')));
  }

  private renderThreeLayerStackCard(
    snapshot: TuiContextSnapshotResponse,
    width: number,
  ): string[] {
    const workerModel = snapshot.model
      ? `${safeInline(snapshot.model.provider)}/${safeInline(snapshot.model.id)}`
      : 'not selected';
    const workerStrategy = this.effectiveWorkerCompaction();
    const workerUsage = snapshot.contextUsage
      ? `${formatCompact(snapshot.contextUsage.usedTokens)}/${formatCompact(snapshot.contextUsage.contextWindowTokens)}`
      : snapshot.status === 'live'
        ? 'active'
        : 'idle';

    const thinkerActive = this.isThinkerActive();
    const advisorActive = this.isAdvisorActive();
    const showAdvisor = advisorActive && (snapshot.advisor?.reviewCount ?? 0) > 0;
    const multiContext = thinkerActive || showAdvisor;

    const strategy = this.effectiveStrategy();
    const runtimeBits: string[] = [];
    if (this.extras.ptcEnabled === true) {
      runtimeBits.push('PTC:on');
    }
    if (strategy.toolOutputMode && strategy.toolOutputMode !== 'raw') {
      runtimeBits.push(`tool-output:${strategy.toolOutputMode}`);
    }
    if (strategy.structuralGuards) {
      runtimeBits.push('guards:on');
    }

    const heading =
      thinkerActive && showAdvisor ? '3-Layer Context Stack' : 'Active Contexts';
    const primaryLabel = multiContext ? '● Worker ' : '● Session';
    const rows = [
      chalk.bold.hex(colors.text)(heading),
      truncateToWidth(
        `${chalk.hex(colors.signal)(primaryLabel)}  ${chalk.hex(colors.text)(workerModel)} ${chalk.hex(colors.dim)('·')} ${chalk.hex(colors.accent)(WORKER_COMPACTION_LABELS[workerStrategy])} ${chalk.hex(colors.dim)(`· ${workerUsage}`)}`,
        width,
        '…',
      ),
    ];

    if (thinkerActive) {
      const thinkerPreset = this.effectiveContextMode();
      const stagesMode = this.effectiveStages();
      const thinkerModel =
        snapshot.structurer?.modelId ??
        this.effectiveStrategy().thinkerModel ??
        this.extras.selectedThinker?.model ??
        'same as Worker';
      const thinkerState = snapshot.structurer
        ? `${snapshot.structurer.flushCount} flush${snapshot.structurer.flushCount === 1 ? '' : 'es'}`
        : thinkerPreset !== 'raw' || stagesMode !== 'off'
          ? 'standby'
          : 'off';
      rows.push(
        truncateToWidth(
          `${chalk.hex(COLOR_THINKER)('◈ Thinker')}  ${chalk.hex(colors.text)(thinkerModel)} ${chalk.hex(colors.dim)('·')} ${chalk.hex(COLOR_THINKER)(`${thinkerPreset} / stages:${stagesMode}`)} ${chalk.hex(colors.dim)(`· ${thinkerState}`)}`,
          width,
          '…',
        ),
      );
    }

    if (showAdvisor) {
      const advisorMode = this.effectiveAdvisorMode();
      const advisorModel = this.resolveAdvisorModelLabel(snapshot);
      const advisorSource = this.effectiveAdvisorSource();
      const reviewCount = snapshot.advisor?.reviewCount ?? 0;
      const modeDetail =
        thinkerActive || advisorSource !== 'auto'
          ? `${ADVISOR_MODE_LABELS[advisorMode]} (${advisorSource})`
          : ADVISOR_MODE_LABELS[advisorMode];
      rows.push(
        truncateToWidth(
          `${chalk.hex(advisorMode === 'off' ? colors.dim : colors.warning)('◆ Advisor')}  ${chalk.hex(colors.text)(advisorModel)} ${chalk.hex(colors.dim)('·')} ${chalk.hex(advisorMode === 'off' ? colors.dim : colors.warning)(modeDetail)} ${chalk.hex(colors.dim)(`· ${reviewCount} review${reviewCount === 1 ? '' : 's'}`)}`,
          width,
          '…',
        ),
      );
    }
    if (runtimeBits.length > 0) {
      rows.push(
        truncateToWidth(
          `${chalk.hex(colors.accent)('◇ Runtime')}  ${chalk.hex(colors.text)(runtimeBits.join(' · '))}`,
          width,
          '…',
        ),
      );
    }
    return rows;
  }

  private renderThinkerTab(snapshot: TuiContextSnapshotResponse, width: number): string[] {
    const s = snapshot.structurer;
    const strategy = this.effectiveStrategy();
    const preset = this.effectiveContextMode();
    const stages = this.effectiveStages();
    const focused = this.focusedRow();
    const modelLabel =
      s?.modelId ??
      strategy.thinkerModel ??
      this.extras.selectedThinker?.model ??
      'Same as Worker';
    const effortLabel =
      s?.effort ?? strategy.thinkerEffort ?? this.extras.selectedThinker?.effort ?? 'default';

    const lines: string[] = [
      `${chalk.bold.hex(colors.text)('Companion Thinker')} ${chalk.hex(colors.dim)('·')} ${chalk.hex(COLOR_THINKER)(CONTEXT_MODE_META[preset].label)} ${chalk.hex(colors.dim)('·')} ${chalk.hex(colors.muted)(`stages: ${STAGES_META[stages].label}`)}`,
      '',
      renderChoiceSettingRow({
        label: 'Context mode',
        focused: focused === 'contextMode',
        options: CONTEXT_MODE_CYCLE,
        active: preset,
        meta: CONTEXT_MODE_META,
        isCustom: strategy.contextMode !== undefined && strategy.contextMode !== 'raw',
        width,
      }),
      renderChoiceSettingRow({
        label: 'Stage tracking',
        focused: focused === 'stages',
        options: STAGES_CYCLE,
        active: stages,
        meta: STAGES_META,
        isCustom: strategy.stages !== undefined && strategy.stages !== this.defaultStagesForPreset(preset),
        width,
      }),
    ];

    if (this.options.onOpenThinkerPicker) {
      lines.push(
        renderActionSettingRow({
          label: 'Thinker model',
          focused: focused === 'model',
          value: `${safeInline(modelLabel)} (${safeInline(effortLabel)})`,
          cta: 'Enter → /thinker',
          width,
        }),
      );
    }

    lines.push(
      '',
      renderResetButtonRow({
        label: 'Reset Thinker to defaults',
        focused: focused === 'reset',
        isCustomized: this.isThinkerCustomized(),
      }),
      '',
      ...renderExplanationBox(this.describeThinkerFocus(focused, preset, stages), width),
    );

    const rawThinkerAdvisor = strategy.thinkerAdvisorModel?.trim();
    const thinkerAdvisorLower = rawThinkerAdvisor?.toLowerCase();
    const thinkerAdvisorEnabled =
      Boolean(rawThinkerAdvisor) &&
      thinkerAdvisorLower !== 'off' &&
      thinkerAdvisorLower !== 'none';
    const thinkerAdvisorEffort = strategy.thinkerAdvisorEffort?.trim() || 'medium';

    lines.push('', chalk.hex(colors.line)('─'.repeat(Math.max(1, width))), '');
    if (thinkerAdvisorEnabled) {
      lines.push(
        keyValueRow(
          'Thinker Advisor',
          `${safeInline(rawThinkerAdvisor!)} (${safeInline(thinkerAdvisorEffort)})`,
          colors.warning,
        ),
      );
    }
    lines.push(
      keyValueRow('Companion session', s ? safeInline(s.sessionId) : 'not started yet'),
    );

    if (s) {
      const activityBits = [`${s.flushCount} flush${s.flushCount === 1 ? '' : 'es'}`];
      if (s.rolloverCount !== undefined) {
        activityBits.push(`${s.rolloverCount} rollover${s.rolloverCount === 1 ? '' : 's'}`);
      }
      lines.push(keyValueRow('Activity', activityBits.join(' · ')));
      if (s.tokensBefore !== undefined && s.tokensAfter !== undefined) {
        const saved = Math.max(0, s.tokensBefore - s.tokensAfter);
        const savedPct =
          s.tokensBefore > 0 ? Math.round((saved / s.tokensBefore) * 100) : 0;
        lines.push(
          keyValueRow(
            'Worker savings',
            `${formatCompact(s.tokensBefore)} → ${formatCompact(s.tokensAfter)} (${savedPct}% reduced)`,
            saved > 0 ? colors.success : colors.muted,
          ),
        );
      }

      if (s.usedTokens !== undefined && s.contextWindowTokens && s.contextWindowTokens > 0) {
        lines.push('', ...renderThinkerContextGrid(s, width));
      }
    } else {
      lines.push(
        '',
        ...wrapMultiline(
          chalk.hex(colors.muted)(
            preset === 'raw' && stages === 'off'
              ? 'Thinker is currently off for this session. Use ←/→ on Context mode or Stage tracking above to enable it.'
              : 'Thinker is armed for this session and will populate its companion context on the next turn.',
          ),
          width,
        ),
      );
    }

    lines.push('', chalk.bold.hex(colors.text)('Stage Plan & Progress'));
    const stagesText = formatTuiStagesInspection({
      structurer: s,
      todos: this.extras.todos,
      width,
    });
    lines.push(...stagesText.split('\n'));

    return lines.map((line) => truncateToWidth(line, width, chalk.hex(colors.dim)('…')));
  }

  private describeThinkerFocus(
    focused: ThinkerRowId | undefined,
    preset: ContextStrategyPreset,
    stages: StageTrackingMode,
  ): { readonly heading: string; readonly detail: string; readonly tone?: ChoiceMeta['tone'] } {
    if (focused === 'stages') return STAGES_META[stages];
    if (focused === 'model') {
      return {
        heading: 'Thinker model & effort',
        detail:
          'Choose which model and reasoning effort power the companion Thinker session separately from the main Worker model. Press Enter to open /thinker.',
        tone: 'accent',
      };
    }
    if (focused === 'reset') {
      return {
        heading: 'Reset Thinker overrides',
        detail:
          'Clears session-level Context mode and Stage tracking overrides back to your profile defaults (Ctrl+R).',
        tone: 'default',
      };
    }
    return CONTEXT_MODE_META[preset];
  }

  private resolveAdvisorModelLabel(snapshot: TuiContextSnapshotResponse): string {
    const strategyModel = this.effectiveStrategy().advisorModel;
    if (strategyModel && strategyModel !== 'off') return strategyModel;
    if (snapshot.advisor?.model) return snapshot.advisor.model;
    if (this.extras.selectedAdvisor?.providerId && this.extras.selectedAdvisor?.modelId) {
      return `${this.extras.selectedAdvisor.providerId}/${this.extras.selectedAdvisor.modelId}`;
    }
    return 'not configured';
  }

  private resetScroll(): void {
    this.scrollOffset = 0;
    this.lastPageSize = 1;
    this.lastMaxScrollOffset = 0;
  }
}

function mergeStrategyWithClear(
  current: SessionContextStrategyPayload,
  patch: SessionContextStrategyPayload,
  updated: SessionContextStrategyPayload | undefined,
): SessionContextStrategyPayload {
  const next: Record<string, unknown> = { ...current };
  if (Array.isArray(patch.clearFields)) {
    for (const field of patch.clearFields) {
      delete next[field];
    }
  }
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'clearFields') continue;
    if (value === null || value === undefined) delete next[key];
    else next[key] = value;
  }
  if (updated) {
    const returnedEntries = Object.entries(updated).filter(([key]) => key !== 'clearFields');
    if (Array.isArray(patch.clearFields) && returnedEntries.length === 0) {
      return next as SessionContextStrategyPayload;
    }
    for (const [key, value] of returnedEntries) {
      if (value === null || value === undefined) delete next[key];
      else next[key] = value;
    }
  }
  return next as SessionContextStrategyPayload;
}

function toneColor(tone: ChoiceMeta['tone']): string {
  if (tone === 'danger') return colors.error;
  if (tone === 'warning') return colors.warning;
  if (tone === 'thinker') return COLOR_THINKER;
  if (tone === 'accent') return colors.success;
  return colors.signal;
}

function renderChoiceSettingRow<T extends string>(params: {
  readonly label: string;
  readonly focused: boolean;
  readonly options: readonly T[];
  readonly active: T;
  readonly meta: Readonly<Record<T, ChoiceMeta>>;
  readonly isCustom: boolean;
  readonly width: number;
}): string {
  const prefix = params.focused ? chalk.bold.hex(colors.signal)('› ') : '  ';
  const paddedLabel = params.label.padEnd(LABEL_WIDTH);
  const labelText = params.focused
    ? chalk.bold.hex(colors.signal)(paddedLabel)
    : chalk.hex(colors.muted)(paddedLabel);
  const tag = params.isCustom
    ? chalk.hex(colors.warning)('· custom')
    : chalk.hex(colors.dim)('· default');

  const pills = params.options
    .map((option) => {
      const item = params.meta[option];
      const active = option === params.active;
      if (active) {
        const color = toneColor(item.tone);
        return chalk.bold.hex(color)(`● ${item.label}`);
      }
      return chalk.hex(colors.dim)(`○ ${item.label}`);
    })
    .join('  ');

  const fullLine = `${prefix}${labelText} ${pills}  ${tag}`;
  if (visibleWidth(fullLine) <= params.width) {
    return fullLine;
  }

  const activeItem = params.meta[params.active];
  const activeColor = toneColor(activeItem.tone);
  const idx = Math.max(0, params.options.indexOf(params.active));
  const compactValue = `${chalk.hex(params.focused ? colors.signal : colors.dim)('‹')} ${chalk.bold.hex(activeColor)(activeItem.label)} ${chalk.hex(params.focused ? colors.signal : colors.dim)('›')} ${chalk.hex(colors.dim)(`(${String(idx + 1)}/${String(params.options.length)})`)}`;
  return `${prefix}${labelText} ${compactValue}  ${tag}`;
}

function renderActionSettingRow(params: {
  readonly label: string;
  readonly focused: boolean;
  readonly value: string;
  readonly cta: string;
  readonly width: number;
}): string {
  const prefix = params.focused ? chalk.bold.hex(colors.signal)('› ') : '  ';
  const paddedLabel = params.label.padEnd(LABEL_WIDTH);
  const labelText = params.focused
    ? chalk.bold.hex(colors.signal)(paddedLabel)
    : chalk.hex(colors.muted)(paddedLabel);
  const valueText = chalk.hex(params.focused ? colors.text : colors.muted)(params.value);
  const ctaText = params.focused
    ? chalk.bold.hex(colors.signal)(`[${params.cta}]`)
    : chalk.hex(colors.dim)(`[${params.cta}]`);
  const fullLine = `${prefix}${labelText} ${valueText}  ${ctaText}`;
  if (visibleWidth(fullLine) <= params.width) return fullLine;
  return `${prefix}${labelText} ${ctaText}`;
}

function renderResetButtonRow(params: {
  readonly label: string;
  readonly focused: boolean;
  readonly isCustomized: boolean;
}): string {
  const prefix = params.focused ? chalk.bold.hex(colors.signal)('› ') : '  ';
  if (!params.isCustomized) {
    const button = params.focused
      ? chalk.hex(colors.muted)(`[ ↺ ${params.label} ]`)
      : chalk.hex(colors.dim)(`[ ↺ ${params.label} ]`);
    return `${prefix}${button}  ${chalk.hex(colors.dim)('already default')}`;
  }
  const button = params.focused
    ? chalk.bold.hex(colors.warning)(`[ ↺ ${params.label} ]`)
    : chalk.hex(colors.text)(`[ ↺ ${params.label} ]`);
  return `${prefix}${button}`;
}

function renderExplanationBox(
  info: { readonly heading: string; readonly detail: string; readonly tone?: ChoiceMeta['tone'] },
  width: number,
): string[] {
  const accent = toneColor(info.tone);
  const bar = chalk.hex(accent)('│');
  const innerWidth = Math.max(12, width - 2);
  const headingLines = wrapTextWithAnsi(chalk.bold.hex(accent)(info.heading), innerWidth);
  const detailLines = wrapTextWithAnsi(chalk.hex(colors.muted)(info.detail), innerWidth);
  return [...headingLines, ...detailLines].map((line) => `${bar} ${line}`);
}

function renderThinkerContextGrid(
  s: NonNullable<TuiContextSnapshotResponse['structurer']>,
  width: number,
): string[] {
  const windowTokens = s.contextWindowTokens ?? 0;
  const usedTokens = Math.max(0, s.usedTokens ?? 0);
  if (windowTokens <= 0) return [];
  const trigger = evaluateAdaptiveCompressionTrigger({
    usedTokens,
    contextWindowTokens: windowTokens,
  });
  const reserveTokens = Math.min(
    Math.max(0, windowTokens - Math.min(windowTokens, usedTokens)),
    Math.max(0, windowTokens - trigger.blockingThresholdTokens),
  );
  const columns = width >= 60 ? 10 : 5;
  const rows = 5;
  const totalCells = columns * rows;
  const exactUsed = Math.min(1, usedTokens / windowTokens) * totalCells;
  const usedCells = Math.min(totalCells, exactUsed > 0 ? Math.ceil(exactUsed) : 0);
  const reserveCells = Math.min(
    totalCells - usedCells,
    Math.max(0, Math.round(Math.min(1, reserveTokens / windowTokens) * totalCells)),
  );
  const freeCells = Math.max(0, totalCells - usedCells - reserveCells);

  const cells: string[] = [];
  for (let i = 0; i < usedCells; i += 1) {
    const isPartial =
      i === usedCells - 1 &&
      exactUsed - Math.floor(exactUsed) > 0 &&
      exactUsed - Math.floor(exactUsed) < 0.7;
    cells.push(chalk.hex(COLOR_THINKER)(isPartial ? GRID_PARTIAL : GRID_FILLED));
  }
  for (let i = 0; i < freeCells; i += 1) {
    cells.push(chalk.hex(colors.dim)(GRID_FREE));
  }
  for (let i = 0; i < reserveCells; i += 1) {
    cells.push(chalk.hex(colors.warning)(GRID_COMPACTION));
  }

  const gridLines: string[] = [];
  for (let r = 0; r < rows; r += 1) {
    gridLines.push(cells.slice(r * columns, (r + 1) * columns).join(' '));
  }

  const legendLines = [
    `${chalk.bold.hex(colors.text)(formatCompact(usedTokens))}${chalk.hex(colors.dim)(`/${formatCompact(windowTokens)} tokens (${formatPercent(usedTokens, windowTokens)} used)`)}`,
    `${chalk.hex(COLOR_THINKER)(GRID_FILLED)} ${chalk.hex(colors.text)('Thinker context')}: ${chalk.hex(colors.dim)(formatCompact(usedTokens))}`,
    `${chalk.hex(colors.dim)(GRID_FREE)} ${chalk.hex(colors.text)('Headroom')}: ${chalk.hex(colors.dim)(formatCompact(Math.max(0, trigger.backgroundThresholdTokens - usedTokens)))}`,
    `${chalk.hex(colors.warning)(GRID_COMPACTION)} ${chalk.hex(colors.muted)('Adaptive trigger')}: ${chalk.hex(colors.dim)(`bg ${Math.round(trigger.backgroundRatio * 100)}% (${formatCompact(trigger.backgroundThresholdTokens)}) · swap ${Math.round(trigger.blockingRatio * 100)}% (${formatCompact(trigger.blockingThresholdTokens)})`)}`,
  ];

  if (width < 52) {
    return [...gridLines, '', ...legendLines];
  }
  const gridWidth = columns * 2 - 1;
  const out: string[] = [];
  const lineCount = Math.max(gridLines.length, legendLines.length);
  for (let i = 0; i < lineCount; i += 1) {
    const left = gridLines[i] ?? ' '.repeat(gridWidth);
    const right = legendLines[i] ?? '';
    out.push(right ? `${left}   ${right}` : left);
  }
  return out;
}

function renderUsageBySourceCard(usage: TuiSessionUsage, width: number): string[] {
  const bySource = usage.bySource ?? [];
  if (bySource.length === 0) return [];
  const onlyWorker = bySource.every((row) => row.source === 'worker');
  const lines: string[] = [chalk.bold.hex(colors.text)('Token Usage by Agent')];
  for (const row of bySource) {
    const label = onlyWorker ? safeInline(row.model) : `${safeInline(row.model)} (${row.source})`;
    const total = formatCompact(row.totalTokens);
    const reqs = `${row.requests} req${row.requests === 1 ? '' : 's'}`;
    const cost = row.costUsd > 0 ? ` · $${row.costUsd.toFixed(4)}` : '';
    lines.push(
      truncateToWidth(
        `  ${chalk.hex(colors.text)(label)} ${chalk.hex(colors.dim)(`· ${reqs} · ${total} tok${cost}`)}`,
        width,
        '…',
      ),
    );
  }
  const totals = usage.totalWithBuiltins ?? usage.summary;
  if (totals?.totalTokens !== undefined && totals.totalTokens > 0) {
    const cost =
      totals.costUsd !== undefined && totals.costUsd > 0
        ? ` · $${totals.costUsd.toFixed(4)}`
        : '';
    lines.push(
      truncateToWidth(
        `  ${chalk.bold.hex(colors.signal)('Total')} ${chalk.hex(colors.muted)(`${formatCompact(totals.totalTokens)} tok${cost}`)}`,
        width,
        '…',
      ),
    );
  }
  return lines;
}

function keyValueRow(label: string, value: string, valueColor = colors.text): string {
  const padded = `${label}:`.padEnd(LABEL_WIDTH);
  return `${chalk.hex(colors.muted)(padded)} ${chalk.hex(valueColor)(value)}`;
}

function stepValue<T>(list: readonly T[], current: T, delta: -1 | 1): T {
  const index = list.indexOf(current);
  const start = index >= 0 ? index : 0;
  const next = list[(start + delta + list.length) % list.length];
  return next !== undefined ? next : current;
}

function resolveMaxRows(value: number | (() => number) | undefined): number | undefined {
  const rows = typeof value === 'function' ? value() : value;
  return rows === undefined || !Number.isFinite(rows) ? undefined : Math.max(2, Math.floor(rows));
}

function wrapMultiline(value: string, width: number): string[] {
  return value
    .split('\n')
    .flatMap((line) => (line ? wrapTextWithAnsi(line, Math.max(1, width)) : ['']));
}

function cleanText(value: string): string {
  return sanitizeTerminalText(value).trim();
}

function cleanInline(value: string): string {
  return cleanText(value).replace(/\s+/gu, ' ');
}

function safeInline(value: string): string {
  return cleanInline(value);
}

function formatCompact(value: number): string {
  const amount = Number.isFinite(value) ? Math.max(0, value) : 0;
  if (amount >= 1_000_000) return `${formatDecimal(amount / 1_000_000)}m`;
  if (amount >= 1_000) return `${formatDecimal(amount / 1_000)}k`;
  return String(Math.floor(amount));
}

function formatDecimal(value: number): string {
  return value >= 100 || Number.isInteger(value) ? value.toFixed(0) : value.toFixed(1);
}

function formatPercent(part: number, whole: number): string {
  if (!Number.isFinite(whole) || whole <= 0) return '0%';
  const percentage = (Math.max(0, part) / whole) * 100;
  if (percentage > 0 && percentage < 0.1) return '<0.1%';
  return `${percentage.toFixed(1).replace(/\.0$/u, '')}%`;
}
