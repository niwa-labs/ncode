import * as acp from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';

import { createSessionContextStrategyRegistry } from '@mavis/local-runtime-v2';

import { createTuiAcpAgent } from '../../src/acp/agent.js';
import type { TuiAcpRuntime } from '../../src/acp/runtime.js';
import type { TuiSession } from '../../src/runtime/port.js';

function createHarness() {
  const strategyRegistry = createSessionContextStrategyRegistry();
  let nextSession = 0;
  const sessions = new Map<string, TuiSession>();
  const newSessionId = vi.fn(() => {
    nextSession += 1;
    return `session-${nextSession}`;
  });
  const createSession = vi.fn(
    async ({
      workspaceDir,
      sessionId,
      contextMode,
      stages,
    }: {
      workspaceDir: string;
      sessionId?: string;
      contextMode?: 'graph' | 'fold' | 'raw';
      stages?: 'steer' | 'track' | 'off';
    }) => {
      const id = sessionId ?? newSessionId();
      const session: TuiSession = { sessionId: id, workspaceDir };
      sessions.set(id, session);
      if (contextMode !== undefined || stages !== undefined) {
        strategyRegistry.set(id, {
          ...(contextMode !== undefined ? { contextMode } : {}),
          ...(stages !== undefined ? { stages } : {}),
        });
      }
      return session;
    },
  );
  const setSessionContextStrategy = vi.fn(
    async (
      sessionId: string,
      strategy: { contextMode?: 'graph' | 'fold' | 'raw'; stages?: 'steer' | 'track' | 'off' },
    ) => strategyRegistry.set(sessionId, strategy),
  );
  const getSessionContextStrategy = vi.fn(async (sessionId: string) =>
    strategyRegistry.get(sessionId),
  );
  const sendMessage = vi.fn(async function* sendMessage() {
    yield { type: 'session-status', status: 'finished' as const, turnId: 'turn-1' };
    yield { type: 'done' as const };
  });

  const runtime = {
    newSessionId,
    createSession,
    getAccountStatus: vi.fn(async () => ({ status: 'ready' as const, warnings: [] })),
    isGoalEnabled: () => false,
    configureSessionMcpServers: vi.fn(async () => undefined),
    clearSessionMcpServers: vi.fn(async () => undefined),
    deleteSession: vi.fn(async () => undefined),
    listSessionPage: vi.fn(async () => ({ sessions: [], hasMore: false })),
    getSession: vi.fn(
      async (sessionId: string) => sessions.get(sessionId) ?? { sessionId, workspaceDir: '/workspace' },
    ),
    listMessagePage: vi.fn(async () => ({ messages: [], hasMore: false })),
    sendMessage,
    abortSession: vi.fn(async () => true),
    steer: vi.fn(async () => ({ turnId: 'turn-1', mode: 'steered' as const })),
    listModels: vi.fn(async () => []),
    selectModel: vi.fn(async () => true),
    selectSessionModel: vi.fn(async () => true),
    getContextSnapshot: vi.fn(async () => ({ status: 'empty' as const })),
    getDelegationSnapshot: vi.fn(async () => ({ members: [] })),
    getSessionUsage: vi.fn(async () => ({})),
    listSkills: vi.fn(async () => ({ skills: [] })),
    listMcpServers: vi.fn(async () => []),
    requestCompaction: vi.fn(async () => ({ success: true })),
    getPlanModeCapabilities: vi.fn(async () => ({ entryEnabled: true })),
    getPermissionMode: vi.fn(async () => 'auto' as const),
    setPermissionMode: vi.fn(async () => 'auto' as const),
    replyPermission: vi.fn(async () => true),
    replyQuestionnaire: vi.fn(async () => true),
    dismissQuestionnaire: vi.fn(async () => true),
    watchEvents: vi.fn((_signal: AbortSignal) => (async function* () {})()),
    watchSessionTurn: vi.fn(() => (async function* () {})()),
    enqueueMessage: vi.fn(async () => ({ itemId: 'queue-1', position: 1 })),
    listQueuedMessages: vi.fn(async () => []),
    bindSessionPermissionMode: vi.fn(async () => ({ ok: true as const })),
    setSessionPermissionMode: vi.fn(async () => ({ ok: true as const })),
    getSessionPermissionMode: vi.fn(async () => 'auto' as const),
    setSessionContextStrategy,
    getSessionContextStrategy,
  };

  return {
    runtime: runtime as unknown as TuiAcpRuntime,
    strategyRegistry,
    createSession,
    setSessionContextStrategy,
    sessions,
  };
}

