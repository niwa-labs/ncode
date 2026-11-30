import type { Component } from '../rendering/component.js';
import { truncateToWidth } from '../rendering/text.js';
import { sanitizeTerminalText } from '../rendering/terminal-text.js';
import { tuiChalk as chalk, tuiColors as colors } from '../theme/runtime.js';
import type {
  TranscriptContextComponent,
  TranscriptContextComponentKind,
  TranscriptContextVisualization,
} from './model.js';

const COMPONENT_KINDS: readonly TranscriptContextComponentKind[] = [
  'SYSTEM_PROMPT',
  'MEMORY',
  'TOOLS',
  'SKILLS',
  'MESSAGES',
  'OTHER',
];
const COMPONENT_LABELS: Record<TranscriptContextComponentKind, string> = {
  SYSTEM_PROMPT: 'System prompt',
  MEMORY: 'Memory',
  TOOLS: 'Tools',
  SKILLS: 'Skills',
  MESSAGES: 'Messages',
  OTHER: 'Other',
};
const MAX_CONTENT_WIDTH = 128;
const WIDE_GRID_MIN_WIDTH = 80;
const SIDE_BY_SIDE_MIN_WIDTH = 48;
const GRID_GUTTER = 3;
const GRID_FILLED = '⛁';
const GRID_PARTIAL = '⛀';
const GRID_FREE = '⛶';
const GRID_COMPACTION = '⛝';
const COLOR_STRUCTURED = '#2dd4bf';
const COLOR_RAW_PINNED = '#f59e0b';
const COLOR_RAW_TAIL = '#60a5fa';
const STRUCTURED_GRADIENT_PALETTE = ['#14b8a6', '#2dd4bf', '#38bdf8'] as const;
const RAW_PINNED_GRADIENT_PALETTE = ['#d97706', '#f59e0b', '#fbbf24'] as const;
const RAW_TAIL_GRADIENT_PALETTE = ['#3b82f6', '#60a5fa', '#818cf8'] as const;

interface ContextGridCategory {
  readonly label: string;
  readonly tokens: number;
  readonly color: string;
}

interface ContextGridCell {
  readonly glyph: string;
  readonly color: string;
}

/** Transcript-native, width-safe visualization of Runtime-owned context tokens. */
export class ContextVisualization implements Component {
  constructor(private readonly data: TranscriptContextVisualization) {}

  invalidate(): void {}

  render(rawWidth: number): string[] {
    const width = Math.min(MAX_CONTENT_WIDTH, Math.max(0, Math.floor(rawWidth)));
    if (width === 0) return [];
    if (width < 8) return [truncateToWidth('Context', width, '…')];

    const components = normalizeComponents(this.data.components, this.data.usedTokens);
    const lines = [...this.header(), ''];
    if (hasContextWindow(this.data)) {
      lines.push(...this.contextMap(components, width));
    } else {
      lines.push(...this.unavailableContext(components));
    }
    lines.push('', ...this.compactionRows());
    const structurerLines = this.structurerRows(width);
    if (structurerLines.length > 0) {
      lines.push('', ...structurerLines);
    }
    return lines.map((line) => truncateToWidth(line, width, chalk.hex(colors.dim)('…')));
  }

  private header(): string[] {
    const title = chalk.bold.hex(colors.text)('Context');
    const health = contextHealth(this.data.utilization);
    const healthLabel = chalk.bold.hex(health.color)(health.label);
    const heading = `${title}${chalk.hex(colors.dim)(' · ')}${healthLabel}`;
    const stateLabel = this.data.snapshotState === 'stale' ? 'Last completed run' : 'Live now';
    const stateColor = this.data.snapshotState === 'stale' ? colors.warning : colors.success;
    const marker = this.data.snapshotState === 'stale' ? '○' : '●';
    const metadata = `${chalk.bold.hex(stateColor)(marker)} ${chalk.hex(stateColor)(
      stateLabel,
    )} · ${chalk.hex(colors.dim)(safeInline(this.data.model))} · ${chalk.hex(colors.dim)(
      formatBasis(this.data.basis),
    )}`;
    return [heading, metadata];
  }

