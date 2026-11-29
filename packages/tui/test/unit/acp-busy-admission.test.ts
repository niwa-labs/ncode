import * as acp from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';

import { createSessionPermissionModeRegistry } from '@mavis/local-runtime-v2';

import { createTuiAcpAgent } from '../../src/acp/agent.js';
import type { TuiAcpRuntime } from '../../src/acp/runtime.js';
import { TuiFailure } from '../../src/failure.js';
import type { TuiActiveRunSnapshot, TuiSession } from '../../src/runtime/port.js';
import type { TuiStreamEvent } from '../../src/runtime/stream-events.js';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness(overrides: {
  getActiveRun?: (sessionId: string) => Promise<TuiActiveRunSnapshot>;
  sendMessage?: (input: unknown) => AsyncGenerator<TuiStreamEvent>;
  watchSessionTurn?: (
    sessionId: string,
    turnId: string,
    signal?: AbortSignal,
  ) => AsyncGenerator<TuiStreamEvent>;
  steer?: (input: unknown) => Promise<{ turnId: string; mode: 'steered' | 'duplicate' }>;
  abortSession?: (input: { id: string; turnId?: string }) => Promise<{ success: boolean }>;
} = {}) {
  const permissionRegistry = createSessionPermissionModeRegistry();
  const persisted = new Map<string, TuiSession>();
  let idCounter = 0;

  const newSessionId = vi.fn(() => {
    idCounter += 1;
    return `mvs_${String(idCounter).padStart(32, '0')}`;
  });
  const createSession = vi.fn(
    async ({ workspaceDir, sessionId }: { workspaceDir: string; sessionId?: string }) => {
      const id = sessionId ?? newSessionId();
      const session: TuiSession = { sessionId: id, workspaceDir };
      persisted.set(id, session);
      return session;
    },
  );
  const getSession = vi.fn(async (sessionId: string) => {
    const found = persisted.get(sessionId);
    if (!found) throw new Error(`Session not found: ${sessionId}`);
    return found;
  });
  const sendMessage = vi.fn(
    overrides.sendMessage ??
      (async function* () {
        yield { type: 'delta', role: 'assistant', content: 'ok' } as const;
        yield { type: 'done' } as const;
      }),
  );
  const watchSessionTurn = vi.fn(
    overrides.watchSessionTurn ??
      (async function* () {
        yield { type: 'done' } as const;
      }),
  );
  const getActiveRun = vi.fn(
    overrides.getActiveRun ??
      (async (sessionId: string): Promise<TuiActiveRunSnapshot> => ({
        schemaVersion: 1,
        sessionId,
        state: 'idle',
        actions: { steer: false },
      })),
  );
  const steer = vi.fn(
    overrides.steer ?? (async () => ({ turnId: 'turn-1', mode: 'steered' as const })),
  );
  const abortSession = vi.fn(overrides.abortSession ?? (async () => ({ success: true })));

  const runtime = {
    newSessionId,
    createSession,
    getSession,
    deleteSession: vi.fn(async (id: string) => {
      persisted.delete(id);
    }),
    configureSessionMcpServers: vi.fn(async () => undefined),
    clearSessionMcpServers: vi.fn(async () => undefined),
    listSessionPage: vi.fn(async () => ({ sessions: [...persisted.values()], hasMore: false })),
    listMessagePage: vi.fn(async () => ({ messages: [], hasMore: false })),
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
      ) => permissionRegistry.bind(sessionId, mode, origin),
    ),
    setSessionPermissionMode: vi.fn(
      async (sessionId: string, mode: 'default' | 'auto' | 'bypassPermissions') =>
        permissionRegistry.set(sessionId, mode),
    ),
    getSessionPermissionMode: vi.fn(
      async (sessionId: string) => permissionRegistry.get(sessionId)?.mode,
    ),
    listModels: vi.fn(async () => []),
    selectModel: vi.fn(async () => true),
    selectSessionModel: vi.fn(async () => true),
    listSkills: vi.fn(async () => ({})),
    listMcpServers: vi.fn(async () => []),
    getContextSnapshot: vi.fn(async () => ({ status: 'empty' as const })),
    getInstructionSources: vi.fn(async () => []),
    getRuntimeDiagnostics: vi.fn(async () => ({ status: 'ok' })),
    getSessionUsage: vi.fn(async () => ({})),
    getPlanModeCapabilities: vi.fn(async () => ({ entryEnabled: true })),
    getLatestPlanReview: vi.fn(async () => undefined),
    getActiveRun,
    sendMessage,
    watchSessionTurn,
    abortSession,
    steer,
    listQueuedMessages: vi.fn(async () => []),
    enqueueMessage: vi.fn(async () => ({ queued: true })),
    updateQueuedMessageContent: vi.fn(async () => undefined),
    deleteQueuedMessage: vi.fn(async () => undefined),
    steerQueuedMessage: vi.fn(async () => ({ turnId: 'turn-1', mode: 'steered' as const })),
    isGoalEnabled: vi.fn(() => false),
    getGoal: vi.fn(async () => undefined),
    createGoal: vi.fn(async () => undefined),
    patchGoal: vi.fn(async () => undefined),
    clearGoal: vi.fn(async () => ({ cleared: false })),
    getDelegationSnapshot: vi.fn(async (rootSessionId: string) => ({
      schemaVersion: 1 as const,
      rootSessionId,
      members: [],
    })),
    stopDelegation: vi.fn(async (rootSessionId: string) => ({
      schemaVersion: 1 as const,
      rootSessionId,
      rootStopped: true,
      stoppedSessionIds: [],
      activeSessionIds: [],
      failedSessionIds: [],
    })),
    getSessionForkOptions: vi.fn(async () => ({ canFork: false })),
    forkSession: vi.fn(async () => {
      throw new Error('not used');
    }),
    watchEvents: vi.fn(async function* () {
      yield* [];
      await new Promise(() => undefined);
    }),
    replyPermission: vi.fn(async () => ({ success: true })),
    replyQuestionnaire: vi.fn(async () => ({ success: true })),
    cancelQuestionnaire: vi.fn(async () => ({ success: true })),
    getPendingQuestionnaire: vi.fn(async () => undefined),
    listPendingPermissions: vi.fn(async () => []),
  } as unknown as TuiAcpRuntime;

  return { runtime, sendMessage, watchSessionTurn, getActiveRun, steer, abortSession };
}

