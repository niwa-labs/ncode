import * as acp from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';

import { createSessionPermissionModeRegistry } from '@mavis/local-runtime-v2';

import { createTuiAcpAgent } from '../../src/acp/agent.js';
import type { TuiAcpRuntime } from '../../src/acp/runtime.js';
import {
  collectDelegationSubtree,
  TuiDelegationAccess,
} from '../../src/runtime/adapters/delegation-access.js';
import type {
  TuiActiveRunSnapshot,
  TuiDelegatedAgent,
  TuiDelegationSnapshot,
  TuiMessagePage,
  TuiSession,
} from '../../src/runtime/port.js';

function createDelegationHarness(overrides: {
  snapshot?: TuiDelegationSnapshot;
  getActiveRun?: (sessionId: string) => Promise<TuiActiveRunSnapshot>;
  steer?: (input: Record<string, unknown>) => Promise<unknown>;
  listMessagePage?: (
    sessionId: string,
    input?: { limit?: number; before?: string },
  ) => Promise<TuiMessagePage>;
} = {}) {
  const permissionRegistry = createSessionPermissionModeRegistry();
  const persisted = new Map<string, TuiSession>([
    ['root-1', { sessionId: 'root-1', workspaceDir: '/workspace' }],
  ]);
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
  const snapshot: TuiDelegationSnapshot = overrides.snapshot ?? {
    schemaVersion: 1,
    rootSessionId: 'root-1',
    members: [
      {
        sessionId: 'child-a',
        parentSessionId: 'root-1',
        rootSessionId: 'root-1',
        agentName: 'research',
        status: 'running',
      },
      {
        sessionId: 'grandchild-a1',
        parentSessionId: 'child-a',
        rootSessionId: 'root-1',
        agentName: 'worker',
        status: 'running',
      },
      {
        sessionId: 'child-b',
        parentSessionId: 'root-1',
        rootSessionId: 'root-1',
        agentName: 'reviewer',
        status: 'running',
      },
    ],
  };
  const getDelegationSnapshot = vi.fn(async () => snapshot);
  const stopDelegation = vi.fn(
    async (rootSessionId: string, options?: { readonly targetSessionId?: string }) => ({
      schemaVersion: 1 as const,
      rootSessionId,
      ...(options?.targetSessionId ? { targetSessionId: options.targetSessionId } : {}),
      rootStopped: options?.targetSessionId === undefined,
      stoppedSessionIds: options?.targetSessionId ? [options.targetSessionId] : ['child-a'],
      activeSessionIds: [],
      failedSessionIds: [],
    }),
  );
  const getActiveRun = vi.fn(
    overrides.getActiveRun ??
      (async (sessionId: string): Promise<TuiActiveRunSnapshot> => ({
        schemaVersion: 1,
        sessionId,
        state: 'running',
        turnId: 'turn-child-1',
        actions: { steer: true },
      })),
  );
  const steer = vi.fn(
    overrides.steer ??
      (async (input: Record<string, unknown>) => ({
        turnId: String(input.expectActiveTurnId ?? 'turn-child-1'),
        mode: 'steered' as const,
      })),
  );
  const listMessagePage = vi.fn(
    overrides.listMessagePage ??
      (async (): Promise<TuiMessagePage> => ({
        messages: [
          { id: 'msg-1', role: 'user', content: 'Investigate module A' },
          { id: 'msg-2', role: 'assistant', content: 'Found the issue in parser.ts' },
        ],
        hasMore: true,
        nextCursor: 'cursor-1',
      })),
  );

  const runtime = {
    newSessionId,
    createSession,
    getSession,
    deleteSession: vi.fn(async () => undefined),
    configureSessionMcpServers: vi.fn(async () => undefined),
    clearSessionMcpServers: vi.fn(async () => undefined),
    listSessionPage: vi.fn(async () => ({ sessions: [...persisted.values()], hasMore: false })),
    listMessagePage,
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
    sendMessage: vi.fn(async function* () {
      yield { type: 'done' } as const;
    }),
    watchSessionTurn: vi.fn(async function* () {
      yield { type: 'done' } as const;
    }),
    abortSession: vi.fn(async () => ({ success: true })),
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
    getDelegationSnapshot,
    stopDelegation,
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

  return {
    runtime,
    createSession,
    getDelegationSnapshot,
    stopDelegation,
    getActiveRun,
    steer,
    listMessagePage,
  };
}

describe('TuiDelegationAccess targeted subtree stop', () => {
  it('collectDelegationSubtree returns only the target and its transitive descendants', () => {
    const members: TuiDelegatedAgent[] = [
      { sessionId: 'a', parentSessionId: 'root', rootSessionId: 'root', status: 'running' },
      { sessionId: 'a-1', parentSessionId: 'a', rootSessionId: 'root', status: 'running' },
      { sessionId: 'a-1-i', parentSessionId: 'a-1', rootSessionId: 'root', status: 'running' },
      { sessionId: 'b', parentSessionId: 'root', rootSessionId: 'root', status: 'running' },
      { sessionId: 'b-1', parentSessionId: 'b', rootSessionId: 'root', status: 'running' },
    ];
    expect(collectDelegationSubtree(members, 'a').map((m) => m.sessionId)).toEqual([
      'a',
      'a-1',
      'a-1-i',
    ]);
    expect(collectDelegationSubtree(members, 'b').map((m) => m.sessionId)).toEqual(['b', 'b-1']);
  });

  it('aborts only the targeted agent and its descendants without stopping root or siblings', async () => {
    const aborted: string[] = [];
    const sessions: TuiSession[] = [
      { sessionId: 'root', status: 'running' },
      {
        sessionId: 'child-a',
        parentSessionId: 'root',
        sessionType: 'branch',
        sessionKind: 'task',
        agentName: 'research',
        status: 'running',
      },
      {
        sessionId: 'grandchild-a1',
        parentSessionId: 'child-a',
        sessionType: 'branch',
        sessionKind: 'task',
        agentName: 'worker',
        status: 'running',
      },
      {
        sessionId: 'child-b',
        parentSessionId: 'root',
        sessionType: 'branch',
        sessionKind: 'task',
        agentName: 'reviewer',
        status: 'running',
      },
    ];
    const access = new TuiDelegationAccess({
      listSessionPage: async () => ({
        sessions: sessions.map((session) =>
          aborted.includes(session.sessionId) ? { ...session, status: 'aborted' } : session,
        ),
        hasMore: false,
      }),
      abortSession: async ({ id }) => {
        aborted.push(id);
        return true;
      },
    });

    const receipt = await access.stop('root', { targetSessionId: 'child-a' });
    expect(receipt).toEqual({
      schemaVersion: 1,
      rootSessionId: 'root',
      targetSessionId: 'child-a',
      rootStopped: false,
      stoppedSessionIds: ['child-a', 'grandchild-a1'],
      activeSessionIds: [],
      failedSessionIds: [],
    });
    expect([...new Set(aborted)]).toEqual(['child-a', 'grandchild-a1']);
  });

  it('throws when targeted stop names a session outside the root delegation tree', async () => {
    const access = new TuiDelegationAccess({
      listSessionPage: async () => ({
        sessions: [
          { sessionId: 'root', status: 'running' },
          {
            sessionId: 'child-a',
            parentSessionId: 'root',
            sessionType: 'branch',
            sessionKind: 'task',
            agentName: 'worker',
            status: 'running',
          },
        ],
        hasMore: false,
      }),
      abortSession: async () => true,
    });

    await expect(access.stop('root', { targetSessionId: 'foreign-1' })).rejects.toThrow(
      'Session foreign-1 is not a delegated agent of root Session root.',
    );
  });

  it('clears a previously failed session id if a subsequent stop pass succeeds', async () => {
    let grandchildAttempts = 0;
    const stopped = new Set<string>();
    const access = new TuiDelegationAccess({
      listSessionPage: async () => ({
        sessions: [
          { sessionId: 'root', status: 'running' },
          {
            sessionId: 'child-a',
            parentSessionId: 'root',
            sessionType: 'branch',
            sessionKind: 'task',
            agentName: 'research',
            status: stopped.has('child-a') ? 'aborted' : 'running',
          },
          {
            sessionId: 'grandchild-a1',
            parentSessionId: 'child-a',
            sessionType: 'branch',
            sessionKind: 'task',
            agentName: 'worker',
            status: stopped.has('grandchild-a1') ? 'aborted' : 'running',
          },
        ],
        hasMore: false,
      }),
      abortSession: async ({ id }) => {
        if (id === 'grandchild-a1' && grandchildAttempts === 0) {
          grandchildAttempts += 1;
          throw new Error('transient error');
        }
        stopped.add(id);
        return true;
      },
    });

    const receipt = await access.stop('root', { targetSessionId: 'child-a' });
    expect(receipt.stoppedSessionIds).toEqual(['child-a', 'grandchild-a1']);
    expect(receipt.failedSessionIds).toEqual([]);
  });
});

describe('ACP delegation extensions (message, transcript, targeted stop)', () => {
  it('advertises delegation message and transcript extensions and steers with wire-safe expectActiveTurnId', async () => {
    const { runtime, steer } = createDelegationHarness();
    const agent = createTuiAcpAgent({ runtime, version: '1.0.0' });
    const client = acp.client({ name: 'test-client' });

    await client.connectWith(agent, async (connection) => {
      const init = await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const methods = (init._meta?.['minimax-code/extensions'] as { methods: string[] }).methods;
      expect(methods).toContain('mcode/session/delegation/message');
      expect(methods).toContain('mcode/session/delegation/transcript');

      await connection.request(acp.methods.agent.session.resume, {
        sessionId: 'root-1',
        cwd: '/workspace',
        mcpServers: [],
      });

      const response = await connection.request('mcode/session/delegation/message', {
        sessionId: 'root-1',
        targetSessionId: 'child-a',
        text: 'Focus on parser edge cases',
        clientRequestId: 'req-42',
        _meta: { traceId: 'ok' },
      });

      expect(response).toEqual({
        targetSessionId: 'child-a',
        turnId: 'turn-child-1',
        mode: 'steered',
      });
      expect(steer).toHaveBeenCalledTimes(1);
      const steerArg = steer.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(steerArg).toEqual({
        sessionId: 'child-a',
        source: 'api',
        message: { content: 'Focus on parser edge cases' },
        producerId: 'mcode-acp',
        idempotencyKey: 'req-42',
        expectActiveTurnId: 'turn-child-1',
      });
      // Wire-safe: no in-process function callback (preDelivery) attached.
      expect('preDelivery' in steerArg).toBe(false);
      expect(JSON.parse(JSON.stringify(steerArg))).toStrictEqual(steerArg);
    });
  });

  it('rejects delegation/message when target has no running turn or turn ends before delivery', async () => {
    let mode: 'idle' | 'rejected' | 'aborted' | 'activated' = 'idle';
    const { runtime } = createDelegationHarness({
      getActiveRun: async (sessionId) =>
        mode === 'idle'
          ? { schemaVersion: 1, sessionId, state: 'idle', actions: { steer: false } }
          : {
              schemaVersion: 1,
              sessionId,
              state: 'running',
              turnId: 'turn-child-1',
              actions: { steer: true },
            },
      steer: async () => {
        if (mode === 'rejected') {
          const error = new Error('turn gone') as Error & { errorName?: string };
          error.errorName = 'ConversationTurnRejectedError';
          throw error;
        }
        if (mode === 'aborted') {
          throw new DOMException('Turn ended', 'AbortError');
        }
        return {
          turnId: 'turn-new',
          mode: 'activated' as const,
          completion: Promise.resolve(),
        };
      },
    });
    const agent = createTuiAcpAgent({ runtime, version: '1.0.0' });
    const client = acp.client({ name: 'test-client' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      await connection.request(acp.methods.agent.session.resume, {
        sessionId: 'root-1',
        cwd: '/workspace',
        mcpServers: [],
      });

      for (const nextMode of ['idle', 'rejected', 'aborted', 'activated'] as const) {
        mode = nextMode;
        await expect(
          connection.request('mcode/session/delegation/message', {
            sessionId: 'root-1',
            targetSessionId: 'child-a',
            text: 'hello',
          }),
        ).rejects.toMatchObject({
          code: -32602,
          message: expect.stringContaining(
            'The delegated agent has no running Turn to receive this message.',
          ),
        });
      }
    });
  });

  it('projects delegation/transcript with default limit 50 and validates limit bounds', async () => {
    const { runtime, listMessagePage } = createDelegationHarness();
    const agent = createTuiAcpAgent({ runtime, version: '1.0.0' });
    const client = acp.client({ name: 'test-client' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      await connection.request(acp.methods.agent.session.resume, {
        sessionId: 'root-1',
        cwd: '/workspace',
        mcpServers: [],
      });

      const page = await connection.request('mcode/session/delegation/transcript', {
        sessionId: 'root-1',
        targetSessionId: 'child-a',
      });
      expect(listMessagePage).toHaveBeenCalledWith('child-a', { limit: 50 });
      expect(page).toEqual({
        targetSessionId: 'child-a',
        updates: [
          {
            sessionUpdate: 'user_message_chunk',
            messageId: 'msg-1',
            content: { type: 'text', text: 'Investigate module A' },
          },
          {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'msg-2',
            content: { type: 'text', text: 'Found the issue in parser.ts' },
          },
        ],
        hasMore: true,
        nextCursor: 'cursor-1',
      });

      await connection.request('mcode/session/delegation/transcript', {
        sessionId: 'root-1',
        targetSessionId: 'child-a',
        limit: 100,
        before: 'cursor-1',
      });
      expect(listMessagePage).toHaveBeenLastCalledWith('child-a', {
        limit: 100,
        before: 'cursor-1',
      });

      for (const badLimit of [0, -1, 101, 1.5, '50']) {
        await expect(
          connection.request('mcode/session/delegation/transcript', {
            sessionId: 'root-1',
            targetSessionId: 'child-a',
            limit: badLimit,
          }),
        ).rejects.toMatchObject({
          code: -32602,
          message: expect.stringContaining('limit must be an integer from 1 to 100.'),
        });
      }
    });
  });

  it('supports targeted delegation/stop and enforces subtree ownership and strict allowlist', async () => {
    const { runtime, stopDelegation } = createDelegationHarness();
    const agent = createTuiAcpAgent({ runtime, version: '1.0.0' });
    const client = acp.client({ name: 'test-client' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      await connection.request(acp.methods.agent.session.resume, {
        sessionId: 'root-1',
        cwd: '/workspace',
        mcpServers: [],
      });

      const targeted = await connection.request('mcode/session/delegation/stop', {
        sessionId: 'root-1',
        targetSessionId: 'child-a',
      });
      expect(stopDelegation).toHaveBeenCalledWith('root-1', { targetSessionId: 'child-a' });
      expect(targeted).toMatchObject({
        receipt: { rootSessionId: 'root-1', targetSessionId: 'child-a', rootStopped: false },
      });

      // Subtree access control: reject session not belonging to root-1.
      for (const method of [
        'mcode/session/delegation/stop',
        'mcode/session/delegation/transcript',
        'mcode/session/delegation/message',
      ] as const) {
        await expect(
          connection.request(method, {
            sessionId: 'root-1',
            targetSessionId: 'other-session',
            ...(method === 'mcode/session/delegation/message' ? { text: 'hi' } : {}),
          }),
        ).rejects.toMatchObject({
          code: -32602,
          message: expect.stringContaining(
            'targetSessionId other-session is not a delegated agent of root Session root-1.',
          ),
        });
      }

      // Strict key allowlist validation.
      await expect(
        connection.request('mcode/session/delegation/get', {
          sessionId: 'root-1',
          extraField: true,
        }),
      ).rejects.toMatchObject({
        code: -32602,
        message: expect.stringContaining('extraField is not supported by this method.'),
      });
      await expect(
        connection.request('mcode/session/delegation/stop', {
          sessionId: 'root-1',
          bogus: 1,
        }),
      ).rejects.toMatchObject({
        code: -32602,
        message: expect.stringContaining('bogus is not supported by this method.'),
      });
      await expect(
        connection.request('mcode/session/delegation/message', {
          sessionId: 'root-1',
          targetSessionId: 'child-a',
          text: 'hi',
          unknownParam: 'nope',
        }),
      ).rejects.toMatchObject({
        code: -32602,
        message: expect.stringContaining('unknownParam is not supported by this method.'),
      });
      await expect(
        connection.request('mcode/session/delegation/transcript', {
          sessionId: 'root-1',
          targetSessionId: 'child-a',
          after: 'cursor',
        }),
      ).rejects.toMatchObject({
        code: -32602,
        message: expect.stringContaining('after is not supported by this method.'),
      });
    });
  });

  it('rejects targeted delegation calls on a lazy pending session without materializing it', async () => {
    const { runtime, createSession, getDelegationSnapshot } = createDelegationHarness();
    const agent = createTuiAcpAgent({ runtime, version: '1.0.0' });
    const client = acp.client({ name: 'test-client' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });

      await expect(
        connection.request('mcode/session/delegation/transcript', {
          sessionId: created.sessionId,
          targetSessionId: 'child-a',
        }),
      ).rejects.toMatchObject({
        code: -32602,
        message: expect.stringContaining(
          `targetSessionId child-a is not a delegated agent of root Session ${created.sessionId}.`,
        ),
      });
      await expect(
        connection.request('mcode/session/delegation/message', {
          sessionId: created.sessionId,
          targetSessionId: 'child-a',
          text: 'hi',
        }),
      ).rejects.toMatchObject({ code: -32602 });
      await expect(
        connection.request('mcode/session/delegation/stop', {
          sessionId: created.sessionId,
          targetSessionId: 'child-a',
        }),
      ).rejects.toMatchObject({ code: -32602 });

      expect(createSession).not.toHaveBeenCalled();
      expect(getDelegationSnapshot).not.toHaveBeenCalled();
    });
  });
});
