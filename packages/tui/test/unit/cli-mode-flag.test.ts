import { describe, expect, it, vi } from 'vitest';
import {
  PROMPT_TIER_OPTION_DESCRIPTION,
  TASK_MODE_OPTION_DESCRIPTION,
  resolveInteractiveLaunchRequest,
} from '../../src/cli/contract.js';
import { createTuiProgram, type TuiInteractiveLaunchRequest } from '../../src/cli/program.js';
import { resolveTuiExecInvocation, type RawTuiExecOptions } from '../../src/headless/invocation.js';
import { createTuiCommandCatalog } from '../../src/tui/commands/catalog.js';
import { TuiModeFlow } from '../../src/tui/controller/product/mode-flow.js';
import { TuiModePicker } from '../../src/tui/features/modes/picker.js';
import { TranscriptStore } from '../../src/tui/transcript/store.js';

describe('CLI --mode and --prompt flag parsing & routing', () => {
  function makeProgram() {
    let interactiveRequest: TuiInteractiveLaunchRequest | undefined;
    let execRequest: { prompt: string | undefined; options: RawTuiExecOptions } | undefined;

    const program = createTuiProgram({
      version: '0.5.0-test',
      launchTui: async (request) => {
        interactiveRequest = request;
      },
      runExec: async (prompt, commandOptions) => {
        execRequest = { prompt, options: commandOptions };
      },
      runAcp: async () => undefined,
      runLogin: async () => undefined,
      runLogout: async () => undefined,
      runUpdate: async () => undefined,
    });

    return {
      program,
      getInteractive: () => interactiveRequest,
      getExec: () => execRequest,
    };
  }

  it('expands all 5 built-in modes on interactive launch', async () => {
    const cases = [
      {
        id: 'default',
        expected: {
          mode: 'default',
          model: 'minimax/DeepSeek-Flash',
          effort: 'xhigh',
          contextLimit: 1_000_000,
          advisor: 'minimax/MiniMax-M4',
          ptc: false,
          contextMode: undefined,
          advisorEffort: 'max',
        },
      },
      {
        id: 'build',
        expected: {
          mode: 'build',
          model: 'minimax/DeepSeek-Flash',
          effort: 'xhigh',
          contextLimit: 400_000,
          advisor: 'minimax/MiniMax-M4',
          ptc: false,
          contextMode: 'core',
          advisorEffort: 'max',
          advisorMode: 'tool',
        },
      },
      {
        id: 'deep',
        expected: {
          mode: 'deep',
          model: 'minimax/DeepSeek-Flash',
          effort: 'max',
          contextLimit: 1_000_000,
          advisor: 'minimax/MiniMax-M4',
          ptc: false,
          contextMode: 'core',
          advisorEffort: 'max',
          advisorMode: 'verify',
        },
      },
      {
        id: 'explore',
        expected: {
          mode: 'explore',
          model: 'minimax/DeepSeek-Flash',
          effort: 'high',
          contextLimit: 400_000,
          advisor: 'off',
          ptc: false,
          contextMode: 'mini',
          advisorEffort: undefined,
          advisorMode: 'off',
        },
      },
      {
        id: 'fast',
        expected: {
          mode: 'fast',
          model: 'minimax/DeepSeek-Flash',
          effort: 'low',
          contextLimit: 400_000,
          advisor: 'off',
          ptc: true,
          contextMode: 'mini',
          advisorEffort: undefined,
        },
      },
    ] as const;

    for (const testCase of cases) {
      const cli = makeProgram();
      await cli.program.parseAsync(['node', 'ncode', '--mode', testCase.id, 'task'], {
        from: 'node',
      });
      const req = cli.getInteractive();
      expect(req?.mode).toBe(testCase.expected.mode);
      expect(req?.model).toBe(testCase.expected.model);
      expect(req?.effort).toBe(testCase.expected.effort);
      expect(req?.contextLimit).toBe(testCase.expected.contextLimit);
      expect(req?.advisor).toBe(testCase.expected.advisor);
      expect(req?.ptc).toBe(testCase.expected.ptc);
      expect(req?.contextMode).toBe(testCase.expected.contextMode);
      expect(req?.contextStrategyPayload?.advisorEffort).toBe(testCase.expected.advisorEffort);
      if ('advisorMode' in testCase.expected) {
        expect(req?.contextStrategyPayload?.advisorMode).toBe(testCase.expected.advisorMode);
      }
    }
  });

  it('lets explicit CLI flags override mode defaults cleanly', async () => {
    const cli = makeProgram();
    await cli.program.parseAsync(
      ['node', 'ncode', '--mode', 'build', '--ptc', '--advisor', 'off', 'ship it'],
      { from: 'node' },
    );
    expect(cli.getInteractive()).toMatchObject({
      mode: 'build',
      contextMode: 'core',
      model: 'minimax/DeepSeek-Flash',
      effort: 'xhigh',
      advisor: 'off',
      ptc: true,
    });

    // Overriding --model drops the mode's model-specific effort unless --effort is also given.
    const overrideModel = resolveInteractiveLaunchRequest('ship', {
      mode: 'fast',
      model: 'minimax/MiniMax-M4',
    });
    expect(overrideModel.model).toBe('minimax/MiniMax-M4');
    expect(overrideModel.effort).toBeUndefined();
    expect(overrideModel.contextMode).toBe('mini');
    expect(overrideModel.ptc).toBe(true);
  });

  it('rejects non-full mode prompt tiers with --continue and rejects unknown mode names', () => {
    expect(() =>
      resolveInteractiveLaunchRequest(undefined, { mode: 'build', continue: true }),
    ).toThrow(/--prompt core requires a new Session/u);

    expect(() => resolveInteractiveLaunchRequest(undefined, { mode: 'bogus' })).toThrow(
      /Unknown --mode "bogus"/u,
    );

    // `default` uses full prompt tier, so --continue is allowed.
    const defaultContinue = resolveInteractiveLaunchRequest(undefined, {
      mode: 'default',
      continue: true,
    });
    expect(defaultContinue.mode).toBe('default');
    expect(defaultContinue.continueLatestSession).toBe(true);
  });

  it('expands --mode in ncode exec (including fast = mini + ptc:true) and preserves explicit overrides', async () => {
    const cli = makeProgram();
    await cli.program.parseAsync(['node', 'ncode', 'exec', '--mode', 'build', 'fix tests'], {
      from: 'node',
    });
    const resolved = await resolveTuiExecInvocation(
      cli.getExec()?.prompt,
      cli.getExec()!.options,
      async () => '',
    );
    expect(resolved.mode).toBe('build');
    expect(resolved.contextMode).toBe('core');
    expect(resolved.model).toBe('minimax/DeepSeek-Flash');
    expect(resolved.effort).toBe('xhigh');
    expect(resolved.contextLimit).toBe(400_000);
    expect(resolved.advisor).toEqual({
      enabled: true,
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      thinking: { effort: 'max' },
    });
    expect(resolved.contextStrategyPayload?.advisorEffort).toBe('max');
    expect(resolved.ptc).toBe(false);

    const fastCli = makeProgram();
    await fastCli.program.parseAsync(['node', 'ncode', 'exec', '--mode', 'fast', 'triage logs'], {
      from: 'node',
    });
    const resolvedFast = await resolveTuiExecInvocation(
      fastCli.getExec()?.prompt,
      fastCli.getExec()!.options,
      async () => '',
    );
    expect(resolvedFast.mode).toBe('fast');
    expect(resolvedFast.contextMode).toBe('mini');
    expect(resolvedFast.effort).toBe('low');
    expect(resolvedFast.contextLimit).toBe(400_000);
    expect(resolvedFast.ptc).toBe(true);

    const override = makeProgram();
    await override.program.parseAsync(
      ['node', 'ncode', 'exec', '--mode', 'fast', '--no-ptc', '--effort', 'medium', 'scan'],
      { from: 'node' },
    );
    const resolvedOverride = await resolveTuiExecInvocation(
      override.getExec()?.prompt,
      override.getExec()!.options,
      async () => '',
    );
    expect(resolvedOverride.ptc).toBe(false);
    expect(resolvedOverride.effort).toBe('medium');
    expect(resolvedOverride.model).toBe('minimax/DeepSeek-Flash');
    expect(resolvedOverride.contextMode).toBe('mini');
  });

  it('expands --mode and --prompt in ncode acp (including fast = mini + ptc:true) and preserves explicit overrides', async () => {
    let acpCall: unknown[] | undefined;
    const program = createTuiProgram({
      version: '0.5.0-test',
      launchTui: async () => undefined,
      runExec: async () => undefined,
      runAcp: async (...args) => {
        acpCall = args;
      },
      runLogin: async () => undefined,
      runLogout: async () => undefined,
      runUpdate: async () => undefined,
    });

    await program.parseAsync(['node', 'ncode', 'acp', '--mode', 'build'], { from: 'node' });
    expect(acpCall).toBeDefined();
    expect(acpCall?.[2]).toBe(false); // ptc from build mode
    expect(acpCall?.[9]).toMatchObject({
      advisorModel: 'minimax/MiniMax-M4',
      advisorEffort: 'max',
    });
    expect(acpCall?.[10]).toEqual({
      mode: 'build',
      prompt: 'core',
      defaultModel: 'minimax/DeepSeek-Flash',
      defaultEffort: 'xhigh',
      defaultContextLimit: 400_000,
    });

    acpCall = undefined;
    await program.parseAsync(['node', 'ncode', 'acp', '--mode', 'fast'], { from: 'node' });
    expect(acpCall?.[2]).toBe(true); // ptc explicitly enabled for fast even with mini prompt
    expect(acpCall?.[10]).toEqual({
      mode: 'fast',
      prompt: 'mini',
      defaultModel: 'minimax/DeepSeek-Flash',
      defaultEffort: 'low',
      defaultContextLimit: 400_000,
    });

    acpCall = undefined;
    await program.parseAsync(
      ['node', 'ncode', 'acp', '--mode', 'build', '--ptc', '--advisor', 'off', '--prompt', 'mini'],
      { from: 'node' },
    );
    expect(acpCall?.[2]).toBe(true);
    expect(acpCall?.[9]).toMatchObject({ advisorMode: 'off' });
    expect(acpCall?.[10]).toEqual({
      mode: 'build',
      prompt: 'mini',
      defaultModel: 'minimax/DeepSeek-Flash',
      defaultEffort: 'xhigh',
      defaultContextLimit: 400_000,
    });
  });

  it('exposes --mode and --prompt help text on root, exec, and acp commands without --preset', () => {
    const { program } = makeProgram();
    const execCommand = program.commands.find((cmd) => cmd.name() === 'exec')!;
    const acpCommand = program.commands.find((cmd) => cmd.name() === 'acp')!;
    const normalize = (help: string) => help.replace(/\s+/gu, ' ');
    for (const help of [
      normalize(program.helpInformation()),
      normalize(execCommand.helpInformation()),
      normalize(acpCommand.helpInformation()),
    ]) {
      expect(help).toContain(TASK_MODE_OPTION_DESCRIPTION);
      expect(help).toContain(PROMPT_TIER_OPTION_DESCRIPTION);
      expect(help).not.toContain('--preset');
    }
  });
});

