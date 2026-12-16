import type { StreamFn } from '@earendil-works/pi-agent-core';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Model,
  type Api,
} from '@earendil-works/pi-ai';
// Pi 1.8.0 exports streamSimple only via @earendil-works/pi-ai/compat.
import { streamSimple } from '@earendil-works/pi-ai/compat';
import {
  LLM_FIRST_EVENT_TIMEOUT_MS,
  LLM_FIRST_EVENT_TIMEOUT_ENV,
  LLM_STREAM_IDLE_TIMEOUT_ENV,
  LLM_STREAM_IDLE_TIMEOUT_MS,
  NCODE_LLM_FIRST_EVENT_TIMEOUT_ENV,
  NCODE_LLM_STREAM_IDLE_TIMEOUT_ENV,
} from './defaults.js';
import { withLLMStreamFailure, type LLMStreamFailureKind } from './llm-stream-failure.js';

/**
 * Per-attempt watchdog for provider streams.
 *
 * `firstEventTimeoutMs` bounds the wait for the first stream event. The
 * built-in providers emit `start` only after the HTTP response headers
 * arrive, so this is effectively a first-byte timeout: a request the provider
 * accepted but never answers fails here and is retried instead of waiting for
 * the 20 min outer request bound (or a custom fetch's own transport default).
 *
 * `idleTimeoutMs` bounds the gap between consecutive events after the first
 * one, so a stream that stalls mid-response is also failed.
 *
 * `0` disables the corresponding timer.
 */
export interface LLMStreamTimeouts {
  readonly firstEventTimeoutMs: number;
  readonly idleTimeoutMs: number;
}

export interface LLMStreamTimeoutConfig {
  readonly firstEventTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
}

/** Marker included in every synthesized timeout message; matches the shared timeout classifier. */
export const LLM_STREAM_TIMEOUT_MESSAGE_PREFIX = 'LLM request timed out';

/**
 * Marker of a stream dropped after a system resume. It names the network, so
 * the shared classifier treats it as a retryable network failure.
 */
export const LLM_RESUME_STALL_MESSAGE_PREFIX = 'LLM network connection lost after system resume';

/** Default wait for a provider event after a system resume before the stream counts as dead. */
export const LLM_RESUME_STALL_MS = 20_000;
export const LLM_RESUME_STALL_TIMEOUT_MS = LLM_RESUME_STALL_MS;

/**
 * A connection open across a system sleep usually died with it, and the
 * transport may only notice minutes later. After each resume hint the stream
 * must deliver an event within `stallMs` or it fails as a network error.
 */
export interface LLMStreamResumeGuard {
  readonly onResume: (listener: () => void) => () => void;
  readonly stallMs: number;
}

export type LLMStreamResumeWatch = LLMStreamResumeGuard;

/**
 * Resolve effective timeouts. Precedence: explicit host config, then the
 * environment override, then the built-in default. Invalid values (negative,
 * non-integer, non-numeric) fall through to the next source.
 */
export function resolveLLMStreamTimeouts(
  config: LLMStreamTimeoutConfig = {},
  env: Readonly<Record<string, string | undefined>> = readProcessEnv(),
): LLMStreamTimeouts {
  return {
    firstEventTimeoutMs:
      validTimeout(config.firstEventTimeoutMs) ??
      parseTimeout(env[NCODE_LLM_FIRST_EVENT_TIMEOUT_ENV]) ??
      parseTimeout(env[LLM_FIRST_EVENT_TIMEOUT_ENV]) ??
      LLM_FIRST_EVENT_TIMEOUT_MS,
    idleTimeoutMs:
      validTimeout(config.streamIdleTimeoutMs) ??
      parseTimeout(env[NCODE_LLM_STREAM_IDLE_TIMEOUT_ENV]) ??
      parseTimeout(env[LLM_STREAM_IDLE_TIMEOUT_ENV]) ??
      LLM_STREAM_IDLE_TIMEOUT_MS,
  };
}

