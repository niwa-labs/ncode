import * as acp from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';

import { createSessionPermissionModeRegistry } from '@mavis/local-runtime-v2';
import {
  SessionActivityItemKind,
  SessionActivityState,
  type GetSessionActivityResp,
} from '@mavis/local-runtime-v2/cli-service';

import { createTuiAcpAgent } from '../../src/acp/agent.js';
import { TuiAcpPromptContinuation } from '../../src/acp/prompt-continuation.js';
import type { TuiAcpRuntime } from '../../src/acp/runtime.js';
import type { TuiStreamEvent } from '../../src/runtime/stream-events.js';
import type { TuiRuntimeEvent } from '../../src/types/runtime-events.js';

function createSettleRuntime(options: {
  readonly getSessionActivity?: (sessionId: string) => Promise<GetSessionActivityResp>;
  readonly watchSessionTurn?: (
    sessionId: string,
    turnId: string,
    signal: AbortSignal,
  ) => AsyncGenerator<TuiStreamEvent>;
} = {}) {
  const queuedEvents: TuiRuntimeEvent[] = [];
  let deliverEvent: ((event: TuiRuntimeEvent | undefined) => void) | undefined;
  const registry = createSessionPermissionModeRegistry();

  const nextEvent = (signal: AbortSignal): Promise<TuiRuntimeEvent | undefined> => {
    const queued = queuedEvents.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => {
      deliverEvent = resolve;
      signal.addEventListener('abort', () => resolve(undefined), { once: true });
    });
  };

  const abortSession = vi.fn(async () => true);
  const watchSessionTurn = vi.fn(
    options.watchSessionTurn ??
      (async function* () {
        yield { type: 'delta', content: 'background reply' } as const;
        yield { type: 'session-status', status: 'finished' } as const;
        yield { type: 'done' } as const;
      }),
  );

  const runtime = {
    newSessionId: vi.fn(() => 'session-1'),
    createSession: vi.fn(
      async ({ workspaceDir, sessionId }: { workspaceDir: string; sessionId?: string }) => ({
        sessionId: sessionId ?? 'session-1',
        workspaceDir,
      }),
    ),
    getSession: vi.fn(async (sessionId: string) => ({
      sessionId,
      workspaceDir: '/workspace',
    })),
    deleteSession: vi.fn(async () => undefined),
    listSessionPage: vi.fn(async () => ({ sessions: [], hasMore: false })),
    listMessagePage: vi.fn(async () => ({ messages: [], hasMore: false })),
    configureSessionMcpServers: vi.fn(async () => undefined),
    clearSessionMcpServers: vi.fn(async () => undefined),
    getAccountStatus: vi.fn(async () => ({ status: 'ready' as const, warnings: [] })),
    getPermissionMode: vi.fn(async () => 'default' as const),
    setPermissionMode: vi.fn(async (mode: 'default' | 'auto' | 'bypassPermissions') => mode),
    bindSessionPermissionMode: vi.fn(
      async (
        sessionId: string,
        mode: 'default' | 'auto' | 'bypassPermissions',
        origin:
          | 'new-explicit'
          | 'new-default'
          | 'load-explicit'
          | 'load-default'
          | 'set-config'
          | 'inherited',
      ) => registry.bind(sessionId, mode, origin),
    ),
    setSessionPermissionMode: vi.fn(
      async (sessionId: string, mode: 'default' | 'auto' | 'bypassPermissions') =>
        registry.set(sessionId, mode),
    ),
    getSessionPermissionMode: vi.fn(async (sessionId: string) => registry.get(sessionId)?.mode),
    listModels: vi.fn(async () => []),
    selectModel: vi.fn(async () => true),
    selectSessionModel: vi.fn(async () => true),
    listSkills: vi.fn(async () => ({})),
    listMcpServers: vi.fn(async () => []),
    getSessionUsage: vi.fn(async () => ({})),
    getContextSnapshot: vi.fn(async () => ({ status: 'empty' as const })),
    requestCompaction: vi.fn(async () => ({ success: true })),
    getPlanModeCapabilities: vi.fn(async () => ({ entryEnabled: true })),
    getPendingQuestionnaire: vi.fn(async () => undefined),
    getLatestPlanReview: vi.fn(async () => undefined),
    listPendingPermissions: vi.fn(async () => []),
    replyPermission: vi.fn(async () => true),
    replyQuestionnaire: vi.fn(async () => true),
    dismissQuestionnaire: vi.fn(async () => true),
    listQueueMessages: vi.fn(async () => ({ items: [] })),
    enqueueMessage: vi.fn(async () => ({ queued: true })),
    updateQueuedMessageContent: vi.fn(async () => undefined),
    deleteQueuedMessage: vi.fn(async () => undefined),
    steerQueuedMessage: vi.fn(async () => undefined),
    steer: vi.fn(async () => ({ turnId: 'turn-1', mode: 'steered' as const })),
    isGoalEnabled: vi.fn(() => false),
    getGoal: vi.fn(async () => undefined),
    createGoal: vi.fn(async () => undefined),
    patchGoal: vi.fn(async () => undefined),
    clearGoal: vi.fn(async () => false),
    getDelegationSnapshot: vi.fn(async () => ({
      schemaVersion: 1 as const,
      rootSessionId: 'session-1',
      members: [],
    })),
    stopDelegation: vi.fn(async () => undefined),
    getSessionForkOptions: vi.fn(async () => ({
      canFork: false,
      worktreeVisible: false,
      worktreeEligible: false,
    })),
    forkSession: vi.fn(async () => ({
      session: { sessionId: 'session-fork', workspaceDir: '/workspace' },
    })),
    sendMessage: vi.fn(async function* (req: { id: string; turnId?: string }) {
      registry.lock(req.id);
      yield { type: 'delta', content: 'initial reply' } as const;
      yield { type: 'session-status', status: 'finished', turnId: req.turnId } as const;
      yield { type: 'done' } as const;
    }),
    abortSession,
    watchEvents: vi.fn((signal: AbortSignal) =>
      (async function* () {
        while (!signal.aborted) {
          const event = await nextEvent(signal);
          if (!event) return;
          yield event;
        }
      })(),
    ),
    watchSessionTurn,
    ...(options.getSessionActivity
      ? { getSessionActivity: vi.fn(options.getSessionActivity) }
      : {}),
  };

  return {
    runtime: runtime as unknown as TuiAcpRuntime,
    abortSession,
    watchSessionTurn,
    getSessionActivity: (runtime as { getSessionActivity?: ReturnType<typeof vi.fn> })
      .getSessionActivity,
    emitEvent(event: TuiRuntimeEvent) {
      const deliver = deliverEvent;
      deliverEvent = undefined;
      if (deliver) deliver(event);
      else queuedEvents.push(event);
    },
  };
}

