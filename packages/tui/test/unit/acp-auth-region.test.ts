import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ACP_API_KEY_ENV, takeAcpApiKey } from '../../src/acp/agent.js';
import type { ServeTuiAcpStdioOptions } from '../../src/acp/stdio.js';
import type { TuiAcpRuntime } from '../../src/acp/runtime.js';
import { resolveMcodeAuthEnvironment } from '../../src/auth/environment.js';
import { readTuiRegionPreference } from '../../src/auth/region-preference.js';
import { runTuiAcpCommand } from '../../src/cli/run-acp-command.js';

let dataDir: string;
let previousRegion: string | undefined;
let previousApiKey: string | undefined;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ncode-acp-auth-region-'));
  previousRegion = process.env.MAVIS_REGION;
  previousApiKey = process.env[ACP_API_KEY_ENV];
  delete process.env.MAVIS_REGION;
  delete process.env[ACP_API_KEY_ENV];
});

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (previousRegion === undefined) delete process.env.MAVIS_REGION;
  else process.env.MAVIS_REGION = previousRegion;
  if (previousApiKey === undefined) delete process.env[ACP_API_KEY_ENV];
  else process.env[ACP_API_KEY_ENV] = previousApiKey;
});

function createTestProcess() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const errChunks: string[] = [];
  stderr.on('data', (chunk: Buffer) => errChunks.push(chunk.toString()));
  return {
    processRef: {
      stdin: new PassThrough(),
      stdout,
      stderr,
      once: vi.fn(),
      off: vi.fn(),
      exit: vi.fn(),
    },
    stderrText: () => errChunks.join(''),
  };
}

describe('takeAcpApiKey', () => {
  it('reads, trims, and deletes MCODE_PROVIDER_API_KEY from env', () => {
    const env: NodeJS.ProcessEnv = { [ACP_API_KEY_ENV]: '  sk-key-123  ' };
    expect(takeAcpApiKey(env)).toBe('sk-key-123');
    expect(ACP_API_KEY_ENV in env).toBe(false);
    expect(takeAcpApiKey(env)).toBeUndefined();
  });

  it('deletes blank values and returns undefined', () => {
    const env: NodeJS.ProcessEnv = { [ACP_API_KEY_ENV]: '   ' };
    expect(takeAcpApiKey(env)).toBeUndefined();
    expect(ACP_API_KEY_ENV in env).toBe(false);
  });
});

