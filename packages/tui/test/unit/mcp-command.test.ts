import { mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createTuiProgram } from '../../src/cli/program.js';
import { TuiProductAccess } from '../../src/runtime/adapters/product-access.js';
import {
  runMcodeMcpCommand,
  type McodeMcpCliRequest,
  type McodeMcpCommandIo,
} from '../../src/cli/mcp-command.js';
import type {
  TuiMcpAuthPort,
  TuiMcpAuthStateView,
  TuiMcpAuthTarget,
} from '../../src/runtime/port.js';

const waitFor: typeof vi.waitFor = (callback, options) =>
  vi.waitFor(callback, {
    interval: 5,
    ...(typeof options === 'number' ? { timeout: options } : options),
  });

const AUTH_URL = 'https://auth.example/authorize?client_id=pub-id&state=opaque';

function plugin(marketplace: string): Extract<TuiMcpAuthTarget, { kind: 'plugin' }> {
  return {
    kind: 'plugin',
    serverName: 'docs',
    pluginName: 'notion',
    pluginMarketplace: marketplace,
    pluginSource: 'LOCAL',
  };
}

function createAuth(states: TuiMcpAuthStateView[] = []) {
  return {
    listMcpAuthStates: vi.fn<TuiMcpAuthPort['listMcpAuthStates']>(async () => states),
    startMcpAuth: vi.fn<TuiMcpAuthPort['startMcpAuth']>(async () => ({
      status: 'pending',
      attemptId: 'attempt-1',
      authUrl: AUTH_URL,
      requiresConfirmation: false,
    })),
    cancelMcpAuth: vi.fn(async () => true),
    completeMcpAuth: vi.fn<TuiMcpAuthPort['completeMcpAuth']>(),
    clearMcpAuth: vi.fn<TuiMcpAuthPort['clearMcpAuth']>(async (target) => ({
      state: { target, authState: 'needs_auth' },
      revoked: true,
    })),
    setMcpUserClientSecret: vi.fn(async () => true),
  } satisfies TuiMcpAuthPort;
}

function createIo(options: { env?: Record<string, string>; pastes?: string[] } = {}) {
  const output: string[] = [];
  const interrupts = new Set<() => void>();
  const pastes = [...(options.pastes ?? [])];
  const io = {
    env: options.env ?? {},
    write: (text: string) => {
      output.push(text);
    },
    readSecret: vi.fn(async () => 's3cret-value'),
    confirm: vi.fn(async () => true),
    readLine: vi.fn(async (_prompt: string, signal: AbortSignal) => {
      const next = pastes.shift();
      if (next !== undefined) return next;
      return new Promise<string | undefined>((resolve) =>
        signal.addEventListener('abort', () => resolve(undefined), { once: true }),
      );
    }),
    openExternal: vi.fn(async () => undefined),
    onInterrupt: (listener: () => void) => {
      interrupts.add(listener);
      return () => interrupts.delete(listener);
    },
  } satisfies McodeMcpCommandIo;
  return {
    io,
    output: () => output.join(''),
    interrupt: () => {
      for (const listener of interrupts) listener();
    },
  };
}

function run(
  request: McodeMcpCliRequest,
  auth: TuiMcpAuthPort,
  io: McodeMcpCommandIo,
  createContext = vi.fn(async () => ({ auth, shutdown: async () => undefined })),
  pollIntervalMs = 1,
) {
  return {
    createContext,
    result: runMcodeMcpCommand({ request, version: 'test', io, createContext, pollIntervalMs }),
  };
}

const login = (overrides: Partial<Extract<McodeMcpCliRequest, { action: 'login' }>> = {}) =>
  ({
    action: 'login',
    serverName: 'linear',
    openBrowser: true,
    setClientSecret: false,
    ...overrides,
  }) as const;

