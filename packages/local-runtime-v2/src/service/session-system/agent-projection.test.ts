import { describe, expect, it, vi } from 'vitest';
import { RuntimeEventType } from '@mavis/agent-core/protocol';
import { RespDataType } from '@mavis/agent-core/protocol/agent-message';
import { createSessionSystemAgentProjection } from './agent-projection.js';

function setup() {
  const upsert = vi.fn(async (_input: { message: Record<string, unknown> }) => undefined);
  const handle = vi.fn(async () => undefined);
  const projection = createSessionSystemAgentProjection({
    messages: { upsert },
    stream: { write: vi.fn() },
    compactionFacts: { handle },
    nowMs: () => 100,
  } as never);
  const context = {
    sessionId: 'short-session',
    turnId: 'manual-compact',
    turnSequence: 1,
    agentName: 'mavis',
  } as never;
  const base = { context, attemptId: 'attempt-1' };
  const completed = {
    ...base,
    status: 'completed' as const,
    compactionId: 'checkpoint-1',
    messagesBefore: 6,
    messagesAfter: 2,
    tokensBefore: 152,
    tokensAfter: 23,
  };
  return { upsert, handle, projection, base, completed };
}

describe('compaction display completion', () => {
  it('settles the saved running row after a unified checkpoint commits', async () => {
    const { projection, upsert, handle, base, completed } = setup();
    await projection.compactionObserver.observe({ ...base, status: 'started', reason: 'manual' });
    await projection.compactionObserver.observe({
      ...completed,
      stepsBefore: 24,
      stepsAfter: 4,
      summaryTokens: 4_500,
      durationMs: 42_000,
    });
    expect(upsert.mock.calls.map(([input]) => input.message.kind)).toEqual([
      'compaction_start',
      'compaction',
    ]);
    expect(upsert.mock.calls[1]?.[0]).toMatchObject({
      message: {
        msg_id: 'compaction-attempt-1',
        kind: 'compaction',
        metadata: {
          tokensBefore: 152,
          tokensAfter: 23,
          stepsBefore: 24,
          stepsAfter: 4,
          summaryTokens: 4_500,
          durationMs: 42_000,
        },
      },
    });
    expect(handle).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'completed',
        stepsBefore: 24,
        stepsAfter: 4,
        summaryTokens: 4_500,
        durationMs: 42_000,
      }),
    );
  });

  it('preserves the richer display fact already written by legacy committed-history completion', async () => {
    const { projection, upsert, base, completed } = setup();
    await projection.compactionObserver.observe({ ...base, status: 'started', reason: 'manual' });
    await projection.compactionLifecycle.completeCommittedHistory({
      ...base,
      operationId: 'operation',
      committedRevision: 'revision',
      metadata: { preserved: true },
    });
    await projection.compactionObserver.observe(completed);
    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert.mock.calls[1]?.[0]).toMatchObject({
      message: {
        committedRevision: 'revision',
        operationId: 'operation',
        metadata: { preserved: true },
      },
    });
  });
});