/**
 * Wrap a StreamFn so each invocation (each physical request, including every
 * retry attempt made by `withLLMRetry`) is guarded by the watchdog.
 *
 * The returned stream is a pull-through proxy: events are read from the inner
 * stream only when the consumer asks for them, `result()` delegates to the
 * inner stream, and a rejected provider call propagates unchanged. The idle
 * bound therefore measures time spent waiting on the provider, not on the
 * consumer.
 *
 * On timeout the inner request is aborted through a linked signal and the
 * returned stream ends with a terminal `error` event whose stop reason is
 * `error` (not `aborted`), so the retry layer treats it as a retryable
 * transport timeout rather than a user cancellation. A caller abort is passed
 * through unchanged and never reported as a timeout.
 */
export function withLLMStreamTimeouts(
  inner: StreamFn | undefined,
  timeouts: LLMStreamTimeouts,
  resume?: LLMStreamResumeGuard,
): StreamFn {
  const base = inner ?? streamSimple;
  const resumeGuard = resume && resume.stallMs > 0 ? resume : undefined;
  if (timeouts.firstEventTimeoutMs <= 0 && timeouts.idleTimeoutMs <= 0 && !resumeGuard) return base;
  return (async (model, context, options) => {
    const watchdog = new StreamWatchdog(model, options?.signal, timeouts, resumeGuard);
    if (watchdog.isAborted) return watchdog.abortedStream();
    let opened: AssistantMessageEventStream | typeof TIMED_OUT | typeof ABORTED;
    try {
      opened = await watchdog.untilInterrupted(
        Promise.resolve(base(model, context, { ...(options ?? {}), signal: watchdog.signal })),
      );
    } catch (error) {
      watchdog.settle();
      throw error;
    }
    if (opened === TIMED_OUT) return watchdog.timedOutStream();
    if (opened === ABORTED) return watchdog.abortedStream();
    return watchdog.guard(opened);
  }) as StreamFn;
}

const TIMED_OUT: unique symbol = Symbol('llm-stream-timed-out');
const ABORTED: unique symbol = Symbol('llm-stream-aborted');

type WatchdogPhase = 'first' | 'idle' | 'resume';

class StreamWatchdog {
  private readonly controller = new AbortController();
  private readonly interrupted: Promise<typeof TIMED_OUT | typeof ABORTED>;
  private resolveInterrupted!: (value: typeof TIMED_OUT | typeof ABORTED) => void;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private settled = false;
  private terminalReceived = false;
  private aborted = false;
  private lastPartial: AssistantMessage | undefined;
  private timeoutMessage: AssistantMessage | undefined;
  private abortedMessage: AssistantMessage | undefined;
  private unsubscribeResume: (() => void) | undefined;
  /** A resume hint arrived and no provider event has proved the connection alive since. */
  private resumePending = false;