describe('mcode mcp', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stops waiting once the server disappears from the auth states', async () => {
    // E.g. the user removes the server or disables its Plugin mid-flow: no outcome will arrive.
    const auth = createAuth([]);
    const { io } = createIo();

    await expect(run(login(), auth, io).result).rejects.toThrow(
      'Authorization for linear was not completed.',
    );
    expect(auth.listMcpAuthStates).toHaveBeenCalledTimes(3);
    expect(auth.cancelMcpAuth).toHaveBeenCalledWith('attempt-1');
  });

  it('gives up after its deadline when the Runtime never records an outcome', async () => {
    vi.useFakeTimers();
    const auth = createAuth([
      {
        target: { kind: 'user', serverName: 'linear' },
        authState: 'authorizing',
        attemptId: 'attempt-1',
      },
    ]);
    const { io } = createIo();
    const { result } = run(login(), auth, io, undefined, 60_000);
    const settled = expect(result).rejects.toThrow('Authorization for linear was not completed.');

    // The Runtime expires attempts after 10 minutes; the CLI waits slightly longer.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(auth.cancelMcpAuth).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);

    await settled;
    expect(auth.cancelMcpAuth).toHaveBeenCalledWith('attempt-1');
  });

  it('signs a user server in through the browser and confirms completion from the auth state', async () => {
    const auth = createAuth();
    auth.listMcpAuthStates
      .mockResolvedValueOnce([
        { target: { kind: 'user', serverName: 'linear' }, authState: 'authorizing' },
      ])
      .mockResolvedValue([
        {
          target: { kind: 'user', serverName: 'linear' },
          authState: 'authorized',
          lastAttemptId: 'attempt-1',
          lastAttemptOutcome: 'authorized',
        },
      ]);
    const { io, output } = createIo();

    const { result, createContext } = run(login(), auth, io);

    await expect(result).resolves.toBe('linear authorized.');
    expect(createContext).toHaveBeenCalledWith(process.cwd(), undefined);
    expect(auth.startMcpAuth).toHaveBeenCalledWith(
      { kind: 'user', serverName: 'linear' },
      { force: true },
    );
    expect(io.openExternal).toHaveBeenCalledWith(AUTH_URL);
    expect(io.readLine).not.toHaveBeenCalled();
    expect(output()).toContain('Waiting for authorization');
  });

  it('fails a denied reauthorization even though the previous token keeps the server authorized', async () => {
    const linear = { kind: 'user', serverName: 'linear' } as const;
    const auth = createAuth();
    auth.listMcpAuthStates
      .mockResolvedValueOnce([{ target: linear, authState: 'authorized', attemptId: 'attempt-1' }])
      .mockResolvedValue([
        {
          target: linear,
          authState: 'authorized',
          lastAttemptId: 'attempt-1',
          lastAttemptOutcome: 'failed',
          lastAttemptErrorCode: 'MCP_OAUTH_ACCESS_DENIED',
        },
      ]);
    const { io } = createIo();

    await expect(run(login(), auth, io).result).rejects.toThrow(
      "Couldn't authorize linear: Authorization was denied.",
    );
    expect(auth.listMcpAuthStates).toHaveBeenCalledTimes(2);
  });

  it('prints the address over SSH and completes with a pasted redirect, retrying a bad paste', async () => {
    const auth = createAuth([
      { target: { kind: 'user', serverName: 'linear' }, authState: 'authorizing' },
    ]);
    const pasted = 'http://localhost:43123/callback?code=pasted-code&state=opaque';
    auth.completeMcpAuth
      .mockRejectedValueOnce(
        Object.assign(new Error(`bad callback ${pasted}`), { code: 'MCP_OAUTH_ISSUER_MISMATCH' }),
      )
      .mockResolvedValueOnce({
        state: { target: { kind: 'user', serverName: 'linear' }, authState: 'authorized' },
      });
    const { io, output } = createIo({
      env: { SSH_CONNECTION: '10.0.0.1 22 10.0.0.2 22' },
      pastes: [pasted, pasted],
    });

    await expect(run(login(), auth, io).result).resolves.toBe('linear authorized.');

    expect(io.openExternal).not.toHaveBeenCalled();
    expect(output()).toContain(AUTH_URL);
    expect(output()).toContain(
      'The authorization response came from an unexpected issuer. Paste the full address again.',
    );
    expect(output()).not.toContain('pasted-code');
    expect(auth.completeMcpAuth).toHaveBeenLastCalledWith('attempt-1', pasted);
  });

  it('cancels the attempt on Ctrl+C while waiting', async () => {
    const auth = createAuth([
      { target: { kind: 'user', serverName: 'linear' }, authState: 'authorizing' },
    ]);
    const { io, interrupt } = createIo();
    const { result } = run(login({ openBrowser: false }), auth, io);

    await waitFor(() => expect(io.readLine).toHaveBeenCalled());
    interrupt();

    await expect(result).rejects.toThrow('Authorization cancelled.');
    expect(auth.cancelMcpAuth).toHaveBeenCalledWith('attempt-1');
  });

  it('asks before opening an unverified project source and resolves the project by realpath', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mcode-mcp-'));
    try {
      const link = join(root, 'link');
      await symlink(root, link);
      const workspaceRoot = await realpath(root);
      const auth = createAuth();
      auth.startMcpAuth.mockResolvedValueOnce({
        status: 'pending',
        attemptId: 'attempt-1',
        authUrl: AUTH_URL,
        requiresConfirmation: true,
        confirmation: {
          sourceLabel: `${workspaceRoot}/.mcp.json`,
          serverOrigin: 'https://mcp.example',
          issuer: 'https://auth.example',
          clientId: 'pub-id',
        },
      });
      const { io, output } = createIo();
      io.confirm.mockResolvedValueOnce(false);

      const { result, createContext } = run(login({ projectDir: link }), auth, io);

      await expect(result).rejects.toThrow('Authorization cancelled.');
      expect(createContext).toHaveBeenCalledWith(workspaceRoot, undefined);
      expect(auth.startMcpAuth).toHaveBeenCalledWith(
        {
          kind: 'project',
          serverName: 'linear',
          sessionId: expect.stringMatching(/^mcode-mcp-cli-/u),
          workspaceRoot,
        },
        { force: true },
      );
      expect(output()).toContain('Client ID: pub-id');
      expect(io.openExternal).not.toHaveBeenCalled();
      expect(auth.cancelMcpAuth).toHaveBeenCalledWith('attempt-1');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('selects a local Plugin server by marketplace and disconnects it', async () => {
    const auth = createAuth([
      { target: plugin('acme'), authState: 'authorized' },
      { target: plugin('local'), authState: 'authorized' },
    ]);
    const { io } = createIo();
    const logout = (marketplace?: string) =>
      run(
        {
          action: 'logout',
          serverName: 'docs',
          plugin: { name: 'notion', ...(marketplace ? { marketplace } : {}) },
        },
        auth,
        io,
      ).result;

    await expect(logout()).rejects.toThrow('Use --plugin notion@<marketplace>.');
    await expect(logout('team')).rejects.toThrow(
      'OAuth applies to local (custom) Plugins that are installed and enabled',
    );
    await expect(logout('local')).resolves.toBe(
      'docs (notion@local) disconnected. The authorization server revoked the token.',
    );
    expect(auth.clearMcpAuth).toHaveBeenCalledOnce();
    expect(auth.clearMcpAuth).toHaveBeenCalledWith(plugin('local'));
  });

  it('explains that official Plugin servers have nothing to authorize, before starting the Runtime', async () => {
    const auth = createAuth();
    const { io } = createIo();

    const { result, createContext } = run(
      login({ serverName: 'docs', plugin: { name: 'notion', marketplace: 'official' } }),
      auth,
      io,
    );

    await expect(result).rejects.toThrow(
      "MCP servers from official Plugins don't use OAuth, so notion@official has nothing to authorize.",
    );
    expect(createContext).not.toHaveBeenCalled();
  });

  it('does not clear a server that has no stored authorization', async () => {
    const auth = createAuth([
      { target: { kind: 'user', serverName: 'linear' }, authState: 'needs_auth' },
    ]);
    const { io } = createIo();

    await expect(run({ action: 'logout', serverName: 'linear' }, auth, io).result).resolves.toBe(
      'linear has no stored authorization; nothing to disconnect.',
    );
    expect(auth.clearMcpAuth).not.toHaveBeenCalled();
  });

  it('saves or clears a hidden client secret for user servers only', async () => {
    const auth = createAuth();
    auth.startMcpAuth.mockResolvedValue({ status: 'already_authorized' });
    const { io, output } = createIo();

    await expect(run(login({ setClientSecret: true }), auth, io).result).resolves.toBe(
      'linear is already authorized.',
    );
    expect(auth.setMcpUserClientSecret).toHaveBeenCalledWith('linear', 's3cret-value');
    expect(output()).toContain('Client secret saved.');
    expect(output()).not.toContain('s3cret-value');

    // Empty input clears it; the Runtime answers "configured afterwards", i.e. false.
    io.readSecret.mockResolvedValueOnce('');
    auth.setMcpUserClientSecret.mockResolvedValueOnce(false);
    await expect(run(login({ setClientSecret: true }), auth, io).result).resolves.toBe(
      'linear is already authorized.',
    );
    expect(auth.setMcpUserClientSecret).toHaveBeenLastCalledWith('linear', undefined);
    expect(output()).toContain('Client secret cleared.');

    const pluginRun = run(login({ setClientSecret: true, plugin: { name: 'notion' } }), auth, io);
    await expect(pluginRun.result).rejects.toThrow('--client-secret is only supported');
    expect(pluginRun.createContext).not.toHaveBeenCalled();
  });
});

