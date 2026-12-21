/**
 * HTTP / SSE MCP transport for Mavis runtimes — pi-mcp `StreamableHttpTransport`.
 *
 * W08 PORT-PI-1.3: the old `@modelcontextprotocol/sdk` SSE/StreamableHTTP
 * wrappers are ABSORBED by `@earendil-works/pi-mcp` (streamable HTTP with
 * SSE reconnect, session handling, `McpSessionExpiredError`). Mcode behaviors
 * preserved through this facade:
 *
 *   * `protectHeadersOnRedirect` / `authProvider` — manual-redirect fetch
 *     wrapper ensures configured headers, runtime headers, credentials
 *     (`Authorization`, `Proxy-Authorization`, `Cookie`), and transport session
 *     headers (`Mcp-Session-Id`, `Last-Event-ID`) never follow a cross-origin
 *     redirect (credential and session leak guard). pi transports take a plain
 *     `fetch`.
 *   * Host fetch threading (proxy / enterprise-CA aware environments).
 *   * Bearer auth via pi `AuthProvider` — the pool bridges `tokenProvider`
 *     (mcode credentials, one copy per profile) into it.
 */
import type { AuthProvider, McpFetch, McpTransport, StreamableHttpTransportOptions } from '@earendil-works/pi-mcp';
import { StreamableHttpTransport } from '@earendil-works/pi-mcp';
import { isFlightRecorderEnabled, recordFlightEvent } from '@mavis/logging';
import type {
  HttpTransportConfig,
  McpPrivateNetworkPolicy,
  SseTransportConfig,
} from '../types.js';
import {
  assertMcpUrlAllowed,
  isLoopbackHost,
  isPrivateAddress,
  McpPrivateNetworkError,
  resolveProjectPrivateNetworkPolicy,
  type HostResolver,
} from './private-network.js';
import {
  createStandaloneSseLimitedFetch,
  type StandaloneSseOriginLimiter,
} from './standalone-sse-limiter.js';

export {
  assertMcpUrlAllowed,
  isLoopbackHost,
  isPrivateAddress,
  McpPrivateNetworkError,
  resolveProjectPrivateNetworkPolicy,
  type HostResolver,
};

export interface McpHttpTransportOptions {
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  authProvider?: AuthProvider;
  /** Streamable HTTP only; bounds concurrent idle standalone GET SSE streams per origin. */
  standaloneSseLimiter?: StandaloneSseOriginLimiter;
  /** Optional DNS resolver override for tests of `privateNetworkPolicy`. */
  resolveHost?: HostResolver;
}

export function createHttpTransport(
  config: HttpTransportConfig | SseTransportConfig,
  options?: McpHttpTransportOptions,
): McpTransport {
  const url = parseTransportUrl(config.url);
  const headers = mergeHeaders(config.headers, options?.headers);
  // Legacy SSE requires its GET stream for endpoint discovery and JSON-RPC responses; never cap it.
  const effectiveFetch =
    config.type === 'http' && options?.standaloneSseLimiter
      ? createStandaloneSseLimitedFetch(options.fetchImpl ?? fetch, options.standaloneSseLimiter)
      : options?.fetchImpl;
  const protectRedirects =
    Boolean(config.protectHeadersOnRedirect) ||
    config.privateNetworkPolicy !== undefined ||
    options?.authProvider !== undefined;
  const fetchImpl = protectRedirects
    ? protectConfiguredHeadersOnRedirect(
        effectiveFetch ?? fetch,
        url,
        headers,
        config.privateNetworkPolicy,
        options?.resolveHost,
      )
    : effectiveFetch;
  const transportOptions: StreamableHttpTransportOptions = {
    url,
    ...(headers ? { headers } : {}),
    ...(fetchImpl ? { fetch: fetchImpl as McpFetch } : {}),
    ...(options?.authProvider ? { authProvider: options.authProvider } : {}),
  };
  // pi-mcp speaks streamable HTTP. Legacy `sse` configs keep their historical
  // transport-type label; the pinned upstream dropped the separate SSE client,
  // and streamable HTTP handles SSE responses over the same endpoint.
  return new StreamableHttpTransport(transportOptions);
}

const SENSITIVE_REDIRECT_HEADERS = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'mcp-session-id',
  'last-event-id',
] as const;

const REQUEST_BODY_HEADERS = [
  'content-length',
  'content-type',
  'content-encoding',
  'content-language',
  'content-location',
  'transfer-encoding',
] as const;

