import { describe, expect, it } from 'vitest';
import {
  TASK_PRESET_OPTION_DESCRIPTION,
  resolveInteractiveLaunchRequest,
} from '../../src/cli/contract.js';
import { createTuiProgram, type TuiInteractiveLaunchRequest } from '../../src/cli/program.js';
import { resolveTuiExecInvocation, type RawTuiExecOptions } from '../../src/headless/invocation.js';

describe('CLI --preset flag parsing & routing', () => {
  function makeProgram() {
    let interactiveRequest: TuiInteractiveLaunchRequest | undefined;
    let execRequest: { prompt: string | undefined; options: RawTuiExecOptions } | undefined;

    const program = createTuiProgram({
      version: '0.7.10-test',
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

  it('expands all 5 built-in presets on interactive launch', async () => {
    const cases = [
      {
        id: 'pr',
        expected: {
          preset: 'pr',
          model: 'minimax/DeepSeek-Flash',
          effort: 'high',
          contextLimit: 1_000_000,
          advisor: 'minimax/MiniMax-M4',
          ptc: false,
          contextMode: undefined,
          advisorEffort: 'max',
        },
      },
      {
        id: 'coder',
        expected: {
          preset: 'coder',
          model: 'minimax/DeepSeek-Flash',
          effort: 'high',
          contextLimit: 1_000_000,
          advisor: 'minimax/MiniMax-M4',
          ptc: false,
          contextMode: 'coder',
          advisorEffort: 'max',
        },
      },
      {
        id: 'deep',
        expected: {
          preset: 'deep',
          model: 'minimax/MiniMax-M4',
          effort: 'max',
          contextLimit: 1_000_000,
          advisor: 'off',
          ptc: false,
          contextMode: 'coder',
          advisorEffort: undefined,
        },
      },
      {
        id: 'explore',
        expected: {
          preset: 'explore',
          model: 'minimax/DeepSeek-Flash',
          effort: 'high',
          contextLimit: 1_000_000,
          advisor: 'off',
          ptc: false,
          contextMode: 'mini',
          advisorEffort: undefined,
        },
      },
      {
        id: 'fast',
        expected: {
          preset: 'fast',
          model: 'minimax/DeepSeek-Flash',
          effort: 'low',
          contextLimit: 400_000,
          advisor: 'off',
          ptc: true,
          contextMode: undefined,
          advisorEffort: undefined,
        },
      },
    ] as const;

    for (const testCase of cases) {
      const cli = makeProgram();
      await cli.program.parseAsync(['node', 'ncode', '--preset', testCase.id, 'task'], {
        from: 'node',
      });
      const req = cli.getInteractive();
      expect(req?.preset).toBe(testCase.expected.preset);
      expect(req?.model).toBe(testCase.expected.model);
      expect(req?.effort).toBe(testCase.expected.effort);
      expect(req?.contextLimit).toBe(testCase.expected.contextLimit);
      expect(req?.advisor).toBe(testCase.expected.advisor);
      expect(req?.ptc).toBe(testCase.expected.ptc);
      expect(req?.contextMode).toBe(testCase.expected.contextMode);
      expect(req?.contextStrategyPayload?.advisorEffort).toBe(testCase.expected.advisorEffort);
    }
  });

  it('lets explicit CLI flags override preset defaults cleanly', async () => {
    const cli = makeProgram();
    await cli.program.parseAsync(
      ['node', 'ncode', '--preset', 'coder', '--ptc', '--advisor', 'off', 'ship it'],
      { from: 'node' },
    );
    expect(cli.getInteractive()).toMatchObject({
      preset: 'coder',
      contextMode: 'coder',
      model: 'minimax/DeepSeek-Flash',
      effort: 'high',
      advisor: 'off',
      ptc: true,
    });

    // Overriding --model drops the preset's model-specific effort unless --effort is also given.
    const overrideModel = resolveInteractiveLaunchRequest('ship', {
      preset: 'fast',
      model: 'minimax/MiniMax-M4',
    });
    expect(overrideModel.model).toBe('minimax/MiniMax-M4');
    expect(overrideModel.effort).toBeUndefined();
    expect(overrideModel.ptc).toBe(true);
  });

  it('rejects non-standard preset modes with --continue and rejects unknown preset names', () => {
    expect(() =>
      resolveInteractiveLaunchRequest(undefined, { preset: 'coder', continue: true }),
    ).toThrow(/--mode coder requires a new Session/u);

    expect(() => resolveInteractiveLaunchRequest(undefined, { preset: 'bogus' })).toThrow(
      /Unknown --preset "bogus"/u,
    );

    // `pr` uses standard mode, so --continue is allowed.
    const prContinue = resolveInteractiveLaunchRequest(undefined, {
      preset: 'pr',
      continue: true,
    });
    expect(prContinue.preset).toBe('pr');
    expect(prContinue.continueLatestSession).toBe(true);
  });

  it('expands --preset in ncode exec and preserves explicit overrides', async () => {
    const cli = makeProgram();
    await cli.program.parseAsync(['node', 'ncode', 'exec', '--preset', 'coder', 'fix tests'], {
      from: 'node',
    });
    const resolved = await resolveTuiExecInvocation(
      cli.getExec()?.prompt,
      cli.getExec()!.options,
      async () => '',
    );
    expect(resolved.preset).toBe('coder');
    expect(resolved.contextMode).toBe('coder');
    expect(resolved.model).toBe('minimax/DeepSeek-Flash');
    expect(resolved.effort).toBe('high');
    expect(resolved.contextLimit).toBe(1_000_000);
    expect(resolved.advisor).toEqual({
      enabled: true,
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      thinking: { effort: 'max' },
    });
    expect(resolved.contextStrategyPayload?.advisorEffort).toBe('max');
    expect(resolved.ptc).toBe(false);

    const override = makeProgram();
    await override.program.parseAsync(
      ['node', 'ncode', 'exec', '--preset', 'fast', '--no-ptc', '--effort', 'medium', 'scan'],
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
  });

  it('expands --preset and --mode in ncode acp and preserves explicit overrides', async () => {
    let acpCall: unknown[] | undefined;
    const program = createTuiProgram({
      version: '0.7.10-test',
      launchTui: async () => undefined,
      runExec: async () => undefined,
      runAcp: async (...args) => {
        acpCall = args;
      },
      runLogin: async () => undefined,
      runLogout: async () => undefined,
      runUpdate: async () => undefined,
    });

    await program.parseAsync(['node', 'ncode', 'acp', '--preset', 'coder'], { from: 'node' });
    expect(acpCall).toBeDefined();
    expect(acpCall?.[2]).toBe(false); // ptc from coder preset
    expect(acpCall?.[9]).toMatchObject({
      advisorModel: 'minimax/MiniMax-M4',
      advisorEffort: 'max',
    });
    expect(acpCall?.[10]).toEqual({
      preset: 'coder',
      contextMode: 'coder',
      defaultModel: 'minimax/DeepSeek-Flash',
      defaultEffort: 'high',
      defaultContextLimit: 1_000_000,
    });

    acpCall = undefined;
    await program.parseAsync(
      ['node', 'ncode', 'acp', '--preset', 'coder', '--ptc', '--advisor', 'off', '--mode', 'mini'],
      { from: 'node' },
    );
    expect(acpCall?.[2]).toBe(true);
    expect(acpCall?.[9]).toMatchObject({ advisorMode: 'off' });
    expect(acpCall?.[10]).toEqual({
      preset: 'coder',
      contextMode: 'mini',
      defaultModel: 'minimax/DeepSeek-Flash',
      defaultEffort: 'high',
      defaultContextLimit: 1_000_000,
    });
  });

  it('exposes --preset help text on root, exec, and acp commands', () => {
    const { program } = makeProgram();
    const execCommand = program.commands.find((cmd) => cmd.name() === 'exec')!;
    const acpCommand = program.commands.find((cmd) => cmd.name() === 'acp')!;
    const normalize = (help: string) => help.replace(/\s+/gu, ' ');
    expect(normalize(program.helpInformation())).toContain(TASK_PRESET_OPTION_DESCRIPTION);
    expect(normalize(execCommand.helpInformation())).toContain(TASK_PRESET_OPTION_DESCRIPTION);
    expect(normalize(acpCommand.helpInformation())).toContain(TASK_PRESET_OPTION_DESCRIPTION);
  });
});
