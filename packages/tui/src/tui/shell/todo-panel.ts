import type { Component } from '../rendering/component.js';
import { truncateToWidth, visibleWidth } from '../rendering/text.js';
import { sanitizeTerminalText } from '../rendering/terminal-text.js';
import { renderTuiActionHint, tuiChalk as chalk, tuiColors as colors } from '../theme/runtime.js';
import type { TuiTodoItem, TuiTodoStatus } from '../todo/model.js';
import { formatTuiKeybinding, type TuiKeybindingRegistry } from './keybindings.js';

const COMPACT_TODO_LIMIT = 3;
const COMPACT_ACTION_MIN_COLUMNS = 32;
const CLOSE_ACTION_MIN_COLUMNS = 30;
const FULL_SUMMARY_MIN_COLUMNS = 52;
const STAGE_BAR_TRACK_COLOR = '#464f5e';
const STAGE_BAR_RESERVED_COLUMNS = 22;

export class TuiTodoPanel implements Component {
  private items: readonly TuiTodoItem[] = [];
  private expanded = false;

  constructor(private readonly keybindings?: TuiKeybindingRegistry) {}

  setItems(items: readonly TuiTodoItem[]): void {
    const nextItems = items.map((item) => ({ ...item }));
    if (
      nextItems.length === 0 ||
      nextItems.every((item) => item.status === 'completed') ||
      !sharesPlanItem(this.items, nextItems)
    ) {
      this.expanded = false;
    }
    this.items = nextItems;
  }

  toggleExpanded(): 'compact' | 'expanded' {
    if (
      this.items.length === 0 ||
      this.items.every((item) => item.status === 'completed') ||
      (!this.expanded && this.items.length <= COMPACT_TODO_LIMIT)
    ) {
      return 'compact';
    }
    this.expanded = !this.expanded;
    return this.expanded ? 'expanded' : 'compact';
  }

  isExpanded(): boolean {
    return this.expanded;
  }

  invalidate(): void {}

  render(width: number): string[] {
    const safeWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
    if (safeWidth < 4 || this.items.length === 0) return [];

    const remaining = this.items.filter((item) => !isSettled(item.status));
    const completed = this.items.filter((item) => item.status === 'completed').length;
    const cancelled = this.items.filter((item) => item.status === 'cancelled').length;
    const stageCounts = computeStagePlanCounts(this.items);
    if (completed === this.items.length) {
      const doneText = stageCounts
        ? stageCounts.stepsTotal > 0
          ? `✓ Plan completed · ${stageCounts.stagesDone}/${stageCounts.stagesTotal} stages · ${stageCounts.stepsDone}/${stageCounts.stepsTotal} steps`
          : `✓ Plan completed · ${stageCounts.stagesDone}/${stageCounts.stagesTotal} stages`
        : `✓ Todo list ${completed}/${this.items.length} completed`;
      return [
        truncateToWidth(
          `  ${chalk.hex(colors.success)(doneText)}`,
          safeWidth,
          chalk.hex(colors.muted)('…'),
        ),
      ];
    }

    const shortcut = formatTuiKeybinding('composer.toggle-tasks', this.keybindings);
    if (this.expanded) {
      const stageTitleWidth = computeAlignedStageTitleWidth(this.items, safeWidth);
      const lines = [
        renderExpandedHeader({
          completed,
          total: this.items.length,
          remaining: remaining.length,
          cancelled,
          shortcut,
          width: safeWidth,
          stageCounts,
        }),
        ...this.items.map((item) => renderTodoRow(item, stageTitleWidth)),
      ];
      return lines.map((line) => truncateTodoLine(line, safeWidth));
    }

    const { rows, hidden } = selectVisibleTodos(this.items, COMPACT_TODO_LIMIT);
    const pending = this.items.filter((item) => item.status === 'pending').length;
    const stageTitleWidth = computeAlignedStageTitleWidth(rows, safeWidth);
    const lines = [
      ...rows.map((item) => renderTodoRow(item, stageTitleWidth)),
      renderCompactSummary({
        completed,
        total: this.items.length,
        pending,
        cancelled,
        hidden,
        shortcut,
        width: safeWidth,
        stageCounts,
      }),
    ];
    return lines.map((line) => truncateToWidth(line, safeWidth, chalk.hex(colors.muted)('…')));
  }
}

interface StagePlanCounts {
  readonly stagesDone: number;
  readonly stagesTotal: number;
  readonly stepsDone: number;
  readonly stepsTotal: number;
}

function computeStagePlanCounts(items: readonly TuiTodoItem[]): StagePlanCounts | undefined {
  const stages = items.filter((item) => item.isStage === true);
  if (stages.length === 0) return undefined;
  const steps = items.filter((item) => item.isStage !== true);
  return {
    stagesDone: stages.filter((item) => item.status === 'completed').length,
    stagesTotal: stages.length,
    stepsDone: steps.filter((item) => item.status === 'completed').length,
    stepsTotal: steps.length,
  };
}

