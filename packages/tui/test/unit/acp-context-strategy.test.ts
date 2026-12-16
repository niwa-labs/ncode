import * as acp from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';

import type { SessionContextStrategyPayload } from '@mavis/protocol/local';

import { createTuiAcpAgent } from '../../src/acp/agent.js';
import { usageUpdate } from '../../src/acp/control-state.js';
import type { TuiAcpRuntime } from '../../src/acp/runtime.js';
import type {
  TuiContextSnapshotResponse,
  TuiSession,
  TuiSessionUsage,
} from '../../src/runtime/port.js';

function createHarness(options?: {
  contextSnapshot?: TuiContextSnapshotResponse;
  sessionUsage?: TuiSessionUsage;
}) {
  const strategyStore = new Map<string, SessionContextStrategyPayload>();
  let nextSession = 0;
  const sessions = new Map<string, TuiSession>();
  const setStrategy = (
    sessionId: string,
    patch: SessionContextStrategyPayload,
  ): SessionContextStrategyPayload => {
    const merged: SessionContextStrategyPayload = {
      ...(strategyStore.get(sessionId) ?? {}),
      ...patch,
    };
    strategyStore.set(sessionId, merged);
    return merged;
  };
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
      contextStrategy,
    }: {
      workspaceDir: string;
      sessionId?: string;
      contextMode?: 'graph' | 'fold' | 'raw';
      stages?: 'steer' | 'track' | 'off';
      contextStrategy?: SessionContextStrategyPayload;
    }) => {
      const id = sessionId ?? newSessionId();
      const session: TuiSession = { sessionId: id, workspaceDir };
      sessions.set(id, session);
      if (contextStrategy || contextMode !== undefined || stages !== undefined) {
        setStrategy(id, {
          ...(contextMode !== undefined ? { contextMode } : {}),
          ...(stages !== undefined ? { stages } : {}),
          ...(contextStrategy ?? {}),
        });
      }
      return session;
    },
  );
  const setSessionContextStrategy = vi.fn(
    async (sessionId: string, strategy: SessionContextStrategyPayload) =>
      setStrategy(sessionId, strategy),
  );
  const getSessionContextStrategy = vi.fn(async (sessionId: string) =>
    strategyStore.get(sessionId),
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
    listModels: vi.fn(async () => [
      { providerId: 'minimax', modelId: 'MiniMax-M3.1-Flash', displayName: 'MiniMax M3.1 Flash' },
      { providerId: 'anthropic', modelId: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' },
      { providerId: 'openai', modelId: 'gpt-5', displayName: 'GPT-5' },
    ]),
    selectModel: vi.fn(async () => true),
    selectSessionModel: vi.fn(async () => true),
    getContextSnapshot: vi.fn(
      async () => options?.contextSnapshot ?? ({ status: 'empty' as const } as TuiContextSnapshotResponse),
    ),
    getDelegationSnapshot: vi.fn(async () => ({ members: [] })),
    getSessionUsage: vi.fn(async () => options?.sessionUsage ?? {}),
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
    strategyRegistry: {
      get: (sessionId: string) => strategyStore.get(sessionId),
      set: setStrategy,
    },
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

  it('supports all compaction, thinker, and advisor _meta keys, configOptions, CLI defaults, and validation', async () => {
    const harness = createHarness();
    const updates: acp.SessionNotification[] = [];
    const client = acp
      .client({ name: 'test-client' })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        updates.push(params);
      });

    await client.connectWith(
      createTuiAcpAgent({
        runtime: harness.runtime,
        version: '1.0.0',
        defaultContextStrategy: {
          contextMode: 'graph',
          workerCompaction: 'structured_graph',
          thinkerCompaction: 'hybrid_rollover',
          advisorMode: 'tool',
          advisorModel: 'openai/gpt-5',
        },
      }),
      async (connection) => {
        await connection.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {},
        });

        const created = await connection.request(acp.methods.agent.session.new, {
          cwd: '/workspace',
          mcpServers: [],
          _meta: {
            'minimax-code/thinkerModel': 'anthropic/claude-opus-4-6',
            'ncode/thinkerEffort': 'high',
            'minimax-code/thinkerAdvisorModel': 'minimax/MiniMax-M4',
            'ncode/thinkerAdvisorEffort': 'medium',
            'ncode/advisorMode': 'proactive',
            'minimax-code/advisorEffort': 'medium',
            'ncode/advisorSource': 'thinker_raw',
            'minimax-code/advisorEverySteps': 12,
            'ncode/proactiveCompaction': true,
          },
        });

        expect(findConfigOption(created, 'workerCompaction')?.currentValue).toBe('structured_graph');
        expect(findConfigOption(created, 'thinkerCompaction')?.currentValue).toBe('hybrid_rollover');
        expect(findConfigOption(created, 'thinkerModel')?.currentValue).toBe(
          'anthropic/claude-opus-4-6',
        );
        expect(findConfigOption(created, 'thinkerEffort')?.currentValue).toBe('high');
        expect(findConfigOption(created, 'thinkerAdvisorModel')?.currentValue).toBe(
          'minimax/MiniMax-M4',
        );
        expect(findConfigOption(created, 'thinkerAdvisorEffort')?.currentValue).toBe('medium');
        expect(findConfigOption(created, 'advisorMode')?.currentValue).toBe('proactive');
        expect(findConfigOption(created, 'advisorSource')?.currentValue).toBe('thinker_raw');
        expect(findConfigOption(created, 'advisorModel')?.currentValue).toBe('openai/gpt-5');

        // Mutate session-scoped options on the pending session before materialization
        const afterWorkerCompaction = await connection.request(
          acp.methods.agent.session.setConfigOption,
          {
            sessionId: created.sessionId,
            configId: 'workerCompaction',
            value: 'structured_fold',
          },
        );
        expect(findConfigOption(afterWorkerCompaction, 'workerCompaction')?.currentValue).toBe(
          'structured_fold',
        );

        const afterThinkerModel = await connection.request(
          acp.methods.agent.session.setConfigOption,
          {
            sessionId: created.sessionId,
            configId: 'thinkerModel',
            value: 'same',
          },
        );
        expect(findConfigOption(afterThinkerModel, 'thinkerModel')?.currentValue).toBe('same');

        const afterThinkerAdvisorModel = await connection.request(
          acp.methods.agent.session.setConfigOption,
          {
            sessionId: created.sessionId,
            configId: 'thinkerAdvisorModel',
            value: 'openai/gpt-5',
          },
        );
        expect(
          findConfigOption(afterThinkerAdvisorModel, 'thinkerAdvisorModel')?.currentValue,
        ).toBe('openai/gpt-5');

        const afterThinkerAdvisorEffort = await connection.request(
          acp.methods.agent.session.setConfigOption,
          {
            sessionId: created.sessionId,
            configId: 'thinkerAdvisorEffort',
            value: 'high',
          },
        );
        expect(
          findConfigOption(afterThinkerAdvisorEffort, 'thinkerAdvisorEffort')?.currentValue,
        ).toBe('high');

        await expect(
          connection.request(acp.methods.agent.session.setConfigOption, {
            sessionId: created.sessionId,
            configId: 'thinkerAdvisorEffort',
            value: 'ultra',
          }),
        ).rejects.toMatchObject({ code: -32602 });

        const afterAdvisorSourceEvidence = await connection.request(
          acp.methods.agent.session.setConfigOption,
          {
            sessionId: created.sessionId,
            configId: 'advisorSource',
            value: 'evidence',
          },
        );
        expect(findConfigOption(afterAdvisorSourceEvidence, 'advisorSource')?.currentValue).toBe(
          'evidence',
        );
        const afterAdvisorSource = await connection.request(
          acp.methods.agent.session.setConfigOption,
          {
            sessionId: created.sessionId,
            configId: 'advisorSource',
            value: 'worker',
          },
        );
        expect(findConfigOption(afterAdvisorSource, 'advisorSource')?.currentValue).toBe('worker');

        const afterAdvisorGuarded = await connection.request(
          acp.methods.agent.session.setConfigOption,
          {
            sessionId: created.sessionId,
            configId: 'advisorMode',
            value: 'guarded',
          },
        );
        expect(findConfigOption(afterAdvisorGuarded, 'advisorMode')?.currentValue).toBe(
          'guarded',
        );
        const afterAdvisorAdaptive = await connection.request(
          acp.methods.agent.session.setConfigOption,
          {
            sessionId: created.sessionId,
            configId: 'advisorMode',
            value: 'adaptive',
          },
        );
        expect(findConfigOption(afterAdvisorAdaptive, 'advisorMode')?.currentValue).toBe('adaptive');
        const restoredAdvisorMode = await connection.request(
          acp.methods.agent.session.setConfigOption,
          {
            sessionId: created.sessionId,
            configId: 'advisorMode',
            value: 'proactive',
          },
        );
        expect(findConfigOption(restoredAdvisorMode, 'advisorMode')?.currentValue).toBe(
          'proactive',
        );

        await expect(
          connection.request(acp.methods.agent.session.setConfigOption, {
            sessionId: created.sessionId,
            configId: 'advisorMode',
            value: 'bogus_mode',
          }),
        ).rejects.toMatchObject({ code: -32602 });

        await expect(
          connection.request(acp.methods.agent.session.setConfigOption, {
            sessionId: created.sessionId,
            configId: 'workerCompaction',
            value: 'hybrid_rollover',
          }),
        ).rejects.toMatchObject({ code: -32602 });

        await expect(
          connection.request(acp.methods.agent.session.setConfigOption, {
            sessionId: created.sessionId,
            configId: 'advisorSource',
            value: 'invalid_stream',
          }),
        ).rejects.toMatchObject({ code: -32602 });

        // Materialize on first prompt and verify full strategy payload reaches createSession
        await connection.request(acp.methods.agent.session.prompt, {
          sessionId: created.sessionId,
          prompt: [{ type: 'text', text: 'run turn' }],
        });

        expect(harness.strategyRegistry.get(created.sessionId)).toEqual({
          contextMode: 'graph',
          workerCompaction: 'structured_fold',
          thinkerCompaction: 'hybrid_rollover',
          proactiveCompaction: true,
          thinkerModel: 'same',
          thinkerEffort: 'high',
          thinkerAdvisorModel: 'openai/gpt-5',
          thinkerAdvisorEffort: 'high',
          advisorMode: 'proactive',
          advisorModel: 'openai/gpt-5',
          advisorEffort: 'medium',
          advisorSource: 'worker',
          advisorEverySteps: 12,
        });

        expect(
          updates.some(
            (notification) =>
              notification.sessionId === created.sessionId &&
              notification.update.sessionUpdate === 'config_option_update',
          ),
        ).toBe(true);
      },
    );
  });

  it('preserves Worker context occupancy in usageUpdate while exposing multi-agent bySource breakdown in usage_update, PromptResponse, session/close, and /usage', async () => {
    const multiAgentUsage: TuiSessionUsage = {
      summary: {
        inputTokens: 10_000,
        outputTokens: 2_000,
        reasoningTokens: 200,
        cacheReadTokens: 8_000,
        cacheWriteTokens: 1_000,
        totalTokens: 21_000,
        costUsd: 0.02,
      },
      bySource: [
        {
          source: 'worker',
          label: 'Worker',
          model: 'MiniMax-M3.1-Flash',
          requests: 4,
          inputTokens: 10_000,
          outputTokens: 2_000,
          reasoningTokens: 200,
          cacheReadTokens: 8_000,
          cacheWriteTokens: 1_000,
          totalTokens: 21_000,
          costUsd: 0.02,
        },
        {
          source: 'thinker',
          label: 'Thinker',
          model: 'claude-opus-4-6',
          requests: 2,
          inputTokens: 6_000,
          outputTokens: 900,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 6_900,
          costUsd: 0.03,
        },
        {
          source: 'advisor',
          label: 'Advisor',
          model: 'gpt-5',
          requests: 1,
          inputTokens: 4_000,
          outputTokens: 500,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 4_500,
          costUsd: 0.015,
        },
        {
          source: 'compaction',
          label: 'Compaction',
          model: 'MiniMax-M3.1-Flash',
          requests: 1,
          inputTokens: 3_000,
          outputTokens: 300,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 3_300,
          costUsd: 0.005,
        },
        {
          source: 'subagent',
          label: 'Subagent',
          model: 'MiniMax-M3.1-Flash',
          requests: 2,
          inputTokens: 5_000,
          outputTokens: 1_000,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 6_000,
          costUsd: 0.01,
        },
      ],
      totalWithBuiltins: {
        inputTokens: 28_000,
        outputTokens: 4_700,
        reasoningTokens: 200,
        cacheReadTokens: 8_000,
        cacheWriteTokens: 1_000,
        totalTokens: 41_700,
        costUsd: 0.08,
      },
    };
    const workerSnapshot: TuiContextSnapshotResponse = {
      status: 'live',
      contextUsage: {
        usedTokens: 18_500,
        contextWindowTokens: 200_000,
        totalCountSource: 'PROVIDER_USAGE_ANCHORED',
        components: [],
      },
    };

    // Pure unit check on usageUpdate()
    const projected = usageUpdate(workerSnapshot, multiAgentUsage);
    expect(projected?.used).toBe(18_500);
    expect(projected?.size).toBe(200_000);
    expect(projected?.cost).toEqual({ amount: 0.08, currency: 'USD' });
    const minimaxMeta = (projected?._meta as Record<string, unknown> | undefined)?.[
      'minimax-code/usage'
    ] as { totals?: { totalTokens?: number }; bySource?: Array<{ source: string }> } | undefined;
    const ncodeMeta = (projected?._meta as Record<string, unknown> | undefined)?.['ncode/usage'];
    expect(minimaxMeta?.totals?.totalTokens).toBe(41_700);
    expect(minimaxMeta?.bySource?.map((entry) => entry.source)).toEqual([
      'worker',
      'thinker',
      'advisor',
      'compaction',
      'subagent',
    ]);
    expect(ncodeMeta).toEqual(minimaxMeta);

    // Full ACP flow: prompt response usage + _meta, /usage table, and session/close final usage_update
    const harness = createHarness({
      contextSnapshot: workerSnapshot,
      sessionUsage: multiAgentUsage,
    });
    const updates: acp.SessionNotification[] = [];
    const client = acp
      .client({ name: 'test-client' })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        updates.push(params);
      });

    await client.connectWith(
      createTuiAcpAgent({ runtime: harness.runtime, version: '1.0.0' }),
      async (connection) => {
        await connection.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        const created = await connection.request(acp.methods.agent.session.new, {
          cwd: '/workspace',
          mcpServers: [],
        });

        const promptResponse = await connection.request(acp.methods.agent.session.prompt, {
          sessionId: created.sessionId,
          prompt: [{ type: 'text', text: 'do work' }],
        });

        expect(promptResponse.usage).toMatchObject({
          totalTokens: 41_700,
          inputTokens: 28_000,
          outputTokens: 4_700,
          thoughtTokens: 200,
          cachedReadTokens: 8_000,
          cachedWriteTokens: 1_000,
        });
        expect(
          (promptResponse._meta as Record<string, unknown> | undefined)?.['minimax-code/usage'],
        ).toEqual(minimaxMeta);
        expect(
          (promptResponse._meta as Record<string, unknown> | undefined)?.['ncode/usage'],
        ).toEqual(minimaxMeta);

        // /usage slash command renders per-role/model breakdown table
        updates.length = 0;
        await connection.request(acp.methods.agent.session.prompt, {
          sessionId: created.sessionId,
          prompt: [{ type: 'text', text: '/usage' }],
        });
        const usageText = updates
          .map((item) =>
            item.update.sessionUpdate === 'agent_message_chunk' && item.update.content.type === 'text'
              ? item.update.content.text
              : '',
          )
          .join('');
        expect(usageText).toContain('MiniMax-M3.1-Flash (worker)');
        expect(usageText).toContain('claude-opus-4-6 (thinker)');
        expect(usageText).toContain('gpt-5 (advisor)');
        expect(usageText).toContain('MiniMax-M3.1-Flash (compaction)');
        expect(usageText).toContain('MiniMax-M3.1-Flash (subagent)');
        expect(usageText).toContain('41,700');

        // session/close emits a final usage_update with full breakdown
        updates.length = 0;
        await connection.request(acp.methods.agent.session.close, {
          sessionId: created.sessionId,
        });
        const closeUsageUpdate = updates.find(
          (item) => item.update.sessionUpdate === 'usage_update',
        );
        expect(closeUsageUpdate?.update).toMatchObject({
          sessionUpdate: 'usage_update',
          used: 18_500,
          size: 200_000,
          cost: { amount: 0.08, currency: 'USD' },
          _meta: {
            'minimax-code/usage': minimaxMeta,
            'ncode/usage': minimaxMeta,
          },
        });
      },
    );
  });

  it('accepts guarded and adaptive advisorMode values and advisorSource=evidence via ACP _meta and set_config_option', async () => {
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
          'ncode/advisorMode': 'guarded',
          'ncode/advisorSource': 'evidence',
        },
      });
      expect(findConfigOption(created, 'advisorMode')?.currentValue).toBe('guarded');
      expect(findConfigOption(created, 'advisorSource')?.currentValue).toBe('evidence');

      for (const mode of ['adaptive', 'tool', 'proactive', 'off'] as const) {
        const updated = await connection.request(acp.methods.agent.session.setConfigOption, {
          sessionId: created.sessionId,
          configId: 'advisorMode',
          value: mode,
        });
        expect(findConfigOption(updated, 'advisorMode')?.currentValue).toBe(mode);
      }
    });
  });
});
