import type { StreamFn, ThinkingLevel } from '@earendil-works/pi-agent-core';
import {
  normalizeContext,
  type AssistantMessage,
  type CacheRetention,
  type SimpleStreamOptions,
  type UserMessage,
} from '@earendil-works/pi-ai';
import {
  createSessionRequestTemplate,
  deriveForkedRequest,
  deriveIsolatedRequest,
  isLLMContextOverflowMessage,
  isLLMImageLimitMessage,
  isLLMRequestTooLargeMessage,
  omitUnsampleableVideosForModel,
  projectAgentMessagesForModel,
  RequestForkIneligibleError,
  type DerivedLLMRequest,
  type SessionRequestTemplate,
} from '@mavis/agent-core/pi-turn-runner';

import type { CheckpointSharedPrefix } from '@mavis/harness/compaction';
import type { SegmentRecord, SegmentRecordFacts } from './algorithm/contracts.js';
import {
  SEGMENT_PROTOCOL,
  buildSegmentControlText,
  buildSegmentSharedPrefixControlText,
  type SegmentControlInput,
} from '../../../coordinator-text/index.js';
import { buildIsolatedTranscript } from './algorithm/transcript.js';
import {
  fingerprintRequest,
  firstRequestDifference,
  type RequestDifference,
  type RequestFingerprint,
} from './request-fingerprint.js';

/**
 * A compaction model call gives up after 5 minutes. A Turn stops waiting for
 * it much earlier (the coordinator's foreground wait); the call keeps running
 * so its result can still be committed at a later Turn start.
 */
const SEGMENT_CHECKPOINT_TIMEOUT_MS = 300_000;

type SegmentCheckpointShape = 'shared_prefix' | 'isolated';

class SegmentCheckpointRequestError extends Error {
  override readonly name = 'SegmentCheckpointRequestError';