interface TodoSummary {
  readonly completed: number;
  readonly total: number;
  readonly cancelled: number;
  readonly shortcut: string;
  readonly width: number;
  readonly stageCounts?: StagePlanCounts;
}

function renderExpandedHeader(summary: TodoSummary & { readonly remaining: number }): string {
  const stages = summary.stageCounts;
  const action =
    summary.width < CLOSE_ACTION_MIN_COLUMNS
      ? summary.shortcut
      : `${summary.shortcut} ${summary.width < COMPACT_ACTION_MIN_COLUMNS ? 'close' : 'compact'}`;
  if (stages) {
    const label = chalk.bold.hex(colors.text)(
      stages.stepsTotal > 0
        ? `Stages ${stages.stagesDone}/${stages.stagesTotal} · Steps ${stages.stepsDone}/${stages.stepsTotal} done`
        : `Stages ${stages.stagesDone}/${stages.stagesTotal} done`,
    );
    const detailsHint = summary.width >= FULL_SUMMARY_MIN_COLUMNS ? ' · /stages' : '';
    return `  ${label}${renderTuiActionHint(` · ${action}${detailsHint}`)}`;
  }
  const progress = chalk.bold.hex(colors.text)(`Todo list ${summary.completed}/${summary.total}`);
  if (summary.width < FULL_SUMMARY_MIN_COLUMNS) {
    return `  ${progress}${renderTuiActionHint(` · ${action}`)}`;
  }
  const skipped = summary.cancelled > 0 ? ` · ${summary.cancelled} skipped` : '';
  return `  ${progress}${renderTuiActionHint(
    ` · ${summary.remaining} remaining${skipped} · ${action}`,
  )}`;
}

function renderCompactSummary(
  summary: TodoSummary & { readonly pending: number; readonly hidden: number },
): string {
  const stages = summary.stageCounts;
  if (stages) {
    if (summary.width < COMPACT_ACTION_MIN_COLUMNS && summary.hidden > 0) {
      return `  ${renderTuiActionHint(`… +${summary.hidden} · ${summary.shortcut} expand`)}`;
    }
    const countLabel =
      stages.stepsTotal > 0
        ? `Stages ${stages.stagesDone}/${stages.stagesTotal} · Steps ${stages.stepsDone}/${stages.stepsTotal} done`
        : `Stages ${stages.stagesDone}/${stages.stagesTotal} done`;
    if (summary.width < FULL_SUMMARY_MIN_COLUMNS && summary.hidden > 0) {
      return `  ${renderTuiActionHint(`… +${summary.hidden} · ${countLabel} · /stages`)}`;
    }
    const hidden = summary.hidden > 0 ? `… +${summary.hidden} hidden · ` : '';
    const actions =
      summary.hidden > 0 ? ` · ${summary.shortcut} expand · /stages` : ' · /stages';
    return `  ${renderTuiActionHint(`${hidden}${countLabel}${actions}`)}`;
  }
  if (summary.width < COMPACT_ACTION_MIN_COLUMNS && summary.hidden > 0) {
    return `  ${renderTuiActionHint(`… +${summary.hidden} · ${summary.shortcut} expand`)}`;
  }
  if (summary.width < FULL_SUMMARY_MIN_COLUMNS && summary.hidden > 0) {
    return `  ${renderTuiActionHint(
      `… +${summary.hidden} · ${summary.completed}/${summary.total} · ${summary.shortcut} expand`,
    )}`;
  }
  const hidden = summary.hidden > 0 ? `… +${summary.hidden} more · ` : '';
  const skipped = summary.cancelled > 0 ? ` · ${summary.cancelled} skipped` : '';
  const action = summary.hidden > 0 ? ` · ${summary.shortcut} expand` : '';
  return `  ${renderTuiActionHint(
    `${hidden}${summary.completed}/${summary.total} done${skipped} · ${summary.pending} pending${action}`,
  )}`;
}

function selectVisibleTodos(
  items: readonly TuiTodoItem[],
  limit: number,
): {
  readonly rows: readonly TuiTodoItem[];
  readonly hidden: number;
} {
  if (items.length <= limit) return { rows: items, hidden: 0 };

  const active: number[] = [];
  const pending: number[] = [];
  const settled: number[] = [];
  for (const [index, item] of items.entries()) {
    if (item.status === 'in_progress') active.push(index);
    else if (item.status === 'pending') pending.push(index);
    else settled.push(index);
  }

  const selected = new Set<number>();
  const focus = active[0] ?? pending[0] ?? items.length - 1;
  const recentSettled = settled.filter((index) => index < focus).at(-1) ?? settled.at(-1);
  if (recentSettled !== undefined && limit > 1) selected.add(recentSettled);
  for (const index of active) {
    if (selected.size >= limit) break;
    selected.add(index);
  }
  for (const index of pending.filter((candidate) => candidate >= focus)) {
    if (selected.size >= limit) break;
    selected.add(index);
  }
  for (const index of pending) {
    if (selected.size >= limit) break;
    selected.add(index);
  }
  for (const index of [...settled].reverse()) {
    if (selected.size >= limit) break;
    selected.add(index);
  }

  const indices = [...selected].sort((left, right) => left - right);
  return {
    rows: indices.map((index) => items[index] as TuiTodoItem),
    hidden: items.length - indices.length,
  };
}

