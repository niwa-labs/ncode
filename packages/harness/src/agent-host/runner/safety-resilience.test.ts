import { describe, expect, it, vi } from 'vitest';
import { RespDataType } from '@mavis/agent-core/protocol/agent-message';
import {
  RuntimeEventStatus,
  RuntimeEventType,
  type IRuntimeEvent,
} from '@mavis/protocol';
import { SAFETY_SCENE } from '@mavis/shared/local-runtime-safety';

import type { LocalRuntimeTurnRunnerInput } from '../execution/executor.js';
import { LocalAgentTurnRunner } from './local-agent-turn-runner.js';
import { LocalOutputSafetyEventWriter } from './output/output-safety-event-writer.js';
import { reviewInputText } from './policy/input-review.js';

function finalMessage(content: string, msgId = 'answer'): IRuntimeEvent {
  return {
    schema: 'runtime.event/v1',
    event_id: `evt-${Math.random().toString(36).slice(2)}`,
    session_id: 'ses',
    turn_id: 'turn',
    type: RuntimeEventType.STREAM_RESP,
    payload: {
      stream_resp: JSON.stringify({
        type: RespDataType.AgentMessage,
        agent_message: { msg_id: msgId, msg_content: content },
      }),
    },
  } as IRuntimeEvent;
}

