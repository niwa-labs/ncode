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
  for (let index = input.messages.length - 1; index >= 0; index -= 1) {
    const message = input.messages[index];
    if (!message) continue;
    if (!compaction) compaction = projectCompaction(message);
    const rawJson = message.rawJson ?? message.raw_json;
    if (!latestUsage) latestUsage = readContextUsage(rawJson);
    if (compaction && latestUsage) break;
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

/**
 * Reconciles a persisted `getContextSnapshot()` response with the live in-memory
 * `contextSnapshot` used by the bottom status bar so `/context` and the status bar
 * always report consistent token counts.
 */
export function reconcileContextSnapshots(
  live: TuiContextSnapshotResponse | undefined,
  fetched: TuiContextSnapshotResponse,
): TuiContextSnapshotResponse {
  if (!live) return fetched;
  const liveUsage = live.contextUsage;
  const fetchedUsage = fetched.contextUsage;
  const preferLiveUsage = liveUsage !== undefined && fetchedUsage === undefined;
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
    ...(fetched.strategy ?? live.strategy ? { strategy: fetched.strategy ?? live.strategy } : {}),
    ...(fetched.advisor ?? live.advisor ? { advisor: fetched.advisor ?? live.advisor } : {}),
  };
}
