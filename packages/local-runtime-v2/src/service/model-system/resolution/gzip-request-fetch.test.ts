import { randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

import { HttpRemoteTokenCounter } from '../../../../../harness/src/context-usage/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LocalModelResolver } from './local-model-resolver.js';
import {
  createManagedRequestGzipFetch,
  MANAGED_REQUEST_GZIP_MIN_BYTES,
} from './model-resolver-helpers.js';

const MANAGED_URL = 'https://code.minimax.io/mavis/api/v1/llm/v1/messages';
const BYOK_URL = 'https://api.example.invalid/v1/messages';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('managed request gzip switches', () => {
  it.each([
    [undefined, {}, true],
    [false, {}, false],
    [true, { NCODE_DISABLE_LLM_REQUEST_GZIP: '1' }, false],
    [true, { MCODE_DISABLE_LLM_REQUEST_GZIP: 'true' }, false],
    [undefined, { NCODE_LLM_REQUEST_GZIP: 'off' }, false],
    [undefined, { MCODE_LLM_REQUEST_GZIP: '0' }, false],
    [undefined, { MAVIS_LLM_REQUEST_GZIP: 'no' }, false],
    [undefined, { NCODE_LLM_REQUEST_GZIP: 'on' }, true],
  ])('option %s with env %o compresses: %s', async (enabled, env, compresses) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const baseFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    const wrapped = createManagedRequestGzipFetch({
      fetchImpl: baseFetch as unknown as typeof fetch,
      ...(enabled === undefined ? {} : { enabled }),
    });
    await wrapped(MANAGED_URL, {
      method: 'POST',
      body: 'a'.repeat(MANAGED_REQUEST_GZIP_MIN_BYTES + 1),
    });
    const [, init] = baseFetch.mock.calls[0] as unknown as [string, RequestInit | undefined];
    expect(new Headers(init?.headers).get('content-encoding')).toBe(compresses ? 'gzip' : null);
  });

  it.each([
    [undefined, undefined, true],
    [false, true, false],
    [true, false, false],
    [true, undefined, true],
    [undefined, true, true],
    [undefined, false, false],
  ])('resolver option %s and provider option %s compress: %s', async (option, provider, on) => {
    const baseFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    const resolver = new LocalModelResolver({
      providerConfig: {
        minimax: {
          options: {
            authMode: 'managed-login' as const,
            baseURL: 'https://code.minimax.io/mavis/api/v1/llm/v1',
            apiKey: 'sk-xxx',
            ...(provider === undefined ? {} : { requestGzip: provider }),
          },
          models: { 'MiniMax-M4': {} },
        },
      },
      ...(option === undefined ? {} : { requestGzip: option }),
      authContextGetter: () => ({ accessToken: 'tok-1', loginEpoch: 'epoch-1' }),
      fetchImpl: baseFetch as unknown as typeof fetch,
      env: {},
    });
    const resolved = await resolver.resolveModel({
      sessionId: 's-1',
      turnId: 't-1',
      agentConfig: { model: { provider: 'minimax', model_id: 'MiniMax-M4' } },
    });
    await resolved.fetch!(MANAGED_URL, {
      method: 'POST',
      body: 'a'.repeat(MANAGED_REQUEST_GZIP_MIN_BYTES + 1),
    });
    const [, init] = baseFetch.mock.calls[0] as unknown as [string, RequestInit | undefined];
    expect(new Headers(init?.headers).get('content-encoding')).toBe(on ? 'gzip' : null);
  });
});