describe('ACP busy session admission wait, single retry, and steer refusal', () => {
  it('waits pre-send for a settling previous prompt turn before sending the next prompt', async () => {
    let settled = false;
    const settleWatch = createDeferred<void>();
    let turnCounter = 0;

    const { runtime, sendMessage, watchSessionTurn } = createHarness({
      getActiveRun: async (sessionId) =>
        settled
          ? { schemaVersion: 1, sessionId, state: 'idle', actions: { steer: false } }
          : {
              schemaVersion: 1,
              sessionId,
              state: 'running',
              turnId: 'turn-1',
              actions: { steer: true },
            },
      async *watchSessionTurn() {
        await settleWatch.promise;
        settled = true;
        yield { type: 'done' } as const;
      },
    });

    const agent = createTuiAcpAgent({
      runtime,
      version: '1.0.0',
      createTurnId: () => `turn-${++turnCounter}`,
      promptAdmission: { maxWaitMs: 5_000, pollIntervalMs: 5, maxPollIntervalMs: 20 },
    });
    const client = acp.client({ name: 'test-client' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });

      // First prompt completes and records lastPromptTurnIds = { turn-1 }.
      const first = await connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'first' }],
      });
      expect(first.stopReason).toBe('end_turn');
      expect(sendMessage).toHaveBeenCalledTimes(1);

      // Second prompt sees turn-1 still settling; it waits before calling sendMessage.
      const secondPromise = connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'second' }],
      });

      await vi.waitFor(() => {
        expect(watchSessionTurn).toHaveBeenCalledWith(
          session.sessionId,
          'turn-1',
          expect.any(AbortSignal),
        );
      });
      expect(sendMessage).toHaveBeenCalledTimes(1);

      settleWatch.resolve();
      const second = await secondPromise;
      expect(second.stopReason).toBe('end_turn');
      expect(sendMessage).toHaveBeenCalledTimes(2);
    });
  });

  it('retries once after waiting for turn settle when sendMessage returns local_session_busy', async () => {
    let active = true;
    let attempts = 0;

    const { runtime, sendMessage } = createHarness({
      getActiveRun: async (sessionId) =>
        active
          ? {
              schemaVersion: 1,
              sessionId,
              state: 'running',
              turnId: 'turn-other',
              actions: { steer: true },
            }
          : { schemaVersion: 1, sessionId, state: 'idle', actions: { steer: false } },
      async *watchSessionTurn() {
        active = false;
        yield { type: 'done' } as const;
      },
      async *sendMessage() {
        attempts += 1;
        if (attempts === 1) {
          yield* [];
          throw new TuiFailure('runtime', 'Session already has an active Turn.', {
            code: 'local_session_busy',
            retryable: true,
          });
        }
        yield { type: 'delta', role: 'assistant', content: 'retried-ok' } as const;
        yield { type: 'done' } as const;
      },
    });

    const agent = createTuiAcpAgent({
      runtime,
      version: '1.0.0',
      createTurnId: () => 'turn-1',
      promptAdmission: { maxWaitMs: 5_000, pollIntervalMs: 5, maxPollIntervalMs: 20 },
    });
    const client = acp.client({ name: 'test-client' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      const response = await connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'retry me' }],
      });
      expect(response.stopReason).toBe('end_turn');
      expect(sendMessage).toHaveBeenCalledTimes(2);
    });
  });

  it('stops after a single retry when sendMessage remains busy', async () => {
    const { runtime, sendMessage } = createHarness({
      async *sendMessage() {
        yield* [];
        throw new TuiFailure('runtime', 'Session already has an active Turn.', {
          code: 'local_session_busy',
          retryable: false,
        });
      },
    });

    const agent = createTuiAcpAgent({
      runtime,
      version: '1.0.0',
      createTurnId: () => 'turn-1',
      promptAdmission: { maxWaitMs: 200, pollIntervalMs: 5, maxPollIntervalMs: 10 },
    });
    const client = acp.client({ name: 'test-client' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      await expect(
        connection.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'always busy' }],
        }),
      ).rejects.toMatchObject({
        code: -32603,
        data: { code: 'local_session_busy', retryable: true, reason: 'runtime-busy' },
      });
      expect(sendMessage).toHaveBeenCalledTimes(2);
    });
  });

  it('refuses pre-send immediately with turn-running-elsewhere when owned by another process', async () => {
    let firstDone = false;
    const { runtime, sendMessage } = createHarness({
      getActiveRun: async (sessionId) =>
        firstDone
          ? {
              schemaVersion: 1,
              sessionId,
              state: 'running',
              turnId: 'turn-remote',
              runningElsewhere: true,
              actions: { steer: false },
            }
          : { schemaVersion: 1, sessionId, state: 'idle', actions: { steer: false } },
    });

    const agent = createTuiAcpAgent({
      runtime,
      version: '1.0.0',
      createTurnId: () => 'turn-1',
      promptAdmission: { maxWaitMs: 5_000, pollIntervalMs: 5, maxPollIntervalMs: 20 },
    });
    const client = acp.client({ name: 'test-client' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      await connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'first' }],
      });
      firstDone = true;

      await expect(
        connection.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'second' }],
        }),
      ).rejects.toMatchObject({
        code: -32603,
        message: expect.stringContaining(
          'Another MiniMax Code process runs this Session Turn; nothing was sent.',
        ),
        data: {
          code: 'local_session_busy',
          retryable: true,
          reason: 'turn-running-elsewhere',
        },
      });
      expect(sendMessage).toHaveBeenCalledTimes(1);
    });
  });

  it('refuses retry with turn-awaiting-decision when active run is decision-blocked', async () => {
    const { runtime, sendMessage } = createHarness({
      getActiveRun: async (sessionId) => ({
        schemaVersion: 1,
        sessionId,
        state: 'decision-blocked',
        turnId: 'turn-blocked',
        actions: { steer: false },
      }),
      async *sendMessage() {
        yield* [];
        throw new TuiFailure('runtime', 'Session already has an active Turn.', {
          code: 'local_session_busy',
          retryable: true,
        });
      },
    });

    const agent = createTuiAcpAgent({
      runtime,
      version: '1.0.0',
      createTurnId: () => 'turn-1',
      promptAdmission: { maxWaitMs: 5_000, pollIntervalMs: 5, maxPollIntervalMs: 20 },
    });
    const client = acp.client({ name: 'test-client' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      await expect(
        connection.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'blocked' }],
        }),
      ).rejects.toMatchObject({
        code: -32603,
        data: {
          code: 'local_session_busy',
          retryable: false,
          reason: 'turn-awaiting-decision',
        },
      });
      // Does not retry when decision-blocked.
      expect(sendMessage).toHaveBeenCalledTimes(1);
    });
  });

  it('fails with turn-wait-timeout when settling exceeds maxWaitMs', async () => {
    const { runtime, sendMessage } = createHarness({
      getActiveRun: async (sessionId) => ({
        schemaVersion: 1,
        sessionId,
        state: 'running',
        turnId: 'turn-1',
        actions: { steer: true },
      }),
      async *watchSessionTurn(_sessionId, _turnId, signal) {
        yield* [];
        await new Promise<void>((resolve) => {
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    });

    const agent = createTuiAcpAgent({
      runtime,
      version: '1.0.0',
      createTurnId: () => 'turn-1',
      promptAdmission: { maxWaitMs: 30, pollIntervalMs: 5, maxPollIntervalMs: 10 },
    });
    const client = acp.client({ name: 'test-client' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      await connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'first' }],
      });

      await expect(
        connection.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'second' }],
        }),
      ).rejects.toMatchObject({
        code: -32603,
        message: expect.stringContaining(
          'The prompt waited 30 ms for the active Runtime Turn; nothing was sent.',
        ),
        data: { code: 'local_session_busy', retryable: true, reason: 'turn-wait-timeout' },
      });
      expect(sendMessage).toHaveBeenCalledTimes(1);
    });
  });

  it('cancels promptly during pre-send settling wait via session/cancel', async () => {
    const watchStarted = createDeferred<void>();
    const { runtime, sendMessage } = createHarness({
      getActiveRun: async (sessionId) => ({
        schemaVersion: 1,
        sessionId,
        state: 'running',
        turnId: 'turn-1',
        actions: { steer: true },
      }),
      async *watchSessionTurn(_sessionId, _turnId, signal) {
        yield* [];
        watchStarted.resolve();
        await new Promise<void>((resolve) => {
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    });

    const agent = createTuiAcpAgent({
      runtime,
      version: '1.0.0',
      createTurnId: () => 'turn-1',
      promptAdmission: { maxWaitMs: 30_000, pollIntervalMs: 5, maxPollIntervalMs: 20 },
    });
    const client = acp.client({ name: 'test-client' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      await connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'first' }],
      });

      const secondPromise = connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'second' }],
      });
      await watchStarted.promise;

      await connection.notify(acp.methods.agent.session.cancel, { sessionId: session.sessionId });
      await expect(secondPromise).resolves.toMatchObject({ stopReason: 'cancelled' });
      expect(sendMessage).toHaveBeenCalledTimes(1);
    });
  });

  it('cancels waitForTurnSettle immediately on session/cancel even if watchSessionTurn ignores abort', async () => {
    const watchStarted = createDeferred<void>();
    const { runtime, sendMessage } = createHarness({
      getActiveRun: async (sessionId) => ({
        schemaVersion: 1,
        sessionId,
        state: 'running',
        turnId: 'turn-1',
        actions: { steer: true },
      }),
      async *watchSessionTurn() {
        yield* [];
        watchStarted.resolve();
        // Deliberately ignores AbortSignal and never yields/completes.
        await new Promise<void>(() => undefined);
      },
    });

    const agent = createTuiAcpAgent({
      runtime,
      version: '1.0.0',
      createTurnId: () => 'turn-1',
      promptAdmission: { maxWaitMs: 30_000, pollIntervalMs: 5, maxPollIntervalMs: 10_000 },
    });
    const client = acp.client({ name: 'test-client' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      await connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'first' }],
      });

      const secondPromise = connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'second' }],
      });
      await watchStarted.promise;

      const startedCancelAt = Date.now();
      await connection.notify(acp.methods.agent.session.cancel, { sessionId: session.sessionId });
      await expect(secondPromise).resolves.toMatchObject({ stopReason: 'cancelled' });
      // Must return immediately instead of waiting for maxPollIntervalMs (10s).
      expect(Date.now() - startedCancelAt).toBeLessThan(1_000);
      expect(sendMessage).toHaveBeenCalledTimes(1);
    });
  });

  it('returns prompt-turn-stopping and prompt-turn-settling on steer during stop/settle gaps', async () => {
    const releaseAbort = createDeferred<void>();
    const abortCalled = createDeferred<void>();
    const turnStarted = createDeferred<void>();
    let settlingAfterPrompt = false;

    const { runtime } = createHarness({
      getActiveRun: async (sessionId) =>
        settlingAfterPrompt
          ? {
              schemaVersion: 1,
              sessionId,
              state: 'running',
              turnId: 'turn-1',
              actions: { steer: true },
            }
          : { schemaVersion: 1, sessionId, state: 'idle', actions: { steer: false } },
      async *sendMessage() {
        yield { type: 'session-status', status: 'started', turnId: 'turn-1' } as const;
        turnStarted.resolve();
        await releaseAbort.promise;
        yield { type: 'session-status', status: 'aborted', turnId: 'turn-1' } as const;
        yield { type: 'done' } as const;
      },
      abortSession: async () => {
        abortCalled.resolve();
        await releaseAbort.promise;
        return { success: true };
      },
    });

    const agent = createTuiAcpAgent({
      runtime,
      version: '1.0.0',
      createTurnId: () => 'turn-1',
    });
    const client = acp.client({ name: 'test-client' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });

      const promptPromise = connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'long turn' }],
      });
      await turnStarted.promise;

      // Cancel the active prompt, while abortSession is still pending.
      const cancelPromise = connection.notify(acp.methods.agent.session.cancel, {
        sessionId: session.sessionId,
      });
      await abortCalled.promise;

      await expect(
        connection.request('mcode/session/steer', {
          sessionId: session.sessionId,
          text: 'too late',
        }),
      ).rejects.toMatchObject({
        code: -32603,
        message: expect.stringContaining('The cancelled ACP prompt Turn is still stopping'),
        data: { code: 'local_session_busy', retryable: true, reason: 'prompt-turn-stopping' },
      });

      // Now let the prompt return, but keep the runtime reporting turn-1 still running.
      settlingAfterPrompt = true;
      releaseAbort.resolve();
      await cancelPromise;
      await promptPromise;

      await expect(
        connection.request('mcode/session/steer', {
          sessionId: session.sessionId,
          text: 'while settling',
        }),
      ).rejects.toMatchObject({
        code: -32603,
        message: expect.stringContaining('The Runtime is still settling the last ACP prompt Turn'),
        data: { code: 'local_session_busy', retryable: true, reason: 'prompt-turn-settling' },
      });
    });
  });

  it('surfaces non-retryable local_session_queue_paused data when queue is paused', async () => {
    const { runtime, sendMessage } = createHarness({
      async *sendMessage() {
        yield* [];
        throw new TuiFailure('runtime', 'Session queue is paused.', {
          code: 'local_session_queue_paused',
          retryable: false,
        });
      },
    });

    const agent = createTuiAcpAgent({
      runtime,
      version: '1.0.0',
      createTurnId: () => 'turn-1',
    });
    const client = acp.client({ name: 'test-client' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      await expect(
        connection.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'paused' }],
        }),
      ).rejects.toMatchObject({
        code: -32603,
        data: { code: 'local_session_queue_paused', retryable: false },
      });
      expect(sendMessage).toHaveBeenCalledTimes(1);
    });
  });
});
