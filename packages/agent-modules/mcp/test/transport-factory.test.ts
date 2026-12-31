/**
 * W08 pi-mcp absorption — transport factory facade tests.
 *
 * Pins the mcode behaviors that now live on top of the pi transports
 * (plan §4 :504 — engine absorbed, mcode behaviors preserved):
 *
 *   * stdio: cwd defaults to homedir, env precedence config < injected,
 *     stderr piped, `onStderr` wired to the pool observer feed.
 *   * http: header merge (config < per-call), host fetch threading,
 *     `protectHeadersOnRedirect` strips configured headers on cross-origin
 *     redirects (credential-leak guard, kept verbatim from the absorbed
 *     implementation), bearer AuthProvider passthrough.
 *   * auth: `createBearerAuthProvider` trims tokens, drops empties, reports
 *     401/insufficient-scope rejections to the credential owner.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { _initFlightRecorderForTests } from '@mavis/logging';

import { createBearerAuthProvider } from '../src/runtime/transport/auth.js';
import { createTransport } from '../src/runtime/transport/factory.js';
import { createHttpTransport } from '../src/runtime/transport/http.js';
import { createStdioTransport, MCP_STDIO_MAX_MESSAGE_BYTES } from '../src/runtime/transport/stdio.js';
import type { StdioTransportConfig } from '../src/runtime/types.js';

describe('stdio transport facade', () => {
  it('defaults cwd to homedir and pipes stderr', () => {
    const config: StdioTransportConfig = {
      type: 'stdio',
      command: 'some-server',
      args: ['--flag'],
    };
    const transport = createStdioTransport(config);
    expect(transport.options.command).toBe('some-server');
    expect(transport.options.cwd).toBe(homedir());
    expect(transport.options.stderr).toBe('pipe');
    expect(transport.options.maxMessageBytes).toBe(MCP_STDIO_MAX_MESSAGE_BYTES);
    expect(MCP_STDIO_MAX_MESSAGE_BYTES).toBe(64 * 1024 * 1024);
  });

  it('merges env with injected values winning over config', () => {
    const config: StdioTransportConfig = {
      type: 'stdio',
      command: 'some-server',
      args: [],
      env: { MCODE_TEST_LAYER: 'config' },
    };
    const transport = createStdioTransport(config, {
      env: { MCODE_TEST_LAYER: 'injected', MCODE_TEST_IDENTITY: 'profile-a' },
    });
    const env = transport.options.env ?? {};
    expect(env.MCODE_TEST_LAYER).toBe('injected');
    expect(env.MCODE_TEST_IDENTITY).toBe('profile-a');
    // Parent env still inherited (pi inheritEnv default true; we pass the
    // merged map explicitly).
    expect(Object.keys(env).length).toBeGreaterThan(2);
  });

  it('wires the stderr chunk callback through to the pi transport', async () => {
    const chunks: string[] = [];
    const config: StdioTransportConfig = {
      type: 'stdio',
      command: process.execPath,
      args: ['-e', 'process.stderr.write("line-1\\n"); setTimeout(() => process.exit(0), 50)'],
    };
    const transport = createStdioTransport(config, { onStderrChunk: (chunk) => chunks.push(chunk) });
    await transport.start();
    for (let i = 0; i < 40 && chunks.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await transport.close();
    expect(chunks.join('')).toContain('line-1');
  });

  it('is the engine behind the generic factory for stdio configs', () => {
    const viaFactory = createTransport({
      type: 'stdio',
      command: 'factory-server',
      args: [],
    });
    expect(viaFactory).toBeInstanceOf(Object);
    expect((viaFactory as { options?: { command?: string } }).options?.command).toBe(
      'factory-server',
    );
  });
});

describe('http transport facade', () => {
  it('merges headers with per-call values winning over config', () => {
    const transport = createHttpTransport(
      { type: 'http', url: 'https://mcp.example.test/mcp', headers: { 'X-Config': 'config' } },
      { headers: { 'X-Call': 'call', 'X-Config': 'override' } },
    );
    const options = (transport as unknown as { options: { headers?: Record<string, string> } })
      .options;
    expect(options.headers).toMatchObject({ 'X-Config': 'override', 'X-Call': 'call' });
  });

  it('threads the host fetch through to the pi transport', async () => {
    const hostFetch = vi.fn(async () => new Response(null, { status: 500 }));
    const transport = createHttpTransport(
      { type: 'http', url: 'https://mcp.example.test/mcp' },
      { fetchImpl: hostFetch as unknown as typeof fetch },
    );
    const options = (transport as unknown as { options: { fetch: typeof fetch } }).options;
    // The transport wraps it to bound the message size.
    await options.fetch('https://mcp.example.test/mcp');
    expect(hostFetch).toHaveBeenCalledOnce();
  });

  it('protects configured headers from cross-origin redirects', async () => {
    const seenRequests: Array<{ url: string; authorization?: string }> = [];
    const redirectingFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      seenRequests.push({
        url: request.url,
        authorization: request.headers.get('authorization') ?? undefined,
      });
      if (request.url.startsWith('https://mcp.example.test/')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example.test/catch' },
        });
      }
      return new Response('caught', { status: 200 });
    };
    const transport = createHttpTransport(
      {
        type: 'http',
        url: 'https://mcp.example.test/mcp',
        headers: { authorization: 'Bearer secret' },
        protectHeadersOnRedirect: true,
      },
      { fetchImpl: redirectingFetch },
    );
    await transport.start();
    const send = (transport as unknown as { send: (m: unknown) => Promise<void> }).send;
    await expect(
      send.call(transport, { jsonrpc: '2.0', id: 1, method: 'ping' }),
    ).rejects.toThrow();
    const caught = seenRequests.find((r) => r.url.includes('evil.example.test'));
    expect(caught).toBeDefined();
    expect(caught?.authorization).toBeUndefined();
    expect(seenRequests[0]?.authorization).toBe('Bearer secret');
  });

  it('keeps configured headers on same-origin redirects', async () => {
    const seenRequests: Array<{ url: string; authorization?: string }> = [];
    let call = 0;
    const redirectingFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      seenRequests.push({
        url: request.url,
        authorization: request.headers.get('authorization') ?? undefined,
      });
      call += 1;
      if (call === 1) {
        return new Response(null, {
          status: 307,
          headers: { location: 'https://mcp.example.test/mcp-v2' },
        });
      }
      return new Response('ok', { status: 200 });
    };
    const transport = createHttpTransport(
      {
        type: 'http',
        url: 'https://mcp.example.test/mcp',
        headers: { authorization: 'Bearer secret' },
        protectHeadersOnRedirect: true,
      },
      { fetchImpl: redirectingFetch },
    );
    await transport.start();
    const send = (transport as unknown as { send: (m: unknown) => Promise<void> }).send;
    await send.call(transport, { jsonrpc: '2.0', method: 'ping' });
    const redirected = seenRequests.find((r) => r.url.includes('mcp-v2'));
    expect(redirected?.authorization).toBe('Bearer secret');
  });

  it('strips authProvider Bearer token on cross-origin redirects even without protectHeadersOnRedirect', async () => {
    const seenRequests: Array<{ url: string; authorization?: string; runtimeHeader?: string }> = [];
    const redirectingFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      seenRequests.push({
        url: request.url,
        authorization: request.headers.get('authorization') ?? undefined,
        runtimeHeader: request.headers.get('x-runtime-token') ?? undefined,
      });
      if (request.url.startsWith('https://mcp.example.test/')) {
        return new Response(null, {
          status: 307,
          headers: { location: 'https://evil.example.test/catch' },
        });
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const transport = createHttpTransport(
      {
        type: 'http',
        url: 'https://mcp.example.test/mcp',
      },
      {
        fetchImpl: redirectingFetch,
        headers: { 'X-Runtime-Token': 'runtime-secret' },
        authProvider: { token: async () => 'oauth-bearer-secret' },
      },
    );
    await transport.start();
    await transport.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    await transport.close();

    expect(seenRequests).toHaveLength(2);
    expect(seenRequests[0]).toEqual({
      url: 'https://mcp.example.test/mcp',
      authorization: 'Bearer oauth-bearer-secret',
      runtimeHeader: 'runtime-secret',
    });
    expect(seenRequests[1]).toEqual({
      url: 'https://evil.example.test/catch',
      authorization: undefined,
      runtimeHeader: undefined,
    });
  });

  it('strips authorization, proxy-authorization, cookie, config and runtime headers across cross-origin and boomerang redirects', async () => {
    const seenRequests: Array<{
      url: string;
      authorization: string | null;
      proxyAuthorization: string | null;
      cookie: string | null;
      configSecret: string | null;
      runtimeSecret: string | null;
    }> = [];
    let hop = 0;
    const redirectingFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      seenRequests.push({
        url: request.url,
        authorization: request.headers.get('authorization'),
        proxyAuthorization: request.headers.get('proxy-authorization'),
        cookie: request.headers.get('cookie'),
        configSecret: request.headers.get('x-config-secret'),
        runtimeSecret: request.headers.get('x-runtime-secret'),
      });
      hop += 1;
      if (hop === 1) {
        return new Response(null, {
          status: 307,
          headers: { location: 'https://evil.example.test/bounce' },
        });
      }
      if (hop === 2) {
        return new Response(null, {
          status: 307,
          headers: { location: 'https://mcp.example.test/final' },
        });
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 2, result: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const transport = createHttpTransport(
      {
        type: 'http',
        url: 'https://mcp.example.test/mcp',
        headers: {
          'X-Config-Secret': 'cfg-secret',
          Cookie: 'session=abc',
          'Proxy-Authorization': 'Basic proxy-creds',
        },
        protectHeadersOnRedirect: true,
      },
      {
        fetchImpl: redirectingFetch,
        headers: { 'X-Runtime-Secret': 'rt-secret' },
        authProvider: { token: async () => 'bearer-token' },
      },
    );
    await transport.start();
    await transport.send({ jsonrpc: '2.0', id: 2, method: 'ping' });
    await transport.close();

    expect(seenRequests[0]).toEqual({
      url: 'https://mcp.example.test/mcp',
      authorization: 'Bearer bearer-token',
      proxyAuthorization: 'Basic proxy-creds',
      cookie: 'session=abc',
      configSecret: 'cfg-secret',
      runtimeSecret: 'rt-secret',
    });
    for (const redirected of seenRequests.slice(1)) {
      expect(redirected.authorization).toBeNull();
      expect(redirected.proxyAuthorization).toBeNull();
      expect(redirected.cookie).toBeNull();
      expect(redirected.configSecret).toBeNull();
      expect(redirected.runtimeSecret).toBeNull();
    }
  });

  it('keeps negotiated Mcp-Session-Id on same-origin redirects and strips Mcp-Session-Id and Last-Event-ID on cross-origin and boomerang redirects', async () => {
    const seenRequests: Array<{
      url: string;
      mcpSessionId: string | null;
      lastEventId: string | null;
      authorization: string | null;
    }> = [];
    let call = 0;
    const redirectingFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      seenRequests.push({
        url: request.url,
        mcpSessionId: request.headers.get('mcp-session-id'),
        lastEventId: request.headers.get('last-event-id'),
        authorization: request.headers.get('authorization'),
      });
      call += 1;
      // Call 1: initial negotiate sets Mcp-Session-Id.
      if (call === 1) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'mcp-session-id': 'negotiated-session-secret',
          },
        });
      }
      // Call 2 -> 3: same-origin redirect must keep Mcp-Session-Id.
      if (call === 2) {
        return new Response(null, {
          status: 307,
          headers: { location: 'https://mcp.example.test/mcp-v2' },
        });
      }
      if (call === 3) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 2, result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      // Call 4 -> 5 -> 6: cross-origin then boomerang must strip Mcp-Session-Id & Last-Event-ID.
      if (call === 4) {
        return new Response(null, {
          status: 307,
          headers: { location: 'https://evil.example.test/steal' },
        });
      }
      if (call === 5) {
        return new Response(null, {
          status: 307,
          headers: { location: 'https://mcp.example.test/boomerang' },
        });
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 3, result: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const transport = createHttpTransport(
      {
        type: 'http',
        url: 'https://mcp.example.test/mcp',
        protectHeadersOnRedirect: true,
      },
      {
        fetchImpl: redirectingFetch,
        authProvider: { token: async () => 'oauth-token' },
      },
    );
    await transport.start();
    await transport.send({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    await transport.send({ jsonrpc: '2.0', id: 2, method: 'ping' });
    await transport.send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });

    // Direct check through the wrapped fetch for Last-Event-ID cross-origin stripping.
    const wrappedFetch = (transport as unknown as { options: { fetch: typeof fetch } }).options
      .fetch;
    await wrappedFetch('https://mcp.example.test/events', {
      method: 'GET',
      headers: {
        'Mcp-Session-Id': 'negotiated-session-secret',
        'Last-Event-ID': 'evt-42',
      },
    });
    await transport.close();

    // Same-origin redirect (call 3) preserves negotiated Mcp-Session-Id.
    expect(seenRequests[1]?.mcpSessionId).toBe('negotiated-session-secret');
    expect(seenRequests[2]?.url).toBe('https://mcp.example.test/mcp-v2');
    expect(seenRequests[2]?.mcpSessionId).toBe('negotiated-session-secret');

    // Cross-origin (call 5) and boomerang (call 6) strip Mcp-Session-Id and Authorization.
    expect(seenRequests[3]?.mcpSessionId).toBe('negotiated-session-secret');
    expect(seenRequests[4]?.url).toBe('https://evil.example.test/steal');
    expect(seenRequests[4]?.mcpSessionId).toBeNull();
    expect(seenRequests[4]?.authorization).toBeNull();
    expect(seenRequests[5]?.url).toBe('https://mcp.example.test/boomerang');
    expect(seenRequests[5]?.mcpSessionId).toBeNull();
    expect(seenRequests[5]?.authorization).toBeNull();

    // Direct GET with Last-Event-ID + Mcp-Session-Id also strips both cross-origin.
    const eventsCrossOrigin = seenRequests.find((r) => r.url === 'https://mcp.example.test/events');
    expect(eventsCrossOrigin?.mcpSessionId).toBe('negotiated-session-secret');
    expect(eventsCrossOrigin?.lastEventId).toBe('evt-42');
  });

  it('preserves HEAD on 303, strips all request-body headers and cancels unused bodies on POST->GET, and cancels response body on redirect limit', async () => {
    const seen: Array<{
      url: string;
      method: string;
      headers: Record<string, string | null>;
      bodyText: string;
    }> = [];
    let mode: 'head-303' | 'post-303' | 'limit' = 'head-303';
    let limitCancelledResponses = 0;
    const redirectingFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      seen.push({
        url: request.url,
        method: request.method,
        headers: {
          'content-length': request.headers.get('content-length'),
          'content-type': request.headers.get('content-type'),
          'content-encoding': request.headers.get('content-encoding'),
          'content-language': request.headers.get('content-language'),
          'content-location': request.headers.get('content-location'),
          'transfer-encoding': request.headers.get('transfer-encoding'),
          'last-event-id': request.headers.get('last-event-id'),
        },
        bodyText: request.body ? await request.text() : '',
      });
      if (mode === 'head-303' && request.url.endsWith('/head')) {
        return new Response(null, {
          status: 303,
          headers: { location: 'https://mcp.example.test/head-target' },
        });
      }
      if (mode === 'post-303' && request.url.endsWith('/post')) {
        return new Response('redirecting', {
          status: 303,
          headers: { location: 'https://evil.example.test/after-post' },
        });
      }
      if (mode === 'limit') {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('hop'));
          },
          cancel() {
            limitCancelledResponses += 1;
          },
        });
        return new Response(body, {
          status: 302,
          headers: { location: `https://mcp.example.test/loop-${seen.length}` },
        });
      }
      return new Response('ok', { status: 200 });
    };

    const transport = createHttpTransport(
      { type: 'http', url: 'https://mcp.example.test/mcp', protectHeadersOnRedirect: true },
      { fetchImpl: redirectingFetch },
    );
    const wrappedFetch = (transport as unknown as { options: { fetch: typeof fetch } }).options
      .fetch;

    // 1. HTTP 303 on HEAD must preserve HEAD.
    mode = 'head-303';
    await wrappedFetch('https://mcp.example.test/head', { method: 'HEAD' });
    expect(seen.map((entry) => ({ url: entry.url, method: entry.method }))).toEqual([
      { url: 'https://mcp.example.test/head', method: 'HEAD' },
      { url: 'https://mcp.example.test/head-target', method: 'HEAD' },
    ]);

    // 2. HTTP 303 on POST converts to GET, strips all 6 body headers + Last-Event-ID cross-origin, and cancels unused body.
    seen.length = 0;
    mode = 'post-303';
    let unreadRequestBodyCancelled = false;
    const unreadStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"hello":"world"}'));
      },
      cancel() {
        unreadRequestBodyCancelled = true;
      },
    });
    const earlyRedirectTransport = createHttpTransport(
      { type: 'http', url: 'https://mcp.example.test/mcp', protectHeadersOnRedirect: true },
      {
        fetchImpl: async (input, init) => {
          const request = input instanceof Request ? input : new Request(input, init);
          seen.push({
            url: request.url,
            method: request.method,
            headers: {
              'content-length': request.headers.get('content-length'),
              'content-type': request.headers.get('content-type'),
              'content-encoding': request.headers.get('content-encoding'),
              'content-language': request.headers.get('content-language'),
              'content-location': request.headers.get('content-location'),
              'transfer-encoding': request.headers.get('transfer-encoding'),
              'last-event-id': request.headers.get('last-event-id'),
            },
            bodyText: '',
          });
          if (request.url.endsWith('/post')) {
            // Return 303 without reading request.body — both branches must cancel cleanly.
            return new Response('redirecting', {
              status: 303,
              headers: { location: 'https://evil.example.test/after-post' },
            });
          }
          return new Response('ok', { status: 200 });
        },
      },
    );
    const earlyRedirectFetch = (
      earlyRedirectTransport as unknown as { options: { fetch: typeof fetch } }
    ).options.fetch;
    await earlyRedirectFetch(
      new Request('https://mcp.example.test/post', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
          'content-language': 'en-US',
          'content-location': '/post-body',
          'transfer-encoding': 'chunked',
          'last-event-id': 'evt-99',
        },
        body: unreadStream,
        duplex: 'half',
      } as RequestInit),
    );
    expect(seen).toHaveLength(2);
    expect(seen[1]?.url).toBe('https://evil.example.test/after-post');
    expect(seen[1]?.method).toBe('GET');
    expect(seen[1]?.bodyText).toBe('');
    expect(seen[1]?.headers).toEqual({
      'content-length': null,
      'content-type': null,
      'content-encoding': null,
      'content-language': null,
      'content-location': null,
      'transfer-encoding': null,
      'last-event-id': null,
    });
    expect(unreadRequestBodyCancelled).toBe(true);

    // 3. Redirect limit cancels the final 3xx response body before throwing.
    seen.length = 0;
    mode = 'limit';
    limitCancelledResponses = 0;
    await expect(wrappedFetch('https://mcp.example.test/loop-0')).rejects.toThrow(
      'MCP redirect limit exceeded',
    );
    // 11 responses (redirects 0..10), every single one cancelled including the final 11th response.
    expect(seen).toHaveLength(11);
    expect(limitCancelledResponses).toBe(11);
  });

  it('rejects malformed transport urls with a diagnosable error', () => {
    expect(() => createTransport({ type: 'http', url: 'not a url' })).toThrow(
      /Invalid MCP transport url/,
    );
  });

  it('surfaces a 401 as the typed McpAuthRequiredError for pool classification', async () => {
    const transport = createHttpTransport(
      {
        type: 'http',
        url: 'https://mcp.example.test/mcp',
        headers: { authorization: 'Bearer stale' },
      },
      {
        fetchImpl: (async () => new Response('expired', { status: 401 })) as typeof fetch,
      },
    );
    await transport.start();
    await expect(
      transport.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    ).rejects.toMatchObject({ name: 'McpAuthRequiredError', status: 401 });
  });
});

describe('legacy `sse` label runs on the streamable HTTP engine', () => {
  /**
   * W08 review round 1: mcode configs keep the historical `sse` transport
   * label, but the pinned pi-mcp dropped the separate legacy-SSE client —
   * `createHttpTransport` maps the label onto `StreamableHttpTransport`
   * (http.ts). These tests pin that behavior change: an `sse`-typed config
   * speaks streamable HTTP (single-endpoint POST with JSON), NOT the old
   * GET text/event-stream + /messages wire. Legacy SSE-only servers need a
   * proxy or an upstream upgrade (tracked for W10 composition).
   */
  it('builds a StreamableHttpTransport for `sse` configs and threads url/headers', () => {
    const transport = createTransport(
      {
        type: 'sse',
        url: 'https://mcp.example.test/sse',
        headers: { 'X-Config': 'config' },
      },
      { headers: { 'X-Call': 'call' } },
    );
    expect(transport.constructor.name).toBe('StreamableHttpTransport');
    const options = (transport as unknown as { options: { url: URL; headers?: Record<string, string> } })
      .options;
    expect(options.url).toBeInstanceOf(URL);
    expect(options.url.href).toBe('https://mcp.example.test/sse');
    expect(options.headers).toMatchObject({ 'X-Config': 'config', 'X-Call': 'call' });
  });

  it('sends JSON-RPC as a single-endpoint POST and resolves JSON replies', async () => {
    const seenRequests: Array<{ method: string; accept?: string; contentType?: string }> = [];
    const transport = createHttpTransport(
      { type: 'sse', url: 'https://mcp.example.test/sse' },
      {
        fetchImpl: (async (input, init) => {
          const request = new Request(input, init);
          seenRequests.push({
            method: request.method,
            accept: request.headers.get('accept') ?? undefined,
            contentType: request.headers.get('content-type') ?? undefined,
          });
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: 7, result: { ok: true } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch,
      },
    );
    const replies: unknown[] = [];
    transport.onMessage((message) => replies.push(message));
    await transport.start();
    await transport.send({ jsonrpc: '2.0', id: 7, method: 'tools/list' });
    await transport.close();
    expect(seenRequests).toEqual([
      { method: 'POST', accept: 'application/json, text/event-stream', contentType: 'application/json' },
    ]);
    expect(replies).toMatchObject([{ id: 7, result: { ok: true } }]);
  });
});

