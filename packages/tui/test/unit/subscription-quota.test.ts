import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { subscriptionQuotaResetAtMs } from '../../src/account/matrix-account-client.js';
import { shouldHideFiveHourQuota } from '../../src/account/quota-visibility.js';
import {
  createEmbeddedRuntimeHost,
  toSubscriptionQuotaResult,
} from '../../src/runtime/embedded-host.js';

it('uses the later reset when both five-hour and weekly windows are exhausted', () => {
  expect(subscriptionQuotaResetAtMs({ fiveHour: { unlimited: false, remainingPercent: 0, resetAtMs: 5000 }, weekly: { unlimited: false, remainingPercent: 0, resetAtMs: 7000 } }, 1000)).toBe(7000);
});
it('does not wait for a weekly window that still has quota', () => {
  expect(subscriptionQuotaResetAtMs({ fiveHour: { unlimited: false, remainingPercent: 0, resetAtMs: 5000 }, weekly: { unlimited: false, remainingPercent: 20, resetAtMs: 7000 } }, 1000)).toBe(5000);
});
it('does not invent reset timestamps for unavailable, stale or unlimited quota', () => {
  expect(subscriptionQuotaResetAtMs(undefined, 1000)).toBeUndefined();
  expect(subscriptionQuotaResetAtMs({ fiveHour: { unlimited: false, remainingPercent: 0, resetAtMs: 500 }, weekly: { unlimited: true, remainingPercent: 0, resetAtMs: 7000 } }, 1000)).toBeUndefined();
});

it('hides the 5-hour window when the server reports unlimited or no usable quota', () => {
  const fiveHour = { unlimited: false, remainingPercent: 100, resetAtMs: 9_000 };
  expect(shouldHideFiveHourQuota({ fiveHour: { unlimited: true, remainingPercent: 100 } })).toBe(true);
  expect(shouldHideFiveHourQuota({ fiveHour: { unlimited: false } })).toBe(true);
  expect(shouldHideFiveHourQuota({ fiveHour: undefined })).toBe(true);
  // An exhausted window still carries a percentage and stays visible.
  expect(shouldHideFiveHourQuota({ fiveHour: { unlimited: false, remainingPercent: 0 } })).toBe(false);
  expect(shouldHideFiveHourQuota({ fiveHour })).toBe(false);
});

it('hides the 5-hour window on M Plan weekly-only tiers and models', () => {
  const fiveHour = { unlimited: false, remainingPercent: 100, resetAtMs: 9_000 };
  expect(
    shouldHideFiveHourQuota({
      fiveHour,
      subscriptionType: 'mplan',
      tier: 'Scale',
      modelId: 'MiniMax-M3.1-Flash',
    }),
  ).toBe(true);
  for (const modelId of ['DeepSeek-Flash', 'minimax/DeepSeek-Flash-1214', 'MiniMax-M4', 'H3-Image', 'H3-Video']) {
    expect(
      shouldHideFiveHourQuota({
        fiveHour,
        subscriptionType: 'mplan',
        tier: 'Explore',
        modelId,
      }),
    ).toBe(true);
  }
  expect(
    shouldHideFiveHourQuota({
      fiveHour,
      subscriptionType: 'mplan',
      tier: 'Go',
      modelId: 'MiniMax-M3.1-Flash',
    }),
  ).toBe(false);
  // Go / Explore / Build / Scale still identify M Plan when subscription_type is absent.
  expect(
    shouldHideFiveHourQuota({
      fiveHour,
      tier: 'M Plan Build',
      modelId: 'DeepSeek-Flash',
    }),
  ).toBe(true);
  expect(shouldHideFiveHourQuota({ fiveHour, subscriptionType: 'unknown', tier: 'Scale' })).toBe(true);
});

it('keeps the 5-hour window on legacy Token Plan plans', () => {
  const fiveHour = { unlimited: false, remainingPercent: 100, resetAtMs: 9_000 };
  expect(
    shouldHideFiveHourQuota({
      fiveHour,
      subscriptionType: 'token_plan',
      tier: 'Ultra Plan',
      modelId: 'DeepSeek-Flash',
    }),
  ).toBe(false);
  expect(shouldHideFiveHourQuota({ fiveHour, modelId: 'DeepSeek-Flash' })).toBe(false);
});

