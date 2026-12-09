import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CreateLocalRuntimeHostOptions } from '@mavis/local-runtime-v2/process-local';

import { PTC_OPTION_DESCRIPTION } from '../../src/cli/contract.js';
import { createTuiProgram, type TuiInteractiveLaunchRequest } from '../../src/cli/program.js';
import { resolveTuiExecInvocation, type RawTuiExecOptions } from '../../src/headless/invocation.js';
import { createTuiRuntime } from '../../src/runtime/lifecycle.js';
import { resolveRestartArguments } from '../../src/tui/launcher.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('CLI --ptc flag parsing & help', () => {
  function makeProgram() {
    let interactiveRequest: TuiInteractiveLaunchRequest | undefined;
    let execRequest: { prompt: string | undefined; options: RawTuiExecOptions } | undefined;
    let acpPtc: boolean | undefined;

    const program = createTuiProgram({
      version: '0.7.10-test',
      launchTui: async (request) => {
        interactiveRequest = request;
      },
      runExec: async (prompt, commandOptions) => {
        execRequest = { prompt, options: commandOptions };
      },
      runAcp: async (_lane, _overrides, ptc) => {
        acpPtc = ptc;
      },
      runLogin: async () => undefined,
      runLogout: async () => undefined,
      runUpdate: async () => undefined,
    });

    return {
      program,
      getInteractive: () => interactiveRequest,
      getExec: () => execRequest,
      getAcpPtc: () => acpPtc,
    };
  }

  it('parses --ptc on root ncode, ncode exec, and ncode acp', async () => {
    const root = makeProgram();
    await root.program.parseAsync(['node', 'ncode', '--ptc', 'hello'], { from: 'node' });
    expect(root.getInteractive()).toMatchObject({ initialPrompt: 'hello', ptc: true });

    const exec = makeProgram();
    await exec.program.parseAsync(['node', 'ncode', 'exec', '--ptc', 'inspect repo'], { from: 'node' });
    expect(exec.getExec()?.options.ptc).toBe(true);
    const resolved = await resolveTuiExecInvocation(
      exec.getExec()?.prompt,
      exec.getExec()!.options,
      async () => '',
    );
    expect(resolved.ptc).toBe(true);

    const acp = makeProgram();
    await acp.program.parseAsync(['node', 'ncode', 'acp', '--ptc'], { from: 'node' });
    expect(acp.getAcpPtc()).toBe(true);
  });

  it('defaults --ptc to off when omitted', async () => {
    const root = makeProgram();
    await root.program.parseAsync(['node', 'ncode', 'hello'], { from: 'node' });
    expect(root.getInteractive()?.ptc).toBeUndefined();

    const exec = makeProgram();
    await exec.program.parseAsync(['node', 'ncode', 'exec', 'inspect repo'], { from: 'node' });
    const resolved = await resolveTuiExecInvocation(
      exec.getExec()?.prompt,
      exec.getExec()!.options,
      async () => '',
    );
    expect(resolved.ptc).toBeUndefined();

    const acp = makeProgram();
    await acp.program.parseAsync(['node', 'ncode', 'acp'], { from: 'node' });
    expect(acp.getAcpPtc()).toBeUndefined();

    const acpNoPtc = makeProgram();
    await acpNoPtc.program.parseAsync(['node', 'ncode', 'acp', '--no-ptc'], { from: 'node' });
    expect(acpNoPtc.getAcpPtc()).toBe(false);
  });

  it('exposes upstream --ptc help text on root, exec, and acp', () => {
    const { program } = makeProgram();
    const execCommand = program.commands.find((cmd) => cmd.name() === 'exec')!;
    const acpCommand = program.commands.find((cmd) => cmd.name() === 'acp')!;
    const normalize = (help: string) => help.replace(/\s+/gu, ' ');
    expect(normalize(program.helpInformation())).toContain(PTC_OPTION_DESCRIPTION);
    expect(normalize(execCommand.helpInformation())).toContain(PTC_OPTION_DESCRIPTION);
    expect(normalize(acpCommand.helpInformation())).toContain(PTC_OPTION_DESCRIPTION);
  });

  it('preserves --ptc in resolveRestartArguments and ignores --ptc after -- or as an option value', () => {
    const args = resolveRestartArguments('/usr/local/bin/ncode', ['/usr/local/bin/ncode', '--ptc']);
    expect(args).toContain('--ptc');

    const afterDoubleDash = resolveRestartArguments('/usr/local/bin/ncode', [
      '/usr/local/bin/ncode',
      '--',
      '--ptc',
    ]);
    expect(afterDoubleDash).not.toContain('--ptc');

    const asOptionValue = resolveRestartArguments('/usr/local/bin/ncode', [
      '/usr/local/bin/ncode',
      '--system-prompt',
      '--ptc',
    ]);
    // Preserves `--system-prompt --ptc` as the prompt value without adding a standalone `--ptc` flag.
    expect(asOptionValue).toEqual(['--system-prompt', '--ptc']);

    const inPromptPositional = resolveRestartArguments('/usr/local/bin/ncode', [
      '/usr/local/bin/ncode',
      'explain',
      '--ptc',
    ]);
    expect(inPromptPositional).not.toContain('--ptc');
  });
});

describe('createTuiRuntime ptcLaunchOverride & process-local /ptc toggle', () => {
  it('enables beta.runCode in-process without mutating config.yaml and supports toggling', async () => {
    const dataDir = makeTempDir('ncode-ptc-data-');
    const workspaceDir = makeTempDir('ncode-ptc-ws-');
    const configPath = path.join(dataDir, 'config.yaml');
    const initialYaml = 'beta:\n  runCode: false\n';
    writeFileSync(configPath, initialYaml, 'utf8');

    let capturedConfigGetter: CreateLocalRuntimeHostOptions['configGetter'];
    const runtime = await createTuiRuntime(
      {
        dataDir,
        workspaceDir,
        version: '0.7.10-test',
        surface: 'headless',
        noDaemon: true,
        ptcLaunchOverride: true,
        diagnosticUploadsEnabled: false,
        metricsEnabled: false,
      },
      {
        getConfig: () =>
          ({
            dataDir,
            beta: { runCode: false, mcodeTools: false },
          }) as never,
        factory: (hostOptions) => {
          capturedConfigGetter = hostOptions.configGetter;
          return {
            ready: Promise.resolve(),
            cliService: {} as never,
            apiHost: {
              ensureBuiltinAgents: vi.fn(async () => undefined),
              close: vi.fn(async () => undefined),
            } as never,
          } as never;
        },
        createBrowserProvider: () => undefined as never,
        prepareMcodeToolsIntegration: async () => ({
          ready: false,
          ensureCommandPath: () => undefined,
          dispose: async () => undefined,
        }),
      },
    );

    expect(capturedConfigGetter?.().beta?.runCode).toBe(true);
    expect(runtime.getPtcMode?.()).toEqual({ enabled: true, launchOverride: true });

    // Toggling via /ptc off and /ptc on changes the process-level configGetter
    // without touching config.yaml on disk.
    expect(runtime.setPtcMode?.(false)).toBe(false);
    expect(capturedConfigGetter?.().beta?.runCode).toBe(false);
    expect(runtime.getPtcMode?.()).toEqual({ enabled: false, launchOverride: true });

    expect(runtime.setPtcMode?.(true)).toBe(true);
    expect(capturedConfigGetter?.().beta?.runCode).toBe(true);

    expect(existsSync(configPath)).toBe(true);
    expect(readFileSync(configPath, 'utf8')).toBe(initialYaml);
  });
});
