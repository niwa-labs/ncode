import type {
  PiAfterLlmCallHook,
  PiEventWriter,
  PiLlmCallPreparedObservation,
  PiLLMRequestFailureInfo,
  PiOnLlmCallPreparedHook,
} from '@mavis/agent-core/pi-turn-runner';
import { createLogger, isFlightRecorderEnabled, recordFlightEvent, traffic } from '@mavis/logging';
import {
  SessionCacheBreakTracker,
  type CacheBreakDiagnosticEvent,
} from './cache-break-telemetry.js';

const sharedCacheBreakTracker = new SessionCacheBreakTracker();

/**
 * mcode:llm seam (spec §4): request, first token, completion and failure
 * observations for the logical provider calls of one Turn. Logging only —
 * every hook returns `undefined`, so no before/after-LLM decision changes.
 * Full bodies go to the traffic sink, never to stderr fields (spec §8).
 */

const log = createLogger('mcode:llm');

/** Depth cap keeps the byte estimation walk bounded on hostile shapes. */
const MAX_ESTIMATE_DEPTH = 6;

export interface TurnLlmCallObservation {
  /** Best-effort observer of the final main-agent request view. */
  readonly onLlmCallPrepared: PiOnLlmCallPreparedHook;
  /** Best-effort observer of the logical call outcome. */
  readonly afterLlmCall: PiAfterLlmCallHook;
  /**
   * Transparent event-writer wrapper that records the first stream event after
   * a prepared call as its first token. Events, order and awaits are unchanged.
   */
  wrapEventWriter<TWriter extends PiEventWriter>(writer: TWriter): TWriter;
}

interface CallTimingState {
  preparedAtMs?: number;
  awaitingFirstToken: boolean;
  firstTokenAtMs?: number;
}