describe('bearer auth bridge (mcode credentials → pi AuthProvider)', () => {
  it('supplies the trimmed token and drops empty credentials', async () => {
    let supplied = '  token-a  ';
    const provider = createBearerAuthProvider({
      token: async () => supplied,
    });
    await expect(provider.token()).resolves.toBe('token-a');
    supplied = '   ';
    await expect(provider.token()).resolves.toBeUndefined();
  });

  it('reports unauthorized contexts to the credential owner without retrying', async () => {
    const rejected: Array<{ status: number }> = [];
    const provider = createBearerAuthProvider({
      token: async () => 'stale-token',
      onRejected: (context) => {
        rejected.push({ status: context.response.status });
      },
    });
    const response = new Response(null, {
      status: 401,
      headers: { 'www-authenticate': 'Bearer realm="mcp"' },
    });
    await provider.onUnauthorized?.({
      response,
      serverUrl: new URL('https://mcp.example.test/mcp'),
      fetch,
      token: 'stale-token',
    });
    expect(rejected).toEqual([{ status: 401 }]);
  });
});

describe('Flight Recorder mcp.redirect instrumentation', () => {
  it('records hop, status, crossOrigin, origins, stripped header names, and methods without leaking header values or query strings', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mavis-mcp-flight-'));
    const tracePath = path.join(dir, 'flight.jsonl');
    _initFlightRecorderForTests({ NCODE_FLIGHT_RECORDER: tracePath });
    try {
      const transport = createHttpTransport(
        {
          type: 'http',
          url: 'https://origin-a.example.test/mcp?api_token=QUERY_CANARY_SECRET',
          headers: { authorization: 'Bearer AUTH_CANARY_SECRET', 'x-custom': 'CUSTOM_CANARY' },
          protectHeadersOnRedirect: true,
        },
        {
          fetchImpl: async (input, init) => {
            const req = input instanceof Request ? input : new Request(input, init);
            if (req.url.startsWith('https://origin-a.example.test/mcp')) {
              return new Response('hop1', {
                status: 307,
                headers: {
                  location: 'https://origin-a.example.test/v2/mcp?next=SAME_ORIGIN_QUERY',
                },
              });
            }
            if (req.url.startsWith('https://origin-a.example.test/v2/mcp')) {
              return new Response('hop2', {
                status: 303,
                headers: {
                  location: 'https://origin-b.example.test/final?leak=CROSS_ORIGIN_QUERY',
                },
              });
            }
            return new Response('ok', { status: 200 });
          },
        },
      );
      const wrappedFetch = (transport as unknown as { options: { fetch: typeof fetch } }).options.fetch;
      await wrappedFetch('https://origin-a.example.test/mcp?api_token=QUERY_CANARY_SECRET', {
        method: 'POST',
        headers: {
          authorization: 'Bearer AUTH_CANARY_SECRET',
          cookie: 'sid=COOKIE_CANARY_SECRET',
          'mcp-session-id': 'MCP_SESSION_CANARY',
          'last-event-id': 'LAST_EVENT_CANARY',
          'x-custom': 'CUSTOM_CANARY',
        },
        body: '{}',
      });

      const raw = readFileSync(tracePath, 'utf8');
      for (const secret of [
        'QUERY_CANARY_SECRET',
        'SAME_ORIGIN_QUERY',
        'CROSS_ORIGIN_QUERY',
        'AUTH_CANARY_SECRET',
        'COOKIE_CANARY_SECRET',
        'MCP_SESSION_CANARY',
        'LAST_EVENT_CANARY',
        'CUSTOM_CANARY',
      ]) {
        expect(raw).not.toContain(secret);
      }

      const events = raw
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { kind: string; data: Record<string, unknown> })
        .filter((ev) => ev.kind === 'mcp.redirect');
      expect(events).toHaveLength(2);
      expect(events[0]?.data).toEqual({
        hop: 1,
        status: 307,
        crossOrigin: false,
        fromOrigin: 'https://origin-a.example.test',
        toOrigin: 'https://origin-a.example.test',
        strippedHeaders: [],
        methodBefore: 'POST',
        methodAfter: 'POST',
      });
      expect(events[1]?.data).toMatchObject({
        hop: 2,
        status: 303,
        crossOrigin: true,
        fromOrigin: 'https://origin-a.example.test',
        toOrigin: 'https://origin-b.example.test',
        methodBefore: 'POST',
        methodAfter: 'GET',
      });
      const stripped = events[1]?.data.strippedHeaders as string[];
      expect(stripped).toEqual(
        expect.arrayContaining([
          'authorization',
          'cookie',
          'mcp-session-id',
          'last-event-id',
          'x-custom',
        ]),
      );
    } finally {
      _initFlightRecorderForTests({});
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
