import type { StreamFn } from '@earendil-works/pi-agent-core';
import {
  normalizeContext,
  type Api,
  type AssistantMessage,
  type Model,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai/compat';
import {
  composeStreamFn,
  rewriteSessionIdHeader,
  withLLMRetry,
  type LLMUsageRecorder,
} from '@mavis/agent-core/pi-turn-runner';
import {
  buildLocalRequestPayloadTransform,
  readSessionAgentExecutionSnapshot,
  type AgentExecutionSnapshot,
  type AgentExecutionSource,
  type SessionContext,
} from '@mavis/harness';

import {
  modelConfigForRef,
  type LocalResolvedModelConfig,
  type LocalRuntimeConfig,
} from '../model-system/index.js';
import type {
  AuxiliaryUsageSource,
  SessionAuxiliaryUsageRegistry,
} from '../session-system/index.js';
import type { LocalAgentPreparationService } from './agent-host/preparation/local-agent-preparation-service.js';
import type { createFileApiRuntime } from './persistence/file-api-upload.repository.js';

export interface ParsedModelSpec {
  readonly providerId?: string;
  readonly modelId: string;
}

/** Splits an optional `provider/modelId` specification into structured provider + model IDs. */
export function parseModelSpec(spec: string): ParsedModelSpec {
  const trimmed = spec.trim();
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx > 0) {
    return {
      providerId: trimmed.slice(0, slashIdx),
      modelId: trimmed.slice(slashIdx + 1),
    };
  }
  return { modelId: trimmed };
}

export interface ModelContextWindowLike {
  readonly contextWindowOptions?: readonly number[];
  readonly limit?: { readonly context?: number };
}

/**
 * Picks the largest supported context window option for an auxiliary model automatically,
 * falling back to `modelConfig.limit.context` and optional `fallback`.
 */
export function resolveMaxModelContextWindow(
  modelConfig: ModelContextWindowLike | undefined,
  fallback: number,
): number;
export function resolveMaxModelContextWindow(
  modelConfig: ModelContextWindowLike | undefined,
  fallback?: number,
): number | undefined;
export function resolveMaxModelContextWindow(
  modelConfig: ModelContextWindowLike | undefined,
  fallback?: number,
): number | undefined {
  const validOptions = (modelConfig?.contextWindowOptions ?? []).filter(
    (value): value is number => Number.isSafeInteger(value) && value > 0,
  );
  if (validOptions.length > 0) {
    return Math.max(...validOptions);
  }
  const fixedLimit = modelConfig?.limit?.context;
  if (typeof fixedLimit === 'number' && Number.isSafeInteger(fixedLimit) && fixedLimit > 0) {
    return fallback !== undefined ? Math.max(fixedLimit, fallback) : fixedLimit;
  }
  return fallback;
}

/**
 * Resolves the advisor's context window tied 1:1 (or larger) to the active session's
 * context window: picks the smallest supported `contextWindowOptions` entry that is
 * `>= sessionContextWindow` (falling back to the largest option if the session window
 * exceeds every option, or to {@link resolveMaxModelContextWindow} when no session
 * window is known). Keeps 400K sessions (e.g. `build`) on 400K for M4 while stepping
 * up to 1M automatically on 512K/1M sessions without ever shrinking below the worker.
 */
export function resolveAdvisorContextWindowForSession(
  modelConfig: ModelContextWindowLike | undefined,
  sessionContextWindow: number | undefined,
  fallback?: number,
): number | undefined {
  const validOptions = (modelConfig?.contextWindowOptions ?? [])
    .filter((value): value is number => Number.isSafeInteger(value) && value > 0)
    .sort((a, b) => a - b);
  if (validOptions.length > 0) {
    if (
      typeof sessionContextWindow === 'number' &&
      Number.isFinite(sessionContextWindow) &&
      sessionContextWindow > 0
    ) {
      const fitting = validOptions.find((option) => option >= sessionContextWindow);
      return fitting ?? validOptions[validOptions.length - 1];
    }
    return validOptions[validOptions.length - 1];
  }
  return resolveMaxModelContextWindow(modelConfig, fallback);
}

