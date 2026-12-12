import { noBuiltinToolsFromEnv } from '@mavis/config';
import {
  formatModelKey,
  formatRuntimeModelIdentity,
  modelConfigForRef,
  type ResolvedAdvisorModel,
  type LocalResolvedModelConfig,
} from '../../service/model-system/index.js';
import type { SessionRecord } from '../../service/session-system/index.js';
import {
  ADVISOR_TOOL_NAME,
  buildLocalRequestPayloadTransform,
  readSessionAgentExecutionSnapshot,
  type ProductionAgentPreparation,
  type ProductionAgentProductCapabilities,
  type ThinkerAdvisorBridge,
  type ThinkerAdvisorRequestClearer,
  type ThinkerAdvisorRequestConsumer,
} from '../../service/turn-system/index.js';
import {
  AdvisorCaptureStore,
  createAdvisorExtension,
  type ThinkerRawStreamReader,
} from './advisor-capture.js';
import { createAdvisorCommitGateExtension } from './advisor-commit-gate.js';
import { AdvisorCoordinationGuard } from './advisor-coordination.js';
import { createAdvisorReviewHooks } from './advisor-review.js';
import {
  createAdvisorTool,
  shortReason,
  type AdvisorConsultationDependencies,
  type AdvisorRequestModel,
} from './advisor-tool.js';

type PayloadRuntime = Parameters<typeof buildLocalRequestPayloadTransform>[1];

export interface AdvisorAgentProductDependencies {
  /** Late-bound: the production preparation exists only after the product is composed. */
  readonly preparation: () => Pick<ProductionAgentPreparation, 'buildAgentConfig' | 'resolveModel'>;
  /** Late-bound Session reads. */
  readonly sessions: () => {
    getExecutionSnapshot(sessionId: string): Promise<SessionRecord | undefined>;
  };
  /** The Turn executor's Files API wiring, so images reach the advisor as file references too. */
  readonly fileApi: NonNullable<PayloadRuntime['fileApi']>;
  /** Records why a call found its model unavailable; the main model is only told that it is. */
  readonly logger: {
    warn(fields: Record<string, unknown>, message: string): void;
    info?(fields: Record<string, unknown>, message: string): void;
  };
  readonly nowMs?: () => number;
  readonly sessionToolPolicy?: {
    get(sessionId: string): { readonly allow: ReadonlySet<string> } | undefined;
  };
  /** Reads Thinker's accumulated un-rewritten Worker stream for Lab 3 (`A4`) Advisor reviews. */
  readonly getThinkerRawStream?: ThinkerRawStreamReader;
  /** Consumes Thinker's pending advisor escalation (`promote_level` / `need_advisor: true`) for `thinker_gated` / `dual` mode. */
  readonly consumePendingAdvisorRequest?: ThinkerAdvisorRequestConsumer;
  /** Clears any queued Thinker advisor escalation when Worker calls `advisor()` directly in `dual` mode. */
  readonly clearPendingAdvisorRequest?: ThinkerAdvisorRequestClearer;
  /** Unified Thinker <-> Advisor bridge (`E<n>` evidence store, forced Thinker tools, belief ledger requests). */
  readonly getThinkerAdvisorBridge?: () => ThinkerAdvisorBridge | undefined;
  /** Optional shared per-session coordination guard; defaults to a fresh instance per product. */
  readonly coordinationGuard?: AdvisorCoordinationGuard;
  /** Records Advisor LLM usage into the per-session auxiliary usage ledger. */
  readonly onAdvisorUsage?: AdvisorConsultationDependencies['onAdvisorUsage'];
}

