import { createHash } from 'node:crypto';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import type {
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Message,
  Model,
  Api,
} from '@earendil-works/pi-ai';
import {
  isLLMMediaRejectionMessage,
  parseLLMMediaCountLimit,
} from '@mavis/shared/llm-error-classifier';

import {
  listRequestImages,
  replaceRequestImages,
  type RequestImage,
} from './request-image-limit.js';
import type { PiTurnRunnerLogger } from './types.js';

export const MAX_MEDIA_REJECTION_RETRIES = 3;
const MAX_REGISTRY_ENTRIES = 4096;
const FINGERPRINT_SLICE_BYTES = 64 * 1024;
const INVALID_PARAMS_2013_RE = /invalid params?(?:[^"\\]|\\.){0,200}?\(2013\)/i;

export type MediaKind = 'image' | 'video';

export type MediaRejectionVerdict =
  | { readonly verdict: 'accepted' }
  | { readonly verdict: 'rejected'; readonly error?: string };

/**
 * Process-scoped LRU registry remembering per-model media verdicts (accepted vs
 * rejected) and learned per-model image/video count limits.
 */
export class MediaRejectionRegistry {
  private readonly maxEntries: number;
  private readonly verdicts = new Map<string, MediaRejectionVerdict>();
  private readonly countLimits = new Map<string, number>();

  constructor(maxEntries = MAX_REGISTRY_ENTRIES) {
    this.maxEntries = maxEntries;
  }

  verdict(modelKey: string, fingerprint: string): MediaRejectionVerdict | undefined {
    const key = `${modelKey}\n${fingerprint}`;
    const entry = this.verdicts.get(key);
    if (entry !== undefined) {
      this.verdicts.delete(key);
      this.verdicts.set(key, entry);
    }
    return entry;
  }

  record(modelKey: string, fingerprint: string, entry: MediaRejectionVerdict): void {
    const key = `${modelKey}\n${fingerprint}`;
    this.verdicts.delete(key);
    this.verdicts.set(key, entry);
    for (const oldest of this.verdicts.keys()) {
      if (this.verdicts.size <= this.maxEntries) break;
      this.verdicts.delete(oldest);
    }
  }

  countLimit(modelKey: string, kind: MediaKind): number | undefined {
    return this.countLimits.get(`${modelKey}\n${kind}`);
  }

  recordCountLimit(modelKey: string, kind: MediaKind, limit: number): void {
    this.countLimits.set(`${modelKey}\n${kind}`, limit);
  }
}

const defaultMediaRejectionRegistry = new MediaRejectionRegistry();

export interface MediaRejectionRetryOptions {
  readonly logger: Pick<PiTurnRunnerLogger, 'warn'>;
  readonly sessionId: string;
  readonly turnId: string;
  readonly registry?: MediaRejectionRegistry;
  readonly beforeResend?: () => void;
}

interface MediaItem extends RequestImage {
  readonly kind: MediaKind;
  readonly fingerprint: string;
}

interface OmissionPlan {
  readonly omit: readonly MediaItem[];
  readonly text: (item: MediaItem) => string;
  readonly rejection: 'count' | 'content';
  readonly countLimit?: { readonly kind: MediaKind; readonly limit: number };
  readonly error: string;
}

interface RetryState {
  readonly options: MediaRejectionRetryOptions;
  readonly registry: MediaRejectionRegistry;
  readonly modelKey: string;
  readonly media: readonly MediaItem[];
  readonly texts: Map<string, string>;
  readonly retriedOmissions: OmissionPlan[];
}

type AttemptOutcome =
  | { readonly kind: 'committed'; readonly stream: AssistantMessageEventStream }
  | {
      readonly kind: 'failed';
      readonly errorMessage?: string;
      readonly deliver: () => AssistantMessageEventStream;
    };

/**
 * Wrap the main LLM stream function to detect provider media rejections (2013
 * invalid params or media count limits), omit suspected media incrementally on
 * temporary request copies, and remember accepted/rejected fingerprints in an
 * LRU registry so later turns omit known offenders up front.
 */
export function withMediaRejectionRetry(
  inner: StreamFn,
  options: MediaRejectionRetryOptions,
): StreamFn {
  const registry = options.registry ?? defaultMediaRejectionRegistry;
  return (async (model, context, streamOptions) => {
    const media = collectRequestMedia(context.messages);
    if (media.length === 0) return inner(model, context, streamOptions);
    const modelKey = `${model.provider}/${model.id}`;
    const state: RetryState = {
      options,
      registry,
      modelKey,
      media,
      texts: buildUpfrontOmissions(media, registry, modelKey),
      retriedOmissions: [],
    };
    logUpfrontOmissions(state, model.provider);

    let firstFailure: Extract<AttemptOutcome, { kind: 'failed' }> | undefined;
    let plans: OmissionPlan[] | undefined;

    for (let attempt = 0; ; attempt += 1) {
      const requestContext: Parameters<StreamFn>[1] =
        state.texts.size === 0
          ? context
          : {
              ...context,
              messages: replaceRequestImages(context.messages, (item) => state.texts.get(item.key)),
            };
      const outcome = await runAttempt(inner, model, requestContext, streamOptions);
      if (outcome.kind === 'committed') {
        recordCommitVerdicts(state, attempt, model.provider);
        return outcome.stream;
      }
      firstFailure ??= outcome;
      if (streamOptions?.signal?.aborted) {
        return firstFailure.deliver();
      }
      plans ??= buildOmissionPlans(state, outcome.errorMessage);
      const nextPlan = selectPlanForAttempt(plans, attempt, outcome.errorMessage);
      if (!nextPlan) {
        if (attempt > 0) {
          logUnrecovered(state, model.provider, attempt, firstFailure.errorMessage);
        }
        return firstFailure.deliver();
      }
      applyOmissionPlan(state, nextPlan);
      logRetry(state, model.provider, attempt + 1, nextPlan, outcome.errorMessage);
      safeInvoke(options.beforeResend);
    }
  }) as StreamFn;
}

async function runAttempt(
  inner: StreamFn,
  model: Model<Api>,
  context: Parameters<StreamFn>[1],
  streamOptions: Parameters<StreamFn>[2],
): Promise<AttemptOutcome> {
  let stream: AssistantMessageEventStream;
  try {
    stream = await inner(model, context, streamOptions);
  } catch (error) {
    return {
      kind: 'failed',
      errorMessage: errorMessageOf(error),
      deliver: () => {
        throw error;
      },
    };
  }
  const iterator = stream[Symbol.asyncIterator]();
  const buffered: AssistantMessageEvent[] = [];
  try {
    for (;;) {
      const next = await iterator.next();
      if (next.done) return await finalizeEmptyStream(stream, buffered);
      buffered.push(next.value);
      if (next.value.type !== 'start') {
        if (next.value.type === 'error') {
          await stream.result().catch(() => {});
          return failedAttempt(stream, buffered, iterator, next.value.error.errorMessage);
        }
        return {
          kind: 'committed',
          stream: replayStream(buffered, iterator, () => stream.result()),
        };
      }
    }
  } catch (error) {
    void stream.result().catch(() => {});
    return {
      kind: 'failed',
      errorMessage: errorMessageOf(error),
      deliver: () => replayStream(buffered, throwingIterator(error), () => stream.result()),
    };
  }
}

async function finalizeEmptyStream(
  stream: AssistantMessageEventStream,
  buffered: readonly AssistantMessageEvent[],
): Promise<AttemptOutcome> {
  const done = emptyIterator();
  const final = await stream.result().catch(() => undefined);
  if (final?.stopReason === 'error') {
    return failedAttempt(stream, buffered, done, final.errorMessage);
  }
  return {
    kind: 'committed',
    stream: replayStream(buffered, done, () => stream.result()),
  };
}

function failedAttempt(
  stream: AssistantMessageEventStream,
  buffered: readonly AssistantMessageEvent[],
  iterator: AsyncIterator<AssistantMessageEvent>,
  errorMessage: string | undefined,
): Extract<AttemptOutcome, { kind: 'failed' }> {
  return {
    kind: 'failed',
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    deliver: () => replayStream(buffered, iterator, () => stream.result()),
  };
}

function replayStream(
  buffered: readonly AssistantMessageEvent[],
  tail: AsyncIterator<AssistantMessageEvent>,
  result: () => Promise<AssistantMessage>,
): AssistantMessageEventStream {
  return {
    [Symbol.asyncIterator]() {
      let index = 0;
      return {
        async next() {
          const event = buffered[index];
          if (event !== undefined) {
            index += 1;
            return { value: event, done: false };
          }
          return tail.next();
        },
        async return(value?: unknown) {
          index = buffered.length;
          await tail.return?.(value);
          return { value: undefined, done: true };
        },
      };
    },
    result,
  } as AssistantMessageEventStream;
}

function throwingIterator(error: unknown): AsyncIterator<AssistantMessageEvent> {
  return {
    async next() {
      throw error;
    },
  };
}

function emptyIterator(): AsyncIterator<AssistantMessageEvent> {
  return {
    async next() {
      return { value: undefined, done: true };
    },
  };
}

function errorMessageOf(error: unknown): string | undefined {
  return error instanceof Error ? error.message : undefined;
}

function collectRequestMedia(messages: readonly Message[]): MediaItem[] {
  return listRequestImages(messages).flatMap((item) => {
    const data = readMediaData(messages[item.messageIndex], item.blockIndex);
    if (data === undefined) return [];
    const kind: MediaKind = item.mimeType?.toLowerCase().startsWith('video/') ? 'video' : 'image';
    return [
      {
        ...item,
        kind,
        fingerprint: fingerprintMedia(data, item.mimeType),
      },
    ];
  });
}

function readMediaData(message: Message | undefined, blockIndex: number): string | undefined {
  if (!message || !Array.isArray(message.content)) return undefined;
  const block = message.content[blockIndex];
  if (!block || typeof block !== 'object') return undefined;
  const data = (block as { data?: unknown }).data;
  return typeof data === 'string' && data.length > 0 ? data : undefined;
}

export function fingerprintMedia(data: string, mimeType: string | undefined): string {
  const hash = createHash('sha256').update(`${mimeType?.toLowerCase() ?? ''}\n${data.length}\n`);
  if (data.length <= FINGERPRINT_SLICE_BYTES * 3) {
    return hash.update(data).digest('hex');
  }
  const mid = Math.floor((data.length - FINGERPRINT_SLICE_BYTES) / 2);
  return hash
    .update(data.slice(0, FINGERPRINT_SLICE_BYTES))
    .update(data.slice(mid, mid + FINGERPRINT_SLICE_BYTES))
    .update(data.slice(-FINGERPRINT_SLICE_BYTES))
    .digest('hex');
}

function buildUpfrontOmissions(
  media: readonly MediaItem[],
  registry: MediaRejectionRegistry,
  modelKey: string,
): Map<string, string> {
  const texts = new Map<string, string>();
  for (const item of media) {
    const verdict = registry.verdict(modelKey, item.fingerprint);
    if (verdict?.verdict === 'rejected') {
      texts.set(item.key, previouslyRejectedMediaText(item, verdict.error));
    }
  }
  for (const kind of ['image', 'video'] as const) {
    const limit = registry.countLimit(modelKey, kind);
    if (limit === undefined) continue;
    for (const item of oldestMediaBeyondLimit(media, texts, kind, limit)) {
      texts.set(item.key, mediaCountLimitText(item, limit));
    }
  }
  return texts;
}

function oldestMediaBeyondLimit(
  media: readonly MediaItem[],
  omitted: ReadonlyMap<string, string>,
  kind: MediaKind,
  limit: number,
): MediaItem[] {
  const remaining = media.filter((item) => item.kind === kind && !omitted.has(item.key));
  return remaining.slice(0, Math.max(0, remaining.length - limit));
}

function buildOmissionPlans(state: RetryState, errorMessage: string | undefined): OmissionPlan[] {
  const extractedError = extractMediaError(errorMessage);
  const countLimit = parseLLMMediaCountLimit(errorMessage);
  if (countLimit) {
    const omit = oldestMediaBeyondLimit(
      state.media,
      state.texts,
      countLimit.media,
      countLimit.limit,
    );
    if (omit.length === 0) return [];
    return [
      {
        omit,
        text: (item) => mediaCountLimitText(item, countLimit.limit),
        rejection: 'count',
        countLimit: { kind: countLimit.media, limit: countLimit.limit },
        error: extractedError,
      },
    ];
  }
  if (!isLLMMediaRejectionMessage(errorMessage)) return [];
  const candidates = state.media.filter(
    (item) =>
      !state.texts.has(item.key) &&
      state.registry.verdict(state.modelKey, item.fingerprint)?.verdict !== 'accepted',
  );
  return buildCumulativeContentPlans(candidates, suspectKindOrder(errorMessage ?? ''), extractedError);
}

function buildCumulativeContentPlans(
  candidates: readonly MediaItem[],
  kindOrder: readonly MediaKind[],
  error: string,
): OmissionPlan[] {
  const [primary, secondary] = kindOrder.map((kind) =>
    candidates.filter((item) => item.kind === kind),
  );
  const stages: MediaItem[][] = [];
  if (primary && primary.length > 0) {
    stages.push(primary.slice(-1), primary);
  }
  if (secondary && secondary.length > 0) {
    stages.push([...(primary ?? []), ...secondary]);
  }
  const plans: OmissionPlan[] = [];
  const omittedKeys = new Set<string>();
  for (const stage of stages) {
    const newlyOmitted = stage.filter((item) => !omittedKeys.has(item.key));
    if (newlyOmitted.length === 0) continue;
    for (const item of newlyOmitted) omittedKeys.add(item.key);
    const totalOmitted = omittedKeys.size;
    plans.push({
      omit: newlyOmitted,
      text: (item) => rejectedMediaOnRetryText(item, error, totalOmitted),
      rejection: 'content',
      error,
    });
  }
  return plans;
}

function selectPlanForAttempt(
  plans: readonly OmissionPlan[],
  attempt: number,
  errorMessage: string | undefined,
): OmissionPlan | undefined {
  if (attempt >= MAX_MEDIA_REJECTION_RETRIES) return undefined;
  if (attempt > 0 && !isRecoverableMediaError(errorMessage)) return undefined;
  return plans[attempt];
}

function isRecoverableMediaError(errorMessage: string | undefined): boolean {
  return (
    parseLLMMediaCountLimit(errorMessage) !== undefined ||
    isLLMMediaRejectionMessage(errorMessage)
  );
}

function suspectKindOrder(errorMessage: string): readonly MediaKind[] {
  if (/\bvideo/i.test(errorMessage)) return ['video'];
  if (/\bimage/i.test(errorMessage)) return ['image'];
  if (/\binvalid params?,\s*410\s*\(2013\)/i.test(errorMessage)) return ['image', 'video'];
  return ['video', 'image'];
}

function applyOmissionPlan(state: RetryState, plan: OmissionPlan): void {
  state.retriedOmissions.push(plan);
  for (const item of plan.omit) {
    state.texts.set(item.key, plan.text(item));
  }
  if (plan.rejection === 'content') {
    for (const earlier of state.retriedOmissions) {
      if (earlier === plan || earlier.rejection !== 'content') continue;
      for (const item of earlier.omit) {
        state.texts.set(item.key, plan.text(item));
      }
    }
  }
}

function recordCommitVerdicts(state: RetryState, retries: number, provider: string): void {
  for (const item of state.media) {
    if (!state.texts.has(item.key)) {
      state.registry.record(state.modelKey, item.fingerprint, { verdict: 'accepted' });
    }
  }
  if (retries === 0) return;
  for (const plan of state.retriedOmissions) {
    if (plan.countLimit) {
      state.registry.recordCountLimit(
        state.modelKey,
        plan.countLimit.kind,
        plan.countLimit.limit,
      );
      continue;
    }
    for (const item of plan.omit) {
      state.registry.record(state.modelKey, item.fingerprint, {
        verdict: 'rejected',
        error: plan.error,
      });
    }
  }
  logRecovered(state, provider, retries);
}

function safeInvoke(fn: (() => void) | undefined): void {
  try {
    fn?.();
  } catch {
    // Best-effort diagnostics / cleanup must never break request recovery.
  }
}

function extractMediaError(errorMessage: string | undefined): string {
  const match = INVALID_PARAMS_2013_RE.exec(errorMessage ?? '')?.[0];
  return match === undefined ? 'invalid params (2013)' : match.replace(/\\(["\\])/g, '$1');
}

function rejectedMediaOnRetryText(item: MediaItem, error: string, totalOmitted: number): string {
  const others = totalOmitted - 1;
  const detail =
    others === 0
      ? `the model provider rejected the request with "${error}" while this ${item.kind} was in it and accepted the request without it, so the ${item.kind} is likely damaged, incomplete or encoded in a way the provider cannot decode`
      : `the model provider rejected the request with "${error}" while this ${item.kind} and ${others} other attachment${others === 1 ? '' : 's'} were in it and accepted the request without them, so one or more of them is likely damaged, incomplete or encoded in a way the provider cannot decode`;
  return formatOmittedMedia(item, `${detail}. ${reexportAdvice(item)}`);
}

function previouslyRejectedMediaText(item: MediaItem, error: string | undefined): string {
  const withError = error ? ` with "${error}"` : '';
  return formatOmittedMedia(
    item,
    `the model provider rejected an earlier request${withError} while this ${item.kind} was in it and accepted the request without it, so the ${item.kind} is likely damaged, incomplete or encoded in a way the provider cannot decode. ${reexportAdvice(item)}`,
  );
}

function reexportAdvice(item: MediaItem): string {
  return `It is left out of every later request too, including when the same file is read again. If its content is needed, ask the user for a re-exported copy (for example ${item.kind === 'video' ? 'an H.264 MP4' : 'a PNG or JPEG'}) and read that`;
}

function mediaCountLimitText(item: MediaItem, limit: number): string {
  const detail = `the model provider accepts at most ${limit} ${item.kind}s per request, so only the ${limit} most recent are kept. Read it again if it is still needed`;
  return item.path
    ? `[Earlier ${item.kind} omitted: ${detail}. Original file: ${item.path}]`
    : `[Earlier ${item.kind} omitted: ${detail}.]`;
}

function formatOmittedMedia(item: MediaItem, detail: string): string {
  return item.path
    ? `[${item.kind} omitted: ${detail}. Original file: ${item.path}]`
    : `[${item.kind} omitted: ${detail}.]`;
}

function countOmittedByKind(items: readonly MediaItem[]): { video: number; image: number } {
  const counts = { video: 0, image: 0 };
  for (const item of items) counts[item.kind] += 1;
  return counts;
}

function omittedMediaItems(state: RetryState): MediaItem[] {
  return state.media.filter((item) => state.texts.has(item.key));
}

function baseLogFields(state: RetryState, provider: string) {
  return {
    session_id: state.options.sessionId,
    turn_id: state.options.turnId,
    provider,
    model: state.modelKey,
  };
}

function logUpfrontOmissions(state: RetryState, provider: string): void {
  if (state.texts.size === 0) return;
  const counts = countOmittedByKind(omittedMediaItems(state));
  safeInvoke(() =>
    state.options.logger.warn?.(
      {
        event: 'outbound_rejected_media_omitted',
        ...baseLogFields(state, provider),
        omitted_video_count: counts.video,
        omitted_image_count: counts.image,
      },
      '[pi-turn-runner] left provider-bound media out up front, by a rejection or count limit learned before',
    ),
  );
}

function logRetry(
  state: RetryState,
  provider: string,
  retryAttempt: number,
  plan: OmissionPlan,
  errorMessage: string | undefined,
): void {
  const counts = countOmittedByKind(omittedMediaItems(state));
  safeInvoke(() =>
    state.options.logger.warn?.(
      {
        event: 'llm_media_rejection_retry',
        ...baseLogFields(state, provider),
        retry_attempt: retryAttempt,
        rejection: plan.rejection,
        omitted_video_count: counts.video,
        omitted_image_count: counts.image,
        error: extractMediaError(errorMessage),
      },
      '[pi-turn-runner] provider rejected media the request carried; resending without it',
    ),
  );
}

function logRecovered(state: RetryState, provider: string, retries: number): void {
  const counts = countOmittedByKind(omittedMediaItems(state));
  safeInvoke(() =>
    state.options.logger.warn?.(
      {
        event: 'llm_media_rejection_recovered',
        ...baseLogFields(state, provider),
        retries,
        omitted_video_count: counts.video,
        omitted_image_count: counts.image,
      },
      '[pi-turn-runner] provider accepted the request without the media it rejected',
    ),
  );
}

function logUnrecovered(
  state: RetryState,
  provider: string,
  retries: number,
  errorMessage: string | undefined,
): void {
  safeInvoke(() =>
    state.options.logger.warn?.(
      {
        event: 'llm_media_rejection_unrecovered',
        ...baseLogFields(state, provider),
        retries,
        error: extractMediaError(errorMessage),
      },
      '[pi-turn-runner] no resend without the rejected media was accepted; ending with the first failure',
    ),
  );
}
