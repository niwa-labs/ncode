import type {
  TuiSessionUsage,
  TuiSessionUsageSource,
  TuiSessionUsageSourceRole,
} from '../runtime/port.js';

interface ExitUsageRow {
  readonly source: TuiSessionUsageSourceRole;
  readonly model: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
}

function formatInteger(value: number): string {
  return Math.max(0, Math.round(value)).toLocaleString('en-US');
}

function formatInputWithCache(
  inputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
): string {
  const formattedInput = formatInteger(inputTokens);
  if (cacheReadTokens <= 0) return formattedInput;
  const promptTotal = inputTokens + cacheReadTokens + cacheWriteTokens;
  const cacheHitPct =
    promptTotal > 0 ? Math.min(100, Math.round((cacheReadTokens / promptTotal) * 100)) : 0;
  return `${formattedInput} (${cacheHitPct}% cached)`;
}

function formatCost(costUsd: number): string {
  return `$${costUsd.toFixed(4)}`;
}

function aggregateBySourceAndModel(
  sources: readonly TuiSessionUsageSource[],
): ExitUsageRow[] {
  const grouped = new Map<string, ExitUsageRow>();
  for (const entry of sources) {
    if (entry.totalTokens <= 0 && entry.requests <= 0) continue;
    const model = entry.model.trim() || entry.label.trim() || 'unknown';
    const key = `${entry.source}\0${model}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.requests += entry.requests;
      existing.inputTokens += entry.inputTokens;
      existing.outputTokens += entry.outputTokens;
      existing.cacheReadTokens += entry.cacheReadTokens;
      existing.cacheWriteTokens += entry.cacheWriteTokens;
      existing.totalTokens += entry.totalTokens;
      existing.costUsd += entry.costUsd;
    } else {
      grouped.set(key, {
        source: entry.source,
        model,
        requests: entry.requests,
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        cacheReadTokens: entry.cacheReadTokens,
        cacheWriteTokens: entry.cacheWriteTokens,
        totalTokens: entry.totalTokens,
        costUsd: entry.costUsd,
      });
    }
  }
  return [...grouped.values()];
}

function alignTable(headers: readonly string[], rows: readonly (readonly string[])[]): string[] {
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => (row[index] ?? '').length)),
  );
  const formatRow = (cells: readonly string[]): string =>
    cells
      .map((cell, index) => {
        const width = widths[index] ?? cell.length;
        return index === 0 ? cell.padEnd(width) : cell.padStart(width);
      })
      .join('  ');

  const divider = widths.map((width) => '─'.repeat(width)).join('  ');
  const bodyRows = rows.slice(0, -1);
  const footerRow = rows[rows.length - 1];
  const lines = [formatRow(headers), divider, ...bodyRows.map(formatRow)];
  if (footerRow) {
    lines.push(divider, formatRow(footerRow));
  }
  return lines;
}

/**
 * Formats a compact, Qwen + Codex style post-exit token usage summary for interactive TUI exits.
 * Returns `undefined` when the session recorded zero tokens so empty exits stay clean.
 */
export function formatTuiExitUsageSummary(
  usage: TuiSessionUsage | undefined,
): string | undefined {
  if (!usage) return undefined;
  const totals = usage.totalWithBuiltins ?? usage.summary;
  const aggregatedSources =
    usage.bySource && usage.bySource.length > 0
      ? aggregateBySourceAndModel(usage.bySource)
      : [];

  const grandTotalTokens =
    totals?.totalTokens ??
    aggregatedSources.reduce((sum, entry) => sum + entry.totalTokens, 0);
  if (grandTotalTokens <= 0) return undefined;

  const fallbackModel = usage.rows?.find((row) => (row.model?.trim().length ?? 0) > 0)?.model?.trim();
  const rows: ExitUsageRow[] =
    aggregatedSources.length > 0
      ? aggregatedSources
      : [
          {
            source: 'worker',
            model: fallbackModel ?? 'Session',
            requests: usage.rows?.length ?? 1,
            inputTokens: totals?.inputTokens ?? 0,
            outputTokens: totals?.outputTokens ?? 0,
            cacheReadTokens: totals?.cacheReadTokens ?? 0,
            cacheWriteTokens: totals?.cacheWriteTokens ?? 0,
            totalTokens: grandTotalTokens,
            costUsd: totals?.costUsd ?? 0,
          },
        ];

  const onlyWorker = rows.every((row) => row.source === 'worker');
  const totalCostUsd =
    totals?.costUsd ?? rows.reduce((sum, entry) => sum + entry.costUsd, 0);
  const showCost = totalCostUsd > 0 || rows.some((row) => row.costUsd > 0);

  const headers = showCost
    ? ['Model', 'Reqs', 'Input', 'Output', 'Total', 'Cost']
    : ['Model', 'Reqs', 'Input', 'Output', 'Total'];

  const totalReqs = rows.reduce((sum, entry) => sum + entry.requests, 0);
  const totalInput =
    totals?.inputTokens ?? rows.reduce((sum, entry) => sum + entry.inputTokens, 0);
  const totalOutput =
    totals?.outputTokens ?? rows.reduce((sum, entry) => sum + entry.outputTokens, 0);
  const totalCacheRead =
    totals?.cacheReadTokens ?? rows.reduce((sum, entry) => sum + entry.cacheReadTokens, 0);
  const totalCacheWrite =
    totals?.cacheWriteTokens ?? rows.reduce((sum, entry) => sum + entry.cacheWriteTokens, 0);

  const formattedRows = rows.map((row) => {
    const label = onlyWorker ? row.model : `${row.model} (${row.source})`;
    const base = [
      label,
      formatInteger(row.requests),
      formatInputWithCache(row.inputTokens, row.cacheReadTokens, row.cacheWriteTokens),
      formatInteger(row.outputTokens),
      formatInteger(row.totalTokens),
    ];
    return showCost ? [...base, formatCost(row.costUsd)] : base;
  });

  const footerBase = [
    'Total',
    formatInteger(totalReqs),
    formatInputWithCache(totalInput, totalCacheRead, totalCacheWrite),
    formatInteger(totalOutput),
    formatInteger(grandTotalTokens),
  ];
  formattedRows.push(showCost ? [...footerBase, formatCost(totalCostUsd)] : footerBase);

  const tableLines = alignTable(headers, formattedRows);
  return `\nToken usage:\n${tableLines.map((line) => `  ${line}`).join('\n')}\n`;
}
