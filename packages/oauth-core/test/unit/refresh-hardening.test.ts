import { mkdtemp, open, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AuthInsufficientDiskSpaceError,
  AuthRefreshBackoffError,
  AuthRequiredError,
  MCodeOAuthCore,
} from '../../src/auth-core.js';
import { CrossProcessAuthLock } from '../../src/cross-process-lock.js';
import { FileStore } from '../../src/credential-store/file-store.js';
import { createAuthNamespace } from '../../src/namespace.js';
import { OAuthProtocolError, type OAuthClient, type OAuthTokenGrant } from '../../src/oauth-client.js';
import { AUTH_STATE_SCHEMA_VERSION, AuthStateStore } from '../../src/state-store.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0).map((fn) => fn()));
  vi.restoreAllMocks();
});

function makeGrant(serial: number, overrides: Partial<OAuthTokenGrant> = {}): OAuthTokenGrant {
  return {
    accessToken: `synthetic-access-${serial}`,
    refreshToken: `synthetic-refresh-${serial}`,
    tokenType: 'Bearer',
    scopes: ['agent.default'],
    audience: 'agent-backend',
    expiresInSec: 3_600,
    ...overrides,
  };
}

async function seedSignedInCore(options: {
  refreshImpl: (rt: string) => Promise<OAuthTokenGrant>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  checkAvailableDiskSpace?: (dir: string) => Promise<number | undefined>;
  minRefreshFreeDiskBytes?: number;
  concurrentRotationDelayMs?: () => number;
  inFlightWaitTimeoutMs?: number;
  refreshGuard?: { onNetworkRecovered?: (listener: () => void) => () => void };
}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'ncode-oauth-hardening-'));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const namespace = createAuthNamespace({ dataDir, buildEnv: 'test', region: 'cn' });
  const credentialStore = new FileStore({
    authHome: namespace.namespaceHome,
    root: namespace.authHome,
  });
  let clock = 1_800_000_000_000;
  const nowFn = options.now ?? (() => clock);

  const oauthClient: OAuthClient = {
    startDeviceAuthorization: async () => ({
      deviceCode: 'dev-1',
      codeVerifier: 'verifier-1',
      userCode: 'CODE-1',
      verificationUri: 'https://account.example.invalid/verify',
      expiresInSec: 300,
      intervalSec: 1,
    }),
    pollDeviceToken: async () => makeGrant(1),
    refreshToken: options.refreshImpl,
    revokeToken: async () => undefined,
  };

  const core = new MCodeOAuthCore({
    namespace,
    credentialStore,
    oauthClient,
    now: nowFn,
    sleep: options.sleep ?? (async () => undefined),
    checkAvailableDiskSpace: options.checkAvailableDiskSpace ?? (async () => 100 * 1024 * 1024),
    minRefreshFreeDiskBytes: options.minRefreshFreeDiskBytes,
    concurrentRotationDelayMs: options.concurrentRotationDelayMs ?? (() => 1),
    inFlightWaitTimeoutMs: options.inFlightWaitTimeoutMs,
    refreshGuard: options.refreshGuard,
  });

  await core.login();
  return {
    dataDir,
    namespace,
    credentialStore,
    core,
    advanceNow: (ms: number) => {
      clock += ms;
    },
  };
}

describe('CrossProcessAuthLock hardening', () => {
  it('supports tryWithLock non-blocking checks, deadline timeouts, and AbortSignal cancellation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ncode-lock-hardening-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const lockPath = join(dir, 'auth.lock');
    const lock = new CrossProcessAuthLock(lockPath, { root: dir });

    let releaseHolder!: () => void;
    let holderEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      holderEntered = resolve;
    });
    const holdPromise = lock.withLock(async () => {
      holderEntered();
      await new Promise<void>((resolve) => {
        releaseHolder = resolve;
      });
      return 'held';
    });

    await entered;

    // tryWithLock returns immediately without stalling when lock is busy.
    const tryResult = await lock.tryWithLock(async () => 'should-not-run');
    expect(tryResult).toBeUndefined();

    // Bounded deadline fails with ELOCKED.
    await expect(
      lock.withLock(async () => 'never', { deadlineMs: performance.now() + 30 }),
    ).rejects.toMatchObject({ code: 'ELOCKED' });

    // AbortSignal cancels waiter promptly.
    const controller = new AbortController();
    const waitPromise = lock.withLock(async () => 'never', { signal: controller.signal });
    setTimeout(() => controller.abort(), 15);
    await expect(waitPromise).rejects.toMatchObject({ name: 'AbortError' });

    releaseHolder();
    await expect(holdPromise).resolves.toBe('held');

    // Once released, tryWithLock acquires cleanly.
    const acquired = await lock.tryWithLock(async () => 'ok');
    expect(acquired).toBe('ok');
  });
});