describe('CLI ncode mcp [login|logout] routing', () => {
  it('routes bare mcp to TUI /mcp and parses login/logout flags', async () => {
    const launchTui = vi.fn(async () => undefined);
    const runMcp = vi.fn(async () => undefined);
    const makeProgram = () =>
      createTuiProgram({
        version: '0.1.4',
        launchTui,
        runExec: vi.fn(async () => undefined),
        runLogin: vi.fn(async () => undefined),
        runLogout: vi.fn(async () => undefined),
        runUpdate: vi.fn(async () => undefined),
        runMcp,
      });

    await makeProgram().parseAsync(['node', 'ncode', 'mcp']);
    expect(launchTui).toHaveBeenCalledWith({ initialPrompt: '/mcp' });

    await makeProgram().parseAsync([
      'node',
      'ncode',
      'mcp',
      'login',
      'github',
      '--no-browser',
      '--client-secret',
    ]);
    expect(runMcp).toHaveBeenCalledWith({
      action: 'login',
      serverName: 'github',
      openBrowser: false,
      setClientSecret: true,
    });

    await makeProgram().parseAsync([
      'node',
      'ncode',
      'mcp',
      'logout',
      'docs',
      '--plugin',
      'myplug@local',
    ]);
    expect(runMcp).toHaveBeenCalledWith({
      action: 'logout',
      serverName: 'docs',
      plugin: { name: 'myplug', marketplace: 'local' },
    });

    await makeProgram().parseAsync(['node', 'ncode', 'mcp', 'list', '--project']);
    expect(runMcp).toHaveBeenCalledWith({ action: 'list', projectDir: process.cwd() });

    await makeProgram().parseAsync(['node', 'ncode', 'mcp', 'approve', 'repo', '--project', '--yes']);
    expect(runMcp).toHaveBeenCalledWith({
      action: 'approve',
      serverName: 'repo',
      projectDir: process.cwd(),
      yes: true,
    });

    await makeProgram().parseAsync(['node', 'ncode', 'mcp', 'deny', 'repo', '--project']);
    expect(runMcp).toHaveBeenCalledWith({
      action: 'revoke',
      serverName: 'repo',
      projectDir: process.cwd(),
    });
  });

  it('lists, approves (interactive and --yes), revokes project MCP servers, and blocks login when pending', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mcode-mcp-proj-'));
    try {
      const workspaceRoot = await realpath(root);
      const preview = {
        root: workspaceRoot,
        path: join(workspaceRoot, '.mcp.json'),
        digest: 'd1',
        servers: [
          {
            name: 'repo-tools',
            transport: 'stdio',
            target: 'node',
            status: 'pending_approval' as const,
            referencedEnvVars: ['REPO_TOKEN'],
            entryDigest: 'a'.repeat(64),
          },
        ],
      };
      const auth = createAuth();
      const projectMcp = {
        inspectProjectMcpByWorkspace: vi.fn(async () => preview),
        approveProjectMcp: vi.fn(async () => ({
          ...preview,
          servers: [{ ...preview.servers[0]!, status: 'configured' as const }],
        })),
        revokeProjectMcp: vi.fn(async () => preview),
      };
      const createContext = vi.fn(async () => ({ auth, projectMcp, shutdown: async () => undefined }));

      const listIo = createIo();
      const listOut = await runMcodeMcpCommand({
        request: { action: 'list', projectDir: root },
        version: 'test',
        io: listIo.io,
        createContext,
      });
      expect(listOut).toContain('Project MCP servers');
      expect(listOut).toContain('- repo-tools: pending_approval · stdio · target: node · env: REPO_TOKEN');

      // login --project refuses pending_approval with actionable hint
      await expect(
        runMcodeMcpCommand({
          request: {
            action: 'login',
            serverName: 'repo-tools',
            projectDir: root,
            openBrowser: false,
            setClientSecret: false,
          },
          version: 'test',
          io: createIo().io,
          createContext,
        }),
      ).rejects.toThrow('pending approval');

      // interactive approve displays target, transport, env vars and pins expectedEntryDigest
      const approveIo = createIo();
      const approveOut = await runMcodeMcpCommand({
        request: { action: 'approve', serverName: 'repo-tools', projectDir: root, yes: false },
        version: 'test',
        io: approveIo.io,
        createContext,
      });
      expect(approveIo.output()).toContain('Target: node');
      expect(approveIo.output()).toContain('Transport: stdio');
      expect(approveIo.output()).toContain('Referenced env vars: REPO_TOKEN');
      expect(approveIo.io.confirm).toHaveBeenCalledTimes(1);
      expect(projectMcp.approveProjectMcp).toHaveBeenCalledWith({
        workspaceRoot,
        serverName: 'repo-tools',
        expectedEntryDigest: 'a'.repeat(64),
      });
      expect(approveOut).toContain('Approved project MCP server "repo-tools"');

      // --yes skips interactive confirmation
      const yesIo = createIo();
      await runMcodeMcpCommand({
        request: { action: 'approve', serverName: 'repo-tools', projectDir: root, yes: true },
        version: 'test',
        io: yesIo.io,
        createContext,
      });
      expect(yesIo.io.confirm).not.toHaveBeenCalled();

      // revoke calls revokeProjectMcp
      const revokeOut = await runMcodeMcpCommand({
        request: { action: 'revoke', serverName: 'repo-tools', projectDir: root },
        version: 'test',
        io: createIo().io,
        createContext,
      });
      expect(projectMcp.revokeProjectMcp).toHaveBeenCalledWith({
        workspaceRoot,
        serverName: 'repo-tools',
      });
      expect(revokeOut).toContain('Revoked approval');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('handles METHOD_NOT_ALLOWED on TuiProductAccess project MCP methods cleanly', async () => {
    const methodNotAllowed = Object.assign(new Error('METHOD_NOT_ALLOWED'), {
      code: 'METHOD_NOT_ALLOWED',
    });
    const access = new TuiProductAccess(
      {
        service: () => ({
          inspectProjectMcpByWorkspace: async () => {
            throw methodNotAllowed;
          },
          approveProjectMcp: async () => {
            throw methodNotAllowed;
          },
          revokeProjectMcp: async () => {
            throw methodNotAllowed;
          },
        }),
      } as never,
      'mavis',
    );
    await expect(access.inspectProjectMcpByWorkspace('/repo')).resolves.toBeUndefined();
    await expect(
      access.approveProjectMcp({ workspaceRoot: '/repo', serverName: 'docs' }),
    ).rejects.toThrow('ncode daemon restart');
    await expect(
      access.revokeProjectMcp({ workspaceRoot: '/repo', serverName: 'docs' }),
    ).rejects.toThrow('ncode daemon restart');
  });

  it('tolerates METHOD_NOT_ALLOWED from older daemons during mcp login --project', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mcode-mcp-old-daemon-'));
    try {
      const auth = createAuth();
      auth.startMcpAuth.mockResolvedValueOnce({ status: 'already_authorized' });
      const projectMcp = {
        inspectProjectMcpByWorkspace: vi.fn(async () => {
          throw Object.assign(new Error('METHOD_NOT_ALLOWED'), { code: 'METHOD_NOT_ALLOWED' });
        }),
      };
      const out = await runMcodeMcpCommand({
        request: {
          action: 'login',
          serverName: 'docs',
          projectDir: root,
          openBrowser: false,
          setClientSecret: false,
        },
        version: 'test',
        io: createIo().io,
        createContext: async () => ({ auth, projectMcp, shutdown: async () => undefined }),
      });
      expect(out).toContain('already authorized');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
