import {
  BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS,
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
import { ADVISOR_REVIEW_DEFAULT_EVERY_STEPS } from '@mavis/shared/advisor-call';

import type {
  TuiAdvisor,
  TuiContextSnapshotResponse,
  TuiSessionUsage,
} from '../../../runtime/port.js';
import { formatTuiActionFailure } from '../../../user-facing-failure.js';
import { Key, matchesKey } from '../../engine/public.js';
import type { Component, Focusable } from '../../rendering/component.js';
import { sanitizeTerminalText } from '../../rendering/terminal-text.js';
import { truncateToWidth, wrapTextWithAnsi } from '../../rendering/text.js';
import { tuiChalk as chalk, tuiColors as colors } from '../../theme/runtime.js';
import type { TuiTodoItem } from '../../todo/model.js';
import { ContextVisualization } from '../../transcript/context-visualization.js';
import { panelLayout } from '../../widgets/panel-frame.js';
import {
  createTuiContextInspection,
  formatTuiContextSnapshot,
  formatTuiStagesInspection,
} from './product-inspection.js';

export type TuiContextPageTab = 'overview' | 'thinker' | 'compaction' | 'advisor';

export const TUI_CONTEXT_PAGE_TABS: readonly TuiContextPageTab[] = [
  'overview',
  'thinker',
  'compaction',
  'advisor',
];

const TAB_NAMES: Readonly<Record<TuiContextPageTab, string>> = {
  overview: 'Overview',
  thinker: 'Thinker',
  compaction: 'Compaction',
  advisor: 'Advisor',
};

const CONTEXT_MODE_CYCLE: readonly ContextStrategyPreset[] = ['raw', 'graph', 'fold', 'tail'];
const STAGES_CYCLE: readonly StageTrackingMode[] = ['off', 'track', 'steer'];
const WORKER_COMPACTION_CYCLE: readonly ContextCompressionStrategyId[] = [
  'wire_verbatim',
  'structured_graph',
  'structured_fold',
  'structured_tail',
  'off',
];
const THINKER_COMPACTION_CYCLE: readonly ContextCompressionStrategyId[] = [
  'wire_verbatim',
  'hybrid_rollover',
  'off',
];
const ADVISOR_MODE_CYCLE: readonly AdvisorSessionMode[] = [
  'off',
  'tool',
  'verify',
  'proactive',
  'guarded',
  'adaptive',
];
const ADVISOR_SOURCE_CYCLE: readonly AdvisorStreamSource[] = [
  'auto',
  'thinker_raw',
  'worker',
  'evidence',
];

const ADVISOR_SOURCE_EXPLANATIONS: Readonly<Record<AdvisorStreamSource, string>> = {
  auto: 'Uses thinker_raw when Thinker is active (or evidence in guarded/adaptive modes); falls back to worker stream otherwise.',
  thinker_raw: "Inspects Thinker's un-rewritten raw conversation stream before Worker folding.",
  worker: "Inspects Worker's active (possibly folded/compacted) conversation stream.",
  evidence:
    'Lean grounded evidence brief: verbatim user prompt, structured Thinker artifact, cited E<n> spans, and uncited error blind-spot slot.',
};

const GRID_FILLED = '⛁';
const GRID_PARTIAL = '⛀';
const GRID_FREE = '⛶';
const GRID_COMPACTION = '⛝';
const COLOR_THINKER = '#2dd4bf';

export function parseTuiContextPageTab(raw: string | undefined): TuiContextPageTab | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'overview' || normalized === '1') return 'overview';
  if (normalized === 'thinker' || normalized === '2') return 'thinker';
  if (normalized === 'compaction' || normalized === 'compact' || normalized === '3') {
    return 'compaction';
  }
  if (normalized === 'advisor' || normalized === '4') return 'advisor';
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
  readonly advisorAvailable?: boolean;
  readonly requestRender: () => void;
  readonly onCancel: () => void;
  readonly onDispose?: () => void;
  readonly onUpdateStrategy?: (
    patch: SessionContextStrategyPayload,
  ) => Promise<SessionContextStrategyPayload | undefined>;
  readonly onOpenThinkerPicker?: () => void | Promise<void>;
  readonly onOpenAdvisorPicker?: () => void | Promise<void>;
  readonly onTriggerCompact?: () => void | Promise<void>;
}

