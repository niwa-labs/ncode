import { describe, expect, it, vi } from 'vitest';
import type { AuthProvider, McpTransport } from '@earendil-works/pi-mcp';
import {
  McpAuthRequiredError,
  McpConnectionPool,
  findMcpAuthRequiredError,
  isMcpAuthRequiredError,
  type ResolvedMcpServer,
} from '../src/index.js';
import { McpOAuthAuthorizationRequiredError } from '../src/oauth.js';

const httpServer: ResolvedMcpServer = {
  name: 'remote',
  enabled: true,
  transport: {
    type: 'http',
    url: 'https://mcp.example.com/rpc',
  },
};

describe('McpConnectionPool OAuth authProvider and auth error preservation', () => {
  it('prefers tokenOverrides.authProvider over tokenProvider when building transport', async () => {
    const capturedAuthProviders: Array<AuthProvider | undefined> = [];
    const customProvider: AuthProvider = {
      token: async () => 'oauth-access-token',
      onUnauthorized: async () => {
        throw new McpOAuthAuthorizationRequiredError();
      },
    };
    const pool = new McpConnectionPool(
      { getResolvedServer: (name) => (name === 'remote' ? httpServer : null) },
      {
        createTransportImpl: (_config, options) => {
          capturedAuthProviders.push(options?.authProvider);
          const transport: McpTransport = {
            start: async () => {
              throw new McpAuthRequiredError(
                new Response(null, {
                  status: 401,
                  headers: { 'www-authenticate': 'Bearer realm="example"' },
                }),
              );
            },
            send: async () => {},
            close: async () => {},
            onMessage: () => () => {},
            onError: () => () => {},
            onClose: () => () => {},
          };
          return transport;
        },
      },
    );

    const err = await pool
      .listTools('remote', {
        authProvider: customProvider,
        tokenProvider: async () => 'fallback-bearer',
      })
      .catch((caught: unknown) => caught);

    expect(capturedAuthProviders).toEqual([customProvider]);
    expect(err).toBeInstanceOf(McpAuthRequiredError);
    expect(isMcpAuthRequiredError(err)).toBe(true);
    expect(findMcpAuthRequiredError(err)).toBe(err);
    await pool.shutdown();
  });

  it('preserves McpOAuthAuthorizationRequiredError through callTool and listTools and marks needs-auth', async () => {
    const pool = new McpConnectionPool({
      getResolvedServer: (name) => (name === 'remote' ? httpServer : null),
    });

    const seedConnection = (fakeClient: Record<string, unknown>) => {
      const key = JSON.stringify(['remote', null]);
      const internals = pool as unknown as {
        connections: Map<string, Record<string, unknown>>;
        connectionServerNames: Map<string, string>;
      };
      internals.connections.set(key, {
        key,
        name: 'remote',
        state: 'connected',
        client: fakeClient,
        transport: null,
        tools: null,
        lastUsed: Date.now(),
      });
      internals.connectionServerNames.set(key, 'remote');
      return key;
    };

    const listKey = seedConnection({
      listTools: vi.fn(async () => {
        throw new McpOAuthAuthorizationRequiredError();
      }),
      close: vi.fn(async () => {}),
    });

    const listErr = await pool.listTools('remote').catch((e: unknown) => e);
    expect(isMcpAuthRequiredError(listErr)).toBe(true);
    expect(findMcpAuthRequiredError(listErr)).toBeInstanceOf(McpOAuthAuthorizationRequiredError);
    const listConn = (
      pool as unknown as { connections: Map<string, { state: string; error?: string }> }
    ).connections.get(listKey);
    expect(listConn?.state).toBe('needs-auth');

    const callKey = seedConnection({
      callTool: vi.fn(async () => {
        throw new McpAuthRequiredError(new Response(null, { status: 401 }));
      }),
      close: vi.fn(async () => {}),
    });

    const callErr = await pool.callTool('remote', 'search', {}).catch((e: unknown) => e);
    expect(isMcpAuthRequiredError(callErr)).toBe(true);
    expect(findMcpAuthRequiredError(callErr)).toBeInstanceOf(McpAuthRequiredError);
    const callConn = (
      pool as unknown as { connections: Map<string, { state: string; error?: string }> }
    ).connections.get(callKey);
    expect(callConn?.state).toBe('needs-auth');

    await pool.shutdown();
  });
});
