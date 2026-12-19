import { describe, expect, it, vi } from 'vitest';

import {
  createRuntimeContextCompressorRegistry,
  createWireBarrierCompressorAdapter,
  isProactiveBackgroundCompactionEnabled,
  resolveSessionCompressionPolicy,
} from './compressor-registry.js';
import type { WireCompactionBarrier } from './context-wire.js';

describe('runtime universal context compressor registry', () => {
  it('registers active built-in strategies and resolves policy with legacy coercion', () => {
    const workerWire = vi.fn(async () => ({
      changed: true,
      strategyId: 'wire_verbatim' as const,
      method: 'wire_verbatim',
      tokensBefore: 120_000,
      tokensAfter: 35_000,
    }));

    const registry = createRuntimeContextCompressorRegistry({
      wireVerbatimWorker: workerWire,
    });

    const allIds = registry.list().map((c) => c.id);
    expect(allIds).toEqual(
      expect.arrayContaining(['wire_verbatim', 'segment', 'off']),
    );
    expect(allIds).toHaveLength(3);

    expect(resolveSessionCompressionPolicy({}, registry)).toEqual({
      worker: 'wire_verbatim',
      subagent: 'wire_verbatim',
    });
    expect(resolveSessionCompressionPolicy({ workerCompaction: 'segment' }, registry)).toEqual({
      worker: 'segment',
      subagent: 'wire_verbatim',
    });
    expect(resolveSessionCompressionPolicy({ workerCompaction: 'off' }, registry)).toEqual({
      worker: 'off',
      subagent: 'wire_verbatim',
    });
    expect(
      resolveSessionCompressionPolicy(
        { workerCompaction: 'structured_graph' as never },
        registry,
      ),
    ).toEqual({
      worker: 'wire_verbatim',
      subagent: 'wire_verbatim',
    });
  });

  it('dispatches wire_verbatim to worker adapter and enforces segment profile gating', async () => {
    const workerWire = vi.fn(async () => ({
      changed: true,
      strategyId: 'wire_verbatim' as const,
      method: 'wire_verbatim',
      tokensBefore: 100_000,
      tokensAfter: 30_000,
    }));
    const segmentCompress = vi.fn(async () => ({
      changed: true,
      strategyId: 'segment' as const,
      method: 'segment_compact',
      tokensBefore: 90_000,
      tokensAfter: 25_000,
    }));

    const registry = createRuntimeContextCompressorRegistry({
      wireVerbatimWorker: workerWire,
      segment: {
        onProfile: (sessionId) => sessionId.startsWith('seg-'),
        compress: segmentCompress,
      },
    });

    const worker = registry.resolveForRole('worker', 'wire_verbatim');
    const workerRes = await worker.compress({ role: 'worker', sessionId: 's1', tokensBefore: 100_000 } as never);
    expect(workerRes.changed).toBe(true);
    expect(workerWire).toHaveBeenCalledTimes(1);

    const segInactive = await registry
      .resolveForRole('worker', 'segment')
      .compress({ role: 'worker', sessionId: 'regular-1', tokensBefore: 90_000 } as never);
    expect(segInactive.changed).toBe(false);
    expect(segInactive.method).toBe('segment_profile_inactive');
    expect(segmentCompress).not.toHaveBeenCalled();

    const segActive = await registry
      .resolveForRole('worker', 'segment')
      .compress({ role: 'worker', sessionId: 'seg-1', tokensBefore: 90_000 } as never);
    expect(segActive.changed).toBe(true);
    expect(segmentCompress).toHaveBeenCalledTimes(1);
  });

  it('adapts WireCompactionBarrier cleanly into a wire_verbatim compressor callback', async () => {
    const runBlocking = vi.fn(async () => ({
      compactionId: 'cmp_1',
      summary: 'summary',
      replacement: [],
      tokensBefore: 80_000,
      tokensAfter: 20_000,
      messagesBefore: 40,
      messagesAfter: 8,
      deterministic: false,
    }));
    const barrier = { runBlocking } as unknown as WireCompactionBarrier;
    const adapter = createWireBarrierCompressorAdapter((id) => (id === 's1' ? barrier : undefined));

    const miss = await adapter({ role: 'worker', sessionId: 'missing', tokensBefore: 12_345 });
    expect(miss.changed).toBe(false);
    expect(miss.method).toBe('wire_barrier_unavailable');

    const hit = await adapter({ role: 'worker', sessionId: 's1', force: true });
    expect(hit.changed).toBe(true);
    expect(hit.strategyId).toBe('wire_verbatim');
    expect(hit.tokensAfter).toBe(20_000);
    expect(runBlocking).toHaveBeenCalledWith(undefined, { force: true });
  });

  it('enables proactive background compaction only on interactive surfaces unless explicitly overridden', () => {
    expect(isProactiveBackgroundCompactionEnabled({ interactiveSurface: false, env: {} })).toBe(false);
    expect(isProactiveBackgroundCompactionEnabled({ interactiveSurface: true, env: {} })).toBe(true);
    expect(
      isProactiveBackgroundCompactionEnabled({
        sessionOverride: true,
        interactiveSurface: false,
        env: {},
      }),
    ).toBe(true);
    expect(
      isProactiveBackgroundCompactionEnabled({
        sessionOverride: false,
        interactiveSurface: true,
        env: {},
      }),
    ).toBe(false);
    expect(
      isProactiveBackgroundCompactionEnabled({
        configProactive: true,
        interactiveSurface: false,
        env: {},
      }),
    ).toBe(true);
    expect(
      isProactiveBackgroundCompactionEnabled({
        configProactive: false,
        interactiveSurface: true,
        env: {},
      }),
    ).toBe(false);
    expect(
      isProactiveBackgroundCompactionEnabled({
        interactiveSurface: false,
        env: { NCODE_COMPACTION_MODE: 'background' },
      }),
    ).toBe(true);
    expect(
      isProactiveBackgroundCompactionEnabled({
        interactiveSurface: true,
        env: { NCODE_COMPACTION_MODE: 'blocking' },
      }),
    ).toBe(false);
    expect(
      isProactiveBackgroundCompactionEnabled({
        interactiveSurface: false,
        env: { NCODE_COMPACTION_MODE: 'auto' },
      }),
    ).toBe(false);
    expect(
      isProactiveBackgroundCompactionEnabled({
        interactiveSurface: true,
        env: { NCODE_COMPACTION_MODE: 'auto' },
      }),
    ).toBe(true);
    expect(
      isProactiveBackgroundCompactionEnabled({
        interactiveSurface: false,
        env: { NCODE_COMPACTION_BG_THRESHOLD: '70' },
      }),
    ).toBe(true);
  });
});