export interface AuxModelResolutionDeps<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> {
  readonly getSession: (sessionId: string) => Promise<SessionContext | undefined>;
  readonly agents: AgentExecutionSource<TAgent>;
  readonly preparation: Pick<LocalAgentPreparationService, 'buildAgentConfig' | 'resolveModel'>;
  readonly readRuntimeConfig?: () => LocalRuntimeConfig;
  readonly fileApi?: ReturnType<typeof createFileApiRuntime>;
  readonly nowMs?: () => number;
  readonly logger?: {
    warn?(fields: Record<string, unknown>, message: string): void;
  };
}

export interface ResolveAuxModelInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly modelSpec?: string;
  readonly effort?: string;
  readonly maximizeContextWindow?: boolean;
  readonly fallbackContextWindow?: number;
  readonly includePayloadTransform?: boolean;
  readonly signal?: AbortSignal;
  readonly logContext?: Readonly<Record<string, unknown>>;
  readonly errorMessage?: string;
}

export interface ResolvedAuxModel {
  readonly agentConfig: Readonly<Record<string, unknown>>;
  readonly llm: LocalResolvedModelConfig;
  readonly model: Model<Api>;
  readonly modelKey: string;
  readonly apiKey?: string;
  readonly headers?: Record<string, string>;
  readonly thinkingLevel?: string;
  readonly streamFn: StreamFn;
  readonly rawStreamFn?: StreamFn;
  readonly onPayload?: SimpleStreamOptions['onPayload'];
  readonly callLifecycle?: Parameters<typeof withLLMRetry>[1]['lifecycle'];
}

/**
 * Shared credential-bearing model resolver for auxiliary off-thread calls
 * (e.g. tool-output admission filter).
 * Resolves through the standard `buildAgentConfig` + `resolveModel` pipeline with optional
 * context-window maximization and request payload transforms.
 */
export async function resolveAuxModel<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
>(
  deps: AuxModelResolutionDeps<TAgent>,
  input: ResolveAuxModelInput,
): Promise<ResolvedAuxModel | undefined> {
  try {
    const session = await deps.getSession(input.sessionId);
    if (!session) return undefined;
    const agent = await readSessionAgentExecutionSnapshot(deps.agents, session);
    if (!agent) return undefined;

    const trimmedSpec = input.modelSpec?.trim();
    let modelOverride:
      | {
          readonly provider_id?: string;
          readonly model_id: string;
          readonly thinking?: { readonly effort: string };
          readonly contextLimit?: number;
          readonly frozen: true;
        }
      | undefined;

    if (trimmedSpec) {
      const { providerId, modelId } = parseModelSpec(trimmedSpec);
      let contextLimit: number | undefined;
      if (input.maximizeContextWindow) {
        const runtimeConfig = deps.readRuntimeConfig?.();
        const modelConfig =
          runtimeConfig && providerId !== undefined
            ? modelConfigForRef(runtimeConfig, providerId, modelId)
            : undefined;
        contextLimit = resolveMaxModelContextWindow(modelConfig, input.fallbackContextWindow);
      }
      modelOverride = {
        ...(providerId ? { provider_id: providerId } : {}),
        model_id: modelId,
        ...(input.effort ? { thinking: { effort: input.effort } } : {}),
        ...(contextLimit !== undefined ? { contextLimit } : {}),
        frozen: true,
      };
    }

    const agentConfig = await deps.preparation.buildAgentConfig({
      session,
      agent,
      ...(modelOverride ? { model: modelOverride } : {}),
      isSessionFirstTurn: false,
    });
    const llm = await deps.preparation.resolveModel({
      sessionId: input.sessionId,
      turnId: input.turnId,
      agentConfig,
    });
    const onPayload =
      input.includePayloadTransform && deps.fileApi
        ? buildLocalRequestPayloadTransform(
            {
              agentConfig: { ...agentConfig },
              llm,
              sessionId: input.sessionId,
              signal: input.signal ?? new AbortController().signal,
            },
            { fileApi: deps.fileApi, ...(deps.nowMs ? { nowMs: deps.nowMs } : {}) },
          )
        : undefined;

    return {
      agentConfig: { ...agentConfig },
      llm,
      model: llm.model,
      modelKey: `${llm.model.provider}/${llm.model.id}`,
      ...(llm.apiKey ? { apiKey: llm.apiKey } : {}),
      ...(llm.headers ? { headers: llm.headers } : {}),
      ...(llm.thinkingLevel ?? input.effort
        ? { thinkingLevel: llm.thinkingLevel ?? input.effort }
        : {}),
      streamFn: composeStreamFn(llm),
      ...(llm.streamFn ? { rawStreamFn: llm.streamFn } : {}),
      ...(onPayload ? { onPayload } : {}),
      ...(llm.callLifecycle ? { callLifecycle: llm.callLifecycle } : {}),
    };
  } catch (error) {
    deps.logger?.warn?.(
      {
        sessionId: input.sessionId,
        turnId: input.turnId,
        ...(input.modelSpec ? { modelSpec: input.modelSpec } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.logContext ?? {}),
        error: error instanceof Error ? error.message : String(error),
      },
      input.errorMessage ?? 'auxiliary model resolution failed; failing open',
    );
    return undefined;
  }
}

