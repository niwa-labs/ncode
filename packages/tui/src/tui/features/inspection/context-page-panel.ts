import type { ContextCompressionStrategyId } from '@mavis/context-compaction';
import type {
  AdvisorSessionMode,
  AdvisorStreamSource,
  SessionContextStrategyPayload,
} from '@mavis/protocol/local';

import type {
  TuiAdvisor,
  TuiContextSnapshotResponse,
  TuiSessionUsage,
} from '../../../runtime/port.js';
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
} from './product-inspection.js';

export type TuiContextPageTab = 'overview';

export const TUI_CONTEXT_PAGE_TABS: readonly TuiContextPageTab[] = ['overview'];

const WORKER_COMPACTION_LABELS: Readonly<Record<string, string>> = {
  wire_verbatim: 'wire_verbatim',
  segment: 'segment',
  off: 'off',
};

const ADVISOR_MODE_LABELS: Readonly<Record<AdvisorSessionMode, string>> = {
  off: 'Off',
  tool: 'Tool',
  verify: 'Verify',
  proactive: 'Proactive',
};

export function parseTuiContextPageTab(raw: string | undefined): TuiContextPageTab | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'overview' || normalized === '1') return 'overview';
  return undefined;
}

export interface TuiContextPageExtras {
  readonly todos?: readonly TuiTodoItem[];
  readonly usage?: TuiSessionUsage;
  readonly selectedAdvisor?: TuiAdvisor;
  readonly ptcEnabled?: boolean;
}

export interface TuiContextPagePanelOptions {
  readonly initialTab?: TuiContextPageTab;
  readonly maxRows?: number | (() => number);
  readonly requestRender: () => void;
  readonly onCancel: () => void;
  readonly onDispose?: () => void;
  readonly onUpdateStrategy?: (
    patch: SessionContextStrategyPayload,
  ) => Promise<SessionContextStrategyPayload | undefined>;
}

type ContextPageState =
  | { readonly kind: 'loading'; readonly message: string }
  | { readonly kind: 'ready'; readonly snapshot: TuiContextSnapshotResponse }
  | { readonly kind: 'error'; readonly message: string };

/**
 * Interactive single-view `/context` Overview inspection panel.
 *
 * Shows the context map, auto-compact thresholds, Active Contexts summary
 * (with Advisor shown only after reviews have occurred), and Token Usage by Agent.
 */
export class TuiContextPagePanel implements Component, Focusable {
  readonly fullscreenViewport = true;
  readonly capturesViewportInput = true;
  private _focused = false;
  private disposed = false;
  private state: ContextPageState = { kind: 'loading', message: 'Loading context details…' };
  private extras: TuiContextPageExtras = {};
  private scrollOffset = 0;
  private lastPageSize = 1;
  private lastMaxScrollOffset = 0;