  constructor(
    readonly reason: 'timeout' | 'provider_error' | 'tool_call' | 'aborted' | 'empty',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export interface SegmentCheckpointRequestInput {
  readonly sessionId?: string;
  readonly model: Parameters<StreamFn>[0];
  /** Already wrapped with transport retry; carries the Host's auth refresh. */
  readonly streamFn: StreamFn;
  readonly thinkingLevel: ThinkingLevel;
  readonly thinkingBudgets?: SimpleStreamOptions['thinkingBudgets'];
  readonly thinkingRequestPatch?: Readonly<Record<string, unknown>>;
  readonly samplingParams?: SimpleStreamOptions['samplingParams'];
  readonly cacheRetention?: CacheRetention;
  readonly turnPhaseHeader?: string;
  readonly maxOutputTokens: number;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly payloadTransform?: NonNullable<Parameters<StreamFn>[2]>['onPayload'];
  /** Present only when the route may share the main request prefix (11.2). */
  readonly sharedPrefix?: CheckpointSharedPrefix;
  /** Explicit request shape override; `'isolated'` skips the shared-prefix attempt. */
  readonly requestShape?: SegmentCheckpointShape;
  /** Optional pre-built frozen request template for the live session. */
  readonly template?: SessionRequestTemplate;
  /** The last main request as sent, to find where this request first differs from it. */
  readonly mainRequest?: RequestFingerprint;
  readonly records: readonly SegmentRecord[];
  readonly facts: SegmentRecordFacts;
  readonly control: SegmentControlInput;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface SegmentCheckpointAnswer {
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly inputTokens: number;
  readonly stopReason: string;
}

export interface SegmentCheckpointResponse extends SegmentCheckpointAnswer {
  readonly text: string;
  readonly shape: SegmentCheckpointShape;
  /** Where the request that answered first differs from the last main request. */
  readonly prefixDifference?: RequestDifference;
}

/** The answer of one request and the digests of the body it sent, once the provider built it. */
interface SentRequest {
  readonly final: AssistantMessage;
  readonly sent: RequestFingerprint | undefined;
}

/**
 * One Bunny compaction model call. With a main-request snapshot it sends a
 * prefix-sharing request via `deriveForkedRequest` preserving the exact session
 * effort, thinking config, cache retention, session ID, system prompt, tools,
 * headers, and payload transform. A tool call or fork-ineligibility error
 * falls back cleanly once to `deriveIsolatedRequest`.
 */
export async function requestSegmentCheckpoint(
  input: SegmentCheckpointRequestInput,
): Promise<SegmentCheckpointResponse> {
  const timeout = AbortSignal.timeout(input.timeoutMs ?? SEGMENT_CHECKPOINT_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  const allowShared = input.requestShape !== 'isolated' && Boolean(input.sharedPrefix);
  if (allowShared && input.sharedPrefix) {
    try {
      const template = buildTemplate(input, input.sharedPrefix);
      const context = buildSharedContext(input, input.sharedPrefix);
      let sent: RequestFingerprint | undefined;
      const derived = deriveForkedRequest(template, {
        purpose: 'compaction',
        context,
        maxTokens: input.maxOutputTokens,
        signal,
        turnPhase: 'compaction',
        onPayload: (payload) => {
          sent = fingerprintRequest(payload);
          return undefined;
        },
      });
      const shared = await sendDerived(derived, signal, timeout, () => sent);
      if (!hasToolCall(shared.final)) return toResponse(input, shared, 'shared_prefix');
    } catch (error) {
      if (!shouldFallbackToIsolated(error)) throw error;
    }
  }
  const isolatedContext = buildIsolatedContext(input);
  let sent: RequestFingerprint | undefined;
  const isolated = deriveIsolatedRequest(
    {
      model: input.model,
      streamFn: input.streamFn,
      thinkingLevel: input.thinkingLevel,
      ...(input.thinkingBudgets === undefined ? {} : { thinkingBudgets: input.thinkingBudgets }),
      ...(input.thinkingRequestPatch === undefined
        ? {}
        : { thinkingRequestPatch: input.thinkingRequestPatch }),
      ...(input.samplingParams === undefined ? {} : { samplingParams: input.samplingParams }),
      ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
      ...(input.headers === undefined ? {} : { headers: { ...input.headers } }),
      ...(input.payloadTransform === undefined ? {} : { payloadTransform: input.payloadTransform }),
      ...(input.turnPhaseHeader === undefined ? {} : { turnPhaseHeader: input.turnPhaseHeader }),
    },
    {
      purpose: 'compaction',
      cacheRetention: 'none',
      ...(input.sharedPrefix?.sessionId ?? input.sessionId
        ? { forbiddenSessionId: input.sharedPrefix?.sessionId ?? input.sessionId }
        : {}),
      context: isolatedContext,
      maxTokens: input.maxOutputTokens,
      signal,
      streamFn: input.streamFn,
      turnPhase: 'compaction',
      onPayload: (payload) => {
        sent = fingerprintRequest(payload);
        return undefined;
      },
    },
  );
  return toResponse(
    input,
    await sendDerived(isolated, signal, timeout, () => sent),
    'isolated',
  );
}

function buildTemplate(
  input: SegmentCheckpointRequestInput,
  prefix: CheckpointSharedPrefix,
): SessionRequestTemplate {
  if (input.template && input.template.sessionId === prefix.sessionId) {
    return input.template;
  }
  return createSessionRequestTemplate({
    model: input.model,
    sessionId: prefix.sessionId,
    cacheRetention: input.cacheRetention,
    thinkingLevel: input.thinkingLevel,
    thinkingBudgets: input.thinkingBudgets,
    thinkingRequestPatch: input.thinkingRequestPatch,
    systemPrompt: prefix.systemPrompt,
    tools: prefix.tools,
    headers: input.headers,
    apiKey: input.apiKey,
    maxTokens: input.maxOutputTokens,
    samplingParams: input.samplingParams,
    payloadTransform: input.payloadTransform,
    turnPhaseHeader: input.turnPhaseHeader,
    streamFn: input.streamFn,
  });
}

function buildSharedContext(
  input: Pick<SegmentCheckpointRequestInput, 'model' | 'records' | 'control'>,
  prefix: CheckpointSharedPrefix,
): Parameters<StreamFn>[1] {
  const projected = projectAgentMessagesForModel(
    prefix.projectRequestMessages(input.records.map((record) => record.message)),
    input.model,
  ).messages;
  return normalizeContext({
    systemPrompt: prefix.systemPrompt,
    messages: [
      ...projected,
      controlMessage(buildSegmentSharedPrefixControlText(input.control), projected),
    ],
    tools: [...prefix.tools],
  });
}

function buildIsolatedContext(
  input: Pick<SegmentCheckpointRequestInput, 'model' | 'records' | 'facts' | 'control'>,
): Parameters<StreamFn>[1] {
  const projected = projectAgentMessagesForModel(
    buildIsolatedTranscript(input.records, input.facts),
    input.model,
  ).messages;
  return normalizeContext({
    systemPrompt: SEGMENT_PROTOCOL,
    messages: [...projected, controlMessage(buildSegmentControlText(input.control), projected)],
  });
}

function controlMessage(
  text: string,
  projected: readonly { readonly timestamp?: number }[],
): UserMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    timestamp: projected.at(-1)?.timestamp ?? 0,
  };
}

async function sendDerived(
  derived: DerivedLLMRequest,
  signal: AbortSignal,
  timeout: AbortSignal,
  readSent: () => RequestFingerprint | undefined,
): Promise<SentRequest> {
  let final: AssistantMessage;
  const request = await withSampleableVideos(derived.context!, derived.model);
  try {
    const stream = await derived.streamFn(derived.model, request, derived.options);
    final = await stream.result();
  } catch (error) {
    if (error instanceof RequestForkIneligibleError) throw error;
    throw requestError(error, signal, timeout);
  }
  if (final.stopReason === 'aborted' || signal.aborted) {
    throw requestError(final.errorMessage, signal, timeout);
  }
  if (final.stopReason === 'error') {
    throw new SegmentCheckpointRequestError(
      'provider_error',
      final.errorMessage ?? 'provider error',
    );
  }
  return { final, sent: readSent() };
}

/**
 * The main request replaces a video the provider would reject (a broken
 * container, a frame sampling or length rule) in its own copy only; the
 * records keep it, so the compaction request repeats that replacement.
 */
async function withSampleableVideos(
  context: Parameters<StreamFn>[1],
  model: SegmentCheckpointRequestInput['model'],
): Promise<Parameters<StreamFn>[1]> {
  const sampled = await omitUnsampleableVideosForModel(context.messages, model);
  if (sampled.omittedCount + sampled.brokenCount + sampled.limitedCount === 0) return context;
  return { ...context, messages: sampled.messages };
}

function shouldFallbackToIsolated(error: unknown): boolean {
  if (error instanceof RequestForkIneligibleError) return true;
  if (error instanceof SegmentCheckpointRequestError && error.reason === 'provider_error') {
    const message = error.message;
    return (
      isLLMContextOverflowMessage(message) ||
      isLLMRequestTooLargeMessage(message) ||
      isLLMImageLimitMessage(message)
    );
  }
  return false;
}

function requestError(
  cause: unknown,
  signal: AbortSignal,
  timeout: AbortSignal,
): SegmentCheckpointRequestError {
  if (timeout.aborted) {
    return new SegmentCheckpointRequestError('timeout', 'Bunny compaction timed out.', { cause });
  }
  if (signal.aborted) {
    return new SegmentCheckpointRequestError('aborted', 'Bunny compaction was aborted.', { cause });
  }
  return new SegmentCheckpointRequestError(
    'provider_error',
    cause instanceof Error ? cause.message : String(cause),
    { cause },
  );
}

/** An answer a rebuild rejected, and the rule the answer itself broke when it broke one. */
export interface RejectedSegmentCheckpointAnswer extends SegmentCheckpointAnswer {
  readonly rule?: string;
}

/** Answers that arrived for a rebuild that failed all the same, by the error that ended it. */
const rejectedAnswers = new WeakMap<object, RejectedSegmentCheckpointAnswer>();

/**
 * Keeps the answer a rebuild was rejected with, so the failure's trace can tell what came back.
 * `rule` says what the answer itself broke and is traced as written: pass only a fixed phrase
 * of this module, with at most a line or section number it counted, never an error's message
 * that may quote the answer, an upstream error or the conversation. A result rejected for its
 * size, not for what the answer is, has no rule.
 */
export function rejectedWith<E>(error: E, answer: SegmentCheckpointAnswer, rule?: string): E {
  if (typeof error === 'object' && error !== null) {
    rejectedAnswers.set(error, {
      outputTokens: answer.outputTokens,
      cacheReadTokens: answer.cacheReadTokens,
      cacheWriteTokens: answer.cacheWriteTokens,
      inputTokens: answer.inputTokens,
      stopReason: answer.stopReason,
      ...(rule ? { rule } : {}),
    });
  }
  return error;
}

/** The answer `error` rejected; undefined when the request itself failed and none arrived. */
export function rejectedAnswerOf(error: unknown): RejectedSegmentCheckpointAnswer | undefined {
  return typeof error === 'object' && error !== null ? rejectedAnswers.get(error) : undefined;
}

/** An answer rejected for what it is; its fixed message is also the rule its trace names. */
function rejectedAnswer(
  reason: 'tool_call' | 'empty',
  message: string,
  answer: SegmentCheckpointAnswer,
): SegmentCheckpointRequestError {
  return rejectedWith(new SegmentCheckpointRequestError(reason, message), answer, message);
}

function answerOf(final: AssistantMessage): SegmentCheckpointAnswer {
  const usage = final.usage;
  return {
    outputTokens: count(usage?.output),
    inputTokens: count(usage?.input),
    cacheReadTokens: count(usage?.cacheRead),
    cacheWriteTokens: count(usage?.cacheWrite),
    stopReason: final.stopReason,
  };
}

function hasToolCall(final: AssistantMessage): boolean {
  return final.stopReason === 'toolUse' || final.content.some((block) => block.type === 'toolCall');
}

function toResponse(
  input: Pick<SegmentCheckpointRequestInput, 'mainRequest'>,
  sent: SentRequest,
  shape: SegmentCheckpointShape,
): SegmentCheckpointResponse {
  const { final } = sent;
  const answer = answerOf(final);
  if (hasToolCall(final)) {
    throw rejectedAnswer('tool_call', 'Bunny compaction called a tool.', answer);
  }
  const text = final.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('');
  if (!text.trim()) throw rejectedAnswer('empty', 'Bunny compaction was empty.', answer);
  return {
    text,
    shape,
    ...answer,
    ...(sent.sent
      ? { prefixDifference: firstRequestDifference(input.mainRequest, sent.sent) }
      : {}),
  };
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}