  private contextMap(components: readonly TranscriptContextComponent[], width: number): string[] {
    const contextWindow = this.data.contextWindow as number;
    const gridColumns =
      width >= WIDE_GRID_MIN_WIDTH ? 10 : Math.min(5, Math.max(1, Math.floor((width + 1) / 2)));
    const gridRows = width >= WIDE_GRID_MIN_WIDTH ? 10 : 5;
    const totalCells = gridColumns * gridRows;
    const categories = gridCategories(components, this.data.usedTokens, this.data.structurer);
    const reserveTokens = compactionReserveTokens(this.data);
    const cells = planGridCells(
      categories,
      this.data.usedTokens,
      contextWindow,
      reserveTokens,
      totalCells,
    );
    const grid = renderGrid(cells, gridColumns, gridRows);
    const legend = renderLegend(
      categories,
      this.data.usedTokens,
      contextWindow,
      reserveTokens,
      components.length > 0,
    );

    const compositionBar = renderStructuredVsRawBar(this.data.structurer, width);

    if (width < SIDE_BY_SIDE_MIN_WIDTH) {
      return compositionBar.length > 0
        ? [...grid, '', ...legend, '', ...compositionBar]
        : [...grid, '', ...legend];
    }

    const gridWidth = gridColumns * 2 - 1;
    const lines: string[] = [];
    const lineCount = Math.max(grid.length, legend.length);
    for (let index = 0; index < lineCount; index += 1) {
      const gridLine = grid[index] ?? ' '.repeat(gridWidth);
      const legendLine = legend[index] ?? '';
      lines.push(
        legendLine.length > 0 ? `${gridLine}${' '.repeat(GRID_GUTTER)}${legendLine}` : gridLine,
      );
    }
    if (compositionBar.length > 0) {
      lines.push('', ...compositionBar);
    }
    return lines;
  }

  private unavailableContext(components: readonly TranscriptContextComponent[]): string[] {
    const lines = [
      chalk.bold.hex(colors.text)(`${formatCompact(this.data.usedTokens)} counted`),
      chalk.hex(colors.dim)('The context window size is unavailable.'),
    ];
    if (components.length === 0) return lines;

    lines.push('', chalk.italic.hex(colors.muted)('Usage by category'));
    for (const component of components) {
      if (component.tokens <= 0) continue;
      const color = componentColor(component.kind);
      lines.push(
        `${chalk.hex(color)(GRID_FILLED)} ${chalk.hex(colors.text)(COMPONENT_LABELS[component.kind])}: ${chalk.hex(
          colors.dim,
        )(`${formatCompact(component.tokens)} tokens`)}`,
      );
    }
    return lines;
  }

  private compactionRows(): string[] {
    const lifecycle = formatCompaction(this.data.compaction);
    const threshold = this.data.compactionThresholdTokens;
    const window = this.data.contextWindow;
    if (
      threshold === null ||
      window === null ||
      !Number.isFinite(threshold) ||
      threshold < 0 ||
      !Number.isFinite(window) ||
      window <= 0
    ) {
      return [
        `${chalk.bold.hex(colors.muted)('Auto-compact')}${chalk.hex(colors.dim)(' · ')}${paintCompaction(
          lifecycle,
          this.data.compaction,
        )}`,
      ];
    }

    const thresholdPercent = Math.round((threshold / window) * 100);
    const distance = formatCompact(Math.max(0, threshold - this.data.usedTokens));
    const heading = `${chalk.bold.hex(colors.muted)('Auto-compact')}${chalk.hex(colors.dim)(
      ' · ',
    )}${paintCompaction(lifecycle, this.data.compaction)}`;
    const detail = `Starts at ${formatCompact(threshold)} · ${thresholdPercent}% of window · ${distance} away`;
    return [heading, paintCompaction(detail, this.data.compaction)];
  }