describe('createManagedRequestGzipFetch', () => {
  it('leaves payloads at or below the 32 KiB threshold uncompressed', async () => {
    const baseFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    const wrapped = createManagedRequestGzipFetch({
      fetchImpl: baseFetch as unknown as typeof fetch,
    });
    const body = 'a'.repeat(MANAGED_REQUEST_GZIP_MIN_BYTES);

    await wrapped(MANAGED_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(body.length) },
      body,
    });

    expect(baseFetch).toHaveBeenCalledOnce();
    const [, init] = baseFetch.mock.calls[0]!;
    const headers = new Headers(init?.headers);
    expect(headers.get('content-encoding')).toBeNull();
    expect(headers.get('content-length')).toBe(String(body.length));
    expect(init?.body).toBe(body);
  });

  it('gzips compressible payloads above 32 KiB and strips Content-Length', async () => {
    const baseFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    const wrapped = createManagedRequestGzipFetch({
      fetchImpl: baseFetch as unknown as typeof fetch,
    });
    const body = JSON.stringify({ text: 'hello world '.repeat(4_000) });
    expect(Buffer.byteLength(body, 'utf8')).toBeGreaterThan(MANAGED_REQUEST_GZIP_MIN_BYTES);

    await wrapped(MANAGED_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(body.length) },
      body,
    });

    expect(baseFetch).toHaveBeenCalledOnce();
    const [, init] = baseFetch.mock.calls[0]!;
    const headers = new Headers(init?.headers);
    expect(headers.get('content-encoding')).toBe('gzip');
    expect(headers.has('content-length')).toBe(false);
    expect(init?.body).toBeInstanceOf(Uint8Array);
    expect(gunzipSync(init?.body as Uint8Array).toString('utf8')).toBe(body);
  });

  it('skips compression when Content-Encoding is already set', async () => {
    const baseFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    const wrapped = createManagedRequestGzipFetch({
      fetchImpl: baseFetch as unknown as typeof fetch,
    });
    const body = 'x'.repeat(MANAGED_REQUEST_GZIP_MIN_BYTES + 1024);

    await wrapped(MANAGED_URL, {
      method: 'POST',
      headers: { 'Content-Encoding': 'br' },
      body,
    });

    const [, init] = baseFetch.mock.calls[0]!;
    expect(new Headers(init?.headers).get('content-encoding')).toBe('br');
    expect(init?.body).toBe(body);
  });

  it('skips compression when gzip output is not smaller than raw bytes', async () => {
    const baseFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    const wrapped = createManagedRequestGzipFetch({
      fetchImpl: baseFetch as unknown as typeof fetch,
    });
    const incompressible = randomBytes(MANAGED_REQUEST_GZIP_MIN_BYTES + 2048);

    await wrapped(MANAGED_URL, { method: 'POST', body: incompressible });

    const [, init] = baseFetch.mock.calls[0]!;
    expect(new Headers(init?.headers).get('content-encoding')).toBeNull();
    expect(init?.body).toBe(incompressible);
  });

  it('caches 415 origin, retries once uncompressed, and skips gzip on future calls', async () => {
    const baseFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('unsupported media type', { status: 415 }))
      .mockResolvedValueOnce(new Response('ok-retry', { status: 200 }))
      .mockResolvedValueOnce(new Response('ok-next', { status: 200 }));
    const rejectedOrigins = new Set<string>();
    const wrapped = createManagedRequestGzipFetch({ fetchImpl: baseFetch, rejectedOrigins });
    const body = 'z'.repeat(MANAGED_REQUEST_GZIP_MIN_BYTES + 4096);

    const first = await wrapped(MANAGED_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    expect(await first.text()).toBe('ok-retry');
    expect(baseFetch).toHaveBeenCalledTimes(2);
    expect(new Headers(baseFetch.mock.calls[0]?.[1]?.headers).get('content-encoding')).toBe('gzip');
    expect(new Headers(baseFetch.mock.calls[1]?.[1]?.headers).get('content-encoding')).toBeNull();
    expect(baseFetch.mock.calls[1]?.[1]?.body).toBe(body);
    expect(rejectedOrigins.has('https://code.minimax.io')).toBe(true);

    const second = await wrapped(MANAGED_URL, { method: 'POST', body });
    expect(await second.text()).toBe('ok-next');
    expect(baseFetch).toHaveBeenCalledTimes(3);
    expect(new Headers(baseFetch.mock.calls[2]?.[1]?.headers).get('content-encoding')).toBeNull();
  });
});

