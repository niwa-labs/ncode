import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MAX_OFFLINE_WAIT_MS,
  createHttpHeadProbe,
  createNetworkRecovery,
  createOnlineDetector,
  createResumeDetector,
  hasRoutableInterface,
  isLinkLocalAddress,
  parseNetworkProbeEndpoint,
  type NetworkOfflineCheckInfo,
  type NetworkProbeEndpoint,
  type NetworkRecoveryFetch,
} from '../../../src/pi-turn-runner/network-recovery.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('network-recovery helpers', () => {
  it('classifies link-local IPv4 and IPv6 addresses', () => {
    expect(isLinkLocalAddress('169.254.1.2')).toBe(true);
    expect(isLinkLocalAddress('fe80::1')).toBe(true);
    expect(isLinkLocalAddress('FEBF::1')).toBe(true);
    expect(isLinkLocalAddress('192.168.1.10')).toBe(false);
    expect(isLinkLocalAddress('2001:db8::1')).toBe(false);
  });

  it('detects routable non-internal non-link-local interfaces', () => {
    expect(
      hasRoutableInterface({
        lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '', internal: true, cidr: '127.0.0.1/8' }],
        en0: [{ address: '169.254.10.2', netmask: '255.255.0.0', family: 'IPv4', mac: '', internal: false, cidr: '169.254.10.2/16' }],
        en1: [{ address: 'fe80::abcd', netmask: 'ffff::', family: 'IPv6', mac: '', internal: false, cidr: 'fe80::abcd/64', scopeid: 1 }],
      }),
    ).toBe(false);

    expect(
      hasRoutableInterface({
        lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '', internal: true, cidr: '127.0.0.1/8' }],
        en0: [{ address: '10.0.0.5', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: '10.0.0.5/24' }],
      }),
    ).toBe(true);
  });

  it('parses HTTP and HTTPS probe endpoints and rejects non-HTTP URLs', () => {
    expect(parseNetworkProbeEndpoint('https://api.example.test/v1/messages')).toEqual({
      origin: 'https://api.example.test',
      host: 'api.example.test',
      port: 443,
    });
    expect(parseNetworkProbeEndpoint('http://127.0.0.1:8080/v1')).toEqual({
      origin: 'http://127.0.0.1:8080',
      host: '127.0.0.1',
      port: 8080,
    });
    expect(parseNetworkProbeEndpoint('http://[::1]:9000/chat')).toEqual({
      origin: 'http://[::1]:9000',
      host: '::1',
      port: 9000,
    });
    expect(parseNetworkProbeEndpoint('ftp://example.test')).toBeUndefined();
    expect(parseNetworkProbeEndpoint('not a url')).toBeUndefined();
    expect(parseNetworkProbeEndpoint(undefined)).toBeUndefined();
  });
});

describe('createHttpHeadProbe', () => {
  const endpoint: NetworkProbeEndpoint = {
    origin: 'https://198.51.100.10:8443',
    host: '198.51.100.10',
    port: 8443,
  };

  it('treats any HTTP response (including 4xx/5xx) as online', async () => {
    const calls: Array<{ url: string; method?: string; redirect?: 'manual' | 'follow' | 'error' }> = [];
    const fetchImpl: NetworkRecoveryFetch = async (input, init) => {
      calls.push({ url: input, method: init?.method, redirect: init?.redirect });
      return { status: 405 };
    };
    const probe = createHttpHeadProbe(fetchImpl);
    await expect(probe(endpoint)).resolves.toBe('online');
    expect(calls).toEqual([
      { url: 'https://198.51.100.10:8443', method: 'HEAD', redirect: 'manual' },
    ]);
  });

  it('treats generic fetch network failures as offline', async () => {
    const fetchImpl: NetworkRecoveryFetch = async () => {
      throw new TypeError('fetch failed');
    };
    const probe = createHttpHeadProbe(fetchImpl);
    await expect(probe(endpoint)).resolves.toBe('offline');
  });

  it('treats ECONNREFUSED from the target host and port as online', async () => {
    const fetchImpl: NetworkRecoveryFetch = async () => {
      const cause = Object.assign(new Error('connect ECONNREFUSED 198.51.100.10:8443'), {
        code: 'ECONNREFUSED',
        address: '198.51.100.10',
        port: 8443,
      });
      throw Object.assign(new TypeError('fetch failed'), { cause });
    };
    const probe = createHttpHeadProbe(fetchImpl);
    await expect(probe(endpoint)).resolves.toBe('online');
  });

  it('treats ECONNREFUSED from a different host/port (e.g. dead local proxy) as offline', async () => {
    const fetchImpl: NetworkRecoveryFetch = async () => {
      const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7890'), {
        code: 'ECONNREFUSED',
        address: '127.0.0.1',
        port: 7890,
      });
      throw Object.assign(new TypeError('fetch failed'), { cause });
    };
    const probe = createHttpHeadProbe(fetchImpl);
    await expect(probe(endpoint)).resolves.toBe('offline');
  });

  it('treats probe timeout as offline and caller abort as online', async () => {
    vi.useFakeTimers();
    const hangingFetch: NetworkRecoveryFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), {
          once: true,
        });
      });

    const probe = createHttpHeadProbe(hangingFetch, { timeoutMs: 100 });
    const timeoutOutcome = probe(endpoint);
    await vi.advanceTimersByTimeAsync(100);
    await expect(timeoutOutcome).resolves.toBe('offline');

    const caller = new AbortController();
    const abortedOutcome = probe(endpoint, caller.signal);
    caller.abort(new Error('caller cancelled'));
    await expect(abortedOutcome).resolves.toBe('online');
  });
});

