import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

import type { LocalProviderOptions } from '../contracts.js';

const gzipAsync = promisify(gzip);

export const DEFAULT_LLM_REQUEST_GZIP_MIN_BYTES = 32 * 1024;
const GZIP_LEVEL = 3;
const TRUTHY_ENV_RE = /^(?:1|true|yes|on)$/iu;
const FALSY_ENV_RE = /^(?:0|false|no|off)$/iu;

export function isLlmRequestGzipEnabled(
  explicitOption?: boolean,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (explicitOption === false) return false;
  const disableRaw = env.NCODE_DISABLE_LLM_REQUEST_GZIP ?? env.MCODE_DISABLE_LLM_REQUEST_GZIP;
  if (disableRaw !== undefined && TRUTHY_ENV_RE.test(disableRaw.trim())) {
    return false;
  }
  const toggleRaw =
    env.NCODE_LLM_REQUEST_GZIP ?? env.MCODE_LLM_REQUEST_GZIP ?? env.MAVIS_LLM_REQUEST_GZIP;
  if (toggleRaw !== undefined && FALSY_ENV_RE.test(toggleRaw.trim())) {
    return false;
  }
  return true;
}

export function resolveRequestGzipOption(
  resolverOption: boolean | undefined,
  rawProviderOptions: LocalProviderOptions | undefined,
): boolean | undefined {
  const providerRequestGzip =
    typeof rawProviderOptions?.requestGzip === 'boolean'
      ? rawProviderOptions.requestGzip
      : undefined;
  if (resolverOption === false || providerRequestGzip === false) return false;
  return resolverOption === true ? true : providerRequestGzip;
}

export interface WrapGzipRequestFetchOptions {
  readonly minBytes?: number;
  readonly rejectedOrigins?: Set<string>;
}

interface RequestBodyCandidate {
  readonly data: string | Uint8Array;
  readonly byteLength: number;
}

function extractHttpOrigin(input: Parameters<typeof fetch>[0]): string | undefined {
  const raw =
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

function extractBodyCandidate(body: RequestInit['body']): RequestBodyCandidate | undefined {
  if (typeof body === 'string') {
    return { data: body, byteLength: Buffer.byteLength(body, 'utf8') };
  }
  if (body instanceof ArrayBuffer) {
    return { data: new Uint8Array(body), byteLength: body.byteLength };
  }
  if (ArrayBuffer.isView(body)) {
    return {
      data: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
      byteLength: body.byteLength,
    };
  }
  return undefined;
}

function mergedHeaders(input: Parameters<typeof fetch>[0], init?: RequestInit): Headers {
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  if (init?.headers) {
    new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  }
  return headers;
}

export function wrapGzipRequestFetch(
  baseFetch: typeof fetch,
  options: WrapGzipRequestFetchOptions = {},
): typeof fetch {
  const minBytes = options.minBytes ?? DEFAULT_LLM_REQUEST_GZIP_MIN_BYTES;
  const rejectedOrigins = options.rejectedOrigins ?? new Set<string>();

  return async (input, init) => {
    const origin = extractHttpOrigin(input);
    if (!origin || rejectedOrigins.has(origin)) {
      return baseFetch(input, init);
    }

    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    signal?.throwIfAborted();

    const headers = mergedHeaders(input, init);
    if (headers.has('content-encoding')) {
      return baseFetch(input, init);
    }

    const candidate = extractBodyCandidate(init?.body);
    if (!candidate || candidate.byteLength <= minBytes) {
      return baseFetch(input, init);
    }

    const compressed = await gzipAsync(candidate.data, { level: GZIP_LEVEL });
    signal?.throwIfAborted();
    if (compressed.byteLength >= candidate.byteLength) {
      return baseFetch(input, init);
    }

    const retryInput = input instanceof Request ? input.clone() : input;
    headers.set('content-encoding', 'gzip');
    headers.delete('content-length');
    const compressedBytes = new Uint8Array(
      compressed.buffer,
      compressed.byteOffset,
      compressed.byteLength,
    );
    const compressedInput =
      input instanceof Request
        ? new Request(input.url, {
            method: init?.method ?? input.method,
            headers,
            body: compressedBytes,
            mode: init?.mode ?? input.mode,
            credentials: init?.credentials ?? input.credentials,
            redirect: init?.redirect ?? input.redirect,
            referrer: init?.referrer ?? input.referrer,
            referrerPolicy: init?.referrerPolicy ?? input.referrerPolicy,
            integrity: init?.integrity ?? input.integrity,
            keepalive: init?.keepalive ?? input.keepalive,
            ...(signal ? { signal } : {}),
          })
        : input;

    const response = await baseFetch(compressedInput, {
      ...init,
      headers,
      body: compressedBytes,
    });
    if (response.status !== 415) {
      return response;
    }

    rejectedOrigins.add(origin);
    await response.arrayBuffer().catch(() => {});
    signal?.throwIfAborted();
    return baseFetch(retryInput, init);
  };
}
