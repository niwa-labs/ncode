import { describe, expect, it, vi } from 'vitest';
import { createTuiProgram } from '../../../src/cli/program.js';
import {
  resolveMcpCliTarget,
  runMcodeMcpCommand,
  type McodeMcpCommandRuntime,
} from '../../../src/cli/mcp-command.js';
import { TuiMcpManagerPanel } from '../../../src/tui/features/mcp/manager-panel.js';
import {
  formatMcpOAuthError,
  isSafeAuthorizationUrl,
  MCP_OAUTH_ERROR_MESSAGES,
  summarizeMcpAuthRequired,
} from '../../../src/tui/features/mcp/oauth-format.js';
import type { TuiMcpAuthTargetState } from '../../../src/runtime/port.js';

describe('MCP OAuth formatting & startup summary', () => {
  it('maps all 16 verbatim error codes and summarizes auth_required notices', () => {
    expect(Object.keys(MCP_OAUTH_ERROR_MESSAGES)).toHaveLength(16);
    expect(formatMcpOAuthError('MCP_OAUTH_PRIVATE_NETWORK_BLOCKED')).toBe(
      'Authorization endpoints on private networks are blocked for this source.',
    );
    expect(formatMcpOAuthError('MCP_OAUTH_CALLBACK_PORT_IN_USE')).toBe(
      'The configured callback port is in use. Free the port or change oauth.callbackPort.',
    );

    expect(isSafeAuthorizationUrl('https://auth.example.com/authorize')).toBe(true);
    expect(isSafeAuthorizationUrl('http://127.0.0.1:8080/callback')).toBe(true);
    expect(isSafeAuthorizationUrl('http://example.com/authorize')).toBe(false);
    expect(isSafeAuthorizationUrl('https://user:pass@auth.example.com/authorize')).toBe(false);

    const oneState: TuiMcpAuthTargetState[] = [
      {
        target: { kind: 'user', serverName: 'github' },
        authState: 'needs_auth',
        trust: 'trusted',
      },
    ];
    expect(summarizeMcpAuthRequired(oneState)).toBe(
      'An MCP server needs authorization: github. Run /mcp to authorize.',
    );

    const fourStates: TuiMcpAuthTargetState[] = [
      { target: { kind: 'user', serverName: 'a' }, authState: 'needs_auth', trust: 'trusted' },
      {
        target: { kind: 'project', serverName: 'b', workspaceRoot: '/tmp/ws' },
        authState: 'needs_reauth',
        trust: 'confirm',
      },
      {
        target: {
          kind: 'plugin',
          serverName: 'c',
          pluginName: 'myplug',
          pluginMarketplace: 'local',
        },
        authState: 'needs_auth',
        trust: 'confirm',
      },
      { target: { kind: 'user', serverName: 'd' }, authState: 'needs_auth', trust: 'trusted' },
    ];
    expect(summarizeMcpAuthRequired(fourStates)).toBe(
      '4 MCP servers need authorization: a, b (project), c (myplug@local), +1 more. Run /mcp to authorize.',
    );
  });
});

describe('TuiMcpManagerPanel interactive phases', () => {
  it('supports confirm -> waiting -> manual redirect paste -> authorized and disconnect', async () => {
    const state: TuiMcpAuthTargetState = {
      target: { kind: 'project', serverName: 'docs', workspaceRoot: '/tmp/ws' },
      authState: 'needs_auth',
      trust: 'confirm',
      serverOrigin: 'https://mcp.example.com',
    };
    const startMcpAuth = vi
      .fn()
      .mockResolvedValueOnce({
        status: 'confirm',
        confirmation: {
          sourceLabel: 'Project .mcp.json (/tmp/ws)',
          serverOrigin: 'https://mcp.example.com',
          issuer: 'https://auth.example.com',
          authorizationHost: 'auth.example.com',
          clientId: '(dynamic registration)',
          confirmationToken: 'confirm-tok-1',
        },
        state,
      })
      .mockResolvedValueOnce({
        status: 'pending',
        attemptId: 'att-1',
        authorizationUrl: 'https://auth.example.com/authorize?state=abc',
        redirectUrl: 'http://127.0.0.1:4321/callback',
        state: { ...state, authState: 'authorizing', attemptId: 'att-1' },
      });
    const completeMcpAuth = vi.fn(async () => ({
      state: { ...state, authState: 'authorized' as const },
    }));
    const clearMcpAuth = vi.fn(async () => ({
      ...state,
      authState: 'needs_auth' as const,
    }));
    const writeClipboardText = vi.fn(async () => undefined);
    const requestRender = vi.fn();
    const onCancel = vi.fn();

    const panel = new TuiMcpManagerPanel({
      servers: [],
      authStates: [state],
      filter: '',
      workspaceRoot: '/tmp/ws',
      env: { SSH_CONNECTION: '1' },
      runtime: {
        listMcpServers: vi.fn(async () => []),
        listMcpAuthStates: vi.fn(async () => [state]),
        startMcpAuth,
        cancelMcpAuth: vi.fn(async () => ({ cancelled: true })),
        completeMcpAuth,
        clearMcpAuth,
      },
      writeClipboardText,
      requestRender,
      onCancel,
    });

    // Enter starts authorization -> enters confirm phase for project server.
    panel.handleInput('\r');
    await vi.waitFor(() => expect(panel.currentPhase).toBe('confirm'));
    expect(panel.render(100).join('\n')).toContain('Authorization server: https://auth.example.com');

    // Y confirms -> enters waiting phase.
    panel.handleInput('y');
    await vi.waitFor(() => expect(panel.currentPhase).toBe('waiting'));
    expect(startMcpAuth).toHaveBeenLastCalledWith({
      target: state.target,
      forceReauth: false,
      confirmationToken: 'confirm-tok-1',
    });

    // Tab copies authorization URL.
    panel.handleInput('\t');
    await vi.waitFor(() =>
      expect(writeClipboardText).toHaveBeenCalledWith(
        'https://auth.example.com/authorize?state=abc',
      ),
    );

    // Paste redirect URL + Enter completes authorization.
    panel.handleInput('http://127.0.0.1:4321/callback?code=xyz&state=abc');
    panel.handleInput('\r');
    await vi.waitFor(() => expect(panel.currentPhase).toBe('list'));
    expect(completeMcpAuth).toHaveBeenCalledWith(
      'att-1',
      'http://127.0.0.1:4321/callback?code=xyz&state=abc',
    );
    expect(panel.render(100).join('\n')).toContain('docs (project) is authorized.');

    // D disconnects authorized server.
    panel.handleInput('d');
    await vi.waitFor(() => expect(clearMcpAuth).toHaveBeenCalledWith(state.target));

    panel.dispose();
  });
});

