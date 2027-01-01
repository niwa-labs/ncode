import { describe, expect, it, vi } from 'vitest';
import type { CliService } from '@mavis/local-runtime-v2/process-local';

import { createTuiProgram, type TuiInteractiveLaunchRequest } from '../../src/cli/program.js';
import { resolveTuiExecInvocation, type RawTuiExecOptions } from '../../src/headless/invocation.js';
import { TuiRuntimeAdapter } from '../../src/runtime/adapter.js';
import { resolveRestartArguments } from '../../src/tui/launcher.js';

async function parse(...args: string[]) {
  const seen: {
    tui?: TuiInteractiveLaunchRequest;
    exec?: RawTuiExecOptions;
    acp?: unknown;
  } = {};
  const program = createTuiProgram({
    version: '0.0.0-test',
    launchTui: async (request) => {
      seen.tui = request;
    },
    runExec: async (_prompt, options) => {
      seen.exec = options;
    },
    runAcp: async (...values) => {
      seen.acp = values[8];
    },
    runLogin: async () => undefined,
    runLogout: async () => undefined,
    runUpdate: async () => undefined,
  });
  program.exitOverride().configureOutput({ writeErr: () => undefined });
  for (const command of program.commands)
    command.exitOverride().configureOutput({ writeErr: () => undefined });
  await program.parseAsync(['node', 'ncode', ...args], { from: 'node' });
  return seen;
}

describe('--minimax-services', () => {
  it('reaches the TUI, exec and acp, before or after the subcommand', async () => {
    expect((await parse('--minimax-services', 'hi')).tui).toMatchObject({
      minimaxServices: true,
    });
    expect((await parse('hi')).tui).not.toHaveProperty('minimaxServices');
    for (const args of [
      ['exec', '--no-minimax-services', 'hi'],
      ['--no-minimax-services', 'exec', 'hi'],
    ]) {
      const options = (await parse(...args)).exec!;
      expect(await resolveTuiExecInvocation('hi', options, async () => '')).toMatchObject({
        minimaxServices: false,
      });
    }
    expect((await parse('acp', '--minimax-services')).acp).toEqual({
      minimaxServices: true,
    });
    await expect(parse('--minimax-services', '--no-minimax-services')).rejects.toThrow(
      /cannot be used together/,
    );
  });

  it('survives a restart of the TUI', () => {
    expect(resolveRestartArguments('/bin/ncode', ['ncode', '--no-minimax-services'], 's1')).toEqual(
      ['--no-minimax-services', '--session', 's1'],
    );
  });
});

describe('the choice of a launch in the Runtime', () => {
  function setup(override: boolean | undefined, methods: Record<string, unknown> = {}) {
    const order: string[] = [];
    const setSessionMinimaxServices = vi.fn(async () => void order.push('choice'));
    const service = {
      setSessionMinimaxServices,
      sendMessage: vi.fn(async () => {
        order.push('message');
        return { ok: true, source: (async function* () {})() };
      }),
      ...methods,
    } as unknown as CliService;
    const adapter = new TuiRuntimeAdapter(service, {
      ...(override === undefined ? {} : { minimaxServicesOverride: override }),
    });
    const send = async (id = 's1') => {
      for await (const _event of adapter.sendMessage({
        id,
        content: 'hi',
      } as never))
        void _event;
    };
    return { adapter, order, send, setSessionMinimaxServices };
  }

  it('is stated before the Turn; no choice is stated once to clear an earlier one', async () => {
    const chosen = setup(false);
    await chosen.send();
    expect(chosen.setSessionMinimaxServices).toHaveBeenCalledWith('s1', false);
    expect(chosen.order).toEqual(['choice', 'message']);

    const plain = setup(undefined);
    await plain.send();
    await plain.send();
    expect(plain.setSessionMinimaxServices.mock.calls).toEqual([['s1', undefined]]);
  });

  it('fails instead of being ignored by a daemon that does not know it', async () => {
    const missing = {
      setSessionMinimaxServices: vi.fn(async () => {
        throw new Error('unknown');
      }),
    };
    await expect(setup(false, missing).send()).rejects.toThrow(/Restart the NCode daemon/);
    await expect(setup(undefined, missing).send()).resolves.toBeUndefined();
  });

  it('gives way to a choice saved in the menu', async () => {
    const groups = {
      webSearch: true,
      media: true,
      cloudTools: true,
      webFetch: true,
      subagents: true,
    };
    const { adapter, setSessionMinimaxServices } = setup(true, {
      getToolSettings: async () => ({
        minimaxServices: { enabled: false, saved: false, source: 'config' },
        groups,
      }),
      setToolSetting: async () => ({
        minimaxServices: { enabled: false, saved: false, source: 'config' },
        groups,
      }),
    });
    expect((await adapter.getToolSettings('s1'))?.minimaxServices).toEqual({
      enabled: true,
      saved: false,
      source: 'session',
    });
    await adapter.setToolSetting('minimaxServices', false, 's1');
    expect(setSessionMinimaxServices).toHaveBeenLastCalledWith('s1', undefined);
    expect((await adapter.getToolSettings('s1'))?.minimaxServices.enabled).toBe(false);
  });
});
