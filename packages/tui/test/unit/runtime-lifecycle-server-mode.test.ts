/**
 * W4 (§6-W4 п.1): the lifecycle server-mode branch — behavior test.
 *
 * `MCODE_SERVER_MODE=off` (the DEFAULT) must take the embedded path
 * byte-for-byte: the embedded factory builds the host, the remote-host
 * module is NEVER touched. `auto` flips to the thin-client host. The
 * default's inviolability is exactly this pair of assertions.
 *
 * Both host builders are mocked: this test pins the BRANCH, not the hosts
 * (each host has its own suite).
 *
 * @module
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createTuiRuntime,
  embeddedDefaultModelFallback,
} from '../../src/runtime/lifecycle.js';

const lifecycleLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@mavis/logging', async (importOriginal) => ({
  ...await importOriginal<typeof import('@mavis/logging')>(),
  createLogger: () => lifecycleLogger,
}));

const daemonOwner = vi.hoisted(() => ({
  live: false,
  /** Extra manifest fields (region/buildEnv) for the env-guard tests. */
  env: undefined as { readonly region?: string; readonly buildEnv?: string } | undefined,
}));
vi.mock('@mavis/mcoded', async (importOriginal) => ({
  ...await importOriginal<typeof import('@mavis/mcoded')>(),
  readDaemonManifest: () =>
    daemonOwner.live
      ? { pid: process.pid, ...(daemonOwner.env ?? {}) }
      : undefined,
}));

const createEmbeddedRuntimeHost = vi.hoisted(() =>
  vi.fn(async () => ({
    apiHost: { close: async () => undefined, ensureBuiltinAgents: async () => undefined },
    cliService: {},
  })),
);
const createRemoteRuntimeHost = vi.hoisted(() =>
  vi.fn(async () => ({
    apiHost: { close: async () => undefined },
    cliService: {},
    ready: Promise.resolve(),
    connectionState: () => 'ready' as const,
    onConnectionStateChange: () => () => undefined,
    notifyAuthContextChanged: async () => undefined,
    clientInstanceId: 'test-window',
    socketPath: '/tmp/test.sock',
  })),
);

vi.mock('../../src/runtime/embedded-host.js', () => ({
  createEmbeddedRuntimeHost,
  projectEmbeddedRuntimeConfig: (config: unknown) => config,
}));
vi.mock('../../src/runtime/remote-host.js', () => ({
  createRemoteRuntimeHost,
  resolveTuiServerMode: (env: NodeJS.ProcessEnv = process.env) => {
    const raw = env['MCODE_SERVER_MODE']?.trim().toLowerCase();
    if (raw === undefined || raw === '') return 'off' as const;
    if (raw === 'off' || raw === 'auto' || raw === 'required') return raw;
    throw new Error(`Invalid MCODE_SERVER_MODE value ${JSON.stringify(raw)}`);
  },
}));

function stubDeps() {
  return {
    factory: vi.fn(async (options: unknown) => {
      void createEmbeddedRuntimeHost; // the real (mocked) builder is what runs
      return await createEmbeddedRuntimeHost(options as never);
    }),
    getConfig: () => ({ review: undefined, beta: {}, memory: {} }) as never,
    createLogging: () =>
      ({
        logDirectory: '/tmp/w4-test-logs',
        runDuringStartup: async <T>(fn: () => Promise<T>) => await fn(),
        shutdown: async () => undefined,
        flush: async () => undefined,
      }) as never,
    createBrowserProvider: vi.fn(() => ({
      disposeSession: async () => undefined,
      dispose: async () => undefined,
    })),
    readAuthContext: () => undefined,
    createObservability: undefined,
    importSharedAuthContext: undefined,
  };
}