export function createTurnLlmCallObservation(input: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly cacheBreakTelemetry?: boolean;
  readonly cacheBreakTracker?: SessionCacheBreakTracker;
  readonly onCacheBreakDetected?: (event: CacheBreakDiagnosticEvent) => void;
}): TurnLlmCallObservation {
  const state: CallTimingState = { awaitingFirstToken: false };
  // Fingerprinting reuses cached message digests and stores only hashes, so
  // tracking is cheap enough to run by default; diagnostics still fire only on
  // a qualified drop.
  const trackCacheBreaks = input.cacheBreakTelemetry !== false;
  const cacheBreakTracker = input.cacheBreakTracker ?? sharedCacheBreakTracker;

  const onLlmCallPrepared: PiOnLlmCallPreparedHook = (prepared) => {
    const startedAtMs = performance.now();
    state.preparedAtMs = startedAtMs;
    state.awaitingFirstToken = true;
    state.firstTokenAtMs = undefined;
    let cacheBreakObservation: PiLlmCallPreparedObservation | undefined;
    if (trackCacheBreaks && prepared.scope === 'agent') {
      cacheBreakTracker.prepareRequest(input.sessionId, {
        systemPrompt: prepared.systemPrompt,
        tools: prepared.tools,
        cacheControl: prepared.cacheRetention ?? null,
        effort: prepared.thinkingLevel,
        model: `${prepared.model.provider}/${prepared.model.id}`,
        messages: prepared.messages,
      });
      // Prepared hooks run before the request's wire payload transform, so the
      // real cache_control markers are only visible on the provider payload.
      // Observe it when the transport provides it; onPayload cannot change the
      // request.
      cacheBreakObservation = {
        onPayload: (payload) => {
          cacheBreakTracker.observeWirePayload(input.sessionId, payload);
        },
      };
    }
    const messages = prepared.messages.length;
    const tools = prepared.tools.length;
    // The byte scan is O(content); guard it so the default info level pays
    // nothing (spec §7 hot-path hygiene).
    const bytes = log.enabled('debug') ? estimateJsonBytes(prepared.messages) : undefined;
    log.debug('llm request', {
      sessionId: input.sessionId,
      turnId: input.turnId,
      phase: prepared.phase,
      scope: prepared.scope,
      model: prepared.model.id,
      provider: prepared.model.provider,
      api: prepared.model.api,
      messages,
      tools,
      ...(bytes !== undefined ? { bytes } : {}),
      ...(prepared.maxTokens !== undefined ? { maxTokens: prepared.maxTokens } : {}),
      thinkingLevel: prepared.thinkingLevel,
    });
    traffic('llm.request', {
      sessionId: input.sessionId,
      turnId: input.turnId,
      phase: prepared.phase,
      scope: prepared.scope,
      model: {
        id: prepared.model.id,
        provider: prepared.model.provider,
        api: prepared.model.api,
      },
      ...(prepared.maxTokens !== undefined ? { maxTokens: prepared.maxTokens } : {}),
      thinkingLevel: prepared.thinkingLevel,
      systemPrompt: prepared.systemPrompt,
      tools: prepared.tools,
      messages: prepared.messages,
    });
    if (isFlightRecorderEnabled()) {
      recordFlightEvent(
        'llm.request',
        {
          model: prepared.model.id,
          provider: prepared.model.provider,
          api: prepared.model.api,
          phase: prepared.phase,
          scope: prepared.scope,
          thinkingLevel: prepared.thinkingLevel,
          messageCount: messages,
          toolCount: tools,
          imageCount: countMessageImages(prepared.messages),
          ...(prepared.maxTokens !== undefined ? { maxTokens: prepared.maxTokens } : {}),
        },
        { sessionId: input.sessionId, turnId: input.turnId },
      );
    }
    return cacheBreakObservation;
  };

  const afterLlmCall: PiAfterLlmCallHook = ({ message }) => {
    const preparedAtMs = state.preparedAtMs;
    state.awaitingFirstToken = false;
    const durationMs =
      preparedAtMs === undefined ? undefined : Math.max(0, performance.now() - preparedAtMs);
    const latencyMs =
      state.firstTokenAtMs === undefined || preparedAtMs === undefined
        ? undefined
        : Math.max(0, state.firstTokenAtMs - preparedAtMs);
    const usage = message.usage;
    const fields = {
      sessionId: input.sessionId,
      turnId: input.turnId,
      model: message.model,
      provider: message.provider,
      api: message.api,
      finishReason: message.stopReason,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(latencyMs !== undefined ? { latencyMs } : {}),
      ...(usage
        ? {
            usageInput: usage.input,
            usageOutput: usage.output,
            usageCacheRead: usage.cacheRead,
            usageCacheWrite: usage.cacheWrite,
          }
        : {}),
    };
    if (message.stopReason === 'error') {
      log.error('llm call failed', { ...fields, err: errorMessageAsError(message.errorMessage) });
    } else {
      log.debug('llm call settled', fields);
    }
    if (trackCacheBreaks) {
      // Error and aborted responses are not comparable samples: aborted calls
      // can carry partial or zero usage and still return a successful stop
      // reason code in some transports.
      const isNonSample = message.stopReason === 'error' || message.stopReason === 'aborted';
      const cacheBreak = cacheBreakTracker.settleResponse({
        sessionId: input.sessionId,
        turnId: input.turnId,
        isError: isNonSample,
        ...(usage
          ? {
              usage: {
                inputTokens: usage.input,
                cacheReadTokens: usage.cacheRead,
              },
            }
          : {}),
      });
      if (cacheBreak) {
        log.warn('cache_break_detected', cacheBreak as unknown as Record<string, unknown>);
        input.onCacheBreakDetected?.(cacheBreak);
        if (
          process.env.NCODE_CACHE_BREAK_LOG === '1' ||
          process.env.NCODE_ADVISOR_LAB_LOG === '1'
        ) {
          process.stderr.write(`[cache-break] ${JSON.stringify(cacheBreak)}\n`);
        }
        if (isFlightRecorderEnabled()) {
          recordFlightEvent(
            'llm.cache_break',
            {
              callNumber: cacheBreak.callNumber,
              primaryCause: cacheBreak.primaryCause,
              changedPieces: [...cacheBreak.changedPieces],
              changedTools: [...cacheBreak.changedTools],
              inputTokens: cacheBreak.inputTokens,
              cacheReadTokens: cacheBreak.cacheReadTokens,
              prevCacheReadTokens: cacheBreak.prevCacheReadTokens,
              cacheReadDropTokens: cacheBreak.cacheReadDropTokens,
              cacheHitRatio: cacheBreak.cacheHitRatio,
              ...(cacheBreak.firstDivergingIndex !== undefined
                ? { firstDivergingIndex: cacheBreak.firstDivergingIndex }
                : {}),
            },
            { sessionId: input.sessionId, turnId: input.turnId },
          );
        }
      }
    }
    traffic('llm.response', {
      sessionId: input.sessionId,
      turnId: input.turnId,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(latencyMs !== undefined ? { latencyMs } : {}),
      stopReason: message.stopReason,
      ...(usage ? { usage } : {}),
      message,
    });
    if (isFlightRecorderEnabled()) {
      recordFlightEvent(
        'llm.response',
        {
          model: message.model,
          provider: message.provider,
          stopReason: message.stopReason,
          ...(durationMs !== undefined ? { durationMs: Math.round(durationMs) } : {}),
          ...(latencyMs !== undefined ? { latencyMs: Math.round(latencyMs) } : {}),
          ...(usage
            ? {
                usageInput: usage.input,
                usageOutput: usage.output,
                usageCacheRead: usage.cacheRead,
                usageCacheWrite: usage.cacheWrite,
              }
            : {}),
          isError: message.stopReason === 'error',
        },
        { sessionId: input.sessionId, turnId: input.turnId },
      );
    }
    return undefined;
  };

  return {
    onLlmCallPrepared,
    afterLlmCall,
    wrapEventWriter: (writer) => {
      const markFirstStreamEvent = (): void => {
        if (!state.awaitingFirstToken) return;
        state.awaitingFirstToken = false;
        state.firstTokenAtMs = performance.now();
      };
      return {
        ...writer,
        pushRuntime: async (event) => {
          markFirstStreamEvent();
          await writer.pushRuntime(event);
        },
        appendEvents: async (events) => {
          if (events.length > 0) markFirstStreamEvent();
          await writer.appendEvents(events);
        },
      };
    },
  };
}