  constructor(private readonly options: TuiContextPagePanelOptions) {}

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
  }

  currentTab(): TuiContextPageTab {
    return 'overview';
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
    if (!wasReady) this.scrollOffset = 0;
    this.options.requestRender();
  }

  setError(message: string): void {
    if (this.disposed) return;
    this.state = { kind: 'error', message };
    this.scrollOffset = 0;
    this.options.requestRender();
  }

  handleInput(data: string): void {
    if (this.disposed) return;
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl('c'))) {
      this.options.onCancel();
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
    if (matchesKey(data, Key.up)) {
      this.scrollByRows(-1);
      return;
    }
    if (matchesKey(data, Key.down)) {
      this.scrollByRows(1);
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

  private effectiveStrategy(): SessionContextStrategyPayload {
    return this.state.kind === 'ready' ? (this.state.snapshot.strategy ?? {}) : {};
  }

  private effectiveWorkerCompaction(): ContextCompressionStrategyId {
    const raw = this.effectiveStrategy().workerCompaction;
    if (raw === 'segment' || raw === 'off') return raw;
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

  private resolveAdvisorModelLabel(snapshot: TuiContextSnapshotResponse): string {
    const raw =
      this.effectiveStrategy().advisorModel ??
      snapshot.advisor?.model ??
      (this.extras.selectedAdvisor?.providerId && this.extras.selectedAdvisor?.modelId
        ? `${this.extras.selectedAdvisor.providerId}/${this.extras.selectedAdvisor.modelId}`
        : undefined);
    return raw && raw.toLowerCase() !== 'off' ? safeInline(raw) : 'not selected';
  }

  private renderFrame(rawWidth: number, maxRows: number | undefined): string[] {
    const width = Math.max(0, Math.floor(rawWidth));
    if (width === 0) return [];
    const baseFooter = this.buildFooterHint(false);
    const initial = panelLayout(width, maxRows, baseFooter);
    const contentLines = this.renderContent(initial.contentWidth);
    const maxBodyVisible = Math.max(1, initial.bodyHeight);
    const scrollable = contentLines.length > maxBodyVisible;
    const progress = (start: number, end: number) =>
      `${start}-${end}/${contentLines.length} · ${this.buildFooterHint(true)}`;
    const layout = scrollable
      ? panelLayout(width, maxRows, progress(contentLines.length, contentLines.length))
      : initial;
    const pageSize = Math.max(1, layout.bodyHeight);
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
    const visibleBody = contentLines.slice(this.scrollOffset, this.scrollOffset + pageSize);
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
    if (scrollable) actions.push('↑↓ scroll');
    actions.push('Esc close');
    return actions.join(' · ');
  }

  private renderContent(width: number): string[] {
    const safeWidth = Math.max(1, width);
    if (this.state.kind === 'loading') {
      return wrapMultiline(chalk.hex(colors.muted)(cleanText(this.state.message)), safeWidth);
    }
    if (this.state.kind === 'error') {
      return wrapMultiline(chalk.hex(colors.error)(cleanText(this.state.message)), safeWidth);
    }
    const snapshot = this.state.snapshot;
    const lines: string[] = [];
    const inspection = createTuiContextInspection(snapshot);
    if (inspection?.visualization?.kind === 'context') {
      lines.push(...new ContextVisualization(inspection.visualization).render(safeWidth));
    } else {
      lines.push(
        ...wrapMultiline(chalk.hex(colors.muted)(formatTuiContextSnapshot(snapshot)), safeWidth),
      );
    }

    lines.push('', ...this.renderActiveContextsCard(snapshot, safeWidth));

    const usage = this.extras.usage;
    if (usage?.bySource && usage.bySource.length > 0) {
      lines.push('', ...renderUsageBySourceCard(usage, safeWidth));
    }

    return lines.map((line) => truncateToWidth(line, safeWidth, chalk.hex(colors.dim)('…')));
  }

  private renderActiveContextsCard(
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

    const advisorActive = this.isAdvisorActive();
    const showAdvisor = advisorActive && (snapshot.advisor?.reviewCount ?? 0) > 0;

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

    const primaryLabel = showAdvisor ? '● Worker ' : '● Session';
    const strategyLabel = WORKER_COMPACTION_LABELS[workerStrategy] ?? workerStrategy;
    const rows = [
      chalk.bold.hex(colors.text)('Active Contexts'),
      truncateToWidth(
        `${chalk.hex(colors.signal)(primaryLabel)}  ${chalk.hex(colors.text)(workerModel)} ${chalk.hex(colors.dim)('·')} ${chalk.hex(colors.accent)(strategyLabel)} ${chalk.hex(colors.dim)(`· ${workerUsage}`)}`,
        width,
        '…',
      ),
    ];

    if (showAdvisor) {
      const advisorMode = this.effectiveAdvisorMode();
      const advisorModel = this.resolveAdvisorModelLabel(snapshot);
      const advisorSource = this.effectiveAdvisorSource();
      const reviewCount = snapshot.advisor?.reviewCount ?? 0;
      const modeDetail =
        advisorSource !== 'auto'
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
  if (bySource.length > 1 && totals?.totalTokens !== undefined && totals.totalTokens > 0) {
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