describe('lifecycle server-mode branch (W4 §6 п.1)', () => {
  let dataDir: string;
  beforeEachData();

  function beforeEachData() {
    dataDir = mkdtempSync(join(tmpdir(), 'w4-lifecycle-'));
  }

  afterEach(() => {
    delete process.env['MCODE_SERVER_MODE'];
    delete process.env['MAVIS_REGION'];
    daemonOwner.live = false;
    daemonOwner.env = undefined;
    vi.clearAllMocks();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('off (the default, absent switch) builds the EMBEDDED host and never the remote one', async () => {
    delete process.env['MCODE_SERVER_MODE'];
    const runtime = await createTuiRuntime(
      { dataDir, workspaceDir: dataDir, version: 'test' },
      stubDeps() as never,
    );
    expect(createEmbeddedRuntimeHost).toHaveBeenCalledTimes(1);
    expect(createRemoteRuntimeHost).not.toHaveBeenCalled();
    expect(runtime.connection).toBeUndefined();
    await runtime.host.apiHost.close();
  });

  it('auto connects the thin-client host and never the embedded one', async () => {
    process.env['MCODE_SERVER_MODE'] = 'auto';
    const runtime = await createTuiRuntime(
      { dataDir, workspaceDir: dataDir, version: 'test' },
      stubDeps() as never,
    );
    expect(createRemoteRuntimeHost).toHaveBeenCalledTimes(1);
    expect(createEmbeddedRuntimeHost).not.toHaveBeenCalled();
    expect(runtime.connection).toBeDefined();
    expect(runtime.connection?.state()).toBe('ready');
    await runtime.host.apiHost.close();
  });

  it('management reuses the live owner even with server mode off, without spawning', async () => {
    process.env['MCODE_SERVER_MODE'] = 'off';
    daemonOwner.live = true;
    const runtime = await createTuiRuntime(
      { dataDir, workspaceDir: dataDir, version: 'test', managementSurface: true },
      stubDeps() as never,
    );
    expect(createEmbeddedRuntimeHost).not.toHaveBeenCalled();
    expect(createRemoteRuntimeHost).toHaveBeenCalledWith(expect.objectContaining({ autoSpawn: false }));
    expect(runtime.connection?.state()).toBe('ready');
    await runtime.host.apiHost.close();
  });

  it('offline management stays embedded and never restores persisted jobs', async () => {
    process.env['MCODE_SERVER_MODE'] = 'auto';
    const runtime = await createTuiRuntime(
      { dataDir, workspaceDir: dataDir, version: 'test', managementSurface: true },
      stubDeps() as never,
    );
    expect(createRemoteRuntimeHost).not.toHaveBeenCalled();
    expect(createEmbeddedRuntimeHost).toHaveBeenCalledWith(expect.objectContaining({
      startupExecutionPolicy: 'quarantined',
    }), expect.anything());
    await runtime.host.apiHost.close();
  });

  it('--no-daemon beats MCODE_SERVER_MODE=auto and builds the embedded host', async () => {
    process.env['MCODE_SERVER_MODE'] = 'auto';
    const runtime = await createTuiRuntime(
      { dataDir, workspaceDir: dataDir, version: 'test', noDaemon: true },
      stubDeps() as never,
    );
    expect(createEmbeddedRuntimeHost).toHaveBeenCalledTimes(1);
    expect(createRemoteRuntimeHost).not.toHaveBeenCalled();
    await runtime.host.apiHost.close();
  });

  it('disables subscription waiting for ACP surface and preserves it for TUI surface', async () => {
    delete process.env['MCODE_SERVER_MODE'];
    const acpRuntime = await createTuiRuntime(
      { dataDir, workspaceDir: dataDir, version: 'test', surface: 'acp' },
      stubDeps() as never,
    );
    expect(createEmbeddedRuntimeHost).toHaveBeenLastCalledWith(
      expect.objectContaining({ subscriptionWait: false }),
      expect.anything(),
    );
    await acpRuntime.host.apiHost.close();

    const tuiRuntime = await createTuiRuntime(
      { dataDir, workspaceDir: dataDir, version: 'test', surface: 'tui' },
      stubDeps() as never,
    );
    expect(createEmbeddedRuntimeHost).toHaveBeenLastCalledWith(
      expect.objectContaining({ subscriptionWait: true }),
      expect.anything(),
    );
    await tuiRuntime.host.apiHost.close();
  });

  it('--no-daemon softens the live-daemon env mismatch: warn, boot embedded', async () => {
    // A live daemon of a DIFFERENT region must not block an in-process run
    // that never talks to it (isolated/wrapper runs share the profile home).
    process.env['MCODE_SERVER_MODE'] = 'auto';
    process.env['MAVIS_REGION'] = 'global';
    daemonOwner.live = true;
    daemonOwner.env = { region: 'cn' };
    const runtime = await createTuiRuntime(
      { dataDir, workspaceDir: dataDir, version: 'test', noDaemon: true },
      stubDeps() as never,
    );
    expect(createEmbeddedRuntimeHost).toHaveBeenCalledTimes(1);
    expect(createRemoteRuntimeHost).not.toHaveBeenCalled();
    await runtime.host.apiHost.close();
  });

  it('without the flag the same mismatch still refuses fast (daemon modes)', async () => {
    process.env['MCODE_SERVER_MODE'] = 'auto';
    process.env['MAVIS_REGION'] = 'global';
    daemonOwner.live = true;
    daemonOwner.env = { region: 'cn' };
    await expect(
      createTuiRuntime(
        { dataDir, workspaceDir: dataDir, version: 'test' },
        stubDeps() as never,
      ),
    ).rejects.toThrow(/Daemon env mismatch/);
    expect(createRemoteRuntimeHost).not.toHaveBeenCalled();
    expect(createEmbeddedRuntimeHost).not.toHaveBeenCalled();
  });

  it('--ptc stays on daemon rails and scopes PTC overrides per session without mutating global daemon PTC', async () => {
    process.env['MCODE_SERVER_MODE'] = 'auto';
    const sessionOverrides = new Map<string, boolean>();
    const getPtcMode = vi.fn(async () => ({ enabled: false, launchOverride: false }));
    const setPtcMode = vi.fn(async (enabled: boolean) => enabled);
    const getSessionPtcMode = vi.fn(async (sessionId: string) => sessionOverrides.get(sessionId));
    const setSessionPtcMode = vi.fn(async (sessionId: string, enabled: boolean | undefined) => {
      if (enabled === undefined) {
        sessionOverrides.delete(sessionId);
        return false;
      }
      sessionOverrides.set(sessionId, enabled);
      return enabled;
    });
    const listModels = vi.fn(async () => []);
    const createSession = vi.fn(async (req: { workspaceDir: string }) => ({
      sessionId: 'sess-ptc-1',
      agentName: 'minimax',
      workspaceDir: req.workspaceDir,
    }));
    const sendMessage = vi.fn(async () => ({
      ok: true as const,
      source: (async function* () {})(),
    }));
    const sharedCliService = {
      getPtcMode,
      setPtcMode,
      getSessionPtcMode,
      setSessionPtcMode,
      listModels,
      createSession,
      sendMessage,
    };
    const makeRemote = (id: string) =>
      ({
        apiHost: { close: async () => undefined },
        cliService: sharedCliService,
        ready: Promise.resolve(),
        connectionState: () => 'ready' as const,
        onConnectionStateChange: () => () => undefined,
        notifyAuthContextChanged: async () => undefined,
        clientInstanceId: id,
        socketPath: '/tmp/test.sock',
      }) as never;

    createRemoteRuntimeHost.mockResolvedValueOnce(makeRemote('test-window-ptc'));
    const runtime = await createTuiRuntime(
      { dataDir, workspaceDir: dataDir, version: 'test', ptcLaunchOverride: true },
      stubDeps() as never,
    );
    expect(createRemoteRuntimeHost).toHaveBeenCalledTimes(1);
    expect(createEmbeddedRuntimeHost).not.toHaveBeenCalled();
    // Global daemon PTC must never be mutated on boot.
    expect(setPtcMode).not.toHaveBeenCalled();

    const created = await runtime.adapter.createSession({ workspaceDir: dataDir });
    expect(created.sessionId).toBe('sess-ptc-1');
    expect(setSessionPtcMode).toHaveBeenCalledWith('sess-ptc-1', true);

    // Resumed session gets the override applied before sendMessage streams.
    for await (const _ of runtime.adapter.sendMessage({ id: 'sess-resumed', content: 'hi' })) {
      // drain
    }
    expect(setSessionPtcMode).toHaveBeenCalledWith('sess-resumed', true);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    await expect(runtime.getPtcMode?.('sess-ptc-1')).resolves.toEqual({
      enabled: true,
      launchOverride: true,
    });
    await expect(runtime.setPtcMode?.(false, 'sess-ptc-1')).resolves.toBe(false);
    expect(setSessionPtcMode).toHaveBeenLastCalledWith('sess-ptc-1', false);
    await expect(runtime.getPtcMode?.('sess-ptc-1')).resolves.toEqual({
      enabled: false,
      launchOverride: true,
    });
    expect(setPtcMode).not.toHaveBeenCalled();

    // Sibling client without --ptc stays off and can toggle its own session without touching global PTC.
    createRemoteRuntimeHost.mockResolvedValueOnce(makeRemote('test-window-plain'));
    const sibling = await createTuiRuntime(
      { dataDir, workspaceDir: dataDir, version: 'test' },
      stubDeps() as never,
    );
    await expect(sibling.getPtcMode?.('sess-plain-2')).resolves.toEqual({
      enabled: false,
      launchOverride: false,
    });
    const callsBeforeSibling = setSessionPtcMode.mock.calls.length;
    for await (const _ of sibling.adapter.sendMessage({ id: 'sess-plain-2', content: 'hi' })) {
      // drain
    }
    expect(setSessionPtcMode).toHaveBeenCalledTimes(callsBeforeSibling);
    await expect(sibling.setPtcMode?.(true, 'sess-plain-2')).resolves.toBe(true);
    expect(setSessionPtcMode).toHaveBeenLastCalledWith('sess-plain-2', true);
    expect(setPtcMode).not.toHaveBeenCalled();

    await runtime.host.apiHost.close();
    await sibling.host.apiHost.close();
  });

  it('passes a lifecycle logger tagged with surface=mcode-tools to prepareMcodeToolsIntegration', async () => {
    const prepareMcodeToolsIntegration = vi.fn(async (input: { logger?: { info(m: string): void; warn(m: string): void } }) => {
      input.logger?.info('mcode-tools readiness category=ready');
      input.logger?.warn('mcode-tools readiness category=broker_start_failed');
      return {
        requested: true,
        ready: false,
        category: 'broker_start_failed' as const,
        buildEnv: 'prod' as const,
        ensureCommandPath: () => undefined,
        dispose: async () => undefined,
      };
    });
    const sharedAuthCore = {
      getStatus: async () => ({ status: 'logged_out' as const, generation: 0 }),
      getAccessToken: async () => {
        throw new Error('logged out');
      },
      handleUnauthorized: async () => 'login' as const,
      watch: () => () => undefined,
    };

    const runtime = await createTuiRuntime(
      { dataDir, workspaceDir: dataDir, version: 'test' },
      {
        ...stubDeps(),
        sharedAuthCore,
        prepareMcodeToolsIntegration,
      } as never,
    );

    expect(prepareMcodeToolsIntegration).toHaveBeenCalledOnce();
    const callArg = prepareMcodeToolsIntegration.mock.calls[0]?.[0];
    expect(callArg?.logger).toBeDefined();
    expect(lifecycleLogger.info).toHaveBeenCalledWith('mcode-tools readiness category=ready', {
      surface: 'mcode-tools',
    });
    expect(lifecycleLogger.warn).toHaveBeenCalledWith(
      'mcode-tools readiness category=broker_start_failed',
      { surface: 'mcode-tools' },
    );
    await runtime.host.apiHost.close();
  });

  it('skips client-side mcode-tools broker startup when connecting to a remote daemon', async () => {
    process.env['MCODE_SERVER_MODE'] = 'auto';
    const prepareMcodeToolsIntegration = vi.fn(async () => ({
      requested: true,
      ready: true,
      category: 'ready' as const,
      buildEnv: 'prod' as const,
      ensureCommandPath: () => undefined,
      dispose: async () => undefined,
    }));
    const sharedAuthCore = {
      getStatus: async () => ({ status: 'logged_out' as const, generation: 0 }),
      getAccessToken: async () => {
        throw new Error('logged out');
      },
      handleUnauthorized: async () => 'login' as const,
      watch: () => () => undefined,
    };

    const runtime = await createTuiRuntime(
      { dataDir, workspaceDir: dataDir, version: 'test' },
      {
        ...stubDeps(),
        sharedAuthCore,
        prepareMcodeToolsIntegration,
      } as never,
    );

    expect(createRemoteRuntimeHost).toHaveBeenCalledOnce();
    expect(prepareMcodeToolsIntegration).not.toHaveBeenCalled();
    await runtime.host.apiHost.close();
  });

  it('falls back to runtime preset defaultModel when profile config has no valid defaultModel (DMN-6)', () => {
    const emptyFallback = embeddedDefaultModelFallback({ beta: {}, memory: {} } as never);
    expect(emptyFallback?.defaultModel).toMatch(/^minimax\//);
    expect(emptyFallback?.provider?.minimax).toBeDefined();

    const validCustom = {
      defaultModel: 'custom_provider:acme/model-1',
      custom_provider: {
        acme: {
          name: 'Acme',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          options: { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test-key', authMode: 'api-key' },
          models: { 'model-1': { limit: { context: 32768, output: 4096 } } },
        },
      },
    };
    expect(embeddedDefaultModelFallback(validCustom as never)).toBeUndefined();
  });

  it('scopes per-session PTC overrides to the target session within the same client', async () => {
    process.env['MCODE_SERVER_MODE'] = 'auto';
    const sessionPtc = new Map<string, boolean>();
    const setSessionPtcMode = vi.fn(async (sessionId: string, enabled: boolean) => {
      sessionPtc.set(sessionId, enabled);
      return enabled;
    });
    const getSessionPtcMode = vi.fn(async (sessionId: string) => sessionPtc.get(sessionId));
    const getPtcMode = vi.fn(async () => ({ enabled: false, launchOverride: false }));

    createRemoteRuntimeHost.mockImplementationOnce(async () => ({
      apiHost: { close: async () => undefined },
      cliService: {
        getPtcMode,
        setSessionPtcMode,
        getSessionPtcMode,
        createSession: vi.fn(async () => ({ sessionId: 'sess-new', agentName: 'mavis' })),
        listModels: vi.fn(async () => []),
      },
      ready: Promise.resolve(),
      connectionState: () => 'ready' as const,
      onConnectionStateChange: () => () => undefined,
      notifyAuthContextChanged: async () => undefined,
      clientInstanceId: 'test-client-ptc-iso',
      socketPath: '/tmp/test.sock',
    }));

    const runtime = await createTuiRuntime(
      { dataDir, workspaceDir: dataDir, version: 'test' },
      stubDeps() as never,
    );

    await expect(runtime.setPtcMode?.(true, 'sess-1')).resolves.toBe(true);
    await expect(runtime.getPtcMode?.('sess-1')).resolves.toEqual({
      enabled: true,
      launchOverride: false,
    });
    // Sibling session in the same client must NOT inherit sess-1's override.
    await expect(runtime.getPtcMode?.('sess-2')).resolves.toEqual({
      enabled: false,
      launchOverride: false,
    });
    // A newly created session must NOT inherit sess-1's override either.
    await runtime.adapter.createSession({ workspaceDir: dataDir });
    expect(setSessionPtcMode).toHaveBeenCalledTimes(1);
    expect(setSessionPtcMode).toHaveBeenCalledWith('sess-1', true);

    await runtime.host.apiHost.close();
  });

  it('forwards sessionOwnership, onSessionOwnershipChange, and onReconcileNeeded on remote connection', async () => {
    process.env['MCODE_SERVER_MODE'] = 'auto';
    const ownershipListeners: Array<(ownership: {
      readonly sessionId: string;
      readonly isMaster: boolean;
      readonly otherWindows: number;
      readonly pendingDecision?: 'permission' | 'questionnaire' | null;
    }) => void> = [];
    const reconcileListeners: Array<() => void> = [];
    const initialOwnership = {
      sessionId: 'sess-1',
      isMaster: false,
      otherWindows: 1,
      pendingDecision: 'questionnaire' as const,
    };

    createRemoteRuntimeHost.mockImplementationOnce(async () => ({
      apiHost: { close: async () => undefined },
      cliService: {},
      ready: Promise.resolve(),
      connectionState: () => 'ready' as const,
      onConnectionStateChange: () => () => undefined,
      sessionOwnership: (sessionId: string) =>
        sessionId === 'sess-1' ? initialOwnership : undefined,
      onSessionOwnershipChange: (listener: (ownership: typeof initialOwnership) => void) => {
        ownershipListeners.push(listener);
        return () => {
          const index = ownershipListeners.indexOf(listener);
          if (index >= 0) ownershipListeners.splice(index, 1);
        };
      },
      onReconcileNeeded: (listener: () => void) => {
        reconcileListeners.push(listener);
        return () => {
          const index = reconcileListeners.indexOf(listener);
          if (index >= 0) reconcileListeners.splice(index, 1);
        };
      },
      notifyAuthContextChanged: async () => undefined,
      clientInstanceId: 'test-client-ownership',
      socketPath: '/tmp/test.sock',
    }));

    const runtime = await createTuiRuntime(
      { dataDir, workspaceDir: dataDir, version: 'test' },
      stubDeps() as never,
    );

    expect(runtime.connection?.sessionOwnership?.('sess-1')).toEqual(initialOwnership);
    expect(runtime.connection?.sessionOwnership?.('sess-other')).toBeUndefined();

    const receivedOwnership: unknown[] = [];
    const unsubOwnership = runtime.connection?.onSessionOwnershipChange?.((ownership) => {
      receivedOwnership.push(ownership);
    });
    const nextOwnership = {
      sessionId: 'sess-1',
      isMaster: true,
      otherWindows: 0,
      pendingDecision: null,
    };
    ownershipListeners.forEach((listener) => listener(nextOwnership));
    expect(receivedOwnership).toEqual([nextOwnership]);
    unsubOwnership?.();
    expect(ownershipListeners).toHaveLength(0);

    const reconcile = vi.fn();
    const unsubReconcile = runtime.connection?.onReconcileNeeded?.(reconcile);
    reconcileListeners.forEach((listener) => listener());
    expect(reconcile).toHaveBeenCalledOnce();
    unsubReconcile?.();
    expect(reconcileListeners).toHaveLength(0);

    await runtime.host.apiHost.close();
  });
});
