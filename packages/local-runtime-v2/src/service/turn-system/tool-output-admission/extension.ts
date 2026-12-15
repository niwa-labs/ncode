import type { AfterToolCallResult, AgentMessage } from '@earendil-works/pi-agent-core';
import type { RuntimeTool, ToolExecutionContext } from '@mavis/agent-core/tools';
import type { AgentExtension, TurnAssemblyCtx } from '@mavis/agent-runtime';
import { createLogger } from '@mavis/logging';
import type {
  SessionContextStrategyPayload,
  ToolOutputAdmissionMode,
} from '@mavis/protocol/local';

import type {
  IsolatedAuxTextCallResult,
  RunIsolatedAuxTextCallDeps,
} from '../aux-llm.js';
import {
  normalizeEffort,
  parsePositiveIntEnv,
  type ReasoningEffort,
} from '../env-parsing.js';
import {
  ToolAdmissionController,
  type SessionKind,
} from './adaptive-controller.js';
import {
  distillToolOutput,
  type DistillToolOutputEvaluatorInput,
  type ToolOutputFilterUsageEvent,
} from './semantic-filter.js';
import {
  ContextStubStore,
  EXPAND_EVIDENCE_TOOL_NAME,
  createExpandEvidenceTool,
  formatImmutableContextStub,
} from './stub-store.js';

const log = createLogger('ncode:tool-output-admission');

export const DEFAULT_TOOL_OUTPUT_STUB_MIN_BYTES = 6_144;
export const DEFAULT_TOOL_OUTPUT_FILTER_MIN_BYTES = 12_288;
export const DEFAULT_TOOL_OUTPUT_FILTER_MODEL = 'minimax/DeepSeek-Flash';
export const DEFAULT_TOOL_OUTPUT_FILTER_EFFORT: ReasoningEffort = 'low';

export interface ToolOutputAdmissionConfig {
  readonly mode: ToolOutputAdmissionMode;
  readonly minBytes: number;
  readonly filterModel: string;
  readonly filterEffort: ReasoningEffort;
}

function parseToolOutputAdmissionMode(
  raw: string | undefined,
): ToolOutputAdmissionMode | undefined {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'raw' || normalized === 'stub' || normalized === 'filter') {
    return normalized;
  }
  return undefined;
}

/**
 * Returns the explicit manual min-bytes override when the user configured
 * `--tool-output-min-bytes` or `NCODE_TOOL_OUTPUT_MIN_BYTES`, or `undefined`
 * when adaptive per-family thresholds should govern admission.
 */
export function resolveExplicitToolOutputMinBytes(
  sessionOverride?: SessionContextStrategyPayload,
  env: Readonly<Record<string, string | undefined>> = process.env,
): number | undefined {
  const sessionMinBytes = sessionOverride?.toolOutputMinBytes;
  if (
    typeof sessionMinBytes === 'number' &&
    Number.isSafeInteger(sessionMinBytes) &&
    sessionMinBytes >= 1
  ) {
    return sessionMinBytes;
  }
  return parsePositiveIntEnv(env.NCODE_TOOL_OUTPUT_MIN_BYTES);
}

/**
 * Resolves unified tool-output admission settings (`raw` | `stub` | `filter`) with
 * per-session override precedence over environment variables and mode-specific defaults:
 * - `mode`: `sessionOverride.toolOutputMode` -> `NCODE_TOOL_OUTPUT_MODE` -> `'raw'`
 * - `minBytes`: `sessionOverride.toolOutputMinBytes` -> `NCODE_TOOL_OUTPUT_MIN_BYTES` -> `6_144` (stub) / `12_288` (filter)
 * - `filterModel`: `sessionOverride.toolOutputFilterModel` -> `NCODE_TOOL_OUTPUT_FILTER_MODEL` -> `'minimax/DeepSeek-Flash'`
 * - `filterEffort`: `sessionOverride.toolOutputFilterEffort` -> `NCODE_TOOL_OUTPUT_FILTER_EFFORT` -> `'low'`
 */