export interface IsolatedAuxModelResolution {
  readonly model: Model<Api>;
  readonly modelKey: string;
  readonly apiKey?: string;
  readonly headers?: Record<string, string>;
  readonly thinkingLevel?: string;
  readonly streamFn: StreamFn;
  readonly onPayload?: SimpleStreamOptions['onPayload'];
  readonly callLifecycle?: Parameters<typeof withLLMRetry>[1]['lifecycle'];
}

export interface RunIsolatedAuxTextCallDeps {
  readonly resolveModel?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly modelSpec: string;
    readonly effort: string;
    readonly signal: AbortSignal;
  }) => Promise<IsolatedAuxModelResolution | undefined>;
  readonly usageRecorder?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
  }) => LLMUsageRecorder | undefined;
  readonly nowMs?: () => number;
  readonly timeoutMs?: number;
}

export interface RunIsolatedAuxTextCallInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly reason: string;
  readonly modelSpec: string;
  readonly effort: string;
  readonly systemPrompt: string;
  readonly userText: string;
  readonly timeoutMs?: number;
  readonly unconfiguredError?: string;
  readonly signal?: AbortSignal;
}

export interface IsolatedAuxTextCallResult {
  readonly text: string;
  readonly model?: string;
  readonly usage?: AssistantMessage['usage'];
  readonly error?: string;
}

const DEFAULT_AUX_CALL_TIMEOUT_MS = 30_000;

/**
 * Executes ONE isolated off-thread LLM text-generation call with a physically empty tool list
 * (`tools: []`), `withLLMRetry`, `AbortSignal.any` parent-abort propagation, and hard timeout.
 */
