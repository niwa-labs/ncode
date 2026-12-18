import { isContextCompressionStrategyId } from '@mavis/context-compaction';
import type { SessionContextStrategyPayload } from '@mavis/protocol/local';
import type {
  TuiAdvisor,
  TuiContextAdvisorSnapshot,
  TuiContextSnapshotResponse,
} from '../port.js';

interface ContextMessageToolCallView {
  readonly toolName?: string;
  readonly toolCallResultData?: string;
}

interface ContextMessageView {
  readonly kind?: string;
  readonly timestamp?: number | bigint;
  readonly rawJson?: string;
  readonly raw_json?: string;
  readonly toolCalls?: readonly ContextMessageToolCallView[];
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
  readonly strategy?: SessionContextStrategyPayload;
  readonly advisorConfig?: TuiAdvisor;
  readonly compactionBuffer?: TuiContextSnapshotResponse['compactionBuffer'];
}): TuiContextSnapshotResponse {
  let latestUsage: NonNullable<TuiContextSnapshotResponse['contextUsage']> | undefined;
  let compaction: TuiContextSnapshotResponse['compaction'];
  let structurer: TuiContextSnapshotResponse['structurer'];
  for (let index = input.messages.length - 1; index >= 0; index -= 1) {
    const message = input.messages[index];
    if (!message) continue;
    if (!compaction) compaction = projectCompaction(message);
    const rawJson = message.rawJson ?? message.raw_json;
    if (!structurer) structurer = readStructurerSnapshot(rawJson, message.timestamp);
    if (!latestUsage) latestUsage = readContextUsage(rawJson);
    if (compaction && latestUsage && structurer) break;
  }
  const model = projectContextModel(input.model);
  const strategy =
    input.strategy && Object.keys(input.strategy).length > 0 ? input.strategy : undefined;
  const advisor = projectAdvisorSnapshot(input.messages, strategy, input.advisorConfig);
  const compactionBuffer =
    input.compactionBuffer && input.compactionBuffer.status !== 'idle'
      ? input.compactionBuffer
      : undefined;
  if (!latestUsage) {
    return {
      status: input.active ? 'loading' : 'empty',
      ...(model ? { model } : {}),
      ...(compaction ? { compaction } : {}),
      ...(compactionBuffer ? { compactionBuffer } : {}),
      ...(structurer ? { structurer } : {}),
      ...(strategy ? { strategy } : {}),
      ...(advisor ? { advisor } : {}),
    };
  }
  return {
    status: input.active ? 'stale' : 'live',
    ...(model ? { model } : {}),
    contextUsage: latestUsage,
    compaction: compaction ?? { state: 'never' },
    ...(compactionBuffer ? { compactionBuffer } : {}),
    ...(structurer ? { structurer } : {}),
    ...(strategy ? { strategy } : {}),
    ...(advisor ? { advisor } : {}),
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

/**
 * Assistant replies persist wire snake_case (`decorateEvent`), while manual `compaction` rows and
 * older history rows persist in-memory camelCase.
 */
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
  const contextWindowTokens = nonNegativeNumber(
    rawUsage.context_window_tokens ?? rawUsage.contextWindowTokens,
  );
  const usedTokens = nonNegativeNumber(rawUsage.used_tokens ?? rawUsage.usedTokens);
  const totalCountSource = rawUsage.total_count_source ?? rawUsage.totalCountSource;
  if (
    contextWindowTokens === undefined ||
    contextWindowTokens <= 0 ||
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
  const flushCount = nonNegativeNumber(rw.flushCount) ?? 0;
  const rolloverCount = nonNegativeNumber(rw.rolloverCount);
  const usedTokens = nonNegativeNumber(rw.structurerUsedTokens);
  const systemTokens = nonNegativeNumber(rw.structurerSystemTokens);
  const toolsTokens = nonNegativeNumber(rw.structurerToolsTokens);
  const contextWindowTokens = nonNegativeNumber(rw.structurerContextWindowTokens);
  const modelId =
    typeof rw.structurerModelId === 'string' && rw.structurerModelId.trim()
      ? rw.structurerModelId.trim()
      : undefined;
  const effort =
    typeof rw.structurerEffort === 'string' && rw.structurerEffort.trim()
      ? rw.structurerEffort.trim()
      : undefined;
  const tokensBefore = nonNegativeNumber(rw.tokensBefore);
  const tokensAfter = nonNegativeNumber(rw.tokensAfter);
  const structuredTokens = nonNegativeNumber(rw.structuredTokens);
  const rawKeptTokens = nonNegativeNumber(rw.rawKeptTokens);
  const rawTailTokens = nonNegativeNumber(rw.rawTailTokens);
  const stageGuidance =
    typeof rw.stageGuidance === 'string' && rw.stageGuidance.trim()
      ? rw.stageGuidance.trim()
      : undefined;
  const outOfScope = Array.isArray(rw.outOfScope)
    ? rw.outOfScope.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : undefined;
  const lastRewrittenAtMs =
    nonNegativeNumber(rw.createdAtMs) ??
    (timestamp !== undefined && Number.isFinite(Number(timestamp)) ? Number(timestamp) : undefined);
  const workerCompactionStrategy = isContextCompressionStrategyId(rw.workerCompactionStrategy)
    ? rw.workerCompactionStrategy
    : undefined;
  const thinkerCompactionStrategy = isContextCompressionStrategyId(rw.thinkerCompactionStrategy)
    ? rw.thinkerCompactionStrategy
    : undefined;
  const toolProtocol =
    typeof rw.toolProtocol === 'string' && rw.toolProtocol.trim()
      ? rw.toolProtocol.trim()
      : undefined;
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
    const progressPct =
      typeof entry.progressPct === 'number' && Number.isFinite(entry.progressPct)
        ? Math.round(Math.max(0, Math.min(100, entry.progressPct)) / 5) * 5
        : undefined;
    const done = typeof entry.done === 'boolean' ? entry.done : undefined;
    const isStage = typeof entry.isStage === 'boolean' ? entry.isStage : undefined;
    subtasks.push({
      id,
      title,
      status,
      ...(parentId ? { parentId } : {}),
      ...(progressPct !== undefined ? { progressPct } : {}),
      ...(done !== undefined ? { done } : {}),
      ...(isStage !== undefined ? { isStage } : {}),
    });
  }
  return {
    sessionId,
    mode,
    topology,
    flushCount,
    ...(rolloverCount !== undefined ? { rolloverCount } : {}),
    ...(usedTokens !== undefined ? { usedTokens } : {}),
    ...(systemTokens !== undefined ? { systemTokens } : {}),
    ...(toolsTokens !== undefined ? { toolsTokens } : {}),
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    ...(modelId ? { modelId } : {}),
    ...(effort ? { effort } : {}),
    ...(tokensBefore !== undefined ? { tokensBefore } : {}),
    ...(tokensAfter !== undefined ? { tokensAfter } : {}),
    ...(structuredTokens !== undefined ? { structuredTokens } : {}),
    ...(rawKeptTokens !== undefined ? { rawKeptTokens } : {}),
    ...(rawTailTokens !== undefined ? { rawTailTokens } : {}),
    ...(stageGuidance ? { stageGuidance } : {}),
    ...(outOfScope && outOfScope.length > 0 ? { outOfScope } : {}),
    ...(lastRewrittenAtMs !== undefined ? { lastRewrittenAtMs } : {}),
    ...(workerCompactionStrategy ? { workerCompactionStrategy } : {}),
    ...(thinkerCompactionStrategy ? { thinkerCompactionStrategy } : {}),
    ...(toolProtocol ? { toolProtocol } : {}),
    subtasks,
  };
}

function projectAdvisorSnapshot(
  messages: readonly ContextMessageView[],
  strategy: SessionContextStrategyPayload | undefined,
  advisorConfig: TuiAdvisor | undefined,
): TuiContextAdvisorSnapshot | undefined {
  let reviewCount = 0;
  let lastOutcome: string | undefined;
  let lastReviewAtMs: number | undefined;
  let observedModel: string | undefined;

  for (const message of messages) {
    const ts =
      message.timestamp !== undefined && Number.isFinite(Number(message.timestamp))
        ? Number(message.timestamp)
        : undefined;
    let countedMessage = false;
    for (const tc of message.toolCalls ?? []) {
      if (tc.toolName !== 'advisor' && tc.toolName !== 'advisor_review') continue;
      reviewCount += 1;
      countedMessage = true;
      if (ts !== undefined) lastReviewAtMs = ts;
      const facts = parseAdvisorResultDetails(tc.toolCallResultData);
      if (facts.outcome) lastOutcome = facts.outcome;
      if (facts.model) observedModel = facts.model;
    }
    if (!countedMessage && message.kind === 'advisor_review') {
      reviewCount += 1;
      if (ts !== undefined) lastReviewAtMs = ts;
      const rawJson = message.rawJson ?? message.raw_json;
      const facts = parseAdvisorResultDetails(rawJson);
      if (facts.outcome) lastOutcome = facts.outcome;
      if (facts.model) observedModel = facts.model;
    }
  }

  const hasStrategyAdvisor =
    strategy !== undefined &&
    (strategy.advisorMode !== undefined ||
      strategy.advisorModel !== undefined ||
      strategy.advisorEffort !== undefined ||
      strategy.advisorSource !== undefined ||
      strategy.advisorEverySteps !== undefined ||
      strategy.advisorCooldownSteps !== undefined);
  if (!hasStrategyAdvisor && advisorConfig === undefined && reviewCount === 0) {
    return undefined;
  }

  const configModel =
    advisorConfig?.providerId && advisorConfig?.modelId
      ? `${advisorConfig.providerId}/${advisorConfig.modelId}`
      : undefined;
  const strategyModel =
    strategy?.advisorModel && strategy.advisorModel !== 'off' ? strategy.advisorModel : undefined;
  const model = strategyModel ?? configModel ?? observedModel;
  const effort = strategy?.advisorEffort ?? advisorConfig?.thinking?.effort;
  const enabled =
    strategy?.advisorMode !== undefined
      ? strategy.advisorMode !== 'off'
      : strategy?.advisorModel !== undefined
        ? strategy.advisorModel !== 'off'
        : advisorConfig?.enabled === true;
  const mode = strategy?.advisorMode ?? (enabled ? 'tool' : 'off');
  const source = strategy?.advisorSource ?? 'auto';

  return {
    enabled,
    mode,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    source,
    ...(strategy?.advisorEverySteps !== undefined
      ? { reviewEverySteps: strategy.advisorEverySteps }
      : {}),
    reviewCount,
    ...(lastOutcome ? { lastOutcome } : {}),
    ...(lastReviewAtMs !== undefined ? { lastReviewAtMs } : {}),
  };
}

function parseAdvisorResultDetails(
  raw: string | undefined,
): { readonly outcome?: string; readonly model?: string } {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    const details =
      (isRecord(parsed.details) ? parsed.details : undefined) ??
      (isRecord(parsed.advisor) ? parsed.advisor : undefined) ??
      (isRecord(parsed.metadata) && isRecord(parsed.metadata.advisor)
        ? parsed.metadata.advisor
        : undefined);
    if (!details) return {};
    const outcome =
      typeof details.outcome === 'string' && details.outcome.trim()
        ? details.outcome.trim()
        : undefined;
    const providerId =
      typeof details.providerId === 'string' && details.providerId.trim()
        ? details.providerId.trim()
        : undefined;
    const modelId =
      typeof details.modelId === 'string' && details.modelId.trim()
        ? details.modelId.trim()
        : undefined;
    return {
      ...(outcome ? { outcome } : {}),
      ...(providerId && modelId ? { model: `${providerId}/${modelId}` } : {}),
    };
  } catch {
    return {};
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isLiveStructurerFresher(
  live: NonNullable<TuiContextSnapshotResponse['structurer']>,
  fetched: TuiContextSnapshotResponse['structurer'] | undefined,
): boolean {
  if (!fetched) return true;
  const liveTime = live.lastRewrittenAtMs ?? 0;
  const fetchedTime = fetched.lastRewrittenAtMs ?? 0;
  if (liveTime !== fetchedTime) return liveTime > fetchedTime;
  if (live.flushCount !== fetched.flushCount) return live.flushCount > fetched.flushCount;
  return (live.rolloverCount ?? 0) > (fetched.rolloverCount ?? 0);
}

/** Returns a context snapshot with any Thinker/structurer projection stripped out. */
export function stripContextStructurer(
  snapshot: TuiContextSnapshotResponse,
): TuiContextSnapshotResponse {
  if (snapshot.structurer === undefined) return snapshot;
  const { structurer: _omitted, ...rest } = snapshot;
  return rest;
}

/**
 * Reconciles a persisted `getContextSnapshot()` response with the live in-memory
 * `contextSnapshot` used by the bottom status bar so `/context` and the status bar
 * always report consistent Worker and Thinker token counts.
 */
export function reconcileContextSnapshots(
  live: TuiContextSnapshotResponse | undefined,
  fetched: TuiContextSnapshotResponse,
): TuiContextSnapshotResponse {
  if (!live) return fetched;
  const liveStruct = live.structurer;
  const fetchedStruct = fetched.structurer;
  const keepLiveStruct =
    liveStruct !== undefined && isLiveStructurerFresher(liveStruct, fetchedStruct);
  const structurer = keepLiveStruct ? liveStruct : fetchedStruct;

  const liveUsage = live.contextUsage;
  const fetchedUsage = fetched.contextUsage;
  // Only prefer in-memory live usage when the fetched snapshot has no usage yet or when an
  // in-memory live Thinker rewrite is newer than what persistence returned. Never freeze
  // contextUsage on stale active-turn snapshots when no newer live rewrite exists.
  const preferLiveUsage = liveUsage !== undefined && (fetchedUsage === undefined || keepLiveStruct);
  const contextUsage = preferLiveUsage ? liveUsage : fetchedUsage;

  const status =
    contextUsage && (fetched.status === 'loading' || fetched.status === 'empty')
      ? live.status
      : fetched.status;

  return {
    ...fetched,
    status,
    ...(fetched.model ?? live.model ? { model: fetched.model ?? live.model } : {}),
    ...(fetched.compaction ?? live.compaction
      ? { compaction: fetched.compaction ?? live.compaction }
      : {}),
    ...(fetched.compactionBuffer ?? live.compactionBuffer
      ? { compactionBuffer: fetched.compactionBuffer ?? live.compactionBuffer }
      : {}),
    ...(contextUsage ? { contextUsage } : {}),
    ...(structurer ? { structurer } : {}),
    ...(fetched.strategy ?? live.strategy ? { strategy: fetched.strategy ?? live.strategy } : {}),
    ...(fetched.advisor ?? live.advisor ? { advisor: fetched.advisor ?? live.advisor } : {}),
  };
}
