import { describe, expect, it, vi } from 'vitest';

import type { CliService } from '@mavis/local-runtime-v2/cli-service';

import {
  CONTEXT_STRATEGY_CLI_KEYS,
  mergeContextStrategyCliOptions,
} from '../../src/cli/contract.js';
import { createTuiProgram } from '../../src/cli/program.js';
import { resolveTuiExecInvocation, type RawTuiExecOptions } from '../../src/headless/invocation.js';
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
      'guarded',
      '--advisor-source',
      'evidence',
      'check bug',
    ]);
    expect(runExec).toHaveBeenCalledWith(
      'check bug',
      expect.objectContaining({
        advisor: 'minimax/MiniMax-M4',
        advisorMode: 'guarded',
        advisorSource: 'evidence',
      }),
    );

    await program.parseAsync([
      'node',
      'ncode',
      'exec',
      '--advisor',
      'minimax/MiniMax-M4',
      '--advisor-mode',
      'adaptive',
      '--advisor-source',
      'evidence',
      '--advisor-cooldown-steps',
      '7',
      'check bug',
    ]);
    expect(runExec).toHaveBeenCalledWith(
      'check bug',
      expect.objectContaining({
        advisor: 'minimax/MiniMax-M4',
        advisorMode: 'adaptive',
        advisorSource: 'evidence',
        advisorCooldownSteps: 7,
      }),
    );
  });

  it('forwards tail mode, structural guards, unified tool-output admission, and hidden advisor tunables', async () => {
    const makeProgram = () => {
      const launchTui = vi.fn(async () => {});
      const runExec = vi.fn(async (_prompt: string | undefined, _opts: RawTuiExecOptions) => {});
      const runAcp = vi.fn(async () => {});
      const program = createTuiProgram({
        version: '0.4.14',
        launchTui,
        runExec,
        runAcp,
        runLogin: async () => {},
        runLogout: async () => {},
        runUpdate: async () => {},
      });
      program.exitOverride();
      program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
      return { program, launchTui, runExec, runAcp };
    };

    const p1 = makeProgram();
    await p1.program.parseAsync([
      'node',
      'ncode',
      'exec',
      '--context-mode',
      'tail',
      '--structural-guards',
      '--tool-output-mode',
      'filter',
      '--tool-output-min-bytes',
      '16384',
      '--tool-output-filter-model',
      'minimax/DeepSeek-Flash',
      '--tool-output-filter-effort',
      'low',
      '--advisor',
      'minimax/MiniMax-M4',
      '--advisor-mode',
      'guarded',
      '--advisor-effort',
      'max',
      '--advisor-horizon-steps',
      '25',
      '--advisor-plan-style',
      'conditional',
      '--advisor-max-calls',
      '4',
      'diagnose failure',
    ]);
    expect(p1.runExec).toHaveBeenCalledWith(
      'diagnose failure',
      expect.objectContaining({
        contextMode: 'tail',
        structuralGuards: true,
        toolOutputMode: 'filter',
        toolOutputMinBytes: 16_384,
        toolOutputFilterModel: 'minimax/DeepSeek-Flash',
        toolOutputFilterEffort: 'low',
        advisor: 'minimax/MiniMax-M4',
        advisorMode: 'guarded',
        advisorEffort: 'max',
        advisorHorizonSteps: 25,
        advisorPlanStyle: 'conditional',
        advisorMaxCalls: 4,
      }),
    );

    const p2 = makeProgram();
    await p2.program.parseAsync([
      'node',
      'ncode',
      '--tool-output-mode',
      'stub',
      '--tool-output-min-bytes',
      '4096',
      '--structural-guards',
      'interactive stub task',
    ]);
    expect(p2.launchTui).toHaveBeenCalledWith(
      expect.objectContaining({
        contextStrategyPayload: {
          toolOutputMode: 'stub',
          toolOutputMinBytes: 4096,
          structuralGuards: true,
        },
      }),
    );

    const p3 = makeProgram();
    await p3.program.parseAsync([
      'node',
      'ncode',
      'acp',
      '--tool-output-mode',
      'filter',
      '--tool-output-filter-model',
      'minimax/DeepSeek-Flash',
      '--tool-output-filter-effort',
      'medium',
      '--tool-output-min-bytes',
      '12288',
      '--structural-guards',
    ]);
    expect(p3.runAcp).toHaveBeenCalledWith(
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      false,
      false,
      undefined,
      undefined,
      {
        toolOutputMode: 'filter',
        toolOutputFilterModel: 'minimax/DeepSeek-Flash',
        toolOutputFilterEffort: 'medium',
        toolOutputMinBytes: 12_288,
        structuralGuards: true,
      },
    );
  });

  it('expands --context-preset (standard, guarded, distilled) and lets explicit flags override cleanly', async () => {
    const makeProgram = () => {
      const launchTui = vi.fn(async () => {});
      const runExec = vi.fn(async (_prompt: string | undefined, _opts: RawTuiExecOptions) => {});
      const runAcp = vi.fn(async () => {});
      const program = createTuiProgram({
        version: '0.4.14',
        launchTui,
        runExec,
        runAcp,
        runLogin: async () => {},
        runLogout: async () => {},
        runUpdate: async () => {},
      });
      program.exitOverride();
      program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
      return { program, launchTui, runExec, runAcp };
    };

    const pStandard = makeProgram();
    await pStandard.program.parseAsync(['node', 'ncode', '--context-preset', 'standard', 'run']);
    expect(pStandard.launchTui).toHaveBeenCalledWith(
      expect.objectContaining({
        contextStrategy: 'raw',
        contextStrategyPayload: {
          contextMode: 'raw',
          toolOutputMode: 'raw',
          structuralGuards: false,
        },
      }),
    );

    const pGuarded = makeProgram();
    await pGuarded.program.parseAsync(['node', 'ncode', '--context-preset', 'guarded', 'run']);
    expect(pGuarded.launchTui).toHaveBeenCalledWith(
      expect.objectContaining({
        contextStrategyPayload: {
          toolOutputMode: 'stub',
          structuralGuards: true,
        },
      }),
    );

    const pDistilled = makeProgram();
    await pDistilled.program.parseAsync(['node', 'ncode', '--context-preset', 'distilled', 'run']);
    expect(pDistilled.launchTui).toHaveBeenCalledWith(
      expect.objectContaining({
        contextStrategyPayload: {
          toolOutputMode: 'filter',
          structuralGuards: true,
        },
      }),
    );

    // Explicit flags override preset defaults on interactive, exec, and acp.
    const pOverrideInteractive = makeProgram();
    await pOverrideInteractive.program.parseAsync([
      'node',
      'ncode',
      '--context-preset',
      'guarded',
      '--tool-output-mode',
      'filter',
      '--no-structural-guards',
      '--context-mode',
      'tail',
      'run',
    ]);
    expect(pOverrideInteractive.launchTui).toHaveBeenCalledWith(
      expect.objectContaining({
        contextStrategy: 'tail',
        contextStrategyPayload: {
          contextMode: 'tail',
          toolOutputMode: 'filter',
          structuralGuards: false,
        },
      }),
    );

    const pOverrideStandard = makeProgram();
    await pOverrideStandard.program.parseAsync([
      'node',
      'ncode',
      '--context-preset',
      'standard',
      '--structural-guards',
      '--tool-output-mode',
      'stub',
      'run',
    ]);
    expect(pOverrideStandard.launchTui).toHaveBeenCalledWith(
      expect.objectContaining({
        contextStrategyPayload: {
          contextMode: 'raw',
          toolOutputMode: 'stub',
          structuralGuards: true,
        },
      }),
    );

    const pAcpPreset = makeProgram();
    await pAcpPreset.program.parseAsync([
      'node',
      'ncode',
      'acp',
      '--context-preset',
      'distilled',
      '--tool-output-min-bytes',
      '8192',
    ]);
    expect(pAcpPreset.runAcp).toHaveBeenCalledWith(
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      false,
      false,
      undefined,
      undefined,
      {
        toolOutputMode: 'filter',
        structuralGuards: true,
        toolOutputMinBytes: 8_192,
      },
    );
  });

  it('inherits root strategy options into exec and acp via mergeContextStrategyCliOptions', async () => {
    expect(CONTEXT_STRATEGY_CLI_KEYS).toContain('contextPreset');
    expect(CONTEXT_STRATEGY_CLI_KEYS).toContain('toolOutputMode');
    expect(CONTEXT_STRATEGY_CLI_KEYS).toContain('structuralGuards');

    expect(
      mergeContextStrategyCliOptions(
        { structuralGuards: false, toolOutputMinBytes: 4096 },
        { contextPreset: 'guarded', structuralGuards: true, contextMode: 'tail' },
      ),
    ).toEqual({
      contextPreset: 'guarded',
      contextMode: 'tail',
      structuralGuards: false,
      toolOutputMinBytes: 4096,
    });

    const runExec = vi.fn(async (_prompt: string | undefined, _opts: RawTuiExecOptions) => {});
    const program = createTuiProgram({
      version: '0.4.14',
      launchTui: async () => {},
      runExec,
      runAcp: async () => {},
      runLogin: async () => {},
      runLogout: async () => {},
      runUpdate: async () => {},
    });
    await program.parseAsync([
      'node',
      'ncode',
      '--context-preset',
      'guarded',
      '--tool-output-min-bytes',
      '4096',
      'exec',
      '--no-structural-guards',
      'inherit check',
    ]);
    expect(runExec).toHaveBeenCalledTimes(1);
    const [prompt, execOpts] = runExec.mock.calls[0]!;
    const invocation = await resolveTuiExecInvocation(prompt, execOpts, async () => '');
    expect(invocation.contextStrategyPayload).toEqual({
      toolOutputMode: 'stub',
      toolOutputMinBytes: 4096,
      structuralGuards: false,
    });
  });

  it('keeps --help lean (hides advanced tunables) and rejects pruned flags', async () => {
    const makeProgram = () => {
      const program = createTuiProgram({
        version: '0.4.14',
        launchTui: async () => {},
        runExec: async () => {},
        runAcp: async () => {},
        runLogin: async () => {},
        runLogout: async () => {},
        runUpdate: async () => {},
      });
      program.exitOverride();
      program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
      return program;
    };

    const program = makeProgram();
    const execCommand = program.commands.find((cmd) => cmd.name() === 'exec')!;
    for (const help of [program.helpInformation(), execCommand.helpInformation()]) {
      expect(help).toContain('--context-preset');
      expect(help).toContain('--tool-output-mode');
      expect(help).toContain('--structural-guards');
      expect(help).not.toContain('--no-structural-guards');
      expect(help).toContain('--proactive-compaction');
      expect(help).not.toContain('--no-proactive-compaction');
      expect(help).not.toContain('--tool-output-min-bytes');
      expect(help).not.toContain('--tool-output-filter-model');
      expect(help).not.toContain('--tool-output-filter-effort');
      expect(help).not.toContain('--advisor-horizon-steps');
      expect(help).not.toContain('--advisor-plan-style');
      expect(help).not.toContain('--advisor-max-calls');
    }

    const prunedFlags = [
      '--skeptic-review',
      '--skeptic-model',
      '--skeptic-effort',
      '--skeptic-max-rounds',
      '--cache-break-telemetry',
      '--advisor-conditional-plan',
      '--context-stubs',
      '--context-stubs-min-bytes',
      '--input-filter',
      '--input-filter-model',
      '--input-filter-effort',
      '--input-filter-min-bytes',
    ];
    for (const flag of prunedFlags) {
      await expect(makeProgram().parseAsync(['node', 'ncode', flag, 'task'])).rejects.toThrow();
      await expect(
        makeProgram().parseAsync(['node', 'ncode', 'exec', flag, 'task']),
      ).rejects.toThrow();
    }
  });
});