  constructor(
    private readonly model: Model<Api>,
    private readonly callerSignal: AbortSignal | undefined,
    private readonly timeouts: LLMStreamTimeouts,
    private readonly resume?: LLMStreamResumeGuard,
  ) {
    this.interrupted = new Promise((resolve) => {
      this.resolveInterrupted = resolve;
    });
    if (callerSignal?.aborted) {
      this.aborted = true;
      this.abortedMessage = { ...snapshot(this.lastPartial, this.model), stopReason: 'aborted' };
      this.controller.abort(callerSignal.reason);
      this.settled = true;
      this.resolveInterrupted(ABORTED);
      return;
    }
    callerSignal?.addEventListener('abort', this.onCallerAbort, { once: true });
    this.arm(timeouts.firstEventTimeoutMs, 'first');
    this.unsubscribeResume = resume?.onResume(this.onResume);
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get isAborted(): boolean {
    return this.aborted;
  }

  untilInterrupted<T>(pending: Promise<T>): Promise<T | typeof TIMED_OUT | typeof ABORTED> {
    return Promise.race([pending, this.interrupted]);
  }

  settle(): void {
    this.settled = true;
    this.clearTimer();
    this.callerSignal?.removeEventListener('abort', this.onCallerAbort);
    this.unsubscribeResume?.();
    this.unsubscribeResume = undefined;
  }

  timedOutStream(): AssistantMessageEventStream {
    const out = createAssistantMessageEventStream();
    out.push(this.timeoutEvent());
    out.end();
    return out;
  }

  abortedStream(): AssistantMessageEventStream {
    const out = createAssistantMessageEventStream();
    out.push(this.abortedEvent());
    out.end();
    return out;
  }

  guard(stream: AssistantMessageEventStream): AssistantMessageEventStream {
    const events = this.read(stream);
    return {
      [Symbol.asyncIterator]: () => events,
      result: async () => {
        try {
          const final = await this.untilInterrupted(stream.result());
          if (final === TIMED_OUT) return this.timeoutMessage!;
          if (final === ABORTED) return this.abortedMessage!;
          return final;
        } finally {
          this.settle();
        }
      },
    } as unknown as AssistantMessageEventStream;
  }

  private async *read(stream: AssistantMessageEventStream): AsyncGenerator<AssistantMessageEvent> {
    const iterator = stream[Symbol.asyncIterator]();
    let receivedFirst = false;
    let completed = false;
    try {
      for (;;) {
        if (receivedFirst) this.armBetweenEvents();
        const next = await this.untilInterrupted(iterator.next());
        if (next === TIMED_OUT) {
          releaseIterator(iterator);
          completed = true;
          yield this.timeoutEvent();
          return;
        }
        if (next === ABORTED) {
          releaseIterator(iterator);
          completed = true;
          yield this.abortedEvent();
          return;
        }
        this.clearTimer();
        this.resumePending = false;
        if (next.done) {
          completed = true;
          return;
        }
        receivedFirst = true;
        const event = next.value;
        const partial = partialOf(event);
        if (partial) this.lastPartial = partial;
        if (event.type === 'done' || event.type === 'error') {
          this.terminalReceived = true;
          this.settle();
        }
        yield event;
      }
    } finally {
      if (!completed || this.terminalReceived || this.settled) {
        this.settle();
      } else {
        // EOF without a terminal event does not guarantee stream.result() has
        // settled: keep the watchdog armed until result() resolves or fires.
        if (receivedFirst) this.armBetweenEvents();
        else this.arm(this.timeouts.firstEventTimeoutMs, 'first');
        void stream.result().then(
          () => this.settle(),
          () => this.settle(),
        );
      }
      if (!completed) releaseIterator(iterator);
    }
  }

  private readonly onCallerAbort = (): void => {
    if (this.settled) return;
    this.aborted = true;
    this.abortedMessage = { ...snapshot(this.lastPartial, this.model), stopReason: 'aborted' };
    this.settle();
    this.controller.abort(this.callerSignal?.reason);
    this.resolveInterrupted(ABORTED);
  };

  /** Until the next provider event, every wait on the provider uses the resume bound. */
  private readonly onResume = (): void => {
    if (!this.resume || this.settled) return;
    this.resumePending = true;
    this.arm(this.resume.stallMs, 'resume');
  };

  private armBetweenEvents(): void {
    if (this.resumePending && this.resume) this.arm(this.resume.stallMs, 'resume');
    else this.arm(this.timeouts.idleTimeoutMs, 'idle');
  }

  private arm(ms: number, phase: WatchdogPhase): void {
    this.clearTimer();
    if (ms <= 0 || this.settled || this.callerSignal?.aborted) return;
    this.timer = setTimeout(() => this.fire(phase, ms), ms);
    // Never keep the process alive only for the watchdog.
    (this.timer as { unref?: () => void }).unref?.();
  }

  private fire(phase: WatchdogPhase, ms: number): void {
    if (this.settled || this.callerSignal?.aborted) return;
    if (phase === 'resume') {
      // A connection that did not survive a system sleep is a network loss, not
      // a stream-layer timeout: no failure marker, so it classifies as network.
      const message = resumeStallMessage(ms);
      this.timeoutMessage = {
        ...snapshot(this.lastPartial, this.model),
        stopReason: 'error',
        errorMessage: message,
      };
      this.settle();
      this.resolveInterrupted(TIMED_OUT);
      this.controller.abort(new Error(message));
      return;
    }
    const message = timeoutMessage(phase, ms);
    const kind = timeoutKind(phase);
    // The marker lets a host lease tell a watchdog timeout from a provider failure
    // (see llm-stream-failure.ts); the words stay as before for the shared classifier.
    this.timeoutMessage = withLLMStreamFailure(
      snapshot(this.lastPartial, this.model),
      kind,
      message,
      {
        timeoutMs: ms,
      },
    );
    this.settle();
    this.resolveInterrupted(TIMED_OUT);
    this.controller.abort(new LLMStreamTimeoutError(message, kind));
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private timeoutEvent(): AssistantMessageEvent {
    return { type: 'error', reason: 'error', error: this.timeoutMessage! };
  }

  private abortedEvent(): AssistantMessageEvent {
    return { type: 'error', reason: 'aborted', error: this.abortedMessage! };
  }
}

/** Ask the inner stream to stop without waiting on one that may never settle. */
function releaseIterator(iterator: AsyncIterator<AssistantMessageEvent>): void {
  void Promise.resolve()
    .then(() => iterator.return?.())
    .catch(() => undefined);
}

/**
 * The abort reason of a timed-out attempt. `code` is the stable stream-failure
 * kind (`llm_first_event_timeout` / `llm_stream_idle_timeout`) and `llmStreamFailure` marks it
 * as decided by this layer, not by the provider.
 */
export class LLMStreamTimeoutError extends Error {
  override readonly name = 'TimeoutError';
  readonly llmStreamFailure = true;
  readonly errorKind = 'timeout';
  readonly timeoutPhase: 'first' | 'idle';

  constructor(
    message: string,
    readonly code: Extract<
      LLMStreamFailureKind,
      'llm_first_event_timeout' | 'llm_stream_idle_timeout'
    >,
  ) {
    super(message);
    this.timeoutPhase = code === 'llm_first_event_timeout' ? 'first' : 'idle';
  }
}

function timeoutKind(
  phase: 'first' | 'idle',
): Extract<LLMStreamFailureKind, 'llm_first_event_timeout' | 'llm_stream_idle_timeout'> {
  return phase === 'first' ? 'llm_first_event_timeout' : 'llm_stream_idle_timeout';
}

function timeoutMessage(phase: 'first' | 'idle' | 'resume', ms: number): string {
  if (phase === 'resume') {
    return `${LLM_RESUME_STALL_MESSAGE_PREFIX}: no provider event within ${ms}ms after the system resumed.`;
  }
  return phase === 'first'
    ? `${LLM_STREAM_TIMEOUT_MESSAGE_PREFIX}: no response from the provider within ${ms}ms. ` +
        `Raise it with ${LLM_FIRST_EVENT_TIMEOUT_ENV} (milliseconds, 0 disables) or the host's per-model firstEventTimeoutMs.`
    : `${LLM_STREAM_TIMEOUT_MESSAGE_PREFIX}: the provider stream was idle for ${ms}ms. ` +
        `Raise it with ${LLM_STREAM_IDLE_TIMEOUT_ENV} (milliseconds, 0 disables) or the host's per-model streamIdleTimeoutMs.`;
}

function resumeStallMessage(ms: number): string {
  return `${LLM_RESUME_STALL_MESSAGE_PREFIX}: no provider event within ${ms}ms after the system resumed.`;
}

function partialOf(event: AssistantMessageEvent): AssistantMessage | undefined {
  if (event.type === 'done') return event.message;
  if (event.type === 'error') return event.error;
  return event.partial;
}

/** Detach from the provider's mutable partial so a late abort cannot rewrite the reported message. */
function snapshot(partial: AssistantMessage | undefined, model: Model<Api>): AssistantMessage {
  return partial ? { ...partial, content: [...partial.content] } : blankAssistant(model);
}

function blankAssistant(model: Model<Api>): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'error',
    timestamp: Date.now(),
  };
}

function validTimeout(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function parseTimeout(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '' || !/^\d+$/u.test(raw.trim())) return undefined;
  return validTimeout(Number(raw.trim()));
}

function readProcessEnv(): Readonly<Record<string, string | undefined>> {
  return (
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}
  );
}