describe('atomicWritePrivateFile Windows rename retry & ENOENT recovery', () => {
  async function loadWithFs(overrides: {
    rename?: (from: string, to: string) => Promise<void>;
    open?: (path: string, flags: string, mode?: number) => Promise<unknown>;
  }) {
    const delays: number[] = [];
    vi.resetModules();
    vi.doMock('node:fs/promises', async (importOriginal) => ({
      ...(await importOriginal<typeof import('node:fs/promises')>()),
      ...overrides,
    }));
    vi.doMock('node:timers/promises', () => ({
      setTimeout: async (ms: number) => {
        delays.push(ms);
      },
    }));
    cleanups.push(async () => {
      vi.doUnmock('node:fs/promises');
      vi.doUnmock('node:timers/promises');
      vi.resetModules();
    });
    return { delays, module: await import('../../src/fs/atomic-write.js') };
  }

  it('retries EPERM/EBUSY renames using the [50, 100, 200, 400, 800, 1100] schedule', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ncode-atomic-retry-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const targetPath = join(dir, 'nested', 'auth.json');

    let renameCalls = 0;
    const { delays, module } = await loadWithFs({
      rename: async (from, to) => {
        renameCalls += 1;
        if (renameCalls <= 3) {
          throw Object.assign(new Error('transient lock'), {
            code: renameCalls === 2 ? 'EBUSY' : 'EPERM',
          });
        }
        return rename(from, to);
      },
    });
    await module.atomicWritePrivateFile(targetPath, '{"ok":true}\n', dir);

    expect(renameCalls).toBe(4);
    expect([...module.ATOMIC_WRITE_RENAME_RETRY_DELAYS_MS]).toEqual([50, 100, 200, 400, 800, 1100]);
    expect(delays).toEqual([50, 100, 200]);
    expect(await readFile(targetPath, 'utf8')).toBe('{"ok":true}\n');
  });

  it('recreates a missing parent directory on ENOENT during temp-file creation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ncode-atomic-enoent-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const subDir = join(dir, 'ephemeral');
    const targetPath = join(subDir, 'auth-state.json');

    let openCalls = 0;
    const { module } = await loadWithFs({
      open: async (filePath, flags, mode) => {
        if (filePath.endsWith('.tmp')) {
          openCalls += 1;
          if (openCalls === 1) {
            await rm(subDir, { recursive: true, force: true });
            throw Object.assign(new Error('dir vanished'), { code: 'ENOENT' });
          }
        }
        return open(filePath, flags, mode);
      },
    });
    await module.atomicWritePrivateFile(targetPath, '{"state":1}\n', dir);

    expect(openCalls).toBe(2);
    expect(await readFile(targetPath, 'utf8')).toBe('{"state":1}\n');
  });
});

