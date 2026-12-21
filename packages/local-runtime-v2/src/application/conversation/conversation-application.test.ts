import { describe, expect, it, vi } from 'vitest';

import { ConversationApplication } from './conversation-application.js';

function createAbortHarness(options: {
  activeTurn?: {
    readonly turnId: string;
    readonly busyReason: 'turn' | 'compaction';
    readonly locallyOwned: boolean;
    readonly ownedByOtherRuntime?: true;
  };
  abortResult?:
    | { readonly status: 'aborted'; readonly turnId: string }
    | { readonly status: 'released'; readonly turnId: string }
    | { readonly status: 'not-running' }
    | { readonly status: 'turn-mismatch' }
    | { readonly status: 'abort-timeout'; readonly turnId: string };
}) {
  const abort = vi.fn(async () => options.abortResult ?? { status: 'not-running' as const });
  const pauseActiveForAbort = vi.fn(async () => undefined);
  const app = new ConversationApplication({
    sessionReader: {
      find: vi.fn(async () => ({
        sessionId: 'sess-1',
        agentName: 'mavis',
        status: 'started' as const,
      })),
    },
    turn: { abort },
    threadGoal: { pauseActiveForAbort },
    turnInspection: {
      activeTurnId: vi.fn(() => undefined),
      activeTurn: vi.fn(async () => options.activeTurn),
    },
  } as never);
  return { app, abort, pauseActiveForAbort };
}

describe('ConversationApplication.abortSession', () => {
  it('rejects an explicit stop with 409 local_session_busy when another Ncode process owns the Turn', async () => {
    const { app, abort, pauseActiveForAbort } = createAbortHarness({
      activeTurn: {
        turnId: 'turn-foreign',
        busyReason: 'turn',
        locallyOwned: false,
        ownedByOtherRuntime: true,
      },
    });

    await expect(
      app.abortSession({} as never, { id: 'sess-1', reason: 'user_stop' }),
    ).rejects.toMatchObject({
      status: 409,
      key: 'local_session_busy',
      message: 'Session is running in another Ncode process. Stop it from that process.',
    });
    expect(abort).not.toHaveBeenCalled();
    expect(pauseActiveForAbort).not.toHaveBeenCalled();
  });

  it('treats session_leave as a no-op when another Ncode process owns the Turn', async () => {
    const { app, abort, pauseActiveForAbort } = createAbortHarness({
      activeTurn: {
        turnId: 'turn-foreign',
        busyReason: 'turn',
        locallyOwned: false,
        ownedByOtherRuntime: true,
      },
    });

    await expect(
      app.abortSession({} as never, { id: 'sess-1', reason: 'session_leave' }),
    ).resolves.toEqual({ success: true });
    expect(abort).not.toHaveBeenCalled();
    expect(pauseActiveForAbort).not.toHaveBeenCalled();
  });

  it('preserves Ncode busyReason compaction-stop semantics for local Sessions', async () => {
    const { app, abort, pauseActiveForAbort } = createAbortHarness({
      activeTurn: {
        turnId: 'turn-local',
        busyReason: 'turn',
        locallyOwned: true,
      },
      abortResult: { status: 'turn-mismatch' },
    });

    await expect(
      app.abortSession({} as never, {
        id: 'sess-1',
        reason: 'user_stop',
        busyReason: 'compaction',
      }),
    ).resolves.toEqual({ success: true });
    expect(abort).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      busyReason: 'compaction',
      reason: 'user_stop',
    });
    expect(pauseActiveForAbort).not.toHaveBeenCalled();
  });
});

describe('ConversationApplication.requestCompaction', () => {
  it('rejects manual compaction for peek_btw_session at admission while admitting ordinary and Desktop Peek sessions', async () => {
    const requestCompaction = vi.fn(async () => ({
      accepted: true as const,
      outcome: {
        status: 'completed' as const,
        compactionId: 'cmp-1',
        messagesBefore: 10,
        messagesAfter: 4,
        tokensBefore: 1000,
        tokensAfter: 400,
      },
    }));
    const sessions = new Map([
      [
        'btw-1',
        {
          sessionId: 'btw-1',
          agentName: 'mavis',
          status: 'idle' as const,
          sessionKind: 'peek',
          purpose: 'peek_btw_session',
        },
      ],
      [
        'peek-1',
        {
          sessionId: 'peek-1',
          agentName: 'mavis',
          status: 'idle' as const,
          sessionKind: 'peek',
          purpose: 'peek_one_shot',
        },
      ],
      [
        'main-1',
        {
          sessionId: 'main-1',
          agentName: 'mavis',
          status: 'idle' as const,
          sessionKind: 'conversation',
          purpose: 'ordinary',
        },
      ],
    ]);
    const app = new ConversationApplication({
      sessionReader: { find: vi.fn(async (id: string) => sessions.get(id)) },
      turn: { requestCompaction },
    } as never);

    await expect(
      app.requestCompaction({} as never, { id: 'btw-1', name: 'mavis' }),
    ).rejects.toMatchObject({
      status: 400,
      key: 'BTW_SIDE_SESSION_READ_ONLY',
    });
    expect(requestCompaction).not.toHaveBeenCalled();

    await expect(
      app.requestCompaction({} as never, { id: 'peek-1', name: 'mavis' }),
    ).resolves.toMatchObject({ success: true, sessionId: 'peek-1' });
    await expect(
      app.requestCompaction({} as never, { id: 'main-1', name: 'mavis' }),
    ).resolves.toMatchObject({ success: true, sessionId: 'main-1' });
    expect(requestCompaction).toHaveBeenCalledTimes(2);
  });
});
