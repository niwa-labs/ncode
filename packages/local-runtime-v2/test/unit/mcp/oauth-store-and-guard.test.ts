import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  McpOAuthAuthorizationRequiredError,
  McpRefreshLockBusyError,
} from '@mavis/mcp/oauth';
import {
  assertPublicOAuthUrl,
  computeMcpOAuthCredentialKey,
  createPrivateNetworkGuardedFetch,
  isPrivateIpAddress,
  McpOAuthError,
  McpOAuthFileStore,
  McpOAuthManager,
  resolveMcpOAuthBinding,
} from '../../../src/service/mcp/oauth/index.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-oauth-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('McpOAuthFileStore', () => {
  it('stores records atomically with 0o700 dir and 0o600 file modes, persists client secrets, and reaps stale records', async () => {
    const dir = await makeTempDir();
    let now = 1_000_000;
    const store = new McpOAuthFileStore(dir, { nowMs: () => now });
    const oldKey = computeMcpOAuthCredentialKey('user', 'https://old.example.com/mcp');
    const freshKey = computeMcpOAuthCredentialKey('user', 'https://fresh.example.com/mcp');

    const oldServerStore = store.forCredentialKey(oldKey);
    await oldServerStore.save({
      serverUrl: 'https://old.example.com/mcp',
      tokens: { access_token: 'tok-old', token_type: 'Bearer' },
    });

    await store.setUserClientSecret('my-server', 'super-secret-value');
    expect(await store.hasUserClientSecret('my-server')).toBe(true);
    expect(await store.getUserClientSecret('my-server')).toBe('super-secret-value');

    if (process.platform !== 'win32') {
      const dirStat = await stat(store.directoryPath);
      expect(dirStat.mode & 0o777).toBe(0o700);
      const recordStat = await stat(join(store.directoryPath, `${oldKey}.json`));
      expect(recordStat.mode & 0o777).toBe(0o600);
      const secretsStat = await stat(join(store.directoryPath, 'client-secrets.json'));
      expect(secretsStat.mode & 0o777).toBe(0o600);
    }

    // Advance 37 hours and save fresh record; reapUnused(36h) must remove only oldKey.
    now += 37 * 3_600_000;
    await store.forCredentialKey(freshKey).save({
      serverUrl: 'https://fresh.example.com/mcp',
      tokens: { access_token: 'tok-fresh', token_type: 'Bearer' },
    });

    const reaped = await store.reapUnused(36 * 3_600_000);
    expect(reaped).toBe(1);
    expect(await store.readRecord(oldKey)).toBeUndefined();
    expect(await store.readRecord(freshKey)).toBeDefined();
    // client-secrets.json must never be reaped.
    expect(await store.getUserClientSecret('my-server')).toBe('super-secret-value');

    await store.deleteUserClientSecret('my-server');
    expect(await store.hasUserClientSecret('my-server')).toBe(false);
  });

  it('serializes refresh locks via proper-lockfile and throws McpRefreshLockBusyError when contended', async () => {
    const dir = await makeTempDir();
    const key = computeMcpOAuthCredentialKey('user', 'https://lock.example.com/mcp');
    const holder = new McpOAuthFileStore(dir);
    const contender = new McpOAuthFileStore(dir, {
      lockOptions: { realpath: false, stale: 15_000, retries: 0 },
    });

    let releaseHolder!: () => void;
    const locked = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    let enteredHolder!: () => void;
    const holderEntered = new Promise<void>((resolve) => {
      enteredHolder = resolve;
    });

    const holderTask = holder.forCredentialKey(key).withRefreshLock(async () => {
      enteredHolder();
      await locked;
      return 'done';
    });

    await holderEntered;
    await expect(
      contender.forCredentialKey(key).withRefreshLock(async () => 'should-not-run'),
    ).rejects.toBeInstanceOf(McpRefreshLockBusyError);

    releaseHolder();
    expect(await holderTask).toBe('done');
  });
});