describe('LocalModelResolver gzip integration', () => {
  const managedConfig = {
    minimax: {
      options: {
        authMode: 'managed-login' as const,
        baseURL: 'https://code.minimax.io/mavis/api/v1/llm/v1',
        apiKey: 'sk-xxx',
      },
      models: { 'MiniMax-M4': {} },
    },
  };

  it('compresses managed provider calls (and shares 415 cache) while skipping BYOK', async () => {
    const baseFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    const resolver = new LocalModelResolver({
      providerConfig: managedConfig,
      authContextGetter: () => ({ accessToken: 'tok-1', loginEpoch: 'epoch-1' }),
      byokConfigGetter: () => ({
        custom_provider: {
          ext: {
            kind: 'custom',
            options: { baseURL: 'https://api.example.invalid/v1', apiKey: 'sk-byok' },
            models: { 'gpt-test': {} },
          },
        },
      }),
      fetchImpl: baseFetch as unknown as typeof fetch,
      env: {},
    });

    const managed = await resolver.resolveModel({
      sessionId: 's-1',
      turnId: 't-1',
      agentConfig: { model: { provider: 'minimax', model_id: 'MiniMax-M4' } },
    });
    const byok = await resolver.resolveModel({
      sessionId: 's-1',
      turnId: 't-1',
      agentConfig: { model: { provider: 'custom_provider:ext', model_id: 'gpt-test' } },
    });

    const bigBody = JSON.stringify({ payload: 'm'.repeat(MANAGED_REQUEST_GZIP_MIN_BYTES + 4096) });
    await managed.fetch!(MANAGED_URL, { method: 'POST', body: bigBody });
    await byok.fetch!(BYOK_URL, { method: 'POST', body: bigBody });

    expect(baseFetch).toHaveBeenCalledTimes(2);
    expect(new Headers(baseFetch.mock.calls[0]?.[1]?.headers).get('content-encoding')).toBe('gzip');
    expect(new Headers(baseFetch.mock.calls[1]?.[1]?.headers).get('content-encoding')).toBeNull();
  });

  it('respects provider-level requestGzip: false', async () => {
    const baseFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    const resolver = new LocalModelResolver({
      providerConfig: {
        minimax: {
          options: {
            ...managedConfig.minimax.options,
            requestGzip: false,
          },
          models: managedConfig.minimax.models,
        },
      },
      authContextGetter: () => ({ accessToken: 'tok-1', loginEpoch: 'epoch-1' }),
      fetchImpl: baseFetch as unknown as typeof fetch,
      env: {},
    });

    const resolved = await resolver.resolveModel({
      sessionId: 's-1',
      turnId: 't-1',
      agentConfig: { model: { provider: 'minimax', model_id: 'MiniMax-M4' } },
    });
    const bigBody = 'q'.repeat(MANAGED_REQUEST_GZIP_MIN_BYTES + 2048);
    await resolved.fetch!(MANAGED_URL, { method: 'POST', body: bigBody });

    expect(new Headers(baseFetch.mock.calls[0]?.[1]?.headers).get('content-encoding')).toBeNull();
  });

  it('does not resurrect Request Content-Length when gzipped through LocalModelResolver', async () => {
    const baseFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    const resolver = new LocalModelResolver({
      providerConfig: managedConfig,
      authContextGetter: () => ({ accessToken: 'tok-1', loginEpoch: 'epoch-1' }),
      fetchImpl: baseFetch as unknown as typeof fetch,
      env: {},
    });

    const resolved = await resolver.resolveModel({
      sessionId: 's-1',
      turnId: 't-1',
      agentConfig: { model: { provider: 'minimax', model_id: 'MiniMax-M4' } },
    });

    const bigBody = JSON.stringify({ payload: 'r'.repeat(MANAGED_REQUEST_GZIP_MIN_BYTES + 4096) });
    const req = new Request(MANAGED_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(bigBody, 'utf8')),
      },
    });
    await resolved.fetch!(req, { body: bigBody });

    expect(baseFetch).toHaveBeenCalledOnce();
    const [sentInput, sentInit] = baseFetch.mock.calls[0] as unknown as [
      Request | string,
      RequestInit | undefined,
    ];
    // Headers passed in `init` replace those of the Request object on the wire.
    const merged = new Request(sentInput, sentInit).headers;
    expect(merged.get('content-encoding')).toBe('gzip');
    expect(merged.has('content-length')).toBe(false);
    expect(gunzipSync(sentInit?.body as Uint8Array).toString('utf8')).toBe(bigBody);
  });

  it('shares gzip and 415 fallback with harness HttpRemoteTokenCounter over constructor fetchImpl', async () => {
    const rawHostFetch = vi.fn(
      async () => new Response(JSON.stringify({ input_tokens: 1 }), { status: 200 }),
    );
    const managedBaseFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('unsupported media type', { status: 415 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ input_tokens: 123 }), { status: 200 }))
      .mockResolvedValueOnce(new Response('ok-llm', { status: 200 }));

    const resolver = new LocalModelResolver({
      providerConfig: managedConfig,
      authContextGetter: () => ({ accessToken: 'tok-1', loginEpoch: 'epoch-1' }),
      fetchImpl: managedBaseFetch,
      env: {},
    });
    const resolved = await resolver.resolveModel({
      sessionId: 's-1',
      turnId: 't-1',
      agentConfig: { model: { provider: 'minimax', model_id: 'MiniMax-M4' } },
    });

    const counter = new HttpRemoteTokenCounter({
      fetchFn: rawHostFetch as unknown as typeof fetch,
    });
    const largePrompt = 'x'.repeat(MANAGED_REQUEST_GZIP_MIN_BYTES + 4096);
    const countResult = await counter.countContextTokens({
      model: resolved.model,
      apiKey: resolved.apiKey,
      systemPrompt: largePrompt,
      messages: [],
      tools: [],
      fetchFn: resolved.fetch,
    } as Parameters<HttpRemoteTokenCounter['countContextTokens']>[0]);

    expect(countResult).toMatchObject({ source: 'remote', tokens: 123 });
    expect(rawHostFetch).not.toHaveBeenCalled();
    expect(managedBaseFetch).toHaveBeenCalledTimes(2);
    expect(new Headers(managedBaseFetch.mock.calls[0]?.[1]?.headers).get('content-encoding')).toBe(
      'gzip',
    );
    expect(new Headers(managedBaseFetch.mock.calls[1]?.[1]?.headers).get('content-encoding')).toBe(
      null,
    );

    // Subsequent LLM call on the same resolver skips gzip because 415 origin is cached.
    await resolved.fetch!(MANAGED_URL, { method: 'POST', body: largePrompt });
    expect(managedBaseFetch).toHaveBeenCalledTimes(3);
    expect(new Headers(managedBaseFetch.mock.calls[2]?.[1]?.headers).get('content-encoding')).toBe(
      null,
    );
  });
});
