import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { runTuiCli } from '../../src/cli/main.js';
import { formatTuiExitMessage, formatTuiSessionHint } from '../../src/tui/launcher.js';
import {
  createEmbeddedRuntimeHost,
  projectEmbeddedRuntimeConfig,
} from '../../src/runtime/embedded-host.js';

const cleanupDirs: string[] = [];

afterEach(async () => {
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('public --bunny CLI enablement without mutating config.yaml', () => {
  it('exposes --bunny by default in public builds and launches TUI with bunny=true without writing config.yaml', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ncode-cli-bunny-'));
    cleanupDirs.push(dataDir);
    const configPath = join(dataDir, 'config.yaml');
    const initialYaml = 'defaultModel: minimax/MiniMax-M3\n';
    await writeFile(configPath, initialYaml, 'utf8');

    const outStream = {
      destroyed: false,
      writableEnded: false,
      write: (_value: string, callback?: (error?: Error | null) => void) => {
        callback?.(null);
        return true;
      },
    };
    const launchTui = vi.fn(async () => undefined);
    await runTuiCli({
      processRef: {
        title: 'node',
        argv: ['node', 'ncode', '--bunny'],
        env: {},
        versions: { node: process.versions.node },
        stdout: outStream,
        stderr: outStream,
        exit: () => undefined,
      },
      launchTui,
      configureNetworkProxy: () => undefined,
    });

    expect(launchTui).toHaveBeenCalledWith(expect.objectContaining({ bunny: true }));
    await expect(readFile(configPath, 'utf8')).resolves.toBe(initialYaml);
  });

  it('enables bunny in-memory in createEmbeddedRuntimeHost when defaultAgentName is bunny while leaving config.yaml untouched', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ncode-embedded-bunny-'));
    cleanupDirs.push(dataDir);
    const configPath = join(dataDir, 'config.yaml');
    const initialYaml = 'bunny:\n  enabled: false\n';
    await writeFile(configPath, initialYaml, 'utf8');

    const baseConfig = {
      dataDir,
      provider: {},
      bunny: { enabled: false },
    };
    const projected = projectEmbeddedRuntimeConfig(
      baseConfig as never,
      { isInternalBuild: false },
      false,
      true,
    );
    expect(projected.bunny?.enabled).toBe(true);
    expect(baseConfig.bunny.enabled).toBe(false);

    let capturedConfigGetter: (() => { bunny?: { enabled?: boolean } }) | undefined;
    await createEmbeddedRuntimeHost(
      {
        dataDir,
        defaultAgentName: 'bunny',
        configGetter: () => baseConfig as never,
      },
      async (factoryOptions) => {
        capturedConfigGetter = factoryOptions.configGetter as
          | (() => { bunny?: { enabled?: boolean } })
          | undefined;
        return {
          dataDir,
          ready: Promise.resolve(),
          apiHost: {
            ensureBuiltinAgents: vi.fn(async () => undefined),
            close: vi.fn(async () => undefined),
          },
          cliService: {} as never,
        } as never;
      },
    );

    expect(capturedConfigGetter?.().bunny?.enabled).toBe(true);
    expect(baseConfig.bunny.enabled).toBe(false);
    await expect(readFile(configPath, 'utf8')).resolves.toBe(initialYaml);
  });

  it('includes --bunny in the exit resume hint for Bunny sessions while leaving standard sessions unchanged', () => {
    expect(formatTuiSessionHint('mvs_abc123', 'astrum', true)).toBe(
      '\nContinue this session with:\n  ncode --profile astrum --bunny --session mvs_abc123\n',
    );
    expect(formatTuiSessionHint('mvs_abc123', undefined, true)).toBe(
      '\nContinue this session with:\n  ncode --bunny --session mvs_abc123\n',
    );
    expect(formatTuiSessionHint('mvs_abc123', 'astrum', false)).toBe(
      '\nContinue this session with:\n  ncode --profile astrum --session mvs_abc123\n',
    );
    expect(formatTuiExitMessage('mvs_abc123', 'astrum', true)).toContain(
      'ncode --profile astrum --bunny --session mvs_abc123',
    );
  });
});