describe('runTuiAcpCommand region switching and API key handling', () => {
  it('consumes MCODE_PROVIDER_API_KEY before createRuntime, serializes switchRegion, and remembers region', async () => {
    process.env[ACP_API_KEY_ENV] = '  sk-acp-key  ';
    process.env.MAVIS_REGION = 'cn';
    const { processRef, stderrText } = createTestProcess();
    const order: string[] = [];
    let runtimeSeq = 0;
    const createdOptions: unknown[] = [];
    const envDuringCreate: Array<string | undefined> = [];
    const regionsDuringCreate: Array<string | undefined> = [];
    const shutdownIds: number[] = [];
    const resetConfigMock = vi.fn(() => {
      order.push(`reset:${process.env.MAVIS_REGION}`);
    });

    const createRuntime = vi.fn(async (options: unknown) => {
      runtimeSeq += 1;
      const id = runtimeSeq;
      createdOptions.push(options);
      envDuringCreate.push(process.env[ACP_API_KEY_ENV]);
      regionsDuringCreate.push(process.env.MAVIS_REGION);
      order.push(`create:${id}:${process.env.MAVIS_REGION}`);
      return {
        id,
        adapter: { runtimeId: id } as unknown as TuiAcpRuntime,
      } as never;
    });

    const shutdownRuntime = vi.fn(async (rt: { id: number }) => {
      order.push(`shutdown:${rt.id}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      shutdownIds.push(rt.id);
    }) as never;

    let capturedServeOptions: ServeTuiAcpStdioOptions | undefined;
    const serve = vi.fn(async (options: ServeTuiAcpStdioOptions) => {
      capturedServeOptions = options;
      expect(options.authApiKey).toBe('sk-acp-key');
      expect(options.switchRegion).toBeDefined();
      expect(options.rememberRegion).toBeDefined();

      // Same region returns existing adapter without restarting
      const same = await options.switchRegion!('cn');
      expect((same as unknown as { runtimeId: number }).runtimeId).toBe(1);

      // Concurrent switches serialize cleanly
      const [enAdapter, cnAdapter] = await Promise.all([
        options.switchRegion!('en'),
        options.switchRegion!('cn'),
      ]);
      expect((enAdapter as unknown as { runtimeId: number }).runtimeId).toBe(2);
      expect((cnAdapter as unknown as { runtimeId: number }).runtimeId).toBe(3);

      options.rememberRegion!('en');
    });

    await runTuiAcpCommand(
      '1.2.3',
      {
        processRef,
        workspaceDir: () => '/workspace',
        prepareDataDir: async () => dataDir,
        resetConfig: resetConfigMock,
        createRuntime,
        shutdownRuntime,
        serve,
      },
      'canary',
      undefined,
      undefined,
      'work',
      true,
    );

    expect(capturedServeOptions).toBeDefined();
    expect(process.env[ACP_API_KEY_ENV]).toBeUndefined();
    expect(envDuringCreate).toEqual([undefined, undefined, undefined]);
    expect(regionsDuringCreate).toEqual(['cn', 'en', 'cn']);
    expect(createdOptions).toHaveLength(3);
    expect(createdOptions[1]).toEqual(createdOptions[0]);
    expect(createdOptions[2]).toEqual(createdOptions[0]);
    expect(resetConfigMock).toHaveBeenCalledTimes(2);
    expect(order).toEqual([
      'create:1:cn',
      'shutdown:1',
      'reset:en',
      'create:2:en',
      'shutdown:2',
      'reset:cn',
      'create:3:cn',
      'shutdown:3',
    ]);
    expect(shutdownIds).toEqual([1, 2, 3]);
    expect(readTuiRegionPreference(dataDir, resolveMcodeAuthEnvironment().buildEnv)).toBe('en');
    expect(stderrText()).toBe('');
  });

  it('writes a stderr notice without throwing when rememberRegion fails', async () => {
    const { processRef, stderrText } = createTestProcess();

    await runTuiAcpCommand('1.2.3', {
      processRef,
      prepareDataDir: async () => dataDir,
      writeRegionPreference: () => {
        throw new Error('disk full');
      },
      createRuntime: (async () => ({ adapter: {} })) as never,
      shutdownRuntime: async () => {},
      serve: async (options) => {
        options.rememberRegion?.('en');
      },
    });

    expect(stderrText()).toContain(
      '[ncode] Could not remember the account region for the next start: disk full\n',
    );
  });

  it('supports explicit --config with daemon bypass, skipped default config notice, in-memory overlay, and region-switch reload', async () => {
    const configFile = path.join(dataDir, 'custom-acp.yaml');
    fs.writeFileSync(configFile, 'model: custom/model\n');
    const { processRef, stderrText } = createTestProcess();
    const inspectConfigIssues = vi.fn(() => []);
    const createdOptions: Array<Record<string, unknown>> = [];
    const createdConfigs: Array<Record<string, unknown>> = [];
    let loadCount = 0;
    const loadConfig = vi.fn(async () => {
      loadCount += 1;
      return {
        model: `loaded-${loadCount}`,
        minimaxModelSource: 'token_plan',
        minimax_api: { apiKey: 'initial-key' },
        beta: { threadGoal: false },
      } as never;
    });
    const upsertMiniMaxApiKey = vi.fn(async () => ({ ok: true }));
    const setMiniMaxModelSource = vi.fn(async (source: 'token_plan' | 'minimax_api_key') => source);
    let getExplicitConfig: (() => Record<string, unknown>) | undefined;
    const createRuntime = vi.fn(
      async (
        options: Record<string, unknown>,
        deps?: { getConfig?: () => Record<string, unknown>; configSource?: string },
      ) => {
        createdOptions.push(options);
        expect(deps?.configSource).toBe('explicit');
        getExplicitConfig = deps?.getConfig;
        createdConfigs.push(deps?.getConfig?.() ?? {});
        return {
          adapter: {
            upsertMiniMaxApiKey,
            setMiniMaxModelSource,
          } as unknown as TuiAcpRuntime,
        } as never;
      },
    );
    const serve = vi.fn(async (options: ServeTuiAcpStdioOptions) => {
      await options.runtime.upsertMiniMaxApiKey({ apiKey: '  sk-overlay  ', saveAndUse: true });
      expect(getExplicitConfig?.()).toMatchObject({
        model: 'loaded-1',
        minimaxModelSource: 'minimax_api_key',
        minimax_api: { apiKey: 'sk-overlay' },
      });
      await options.runtime.setMiniMaxModelSource('token_plan');
      expect(getExplicitConfig?.()).toMatchObject({
        model: 'loaded-1',
        minimaxModelSource: 'token_plan',
        minimax_api: { apiKey: 'sk-overlay' },
      });
      process.env.MAVIS_REGION = 'cn';
      const sameRegionAdapter = await options.switchRegion?.('cn');
      expect(sameRegionAdapter).toBeDefined();
      await sameRegionAdapter!.upsertMiniMaxApiKey({ apiKey: '  sk-same-region  ', saveAndUse: true });
      expect(getExplicitConfig?.()).toMatchObject({
        model: 'loaded-1',
        minimaxModelSource: 'minimax_api_key',
        minimax_api: { apiKey: 'sk-same-region' },
      });
      await options.switchRegion?.('en');
      expect(loadConfig).toHaveBeenCalledTimes(2);
      expect(getExplicitConfig?.()).toMatchObject({
        model: 'loaded-2',
        minimaxModelSource: 'minimax_api_key',
        minimax_api: { apiKey: 'sk-same-region' },
      });
    });

    await runTuiAcpCommand(
      '1.2.3',
      {
        processRef,
        workspaceDir: () => dataDir,
        prepareDataDir: async () => dataDir,
        inspectConfigIssues,
        loadConfig,
        resetConfig: vi.fn(),
        createRuntime,
        shutdownRuntime: async () => {},
        serve,
      },
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      false,
      false,
      undefined,
      { configPath: 'custom-acp.yaml' },
    );

    expect(inspectConfigIssues).not.toHaveBeenCalled();
    expect(createdOptions).toHaveLength(2);
    expect(createdOptions[0]).toMatchObject({
      noDaemon: true,
      configPath: fs.realpathSync(configFile),
    });
    expect(upsertMiniMaxApiKey).toHaveBeenCalledWith({
      apiKey: '  sk-overlay  ',
      saveAndUse: true,
    });
    expect(setMiniMaxModelSource).toHaveBeenCalledWith('token_plan');
    expect(stderrText()).toBe('');
  });

  it('rejects empty or missing explicit --config paths on acp startup', async () => {
    const { processRef, stderrText } = createTestProcess();
    processRef.stdin.end();
    await runTuiAcpCommand(
      '1.2.3',
      {
        processRef,
        workspaceDir: () => dataDir,
        prepareDataDir: async () => dataDir,
        createRuntime: (async () => ({ adapter: {} })) as never,
        shutdownRuntime: async () => {},
        serve: async () => {},
      },
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      false,
      false,
      undefined,
      { configPath: '   ' },
    );
    expect(processRef.exit).toHaveBeenCalledWith(1);
    expect(stderrText()).toBe('');
  });
});