  private structurerRows(width: number): string[] {
    const s = this.data.structurer;
    if (!s) return [];
    const lines: string[] = [];
    const heading = `${chalk.bold.hex(colors.text)('Companion session (2nd context)')}${chalk.hex(colors.dim)(' · ')}${chalk.hex(COLOR_STRUCTURED)(`${s.mode}/${s.topology}`)}`;
    lines.push(heading);

    const metaParts: string[] = [
      `session ${safeInline(s.sessionId.slice(0, 14))}`,
      `${s.flushCount} flush${s.flushCount === 1 ? '' : 'es'}`,
    ];
    if (s.rolloverCount !== undefined && s.rolloverCount > 0) {
      metaParts.push(`${s.rolloverCount} rollover${s.rolloverCount === 1 ? '' : 's'}`);
    }
    if (s.tokensBefore !== undefined && s.tokensAfter !== undefined && s.tokensAfter < s.tokensBefore) {
      metaParts.push(`main ${formatCompact(s.tokensBefore)} → ${formatCompact(s.tokensAfter)}`);
    }
    lines.push(chalk.hex(colors.dim)(metaParts.join(' · ')));

    // Render the embedded 2nd session's own context map in the exact same grid + legend style
    // as the main session (marking the 50% self-rollover zone with `⛝`).
    if (s.usedTokens !== undefined && s.contextWindowTokens && s.contextWindowTokens > 0) {
      const companionWindow = s.contextWindowTokens;
      const companionUsed = Math.max(0, s.usedTokens);
      const rolloverThreshold = Math.floor(companionWindow * 0.5);
      const rolloverReserve = Math.min(
        Math.max(0, companionWindow - Math.min(companionWindow, companionUsed)),
        Math.max(0, companionWindow - rolloverThreshold),
      );
      const gridColumns =
        width >= WIDE_GRID_MIN_WIDTH ? 10 : Math.min(5, Math.max(1, Math.floor((width + 1) / 2)));
      const gridRows = width >= WIDE_GRID_MIN_WIDTH ? 5 : 5;
      const totalCells = gridColumns * gridRows;
      const companionCategories: ContextGridCategory[] =
        companionUsed > 0
          ? [{ label: 'Companion memory', tokens: companionUsed, color: COLOR_STRUCTURED }]
          : [];
      const companionCells = planGridCells(
        companionCategories,
        companionUsed,
        companionWindow,
        rolloverReserve,
        totalCells,
      );
      const companionGrid = renderGrid(companionCells, gridColumns, gridRows);
      const companionLegend = renderCompanionLegend(
        companionUsed,
        companionWindow,
        rolloverReserve,
      );
      lines.push('');
      if (width < SIDE_BY_SIDE_MIN_WIDTH) {
        lines.push(...companionGrid, '', ...companionLegend);
      } else {
        const gridWidth = gridColumns * 2 - 1;
        const lineCount = Math.max(companionGrid.length, companionLegend.length);
        for (let index = 0; index < lineCount; index += 1) {
          const gLine = companionGrid[index] ?? ' '.repeat(gridWidth);
          const lLine = companionLegend[index] ?? '';
          lines.push(lLine.length > 0 ? `${gLine}${' '.repeat(GRID_GUTTER)}${lLine}` : gLine);
        }
      }
    } else if (s.usedTokens !== undefined) {
      lines.push(chalk.hex(colors.dim)(`2nd ctx ${formatCompact(s.usedTokens)} tokens`));
    }

    if (s.outOfScope && s.outOfScope.length > 0) {
      lines.push(
        `${chalk.hex(colors.muted)('Scope guard: ')}${chalk.hex(colors.dim)(`avoid ${s.outOfScope.slice(0, 3).map(safeInline).join(' · ')}`)}`,
      );
    }

    if (s.stageGuidance) {
      lines.push(
        `${chalk.hex(COLOR_STRUCTURED)('→ Guidance: ')}${chalk.hex(colors.text)(safeInline(s.stageGuidance))}`,
      );
    }

    if (s.subtasks.length > 0) {
      const done = s.subtasks.filter((t) => t.status === 'done').length;
      const active = s.subtasks.filter((t) => t.status === 'in_progress').length;
      const blocked = s.subtasks.filter((t) => t.status === 'blocked').length;
      const counts = [`${done}/${s.subtasks.length} done`];
      if (active > 0) counts.push(`${active} active`);
      if (blocked > 0) counts.push(`${blocked} blocked`);
      lines.push('', chalk.italic.hex(colors.muted)(`Stages & steps (${counts.join(', ')})`));
      const shown = s.subtasks.slice(0, 12);
      for (const task of shown) {
        const indent = task.parentId ? '  ' : '';
        const marker =
          task.status === 'done'
            ? chalk.hex(colors.success)('✓')
            : task.status === 'in_progress'
              ? chalk.bold.hex(colors.signal)('●')
              : task.status === 'blocked'
                ? chalk.bold.hex(colors.warning)('!')
                : chalk.hex(colors.dim)('○');
        const label =
          task.status === 'done'
            ? chalk.hex(colors.muted)(safeInline(task.title))
            : task.status === 'in_progress'
              ? chalk.bold.hex(colors.text)(safeInline(task.title))
              : task.status === 'blocked'
                ? chalk.hex(colors.warning)(safeInline(task.title))
                : chalk.hex(colors.text)(safeInline(task.title));
        const progress =
          task.progressPct !== undefined && (task.isStage || !task.parentId)
            ? ` ${renderInlineProgressBar(task.progressPct, task.status)}`
            : '';
        lines.push(`${indent}${marker} ${label}${progress}`);
      }
      if (s.subtasks.length > shown.length) {
        lines.push(chalk.hex(colors.dim)(`… +${s.subtasks.length - shown.length} more items`));
      }
    }
    return lines;
  }
}

