import { afterEach, describe, expect, it, vi } from 'vitest';
import { withNcodeUserAgent } from '@mavis/shared/product-build-identity';
import { RespDataType } from '@mavis/agent-core/protocol/agent-message';
import {
  LocalAgentTurnRunner,
  type LocalAgentTurnRunnerOptions,
  type LocalRuntimeTurnRunnerInput,
} from '@mavis/harness';
import {
  RuntimeEventStatus,
  RuntimeEventType,
  type IRuntimeEvent,
} from '@mavis/protocol';
import { ContentSafetyService, createContentSafetyChecker } from './index.js';
import { callSafetyApi } from './transport/api.js';
import { callLocalSafetyCheckV2 } from './transport/api-v2.js';

afterEach(() => {
  vi.restoreAllMocks();
});

function chunkMessage(content: string): IRuntimeEvent {
  return {
    schema: 'runtime.event/v1',
    event_id: 'chunk',
    session_id: 'ses',
    turn_id: 'turn',
    type: RuntimeEventType.STREAM_RESP,
    payload: {
      stream_resp: JSON.stringify({
        type: RespDataType.AgentMessageChunk,
        agent_message_chunk: { msg_id: 'answer', msg_content: content },
      }),
    },
  } as IRuntimeEvent;
}

function makeEventWriter() {
  const events: IRuntimeEvent[] = [];
  return {
    events,
    pushRuntime: vi.fn(async (event: IRuntimeEvent) => {
      events.push(event);
    }),
    appendEvents: vi.fn(async (next: IRuntimeEvent[]) => {
      events.push(...next);
    }),
  };
}

function makeTurnInput(
  eventWriter: ReturnType<typeof makeEventWriter>,
  overrides: Record<string, unknown> = {},
): LocalRuntimeTurnRunnerInput {
  return {
    workspaceDir: '/tmp/ws',
    systemPrompt: '',
    userMessage: { text: 'hi' },
    llm: { model: { api: 'anthropic-messages', provider: 'minimax', id: 'test' } as never },
    sessionId: 'ses',
    turnId: 'turn',
    eventWriter,
    toolContext: {
      agentName: 'test',
      parentAgentConfig: {},
      trustedExactWritePaths: [],
      eventWriter,
    } as never,
    ...overrides,
  } as LocalRuntimeTurnRunnerInput;
}

function makeReviewContent(
  fetchImpl: typeof fetch,
  retry: Parameters<typeof createContentSafetyChecker>[0]['retry'] = { maxRetries: 0 },
) {
  const checker = createContentSafetyChecker({
    apiVersion: 'v2',
    fetchImpl,
    region: () => 'cn',
    buildEnv: () => 'test',
    retry,
  });
  const service = new ContentSafetyService({ review: checker });
  return { reviewContent: service.review, service, checker };
}

function abortablePendingFetch() {
  const signals: AbortSignal[] = [];
  const fetchImpl = vi.fn<typeof fetch>((_url, init) => {
    const signal = init?.signal;
    if (signal) signals.push(signal);
    return new Promise<Response>((_resolve, reject) => {
      const fail = () => reject(new DOMException('aborted', 'AbortError'));
      if (signal?.aborted) fail();
      else signal?.addEventListener('abort', fail, { once: true });
    });
  });
  return { fetchImpl, signals };
}

function terminalStatuses(events: readonly IRuntimeEvent[]): unknown[] {
  return events
    .filter((event) => event.type === RuntimeEventType.SESSION_STATUS)
    .map((event) => event.payload?.status);
}

function runnerOptions(
  reviewContent: LocalAgentTurnRunnerOptions['reviewContent'],
  piRunner: {
    runTurn(input: {
      eventWriter: { pushRuntime(event: IRuntimeEvent): Promise<void> };
      signal?: AbortSignal;
    }): Promise<void>;
  },
): LocalAgentTurnRunnerOptions {
  return {
    reviewContent,
    gatewayReviewEnabled: () => false,
    contentSafety: {
      policy: {
        enabledStages: ['input', 'output', 'thinking'] as const,
        maxRetries: 0,
        timeoutMs: 60_000,
      },
    },
    piRunner: piRunner as never,
  };
}