it('returns undefined when quota state is not-subscribed, unavailable, or missing', () => {
  expect(toSubscriptionQuotaResult({ quotaState: 'not-subscribed' }, { allowWait: true })).toBeUndefined();
  expect(toSubscriptionQuotaResult({ quotaState: 'unavailable' }, { allowWait: true })).toBeUndefined();
  expect(toSubscriptionQuotaResult({}, { allowWait: true })).toBeUndefined();
  expect(toSubscriptionQuotaResult({ quotaState: 'not-subscribed' }, { allowWait: false })).toBeUndefined();
  expect(toSubscriptionQuotaResult({ quotaState: 'unavailable' }, { allowWait: false })).toBeUndefined();
});

it('preserves wait for confirmed available subscription quota and disables wait in ACP mode', () => {
  const futureReset = Date.now() + 60_000;
  const quota = {
    fiveHour: { unlimited: false, remainingPercent: 0, resetAtMs: futureReset },
  };
  expect(toSubscriptionQuotaResult({ quotaState: 'available', quota }, { allowWait: true })).toEqual({
    resetAtMs: futureReset,
  });
  expect(toSubscriptionQuotaResult({ quotaState: 'available' }, { allowWait: true })).toEqual({});
  expect(toSubscriptionQuotaResult({ quotaState: 'available', quota }, { allowWait: false })).toEqual({
    resetAtMs: futureReset,
    wait: false,
  });
  expect(toSubscriptionQuotaResult({ quotaState: 'available' }, { allowWait: false })).toEqual({
    wait: false,
  });
});

it('disables subscription waiting in createEmbeddedRuntimeHost while preserving bounded resetAtMs probe', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ncode-quota-host-'));
  try {
    let capturedProbe:
      | ((input: { provider: string; modelId: string; signal?: AbortSignal }) => Promise<{ resetAtMs?: number; wait?: boolean } | undefined>)
      | undefined;
    const seenSignals: Array<AbortSignal | undefined> = [];
    const resetAtMs = Date.now() + 120_000;
    const baseProbe = vi.fn(async ({ signal }: { provider: string; modelId: string; signal?: AbortSignal }) => {
      seenSignals.push(signal);
      if (baseProbe.mock.calls.length === 1) return { resetAtMs };
      if (baseProbe.mock.calls.length === 2) throw new Error('probe failed');
      return undefined;
    });
    const host = await createEmbeddedRuntimeHost(
      {
        dataDir,
        defaultWorkspaceDir: dataDir,
        subscriptionWait: false,
        subscriptionQuota: baseProbe,
      },
      (options) => {
        capturedProbe = options.subscriptionQuota;
        return {
          ready: Promise.resolve(),
          cliService: {} as never,
          apiHost: { ensureBuiltinAgents: async () => undefined, close: async () => undefined },
        } as never;
      },
    );
    expect(capturedProbe).toBeDefined();
    const caller = new AbortController();
    await expect(
      capturedProbe!({ provider: 'minimax', modelId: 'MiniMax-M2.5', signal: caller.signal }),
    ).resolves.toEqual({ resetAtMs, wait: false });
    expect(seenSignals[0]).toBeDefined();
    expect(seenSignals[0]).not.toBe(caller.signal);
    await expect(
      capturedProbe!({ provider: 'minimax', modelId: 'MiniMax-M2.5', signal: caller.signal }),
    ).resolves.toBeUndefined();
    await expect(
      capturedProbe!({ provider: 'minimax', modelId: 'MiniMax-M2.5', signal: caller.signal }),
    ).resolves.toBeUndefined();
    await host.apiHost.close();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it('rethrows probe error in ACP mode when caller signal is already aborted', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ncode-quota-host-abort-'));
  try {
    let capturedProbe:
      | ((input: { provider: string; modelId: string; signal?: AbortSignal }) => Promise<{ resetAtMs?: number; wait?: boolean } | undefined>)
      | undefined;
    const host = await createEmbeddedRuntimeHost(
      {
        dataDir,
        defaultWorkspaceDir: dataDir,
        subscriptionWait: false,
        subscriptionQuota: async () => {
          throw new DOMException('Cancelled', 'AbortError');
        },
      },
      (options) => {
        capturedProbe = options.subscriptionQuota;
        return {
          ready: Promise.resolve(),
          cliService: {} as never,
          apiHost: { ensureBuiltinAgents: async () => undefined, close: async () => undefined },
        } as never;
      },
    );
    const caller = new AbortController();
    caller.abort();
    await expect(
      capturedProbe!({ provider: 'minimax', modelId: 'MiniMax-M2.5', signal: caller.signal }),
    ).rejects.toThrow('Cancelled');
    await host.apiHost.close();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