export function resolveToolOutputAdmissionConfig(
  sessionOverride?: SessionContextStrategyPayload,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ToolOutputAdmissionConfig {
  const mode: ToolOutputAdmissionMode =
    parseToolOutputAdmissionMode(sessionOverride?.toolOutputMode) ??
    parseToolOutputAdmissionMode(env.NCODE_TOOL_OUTPUT_MODE) ??
    'raw';

  const defaultMinBytes =
    mode === 'filter'
      ? DEFAULT_TOOL_OUTPUT_FILTER_MIN_BYTES
      : DEFAULT_TOOL_OUTPUT_STUB_MIN_BYTES;
  const minBytes = resolveExplicitToolOutputMinBytes(sessionOverride, env) ?? defaultMinBytes;

  const rawModel =
    sessionOverride?.toolOutputFilterModel?.trim() ||
    env.NCODE_TOOL_OUTPUT_FILTER_MODEL?.trim();
  const filterModel =
    rawModel && rawModel.length > 0 ? rawModel : DEFAULT_TOOL_OUTPUT_FILTER_MODEL;

  const rawEffort =
    sessionOverride?.toolOutputFilterEffort?.trim() ||
    env.NCODE_TOOL_OUTPUT_FILTER_EFFORT?.trim();
  const filterEffort = normalizeEffort(rawEffort) ?? DEFAULT_TOOL_OUTPUT_FILTER_EFFORT;

  return {
    mode,
    minBytes,
    filterModel,
    filterEffort,
  };
}

/** True iff `toolOutputMode` resolves to `'stub'` or `'filter'`, so `expand_evidence` is registered once. */
export function shouldRegisterExpandEvidenceTool(
  sessionOverride?: SessionContextStrategyPayload,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return resolveToolOutputAdmissionConfig(sessionOverride, env).mode !== 'raw';
}

/**
 * Appends the shared read-only `expand_evidence` tool at most once when tool-output admission
 * is active (`mode !== 'raw'`). Never duplicates an already-registered tool.
 */
export function appendExpandEvidenceToolIfEnabled<
  TCtx extends ToolExecutionContext = ToolExecutionContext,
>(
  nativeTools: readonly RuntimeTool<any, TCtx>[],
  store: ContextStubStore,
  sessionOverride?: SessionContextStrategyPayload,
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly RuntimeTool<any, TCtx>[] {
  if (!shouldRegisterExpandEvidenceTool(sessionOverride, env)) {
    return nativeTools;
  }
  if (nativeTools.some((tool) => tool.def.name === EXPAND_EVIDENCE_TOOL_NAME)) {
    return nativeTools;
  }
  return [...nativeTools, createExpandEvidenceTool<TCtx>(store)];
}

export interface ToolOutputAdmissionExtensionDeps {
  readonly store: ContextStubStore;
  /** Shared per-session adaptive admission controller (warm-cache fork inheritance & disposal). */
  readonly controller?: ToolAdmissionController;
  /** Resolves whether a session is a main conversation or a spawned subagent (`'main' | 'subagent'`). */
  readonly resolveSessionKind?: (sessionId: string) => SessionKind | Promise<SessionKind>;
  readonly getSessionStrategyOverride?: (
    sessionId: string,
  ) => SessionContextStrategyPayload | undefined;
  readonly getStageFocusSnapshot?: (sessionId: string) => string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly nowMs?: () => number;
  readonly timeoutMs?: number;
  readonly resolveFilterModel?: RunIsolatedAuxTextCallDeps['resolveModel'];
  readonly usageRecorder?: RunIsolatedAuxTextCallDeps['usageRecorder'];
  /** Records exact filter usage in the per-session auxiliary usage ledger (`label: 'input_filter'`). */
  readonly onFilterUsage?: (event: ToolOutputFilterUsageEvent) => void;
  /** Optional custom evaluator override (primarily for deterministic unit testing). */
  readonly evaluateFilter?: (
    input: DistillToolOutputEvaluatorInput,
  ) => Promise<IsolatedAuxTextCallResult>;
}

interface TurnFilterSnapshot {
  readonly messages: readonly AgentMessage[];
  readonly userInputText?: string;
}

function turnKey(ctx: Pick<TurnAssemblyCtx, 'sessionId' | 'turnId'>): string {
  return `${ctx.sessionId}\u0000${ctx.turnId}`;
}

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function measureContentTextBytes(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const block of content) {
    if (
      block &&
      typeof block === 'object' &&
      !Array.isArray(block) &&
      (block as { readonly type?: unknown }).type === 'text' &&
      typeof (block as { readonly text?: unknown }).text === 'string'
    ) {
      total += Buffer.byteLength((block as { readonly text: string }).text, 'utf8');
    }
  }
  return total;
}

function mergeContextStubDetails(
  details: unknown,
  stubMeta: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const base =
    details && typeof details === 'object' && !Array.isArray(details)
      ? (details as Record<string, unknown>)
      : details === undefined
        ? {}
        : { original_details: details };
  return { ...base, context_stub: stubMeta };
}

/**
 * Single unified opt-in `AgentExtension` (`id: 'tool-output-admission'`) governing
 * append-only admission-time tool-output compression (`--tool-output-mode raw|stub|filter`).
 *
 * Runs ONCE at `after_tool_call` BEFORE the tool result enters history / the Worker wire —
 * never mutating historical messages (100% append-only KV cache). Stores full verbatim text
 * immutably in `ContextStubStore` (`S1, S2, ...`), classifies tools & bash ASTs via
 * `ToolAdmissionController`, preserves non-text/image blocks uniformly across modes, and
 * dispatches cleanly to deterministic strategy-aware `stub` or off-thread `filter`
 * (failing open to strategy-aware `stub` on error, timeout, or empty response).
 */
export function createToolOutputAdmissionExtension(
  deps: ToolOutputAdmissionExtensionDeps,
): AgentExtension {
  const env = deps.env ?? process.env;
  const controller = deps.controller ?? new ToolAdmissionController();
  const turns = new Map<string, TurnFilterSnapshot>();

  const getMode = (sessionId: string): ToolOutputAdmissionMode =>
    resolveToolOutputAdmissionConfig(deps.getSessionStrategyOverride?.(sessionId), env).mode;

  return {
    id: 'tool-output-admission',
    description:
      'Unified append-only tool-output admission gate (raw | stub | filter) backed by immutable per-session ContextStubStore and adaptive closed-loop controller.',
    init(api) {
      api.on('turn_start', (event, ctx) => {
        if (getMode(ctx.sessionId) !== 'filter') return;
        const userText = event.userInput?.text ?? ctx.userInput?.text;
        turns.set(turnKey(ctx), {
          messages: event.history ?? ctx.history ?? [],
          ...(userText ? { userInputText: userText } : {}),
        });
      });

      api.on('after_llm_call', (event, ctx) => {
        if (getMode(ctx.sessionId) !== 'filter') return { type: 'continue' };
        const key = turnKey(ctx);
        const existing = turns.get(key);
        const userText = existing?.userInputText ?? ctx.userInput?.text;
        turns.set(key, {
          messages: event.messages,
          ...(userText ? { userInputText: userText } : {}),
        });
        return { type: 'continue' };
      });

      api.on('after_tool_call', async (toolContext, signal, ctx) => {
        const strategy = deps.getSessionStrategyOverride?.(ctx.sessionId);
        const config = resolveToolOutputAdmissionConfig(strategy, env);
        if (config.mode === 'raw') return undefined;

        const parentToolCallId = (toolContext as { readonly parentToolCallId?: string })
          .parentToolCallId;
        if (parentToolCallId) return undefined;

        const toolName = toolContext.toolCall?.name;
        if (!toolName) return undefined;
        const toolArgs =
          toolContext.args ??
          (toolContext.toolCall as { readonly arguments?: unknown } | undefined)?.arguments;
        const isError = toolContext.isError === true;

        // Verbatim drill-down MUST NEVER be stubbed or filtered, and drives closed-loop feedback.
        if (toolName.trim().toLowerCase() === EXPAND_EVIDENCE_TOOL_NAME) {
          if (!isError) {
            const argsRec = asPlainRecord(toolArgs);
            const detailsRec = asPlainRecord(toolContext.result?.details);
            const handle =
              typeof detailsRec?.handle === 'string'
                ? detailsRec.handle
                : typeof argsRec?.handle === 'string'
                  ? argsRec.handle
                  : '';
            const rawMode = detailsRec?.mode;
            const queryArg =
              typeof argsRec?.query === 'string' && argsRec.query.length > 0
                ? argsRec.query
                : undefined;
            const expandMode: 'slice' | 'query' | 'error' =
              rawMode === 'slice' || rawMode === 'query' || rawMode === 'error'
                ? rawMode
                : queryArg !== undefined
                  ? 'query'
                  : 'slice';
            const returnedBytes =
              typeof detailsRec?.bytes === 'number' && Number.isFinite(detailsRec.bytes)
                ? detailsRec.bytes
                : measureContentTextBytes(toolContext.result?.content);
            const offset =
              typeof argsRec?.offset === 'number' && Number.isFinite(argsRec.offset)
                ? argsRec.offset
                : typeof detailsRec?.startLine === 'number' && Number.isFinite(detailsRec.startLine)
                  ? detailsRec.startLine
                  : undefined;
            const limit =
              typeof argsRec?.limit === 'number' && Number.isFinite(argsRec.limit)
                ? argsRec.limit
                : undefined;
            if (handle) {
              const feedback = controller.observeExpandEvidence(ctx.sessionId, {
                handle,
                mode: expandMode,
                returnedBytes,
                ...(offset !== undefined ? { offset } : {}),
                ...(limit !== undefined ? { limit } : {}),
                ...(queryArg !== undefined ? { query: queryArg } : {}),
              });
              if (feedback?.applied) {
                log.info('adaptive admission threshold bumped', {
                  sessionId: ctx.sessionId,
                  turnId: ctx.turnId,
                  handle: feedback.handle,
                  family: feedback.family,
                  frictionLevel: feedback.frictionLevel,
                  deltaSteps: feedback.deltaSteps,
                  coverage: Number(feedback.coverage.toFixed(3)),
                  bumpFrom: feedback.thresholdBefore,
                  bumpTo: feedback.thresholdAfter,
                });
              }
            }
          }
          return undefined;
        }

        const content = toolContext.result?.content;
        if (!Array.isArray(content) || content.length === 0) return undefined;

        const textBlocks: string[] = [];
        const nonTextBlocks: unknown[] = [];
        for (const block of content) {
          if (
            block &&
            typeof block === 'object' &&
            !Array.isArray(block) &&
            (block as { readonly type?: unknown }).type === 'text' &&
            typeof (block as { readonly text?: unknown }).text === 'string'
          ) {
            textBlocks.push((block as { readonly text: string }).text);
          } else {
            nonTextBlocks.push(block);
          }
        }
        if (textBlocks.length === 0) return undefined;

        const fullText = textBlocks.join('\n');
        let sessionKind: SessionKind = 'main';
        if (deps.resolveSessionKind) {
          try {
            sessionKind = await deps.resolveSessionKind(ctx.sessionId);
          } catch {
            sessionKind = 'main';
          }
        }

        const manualMinBytes = resolveExplicitToolOutputMinBytes(strategy, env);
        const decision = controller.decideAdmission({
          sessionId: ctx.sessionId,
          toolName,
          toolArgs,
          isError,
          text: fullText,
          sessionKind,
          ...(manualMinBytes !== undefined ? { manualMinBytes } : {}),
        });
        if (!decision.admitStub) return undefined;

        const originalBytes = decision.geometry.bytes;
        const record = deps.store.store(ctx.sessionId, {
          toolName,
          toolCallId: toolContext.toolCall?.id ?? '',
          text: fullText,
        });

        const classificationMeta: Record<string, unknown> = {
          family: decision.classification.family,
          ...(decision.classification.bashIntent
            ? { bashIntent: decision.classification.bashIntent }
            : {}),
          ...(decision.classification.program ? { program: decision.classification.program } : {}),
          previewStrategy: decision.classification.previewStrategy,
          limitHint: decision.classification.limitHint,
          limitReason: decision.classification.limitReason,
          admitReason: decision.reason,
          effectiveThresholdBytes: decision.effectiveThresholdBytes,
          familyThresholdBytes: decision.familyThresholdBytes,
          sessionKind: decision.sessionKind,
        };

        if (config.mode === 'stub') {
          const stubText = formatImmutableContextStub(record, {
            isError,
            previewStrategy: decision.classification.previewStrategy,
            classification: decision.classification,
          });
          const admittedBytes = Buffer.byteLength(stubText, 'utf8');
          controller.recordStubAdmitted(ctx.sessionId, {
            handle: record.handle,
            decision,
            admittedBytes,
          });
          log.info('admitted immutable context stub', {
            sessionId: ctx.sessionId,
            turnId: ctx.turnId,
            toolName,
            handle: record.handle,
            originalBytes,
            stubBytes: admittedBytes,
            totalLines: record.totalLines,
            sha256: record.sha256Prefix,
            ...classificationMeta,
          });
          return {
            content: [
              { type: 'text', text: stubText },
              ...(nonTextBlocks as NonNullable<AfterToolCallResult['content']>),
            ] as AfterToolCallResult['content'],
            details: mergeContextStubDetails(toolContext.result?.details, {
              mode: 'stub',
              stubbed: true,
              handle: record.handle,
              bytes: record.bytes,
              admittedBytes,
              totalLines: record.totalLines,
              sha256: record.sha256,
              ...classificationMeta,
            }),
          };
        }

        // mode === 'filter': distill text off-thread (fail-open to deterministic strategy-aware stub)
        // while preserving any accompanying non-text/image blocks uniformly.
        const turnState = turns.get(turnKey(ctx));
        const messages = turnState?.messages ?? ctx.history ?? [];
        const fallbackUserInput = turnState?.userInputText ?? ctx.userInput?.text;
        const stageFocus = deps.getStageFocusSnapshot?.(ctx.sessionId);

        const settled = await distillToolOutput(
          {
            resolveModel: deps.resolveFilterModel,
            usageRecorder: deps.usageRecorder,
            nowMs: deps.nowMs,
            timeoutMs: deps.timeoutMs,
            env,
            onFilterUsage: deps.onFilterUsage,
            evaluateFilter: deps.evaluateFilter,
          },
          {
            sessionId: ctx.sessionId,
            turnId: ctx.turnId,
            record,
            messages,
            ...(fallbackUserInput !== undefined ? { fallbackUserInput } : {}),
            toolArgs,
            isError,
            ...(stageFocus !== undefined ? { stageFocus } : {}),
            filterModel: config.filterModel,
            filterEffort: config.filterEffort,
            previewStrategy: decision.classification.previewStrategy,
            classification: decision.classification,
            ...(signal ? { signal } : {}),
          },
        );
        controller.recordStubAdmitted(ctx.sessionId, {
          handle: record.handle,
          decision,
          admittedBytes: settled.admittedBytes,
        });

        return {
          content: [
            { type: 'text', text: settled.admittedText },
            ...(nonTextBlocks as NonNullable<AfterToolCallResult['content']>),
          ] as AfterToolCallResult['content'],
          details: mergeContextStubDetails(toolContext.result?.details, {
            mode: 'filter',
            stubbed: true,
            filtered: settled.outcome === 'filtered',
            fallbackStub: settled.outcome === 'fallback_stub',
            outcome: settled.outcome,
            handle: record.handle,
            bytes: record.bytes,
            admittedBytes: settled.admittedBytes,
            totalLines: record.totalLines,
            sha256: record.sha256,
            model: settled.model,
            effort: settled.effort,
            durationMs: settled.durationMs,
            ...classificationMeta,
            ...(settled.error ? { error: settled.error } : {}),
          }),
        };
      });

      api.on('turn_end', (_event, ctx) => {
        turns.delete(turnKey(ctx));
      });
    },
  };
}