describe('createResumeDetector and createOnlineDetector', () => {
  it('fires onResume when wall clock jumps past tick + drift and stops timer on unsubscribe', async () => {
    vi.useFakeTimers();
    let now = 10_000;
    const detector = createResumeDetector({
      tickMs: 5_000,
      driftMs: 30_000,
      now: () => now,
    });
    const fired = vi.fn();
    const unsub = detector.onResume(fired);

    // Normal tick: +5s does not trigger resume.
    now += 5_000;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fired).not.toHaveBeenCalled();

    // Sleep jump: +60s > 5s + 30s triggers resume.
    now += 60_000;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fired).toHaveBeenCalledTimes(1);

    unsub();
    now += 120_000;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fired).toHaveBeenCalledTimes(1);
  });

  it('fires onOnline only on offline -> online transition', async () => {
    vi.useFakeTimers();
    let routable = false;
    const detector = createOnlineDetector({
      tickMs: 1_000,
      hasNetwork: () => routable,
    });
    const fired = vi.fn();
    const unsub = detector.onOnline(fired);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(fired).not.toHaveBeenCalled();

    routable = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fired).toHaveBeenCalledTimes(1);

    // Staying online must not fire again.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fired).toHaveBeenCalledTimes(1);

    // Dropping offline and coming back fires again.
    routable = false;
    await vi.advanceTimersByTimeAsync(1_000);
    routable = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fired).toHaveBeenCalledTimes(2);

    unsub();
  });
});

describe('createNetworkRecovery', () => {
  it('defaults maxOfflineWaitMs to 6 hours and reports device signals alongside the endpoint probe', async () => {
    const checks: NetworkOfflineCheckInfo[] = [];
    let probeOutcome: 'online' | 'offline' = 'offline';
    const probe = vi.fn(async () => probeOutcome);
    let deviceOnline = false;
    let routable = false;

    const recovery = createNetworkRecovery({
      probe,
      isDeviceOnline: () => deviceOnline,
      hasRoutableInterface: () => routable,
      onOfflineCheck: (info) => checks.push(info),
    });

    expect(recovery.maxOfflineWaitMs).toBe(DEFAULT_MAX_OFFLINE_WAIT_MS);
    expect(recovery.maxOfflineWaitMs).toBe(6 * 60 * 60 * 1_000);

    await expect(recovery.isOffline('https://api.example.test/v1')).resolves.toBe(true);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(checks.at(-1)).toEqual({
      hostOnline: false,
      routableInterface: false,
      probe: 'offline',
      offline: true,
    });

    // When the probe succeeds, the endpoint is online even if OS signals look odd (e.g. VPN/TUN).
    probeOutcome = 'online';
    deviceOnline = true;
    routable = true;
    await expect(recovery.isOffline('https://api.example.test/v1')).resolves.toBe(false);
    expect(checks.at(-1)).toEqual({
      hostOnline: true,
      routableInterface: true,
      probe: 'online',
      offline: false,
    });
  });

  it('probes the explicit url in isOffline and uses last reachable endpoint in createOfflineWait', async () => {
    const probed: NetworkProbeEndpoint[] = [];
    const recovery = createNetworkRecovery({
      hasRoutableInterface: () => true,
      probe: async (endpoint) => {
        probed.push(endpoint);
        return 'offline';
      },
    });

    await expect(recovery.isOffline(undefined)).resolves.toBe(false);
    expect(probed).toEqual([]);

    await expect(recovery.isOffline('https://api.override.test/v1')).resolves.toBe(true);
    expect(probed).toEqual([
      { origin: 'https://api.override.test', host: 'api.override.test', port: 443 },
    ]);

    // markReachable feeds createOfflineWait's device-level probe.
    probed.length = 0;
    let calls = 0;
    const waitRecovery = createNetworkRecovery({
      hasRoutableInterface: () => true,
      probe: async (endpoint) => {
        probed.push(endpoint);
        calls += 1;
        return calls >= 2 ? 'online' : 'offline';
      },
      onlineDetector: { onOnline: () => () => {} },
      resumeDetector: { onResume: () => () => {} },
    });
    waitRecovery.markReachable('https://api.reachable.test/v1/chat');
    const ac = new AbortController();
    const handle = waitRecovery.createOfflineWait!({ signal: ac.signal });
    await expect(handle.untilOnline()).resolves.toBe(true);
    expect(probed[0]).toEqual({
      origin: 'https://api.reachable.test',
      host: 'api.reachable.test',
      port: 443,
    });
  });

  it('createOfflineWait wakes promptly when onOnline fires and re-probes until online', async () => {
    vi.useFakeTimers();
    let online = false;
    const onlineListeners = new Set<() => void>();
    const waitingDelays: number[] = [];
    const resolvedOutcomes: boolean[] = [];

    const recovery = createNetworkRecovery({
      hasRoutableInterface: () => true,
      probe: async () => (online ? 'online' : 'offline'),
      onlineDetector: {
        onOnline(listener) {
          onlineListeners.add(listener);
          return () => onlineListeners.delete(listener);
        },
      },
      resumeDetector: { onResume: () => () => {} },
    });
    recovery.markReachable('https://api.example.test/v1');

    const handle = recovery.createOfflineWait!({
      observer: {
        waiting: (delayMs) => {
          waitingDelays.push(delayMs);
        },
        resolved: (isOnline) => {
          resolvedOutcomes.push(isOnline);
        },
      },
    });

    const promise = handle.untilOnline();
    await vi.advanceTimersByTimeAsync(0);
    expect(waitingDelays).toEqual([1_000]);

    // Network comes back before the backoff timer finishes.
    online = true;
    for (const listener of onlineListeners) listener();
    await expect(promise).resolves.toBe(true);
    expect(resolvedOutcomes).toEqual([true]);
  });
});
