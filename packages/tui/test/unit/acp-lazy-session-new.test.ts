import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as acp from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';

import {
  createSessionPermissionModeRegistry,
  createSessionToolPolicyFileStore,
  createSessionToolPolicyRegistry,
} from '@mavis/local-runtime-v2';

import { createTuiAcpAgent } from '../../src/acp/agent.js';
import type { TuiAcpRuntime } from '../../src/acp/runtime.js';
import type { TuiModel, TuiSession } from '../../src/runtime/port.js';

function createLazyHarness(options: { readonly models?: readonly TuiModel[]; readonly omitPermissionPort?: boolean } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'acp-lazy-'));
  const permissionRegistry = createSessionPermissionModeRegistry();
  const toolPolicyRegistry = createSessionToolPolicyRegistry({
    store: createSessionToolPolicyFileStore(dataDir),
  });
  let counter = 0;
  const persisted = new Map<string, TuiSession>();
  const newSessionId = vi.fn(() => {
    counter += 1;
    return `mvs_${String(counter).padStart(32, '0')}`;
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
  const deleteSession = vi.fn(async (sessionId: string) => {
    persisted.delete(sessionId);
  });
  const configureSessionMcpServers = vi.fn(async () => undefined);
  const clearSessionMcpServers = vi.fn(async () => undefined);
  const selectSessionModel = vi.fn(async (model: TuiSession['model'], sessionId: string) => {
    const found = persisted.get(sessionId);
    if (found) persisted.set(sessionId, { ...found, model });
    return true;
  });
  const listModels = vi.fn(async () => [...(options.models ?? [])]);
  const enqueueMessage = vi.fn(async () => ({ queued: true }));
  const listQueuedMessages = vi.fn(async () => []);
  const getGoal = vi.fn(async () => undefined);
  const createGoal = vi.fn(async (input: { sessionId: string; objective: string }) => ({
    goalId: 'goal-1',
    sessionId: input.sessionId,
    objective: input.objective,
    status: 'active',
  }));
  const getDelegationSnapshot = vi.fn(async (rootSessionId: string) => ({
    schemaVersion: 1 as const,
    rootSessionId,
    members: [],
  }));
  const getTurnStatus = vi.fn(async () => ({ activeTurn: null, latestActivity: null }));
  const getQueueSnapshot = vi.fn(async () => ({ pendingCount: 0, paused: false }));

  const wireToolPolicy = (
    entry: { allow: ReadonlySet<string>; servers: ReadonlySet<string>; origin: string } | undefined,
  ) =>
    entry === undefined
      ? undefined
      : { allow: [...entry.allow], servers: [...entry.servers], origin: entry.origin };

  const runtime = {
    newSessionId,
    createSession,
    getSession,
    deleteSession,
    configureSessionMcpServers,
    clearSessionMcpServers,
    listSessionPage: vi.fn(async () => ({ sessions: [...persisted.values()], hasMore: false })),
    listMessagePage: vi.fn(async () => ({ messages: [], hasMore: false })),
    getAccountStatus: vi.fn(async () => ({ status: 'ready' as const, warnings: [] })),
    getPermissionMode: vi.fn(async () => 'default' as const),
    setPermissionMode: vi.fn(async (mode: 'default' | 'auto' | 'bypassPermissions') => mode),
    ...(options.omitPermissionPort
      ? {}
      : {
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
        }),
    bindSessionToolPolicy: vi.fn(
      async (
        sessionId: string,
        req: { allow?: readonly string[]; servers?: readonly string[] },
        origin: 'new-explicit' | 'load-explicit' | 'inherited',
      ) => {
        const result = toolPolicyRegistry.bind(sessionId, req?.allow, origin, req?.servers);
        if (!result.ok) {
          return {
            ok: false as const,
            error: { code: 'turn_active' as const, current: wireToolPolicy(result.error.current) ?? null },
          };
        }
        return result.entry === undefined
          ? { ok: true as const }
          : { ok: true as const, entry: wireToolPolicy(result.entry) };
      },
    ),
    getSessionToolPolicy: vi.fn(async (sessionId: string) =>
      wireToolPolicy(toolPolicyRegistry.get(sessionId)),
    ),
    listModels,
    selectModel: vi.fn(async () => true),
    selectSessionModel,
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
    listQueuedMessages,
    enqueueMessage,
    updateQueuedMessageContent: vi.fn(async () => undefined),
    deleteQueuedMessage: vi.fn(async () => undefined),
    steerQueuedMessage: vi.fn(async () => undefined),
    getQueueSnapshot,
    getTurnStatus,
    steer: vi.fn(async () => ({ turnId: 'turn-1', mode: 'steered' as const })),
    isGoalEnabled: vi.fn(() => true),
    getGoal,
    createGoal,
    patchGoal: vi.fn(async () => undefined),
    clearGoal: vi.fn(async () => false),
    getDelegationSnapshot,
    stopDelegation: vi.fn(async () => undefined),
    getSessionForkOptions: vi.fn(async () => ({
      canFork: true,
      worktreeVisible: false,
      worktreeEligible: false,
    })),
    forkSession: vi.fn(async () => ({
      session: { sessionId: 'mvs_fork', workspaceDir: '/workspace' },
    })),
    sendMessage: vi.fn(async function* (req: { id: string; turnId?: string }) {
      permissionRegistry.lock(req.id);
      yield { type: 'session-status', status: 'finished', turnId: req.turnId } as const;
      yield { type: 'done' } as const;
    }),
    abortSession: vi.fn(async () => true),
    watchEvents: vi.fn((signal: AbortSignal) =>
      (async function* () {
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
        if (!signal.aborted) yield undefined as never;
      })(),
    ),
    watchSessionTurn: vi.fn(async function* () {
      yield { type: 'session-status', status: 'finished' } as const;
    }),
  };

  return {
    runtime: runtime as unknown as TuiAcpRuntime,
    permissionRegistry,
    toolPolicyRegistry,
    newSessionId,
    createSession,
    getSession,
    deleteSession,
    configureSessionMcpServers,
    clearSessionMcpServers,
    selectSessionModel,
    listModels,
    enqueueMessage,
    listQueuedMessages,
    getGoal,
    createGoal,
    getDelegationSnapshot,
    getTurnStatus,
  };
}

describe('ACP lazy session/new reservation and materialization', () => {
  it('reserves ID without creating a durable session, binds per-session permissionMode and toolPolicy immediately, and keeps read-only calls non-materializing', async () => {
    const harness = createLazyHarness({
      models: [
        {
          providerId: 'minimax',
          modelId: 'm3',
          selected: true,
          effortOptions: ['low', 'high'],
          thinkingConfig: { defaultValue: 'low' },
        },
      ],
    });
    const agent = createTuiAcpAgent({ runtime: harness.runtime, version: '1.0.0' });
    const client = acp.client({ name: 'test' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [
          {
            name: 'custom-mcp',
            command: '/bin/mcp',
            args: [],
            env: [],
          },
        ],
        _meta: {
          'minimax-code/permissionMode': 'auto',
          'minimax-code/toolPolicy': { allow: ['read', 'grep'] },
        },
      });

      expect(created.sessionId).toBe(`mvs_${'1'.padStart(32, '0')}`);
      expect(harness.createSession).not.toHaveBeenCalled();
      expect(harness.configureSessionMcpServers).not.toHaveBeenCalled();
      expect(harness.listModels).toHaveBeenCalledWith();

      // Per-session permissionMode & toolPolicy are bound immediately on reserved ID.
      expect(harness.permissionRegistry.get(created.sessionId)?.mode).toBe('auto');
      expect(created.configOptions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'permissionMode',
            currentValue: 'auto',
            _meta: { 'minimax-code/scope': 'session' },
          }),
        ]),
      );

      // Update permissionMode & read tools before materialization.
      await connection.request(acp.methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: 'permissionMode',
        value: 'bypassPermissions',
      });
      expect(harness.permissionRegistry.get(created.sessionId)?.mode).toBe('bypassPermissions');

      const tools = (await connection.request('mcode/session/tools', {
        sessionId: created.sessionId,
      })) as { policy: { mode: string; allow: string[]; servers: string[] } };
      expect(tools.policy).toEqual({
        mode: 'allow',
        allow: ['read', 'grep'],
        servers: ['custom-mcp'],
      });

      // Stage thinkingEffort before materialization.
      await connection.request(acp.methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: 'thinkingEffort',
        value: 'high',
      });
      expect(harness.selectSessionModel).not.toHaveBeenCalled();

      // Read-only extensions return empty without materializing.
      await expect(
        connection.request('mcode/session/queue/list', { sessionId: created.sessionId }),
      ).resolves.toEqual({ items: [] });
      await expect(
        connection.request('mcode/session/goal/get', { sessionId: created.sessionId }),
      ).resolves.toEqual({ goal: null });
      await expect(
        connection.request('mcode/session/goal/clear', { sessionId: created.sessionId }),
      ).resolves.toEqual({ cleared: false });
      await expect(
        connection.request('mcode/session/delegation/get', { sessionId: created.sessionId }),
      ).resolves.toEqual({
        snapshot: { schemaVersion: 1, rootSessionId: created.sessionId, members: [] },
      });
      await expect(
        connection.request('mcode/session/turn_status', { sessionId: created.sessionId }),
      ).resolves.toEqual({
        activeTurn: null,
        latestActivity: null,
        queue: { pendingCount: 0, paused: false },
      });
      await expect(
        connection.request('mcode/session/turn_result', {
          sessionId: created.sessionId,
          turnId: 'turn-x',
        }),
      ).resolves.toEqual({ status: 'missing' });
      await expect(
        connection.request('session/history', { sessionId: created.sessionId }),
      ).resolves.toMatchObject({ entries: [], totalEntries: 0 });

      expect(harness.createSession).not.toHaveBeenCalled();
      expect(harness.getSession).not.toHaveBeenCalled();
      expect(harness.listQueuedMessages).not.toHaveBeenCalled();
      expect(harness.getGoal).not.toHaveBeenCalled();
      expect(harness.getDelegationSnapshot).not.toHaveBeenCalled();
      expect(harness.getTurnStatus).not.toHaveBeenCalled();

      // First prompt materializes with reserved sessionId, MCP servers, and staged model/effort.
      await connection.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'hello' }],
      });

      expect(harness.createSession).toHaveBeenCalledOnce();
      expect(harness.createSession).toHaveBeenCalledWith({
        workspaceDir: '/workspace',
        sessionId: created.sessionId,
      });
      expect(harness.configureSessionMcpServers).toHaveBeenCalledWith(created.sessionId, [
        { name: 'custom-mcp', type: 'stdio', command: '/bin/mcp', args: [] },
      ]);
      expect(harness.selectSessionModel).toHaveBeenCalledWith(
        { providerId: 'minimax', modelId: 'm3', thinking: { effort: 'high' } },
        created.sessionId,
      );
    });
  });

  it('closes a never-materialized session without calling clearSessionMcpServers or createSession', async () => {
    const harness = createLazyHarness();
    const agent = createTuiAcpAgent({ runtime: harness.runtime, version: '1.0.0' });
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
      await connection.request(acp.methods.agent.session.close, {
        sessionId: created.sessionId,
      });
    });

    expect(harness.createSession).not.toHaveBeenCalled();
    expect(harness.clearSessionMcpServers).not.toHaveBeenCalled();
    expect(harness.deleteSession).not.toHaveBeenCalled();
  });

  it('materializes lazily on mutating extensions like queue/enqueue and goal/create', async () => {
    const harness = createLazyHarness();
    const agent = createTuiAcpAgent({ runtime: harness.runtime, version: '1.0.0' });
    const client = acp.client({ name: 'test' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const s1 = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      await connection.request('mcode/session/queue/enqueue', {
        sessionId: s1.sessionId,
        text: 'queued item',
      });
      expect(harness.createSession).toHaveBeenCalledWith({
        workspaceDir: '/workspace',
        sessionId: s1.sessionId,
      });
      expect(harness.enqueueMessage).toHaveBeenCalledWith(s1.sessionId, 'queued item');

      const s2 = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      await connection.request('mcode/session/goal/create', {
        sessionId: s2.sessionId,
        objective: 'ship feature',
      });
      expect(harness.createSession).toHaveBeenCalledWith({
        workspaceDir: '/workspace',
        sessionId: s2.sessionId,
      });
      expect(harness.createGoal).toHaveBeenCalledWith({
        sessionId: s2.sessionId,
        objective: 'ship feature',
      });
    });
  });

  it('rejects session/new fail-closed when per-session permissionMode port is absent', async () => {
    const harness = createLazyHarness({ omitPermissionPort: true });
    const agent = createTuiAcpAgent({ runtime: harness.runtime, version: '1.0.0' });
    const client = acp.client({ name: 'test' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      await expect(
        connection.request(acp.methods.agent.session.new, {
          cwd: '/workspace',
          mcpServers: [],
          _meta: { 'minimax-code/permissionMode': 'auto' },
        }),
      ).rejects.toMatchObject({ code: -32603 });
    });

    expect(harness.createSession).not.toHaveBeenCalled();
    expect(harness.deleteSession).not.toHaveBeenCalled();
  });

  it('rejects materialization with exact error when Runtime returns a different sessionId', async () => {
    const harness = createLazyHarness();
    harness.createSession.mockResolvedValueOnce({
      sessionId: 'mvs_wrong',
      workspaceDir: '/workspace',
    });
    const agent = createTuiAcpAgent({ runtime: harness.runtime, version: '1.0.0' });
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
      await expect(
        connection.request(acp.methods.agent.session.prompt, {
          sessionId: created.sessionId,
          prompt: [{ type: 'text', text: 'boom' }],
        }),
      ).rejects.toThrow(`Runtime created Session mvs_wrong instead of the reserved ${created.sessionId}.`);
    });
  });
});