/**
 * Connects the advisor to Turn execution. Tool mode: the tool in every Turn's raw inventory (the
 * catalog offers it only when the Turn bound an advisor in tool mode), plus the one extension that
 * tells the main model when to call it and captures what the main model sees. Proactive mode: the
 * review hooks consult the advisor every N steps with the same model resolution and payload
 * transform as a tool call. Apply it where the product is composed, not only at the AgentHost:
 * Task capture reads the same inventory to freeze an explicit `advisor` selection.
 *
 * An advisor request never writes a row into the Session's `local_runtime_token_usage` table, so
 * the Session's cumulative token count and cache hit rate show the main conversation's requests
 * alone. Its cost is charged to a Goal's token budget where there is one and logged per
 * consultation; its own tokens and duration stay on the `advisor` / `advisor_review` row.
 */
export function withAdvisorAgentProduct(
  product: ProductionAgentProductCapabilities,
  dependencies: AdvisorAgentProductDependencies,
): ProductionAgentProductCapabilities {
  const coordinationGuard = dependencies.coordinationGuard ?? new AdvisorCoordinationGuard();
  const readBridge = () => dependencies.getThinkerAdvisorBridge?.();
  const getThinkerRawStream: ThinkerRawStreamReader | undefined =
    dependencies.getThinkerAdvisorBridge || dependencies.getThinkerRawStream
      ? (sessionId) =>
          readBridge()?.getRawStream(sessionId) ?? dependencies.getThinkerRawStream?.(sessionId)
      : undefined;
  const clearPendingAdvisorRequest: ThinkerAdvisorRequestClearer | undefined =
    dependencies.getThinkerAdvisorBridge || dependencies.clearPendingAdvisorRequest
      ? (sessionId) => {
          const bridge = readBridge();
          if (bridge) {
            bridge.clearPendingAdvisorRequest(sessionId);
            return;
          }
          dependencies.clearPendingAdvisorRequest?.(sessionId);
        }
      : undefined;
  const consumePendingAdvisorRequest: ThinkerAdvisorRequestConsumer | undefined =
    dependencies.getThinkerAdvisorBridge || dependencies.consumePendingAdvisorRequest
      ? (sessionId) =>
          readBridge()?.consumePendingAdvisorRequest(sessionId) ??
          dependencies.consumePendingAdvisorRequest?.(sessionId)
      : undefined;
  const isAdvisorSurfaceEnabled = (sessionId?: string): boolean => {
    if (process.env.MAVIS_LOCAL_RUNTIME_DISABLE_TOOLS === '1') return false;
    if (noBuiltinToolsFromEnv(process.env)) return false;
    if (sessionId && dependencies.sessionToolPolicy) {
      const policy = dependencies.sessionToolPolicy.get(sessionId);
      if (policy && !policy.allow.has(ADVISOR_TOOL_NAME)) return false;
    }
    return true;
  };
  const captures = new AdvisorCaptureStore({
    ...(getThinkerRawStream ? { getThinkerRawStream } : {}),
  });
  // The runtime options the Turn executor gives its own requests' payload transform.
  const payloadRuntime: PayloadRuntime = {
    fileApi: dependencies.fileApi,
    ...(dependencies.nowMs ? { nowMs: dependencies.nowMs } : {}),
  };
  const consultation: AdvisorConsultationDependencies = {
    resolveModel: (input) => resolveAdvisorRequestModel(product, dependencies, input),
    buildPayloadTransform: (input) => buildLocalRequestPayloadTransform(input, payloadRuntime),
    // A Goal charges the advisor's tokens like its compaction: counted, never admitted.
    usageRecorder: (turn) => product.turnUsageRecorder?.(turn),
    ...(dependencies.onAdvisorUsage ? { onAdvisorUsage: dependencies.onAdvisorUsage } : {}),
    logger: dependencies.logger,
    ...(dependencies.nowMs ? { nowMs: dependencies.nowMs } : {}),
  };
  const tool = createAdvisorTool({
    ...consultation,
    captures,
    coordinationGuard,
    ...(clearPendingAdvisorRequest ? { clearPendingAdvisorRequest } : {}),
    ...(dependencies.getThinkerAdvisorBridge
      ? {
          observeRawWorkerMessages: (sessionId, messages) =>
            readBridge()?.observeRawWorkerMessages(sessionId, messages),
          getMaxEvidenceOrdinal: (sessionId) => readBridge()?.getMaxEvidenceOrdinal(sessionId) ?? 0,
          verifyEvidenceQuote: (sessionId, stepId, quote, mode) =>
            readBridge()?.verifyEvidenceQuote(sessionId, stepId, quote, mode) ?? {
              found: false,
              matched: false,
            },
          buildEvidenceBriefPacket: (sessionId, input) =>
            readBridge()?.buildEvidenceBriefPacket(sessionId, input),
          runThinkerPrepareReview: async (input) => {
            const bridge = readBridge();
            return bridge ? await bridge.runPrepareReview(input) : undefined;
          },
        }
      : {}),
  });
  return {
    ...product,
    executor: {
      ...product.executor,
      productRequestHooks: createAdvisorReviewHooks({
        ...consultation,
        coordinationGuard,
        ...(getThinkerRawStream ? { getThinkerRawStream } : {}),
        ...(dependencies.getThinkerAdvisorBridge
          ? {
              peekPendingAdvisorRequest: (sessionId) =>
                readBridge()?.peekPendingAdvisorRequest(sessionId),
              observeRawWorkerMessages: (sessionId, messages) =>
                readBridge()?.observeRawWorkerMessages(sessionId, messages),
              getMaxEvidenceOrdinal: (sessionId) =>
                readBridge()?.getMaxEvidenceOrdinal(sessionId) ?? 0,
              buildEvidenceBriefPacket: (sessionId, input) =>
                readBridge()?.buildEvidenceBriefPacket(sessionId, input),
            }
          : {}),
        ...(consumePendingAdvisorRequest ? { consumePendingAdvisorRequest } : {}),
        logger: dependencies.logger,
      }),
    },
    toolSources: {
      resolve: async (input) => {
        const base = await product.toolSources.resolve(input);
        if (
          input.toolsDisabled ||
          input.noBuiltinTools === true ||
          base.externalToolsOnly === true ||
          noBuiltinToolsFromEnv(process.env)
        ) {
          return base;
        }
        const policy = dependencies.sessionToolPolicy?.get(input.session.sessionId);
        if (policy && !policy.allow.has(ADVISOR_TOOL_NAME)) {
          return base;
        }
        return { ...base, nativeTools: [...base.nativeTools, tool] };
      },
    },
    normalExtensions: [
      createAdvisorExtension(captures, {
        isEnabled: isAdvisorSurfaceEnabled,
      }),
      createAdvisorCommitGateExtension({
        ...consultation,
        coordinationGuard,
        ...(getThinkerRawStream ? { getThinkerRawStream } : {}),
        ...(dependencies.getThinkerAdvisorBridge
          ? {
              observeRawWorkerMessages: (sessionId, messages) =>
                readBridge()?.observeRawWorkerMessages(sessionId, messages),
              getMaxEvidenceOrdinal: (sessionId) =>
                readBridge()?.getMaxEvidenceOrdinal(sessionId) ?? 0,
              verifyEvidenceQuote: (sessionId, stepId, quote, mode) =>
                readBridge()?.verifyEvidenceQuote(sessionId, stepId, quote, mode) ?? {
                  found: false,
                  matched: false,
                },
              buildEvidenceBriefPacket: (sessionId, input) =>
                readBridge()?.buildEvidenceBriefPacket(sessionId, input),
              runThinkerCrystallizePlan: async (input) => {
                const bridge = readBridge();
                return bridge ? await bridge.runCrystallizePlan(input) : undefined;
              },
            }
          : {}),
        isEnabled: () => {
          if (process.env.MAVIS_LOCAL_RUNTIME_DISABLE_TOOLS === '1') return false;
          if (noBuiltinToolsFromEnv(process.env)) return false;
          return true;
        },
      }),
      ...(product.normalExtensions ?? []),
    ],
  };
}