function normalizeComponents(
  components: readonly TranscriptContextComponent[],
  usedTokens: number,
): TranscriptContextComponent[] {
  if (components.length !== COMPONENT_KINDS.length) return [];
  const normalized = components.flatMap((component, index) =>
    component.kind === COMPONENT_KINDS[index] &&
    Number.isFinite(component.tokens) &&
    component.tokens >= 0
      ? [{ kind: component.kind, tokens: Math.floor(component.tokens) }]
      : [],
  );
  return normalized.length === COMPONENT_KINDS.length &&
    normalized.reduce((sum, component) => sum + component.tokens, 0) === Math.floor(usedTokens)
    ? normalized
    : [];
}

function contextHealth(utilization: number | null): { label: string; color: string } {
  if (utilization === null || !Number.isFinite(utilization)) {
    return { label: 'Window unavailable', color: colors.dim };
  }
  const ratio = clampRatio(utilization);
  if (ratio >= 0.95) return { label: 'Nearly full', color: colors.error };
  if (ratio >= 0.85) return { label: 'Running low', color: colors.error };
  if (ratio >= 0.7) return { label: 'Keep an eye on it', color: colors.warning };
  if (ratio >= 0.45) return { label: 'Comfortable', color: colors.signal };
  return { label: 'Plenty of room', color: colors.success };
}

function formatBasis(basis: TranscriptContextVisualization['basis']): string {
  return basis === 'provider-usage' ? 'Provider count' : 'Runtime estimate';
}

function formatCompaction(state: TranscriptContextVisualization['compaction']): string {
  if (state === 'never') return 'Not needed yet';
  if (state === 'completed') return 'Last pass completed';
  if (state === 'running') return 'Compacting now';
  return 'Last pass failed';
}

function paintCompaction(
  value: string,
  state: TranscriptContextVisualization['compaction'],
): string {
  const color =
    state === 'failed'
      ? colors.error
      : state === 'running'
        ? colors.signal
        : state === 'completed'
          ? colors.success
          : colors.dim;
  return chalk.hex(color)(value);
}

function safeInline(value: string): string {
  return sanitizeTerminalText(value).replace(/\s+/gu, ' ').trim();
}

