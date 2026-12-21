import { randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_LLM_REQUEST_GZIP_MIN_BYTES,
  isLlmRequestGzipEnabled,
  resolveRequestGzipOption,
  wrapGzipRequestFetch,
} from './gzip-request-fetch.js';
import { LocalModelResolver } from './local-model-resolver.js';

const MANAGED_URL = 'https://code.minimax.io/mavis/api/v1/llm/v1/messages';
const BYOK_URL = 'https://api.example.invalid/v1/messages';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('isLlmRequestGzipEnabled', () => {
  it('defaults to true and honors explicit false and env toggles', () => {
    expect(isLlmRequestGzipEnabled(undefined, {})).toBe(true);
    expect(isLlmRequestGzipEnabled(false, {})).toBe(false);
    expect(isLlmRequestGzipEnabled(true, { NCODE_DISABLE_LLM_REQUEST_GZIP: '1' })).toBe(false);
    expect(isLlmRequestGzipEnabled(true, { MCODE_DISABLE_LLM_REQUEST_GZIP: 'true' })).toBe(false);
    expect(isLlmRequestGzipEnabled(undefined, { NCODE_LLM_REQUEST_GZIP: 'off' })).toBe(false);
    expect(isLlmRequestGzipEnabled(undefined, { MCODE_LLM_REQUEST_GZIP: '0' })).toBe(false);
    expect(isLlmRequestGzipEnabled(undefined, { MAVIS_LLM_REQUEST_GZIP: 'no' })).toBe(false);
    expect(isLlmRequestGzipEnabled(undefined, { NCODE_LLM_REQUEST_GZIP: 'on' })).toBe(true);
  });

  it('gives false precedence in resolveRequestGzipOption', () => {
    expect(resolveRequestGzipOption(undefined, undefined)).toBeUndefined();
    expect(resolveRequestGzipOption(false, { requestGzip: true })).toBe(false);
    expect(resolveRequestGzipOption(true, { requestGzip: false })).toBe(false);
    expect(resolveRequestGzipOption(true, undefined)).toBe(true);
    expect(resolveRequestGzipOption(undefined, { requestGzip: true })).toBe(true);
    expect(resolveRequestGzipOption(undefined, { requestGzip: false })).toBe(false);
  });
});

describe('wrapGzipRequestFetch', () => {
  it('leaves payloads at or below the 32 KiB threshold uncompressed', async () => {
    const baseFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    const wrapped = wrapGzipRequestFetch(baseFetch as unknown as typeof fetch);
    const body = 'a'.repeat(DEFAULT_LLM_REQUEST_GZIP_MIN_BYTES);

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
    const wrapped = wrapGzipRequestFetch(baseFetch as unknown as typeof fetch);
    const body = JSON.stringify({ text: 'hello world '.repeat(4_000) });
    expect(Buffer.byteLength(body, 'utf8')).toBeGreaterThan(DEFAULT_LLM_REQUEST_GZIP_MIN_BYTES);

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
    const wrapped = wrapGzipRequestFetch(baseFetch as unknown as typeof fetch);
    const body = 'x'.repeat(DEFAULT_LLM_REQUEST_GZIP_MIN_BYTES + 1024);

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
    const wrapped = wrapGzipRequestFetch(baseFetch as unknown as typeof fetch);
    const incompressible = randomBytes(DEFAULT_LLM_REQUEST_GZIP_MIN_BYTES + 2048);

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
    const wrapped = wrapGzipRequestFetch(baseFetch, { rejectedOrigins });
    const body = 'z'.repeat(DEFAULT_LLM_REQUEST_GZIP_MIN_BYTES + 4096);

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

    const bigBody = JSON.stringify({ payload: 'm'.repeat(DEFAULT_LLM_REQUEST_GZIP_MIN_BYTES + 4096) });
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
    const bigBody = 'q'.repeat(DEFAULT_LLM_REQUEST_GZIP_MIN_BYTES + 2048);
    await resolved.fetch!(MANAGED_URL, { method: 'POST', body: bigBody });

    expect(new Headers(baseFetch.mock.calls[0]?.[1]?.headers).get('content-encoding')).toBeNull();
  });
});
