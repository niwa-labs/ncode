import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PluginSystemCloudTransport, PluginSystemCloudTransportError } from './cloud-transport.js';
import { writeFileChunkFully } from './file-chunk-writer.js';
import { initializePluginService } from './initialize.js';
import { PluginSystem } from './plugin-system.js';

// The transport is shared by the Plugin registry and Connector app clients.
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('writeFileChunkFully', () => {
  it('retries short file writes until the complete download chunk is persisted', async () => {
    const persisted: number[] = [];
    const writer = {
      write: vi.fn(async (buffer: Uint8Array, offset: number, length: number, _position: null) => {
        const bytesWritten = Math.min(2, length);
        persisted.push(...buffer.subarray(offset, offset + bytesWritten));
        return { bytesWritten };
      }),
    };

    await writeFileChunkFully(writer, new TextEncoder().encode('plugin'), downloadWriteError);

    expect(new TextDecoder().decode(Uint8Array.from(persisted))).toBe('plugin');
    expect(writer.write.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      [0, 6],
      [2, 4],
      [4, 2],
    ]);
  });

  it('fails closed when a file write makes no progress', async () => {
    const writer = {
      write: vi.fn(async () => ({ bytesWritten: 0 })),
    };

    await expect(
      writeFileChunkFully(writer, new Uint8Array([1]), downloadWriteError),
    ).rejects.toMatchObject({ code: 'DOWNLOAD_WRITE_FAILED' });
  });
});

function downloadWriteError(): PluginSystemCloudTransportError {
  return new PluginSystemCloudTransportError(
    'DOWNLOAD_WRITE_FAILED',
    'Plugin package download could not be written completely',
  );
}

describe('PluginSystemCloudTransport admission credential', () => {
  it('uses an explicit admission credential without re-reading the live identity', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ base_resp: { status_code: 0 } }),
    );
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl,
      authContextGetter: () => ({ accessToken: 'token-b', realUserID: 'bob' }),
      nowMs: () => 1_700_000_000_123,
    });

    await transport.request({
      method: 'POST',
      path: '/minimax-cloud/api/v1/connectors/tools/call',
      auth: 'required',
      authContext: { accessToken: 'token-a', realUserID: 'alice' },
      body: { provider: 'drive' },
    });

    const firstCall = fetchImpl.mock.calls[0];
    if (!firstCall) throw new Error('Cloud transport did not dispatch');
    const [url, init] = firstCall;
    expect(String(url)).toContain('user_id=alice');
    expect(String(url)).not.toContain('user_id=bob');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer token-a');
    expect(new Headers(init?.headers).has('token')).toBe(false);
    expect(init?.body).toBe('{"provider":"drive","common_param":{"user_id":"alice"}}');
  });
});

describe('PluginSystemCloudTransport dispatch boundary', () => {
  it('does not mark dispatch when authentication preflight rejects before fetch', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const onDispatch = vi.fn();
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl,
      authContextGetter: () => undefined,
    });

    await expect(
      transport.request({
        method: 'POST',
        path: '/minimax-cloud/api/v1/connectors/tools/call',
        auth: 'required',
        onDispatch,
      }),
    ).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(onDispatch).not.toHaveBeenCalled();
  });

  it('does not mark dispatch when fetch throws synchronously', async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => {
      throw new Error('sync fetch setup failed');
    });
    const onDispatch = vi.fn();
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl,
      authContextGetter: () => undefined,
    });

    await expect(
      transport.request({
        method: 'POST',
        path: '/minimax-cloud/api/v1/connectors/tools/call',
        auth: 'none',
        onDispatch,
      }),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(onDispatch).not.toHaveBeenCalled();
  });

  it('marks dispatch once after fetch returns its response promise', async () => {
    const events: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(() => {
      events.push('fetch');
      return Promise.resolve(Response.json({ base_resp: { status_code: 0 } }));
    });
    const onDispatch = vi.fn(() => events.push('dispatch'));
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl,
      authContextGetter: () => undefined,
    });

    await transport.request({
      method: 'POST',
      path: '/minimax-cloud/api/v1/connectors/tools/call',
      auth: 'none',
      onDispatch,
    });

    expect(events).toEqual(['fetch', 'dispatch']);
    expect(onDispatch).toHaveBeenCalledOnce();
  });
});