function findConfigOption(response: unknown, id: string): acp.SessionConfigOption | undefined {
  const options = (response as { configOptions?: acp.SessionConfigOption[] }).configOptions;
  return options?.find((option) => option.id === id);
}

describe('ACP contextMode & stages wiring', () => {
  it('accepts _meta["minimax-code/contextMode"] and _meta["minimax-code/stages"] on session/new and forwards on materialization', async () => {
    const harness = createHarness();
    const client = acp.client({ name: 'test-client' });

    await client.connectWith(createTuiAcpAgent({ runtime: harness.runtime, version: '1.0.0' }), async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });

      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
        _meta: {
          'minimax-code/contextMode': 'fold',
          'minimax-code/stages': 'track',
        },
      });

      expect(findConfigOption(created, 'contextMode')?.currentValue).toBe('fold');
      expect(findConfigOption(created, 'stages')?.currentValue).toBe('track');

      await connection.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'hello' }],
      });

      expect(harness.createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: created.sessionId,
          contextMode: 'fold',
          stages: 'track',
        }),
      );
      expect(harness.strategyRegistry.get(created.sessionId)).toEqual({
        contextMode: 'fold',
        stages: 'track',
      });
    });
  });

  it('supports ncode/ aliases, session/load, session/prompt _meta overrides, and session/set_config_option', async () => {
    const harness = createHarness();
    harness.sessions.set('persisted-1', { sessionId: 'persisted-1', workspaceDir: '/workspace' });
    const client = acp.client({ name: 'test-client' });

    await client.connectWith(createTuiAcpAgent({ runtime: harness.runtime, version: '1.0.0' }), async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });

      const loaded = await connection.request(acp.methods.agent.session.load, {
        sessionId: 'persisted-1',
        cwd: '/workspace',
        mcpServers: [],
        _meta: {
          'ncode/contextMode': 'raw',
          'ncode/stages': 'off',
        },
      });
      expect(findConfigOption(loaded, 'contextMode')?.currentValue).toBe('raw');
      expect(findConfigOption(loaded, 'stages')?.currentValue).toBe('off');

      const updated = await connection.request(acp.methods.agent.session.setConfigOption, {
        sessionId: 'persisted-1',
        configId: 'contextMode',
        value: 'graph',
      });
      expect(findConfigOption(updated, 'contextMode')?.currentValue).toBe('graph');

      await connection.request(acp.methods.agent.session.prompt, {
        sessionId: 'persisted-1',
        prompt: [{ type: 'text', text: 'turn 2' }],
        _meta: {
          'minimax-code/stages': 'steer',
        },
      });
      expect(harness.strategyRegistry.get('persisted-1')).toEqual({
        contextMode: 'graph',
        stages: 'steer',
      });
    });
  });

  it('rejects invalid contextMode / stages in _meta and set_config_option with RequestError.invalidParams', async () => {
    const harness = createHarness();
    const client = acp.client({ name: 'test-client' });

    await client.connectWith(createTuiAcpAgent({ runtime: harness.runtime, version: '1.0.0' }), async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });

      await expect(
        connection.request(acp.methods.agent.session.new, {
          cwd: '/workspace',
          mcpServers: [],
          _meta: { 'minimax-code/contextMode': 'bogus' },
        }),
      ).rejects.toMatchObject({ code: -32602 });

      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });

      await expect(
        connection.request(acp.methods.agent.session.setConfigOption, {
          sessionId: created.sessionId,
          configId: 'stages',
          value: 'invalid-stage',
        }),
      ).rejects.toMatchObject({ code: -32602 });

      await expect(
        connection.request(acp.methods.agent.session.prompt, {
          sessionId: created.sessionId,
          prompt: [{ type: 'text', text: 'hi' }],
          _meta: { 'ncode/stages': 123 },
        }),
      ).rejects.toMatchObject({ code: -32602 });
    });
  });
});