describe('turn cancellation reaches the content-safety transport', () => {
  it('aborts a pending input-review fetch with the turn signal and does not retry', async () => {
    const abort = new AbortController();
    const { fetchImpl, signals } = abortablePendingFetch();
    const { reviewContent } = makeReviewContent(fetchImpl);
    const runner = new LocalAgentTurnRunner(
      runnerOptions(reviewContent, {
        async runTurn(input) {
          await new Promise<void>((resolve) => {
            if (input.signal?.aborted) resolve();
            else input.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        },
      }),
    );
    const startedAt = Date.now();
    const pending = runner.runTurn(
      makeTurnInput(makeEventWriter(), {
        signal: abort.signal,
        contentReviewRequired: true,
        reviewUserInput: 'hello',
      }),
    );
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    expect(signals[0]?.aborted).toBe(false);
    abort.abort();
    const result = await pending;
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(signals[0]?.aborted).toBe(true);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(result.retracted).toBe(false);
    expect(result.networkStopped).toBe(false);
    expect(terminalStatuses(result.events)).toEqual([RuntimeEventStatus.ABORTED]);
  });

  it('aborts a pending input-review retry backoff with the turn signal', async () => {
    const abort = new AbortController();
    const signals: AbortSignal[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.signal) signals.push(init.signal);
      return new Response('', { status: 503 });
    });
    const { reviewContent } = makeReviewContent(fetchImpl, {
      maxRetries: 3,
      baseDelayMs: 60_000,
      maxDelayMs: 60_000,
      jitterRatio: 0,
    });
    const runner = new LocalAgentTurnRunner(
      runnerOptions(reviewContent, {
        async runTurn(input) {
          await new Promise<void>((resolve) => {
            if (input.signal?.aborted) resolve();
            else input.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        },
      }),
    );
    const startedAt = Date.now();
    const pending = runner.runTurn(
      makeTurnInput(makeEventWriter(), {
        signal: abort.signal,
        contentReviewRequired: true,
        reviewUserInput: 'hello',
      }),
    );
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 20));
    abort.abort();
    const result = await pending;
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(signals[0]?.aborted).toBe(true);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(result.retracted).toBe(false);
    expect(result.networkStopped).toBe(false);
    expect(terminalStatuses(result.events)).toEqual([RuntimeEventStatus.ABORTED]);
  });

  it('aborts a pending output-review fetch with the turn signal and does not soft-stop', async () => {
    const abort = new AbortController();
    const { fetchImpl, signals } = abortablePendingFetch();
    const { reviewContent } = makeReviewContent(fetchImpl);
    const runner = new LocalAgentTurnRunner(
      runnerOptions(reviewContent, {
        async runTurn(input) {
          await input.eventWriter.pushRuntime(chunkMessage('draft '.repeat(20)));
        },
      }),
    );
    const startedAt = Date.now();
    const pending = runner.runTurn(
      makeTurnInput(makeEventWriter(), {
        signal: abort.signal,
        contentReviewRequired: true,
      }),
    );
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    expect(signals[0]?.aborted).toBe(false);
    abort.abort();
    const result = await pending;
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(signals[0]?.aborted).toBe(true);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(result.retracted).toBe(false);
    expect(result.networkStopped).toBe(false);
    expect(terminalStatuses(result.events)).toEqual([RuntimeEventStatus.ABORTED]);
  });

  it('aborts a pending output-review retry backoff with the turn signal', async () => {
    const abort = new AbortController();
    const signals: AbortSignal[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.signal) signals.push(init.signal);
      return new Response('', { status: 503 });
    });
    const { reviewContent } = makeReviewContent(fetchImpl, {
      maxRetries: 3,
      baseDelayMs: 60_000,
      maxDelayMs: 60_000,
      jitterRatio: 0,
    });
    const runner = new LocalAgentTurnRunner(
      runnerOptions(reviewContent, {
        async runTurn(input) {
          await input.eventWriter.pushRuntime(chunkMessage('draft '.repeat(20)));
        },
      }),
    );
    const startedAt = Date.now();
    const pending = runner.runTurn(
      makeTurnInput(makeEventWriter(), {
        signal: abort.signal,
        contentReviewRequired: true,
      }),
    );
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 20));
    abort.abort();
    const result = await pending;
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(signals[0]?.aborted).toBe(true);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(result.retracted).toBe(false);
    expect(result.networkStopped).toBe(false);
    expect(terminalStatuses(result.events)).toEqual([RuntimeEventStatus.ABORTED]);
  });

  it('replays auth refresh with the turn signal and never serializes it in the body', async () => {
    const abort = new AbortController();
    const signals: AbortSignal[] = [];
    let token = 'first';
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.signal) signals.push(init.signal);
      expect(JSON.parse(String(init?.body))).not.toHaveProperty('signal');
      if (token === 'first') return new Response('', { status: 401 });
      return Response.json({ action: 1 });
    });
    const checker = createContentSafetyChecker({
      apiVersion: 'v2',
      fetchImpl,
      region: () => 'cn',
      buildEnv: () => 'test',
      authContextGetter: () => ({ accessToken: token }),
      authContextInvalidator: async () => {
        token = 'second';
      },
      retry: { maxRetries: 0 },
    });
    await expect(checker('hello', 300, abort.signal)).resolves.toMatchObject({ pass: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted === false)).toBe(true);
    abort.abort();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it('sends withNcodeUserAgent("MiniMaxAgent") on both v1 and v2 content-safety transports', async () => {
    const seenUa: Array<string | null> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      seenUa.push(new Headers(init?.headers).get('user-agent'));
      return Response.json({ pass: true, action: 1 });
    });

    await callSafetyApi({
      content: 'hello',
      scene: 300,
      fetchImpl,
      region: () => 'cn',
      buildEnv: () => 'test',
      authContext: { accessToken: 'tok-1' },
    });
    await callLocalSafetyCheckV2({
      request: { scene: 300, content_text: 'hello' },
      fetchImpl,
      region: () => 'cn',
      buildEnv: () => 'test',
      authContext: { accessToken: 'tok-1' },
      retry: { maxRetries: 0 },
    });

    expect(seenUa).toEqual([
      withNcodeUserAgent('MiniMaxAgent'),
      withNcodeUserAgent('MiniMaxAgent'),
    ]);
  });
});
