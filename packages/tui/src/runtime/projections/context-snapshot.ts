import type { TuiContextSnapshotResponse } from '../port.js';

interface ContextMessageView {
  readonly kind?: string;
  readonly timestamp?: number | bigint;
  readonly rawJson?: string;
}

interface ContextModelView {
  readonly providerId?: string;
  readonly modelId?: string;
  readonly contextLimit?: number | bigint;
}

export function projectTuiContextSnapshot(input: {
  readonly messages: readonly ContextMessageView[];
  readonly active: boolean;
  readonly model?: ContextModelView;
}): TuiContextSnapshotResponse {
  let latestUsage: NonNullable<TuiContextSnapshotResponse['contextUsage']> | undefined;
  let compaction: TuiContextSnapshotResponse['compaction'];
  let structurer: TuiContextSnapshotResponse['structurer'];
  for (let index = input.messages.length - 1; index >= 0; index -= 1) {
    const message = input.messages[index];
    if (!message) continue;
    if (!compaction) compaction = projectCompaction(message);
    if (!structurer) structurer = readStructurerSnapshot(message.rawJson, message.timestamp);
    if (!latestUsage) latestUsage = readContextUsage(message.rawJson);
    if (compaction && latestUsage && structurer) break;
  }
  const model = projectContextModel(input.model);
  if (!latestUsage) {
    return {
      status: input.active ? 'loading' : 'empty',
      ...(model ? { model } : {}),
      ...(compaction ? { compaction } : {}),
      ...(structurer ? { structurer } : {}),
    };
  }
  return {
    status: input.active ? 'stale' : 'live',
    ...(model ? { model } : {}),
    contextUsage: latestUsage,
    compaction: compaction ?? { state: 'never' },
    ...(structurer ? { structurer } : {}),
  };
}

function projectContextModel(
  model: ContextModelView | undefined,
): TuiContextSnapshotResponse['model'] | undefined {
  if (!model?.providerId || !model.modelId) return undefined;
  const contextWindow = model.contextLimit === undefined ? undefined : Number(model.contextLimit);
  return {
    provider: model.providerId,
    id: model.modelId,
    ...(contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0
      ? { contextWindow }
      : {}),
  };
}

function readContextUsage(
  rawJson: string | undefined,
): NonNullable<TuiContextSnapshotResponse['contextUsage']> | undefined {
  if (!rawJson) return undefined;
  let message: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!isRecord(parsed)) return undefined;
    message = parsed;
  } catch {
    return undefined;
  }
  const rawUsage = message.contextUsage ?? message.context_usage;
  if (!isRecord(rawUsage)) return undefined;
  const contextWindowTokens = nonNegativeNumber(rawUsage.contextWindowTokens);
  const usedTokens = nonNegativeNumber(rawUsage.usedTokens);
  const totalCountSource = rawUsage.totalCountSource;
  if (
    contextWindowTokens === undefined ||
    usedTokens === undefined ||
    (totalCountSource !== 'LOCAL_ESTIMATE' && totalCountSource !== 'PROVIDER_USAGE_ANCHORED')
  ) {
    return undefined;
  }
  const components = Array.isArray(rawUsage.components)
    ? rawUsage.components.flatMap((component) => {
        if (!isRecord(component) || !isContextComponentKind(component.kind)) return [];
        const tokens = nonNegativeNumber(component.tokens);
        return tokens === undefined ? [] : [{ kind: component.kind, tokens }];
      })
    : [];
  return { contextWindowTokens, usedTokens, totalCountSource, components };
}

function projectCompaction(
  message: Pick<ContextMessageView, 'kind' | 'timestamp'>,
): TuiContextSnapshotResponse['compaction'] | undefined {
  const state =
    message.kind === 'compaction_start'
      ? 'running'
      : message.kind === 'compaction'
        ? 'completed'
        : message.kind === 'compaction_failed'
          ? 'failed'
          : undefined;
  if (!state) return undefined;
  return {
    state,
    ...(message.timestamp !== undefined && Number.isFinite(Number(message.timestamp))
      ? { lastCompactedAtMs: Number(message.timestamp) }
      : {}),
  };
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function isContextComponentKind(
  value: unknown,
): value is NonNullable<TuiContextSnapshotResponse['contextUsage']>['components'][number]['kind'] {
  return (
    value === 'SYSTEM_PROMPT' ||
    value === 'MEMORY' ||
    value === 'TOOLS' ||
    value === 'SKILLS' ||
    value === 'MESSAGES' ||
    value === 'OTHER'
  );
}

function readStructurerSnapshot(
  rawJson: string | undefined,
  timestamp: number | bigint | undefined,
): TuiContextSnapshotResponse['structurer'] | undefined {
  if (!rawJson) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const meta = isRecord(parsed.metadata) ? parsed.metadata : undefined;
  const rw = isRecord(meta?.contextRewrite)
    ? meta.contextRewrite
    : isRecord(parsed.contextRewrite)
      ? parsed.contextRewrite
      : undefined;
  if (!rw) return undefined;
  const sessionId = typeof rw.structurerSessionId === 'string' ? rw.structurerSessionId.trim() : '';
  const mode =
    rw.mode === 'living' || rw.mode === 'shelf' || rw.mode === 'tree_fold' ? rw.mode : undefined;
  const topology =
    rw.topology === 'flat_list' ||
    rw.topology === 'tree' ||
    rw.topology === 'dag' ||
    rw.topology === 'nested_graph' ||
    rw.topology === 'file_map'
      ? rw.topology
      : undefined;
  if (!sessionId || !mode || !topology) return undefined;
  const flushCount = nonNegativeNumber(rw.flushCount) ?? 1;
  const usedTokens = nonNegativeNumber(rw.structurerUsedTokens);
  const contextWindowTokens = nonNegativeNumber(rw.structurerContextWindowTokens);
  const tokensBefore = nonNegativeNumber(rw.tokensBefore);
  const tokensAfter = nonNegativeNumber(rw.tokensAfter);
  const lastRewrittenAtMs =
    nonNegativeNumber(rw.createdAtMs) ??
    (timestamp !== undefined && Number.isFinite(Number(timestamp)) ? Number(timestamp) : undefined);
  const rawSubtasks = Array.isArray(rw.subtasks) ? rw.subtasks : [];
  const subtasks: NonNullable<TuiContextSnapshotResponse['structurer']>['subtasks'][number][] = [];
  for (const entry of rawSubtasks) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    const title = typeof entry.title === 'string' ? entry.title.trim() : '';
    const status: 'done' | 'in_progress' | 'todo' | 'blocked' =
      entry.status === 'done' ||
      entry.status === 'in_progress' ||
      entry.status === 'todo' ||
      entry.status === 'blocked'
        ? entry.status
        : 'todo';
    if (!id || !title) continue;
    const parentId =
      typeof entry.parentId === 'string' && entry.parentId.trim() ? entry.parentId.trim() : undefined;
    subtasks.push({ id, title, status, ...(parentId ? { parentId } : {}) });
  }
  return {
    sessionId,
    mode,
    topology,
    flushCount,
    ...(usedTokens !== undefined ? { usedTokens } : {}),
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    ...(tokensBefore !== undefined ? { tokensBefore } : {}),
    ...(tokensAfter !== undefined ? { tokensAfter } : {}),
    ...(lastRewrittenAtMs !== undefined ? { lastRewrittenAtMs } : {}),
    subtasks,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