describe('MCodeOAuthCore refresh hardening', () => {
  it('coalesces concurrent in-process refreshes into a single inFlightRefresh and bounds waiter timeouts', async () => {
    let refreshCount = 0;
    let releaseRefresh!: (grant: OAuthTokenGrant) => void;
    let enteredRefresh!: () => void;
    const refreshStarted = new Promise<void>((resolve) => {
      enteredRefresh = resolve;
    });

    const fixture = await seedSignedInCore({
      refreshImpl: async () => {
        refreshCount += 1;
        enteredRefresh();
        return new Promise<OAuthTokenGrant>((resolve) => {
          releaseRefresh = resolve;
        });
      },
      inFlightWaitTimeoutMs: 5_000,
    });

    // Expire initial token so refresh is needed.
    fixture.advanceNow(4_000_000);
    const p1 = fixture.core.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 60_000 });
    await refreshStarted;
    const p2 = fixture.core.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 60_000 });
    const p3 = fixture.core.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 60_000 });

    releaseRefresh(makeGrant(2));
    const [l1, l2, l3] = await Promise.all([p1, p2, p3]);
    expect(refreshCount).toBe(1);
    expect(l1.accessToken).toBe('synthetic-access-2');
    expect(l2.accessToken).toBe('synthetic-access-2');
    expect(l3.accessToken).toBe('synthetic-access-2');

    // Verify inFlightWaitTimeoutMs rejects slow waiters cleanly.
    let enteredSlow!: () => void;
    const slowStarted = new Promise<void>((resolve) => {
      enteredSlow = resolve;
    });
    const slowFixture = await seedSignedInCore({
      refreshImpl: () => {
        enteredSlow();
        return new Promise<OAuthTokenGrant>(() => {});
      },
      inFlightWaitTimeoutMs: 25,
    });
    slowFixture.advanceNow(4_000_000);
    void slowFixture.core
      .getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 60_000 })
      .catch(() => undefined);
    await slowStarted;
    await expect(
      slowFixture.core.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 60_000 }),
    ).rejects.toMatchObject({ code: 'ELOCKED' });
  });

  it('recovers rotated credentials from a peer process on HTTP 409 concurrent_rotation', async () => {
    let sleepCalled = 0;
    let fixture!: Awaited<ReturnType<typeof seedSignedInCore>>;
    fixture = await seedSignedInCore({
      refreshImpl: async () => {
        throw new OAuthProtocolError('concurrent_rotation', 'rotated elsewhere', 409);
      },
      sleep: async () => {
        sleepCalled += 1;
        // Simulate winning peer process acquiring auth.lock (which we released!)
        // and committing generation 2 with the rotated refresh token.
        const current = await fixture.credentialStore.get(fixture.namespace.credentialKey);
        const peerLock = new CrossProcessAuthLock(fixture.namespace.lockPath, {
          root: fixture.namespace.authHome,
        });
        await peerLock.withLock(async () => {
          const rotated = {
            ...current!,
            accessToken: 'synthetic-peer-rotated-access',
            refreshToken: 'synthetic-peer-rotated-refresh',
            expiresAtMs: 1_800_000_000_000 + 10_000_000,
            generation: current!.generation + 1,
          };
          await fixture.credentialStore.put(fixture.namespace.credentialKey, rotated);
          await new AuthStateStore(
            fixture.namespace.statePath,
            fixture.namespace.authHome,
          ).write({
            schemaVersion: AUTH_STATE_SCHEMA_VERSION,
            status: 'authenticated',
            storeKind: 'file',
            clientId: 'mcode-public',
            scopes: ['agent.default'],
            audience: 'agent-backend',
            buildEnv: 'test',
            region: 'cn',
            generation: rotated.generation,
            expiresAtMs: rotated.expiresAtMs,
          });
        });
      },
    });

    fixture.advanceNow(4_000_000);
    const lease = await fixture.core.getAccessToken({
      requiredScopes: ['agent.default'],
      minValidityMs: 60_000,
    });
    expect(sleepCalled).toBe(1);
    expect(lease.accessToken).toBe('synthetic-peer-rotated-access');
    expect(lease.generation).toBe(2);
  });

  it('trips the revokedRefreshTokenDigests circuit breaker (capped at 64) on invalid_grant', async () => {
    let refreshCalls = 0;
    const fixture = await seedSignedInCore({
      refreshImpl: async () => {
        refreshCalls += 1;
        throw new OAuthProtocolError('invalid_grant', 'revoked', 400);
      },
    });

    const originalCred = (await fixture.credentialStore.get(fixture.namespace.credentialKey))!;
    fixture.advanceNow(4_000_000);
    await expect(
      fixture.core.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 60_000 }),
    ).rejects.toBeInstanceOf(AuthRequiredError);
    expect(refreshCalls).toBe(1);

    // Even if stale credentials reappear on disk with the same revoked RT,
    // the circuit breaker blocks another HTTP refresh immediately.
    await fixture.credentialStore.put(fixture.namespace.credentialKey, originalCred);
    await new AuthStateStore(fixture.namespace.statePath, fixture.namespace.authHome).write({
      schemaVersion: AUTH_STATE_SCHEMA_VERSION,
      status: 'expired',
      storeKind: 'file',
      clientId: 'mcode-public',
      scopes: ['agent.default'],
      audience: 'agent-backend',
      buildEnv: 'test',
      region: 'cn',
      generation: originalCred.generation,
      expiresAtMs: originalCred.expiresAtMs,
    });
    await expect(
      fixture.core.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 60_000 }),
    ).rejects.toBeInstanceOf(AuthRequiredError);
    expect(refreshCalls).toBe(1);

    // Verify LRU cap at 64 digests.
    for (let i = 0; i < 70; i += 1) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fixture.core as any).recordRevokedRefreshToken(`revoked-token-${i}`);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((fixture.core as any).revokedRefreshTokenDigests.size).toBe(64);
  });

  it('applies exponential backoff on transient failures and resets on network recovery', async () => {
    let offsetMs = 0;
    let triggerNetworkRecovered: (() => void) | undefined;
    let shouldFail = true;
    let refreshCalls = 0;

    const fixture = await seedSignedInCore({
      now: () => 1_800_000_000_000 + offsetMs,
      refreshGuard: {
        onNetworkRecovered: (listener) => {
          triggerNetworkRecovered = listener;
          return () => undefined;
        },
      },
      refreshImpl: async () => {
        refreshCalls += 1;
        if (shouldFail) throw new TypeError('network offline');
        return makeGrant(2);
      },
    });

    offsetMs = 4_000_000;

    // Failure 1 -> backoff 2_000ms
    await expect(
      fixture.core.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 60_000 }),
    ).rejects.toThrow('network offline');
    expect(refreshCalls).toBe(1);

    await expect(
      fixture.core.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 60_000 }),
    ).rejects.toBeInstanceOf(AuthRefreshBackoffError);
    expect(refreshCalls).toBe(1);

    // Advance past 2_000ms -> Failure 2 -> backoff 4_000ms
    offsetMs += 2_000;
    await expect(
      fixture.core.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 60_000 }),
    ).rejects.toThrow('network offline');
    expect(refreshCalls).toBe(2);

    offsetMs += 3_000;
    await expect(
      fixture.core.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 60_000 }),
    ).rejects.toBeInstanceOf(AuthRefreshBackoffError);
    expect(refreshCalls).toBe(2);

    // Network recovery resets backoff immediately.
    shouldFail = false;
    triggerNetworkRecovered?.();
    const lease = await fixture.core.getAccessToken({
      requiredScopes: ['agent.default'],
      minValidityMs: 60_000,
    });
    expect(refreshCalls).toBe(3);
    expect(lease.accessToken).toBe('synthetic-access-2');
  });

  it('never re-serves a 401-rejected token from cache while refresh retries', async () => {
    const fixture = await seedSignedInCore({
      refreshImpl: async () => makeGrant(2),
    });

    const initial = await fixture.core.getAccessToken({
      requiredScopes: ['agent.default'],
      minValidityMs: 0,
    });
    // The rejection cannot be saved, so auth-state.json keeps reporting
    // 'authenticated' with a future expiry.
    const write = vi
      .spyOn(AuthStateStore.prototype, 'write')
      .mockRejectedValue(new Error('disk unavailable'));
    await expect(
      fixture.core.handleUnauthorized({
        generation: initial.generation,
        loginEpoch: initial.loginEpoch,
      }),
    ).rejects.toThrow();
    write.mockRestore();

    // getAccessToken must NOT serve the 401-rejected generation from cache.
    const refreshed = await fixture.core.getAccessToken({
      requiredScopes: ['agent.default'],
      minValidityMs: 0,
    });
    expect(refreshed.generation).toBe(2);
    expect(refreshed.accessToken).toBe('synthetic-access-2');
  });

  it('does not stall getStatus() when another process holds auth.lock during recovery', async () => {
    const fixture = await seedSignedInCore({
      refreshImpl: async () => makeGrant(2),
    });
    await new AuthStateStore(fixture.namespace.statePath, fixture.namespace.authHome).write({
      schemaVersion: AUTH_STATE_SCHEMA_VERSION,
      status: 'refreshing',
      storeKind: 'file',
      clientId: 'mcode-public',
      scopes: ['agent.default'],
      audience: 'agent-backend',
      buildEnv: 'test',
      region: 'cn',
      generation: 2,
      refresh: { id: 'other-proc-refresh', owner: { pid: 999_999, startedAtMs: 1 } },
    });

    const externalLock = new CrossProcessAuthLock(fixture.namespace.lockPath, {
      root: fixture.namespace.authHome,
    });
    let releaseExternal!: () => void;
    let entered!: () => void;
    const locked = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const hold = externalLock.withLock(async () => {
      entered();
      await new Promise<void>((resolve) => {
        releaseExternal = resolve;
      });
    });

    await locked;
    const start = performance.now();
    const status = await fixture.core.getStatus();
    const elapsedMs = performance.now() - start;

    expect(status.status).toBe('refreshing');
    expect(elapsedMs).toBeLessThan(1_000);

    releaseExternal();
    await hold;
  });

  it('fails closed with AuthInsufficientDiskSpaceError when free disk space is below 1 MiB', async () => {
    let refreshCalls = 0;
    const fixture = await seedSignedInCore({
      checkAvailableDiskSpace: async () => 512 * 1024,
      refreshImpl: async () => {
        refreshCalls += 1;
        return makeGrant(2);
      },
    });

    fixture.advanceNow(4_000_000);
    await expect(
      fixture.core.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 60_000 }),
    ).rejects.toBeInstanceOf(AuthInsufficientDiskSpaceError);
    expect(refreshCalls).toBe(0);
  });
});
