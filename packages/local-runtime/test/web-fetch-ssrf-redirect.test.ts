import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  LocalWebFetchClient,
  WebFetchNetworkGuard,
  isPrivateClassification,
  isPrivateIp,
} from '../src/web-fetch/index.js';
import { LocalPermissionFacade } from '../src/permissions/facade.js';
import { LocalPermissionRuleStore } from '../src/permissions/rules.js';
import type { LocalRuntimeConfig } from '../src/config/types.js';

function makeRedirectResponse(
  status: number,
  location: string,
  onCancel?: () => void,
): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('redirect body'));
    },
    cancel() {
      onCancel?.();
    },
  });
  return new Response(body, {
    status,
    headers: { location },
  });
}

describe('WebFetchNetworkGuard', () => {
  it('classifies literal private IPs, IPv4-mapped IPv6, localhost suffixes, userinfo, and non-HTTP schemes', async () => {
    const lookupImpl = vi.fn(async (host: string) => {
      if (host === 'public.example') return ['93.184.216.34'];
      if (host === 'internal.example') return ['10.0.0.1'];
      if (host === 'missing.example') {
        const err = Object.assign(new Error('getaddrinfo ENOTFOUND missing.example'), {
          code: 'ENOTFOUND',
        });
        throw err;
      }
      throw new Error('temporary dns failure');
    });

    const guard = new WebFetchNetworkGuard({
      lookupImpl,
      dnsCacheTtlMs: 0,
      isLearnedIntranetHost: (host) => host === 'learned-intra.example',
    });

    expect(await guard.classify('https://public.example/page')).toBe('forwardable');
    expect(await guard.classify('http://127.0.0.1/secret')).toBe('literal');
    expect(await guard.classify('http://[::1]/secret')).toBe('literal');
    expect(await guard.classify('http://[::ffff:169.254.169.254]/latest/meta-data')).toBe('literal');
    expect(await guard.classify('http://100.64.0.1/cgnat')).toBe('literal');
    expect(await guard.classify('http://172.16.0.5/')).toBe('literal');
    expect(await guard.classify('http://192.168.1.1/')).toBe('literal');
    expect(await guard.classify('http://foo.localhost/')).toBe('literal');
    expect(await guard.classify('http://localhost./')).toBe('literal');
    expect(await guard.classify('http://printer.local/')).toBe('literal');
    expect(await guard.classify('http://svc.internal/')).toBe('literal');
    expect(await guard.classify('http://intranet/')).toBe('literal');
    expect(await guard.classify('https://user:pass@public.example/')).toBe('literal');
    expect(await guard.classify('file:///etc/passwd')).toBe('literal');
    expect(await guard.classify('https://learned-intra.example/api')).toBe('learned');
    expect(await guard.classify('http://internal.example/')).toBe('dns');
    expect(await guard.classify('https://missing.example/')).toBe('dns_notfound');
    expect(await guard.classify('https://flaky.example/')).toBe('dns_error');

    expect(isPrivateClassification('literal')).toBe(true);
    expect(isPrivateClassification('learned')).toBe(true);
    expect(isPrivateClassification('dns')).toBe(true);
    expect(isPrivateClassification('forwardable')).toBe(false);
    expect(isPrivateClassification('dns_notfound')).toBe(false);
    expect(isPrivateClassification('dns_error')).toBe(false);

    expect(isPrivateIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateIp('::ffff:a9fe:a9fe')).toBe(true);
    expect(isPrivateIp('fe80::1%en0')).toBe(true);
    expect(isPrivateIp('fd12:3456::1')).toBe(true);
    expect(isPrivateIp('93.184.216.34')).toBe(false);
    expect(isPrivateIp('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);
  });

  it('re-invokes lookupImpl on every call when dnsCacheTtlMs <= 0 and never caches dns_error', async () => {
    const lookupNoCache = vi.fn(async () => ['93.184.216.34']);
    const uncachedGuard = new WebFetchNetworkGuard({
      lookupImpl: lookupNoCache,
      dnsCacheTtlMs: 0,
    });

    expect(await uncachedGuard.classify('https://rebind.example/')).toBe('forwardable');
    expect(await uncachedGuard.classify('https://rebind.example/')).toBe('forwardable');
    expect(lookupNoCache).toHaveBeenCalledTimes(2);

    let attempt = 0;
    const lookupFlaky = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('EAI_AGAIN');
      return ['93.184.216.34'];
    });
    const cachedGuard = new WebFetchNetworkGuard({
      lookupImpl: lookupFlaky,
      dnsCacheTtlMs: 60_000,
    });
    expect(await cachedGuard.classify('https://recover.example/')).toBe('dns_error');
    expect(await cachedGuard.classify('https://recover.example/')).toBe('forwardable');
    expect(await cachedGuard.classify('https://recover.example/')).toBe('forwardable');
    expect(lookupFlaky).toHaveBeenCalledTimes(2);
  });
});