describe('TUI /mode slash command & TuiModeFlow', () => {
  it('resolves /mode and trailing-space /mode  to empty args and removes /preset completely', async () => {
    const modeHandler = vi.fn();
    const catalog = createTuiCommandCatalog([], { mode: modeHandler }, () => ({
      hasSession: false,
      hasParentSession: false,
      managedTokenPresent: false,
      queueEnabled: true,
      hasLiveRun: false,
      queuedCount: 0,
      canRetry: false,
    }));
    expect(catalog.resolve('/mode')?.name).toBe('mode');
    expect(catalog.resolve('/modes')?.name).toBe('mode');
    expect(catalog.resolve('/preset')).toBeUndefined();
    expect(catalog.resolve('/presets')).toBeUndefined();

    await expect(catalog.dispatch('/mode')).resolves.toMatchObject({ status: 'handled' });
    // Tab completion inserts `/mode ` with a trailing space — Enter must open the picker immediately.
    await expect(catalog.dispatch('/mode ')).resolves.toMatchObject({ status: 'handled' });
    await expect(catalog.dispatch('/mode fast')).resolves.toMatchObject({ status: 'handled' });
    await expect(catalog.dispatch('/preset')).resolves.toEqual({ status: 'unrecognized' });

    expect(modeHandler.mock.calls.map(([cmd]) => cmd)).toEqual([
      { raw: '/mode', name: 'mode', args: '' },
      { raw: '/mode', name: 'mode', args: '' },
      { raw: '/mode fast', name: 'mode', args: 'fast' },
    ]);

    const slashEntry = catalog.slashCommands.find((cmd) => cmd.name === 'mode');
    expect(slashEntry).toBeDefined();
    expect(slashEntry?.getArgumentCompletions).toBeUndefined();
  });

  it('applies fast mode (mini + ptc:true) via TuiModeFlow on welcome and empty sessions', async () => {
    const shown: unknown[] = [];
    const setContextMode = vi.fn();
    const setPtcMode = vi.fn(async (enabled: boolean) => enabled);
    const selectModel = vi.fn(async () => true);
    const selectAdvisor = vi.fn(async () => ({ enabled: false }) as never);
    const append = vi.fn();

    const flow = new TuiModeFlow({
      runtime: {
        listModels: vi.fn(async () => []),
        getAccountStatus: vi.fn(async () => ({ status: 'ready', managedTokenPresent: true, warnings: [] }) as never),
        selectModel,
        selectAdvisor,
      },
      surface: {
        show: (panel) => shown.push(panel),
        close: vi.fn(),
      },
      transcript: new TranscriptStore(),
      currentSessionId: () => undefined,
      setContextMode,
      setPtcMode,
      selectModel,
      refreshModelAndAdvisor: vi.fn(async () => undefined),
      append,
      onChanged: vi.fn(),
      isStopped: () => false,
    });

    // Empty / trailing-space args open the aligned Modes picker.
    await flow.show(' ');
    expect(shown).toHaveLength(1);
    expect(shown[0]).toBeInstanceOf(TuiModePicker);

    // Direct `/mode fast` sets prompt tier `mini` AND explicitly enables PTC (`ptc: true`).
    await flow.show('fast');
    expect(setContextMode).toHaveBeenCalledWith('mini');
    expect(setPtcMode).toHaveBeenCalledWith(true);
    expect(selectModel).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'minimax',
        modelId: 'DeepSeek-Flash',
        contextLimit: 400_000,
        thinking: { effort: 'low' },
      }),
      undefined,
    );
    expect(flow.activeModeId()).toBe('fast');
  });

  it('confirms cache reset mid-session and applies full mode settings in place without creating a new session', async () => {
    const shown: TuiModePicker[] = [];
    const close = vi.fn();
    const setContextMode = vi.fn(async () => undefined);
    const setPtcMode = vi.fn(async (enabled: boolean) => enabled);
    const selectModel = vi.fn(async () => true);
    const selectAdvisor = vi.fn(async () => ({ enabled: true }) as never);
    const selectSessionAdvisor = vi.fn(async () => ({ enabled: true }) as never);
    const setAdvisorEnabled = vi.fn(async () => true);
    const refreshModelAndAdvisor = vi.fn(async () => undefined);
    const append = vi.fn();

    const transcript = new TranscriptStore();
    transcript.upsert({
      id: 'u1',
      kind: 'user',
      status: 'succeeded',
      content: 'fix the bug',
      createdAtMs: 1,
      updatedAtMs: 1,
    });

    const flow = new TuiModeFlow({
      runtime: {
        listModels: vi.fn(async () => []),
        getAccountStatus: vi.fn(
          async () => ({ status: 'ready', managedTokenPresent: true, warnings: [] }) as never,
        ),
        selectModel,
        selectAdvisor,
        selectSessionAdvisor,
        setAdvisorEnabled,
      },
      surface: {
        show: (panel) => shown.push(panel as TuiModePicker),
        close,
      },
      transcript,
      currentSessionId: () => 'sess-active',
      setContextMode,
      setPtcMode,
      selectModel,
      refreshModelAndAdvisor,
      append,
      onChanged: vi.fn(),
      isStopped: () => false,
    });

    // Mid-session `/mode build` opens the concise Yes/No confirmation frame instead of applying silently.
    await flow.show('build');
    expect(shown).toHaveLength(1);
    expect(selectModel).not.toHaveBeenCalled();

    // Choosing "No, keep current" closes the confirmation and leaves the session untouched.
    shown[0]!.handleInput('\u001b[B');
    shown[0]!.handleInput('\r');
    expect(close).toHaveBeenCalledTimes(1);
    expect(selectModel).not.toHaveBeenCalled();
    expect(setContextMode).not.toHaveBeenCalled();
    expect(setPtcMode).not.toHaveBeenCalled();

    // Confirming with Enter (default = Yes) applies model, prompt tier, PTC, and advisor to the active session.
    await flow.show('build');
    expect(shown).toHaveLength(2);
    shown[1]!.handleInput('\r');
    await vi.waitFor(() => expect(refreshModelAndAdvisor).toHaveBeenCalledWith('sess-active'));

    expect(selectModel).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'minimax',
        modelId: 'DeepSeek-Flash',
        contextLimit: 400_000,
        thinking: { effort: 'xhigh' },
      }),
      'sess-active',
    );
    expect(setContextMode).toHaveBeenCalledWith('core', 'sess-active');
    expect(setPtcMode).toHaveBeenCalledWith(false);
    expect(setPtcMode).toHaveBeenCalledWith(false, 'sess-active');
    expect(selectSessionAdvisor).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: true,
        providerId: 'minimax',
        modelId: 'MiniMax-M4',
        thinking: { effort: 'max' },
      }),
      'sess-active',
    );
    expect(flow.activeModeId()).toBe('build');
    expect(append).toHaveBeenCalledWith(
      expect.stringContaining('Prompt cache will reset on the next turn.'),
    );
  });
});