export async function runIsolatedAuxTextCall(
  deps: RunIsolatedAuxTextCallDeps,
  input: RunIsolatedAuxTextCallInput,
): Promise<IsolatedAuxTextCallResult> {
  if (!deps.resolveModel) {
    return { text: '', error: input.unconfiguredError ?? 'aux_model_resolver_unconfigured' };
  }
  const nowMs = deps.nowMs ?? Date.now;
  const timeoutMs = input.timeoutMs ?? deps.timeoutMs ?? DEFAULT_AUX_CALL_TIMEOUT_MS;
  const timeoutController = new AbortController();
  const callSignal = input.signal
    ? AbortSignal.any([input.signal, timeoutController.signal])
    : timeoutController.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timedOutPromise = new Promise<IsolatedAuxTextCallResult>((resolvePromise) => {
    timer = setTimeout(() => {
      timeoutController.abort(new Error(`Auxiliary LLM call (${input.reason}) timed out.`));
      resolvePromise({ text: '', error: 'timeout' });
    }, timeoutMs);
    timer.unref?.();
  });

  const execute = async (): Promise<IsolatedAuxTextCallResult> => {
    try {
      if (callSignal.aborted) {
        return { text: '', error: 'aborted' };
      }
      const resolved = await deps.resolveModel!({
        sessionId: input.sessionId,
        turnId: input.turnId,
        modelSpec: input.modelSpec,
        effort: input.effort,
        signal: callSignal,
      });
      if (callSignal.aborted) {
        return { text: '', error: 'aborted' };
      }
      if (!resolved) {
        return { text: '', error: 'model_unavailable' };
      }

      const usageRecorder = deps.usageRecorder?.({
        sessionId: input.sessionId,
        turnId: input.turnId,
      });
      const stream = withLLMRetry(resolved.streamFn, {
        sessionId: input.sessionId,
        turnId: input.turnId,
        scope: 'advisor',
        ...(resolved.callLifecycle ? { lifecycle: resolved.callLifecycle } : {}),
        ...(usageRecorder ? { usageRecorder } : {}),
      });

      const auxSessionId = `${input.sessionId}:${input.reason}`;
      const auxHeaders = rewriteSessionIdHeader(resolved.headers, auxSessionId);
      const response = await stream(
        resolved.model,
        normalizeContext({
          systemPrompt: input.systemPrompt,
          messages: [
            {
              role: 'user',
              content: [{ type: 'text', text: input.userText }],
              timestamp: nowMs(),
            },
          ],
          // Physically empty tool list: auxiliary text extraction NEVER invokes tools.
          tools: [],
        }),
        {
          ...(resolved.thinkingLevel && resolved.thinkingLevel !== 'off'
            ? { reasoning: resolved.thinkingLevel as SimpleStreamOptions['reasoning'] }
            : {}),
          ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
          headers: auxHeaders,
          sessionId: auxSessionId,
          signal: callSignal,
          ...(resolved.onPayload ? { onPayload: resolved.onPayload } : {}),
        },
      );
      const final = await response.result();
      if (final.stopReason === 'error' || final.stopReason === 'aborted') {
        return {
          text: '',
          model: resolved.modelKey,
          usage: final.usage,
          error: final.errorMessage ?? final.stopReason,
        };
      }
      const text = final.content
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('')
        .trim();
      if (text.length === 0) {
        return {
          text: '',
          model: resolved.modelKey,
          usage: final.usage,
          error: 'empty_response',
        };
      }
      return {
        text,
        model: resolved.modelKey,
        usage: final.usage,
      };
    } catch (error) {
      return {
        text: '',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  try {
    return await Promise.race([execute(), timedOutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function nonNegNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export interface AssistantUsageLike {
  readonly input?: number;
  readonly output?: number;
  readonly reasoning?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly totalTokens?: number;
  readonly cost?: { readonly total?: number };
}

/**
 * Records an `AssistantMessage['usage']` (or `SummaryUsageDelta`) payload into the per-session
 * auxiliary usage ledger, normalizing optional reasoning tokens, total tokens, and cost
 * consistently across Advisor, Compaction, and Admission Filter callers.
 */
export function recordAssistantUsageToAuxLedger(
  registry: Pick<SessionAuxiliaryUsageRegistry, 'record'> | undefined,
  input: {
    readonly sessionId: string;
    readonly source: AuxiliaryUsageSource;
    readonly label: string;
    readonly model: string;
    readonly childSessionId?: string;
    readonly usage: AssistantUsageLike;
  },
): void {
  if (!registry) return;
  const rawReasoning =
    input.usage.reasoning ?? Reflect.get(input.usage as unknown as object, 'reasoning');
  const totalTokens =
    typeof input.usage.totalTokens === 'number' && Number.isFinite(input.usage.totalTokens)
      ? input.usage.totalTokens
      : undefined;
  registry.record({
    sessionId: input.sessionId,
    source: input.source,
    label: input.label,
    model: input.model,
    ...(input.childSessionId ? { childSessionId: input.childSessionId } : {}),
    inputTokens: nonNegNumber(input.usage.input),
    outputTokens: nonNegNumber(input.usage.output),
    reasoningTokens: nonNegNumber(rawReasoning),
    cacheReadTokens: nonNegNumber(input.usage.cacheRead),
    cacheWriteTokens: nonNegNumber(input.usage.cacheWrite),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    costUsd: nonNegNumber(input.usage.cost?.total),
  });
}

/**
 * Emits a structured `[advisor-lab]` JSON telemetry line to `process.stderr` when
 * `NCODE_ADVISOR_LAB_LOG=1` is active in `env`. Swallows stderr write errors safely.
 */
export function emitLabTelemetry(
  event: string,
  fields: Readonly<Record<string, unknown>>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  if (env.NCODE_ADVISOR_LAB_LOG !== '1') return;
  try {
    process.stderr.write(`[advisor-lab] ${JSON.stringify({ event, ...fields })}\n`);
  } catch {
    // Ignore stderr write failures.
  }
}