describe('CLI ncode mcp [login|logout]', () => {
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
      clientSecret: true,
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
      plugin: 'myplug@local',
    });
  });

  it('resolves targets, enforces --client-secret user-only, and completes login/logout via runtime', async () => {
    await expect(
      resolveMcpCliTarget({ serverName: 's', plugin: 'p', projectDir: '.' }, '/tmp'),
    ).rejects.toThrow('Cannot combine --plugin with --project.');

    expect(
      await resolveMcpCliTarget({ serverName: 's', plugin: 'plug@mkt' }, '/tmp'),
    ).toEqual({
      kind: 'plugin',
      serverName: 's',
      pluginName: 'plug',
      pluginMarketplace: 'mkt',
    });

    const runtime: McodeMcpCommandRuntime = {
      listMcpAuthStates: vi.fn(async () => []),
      startMcpAuth: vi.fn(async () => ({
        status: 'pending' as const,
        attemptId: 'att-cli-1',
        authorizationUrl: 'https://auth.example.com/authorize',
        redirectUrl: 'http://127.0.0.1:9999/callback',
        state: {
          target: { kind: 'user' as const, serverName: 'github' },
          authState: 'authorizing' as const,
          trust: 'trusted' as const,
          attemptId: 'att-cli-1',
        },
      })),
      cancelMcpAuth: vi.fn(async () => ({ cancelled: true })),
      completeMcpAuth: vi.fn(async () => ({
        state: {
          target: { kind: 'user' as const, serverName: 'github' },
          authState: 'authorized' as const,
          trust: 'trusted' as const,
        },
      })),
      clearMcpAuth: vi.fn(async () => ({
        target: { kind: 'user' as const, serverName: 'github' },
        authState: 'needs_auth' as const,
        trust: 'trusted' as const,
      })),
      setMcpUserClientSecret: vi.fn(async () => ({ configured: true })),
    };

    const loginOut = await runMcodeMcpCommand({
      version: '0.1.4',
      request: {
        action: 'login',
        serverName: 'github',
        openBrowser: false,
        clientSecret: true,
      },
      createContext: async () => ({ runtime, shutdown: async () => undefined }),
      readSecret: async () => 'my-secret',
      promptLine: async () => 'http://127.0.0.1:9999/callback?code=123&state=ok',
      writeOutput: () => undefined,
    });
    expect(loginOut).toBe('github is authorized.');
    expect(runtime.setMcpUserClientSecret).toHaveBeenCalledWith('github', 'my-secret');
    expect(runtime.completeMcpAuth).toHaveBeenCalledWith(
      'att-cli-1',
      'http://127.0.0.1:9999/callback?code=123&state=ok',
    );

    const logoutOut = await runMcodeMcpCommand({
      version: '0.1.4',
      request: { action: 'logout', serverName: 'github' },
      createContext: async () => ({ runtime, shutdown: async () => undefined }),
      writeOutput: () => undefined,
    });
    expect(logoutOut).toBe('Disconnected github.');
    expect(runtime.clearMcpAuth).toHaveBeenCalledWith({ kind: 'user', serverName: 'github' });
  });
});