/**
 * Resolves the advisor's model with credentials through the same AgentConfig and model resolver
 * path as a Turn, pinned to the selection with a frozen override. A result for any other
 * provider or model counts as unavailable: the advisor never falls back to the main model.
 * Every unavailable result is logged with its cause.
 */
async function resolveAdvisorRequestModel(
  product: ProductionAgentProductCapabilities,
  dependencies: AdvisorAgentProductDependencies,
  input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly binding: ResolvedAdvisorModel;
  },
): Promise<AdvisorRequestModel | undefined> {
  const unavailable = (code: string, reason: string): undefined => {
    dependencies.logger.warn(
      {
        session_id: input.sessionId,
        turn_id: input.turnId,
        advisor_model: formatModelKey(input.binding.providerId, input.binding.modelId),
        code,
        reason,
      },
      '[advisor] the selected advisor model cannot be resolved; this call returns no advice',
    );
    return undefined;
  };
  try {
    const session = await dependencies.sessions().getExecutionSnapshot(input.sessionId);
    if (!session) return unavailable('session_missing', 'the Session no longer exists');
    const agent = await readSessionAgentExecutionSnapshot(product.agents, session);
    if (!agent) return unavailable('agent_missing', "the Session's Agent cannot be read");
    const preparation = dependencies.preparation();
    const { binding } = input;
    const runtimeConfig = product.preparation?.configBuilder?.config?.();
    const modelConfig = runtimeConfig
      ? modelConfigForRef(runtimeConfig, binding.providerId, binding.modelId)
      : undefined;
    const contextLimit = resolveAutoMaxAdvisorContextWindow(modelConfig, binding.contextWindow);
    const agentConfig = await preparation.buildAgentConfig({
      session,
      agent,
      model: {
        provider_id: binding.providerId,
        model_id: binding.modelId,
        ...(binding.effort === undefined ? {} : { thinking: { effort: binding.effort } }),
        contextLimit,
        frozen: true,
      },
      isSessionFirstTurn: false,
    });
    if (!isSelectedModel(agentConfig.model, binding)) {
      const resolved = formatRuntimeModelIdentity(agentConfig.model) ?? 'no model';
      return unavailable('model_mismatch', `resolved to ${resolved}`);
    }
    const llm: LocalResolvedModelConfig = await preparation.resolveModel({
      sessionId: input.sessionId,
      turnId: advisorTurnId(input.turnId),
      agentConfig,
    });
    return { agentConfig: { ...agentConfig }, llm };
  } catch (error) {
    return unavailable('resolution_failed', shortReason(error));
  }
}

function isSelectedModel(model: unknown, binding: ResolvedAdvisorModel): boolean {
  return formatRuntimeModelIdentity(model) === formatModelKey(binding.providerId, binding.modelId);
}

/** The advisor request's own identity for model resolution. */
function advisorTurnId(turnId: string): string {
  return `${turnId}:advisor`;
}

/** Picks the largest supported context window option for the advisor model automatically. */
function resolveAutoMaxAdvisorContextWindow(
  modelConfig:
    | {
        readonly contextWindowOptions?: readonly number[];
        readonly limit?: { readonly context?: number };
      }
    | undefined,
  fallbackContextWindow: number,
): number {
  const validOptions = (modelConfig?.contextWindowOptions ?? []).filter(
    (value): value is number => Number.isSafeInteger(value) && value > 0,
  );
  if (validOptions.length > 0) {
    return Math.max(...validOptions);
  }
  const fixedLimit = modelConfig?.limit?.context;
  if (typeof fixedLimit === 'number' && Number.isSafeInteger(fixedLimit) && fixedLimit > 0) {
    return Math.max(fixedLimit, fallbackContextWindow);
  }
  return fallbackContextWindow;
}