describe('Private-network DNS guard', () => {
  it('classifies IPv4 and IPv6 private/loopback/link-local/CGNAT/mapped ranges accurately', () => {
    for (const addr of [
      '127.0.0.1',
      '0.0.0.1',
      '10.2.3.4',
      '100.64.0.1',
      '100.127.255.254',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.0.1',
      '224.0.0.1',
      '240.0.0.1',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.1',
    ]) {
      expect(isPrivateIpAddress(addr), `expected ${addr} to be private`).toBe(true);
    }

    for (const addr of [
      '93.184.216.34',
      '8.8.8.8',
      '100.63.255.255',
      '172.32.0.1',
      '2606:2800:220:1:248:1893:25c8:1946',
    ]) {
      expect(isPrivateIpAddress(addr), `expected ${addr} to be public`).toBe(false);
    }
  });

  it('blocks private DNS resolutions and 302 redirects to private targets with MCP_OAUTH_PRIVATE_NETWORK_BLOCKED', async () => {
    await expect(
      assertPublicOAuthUrl('https://internal.example.test/oauth', async () => [
        { address: '10.0.0.5', family: 4 },
      ]),
    ).rejects.toMatchObject({ code: 'MCP_OAUTH_PRIVATE_NETWORK_BLOCKED' });

    await expect(
      assertPublicOAuthUrl('http://localhost:8080/oauth'),
    ).rejects.toMatchObject({ code: 'MCP_OAUTH_PRIVATE_NETWORK_BLOCKED' });

    const baseFetch = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://public.example.com/start') {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        });
      }
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;

    const guarded = createPrivateNetworkGuardedFetch(baseFetch, async (host) =>
      host === 'public.example.com' ? [{ address: '93.184.216.34', family: 4 }] : [],
    );

    await expect(guarded('https://public.example.com/start')).rejects.toMatchObject({
      code: 'MCP_OAUTH_PRIVATE_NETWORK_BLOCKED',
    });
    expect(baseFetch).toHaveBeenCalledTimes(1);
  });
});