describe('TuiAcpPromptContinuation settle helpers', () => {
  it('tracks open questionnaires and wakes waitForEvent even when settled without prior turn map', async () => {
    const continuation = new TuiAcpPromptContinuation('session-1', 'turn-1');
    expect(continuation.hasOpenQuestionnaire()).toBe(false);

    continuation.observe({
      type: 'questionnaire.ask',
      sessionId: 'session-1',
      timestampMs: 1_000,
      request: {
        id: 'q-1',
        mode: 'question',
        questions: [],
      } as never,
    });
    expect(continuation.hasOpenQuestionnaire()).toBe(true);

    const controller = new AbortController();
    const waited = continuation.waitForEvent(controller.signal, 5_000);
    continuation.settleQuestionnaire('q-1', false);
    await waited;
    expect(continuation.hasOpenQuestionnaire()).toBe(false);

    // Settling an unknown requestId must still wake waitForEvent.
    const waited2 = continuation.waitForEvent(controller.signal, 5_000);
    continuation.settleQuestionnaire('q-unknown', false);
    await waited2;
  });

  it('takeStartedTurn skips already-followed turns and consumes new ones in order', () => {
    const continuation = new TuiAcpPromptContinuation('session-1', 'turn-1');
    continuation.observe({
      type: 'session.start',
      sessionId: 'session-1',
      turnId: 'turn-2',
      timestampMs: 1_000,
    });
    continuation.observe({
      type: 'session.start',
      sessionId: 'session-1',
      turnId: 'turn-3',
      timestampMs: 1_100,
    });

    expect(continuation.takeStartedTurn(new Set(['turn-1', 'turn-2']))).toBe('turn-3');
    expect(continuation.takeStartedTurn(new Set(['turn-1']))).toBe('turn-2');
    expect(continuation.takeStartedTurn(new Set(['turn-1', 'turn-2', 'turn-3']))).toBeUndefined();
  });
});