function truncateTodoLine(line: string, width: number): string {
  return truncateToWidth(line, width, chalk.hex(colors.muted)('…'));
}

function sharesPlanItem(previous: readonly TuiTodoItem[], next: readonly TuiTodoItem[]): boolean {
  if (previous.length === 0) return false;
  const previousContent = new Set(previous.map((item) => item.content));
  return next.some((item) => previousContent.has(item.content));
}

function hasStageProgress(item: TuiTodoItem): boolean {
  return item.progressPct !== undefined && (item.isStage || (item.depth ?? 0) === 0);
}

function computeAlignedStageTitleWidth(items: readonly TuiTodoItem[], totalWidth: number): number {
  let maxTitle = 0;
  for (const item of items) {
    if (!hasStageProgress(item)) continue;
    const text = sanitizeTerminalText(item.content).replace(/\s+/gu, ' ').trim();
    maxTitle = Math.max(maxTitle, visibleWidth(text));
  }
  if (maxTitle === 0) return 0;
  const maxAllowed = Math.max(16, totalWidth - STAGE_BAR_RESERVED_COLUMNS);
  return Math.min(maxTitle, maxAllowed);
}

function renderTodoRow(item: TuiTodoItem, alignedStageTitleWidth = 0): string {
  const content = sanitizeTerminalText(item.content).replace(/\s+/gu, ' ').trim();
  const indent = '  '.repeat(1 + Math.min(3, Math.max(0, item.depth ?? 0)));
  if (hasStageProgress(item)) {
    const fittedTitle =
      alignedStageTitleWidth > 0
        ? truncateToWidth(content, alignedStageTitleWidth, '…')
        : content;
    const pad =
      alignedStageTitleWidth > 0
        ? ' '.repeat(Math.max(0, alignedStageTitleWidth - visibleWidth(fittedTitle)))
        : '';
    return `${indent}${renderMarker(item.status)} ${renderContent(fittedTitle, item.status)}${pad} ${renderStageProgressBar(item.progressPct!, item.status)}`;
  }
  return `${indent}${renderMarker(item.status)} ${renderContent(content, item.status)}`;
}

function renderStageProgressBar(progressPct: number, status: TuiTodoStatus): string {
  const pct = Math.round(Math.max(0, Math.min(100, progressPct)) / 5) * 5;
  const cells = 8;
  const filled = Math.round((pct / 100) * cells);
  const empty = cells - filled;
  const fillColor =
    status === 'completed' || pct >= 100
      ? colors.success
      : status === 'blocked'
        ? colors.warning
        : '#2dd4bf';
  const filledStr =
    filled > 0 ? chalk.hex(fillColor).bgHex(fillColor)('█'.repeat(filled)) : '';
  const emptyStr =
    empty > 0 ? chalk.hex(STAGE_BAR_TRACK_COLOR).bgHex(STAGE_BAR_TRACK_COLOR)('░'.repeat(empty)) : '';
  const pctText = chalk.hex(status === 'completed' ? colors.success : colors.muted)(`${pct}%`);
  return `${chalk.hex(colors.dim)('[')}${filledStr}${emptyStr}${chalk.hex(colors.dim)(']')} ${pctText}`;
}

function renderMarker(status: TuiTodoStatus): string {
  switch (status) {
    case 'completed':
      return chalk.hex(colors.success)('✓');
    case 'in_progress':
      return chalk.bold.hex(colors.signal)('●');
    case 'blocked':
      return chalk.bold.hex(colors.warning)('!');
    case 'cancelled':
      return chalk.hex(colors.muted)('–');
    case 'pending':
      return chalk.hex(colors.dim)('○');
  }
}

function renderContent(content: string, status: TuiTodoStatus): string {
  switch (status) {
    case 'completed':
      return chalk.hex(colors.muted).strikethrough(content);
    case 'in_progress':
      return chalk.bold.hex(colors.text)(content);
    case 'blocked':
      return chalk.hex(colors.warning)(content);
    case 'cancelled':
      return chalk.hex(colors.muted).strikethrough(content);
    case 'pending':
      return chalk.hex(colors.text)(content);
  }
}

function isSettled(status: TuiTodoStatus): boolean {
  return status === 'completed' || status === 'cancelled';
}