describe('LocalWebFetchClient SSRF redirect protection', () => {
  const publicGuard = () =>
    new WebFetchNetworkGuard({
      dnsCacheTtlMs: 0,
      lookupImpl: async (host) => {
        if (host === 'public.example' || host === 'cdn.example') return ['93.184.216.34'];
        if (host === 'internal.example') return ['10.0.0.1'];
        return ['93.184.216.34'];
      },
    });

  it.each([
    ['loopback IPv4', 'http://127.0.0.1/secret'],
    ['.localhost suffix', 'http://foo.localhost/'],
    ['IPv4-mapped IPv6 metadata', 'http://[::ffff:169.254.169.254]/latest/meta-data'],
    ['DNS resolving to RFC1918', 'http://internal.example/admin'],
    ['non-HTTP file scheme', 'file:///etc/passwd'],
  ])('blocks public URL redirect to %s and cancels intermediate body', async (_label, target) => {
    let cancelled = false;
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      if (String(url) === 'https://public.example/start') {
        return makeRedirectResponse(302, target, () => {
          cancelled = true;
        });
      }
      throw new Error(`unexpected fetch to blocked target: ${String(url)}`);
    });

    const client = new LocalWebFetchClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      guard: publicGuard(),
    });

    const result = await client.fetch({ url: 'https://public.example/start' });
    expect(result.retrievalOutcome).toBe('invalid_request');
    expect(result.base_resp?.status_code).toBe(1);
    expect(cancelled).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('converts POST to GET on 303 and preserves HEAD on 303', async () => {
    const seenMethods: Array<{ url: string; method?: string }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      seenMethods.push({ url, method: init?.method });
      if (url.endsWith('/start')) {
        return makeRedirectResponse(303, 'https://cdn.example/done');
      }
      return new Response('ok', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      });
    });

    const client = new LocalWebFetchClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      guard: publicGuard(),
    });

    const postRes = await client.fetch({
      url: 'https://public.example/start',
      method: 'POST' as unknown as 'GET',
    });
    expect(postRes.status).toBe(200);
    expect(postRes.content).toBe('ok');
    expect(seenMethods).toEqual([
      { url: 'https://public.example/start', method: 'POST' },
      { url: 'https://cdn.example/done', method: 'GET' },
    ]);

    seenMethods.length = 0;
    const headRes = await client.fetch({
      url: 'https://public.example/start',
      method: 'HEAD',
    });
    expect(headRes.status).toBe(200);
    expect(seenMethods).toEqual([
      { url: 'https://public.example/start', method: 'HEAD' },
      { url: 'https://cdn.example/done', method: 'HEAD' },
    ]);
  });

  it('fails after exceeding 20 redirects', async () => {
    let hop = 0;
    const fetchImpl = vi.fn(async () => {
      hop += 1;
      return makeRedirectResponse(302, `https://public.example/hop-${hop}`);
    });
    const client = new LocalWebFetchClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      guard: publicGuard(),
    });

    const result = await client.fetch({ url: 'https://public.example/hop-0' });
    expect(result.retrievalOutcome).toBe('invalid_request');
    expect(result.content).toBe('web_fetch stopped after 20 redirects.');
    expect(fetchImpl).toHaveBeenCalledTimes(21);
  });

  it('allows an explicitly targeted private initial URL to follow redirects within private networks', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === 'http://127.0.0.1:8080/login') {
        return makeRedirectResponse(302, 'http://127.0.0.1:8080/dashboard');
      }
      return new Response('local dashboard', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      });
    });

    const client = new LocalWebFetchClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      guard: publicGuard(),
    });

    const result = await client.fetch({ url: 'http://127.0.0.1:8080/login' });
    expect(result.status).toBe(200);
    expect(result.content).toBe('local dashboard');
    expect(result.finalUrl).toBe('http://127.0.0.1:8080/dashboard');
  });
});