describe('PluginSystemCloudTransport', () => {
  it('signs anonymous and authenticated requests from the live trusted identity', async () => {
    let identity: { accessToken?: string; realUserID?: string } | undefined;
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ base_resp: { status_code: 0 } }),
    );
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl,
      authContextGetter: () => identity,
      appVersion: '2.3.4',
      previewSecret: 'preview',
      lane: 'blue',
      nowMs: () => 1_700_000_000_123,
    });

    await transport.request({
      method: 'GET',
      path: '/minimax-cloud/api/v1/marketplace/plugins',
      query: { keyword: 'notes' },
      auth: 'optional',
    });
    const anonymous = fetchImpl.mock.calls[0];
    expect(String(anonymous?.[0])).toContain('keyword=notes');
    expect(String(anonymous?.[0])).not.toContain('user_id=');
    expect(new Headers(anonymous?.[1]?.headers).has('token')).toBe(false);
    expect(new Headers(anonymous?.[1]?.headers).has('authorization')).toBe(false);

    identity = { accessToken: 'token-new', realUserID: '42' };
    await transport.request({
      method: 'GET',
      path: '/minimax-cloud/api/v1/marketplace/plugins',
      auth: 'none',
    });
    const forcedAnonymous = fetchImpl.mock.calls[1];
    expect(String(forcedAnonymous?.[0])).not.toContain('user_id=');
    expect(new Headers(forcedAnonymous?.[1]?.headers).has('token')).toBe(false);
    expect(new Headers(forcedAnonymous?.[1]?.headers).has('authorization')).toBe(false);

    await transport.request({
      method: 'GET',
      path: '/minimax-cloud/api/v1/marketplace/plugins',
      auth: 'optional',
    });
    const optionallyAuthenticated = fetchImpl.mock.calls[2];
    expect(String(optionallyAuthenticated?.[0])).toContain('user_id=42');
    expect(new Headers(optionallyAuthenticated?.[1]?.headers).get('authorization')).toBe(
      'Bearer token-new',
    );
    expect(new Headers(optionallyAuthenticated?.[1]?.headers).has('token')).toBe(false);

    await transport.request({
      method: 'POST',
      path: '/minimax-cloud/api/v1/plugins/notes/enable',
      body: { action: 'enable', common_param: { user_id: 'forged' } },
      auth: 'required',
    });
    const authenticated = fetchImpl.mock.calls[3];
    const headers = new Headers(authenticated?.[1]?.headers);
    expect(String(authenticated?.[0])).toContain('user_id=42');
    expect(authenticated?.[1]?.body).toBe('{"action":"enable","common_param":{"user_id":"42"}}');
    expect(headers.get('authorization')).toBe('Bearer token-new');
    expect(headers.has('token')).toBe(false);
    expect(headers.get('yy')).toMatch(/^[0-9a-f]{32}$/u);
    expect(headers.get('x-signature')).toMatch(/^[0-9a-f]{32}$/u);
    expect(headers.get('X-Minimax-Agent-Preview-Secret')).toBe('preview');
    expect(headers.get('bedrock-lane')).toBe('blue');
  });

  it('fails closed for missing auth and response errors without exposing response text', async () => {
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl: vi.fn<typeof fetch>(async () => Response.json({ base_resp: { status_code: 7 } })),
      authContextGetter: () => undefined,
    });

    await expect(
      transport.request({ method: 'GET', path: '/private', auth: 'required' }),
    ).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await expect(
      transport.request({ method: 'GET', path: '/public', auth: 'optional' }),
    ).rejects.toMatchObject({ code: 'BUSINESS_ERROR' });

    const broken = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl: vi.fn<typeof fetch>(async () => new Response('secret', { status: 503 })),
      authContextGetter: () => undefined,
    });
    await expect(
      broken.request({ method: 'GET', path: '/public', auth: 'optional' }),
    ).rejects.toMatchObject({ code: 'HTTP_ERROR', status: 503 });
  });

  it('normalizes network, payload, path, and download failures to stable errors', async () => {
    const network = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example/',
      fetchImpl: vi.fn<typeof fetch>(async () => {
        throw new Error('private network detail');
      }),
      authContextGetter: () => ({ accessToken: 'partial' }),
      timeoutMs: 1,
    });
    await expect(
      network.request({ method: 'GET', path: '/public', auth: 'optional' }),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    await expect(network.downloadToFile('not-a-url', '/tmp/unused')).rejects.toMatchObject({
      code: 'DOWNLOAD_URL_INVALID',
    });
    await expect(
      network.downloadToFile('https://oss.example/package.zip', '/tmp/unused'),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });

    const responses = [
      new Response('not-json'),
      Response.json([]),
      Response.json({ baseResp: {} }),
    ];
    const malformed = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl: vi.fn<typeof fetch>(async () => responses.shift() ?? Response.json({})),
      authContextGetter: () => undefined,
    });
    await expect(
      malformed.request({ method: 'GET', path: '/invalid-json', auth: 'optional' }),
    ).rejects.toMatchObject({ code: 'RESPONSE_INVALID' });
    await expect(
      malformed.request({ method: 'GET', path: '/invalid-record', auth: 'optional' }),
    ).rejects.toMatchObject({ code: 'RESPONSE_INVALID' });
    await expect(
      malformed.request({ method: 'POST', path: '/no-status', auth: 'optional' }),
    ).resolves.toEqual({ baseResp: {} });
    await expect(
      malformed.request({ method: 'GET', path: 'relative', auth: 'optional' }),
    ).rejects.toMatchObject({ code: 'PATH_INVALID' });
    await expect(
      malformed.request({ method: 'GET', path: '/https://invalid', auth: 'optional' }),
    ).rejects.toMatchObject({ code: 'PATH_INVALID' });
  });

  it('distinguishes caller cancellation from the bounded request timeout', async () => {
    const waitingFetch = vi.fn<typeof fetch>(async (_url, init) => {
      init?.signal?.throwIfAborted();
      await new Promise<void>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
      throw new Error('unreachable');
    });
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl: waitingFetch,
      authContextGetter: () => undefined,
      timeoutMs: 5,
    });

    await expect(
      transport.request({ method: 'GET', path: '/slow', auth: 'optional' }),
    ).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });

    const controller = new AbortController();
    controller.abort();
    await expect(
      transport.request({
        method: 'GET',
        path: '/cancelled',
        auth: 'optional',
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
  });

  it('streams a bounded HTTPS package to an exclusive regular file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plugin-cloud-transport-'));
    roots.push(root);
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl: vi.fn<typeof fetch>(async () => new Response(Buffer.from('plugin-bytes'))),
      authContextGetter: () => undefined,
    });
    const target = join(root, 'package.zip');

    await transport.downloadToFile('https://oss.example/package.zip', target);
    await expect(readFile(target, 'utf8')).resolves.toBe('plugin-bytes');
    await transport.downloadToFile('http://localhost/package.zip', join(root, 'local.zip'));
    await expect(
      transport.downloadToFile('http://oss.example/package.zip', join(root, 'bad.zip')),
    ).rejects.toMatchObject({ code: 'DOWNLOAD_URL_INVALID' });

    const tooLarge = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl: vi.fn<typeof fetch>(
        async () =>
          new Response(Buffer.from('x'), {
            headers: { 'content-length': String(1024 * 1024 * 1024) },
          }),
      ),
      authContextGetter: () => undefined,
    });
    await expect(
      tooLarge.downloadToFile('https://oss.example/large.zip', join(root, 'large.zip')),
    ).rejects.toMatchObject({ code: 'DOWNLOAD_TOO_LARGE' });
  });

  it('rejects invalid base URLs at construction', () => {
    expect(
      () =>
        new PluginSystemCloudTransport({
          baseUrl: '/relative',
          fetchImpl: vi.fn<typeof fetch>(),
          authContextGetter: () => undefined,
        }),
    ).toThrow(PluginSystemCloudTransportError);
  });

  it('forwards authContextInvalidator from initializePluginService on 401 and retries with refreshed token', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plugin-init-refresh-'));
    roots.push(root);
    let currentAuth = {
      accessToken: 'tok-old',
      realUserID: 'uid-1',
      loginEpoch: 'ep-1',
    };
    const seenAuthHeaders: Array<string | null> = [];
    const seenUserIds: Array<string | null> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/minimax-cloud/api/v1/plugins/full-state')) {
        const header = new Headers(init?.headers).get('authorization');
        seenAuthHeaders.push(header);
        seenUserIds.push(url.searchParams.get('user_id'));
        if (header === 'Bearer tok-old') {
          return new Response(JSON.stringify({ error: 'expired' }), { status: 401 });
        }
        return Response.json({ runtime_enabled: true, installations: [], effective_plugins: [] });
      }
      return Response.json({ plugins: [], has_more: false });
    });
    const authContextInvalidator = vi.fn(async (rejectedToken?: string, loginEpoch?: string) => {
      expect(rejectedToken).toBe('tok-old');
      expect(loginEpoch).toBe('ep-1');
      currentAuth = { accessToken: 'tok-new', realUserID: 'uid-1', loginEpoch: 'ep-1' };
    });
    const emptyQuery = {
      from: () => emptyQuery,
      where: () => emptyQuery,
      orderBy: () => emptyQuery,
      all: () => [],
      get: () => undefined,
      values: () => emptyQuery,
      onConflictDoUpdate: () => emptyQuery,
      run: () => ({ changes: 0 }),
    };
    const service = initializePluginService(
      {
        dataDir: root,
        database: {
          select: () => emptyQuery,
          insert: () => emptyQuery,
          delete: () => emptyQuery,
          transaction: <T>(fn: (tx: unknown) => T) => fn({
            select: () => emptyQuery,
            insert: () => emptyQuery,
            delete: () => emptyQuery,
          }),
        } as never,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        authContextGetter: () => currentAuth,
        authContextInvalidator,
        fetchImpl,
        appVersion: '0.4.2',
        metrics: { counter: vi.fn(), histogram: vi.fn(), gauge: vi.fn() } as never,
        mcp: {
          getRuntimeNameRegistry: () => undefined,
          onDidChangeServers: () => () => undefined,
          listServers: async () => [],
        } as never,
        skill: {
          listSkills: async () => ({ skills: [] }),
          listRuntimeSkills: async () => ({ skills: [] }),
        } as never,
        listReservations: async () => ({ skillNames: [], mcpServerNames: [], toolNames: [] }),
        standaloneSkillIdentities: async () => ({ names: new Set(), sourceUrls: new Set() }),
      },
      {
        attach: () => ({
          tryPublish: (work) => work(),
        }),
      },
    );
    try {
      await service.ready();
      await service.plugin.refresh();
      expect(authContextInvalidator).toHaveBeenCalledTimes(1);
      expect(seenAuthHeaders[0]).toBe('Bearer tok-old');
      expect(seenAuthHeaders).toContain('Bearer tok-new');
      expect(seenUserIds.every((uid) => uid === 'uid-1')).toBe(true);
    } finally {
      await service.close();
    }
  });

  it('re-syncs official plugins on same-principal loginEpoch rotation (A1 -> A2)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plugin-system-relogin-'));
    roots.push(root);
    let currentAuth = {
      accessToken: 'tok-a1',
      realUserID: 'uid-alice',
      loginEpoch: 'ep-a1',
    };
    const reconciledTokens: string[] = [];
    const system = new PluginSystem({
      dataDir: root,
      officialCacheRoot: join(root, 'official'),
      repository: {
        listOfficialInstallations: () => [],
        listEnabledOfficialInstallations: () => [],
        readOfficialState: () => ({ runtimeEnabled: true, installations: [] }),
        isLocalPluginEnabled: () => true,
        setLocalPluginEnabled: () => undefined,
      } as never,
      authContextGetter: () => currentAuth,
      deploymentGetter: () => 'cn-prod',
      listReservations: async () => ({ skillNames: [], mcpServerNames: [], toolNames: [] }),
      officialReconciler: {
        reconcile: async () => {
          reconciledTokens.push(currentAuth.accessToken);
          return false;
        },
      },
      localDirectoryWatcherFactory: () => ({
        start: async () => undefined,
        whenIdle: async () => undefined,
        close: () => undefined,
      }),
    });
    system.attachPublicationPort({
      tryPublish: (work) => work(),
    });
    try {
      await system.initialize();
      await vi.waitFor(() => expect(reconciledTokens).toEqual(['tok-a1']));

      // Same-epoch token rotation does not trigger a duplicate full-state sync.
      currentAuth = { accessToken: 'tok-a1-refreshed', realUserID: 'uid-alice', loginEpoch: 'ep-a1' };
      system.authContextChanged();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(reconciledTokens).toEqual(['tok-a1']);

      // Fresh loginEpoch for the SAME principal triggers a new full-state sync.
      currentAuth = { accessToken: 'tok-a2', realUserID: 'uid-alice', loginEpoch: 'ep-a2' };
      system.authContextChanged();
      await vi.waitFor(() => expect(reconciledTokens).toEqual(['tok-a1', 'tok-a2']));
    } finally {
      await system.dispose();
    }
  });
});