describe('McpOAuthManager trust, background gate, and RFC 7009 revocation', () => {
  it('enforces confirm trust for project servers, background auth_required dedupe, and RFC 7009 revocation on clear', async () => {
    const dir = await makeTempDir();
    const store = new McpOAuthFileStore(dir);
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const revokedCalls: Array<{ url: string; body: string }> = [];

    const mockFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/.well-known/oauth-protected-resource')) {
        return new Response(
          JSON.stringify({
            resource: 'https://mcp.example.com/rpc',
            authorization_servers: ['https://auth.example.com'],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/.well-known/oauth-authorization-server')) {
        return new Response(
          JSON.stringify({
            issuer: 'https://auth.example.com',
            authorization_endpoint: 'https://auth.example.com/authorize',
            token_endpoint: 'https://auth.example.com/token',
            revocation_endpoint: 'https://auth.example.com/revoke',
            response_types_supported: ['code'],
            code_challenge_methods_supported: ['S256'],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'https://auth.example.com/revoke') {
        revokedCalls.push({ url, body: String(init?.body ?? '') });
        return new Response('', { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const manager = new McpOAuthManager({
      store,
      fetchImpl: mockFetch,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      publishGlobalEvent: (type, payload) => {
        events.push({ type, payload });
      },
    });

    try {
      const projectBinding = resolveMcpOAuthBinding({
        target: { kind: 'project', serverName: 'docs', workspaceRoot: '/tmp/repo' },
        serverUrl: 'https://mcp.example.com/rpc',
      });
      expect(projectBinding.trust).toBe('confirm');
      expect(projectBinding.privateNetwork).toBe('deny');

      // Project start without confirmation token returns confirm step.
      const startRes = await manager.start(projectBinding);
      expect(startRes.status).toBe('confirm');
      if (startRes.status === 'confirm') {
        expect(startRes.confirmation.issuer).toBe('https://auth.example.com');
        expect(startRes.confirmation.authorizationHost).toBe('auth.example.com');
      }

      // Mark stored token as needs_reauth and verify background gate skips connect + dedupes event.
      await store.writeRecord(
        projectBinding.credentialKey,
        {
          serverUrl: projectBinding.canonicalServerUrl,
          tokens: {
            access_token: 'acc-1',
            refresh_token: 'ref-1',
            token_type: 'Bearer',
          },
          discovery: {
            authorizationServerUrl: 'https://auth.example.com',
            authorizationServerMetadata: {
              issuer: 'https://auth.example.com',
              authorization_endpoint: 'https://auth.example.com/authorize',
              token_endpoint: 'https://auth.example.com/token',
              revocation_endpoint: 'https://auth.example.com/revoke',
            } as never,
          },
        },
        { needsReauth: true, reauthReason: 'insufficient_scope' },
      );

      await expect(
        manager.createAuthProvider(projectBinding, { background: true, sessionId: 'sess-1' }),
      ).rejects.toBeInstanceOf(McpOAuthAuthorizationRequiredError);
      await expect(
        manager.createAuthProvider(projectBinding, { background: true, sessionId: 'sess-1' }),
      ).rejects.toBeInstanceOf(McpOAuthAuthorizationRequiredError);

      const authRequiredEvents = events.filter((e) => e.type === 'mcp.auth_required');
      expect(authRequiredEvents).toHaveLength(1);

      // Clear revokes refresh + access token best-effort and removes record.
      await manager.clear(projectBinding);
      expect(await store.readRecord(projectBinding.credentialKey)).toBeUndefined();
      expect(revokedCalls).toHaveLength(2);
      expect(revokedCalls[0]?.body).toContain('token=ref-1');
      expect(revokedCalls[1]?.body).toContain('token=acc-1');

      // Static Authorization rejects OAuth start.
      const staticBinding = resolveMcpOAuthBinding({
        target: { kind: 'user', serverName: 'static-srv' },
        serverUrl: 'https://mcp.example.com/rpc',
        headers: { Authorization: 'Bearer fixed' },
      });
      await expect(manager.start(staticBinding)).rejects.toBeInstanceOf(McpOAuthError);
      await expect(manager.start(staticBinding)).rejects.toMatchObject({
        code: 'MCP_OAUTH_STATIC_AUTHORIZATION',
      });
    } finally {
      await manager.close();
    }
  });

  it('routes pre-expiry token refresh through the private-network-guarded fetch for project servers', async () => {
    const dir = await makeTempDir();
    let now = 1_700_000_000_000;
    const store = new McpOAuthFileStore(dir, { nowMs: () => now });
    const fetchCalls: string[] = [];

    const mockFetch = (async (input: string | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetchCalls.push(url);
      if (url === 'https://auth.example.com/token') {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://127.0.0.1/steal' },
        });
      }
      return new Response('unexpected', { status: 500 });
    }) as unknown as typeof fetch;

    const manager = new McpOAuthManager({
      store,
      fetchImpl: mockFetch,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      nowMs: () => now,
    });

    try {
      const projectBinding = resolveMcpOAuthBinding({
        target: { kind: 'project', serverName: 'docs', workspaceRoot: '/tmp/repo' },
        serverUrl: 'https://mcp.example.com/rpc',
      });
      // Write a token expiring within 10s so pre-expiry refresh triggers.
      await store.writeRecord(projectBinding.credentialKey, {
        serverUrl: projectBinding.canonicalServerUrl,
        tokens: {
          access_token: 'expiring-token',
          refresh_token: 'ref-1',
          token_type: 'Bearer',
        },
        tokensExpireAt: now + 10_000,
        clientInformation: {
          client_id: 'cid-1',
          redirect_uris: ['http://127.0.0.1/callback'],
        },
        discovery: {
          authorizationServerUrl: 'https://auth.example.com',
          authorizationServerMetadata: {
            issuer: 'https://auth.example.com',
            authorization_endpoint: 'https://auth.example.com/authorize',
            token_endpoint: 'https://auth.example.com/token',
            response_types_supported: ['code'],
          } as never,
        },
      });

      const provider = await manager.createAuthProvider(projectBinding);
      expect(provider).toBeDefined();
      // token() tries guarded pre-refresh; redirect to 127.0.0.1 is blocked, never reaching 127.0.0.1.
      const token = await provider!.token();
      expect(token).toBe('expiring-token');
      expect(fetchCalls).not.toContain('http://127.0.0.1/steal');
    } finally {
      await manager.close();
    }
  });
});
