import { describe, expect, it } from 'vitest';

import {
  ByokKeyPool,
  MAX_POOL_ENTRIES,
  REPEAT_RESET_WINDOW_MS,
  REST_AUTH_CAP_MS,
  REST_BASE_MS,
  REST_LIMIT_CAP_MS,
} from '../byok-keys/key-pool.js';

describe('ByokKeyPool', () => {
  it('applies exponential backoff with separate caps for auth and rate/quota errors', () => {
    let now = 1_000_000;
    const pool = new ByokKeyPool(() => now);

    // auth: 1m -> 2m -> 4m -> 8m -> 10m cap
    const authDurations: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const until = pool.restKey('p', 'k1', 'auth', { status: 401 });
      authDurations.push(until - now);
      now = until;
    }
    expect(authDurations).toEqual([
      REST_BASE_MS,
      2 * REST_BASE_MS,
      4 * REST_BASE_MS,
      8 * REST_BASE_MS,
      REST_AUTH_CAP_MS,
      REST_AUTH_CAP_MS,
    ]);

    // rate: 1m -> 2m -> 4m -> 8m -> 16m -> 30m cap
    const rateDurations: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const until = pool.restKey('p', 'k2', 'rate', { status: 429 });
      rateDurations.push(until - now);
      now = until;
    }
    expect(rateDurations).toEqual([
      REST_BASE_MS,
      2 * REST_BASE_MS,
      4 * REST_BASE_MS,
      8 * REST_BASE_MS,
      16 * REST_BASE_MS,
      REST_LIMIT_CAP_MS,
    ]);
  });

  it('resets repeat backoff after REPEAT_RESET_WINDOW_MS or on served()', () => {
    let now = 1_000_000;
    const pool = new ByokKeyPool(() => now);

    const firstUntil = pool.restKey('p', 'k1', 'rate');
    now = firstUntil;
    const secondUntil = pool.restKey('p', 'k1', 'rate');
    expect(secondUntil - now).toBe(2 * REST_BASE_MS);

    now = secondUntil + REPEAT_RESET_WINDOW_MS;
    const resetUntil = pool.restKey('p', 'k1', 'rate');
    expect(resetUntil - now).toBe(REST_BASE_MS);

    pool.served('p', 'k1');
    expect(pool.resting('p', 'k1')).toBe(false);
    const afterServed = pool.restKey('p', 'k1', 'rate');
    expect(afterServed - now).toBe(REST_BASE_MS);
  });

  it('honors diag.until floor and never shortens an existing longer rest', () => {
    let now = 1_000_000;
    const pool = new ByokKeyPool(() => now);

    const longUntil = pool.restKey('p', 'k1', 'quota', { until: now + 5 * 60_000 });
    expect(longUntil).toBe(now + 5 * 60_000);

    const kept = pool.restKey('p', 'k1', 'rate', { until: now + 60_000 });
    expect(kept).toBe(longUntil);
    expect(pool.rest('p', 'k1')?.reason).toBe('quota');

    now = longUntil;
    expect(pool.rest('p', 'k1')).toBeUndefined();
  });

  it('picks first healthy key, probes earliest non-auth resting key, and computes earliestBack', () => {
    let now = 1_000_000;
    const pool = new ByokKeyPool(() => now);
    const keys = [
      { id: 'k1', value: 'v1' },
      { id: 'k2', value: 'v2' },
      { id: 'k3', value: 'v3' },
    ];

    expect(pool.pick('p', keys)?.id).toBe('k1');
    expect(pool.probe('p', keys)).toBeUndefined();

    pool.restKey('p', 'k1', 'auth', { status: 401 });
    expect(pool.pick('p', keys)?.id).toBe('k2');
    expect(pool.probe('p', keys)).toBeUndefined();

    pool.restKey('p', 'k2', 'quota', { until: now + 300_000 });
    pool.restKey('p', 'k3', 'rate', { until: now + 120_000 });

    expect(pool.pick('p', keys)).toBeUndefined();
    expect(pool.probe('p', keys)?.id).toBe('k3');
    expect(pool.earliestBack('p', keys)).toBe(now + REST_BASE_MS);

    // If every key is resting for auth, probe returns undefined.
    pool.clearProvider('p');
    pool.restKey('p', 'k1', 'auth');
    pool.restKey('p', 'k2', 'auth');
    pool.restKey('p', 'k3', 'auth');
    expect(pool.probe('p', keys)).toBeUndefined();
  });

  it('bounds internal maps to MAX_POOL_ENTRIES with FIFO eviction and clears probes cleanly', () => {
    const pool = new ByokKeyPool(() => 1_000_000);
    for (let i = 0; i < MAX_POOL_ENTRIES + 5; i += 1) {
      pool.restKey('p', `k_${i}`, 'rate');
      pool.recordProbe('p', `k_${i}`, { ok: true, at: 1_000_000 });
    }
    expect(pool.resting('p', 'k_0')).toBe(false);
    expect(pool.resting('p', `k_${MAX_POOL_ENTRIES + 4}`)).toBe(true);
    expect(pool.lastProbe('p', 'k_0')).toBeUndefined();
    expect(pool.lastProbe('p', `k_${MAX_POOL_ENTRIES + 4}`)).toEqual({
      ok: true,
      at: 1_000_000,
    });

    pool.clearKey('p', `k_${MAX_POOL_ENTRIES + 4}`);
    expect(pool.resting('p', `k_${MAX_POOL_ENTRIES + 4}`)).toBe(false);
    expect(pool.lastProbe('p', `k_${MAX_POOL_ENTRIES + 4}`)).toBeUndefined();
  });
});