type ContextPageState =
  | { readonly kind: 'loading'; readonly message: string }
  | { readonly kind: 'ready'; readonly snapshot: TuiContextSnapshotResponse }
  | { readonly kind: 'error'; readonly message: string };

/**
 * Interactive 4-tab `/context` inspection & session-strategy control panel.
 *
 * Tabs:
 * 1. Overview   — Worker context map, message mix, token budget, 3-layer stack summary, per-agent usage.
 * 2. Thinker    — Companion Thinker preset/stages/model, 10×5 glyph map, savings, and live stage checklist.
 * 3. Compaction — Per-role strategy policy, registered compressors, and exact adaptive thresholds.
 * 4. Advisor    — Advisor mode, model, cadence, stream source (`thinker_raw` vs `worker`), and review count.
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
    if (snapshot.strategy) {
      this.strategyOverride = { ...snapshot.strategy, ...this.strategyOverride };
    }
    const visible = this.visibleTabs();
    if (!visible.includes(this.activeTab)) {
      this.activeTab = visible[0] ?? 'overview';
    }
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
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
      this.cycleTab(1);
      return;
    }
    if (matchesKey(data, Key.shift('tab')) || matchesKey(data, Key.left)) {
      this.cycleTab(-1);
      return;
    }
    if (data >= '1' && data <= '9') {
      const targetTab = this.visibleTabs()[Number(data) - 1];
      if (targetTab) {
        this.setTab(targetTab);
        return;
      }
    }
    if (matchesKey(data, Key.up)) {
      this.scrollByRows(-1);
      return;
    }
    if (matchesKey(data, Key.down)) {
      this.scrollByRows(1);
      return;
    }
    if (matchesKey(data, Key.pageUp)) {
      this.scrollByPage(-1);
      return;
    }
    if (matchesKey(data, Key.pageDown)) {
      this.scrollByPage(1);
      return;
    }

    if (this.mutating) return;
    const lower = data.toLowerCase();
    if (this.activeTab === 'thinker') {
      if (lower === 'm') {
        const current = this.effectiveContextMode();
        const next = cycleValue(CONTEXT_MODE_CYCLE, current);
        void this.applyStrategyPatch({ contextMode: next }, `Context mode → ${next}`);
        return;
      }
      if (lower === 's') {
        const current = this.effectiveStages();
        const next = cycleValue(STAGES_CYCLE, current);
        void this.applyStrategyPatch({ stages: next }, `Stages → ${next}`);
        return;
      }
      if (lower === 't' && this.options.onOpenThinkerPicker) {
        this.options.onCancel();
        void this.options.onOpenThinkerPicker();
      }
    } else if (this.activeTab === 'compaction') {
      if (lower === 'w') {
        const current = this.effectiveWorkerCompaction();
        const next = cycleValue(WORKER_COMPACTION_CYCLE, current);
        void this.applyStrategyPatch({ workerCompaction: next }, `Worker compaction → ${next}`);
        return;
      }
      if (lower === 'k' && this.isThinkerActive()) {
        const current = this.effectiveThinkerCompaction();
        const next = cycleValue(THINKER_COMPACTION_CYCLE, current);
        void this.applyStrategyPatch({ thinkerCompaction: next }, `Thinker compaction → ${next}`);
        return;
      }
      if (lower === 'c' && this.options.onTriggerCompact) {
        this.options.onCancel();
        void this.options.onTriggerCompact();
      }
    } else if (this.activeTab === 'advisor') {
      if (lower === 'a') {
        const current = this.effectiveAdvisorMode();
        const next = cycleValue(ADVISOR_MODE_CYCLE, current);
        void this.applyStrategyPatch({ advisorMode: next }, `Advisor mode → ${next}`);
        return;
      }
      if (lower === 'r') {
        const current = this.effectiveAdvisorSource();
        const next = cycleValue(ADVISOR_SOURCE_CYCLE, current);
        void this.applyStrategyPatch({ advisorSource: next }, `Advisor source → ${next}`);
        return;
      }
      if (lower === 'e' && this.options.onOpenAdvisorPicker) {
        this.options.onCancel();
        void this.options.onOpenAdvisorPicker();
      }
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

  private isThinkerActive(): boolean {
    if (this.options.thinkerEnabled === true) return true;
    if (this.activeTab === 'thinker') return true;
    if (this.state.kind === 'ready' && this.state.snapshot.structurer !== undefined) return true;
    if (this.effectiveContextMode() !== 'raw' || this.effectiveStages() !== 'off') return true;
    if (this.extras.usage?.bySource?.some((row) => row.source === 'thinker' && row.requests > 0)) {
      return true;
    }
    return false;
  }

  private isAdvisorActive(): boolean {
    if (this.activeTab === 'advisor') return true;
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

  private visibleTabs(): readonly TuiContextPageTab[] {
    const tabs: TuiContextPageTab[] = ['overview'];
    if (this.isThinkerActive()) tabs.push('thinker');
    tabs.push('compaction');
    if (this.isAdvisorActive()) tabs.push('advisor');
    return tabs;
  }

  private cycleTab(delta: -1 | 1): void {
    const tabs = this.visibleTabs();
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
      this.strategyOverride = {
        ...this.strategyOverride,
        ...patch,
        ...(updated ?? {}),
      };
      if (this.state.kind === 'ready') {
        this.state = {
          kind: 'ready',
          snapshot: {
            ...this.state.snapshot,
            strategy: {
              ...(this.state.snapshot.strategy ?? {}),
              ...this.strategyOverride,
            },
          },
        };
      }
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

  private effectiveThinkerCompaction(): ContextCompressionStrategyId {
    const strategy = this.effectiveStrategy();
    if (strategy.thinkerCompaction) return strategy.thinkerCompaction;
    const fromStruct =
      this.state.kind === 'ready'
        ? this.state.snapshot.structurer?.thinkerCompactionStrategy
        : undefined;
    return fromStruct ?? 'wire_verbatim';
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
    const actions: string[] = [];
    const tabs = this.visibleTabs();
    if (this.activeTab === 'thinker') {
      actions.push('m mode', 's stages');
      if (this.options.onOpenThinkerPicker) actions.push('t model');
    } else if (this.activeTab === 'compaction') {
      actions.push('w worker');
      if (this.isThinkerActive()) actions.push('k thinker');
      if (this.options.onTriggerCompact) actions.push('c compact');
    } else if (this.activeTab === 'advisor') {
      actions.push('a mode', 'r source');
      if (this.options.onOpenAdvisorPicker) actions.push('e model');
    }
    actions.push(`Tab/←→/1-${String(tabs.length)} tabs`);
    if (scrollable) actions.push('↑↓ scroll');
    actions.push('Esc close');
    return actions.join(' · ');
  }

  private renderPinnedHeader(width: number): string[] {
    const safeWidth = Math.max(1, width);
    const tabs = this.visibleTabs()
      .map((tab, index) => {
        const label = `${String(index + 1)} ${TAB_NAMES[tab]}`;
        return tab === this.activeTab
          ? chalk.bold.hex(colors.signal)(`[${label}]`)
          : chalk.hex(colors.muted)(` ${label} `);
      })
      .join('  ');
    const lines = [
      truncateToWidth(tabs, safeWidth, '…'),
      chalk.hex(colors.line)('─'.repeat(safeWidth)),
    ];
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
    if (this.activeTab === 'thinker') return this.renderThinkerTab(snapshot, safeWidth);
    if (this.activeTab === 'compaction') return this.renderCompactionTab(snapshot, safeWidth);
    return this.renderAdvisorTab(snapshot, safeWidth);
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
    const multiContext = thinkerActive || advisorActive;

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
      thinkerActive && advisorActive ? '3-Layer Context Stack' : 'Active Contexts';
    const primaryLabel = multiContext ? '● Worker ' : '● Session';
    const rows = [
      chalk.bold.hex(colors.text)(heading),
      truncateToWidth(
        `${chalk.hex(colors.signal)(primaryLabel)}  ${chalk.hex(colors.text)(workerModel)} ${chalk.hex(colors.dim)('·')} ${chalk.hex(colors.accent)(workerStrategy)} ${chalk.hex(colors.dim)(`· ${workerUsage}`)}`,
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

    if (advisorActive) {
      const advisorMode = this.effectiveAdvisorMode();
      const advisorModel = this.resolveAdvisorModelLabel(snapshot);
      const advisorSource = this.effectiveAdvisorSource();
      const reviewCount = snapshot.advisor?.reviewCount ?? 0;
      rows.push(
        truncateToWidth(
          `${chalk.hex(advisorMode === 'off' ? colors.dim : colors.warning)('◆ Advisor')}  ${chalk.hex(colors.text)(advisorModel)} ${chalk.hex(colors.dim)('·')} ${chalk.hex(advisorMode === 'off' ? colors.dim : colors.warning)(`${advisorMode} (${advisorSource})`)} ${chalk.hex(colors.dim)(`· ${reviewCount} review${reviewCount === 1 ? '' : 's'}`)}`,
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
    const modelLabel =
      s?.modelId ??
      strategy.thinkerModel ??
      this.extras.selectedThinker?.model ??
      'Same as Worker';
    const effortLabel =
      s?.effort ?? strategy.thinkerEffort ?? this.extras.selectedThinker?.effort ?? 'default';
    const rawThinkerAdvisor = strategy.thinkerAdvisorModel?.trim();
    const thinkerAdvisorLower = rawThinkerAdvisor?.toLowerCase();
    const thinkerAdvisorEnabled =
      Boolean(rawThinkerAdvisor) &&
      thinkerAdvisorLower !== 'off' &&
      thinkerAdvisorLower !== 'none';
    const thinkerAdvisorEffort = strategy.thinkerAdvisorEffort?.trim() || 'medium';
    const thinkerAdvisorLabel = thinkerAdvisorEnabled
      ? `${safeInline(rawThinkerAdvisor!)} (${safeInline(thinkerAdvisorEffort)})`
      : 'off';
    const protocolLabel =
      s?.toolProtocol ?? (preset === 'raw' ? 'none (raw mode)' : 'unified_f3');

    const lines: string[] = [
      `${chalk.bold.hex(colors.text)('Companion Thinker')} ${chalk.hex(colors.dim)('·')} ${chalk.hex(COLOR_THINKER)(preset)} ${chalk.hex(colors.dim)('·')} ${chalk.hex(colors.muted)(`stages: ${stages}`)}`,
      '',
      keyValueRow('Preset', preset, COLOR_THINKER),
      keyValueRow('Stages', stages, stages === 'off' ? colors.muted : colors.signal),
      keyValueRow('Model', `${safeInline(modelLabel)} (${safeInline(effortLabel)})`),
      keyValueRow(
        'Thinker Advisor',
        thinkerAdvisorLabel,
        thinkerAdvisorEnabled ? colors.warning : colors.muted,
      ),
      keyValueRow('Tool protocol', safeInline(protocolLabel)),
      keyValueRow('Companion session', s ? safeInline(s.sessionId) : 'not started yet'),
    ];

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
              ? 'Thinker is currently off for this session. Press [m] to switch context mode (graph/fold) or [s] to enable stage tracking.'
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

    lines.push(
      '',
      chalk.hex(colors.dim)(
        'Actions: [m] cycle context mode · [s] cycle stages · [t] choose Thinker model',
      ),
    );
    return lines.map((line) => truncateToWidth(line, width, chalk.hex(colors.dim)('…')));
  }

  private renderCompactionTab(snapshot: TuiContextSnapshotResponse, width: number): string[] {
    const workerStrat = this.effectiveWorkerCompaction();
    const thinkerStrat = this.effectiveThinkerCompaction();
    const subagentStrat: ContextCompressionStrategyId = 'wire_verbatim';
    const workerWindow =
      snapshot.contextUsage?.contextWindowTokens ?? snapshot.model?.contextWindow ?? 0;
    const workerUsed = snapshot.contextUsage?.usedTokens ?? 0;
    const customBgRatio =
      typeof snapshot.strategy?.compactionBackgroundPercent === 'number'
        ? snapshot.strategy.compactionBackgroundPercent / 100
        : undefined;
    const customBlockingRatio =
      typeof snapshot.strategy?.compactionBlockingPercent === 'number'
        ? snapshot.strategy.compactionBlockingPercent / 100
        : undefined;
    const workerTrigger =
      workerWindow > 0
        ? evaluateAdaptiveCompressionTrigger({
            usedTokens: workerUsed,
            contextWindowTokens: workerWindow,
            ...(customBgRatio !== undefined ? { backgroundRatio: customBgRatio } : {}),
            ...(customBlockingRatio !== undefined ? { blockingRatio: customBlockingRatio } : {}),
          })
        : undefined;

    const thinkerWindow = snapshot.structurer?.contextWindowTokens ?? 0;
    const thinkerUsed = snapshot.structurer?.usedTokens ?? 0;
    const thinkerTrigger =
      thinkerWindow > 0
        ? evaluateAdaptiveCompressionTrigger({
            usedTokens: thinkerUsed,
            contextWindowTokens: thinkerWindow,
          })
        : undefined;

    const thinkerActive = this.isThinkerActive();
    const lines: string[] = [
      chalk.bold.hex(colors.text)('Universal Compression Policy'),
      '',
      keyValueRow(thinkerActive ? 'Worker role' : 'Session policy', workerStrat, colors.signal),
      ...(thinkerActive ? [keyValueRow('Thinker role', thinkerStrat, COLOR_THINKER)] : []),
      keyValueRow('Subagents role', subagentStrat, colors.muted),
      keyValueRow(
        'Compaction state',
        formatCompactionStateLine(snapshot.compaction),
        snapshot.compaction?.state === 'failed'
          ? colors.error
          : snapshot.compaction?.state === 'completed'
            ? colors.success
            : colors.muted,
      ),
      ...(snapshot.compactionBuffer && snapshot.compactionBuffer.status !== 'idle'
        ? [
            keyValueRow(
              'Compaction buffer',
              snapshot.compactionBuffer.status === 'preparing'
                ? `preparing${
                    snapshot.compactionBuffer.steps && snapshot.compactionBuffer.steps > 0
                      ? ` (${Math.round(snapshot.compactionBuffer.steps)} steps…)`
                      : '…'
                  }`
                : `ready${
                    snapshot.compactionBuffer.steps && snapshot.compactionBuffer.steps > 0
                      ? ` · ${Math.round(snapshot.compactionBuffer.steps)} steps buffered`
                      : ''
                  }${
                    workerTrigger && workerWindow > 0
                      ? ` · auto-swap at ${formatCompact(workerTrigger.blockingThresholdTokens)} (${Math.round(workerTrigger.blockingRatio * 100)}%)`
                      : ''
                  }`,
              snapshot.compactionBuffer.status === 'ready' ? COLOR_THINKER : colors.warning,
            ),
          ]
        : []),
    ];

    lines.push('', chalk.bold.hex(colors.text)('Adaptive Window Thresholds'));
    if (workerTrigger && workerWindow > 0) {
      const bgPct = Math.round(workerTrigger.backgroundRatio * 100);
      const blockPct = Math.round(workerTrigger.blockingRatio * 100);
      const distanceBg = Math.max(0, workerTrigger.backgroundThresholdTokens - workerUsed);
      const proactiveOff = snapshot.strategy?.proactiveCompaction === false;
      lines.push(
        keyValueRow(
          'Worker window',
          `${formatCompact(workerUsed)} / ${formatCompact(workerWindow)} (${formatPercent(workerUsed, workerWindow)})`,
        ),
        keyValueRow(
          'Background trigger',
          workerStrat === 'off'
            ? 'disabled (strategy off)'
            : proactiveOff
              ? `disabled (blocking only at ${blockPct}%)`
              : `${formatCompact(workerTrigger.backgroundThresholdTokens)} (${bgPct}%) · ${formatCompact(distanceBg)} away`,
          !proactiveOff && workerTrigger.level === 'background' ? colors.warning : colors.text,
        ),
        keyValueRow(
          'Blocking swap',
          workerStrat === 'off'
            ? 'disabled (stops at context limit; manual /compact)'
            : `${formatCompact(workerTrigger.blockingThresholdTokens)} (${blockPct}%) · level: ${proactiveOff && workerTrigger.level === 'background' ? 'none' : workerTrigger.level}`,
          workerStrat === 'off' || workerTrigger.level === 'blocking' ? colors.error : colors.text,
        ),
        keyValueRow(
          'Retention & prompt',
          `tail ${formatCompact(snapshot.strategy?.compactionKeepRecentTokens ?? 20_000)} · user msgs ${snapshot.strategy?.compactionRetainUserMessages === false ? 'off' : 'on'} · ${snapshot.strategy?.compactionRequestShape === 'isolated' ? 'isolated' : 'shared KV cache'}`,
          colors.muted,
        ),
      );
    } else {
      lines.push(
        chalk.hex(colors.muted)('Worker window size is not yet available for this session.'),
      );
    }

    if (thinkerTrigger && thinkerWindow > 0) {
      const tBgPct = Math.round(thinkerTrigger.backgroundRatio * 100);
      const tBlockPct = Math.round(thinkerTrigger.blockingRatio * 100);
      lines.push(
        keyValueRow(
          'Thinker window',
          `${formatCompact(thinkerUsed)} / ${formatCompact(thinkerWindow)} · bg ${formatCompact(thinkerTrigger.backgroundThresholdTokens)} (${tBgPct}%) · swap ${formatCompact(thinkerTrigger.blockingThresholdTokens)} (${tBlockPct}%)`,
          COLOR_THINKER,
        ),
      );
    }

    lines.push('', chalk.bold.hex(colors.text)('Registered Compression Strategies'));
    for (const descriptor of Object.values(BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS)) {
      if (!thinkerActive && !descriptor.supportedRoles.includes('worker')) continue;
      const activeTags: string[] = [];
      if (descriptor.id === workerStrat) activeTags.push(thinkerActive ? 'Worker' : 'Session');
      if (thinkerActive && descriptor.id === thinkerStrat) activeTags.push('Thinker');
      if (descriptor.id === subagentStrat) activeTags.push('Subagent');
      const marker =
        activeTags.length > 0 ? chalk.hex(colors.success)('●') : chalk.hex(colors.dim)('○');
      const rolesText = (
        thinkerActive
          ? descriptor.supportedRoles
          : descriptor.supportedRoles.filter((role) => role !== 'thinker')
      ).join(', ');
      const activeBadge =
        activeTags.length > 0
          ? ` ${chalk.bold.hex(colors.signal)(`[${activeTags.join(' · ')}]`)}`
          : '';
      lines.push(
        `${marker} ${chalk.bold.hex(colors.text)(descriptor.id)} ${chalk.hex(colors.muted)(`(${descriptor.name} · roles: ${rolesText})`)}${activeBadge}`,
      );
      lines.push(
        ...wrapIndented(chalk.hex(colors.dim)(descriptor.description), width, '  '),
      );
    }

    lines.push(
      '',
      chalk.hex(colors.dim)(
        thinkerActive
          ? 'Actions: [w] cycle worker compaction · [k] cycle thinker compaction · [c] run /compact now'
          : 'Actions: [w] cycle compaction · [c] run /compact now',
      ),
    );
    return lines.map((line) => truncateToWidth(line, width, chalk.hex(colors.dim)('…')));
  }

  private renderAdvisorTab(snapshot: TuiContextSnapshotResponse, width: number): string[] {
    const strategy = this.effectiveStrategy();
    const advisorSnap = snapshot.advisor;
    const mode = this.effectiveAdvisorMode();
    const source = this.effectiveAdvisorSource();
    const enabled = mode !== 'off';
    const modelLabel = this.resolveAdvisorModelLabel(snapshot);
    const effortLabel =
      strategy.advisorEffort ??
      advisorSnap?.effort ??
      this.extras.selectedAdvisor?.thinking?.effort ??
      'default';
    const cadenceSteps =
      strategy.advisorEverySteps ??
      advisorSnap?.reviewEverySteps ??
      ADVISOR_REVIEW_DEFAULT_EVERY_STEPS;
    const reviewCount = advisorSnap?.reviewCount ?? 0;

    const lines: string[] = [
      `${chalk.bold.hex(colors.text)('Advisor Layer')} ${chalk.hex(colors.dim)('·')} ${chalk.hex(enabled ? colors.success : colors.muted)(enabled ? mode.toUpperCase() : 'OFF')}`,
      '',
      keyValueRow('Enabled', enabled ? 'yes' : 'no', enabled ? colors.success : colors.muted),
      keyValueRow('Mode', mode, enabled ? colors.warning : colors.muted),
      keyValueRow('Model', `${safeInline(modelLabel)} (${safeInline(effortLabel)})`),
      keyValueRow(
        'Proactive cadence',
        mode === 'verify'
          ? 'tool on-demand + mandatory pre-finish final review'
          : mode === 'proactive'
            ? `every ${cadenceSteps} step${cadenceSteps === 1 ? '' : 's'}`
            : mode === 'guarded'
              ? 'guarded (hypothesis ledger + pre-mutation commit gate)'
              : mode === 'adaptive'
                ? 'adaptive (hypothesis ledger + commit gate + advisor tool)'
                : `on-demand (${cadenceSteps} steps when proactive)`,
      ),
      keyValueRow(
        'Stream source',
        source,
        source === 'thinker_raw' || source === 'evidence' ? COLOR_THINKER : colors.signal,
      ),
      ...wrapIndented(
        chalk.hex(colors.dim)(ADVISOR_SOURCE_EXPLANATIONS[source]),
        width,
        '  ',
      ),
      '',
      chalk.bold.hex(colors.text)('Review Telemetry'),
      keyValueRow('Reviews / calls', String(reviewCount)),
      keyValueRow('Last outcome', advisorSnap?.lastOutcome ?? 'none yet'),
      ...(advisorSnap?.lastReviewAtMs !== undefined
        ? [keyValueRow('Last review', new Date(advisorSnap.lastReviewAtMs).toISOString())]
        : []),
    ];

    lines.push(
      '',
      chalk.hex(colors.dim)(
        'Actions: [a] cycle advisor mode · [r] cycle stream source · [e] choose Advisor model',
      ),
    );
    return lines.map((line) => truncateToWidth(line, width, chalk.hex(colors.dim)('…')));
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
    const isPartial = i === usedCells - 1 && exactUsed - Math.floor(exactUsed) > 0 && exactUsed - Math.floor(exactUsed) < 0.7;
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
  const padded = `${label}:`.padEnd(20);
  return `${chalk.hex(colors.muted)(padded)} ${chalk.hex(valueColor)(value)}`;
}

function formatCompactionStateLine(
  compaction: TuiContextSnapshotResponse['compaction'],
): string {
  const state = compaction?.state ?? 'never';
  if (compaction?.lastCompactedAtMs !== undefined) {
    return `${state} · last ${new Date(compaction.lastCompactedAtMs).toISOString()}`;
  }
  return state;
}

function cycleValue<T>(list: readonly T[], current: T): T {
  const index = list.indexOf(current);
  const next = list[(index + 1) % list.length];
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

function wrapIndented(value: string, width: number, indent: string): string[] {
  const innerWidth = Math.max(1, width - indent.length);
  return wrapMultiline(value, innerWidth).map((line) => (line ? `${indent}${line}` : ''));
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
