import { describe, expect, it, vi } from 'vitest';
import { createHttpTransport } from '../src/runtime/transport/http.js';
import {
  assertMcpTransportUrlAllowed,
  isPrivateAddress,
  McpPrivateNetworkError,
  type McpPrivateNetworkPolicy,
} from '../src/runtime/transport/network-guard.js';
import { buildProcessEnv } from '../src/runtime/transport/stdio.js';

describe('MCP private network & minimal env guards', () => {
  it('classifies IPv4, IPv6, IPv4-mapped, and NAT64 private addresses accurately', () => {
    expect(isPrivateAddress('127.0.0.1')).toBe('loopback');
    expect(isPrivateAddress('::1')).toBe('loopback');
    expect(isPrivateAddress('0.0.0.0')).toBe('private');
    expect(isPrivateAddress('10.0.0.5')).toBe('private');
    expect(isPrivateAddress('100.64.0.1')).toBe('private');
    expect(isPrivateAddress('169.254.169.254')).toBe('private');
    expect(isPrivateAddress('172.16.0.1')).toBe('private');
    expect(isPrivateAddress('192.168.1.1')).toBe('private');
    expect(isPrivateAddress('224.0.0.1')).toBe('private');
    expect(isPrivateAddress('fc00::1')).toBe('private');
    expect(isPrivateAddress('fe80::1')).toBe('private');
    expect(isPrivateAddress('::ffff:127.0.0.1')).toBe('loopback');
    expect(isPrivateAddress('::ffff:169.254.169.254')).toBe('private');
    expect(isPrivateAddress('64:ff9b::10.0.0.1')).toBe('private');
    expect(isPrivateAddress('93.184.216.34')).toBe(false);
    expect(isPrivateAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);
  });

  it('enforces DNS rebinding protection and exact loopback origin pinning', async () => {
    const publicPolicy: McpPrivateNetworkPolicy = { mode: 'deny' };

    await expect(
      assertMcpTransportUrlAllowed('https://rebind.example.test/api', {
        ...publicPolicy,
        resolveHost: async () => ['93.184.216.34', '10.0.0.2'],
      }),
    ).rejects.toBeInstanceOf(McpPrivateNetworkError);

    await expect(
      assertMcpTransportUrlAllowed('https://empty.example.test/api', {
        ...publicPolicy,
        resolveHost: async () => [],
      }),
    ).rejects.toMatchObject({ code: 'MCP_PRIVATE_NETWORK_BLOCKED' });

    const loopbackPolicy: McpPrivateNetworkPolicy = {
      mode: 'deny',
      allowedLoopbackOrigin: 'http://127.0.0.1:4123',
    };

    await expect(
      assertMcpTransportUrlAllowed('http://127.0.0.1:4123/other', {
        ...loopbackPolicy,
        resolveHost: async () => ['127.0.0.1'],
      }),
    ).resolves.toBeUndefined();
    await expect(
      assertMcpTransportUrlAllowed('http://127.0.0.1:9999/mcp', {
        ...loopbackPolicy,
        resolveHost: async () => ['127.0.0.1'],
      }),
    ).rejects.toBeInstanceOf(McpPrivateNetworkError);
    await expect(
      assertMcpTransportUrlAllowed('http://169.254.169.254/latest', {
        ...loopbackPolicy,
        resolveHost: async () => ['169.254.169.254'],
      }),
    ).rejects.toBeInstanceOf(McpPrivateNetworkError);
  });

  it('strips Authorization and configured headers on cross-origin redirect and blocks private hops', async () => {
    const calls: Array<{ url: string; auth: string | null; custom: string | null }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const req = input instanceof Request ? input : new Request(input);
      calls.push({
        url: req.url,
        auth: req.headers.get('authorization'),
        custom: req.headers.get('x-project-key'),
      });
      if (req.url === 'https://origin.example.test/mcp') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://other.example.test/mcp' },
        });
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const transport = createHttpTransport(
      {
        type: 'http',
        url: 'https://origin.example.test/mcp',
        headers: { Authorization: 'Bearer secret', 'X-Project-Key': 'key-1' },
        protectHeadersOnRedirect: true,
        privateNetworkPolicy: {
          mode: 'deny',
          resolveHost: async (host) =>
            host === 'internal.example.test' ? ['10.0.0.9'] : ['93.184.216.34'],
        },
      },
      {
        fetchImpl: fetchMock as unknown as typeof fetch,
      },
    );
    await transport.start();
    const internalFetch = (transport as unknown as { options: { fetch: typeof fetch } }).options
      .fetch;
    await internalFetch('https://origin.example.test/mcp', {
      method: 'POST',
      headers: { Authorization: 'Bearer secret', 'X-Project-Key': 'key-1' },
      body: '{}',
    });
    expect(calls).toEqual([
      { url: 'https://origin.example.test/mcp', auth: 'Bearer secret', custom: 'key-1' },
      { url: 'https://other.example.test/mcp', auth: null, custom: null },
    ]);

    // Redirect hop to private IP is blocked.
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'https://internal.example.test/mcp' },
      }),
    );
    await expect(
      internalFetch('https://origin.example.test/mcp', { method: 'GET' }),
    ).rejects.toBeInstanceOf(McpPrivateNetworkError);
  });

  it('builds a minimal stdio env that strips unrelated parent secrets and keeps explicit overrides', () => {
    const env = buildProcessEnv(
      { PROJECT_TOKEN: 'explicit' },
      undefined,
      {
        PATH: '/usr/bin',
        HOME: '/home/dev',
        AWS_ACCESS_KEY_ID: 'nope',
        CUSTOM_APP_SECRET: 'nope',
        NCODE_ACCESS_TOKEN: 'nope',
      },
      process.platform,
      'minimal',
    );
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/dev',
      PROJECT_TOKEN: 'explicit',
    });
  });
});