function protectConfiguredHeadersOnRedirect(
  fetchImpl: typeof fetch,
  serverUrl: URL,
  configuredHeaders: Record<string, string> | undefined,
  privateNetworkPolicy?: McpPrivateNetworkPolicy,
  resolveHost?: HostResolver,
): typeof fetch {
  const protectedNames = new Set<string>(SENSITIVE_REDIRECT_HEADERS);
  for (const name of Object.keys(configuredHeaders ?? {})) {
    protectedNames.add(name.toLocaleLowerCase('en-US'));
  }
  return async (input, init) => {
    let request = new Request(input, { ...init, redirect: 'manual' });
    for (let redirects = 0; redirects <= 10; redirects += 1) {
      if (privateNetworkPolicy) {
        try {
          await assertMcpUrlAllowed(request.url, privateNetworkPolicy, resolveHost);
        } catch (error) {
          releaseUnusedRequestBody(request);
          throw error;
        }
      }
      const redirectSource = request.clone();
      let response: Response;
      try {
        response = await fetchImpl(request);
      } catch (error) {
        await releaseUnusedRequestBodies(request, redirectSource);
        throw error;
      }
      if (!isRedirect(response.status)) {
        releaseUnusedRequestBody(redirectSource);
        return response;
      }
      const location = response.headers.get('location');
      if (!location) {
        releaseUnusedRequestBody(redirectSource);
        return response;
      }
      if (redirects === 10) {
        await releaseUnusedRequestBodies(request, redirectSource);
        await cancelResponseBody(response);
        throw new TypeError('MCP redirect limit exceeded');
      }
      const currentUrl = new URL(request.url);
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
        if (privateNetworkPolicy) {
          await assertMcpUrlAllowed(nextUrl, privateNetworkPolicy, resolveHost);
        }
      } catch (error) {
        await releaseUnusedRequestBodies(request, redirectSource);
        await cancelResponseBody(response);
        throw error;
      }
      const headers = new Headers(request.headers);
      const crossOrigin =
        nextUrl.origin !== currentUrl.origin || nextUrl.origin !== serverUrl.origin;
      const strippedHeaders: string[] = [];
      if (crossOrigin) {
        for (const name of protectedNames) {
          if (headers.has(name)) {
            headers.delete(name);
            strippedHeaders.push(name);
          }
        }
      }
      const methodBefore = request.method.toUpperCase();
      await cancelResponseBody(response);
      const nextInit = redirectedRequestInit(redirectSource, response.status, headers);
      const methodAfter = (nextInit.method ?? request.method).toUpperCase();
      if (isFlightRecorderEnabled()) {
        recordFlightEvent('mcp.redirect', {
          hop: redirects + 1,
          status: response.status,
          crossOrigin,
          fromOrigin: currentUrl.origin,
          toOrigin: nextUrl.origin,
          strippedHeaders,
          methodBefore,
          methodAfter,
        });
      }
      if (!('body' in nextInit) || nextInit.body === undefined) {
        await releaseUnusedRequestBodies(request, redirectSource);
      } else {
        releaseUnusedRequestBody(request);
      }
      request = new Request(nextUrl, nextInit);
    }
    throw new TypeError('MCP redirect limit exceeded');
  };
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function redirectedRequestInit(request: Request, status: number, headers: Headers): RequestInit {
  const method = request.method.toUpperCase();
  const switchToGet =
    (status === 303 && method !== 'GET' && method !== 'HEAD') ||
    ((status === 301 || status === 302) && method === 'POST');
  if (switchToGet) {
    for (const name of REQUEST_BODY_HEADERS) headers.delete(name);
  }
  const nextMethod = switchToGet ? 'GET' : request.method;
  const includeBody =
    !switchToGet && method !== 'GET' && method !== 'HEAD' && request.body !== null;
  return {
    method: nextMethod,
    headers,
    signal: request.signal,
    ...(includeBody ? { body: request.body, duplex: 'half' as const } : {}),
    redirect: 'manual',
  };
}

function releaseUnusedRequestBody(request: Request): void {
  if (request.body && !request.body.locked) {
    void request.body.cancel().catch(() => undefined);
  }
}

async function releaseUnusedRequestBodies(request: Request, redirectSource: Request): Promise<void> {
  const canAwaitBoth =
    (!request.body || !request.body.locked) &&
    (!redirectSource.body || !redirectSource.body.locked);
  if (canAwaitBoth) {
    await Promise.allSettled([
      request.body?.cancel().catch(() => undefined),
      redirectSource.body?.cancel().catch(() => undefined),
    ]);
    return;
  }
  releaseUnusedRequestBody(request);
  releaseUnusedRequestBody(redirectSource);
}

async function cancelResponseBody(response: Response): Promise<void> {
  if (response.body && !response.body.locked) {
    await response.body.cancel().catch(() => undefined);
  }
}
function mergeHeaders(
  configHeaders?: Record<string, string>,
  extraHeaders?: Record<string, string>,
): Record<string, string> | undefined {
  const headers = { ...(configHeaders ?? {}), ...(extraHeaders ?? {}) };
  return Object.keys(headers).length > 0 ? headers : undefined;
}

function parseTransportUrl(url: string): URL {
  try {
    return new URL(url);
  } catch {
    throw new Error(`Invalid MCP transport url: ${url}`);
  }
}