/**
 * Physical provider request failure (each retry attempt reports separately;
 * user cancellation never reaches this hook). `injected` keeps any host hook
 * wired before instrumentation — logging is additive and never replaces it.
 */
export function logLlmRequestFailure(
  injected: ((info: PiLLMRequestFailureInfo) => void) | undefined,
): (info: PiLLMRequestFailureInfo) => void {
  return (info) => {
    log.error('llm request failed', {
      err: info.error ?? info.providerError ?? errorMessageAsError(info.errorMessage),
      errorKind: info.metricKind,
      provider: info.request.provider,
      model: info.request.model,
      api: info.request.api,
      baseUrl: info.request.baseUrl,
      caller: info.request.caller,
    });
    if (!injected) return;
    try {
      injected(info);
    } catch {
      // The injected hook is best effort by contract; failure stays silent.
    }
  };
}

function errorMessageAsError(message: string | undefined): Error {
  const error = new Error(message === undefined || message.length === 0 ? 'llm call failed' : message);
  error.name = 'LLMCallError';
  return error;
}

/**
 * Utf8 byte estimate over the provider-visible message payload:
 * Buffer.byteLength per string, no JSON dumps or allocations (spec §7). The
 * `details` subtree of message records is excluded — tool-result byproducts and
 * reminder payloads under that key are read by the UI / caller and never reach
 * the provider, so counting them inflated the metric (pi `ToolResultMessage`
 * carries provider-invisible `details`; providers serialize `content` only).
 * Callers gate it on an enabled level.
 */
function estimateJsonBytes(value: unknown, depth = 0): number {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  if (typeof value !== 'object' || value === null || depth >= MAX_ESTIMATE_DEPTH) return 0;
  const record = value as Record<string, unknown>;
  let total = 0;
  for (const [key, item] of Object.entries(record)) {
    // Only message records carry the internal `details`; a `details` key inside
    // provider-visible payloads (e.g. model-produced tool-call arguments) has
    // no `role` sibling and keeps counting.
    if (key === 'details' && typeof record['role'] === 'string') continue;
    total += estimateJsonBytes(item, depth + 1);
  }
  return total;
}

function countMessageImages(messages: readonly unknown[]): number {
  let count = 0;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (
        block &&
        typeof block === 'object' &&
        ((block as { type?: unknown }).type === 'image' ||
          (block as { type?: unknown }).type === 'image_url')
      ) {
        count += 1;
      }
    }
  }
  return count;
}