function chunkMessage(content: string, msgId = 'answer'): IRuntimeEvent {
  return {
    schema: 'runtime.event/v1',
    event_id: 'chunk',
    session_id: 'ses',
    turn_id: 'turn',
    type: RuntimeEventType.STREAM_RESP,
    payload: {
      stream_resp: JSON.stringify({
        type: RespDataType.AgentMessageChunk,
        agent_message_chunk: { msg_id: msgId, msg_content: content },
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

function inputObservers() {
  const observe = vi.fn();
  const observeNetworkFailure = vi.fn();
  const observeSlowReview = vi.fn();
  return {
    observe,
    observeNetworkFailure,
    observeSlowReview,
    observers: [observe, observeNetworkFailure, observeSlowReview] as const,
  };
}

describe('input content review transient retries', () => {
  it('retries transient failures with exponential backoff without offlineWait', async () => {
    const delays: number[] = [];
    const reviewContent = vi
      .fn()
      .mockResolvedValueOnce({ pass: false, errorKind: 'local_error' as const })
      .mockResolvedValueOnce({ pass: false, errorKind: 'local_error' as const })
      .mockResolvedValueOnce({ pass: false, errorKind: 'local_error' as const })
      .mockResolvedValueOnce({ pass: true, action: 'allow' as const });
    const onInputReviewResolved = vi.fn();
    const reviewers = inputObservers();
    const rejected = await reviewInputText(
      makeTurnInput(makeEventWriter(), {
        contentReviewRequired: true,
        onInputReviewResolved,
      }),
      'question',
      {
        reviewContent,
        retryDelay: async (delayMs) => {
          delays.push(delayMs);
        },
      },
      ...reviewers.observers,
    );
    expect(rejected).toBe(false);
    expect(reviewContent).toHaveBeenCalledTimes(4);
    expect(delays).toHaveLength(3);
    expect(delays[0]).toBeGreaterThanOrEqual(400);
    expect(delays[0]).toBeLessThanOrEqual(600);
    expect(delays[1]).toBeGreaterThanOrEqual(800);
    expect(delays[1]).toBeLessThanOrEqual(1_200);
    expect(delays[2]).toBeGreaterThanOrEqual(1_600);
    expect(delays[2]).toBeLessThanOrEqual(2_400);
    expect(reviewers.observe).toHaveBeenCalledWith(false, undefined, false, expect.anything());
    expect(onInputReviewResolved).toHaveBeenCalledWith(false);
  });

  it('retries a thrown transport failure after backoff and then succeeds', async () => {
    const retryDelay = vi.fn(async () => true);
    const reviewContent = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('proxy 502'))
      .mockResolvedValueOnce({ pass: true, action: 'allow' as const });
    const reviewers = inputObservers();
    const rejected = await reviewInputText(
      makeTurnInput(makeEventWriter()),
      'question',
      { reviewContent, retryDelay },
      ...reviewers.observers,
    );
    expect(rejected).toBe(false);
    expect(reviewContent).toHaveBeenCalledTimes(2);
    expect(retryDelay).toHaveBeenCalledOnce();
  });

  it('stops retrying when the transport already exhausted retries or auth failed', async () => {
    for (const result of [
      { pass: false, errorKind: 'local_error' as const, retryable: false },
      { pass: false, errorKind: 'auth_error' as const },
    ]) {
      const retryDelay = vi.fn(async () => true);
      const reviewContent = vi.fn(async () => result);
      const reviewers = inputObservers();
      const rejected = await reviewInputText(
        makeTurnInput(makeEventWriter(), { contentReviewRequired: true }),
        'question',
        { reviewContent, retryDelay },
        ...reviewers.observers,
      );
      expect(rejected).toBe(true);
      expect(reviewContent).toHaveBeenCalledOnce();
      expect(retryDelay).not.toHaveBeenCalled();
    }
  });

  it('aborts a pending backoff wait immediately when input.signal aborts', async () => {
    const abort = new AbortController();
    const reviewContent = vi.fn(async () => ({
      pass: false,
      errorKind: 'local_error' as const,
    }));
    const reviewers = inputObservers();
    const rejected = await reviewInputText(
      makeTurnInput(makeEventWriter(), { signal: abort.signal }),
      'question',
      {
        reviewContent,
        retryDelay: (_delayMs, signal) =>
          new Promise<boolean>((resolve) => {
            signal?.addEventListener('abort', () => resolve(false), { once: true });
            queueMicrotask(() => abort.abort());
          }),
      },
      ...reviewers.observers,
    );
    expect(rejected).toBe(false);
    expect(reviewContent).toHaveBeenCalledOnce();
    expect(reviewers.observe).not.toHaveBeenCalled();
  });

  it('caps input retries after three backoffs', async () => {
    const retryDelay = vi.fn(async () => true);
    const reviewContent = vi.fn(async () => ({
      pass: false,
      errorKind: 'local_error' as const,
    }));
    const reviewers = inputObservers();
    const rejected = await reviewInputText(
      makeTurnInput(makeEventWriter()),
      'question',
      { reviewContent, retryDelay },
      ...reviewers.observers,
    );
    expect(rejected).toBe(true);
    expect(reviewContent).toHaveBeenCalledTimes(4);
    expect(retryDelay).toHaveBeenCalledTimes(3);
  });
});

describe('output content review backoff and exhausted failures', () => {
  it('uses bounded exponential backoff and does not multiply transport-exhausted retries', async () => {
    const retryDelay = vi.fn(async (_delayMs: number) => {});
    const checkText = vi.fn(async () => ({
      pass: false,
      errorKind: 'local_error' as const,
    }));
    const inner = { pushRuntime: vi.fn(), appendEvents: vi.fn() };
    const writer = new LocalOutputSafetyEventWriter(inner, {
      checkText,
      chunkThreshold: 1,
      retryDelay,
    });
    await writer.pushRuntime(chunkMessage('draft'));
    expect(checkText).toHaveBeenCalledTimes(4);
    expect(retryDelay).toHaveBeenCalledTimes(3);
    const delays = retryDelay.mock.calls.map(([delayMs]) => delayMs);
    expect(delays[0]).toBeGreaterThanOrEqual(800);
    expect(delays[0]).toBeLessThanOrEqual(1_200);
    expect(delays[1]).toBeGreaterThanOrEqual(1_600);
    expect(delays[1]).toBeLessThanOrEqual(2_400);
    expect(delays[2]).toBeGreaterThanOrEqual(3_200);
    expect(delays[2]).toBeLessThanOrEqual(4_800);
    expect(writer.networkStopped).toBe(true);

    const noMultiplyDelay = vi.fn(async (_delayMs: number) => {});
    const exhaustedCheck = vi.fn(async () => ({
      pass: false,
      errorKind: 'local_error' as const,
      retryable: false,
    }));
    const exhaustedWriter = new LocalOutputSafetyEventWriter(
      { pushRuntime: vi.fn(), appendEvents: vi.fn() },
      { checkText: exhaustedCheck, chunkThreshold: 1, retryDelay: noMultiplyDelay },
    );
    await exhaustedWriter.pushRuntime(chunkMessage('draft'));
    expect(exhaustedCheck).toHaveBeenCalledOnce();
    expect(noMultiplyDelay).not.toHaveBeenCalled();
    expect(exhaustedWriter.networkStopped).toBe(true);
  });

  it('retracts an empty output-review stop as a network failure instead of a silent completed turn', async () => {
    const reviewContent = vi.fn(async () => ({
      pass: false,
      errorKind: 'local_error' as const,
    }));
    const eventWriter = makeEventWriter();
    const retryDelay = vi.fn(async () => {});
    const runner = new LocalAgentTurnRunner({
      reviewContent,
      outputSafetyRetryDelay: retryDelay,
      piRunner: {
        async runTurn(input) {
          await input.eventWriter.pushRuntime(finalMessage('unreviewed-output'));
        },
      },
    });
    const result = await runner.runTurn(makeTurnInput(eventWriter));
    expect(reviewContent).toHaveBeenCalledTimes(4);
    expect(retryDelay).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({
      retracted: true,
      networkStopped: false,
      retractionVariant: 'network',
      reconcile: { kind: 'output-recall', source: 'output-review', variant: 'network' },
    });
    expect(
      result.events
        .filter((event) => event.type === RuntimeEventType.SESSION_STATUS)
        .map((event) => event.payload?.status),
    ).toEqual([RuntimeEventStatus.COMPLETED]);
    expect(result.events.filter((event) => event.type === RuntimeEventType.STREAM_RESP)).toEqual(
      [],
    );
  });
});

describe('managed gateway review default routing', () => {
  it('routes managed turns to GatewayTurnRunner and leaves BYOK turns unreviewed', async () => {
    const reviewContent = vi.fn(async () => ({ pass: true, action: 'allow' as const }));
    const captured: {
      readonly contentReview: unknown;
    }[] = [];
    const runner = new LocalAgentTurnRunner({
      reviewContent,
      gatewayReviewEnabled: () => true,
      piRunner: {
        async runTurn(input) {
          captured.push({ contentReview: input.contentReview });
          await input.eventWriter.pushRuntime(finalMessage('answer'));
        },
      },
    });

    await runner.runTurn(
      makeTurnInput(makeEventWriter(), { contentReviewRequired: true, reviewUserInput: 'hello' }),
    );
    expect(reviewContent).not.toHaveBeenCalled();
    expect(captured[0]?.contentReview).toBeDefined();

    await runner.runTurn(
      makeTurnInput(makeEventWriter(), { contentReviewRequired: false, reviewUserInput: 'hello' }),
    );
    expect(reviewContent).not.toHaveBeenCalled();
    expect(captured[1]?.contentReview).toBeUndefined();
  });

  it('invokes gateway regeneration callbacks without client review calls', async () => {
    const reviewContent = vi.fn(async () => ({ pass: true, action: 'allow' as const }));
    const onOutputRecall = vi.fn(async () => {});
    const eventWriter = makeEventWriter();
    const captured: { readonly hasReviewResponse: boolean }[] = [];
    const runner = new LocalAgentTurnRunner({
      reviewContent,
      gatewayReviewEnabled: () => true,
      piRunner: {
        async runTurn(input) {
          const contentReview = input.contentReview;
          if (!contentReview) throw new Error('expected gateway content review options');
          captured.push({ hasReviewResponse: contentReview.reviewResponse !== undefined });
          await input.eventWriter.pushRuntime(chunkMessage('rejected draft', 'msg-rejected'));
          await contentReview.onRejected?.({
            kind: 'regenerate',
            assistantMessageId: 'msg-rejected',
            regenerations: 0,
          });
          await input.eventWriter.pushRuntime(finalMessage('accepted answer', 'msg-answer'));
        },
      },
    });
    const result = await runner.runTurn(
      makeTurnInput(eventWriter, {
        contentReviewRequired: true,
        userTypedTurn: true,
        onOutputRecall,
      }),
    );
    expect(reviewContent).not.toHaveBeenCalled();
    expect(captured[0]?.hasReviewResponse).toBe(false);
    expect(onOutputRecall).toHaveBeenCalledTimes(1);
    expect(onOutputRecall).toHaveBeenCalledWith({
      attempt: 1,
      messageIds: ['msg-rejected'],
      messagesOnly: true,
    });
    expect(result.retracted).toBe(false);
    expect(result.networkStopped).toBe(false);
    expect(result.approvedPartial?.content).toBe('accepted answer');
  });

  it('invokes gateway final recall callbacks without client review calls', async () => {
    const reviewContent = vi.fn(async () => ({ pass: true, action: 'allow' as const }));
    const onOutputRecall = vi.fn(async () => {});
    const eventWriter = makeEventWriter();
    const runner = new LocalAgentTurnRunner({
      reviewContent,
      gatewayReviewEnabled: () => true,
      piRunner: {
        async runTurn(input) {
          const contentReview = input.contentReview;
          if (!contentReview) throw new Error('expected gateway content review options');
          await input.eventWriter.pushRuntime(chunkMessage('rejected draft', 'msg-rejected'));
          await contentReview.onRejected?.({
            kind: 'regenerate',
            assistantMessageId: 'msg-rejected',
            regenerations: 0,
          });
          await input.eventWriter.pushRuntime(chunkMessage('final draft', 'msg-final'));
          await contentReview.onRejected?.({
            kind: 'exhausted',
            assistantMessageId: 'msg-final',
            regenerations: 1,
          });
          return {
            contentReview: {
              kind: 'exhausted' as const,
              assistantMessageId: 'msg-final',
              regenerations: 1,
            },
          };
        },
      },
    });
    const result = await runner.runTurn(
      makeTurnInput(eventWriter, {
        contentReviewRequired: true,
        userTypedTurn: true,
        onOutputRecall,
      }),
    );
    expect(reviewContent).not.toHaveBeenCalled();
    expect(onOutputRecall).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      retracted: true,
      networkStopped: false,
      retractionVariant: 'content',
      reconcile: { kind: 'output-recall', source: 'output-review', variant: 'content' },
    });
    expect(
      result.events
        .filter((event) => event.type === RuntimeEventType.SESSION_STATUS)
        .map((event) => event.payload?.status),
    ).toEqual([RuntimeEventStatus.COMPLETED]);
  });

  it('keeps client-side review when the gateway switch explicitly opts out', async () => {
    const reviewContent = vi.fn(async () => ({ pass: true, action: 'allow' as const }));
    const runner = new LocalAgentTurnRunner({
      reviewContent,
      gatewayReviewEnabled: () => false,
      piRunner: {
        async runTurn(input) {
          await input.eventWriter.pushRuntime(finalMessage('answer'));
        },
      },
    });
    const eventWriter = makeEventWriter();
    await runner.runTurn(
      makeTurnInput(eventWriter, { contentReviewRequired: true, reviewUserInput: 'hello' }),
    );
    expect(reviewContent).toHaveBeenCalled();
    expect(reviewContent.mock.calls.map(([, scene]) => scene)).toEqual([
      SAFETY_SCENE.UserInput,
      SAFETY_SCENE.MessageOutput,
    ]);
  });
});