describe('messages-rewound frames', () => {
  function rewindSetup() {
    const write = vi.fn();
    const handle = vi.fn(async () => undefined);
    const rewind = vi.fn(async () => undefined);
    const projection = createSessionSystemAgentProjection({
      messages: {
        upsert: vi.fn(async () => undefined),
        listTurn: vi.fn(async () => [
          { role: 'user', msg_id: 'user-1' },
          { role: 'assistant', msg_id: 'assistant-1' },
        ]),
        rewind,
      },
      stream: { write },
      conversationFacts: { handle },
      nowMs: () => 100,
    } as never);
    const context = { sessionId: 's1', turnId: 't1', turnSequence: 1, agentName: 'mavis' } as never;
    return { projection, write, handle, rewind, context };
  }

  it.each(['content', 'network', 'auth'] as const)(
    'carries the %s review variant when a turn is withdrawn',
    async (variant) => {
      const { projection, write, handle, context } = rewindSetup();

      await projection.messages.projectHistoryCommitted({
        context,
        change: { operation: { kind: 'output-recall', variant } },
      });

      expect(write).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'messages-rewound',
          data: { messageIds: ['user-1', 'assistant-1'], variant },
        }),
      );
      expect(handle).toHaveBeenCalledWith(expect.objectContaining({ kind: 'turn-retracted', variant }));
    },
  );

  it('reports content when the recall names no variant', async () => {
    const { projection, write, context } = rewindSetup();

    await projection.messages.projectHistoryCommitted({
      context,
      change: { operation: { kind: 'output-recall' } },
    });

    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ variant: 'content' }) }),
    );
  });

  it.each([
    ['a retry follows', true, { messageIds: ['assistant-1'], messagesOnly: true }],
    ['the turn is withdrawn', undefined, { messageIds: ['assistant-1'] }],
  ])('marks a recalled attempt messages-only only when %s', async (_name, replacedByRetry, data) => {
    const { projection, write, rewind } = rewindSetup();

    await projection.attemptRecall.recallAssistantAttempt({
      sessionId: 's1',
      turnId: 't1',
      attempt: 1,
      messageIds: [],
      ...(replacedByRetry ? { replacedByRetry } : {}),
    });

    // The rewind covers the turn's assistant messages on both paths.
    expect(rewind).toHaveBeenCalledWith({ sessionId: 's1', messageIds: ['assistant-1'] });
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ kind: 'messages-rewound', data }));
  });
});

describe('PTC mid-execution display persistence', () => {
  it('persists PTC tool call chunks as display rows and ignores non-PTC chunks', async () => {
    const upsert = vi.fn(async () => undefined);
    const get = vi.fn(async () => undefined);
    const projection = createSessionSystemAgentProjection({
      messages: { upsert, get, listTurn: vi.fn(async () => []), rewind: vi.fn() },
      stream: { write: vi.fn() },
      conversationFacts: { handle: vi.fn(async () => undefined) },
      nowMs: () => 100,
    } as never);
    const context = { sessionId: 's1', turnId: 't1', turnSequence: 1 };

    await projection.messages.projectRuntimeEvent({
      context,
      event: {
        type: RuntimeEventType.STREAM_RESP,
        payload: {
          stream_resp: JSON.stringify({
            type: RespDataType.AgentMessageChunk,
            agent_message_chunk: {
              msg_id: 'msg-ptc-1',
              tool_calls: [
                {
                  tool_call_id: 'call-outer',
                  tool_name: 'run_code',
                  tool_call_status: 1,
                },
                {
                  tool_call_id: 'call-child',
                  tool_name: 'bash',
                  parent_tool_call_id: 'call-outer',
                  tool_call_status: 2,
                },
              ],
            },
          }),
        },
      } as never,
    });

    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's1',
        turnId: 't1',
        message: expect.objectContaining({
          msg_id: 'msg-ptc-1',
          tool_calls: expect.arrayContaining([
            expect.objectContaining({ tool_call_id: 'call-outer', tool_name: 'run_code' }),
            expect.objectContaining({
              tool_call_id: 'call-child',
              parent_tool_call_id: 'call-outer',
            }),
          ]),
        }),
      }),
      undefined,
    );

    upsert.mockClear();
    await projection.messages.projectRuntimeEvent({
      context,
      event: {
        type: RuntimeEventType.STREAM_RESP,
        payload: {
          stream_resp: JSON.stringify({
            type: RespDataType.AgentMessageChunk,
            agent_message_chunk: {
              msg_id: 'msg-plain-1',
              tool_calls: [
                {
                  tool_call_id: 'call-read',
                  tool_name: 'read',
                  tool_call_status: 1,
                },
              ],
            },
          }),
        },
      } as never,
    });
    expect(upsert).not.toHaveBeenCalled();
  });
});