describe('ACP end_turn settle catch-up loop', () => {
  it('waits for background work and follows the newly started delivery turn before end_turn', async () => {
    let polls = 0;
    const harness = createSettleRuntime({
      getSessionActivity: async () => {
        polls += 1;
        if (polls === 1) {
          return {
            state: SessionActivityState.Running,
            items: [
              {
                kind: SessionActivityItemKind.BackgroundTask,
                sessionId: 'session-1',
                refId: 'bg-1',
                status: 'running',
                detail: 'bash:background',
              },
            ],
          };
        }
        if (polls === 2) {
          return {
            state: SessionActivityState.Running,
            items: [
              {
                kind: SessionActivityItemKind.Turn,
                sessionId: 'session-1',
                refId: 'turn-delivery-2',
                status: 'turn',
              },
            ],
          };
        }
        return { state: SessionActivityState.Idle, items: [] };
      },
    });

    const updates: acp.SessionNotification[] = [];
    const agent = createTuiAcpAgent({
      runtime: harness.runtime,
      version: '1.0.0',
      createTurnId: () => 'turn-1',
      settle: { maxWaitMs: 5_000, pollMs: 15 },
    });
    const client = acp
      .client({ name: 'test' })
      .onNotification(acp.methods.client.session.update, ({ params }) => updates.push(params));

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      const response = await connection.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'run bg work' }],
      });

      expect(response.stopReason).toBe('end_turn');
      expect(harness.watchSessionTurn).toHaveBeenCalledWith(
        created.sessionId,
        'turn-delivery-2',
        expect.anything(),
      );
      const texts = updates
        .filter((u) => u.update.sessionUpdate === 'agent_message_chunk')
        .map((u) =>
          u.update.sessionUpdate === 'agent_message_chunk' && u.update.content.type === 'text'
            ? u.update.content.text
            : '',
        );
      expect(texts).toContain('initial reply');
      expect(texts).toContain('background reply');
    });
  });

  it('waits for self_reminder within deadline, but returns end_turn for distant self_reminder or regular cron', async () => {
    let selfReminderPolls = 0;
    const harness = createSettleRuntime({
      getSessionActivity: async () => {
        selfReminderPolls += 1;
        if (selfReminderPolls === 1) {
          return {
            state: SessionActivityState.Scheduled,
            items: [
              {
                kind: SessionActivityItemKind.CronSchedule,
                sessionId: 'session-1',
                refId: `self-${'b'.repeat(32)}`,
                detail: 'self_reminder',
                atMs: Date.now() + 50,
              },
            ],
          };
        }
        return {
          state: SessionActivityState.Scheduled,
          items: [
            {
              kind: SessionActivityItemKind.CronSchedule,
              sessionId: 'session-1',
              refId: 'cron-nightly',
              detail: 'cron',
              atMs: Date.now() + 10,
            },
          ],
        };
      },
    });

    const agent = createTuiAcpAgent({
      runtime: harness.runtime,
      version: '1.0.0',
      createTurnId: () => 'turn-1',
      settle: { maxWaitMs: 5_000, pollMs: 15 },
    });
    const client = acp.client({ name: 'test' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      const response = await connection.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'remind me soon' }],
      });
      expect(response.stopReason).toBe('end_turn');
      expect(selfReminderPolls).toBe(2);
    });
  });

  it('does not wait on PausedQueue, but does wait on WaitingForUser Permission/Questionnaire', async () => {
    let polls = 0;
    const harness = createSettleRuntime({
      getSessionActivity: async () => {
        polls += 1;
        if (polls === 1) {
          return {
            state: SessionActivityState.WaitingForUser,
            items: [
              {
                kind: SessionActivityItemKind.Permission,
                sessionId: 'child-1',
                refId: 'perm-1',
              },
            ],
          };
        }
        return {
          state: SessionActivityState.WaitingForUser,
          items: [
            {
              kind: SessionActivityItemKind.PausedQueue,
              sessionId: 'session-1',
              refId: 'turn-0',
              status: 'turn-aborted',
              detail: '1',
            },
          ],
        };
      },
    });

    const agent = createTuiAcpAgent({
      runtime: harness.runtime,
      version: '1.0.0',
      createTurnId: () => 'turn-1',
      settle: { maxWaitMs: 5_000, pollMs: 15 },
    });
    const client = acp.client({ name: 'test' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      const response = await connection.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'check waiting' }],
      });
      expect(response.stopReason).toBe('end_turn');
      expect(polls).toBe(2);
    });
  });

  it('aborts a followed background turn and returns cancelled on session/cancel', async () => {
    let turnStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      turnStarted = resolve;
    });
    const harness = createSettleRuntime({
      getSessionActivity: async () => ({
        state: SessionActivityState.Running,
        items: [
          {
            kind: SessionActivityItemKind.Turn,
            sessionId: 'session-1',
            refId: 'turn-bg-2',
            status: 'turn',
          },
        ],
      }),
      async *watchSessionTurn(_sessionId, _turnId, signal) {
        turnStarted();
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
        yield { type: 'session-status', status: 'aborted' } as const;
      },
    });

    const agent = createTuiAcpAgent({
      runtime: harness.runtime,
      version: '1.0.0',
      createTurnId: () => 'turn-1',
      settle: { maxWaitMs: 5_000, pollMs: 15 },
    });
    const client = acp.client({ name: 'test' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      const promptPromise = connection.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'cancel me while settling' }],
      });
      await startedPromise;
      await connection.notify(acp.methods.agent.session.cancel, {
        sessionId: created.sessionId,
      });
      const response = await promptPromise;
      expect(response.stopReason).toBe('cancelled');
      expect(harness.abortSession).toHaveBeenCalledWith({
        id: created.sessionId,
        turnId: 'turn-bg-2',
      });
    });
  });

  it('fails open to end_turn if getSessionActivity throws or returns undefined on first read', async () => {
    const harness = createSettleRuntime({
      getSessionActivity: async () => {
        throw new Error('unsupported');
      },
    });

    const agent = createTuiAcpAgent({
      runtime: harness.runtime,
      version: '1.0.0',
      createTurnId: () => 'turn-1',
      settle: { maxWaitMs: 5_000, pollMs: 15 },
    });
    const client = acp.client({ name: 'test' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      const response = await connection.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'fail open' }],
      });
      expect(response.stopReason).toBe('end_turn');
      expect(harness.getSessionActivity).toHaveBeenCalledTimes(1);
    });

    const undefinedHarness = createSettleRuntime({
      getSessionActivity: async () => undefined as never,
    });
    const undefinedAgent = createTuiAcpAgent({
      runtime: undefinedHarness.runtime,
      version: '1.0.0',
      createTurnId: () => 'turn-2',
      settle: { maxWaitMs: 5_000, pollMs: 15 },
    });
    await acp.client({ name: 'test' }).connectWith(undefinedAgent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      const response = await connection.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'fail open on undefined' }],
      });
      expect(response.stopReason).toBe('end_turn');
      expect(undefinedHarness.getSessionActivity).toHaveBeenCalledTimes(1);
    });
  });
});