describe('LocalPermissionFacade (v1) auto mode public web_fetch allow', () => {
  function makeFacade(
    mode: LocalRuntimeConfig['permissionMode'],
    guard: WebFetchNetworkGuard,
  ) {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'ncode-web-fetch-perm-'));
    const ruleStore = new LocalPermissionRuleStore(() => dataDir);
    const facade = new LocalPermissionFacade({
      ruleStore,
      configGetter: () => ({ dataDir, permissionMode: mode }) as LocalRuntimeConfig,
      getSessionById: async () => undefined,
      getLocalAgent: async () => undefined,
      webFetchGuard: guard,
    });
    return { facade, ruleStore, cleanup: () => rmSync(dataDir, { recursive: true, force: true }) };
  }

  it('allows public GET/HEAD in auto mode, respects explicit deny, and asks for private/timeout/POST', async () => {
    const guard = new WebFetchNetworkGuard({
      dnsCacheTtlMs: 0,
      lookupImpl: async (host) => {
        if (host === 'public.example') return ['93.184.216.34'];
        if (host === 'timeout.example') throw new Error('timeout');
        return ['10.0.0.1'];
      },
    });
    const { facade, ruleStore, cleanup } = makeFacade('auto', guard);
    try {
      const publicGet = await facade.checkPermission({
        toolName: 'web_fetch',
        input: { url: 'https://public.example/docs' },
      });
      expect(publicGet.behavior).toBe('allow');
      expect(publicGet.reason).toContain('public HTTP(S) URL');

      const publicHead = await facade.checkPermission({
        toolName: 'web_fetch',
        input: { url: 'https://public.example/docs', method: 'head' },
      });
      expect(publicHead.behavior).toBe('allow');

      const privateIp = await facade.checkPermission({
        toolName: 'web_fetch',
        input: { url: 'http://127.0.0.1/admin' },
      });
      expect(privateIp.behavior).toBe('ask');

      const localhostSuffix = await facade.checkPermission({
        toolName: 'web_fetch',
        input: { url: 'http://app.localhost/' },
      });
      expect(localhostSuffix.behavior).toBe('ask');

      const dnsTimeout = await facade.checkPermission({
        toolName: 'web_fetch',
        input: { url: 'https://timeout.example/' },
      });
      expect(dnsTimeout.behavior).toBe('ask');

      const postMethod = await facade.checkPermission({
        toolName: 'web_fetch',
        input: { url: 'https://public.example/api', method: 'POST' },
      });
      expect(postMethod.behavior).toBe('ask');

      await ruleStore.applyUpdate({
        type: 'addRules',
        source: 'global',
        destination: 'global',
        behavior: 'deny',
        rules: [{ toolName: 'web_fetch' }],
      });
      const denied = await facade.checkPermission({
        toolName: 'web_fetch',
        input: { url: 'https://public.example/docs' },
      });
      expect(denied.behavior).toBe('deny');
    } finally {
      cleanup();
    }
  });
});
