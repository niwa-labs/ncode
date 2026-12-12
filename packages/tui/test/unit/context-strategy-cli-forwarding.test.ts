import { describe, expect, it, vi } from 'vitest';

import type { CliService } from '@mavis/local-runtime-v2/cli-service';

import { createTuiProgram } from '../../src/cli/program.js';
import { TuiRuntimeAdapter } from '../../src/runtime/adapter.js';

describe('CLI & daemon forwarding for --context-mode and --stages', () => {
  it('forwards --context-mode and --stages from interactive, exec, and acp CLI commands', async () => {
    const launchTui = vi.fn(async () => undefined);
    const runExec = vi.fn(async () => undefined);
    const runAcp = vi.fn(async () => undefined);
    const program = createTuiProgram({
      version: '0.2.0',
      launchTui,
      runExec,
      runAcp,
      runLogin: vi.fn(async () => undefined),
      runLogout: vi.fn(async () => undefined),
      runUpdate: vi.fn(async () => undefined),
    });

    await program.parseAsync(['node', 'ncode', '--context-mode', 'fold', '--stages', 'track', 'fix bug']);
    expect(launchTui).toHaveBeenCalledWith(
      expect.objectContaining({
        initialPrompt: 'fix bug',
        contextStrategy: 'fold',
        stages: 'track',
      }),
    );

    await program.parseAsync(['node', 'ncode', 'exec', '--context-mode', 'raw', '--stages', 'off', 'do work']);
    expect(runExec).toHaveBeenCalledWith(
      'do work',
      expect.objectContaining({
        contextMode: 'raw',
        stages: 'off',
      }),
    );

    await program.parseAsync(['node', 'ncode', 'acp', '--context-mode', 'fold', '--stages', 'track']);
    expect(runAcp).toHaveBeenCalledWith(
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      false,
      false,
      'fold',
      'track',
    );
  });

  it('forwards contextStrategy and stages through TuiRuntimeAdapter.createSession and sendMessage', async () => {
    const createSession = vi.fn(async (req: Record<string, unknown>) => ({
      sessionId: 'sess-rpc-1',
      session: {
        sessionId: 'sess-rpc-1',
        agentName: 'minimax',
        workspaceDir: req.workspaceDir as string,
      },
    }));
    const sendMessage = vi.fn(async () => ({
      ok: true as const,
      source: (async function* () {})(),
    }));
    const listModels = vi.fn(async () => ({ models: [] }));
    const cliService = {
      createSession,
      sendMessage,
      listModels,
    } as unknown as CliService;

    const adapter = new TuiRuntimeAdapter(cliService, {
      contextStrategy: 'fold',
      stages: 'track',
    });

    await adapter.createSession({ workspaceDir: '/tmp/ws' });
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceDir: '/tmp/ws',
        contextMode: 'fold',
        stages: 'track',
      }),
    );

    for await (const _ of adapter.sendMessage({ id: 'sess-rpc-1', content: 'hi' })) {
      // drain
    }
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'sess-rpc-1',
        content: 'hi',
        contextMode: 'fold',
        stages: 'track',
      }),
      expect.anything(),
    );
  });

  it('forwards full compaction, thinker, and advisor flags across interactive, exec, acp, and TuiRuntimeAdapter', async () => {
    const launchTui = vi.fn(async () => undefined);
    const runExec = vi.fn(async () => undefined);
    const runAcp = vi.fn(async () => undefined);
    const program = createTuiProgram({
      version: '0.2.0',
      launchTui,
      runExec,
      runAcp,
      runLogin: vi.fn(async () => undefined),
      runLogout: vi.fn(async () => undefined),
      runUpdate: vi.fn(async () => undefined),
    });

    await program.parseAsync([
      'node',
      'ncode',
      '--context-mode',
      'graph',
      '--stages',
      'steer',
      '--compaction',
      'structured_graph',
      '--thinker-compaction',
      'hybrid_rollover',
      '--thinker-model',
      'anthropic/claude-opus-4-6',
      '--thinker-effort',
      'high',
      '--thinker-advisor',
      'minimax/MiniMax-M4',
      '--thinker-advisor-effort',
      'medium',
      '--advisor',
      'openai/gpt-5',
      '--advisor-mode',
      'proactive',
      '--advisor-effort',
      'medium',
      '--advisor-source',
      'thinker_raw',
      '--advisor-every-steps',
      '12',
      'refactor module',
    ]);
    const expectedPayload = {
      contextMode: 'graph',
      stages: 'steer',
      workerCompaction: 'structured_graph',
      thinkerCompaction: 'hybrid_rollover',
      thinkerModel: 'anthropic/claude-opus-4-6',
      thinkerEffort: 'high',
      thinkerAdvisorModel: 'minimax/MiniMax-M4',
      thinkerAdvisorEffort: 'medium',
      advisorModel: 'openai/gpt-5',
      advisorMode: 'proactive',
      advisorEffort: 'medium',
      advisorSource: 'thinker_raw',
      advisorEverySteps: 12,
    };
    expect(launchTui).toHaveBeenCalledWith(
      expect.objectContaining({
        initialPrompt: 'refactor module',
        contextStrategy: 'graph',
        stages: 'steer',
        contextStrategyPayload: expectedPayload,
      }),
    );

    await program.parseAsync([
      'node',
      'ncode',
      'exec',
      '--compaction',
      'structured_fold',
      '--thinker-compaction',
      'off',
      '--thinker-model',
      'same',
      '--thinker-effort',
      'low',
      '--thinker-advisor',
      'minimax/MiniMax-M4',
      '--thinker-advisor-effort',
      'medium',
      '--advisor',
      'openai/gpt-5',
      '--advisor-mode',
      'tool',
      '--advisor-effort',
      'high',
      '--advisor-source',
      'worker',
      '--advisor-every-steps',
      '8',
      'run checks',
    ]);
    expect(runExec).toHaveBeenCalledWith(
      'run checks',
      expect.objectContaining({
        compaction: 'structured_fold',
        thinkerCompaction: 'off',
        thinkerModel: 'same',
        thinkerEffort: 'low',
        thinkerAdvisor: 'minimax/MiniMax-M4',
        thinkerAdvisorEffort: 'medium',
        advisor: 'openai/gpt-5',
        advisorMode: 'tool',
        advisorEffort: 'high',
        advisorSource: 'worker',
        advisorEverySteps: 8,
      }),
    );

    await program.parseAsync([
      'node',
      'ncode',
      'acp',
      '--context-mode',
      'graph',
      '--stages',
      'steer',
      '--compaction',
      'structured_graph',
      '--thinker-compaction',
      'hybrid_rollover',
      '--thinker-model',
      'anthropic/claude-opus-4-6',
      '--thinker-effort',
      'high',
      '--thinker-advisor',
      'minimax/MiniMax-M4',
      '--thinker-advisor-effort',
      'medium',
      '--advisor',
      'openai/gpt-5',
      '--advisor-mode',
      'proactive',
      '--advisor-effort',
      'medium',
      '--advisor-source',
      'thinker_raw',
      '--advisor-every-steps',
      '12',
    ]);
    expect(runAcp).toHaveBeenCalledWith(
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      false,
      false,
      'graph',
      'steer',
      expectedPayload,
    );

    const createSession = vi.fn(async (req: Record<string, unknown>) => ({
      sessionId: 'sess-rpc-2',
      session: {
        sessionId: 'sess-rpc-2',
        agentName: 'minimax',
        workspaceDir: req.workspaceDir as string,
      },
    }));
    const sendMessage = vi.fn(async () => ({
      ok: true as const,
      source: (async function* () {})(),
    }));
    const adapter = new TuiRuntimeAdapter(
      {
        createSession,
        sendMessage,
        listModels: vi.fn(async () => ({ models: [] })),
      } as unknown as CliService,
      { contextStrategyPayload: expectedPayload },
    );

    await adapter.createSession({ workspaceDir: '/tmp/ws' });
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceDir: '/tmp/ws',
        contextStrategy: expectedPayload,
      }),
    );

    for await (const _ of adapter.sendMessage({ id: 'sess-rpc-2', content: 'hi' })) {
      // drain
    }
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'sess-rpc-2',
        content: 'hi',
        contextStrategy: expectedPayload,
      }),
      expect.anything(),
    );

    await program.parseAsync([
      'node',
      'ncode',
      'exec',
      '--advisor',
      'minimax/MiniMax-M4',
      '--advisor-mode',
      'thinker_gated',
      'check bug',
    ]);
    expect(runExec).toHaveBeenCalledWith(
      'check bug',
      expect.objectContaining({
        advisor: 'minimax/MiniMax-M4',
        advisorMode: 'thinker_gated',
      }),
    );

    await program.parseAsync([
      'node',
      'ncode',
      'exec',
      '--advisor',
      'minimax/MiniMax-M4',
      '--advisor-mode',
      'dual',
      '--advisor-source',
      'brief',
      '--advisor-cooldown-steps',
      '7',
      'check bug',
    ]);
    expect(runExec).toHaveBeenCalledWith(
      'check bug',
      expect.objectContaining({
        advisor: 'minimax/MiniMax-M4',
        advisorMode: 'dual',
        advisorSource: 'brief',
        advisorCooldownSteps: 7,
      }),
    );

    for (const mode of ['triage', 'commit_gate', 'belief_ledger'] as const) {
      await program.parseAsync([
        'node',
        'ncode',
        'exec',
        '--advisor',
        'minimax/MiniMax-M4',
        '--advisor-mode',
        mode,
        '--advisor-source',
        'evidence',
        'domain-native check',
      ]);
      expect(runExec).toHaveBeenCalledWith(
        'domain-native check',
        expect.objectContaining({
          advisor: 'minimax/MiniMax-M4',
          advisorMode: mode,
          advisorSource: 'evidence',
        }),
      );
    }
  });
});