function clampRatio(value: number): number {
  return Math.min(1, Math.max(0, value));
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

function hasContextWindow(
  data: TranscriptContextVisualization,
): data is TranscriptContextVisualization & { contextWindow: number; utilization: number } {
  return (
    data.contextWindow !== null &&
    Number.isFinite(data.contextWindow) &&
    data.contextWindow > 0 &&
    data.utilization !== null &&
    Number.isFinite(data.utilization)
  );
}

function splitStructuredRawCategories(
  messageTokens: number,
  structurer: TranscriptContextVisualization['structurer'],
): ContextGridCategory[] | undefined {
  if (!structurer || messageTokens <= 0) return undefined;
  const structured = Math.max(0, structurer.structuredTokens ?? 0);
  const pinned = Math.max(0, structurer.rawKeptTokens ?? 0);
  const tail = Math.max(0, structurer.rawTailTokens ?? 0);
  const sum = structured + pinned + tail;
  if (sum <= 0 || structured <= 0) return undefined;
  const scale = messageTokens / sum;
  const out: ContextGridCategory[] = [];
  const sTok = Math.round(structured * scale);
  const pTok = Math.round(pinned * scale);
  const tTok = Math.max(0, messageTokens - sTok - pTok);
  if (sTok > 0) out.push({ label: 'Structured', tokens: sTok, color: COLOR_STRUCTURED });
  if (pTok > 0) out.push({ label: 'Raw pinned', tokens: pTok, color: COLOR_RAW_PINNED });
  if (tTok > 0) out.push({ label: 'Raw tail', tokens: tTok, color: COLOR_RAW_TAIL });
  return out.length > 0 ? out : undefined;
}

function gridCategories(
  components: readonly TranscriptContextComponent[],
  usedTokens: number,
  structurer?: TranscriptContextVisualization['structurer'],
): ContextGridCategory[] {
  if (components.length === 0) {
    const split = splitStructuredRawCategories(usedTokens, structurer);
    if (split) return split;
    return usedTokens > 0
      ? [{ label: 'Used context', tokens: usedTokens, color: colors.accent }]
      : [];
  }
  return components.flatMap((component) => {
    if (component.tokens <= 0) return [];
    if (component.kind === 'MESSAGES') {
      const split = splitStructuredRawCategories(component.tokens, structurer);
      if (split) return split;
    }
    return [
      {
        label: COMPONENT_LABELS[component.kind],
        tokens: component.tokens,
        color: componentColor(component.kind),
      },
    ];
  });
}

function renderGradientSegment(count: number, palette: readonly string[]): string {
  if (count <= 0) return '';
  let out = '';
  for (let i = 0; i < count; i += 1) {
    const idx = Math.min(
      palette.length - 1,
      Math.floor((i / Math.max(1, count)) * palette.length),
    );
    out += chalk.hex(palette[idx]!)('█');
  }
  return out;
}

function renderStructuredVsRawBar(
  structurer: TranscriptContextVisualization['structurer'],
  width: number,
): string[] {
  if (!structurer) return [];
  const structured = Math.max(0, structurer.structuredTokens ?? 0);
  const pinned = Math.max(0, structurer.rawKeptTokens ?? 0);
  const tail = Math.max(0, structurer.rawTailTokens ?? 0);
  const total = structured + pinned + tail;
  if (total <= 0) return [];

  const barWidth = Math.max(12, Math.min(36, width - 26));
  const sCells = structured > 0 ? Math.max(1, Math.round((structured / total) * barWidth)) : 0;
  const pCells = pinned > 0 ? Math.max(1, Math.round((pinned / total) * barWidth)) : 0;
  let tCells = Math.max(0, barWidth - sCells - pCells);
  if (tail > 0 && tCells === 0 && barWidth > 2) {
    tCells = 1;
  }
  const sep = chalk.hex(colors.dim)('▏');
  const segments: string[] = [];
  if (sCells > 0) segments.push(renderGradientSegment(sCells, STRUCTURED_GRADIENT_PALETTE));
  if (pCells > 0) segments.push(renderGradientSegment(pCells, RAW_PINNED_GRADIENT_PALETTE));
  if (tCells > 0) segments.push(renderGradientSegment(tCells, RAW_TAIL_GRADIENT_PALETTE));

  const legendParts: string[] = [];
  if (structured > 0) {
    legendParts.push(
      `${chalk.hex(COLOR_STRUCTURED)('■ Structured')} ${chalk.hex(colors.dim)(`${formatCompact(structured)} (${formatPercent(structured, total)})`)}`,
    );
  }
  if (pinned > 0) {
    legendParts.push(
      `${chalk.hex(COLOR_RAW_PINNED)('■ Pinned')} ${chalk.hex(colors.dim)(`${formatCompact(pinned)} (${formatPercent(pinned, total)})`)}`,
    );
  }
  if (tail > 0) {
    legendParts.push(
      `${chalk.hex(COLOR_RAW_TAIL)('■ Raw tail')} ${chalk.hex(colors.dim)(`${formatCompact(tail)} (${formatPercent(tail, total)})`)}`,
    );
  }

  return [
    `${chalk.italic.hex(colors.muted)('Message mix')}  ${chalk.hex(colors.dim)('[')}${segments.join(sep)}${chalk.hex(colors.dim)(']')}`,
    legendParts.join(chalk.hex(colors.dim)(' · ')),
  ];
}

function renderCompanionLegend(
  usedTokens: number,
  contextWindow: number,
  rolloverReserve: number,
): string[] {
  const clampedUsed = Math.min(contextWindow, Math.max(0, usedTokens));
  const freeBeforeRollover = Math.max(0, contextWindow - clampedUsed - rolloverReserve);
  return [
    `${chalk.bold.hex(colors.text)(formatCompact(clampedUsed))}${chalk.hex(colors.dim)(
      `/${formatCompact(contextWindow)} tokens (${formatPercent(clampedUsed, contextWindow)} used)`,
    )}`,
    `${chalk.hex(COLOR_STRUCTURED)(GRID_FILLED)} ${chalk.hex(colors.text)('Companion memory')}: ${chalk.hex(colors.dim)(`${formatCompact(clampedUsed)} (${formatPercent(clampedUsed, contextWindow)})`)}`,
    `${chalk.hex(colors.dim)(GRID_FREE)} ${chalk.hex(colors.text)('Headroom before rollover')}: ${chalk.hex(colors.dim)(`${formatCompact(freeBeforeRollover)} (${formatPercent(freeBeforeRollover, contextWindow)})`)}`,
    `${chalk.hex(colors.warning)(GRID_COMPACTION)} ${chalk.hex(colors.muted)('Self-rollover reserve (50%)')}: ${chalk.hex(colors.dim)(`${formatCompact(rolloverReserve)} (${formatPercent(rolloverReserve, contextWindow)})`)}`,
  ];
}

function renderInlineProgressBar(
  progressPct: number,
  status: 'done' | 'in_progress' | 'todo' | 'blocked',
): string {
  const pct = Math.round(Math.max(0, Math.min(100, progressPct)) / 5) * 5;
  const cells = 8;
  const filled = Math.round((pct / 100) * cells);
  const empty = cells - filled;
  const fillColor =
    status === 'done' || pct >= 100
      ? colors.success
      : status === 'blocked'
        ? colors.warning
        : COLOR_STRUCTURED;
  return `${chalk.hex(colors.dim)('[')}${chalk.hex(fillColor)('█'.repeat(filled))}${chalk.hex(colors.dim)('░'.repeat(empty))}${chalk.hex(colors.dim)(']')} ${chalk.hex(status === 'done' ? colors.success : colors.muted)(`${pct}%`)}`;
}

function componentColor(kind: TranscriptContextComponentKind): string {
  if (kind === 'SYSTEM_PROMPT') return colors.wordmarkHighlight;
  if (kind === 'MEMORY') return colors.orbit;
  if (kind === 'TOOLS') return colors.accent;
  if (kind === 'SKILLS') return colors.success;
  if (kind === 'MESSAGES') return colors.wordmarkShadow;
  return colors.muted;
}

function compactionReserveTokens(data: TranscriptContextVisualization): number {
  const window = data.contextWindow;
  const threshold = data.compactionThresholdTokens;
  if (
    window === null ||
    !Number.isFinite(window) ||
    window <= 0 ||
    threshold === null ||
    !Number.isFinite(threshold) ||
    threshold < 0
  ) {
    return 0;
  }
  const remaining = Math.max(0, window - Math.min(window, data.usedTokens));
  return Math.min(remaining, Math.max(0, window - threshold));
}

function planGridCells(
  categories: readonly ContextGridCategory[],
  usedTokens: number,
  contextWindow: number,
  reserveTokens: number,
  totalCells: number,
): ContextGridCell[] {
  const exactUsedCells = clampRatio(usedTokens / contextWindow) * totalCells;
  const usedCells = Math.min(totalCells, exactUsedCells > 0 ? Math.ceil(exactUsedCells) : 0);
  const allocations = allocateCells(categories, usedCells);
  const cells: ContextGridCell[] = [];
  for (const [index, category] of categories.entries()) {
    const count = allocations[index] ?? 0;
    for (let cell = 0; cell < count; cell += 1) {
      cells.push({ glyph: GRID_FILLED, color: category.color });
    }
  }

  const partial = exactUsedCells - Math.floor(exactUsedCells);
  if (cells.length > 0 && partial > 0 && partial < 0.7) {
    const last = cells[cells.length - 1];
    if (last) cells[cells.length - 1] = { ...last, glyph: GRID_PARTIAL };
  }

  const availableCells = totalCells - cells.length;
  const reserveCells = Math.min(
    availableCells,
    Math.max(0, Math.round(clampRatio(reserveTokens / contextWindow) * totalCells)),
  );
  const freeCells = Math.max(0, availableCells - reserveCells);
  for (let index = 0; index < freeCells; index += 1) {
    cells.push({ glyph: GRID_FREE, color: colors.dim });
  }
  for (let index = 0; index < reserveCells; index += 1) {
    cells.push({ glyph: GRID_COMPACTION, color: colors.warning });
  }
  return cells;
}

function allocateCells(categories: readonly ContextGridCategory[], cellCount: number): number[] {
  if (categories.length === 0 || cellCount <= 0) return categories.map(() => 0);
  const totalTokens = categories.reduce((sum, category) => sum + category.tokens, 0);
  if (totalTokens <= 0) return categories.map(() => 0);

  const exact = categories.map((category) => (category.tokens / totalTokens) * cellCount);
  const allocated = exact.map(Math.floor);
  let remainder = cellCount - allocated.reduce((sum, count) => sum + count, 0);
  const order = exact
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((left, right) => right.fraction - left.fraction || left.index - right.index);
  for (const entry of order) {
    if (remainder <= 0) break;
    allocated[entry.index] = (allocated[entry.index] ?? 0) + 1;
    remainder -= 1;
  }
  return allocated;
}

function renderGrid(cells: readonly ContextGridCell[], columns: number, rows: number): string[] {
  const lines: string[] = [];
  for (let row = 0; row < rows; row += 1) {
    const rowCells = cells.slice(row * columns, (row + 1) * columns);
    lines.push(rowCells.map((cell) => chalk.hex(cell.color)(cell.glyph)).join(' '));
  }
  return lines;
}

function renderLegend(
  categories: readonly ContextGridCategory[],
  usedTokens: number,
  contextWindow: number,
  reserveTokens: number,
  hasBreakdown: boolean,
): string[] {
  const clampedUsed = Math.min(contextWindow, Math.max(0, usedTokens));
  const freeTokens = Math.max(0, contextWindow - clampedUsed - reserveTokens);
  const lines = [
    `${chalk.bold.hex(colors.text)(formatCompact(clampedUsed))}${chalk.hex(colors.dim)(
      `/${formatCompact(contextWindow)} tokens (${formatPercent(clampedUsed, contextWindow)} used)`,
    )}`,
    '',
    chalk.italic.hex(colors.muted)('Usage by category'),
  ];

  for (const category of categories) {
    lines.push(
      `${chalk.hex(category.color)(GRID_FILLED)} ${chalk.hex(colors.text)(category.label)}: ${chalk.hex(
        colors.dim,
      )(
        `${formatCompact(category.tokens)} tokens (${formatPercent(category.tokens, contextWindow)})`,
      )}`,
    );
  }
  lines.push(
    `${chalk.hex(colors.dim)(GRID_FREE)} ${chalk.hex(colors.text)('Free space')}: ${chalk.hex(
      colors.dim,
    )(`${formatCompact(freeTokens)} (${formatPercent(freeTokens, contextWindow)})`)}`,
  );
  if (reserveTokens > 0) {
    lines.push(
      `${chalk.hex(colors.warning)(GRID_COMPACTION)} ${chalk.hex(colors.muted)(
        'Auto-compact buffer',
      )}: ${chalk.hex(colors.dim)(
        `${formatCompact(reserveTokens)} tokens (${formatPercent(reserveTokens, contextWindow)})`,
      )}`,
    );
  }
  if (!hasBreakdown) {
    lines.push('', chalk.hex(colors.dim)('Breakdown by category is not ready yet.'));
  }
  return lines;
}

function formatPercent(part: number, whole: number): string {
  if (!Number.isFinite(whole) || whole <= 0) return '0%';
  const percentage = (Math.max(0, part) / whole) * 100;
  if (percentage > 0 && percentage < 0.1) return '<0.1%';
  return `${percentage.toFixed(1).replace(/\.0$/u, '')}%`;
}
