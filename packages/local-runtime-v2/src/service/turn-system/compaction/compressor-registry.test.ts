import { describe, expect, it, vi } from 'vitest';
import type { LogEntry, Summarizer } from '@mavis/context-compaction';

import {
  createRuntimeContextCompressorRegistry,
  createWireBarrierCompressorAdapter,
  resolveSessionCompressionPolicy,
} from './compressor-registry.js';
import { ContextWirePipeline } from './context-wire.js';

describe('createRuntimeContextCompressorRegistry', () => {
  it('registers all six built-in strategies with proper role support and resolves policies', () => {
    const onProfile = vi.fn((sessionId: string) => sessionId === 'sess-bunny');
    const workerWire = vi.fn(async () => ({
      changed: true,
      strategyId: 'wire_verbatim' as const,
      method: 'wire_verbatim',
      tokensBefore: 100_000,
      tokensAfter: 12_000,
    }));
    const thinkerWire = vi.fn(async () => ({
      changed: true,
      strategyId: 'wire_verbatim' as const,
      method: 'thinker_wire_verbatim',
      tokensBefore: 120_000,
      tokensAfter: 8_000,
      messages: [],
    }));
    const thinkerHybrid = vi.fn(async () => ({
      changed: true,
      strategyId: 'hybrid_rollover' as const,
      method: 'thinker_hybrid_rollover',
      tokensBefore: 120_000,
      tokensAfter: 9_000,
      messages: [],
    }));

    const registry = createRuntimeContextCompressorRegistry({
      wireVerbatimWorker: workerWire,
      wireVerbatimThinker: thinkerWire,
      hybridRolloverThinker: thinkerHybrid,
      segment: { onProfile },
    });

    const allIds = registry.list().map((c) => c.id);
    expect(allIds).toEqual(
      expect.arrayContaining([
        'wire_verbatim',
        'structured_graph',
        'structured_fold',
        'hybrid_rollover',
        'segment',
        'off',
      ]),
    );

    const thinkerIds = registry.list('thinker').map((c) => c.id);
    expect(thinkerIds).toEqual(expect.arrayContaining(['wire_verbatim', 'hybrid_rollover', 'off']));
    expect(thinkerIds).not.toContain('structured_graph');
    expect(thinkerIds).not.toContain('segment');

    // Policy resolution maps both explicit workerCompaction/thinkerCompaction and legacy contextMode.
    expect(resolveSessionCompressionPolicy(undefined, registry)).toEqual({
      worker: 'wire_verbatim',
      thinker: 'wire_verbatim',
      subagent: 'wire_verbatim',
    });
    expect(resolveSessionCompressionPolicy({ contextMode: 'graph' }, registry)).toEqual({
      worker: 'structured_graph',
      thinker: 'wire_verbatim',
      subagent: 'wire_verbatim',
    });
    expect(resolveSessionCompressionPolicy({ contextMode: 'fold' }, registry)).toEqual({
      worker: 'structured_fold',
      thinker: 'wire_verbatim',
      subagent: 'wire_verbatim',
    });
    expect(
      resolveSessionCompressionPolicy(
        { workerCompaction: 'off', thinkerCompaction: 'hybrid_rollover' },
        registry,
      ),
    ).toEqual({
      worker: 'off',
      thinker: 'hybrid_rollover',
      subagent: 'wire_verbatim',
    });
  });

  it('dispatches wire_verbatim to worker vs thinker adapters and enforces segment profile gating', async () => {
    const runBlocking = vi.fn(async () => ({
      compactionId: 'cmp-1',
      summary: 'Compacted summary',
      replacement: [{ role: 'user', content: 'hi', timestamp: 1 }] as never,
      tokensBefore: 90_000,
      tokensAfter: 10_000,
      messagesBefore: 40,
      messagesAfter: 3,
    }));
    const thinkerWire = vi.fn(async () => ({
      changed: true,
      strategyId: 'wire_verbatim' as const,
      method: 'thinker_wire_verbatim',
      tokensBefore: 80_000,
      tokensAfter: 6_000,
      messages: [],
    }));

    const registry = createRuntimeContextCompressorRegistry({
      wireVerbatimWorker: createWireBarrierCompressorAdapter((sessionId) =>
        sessionId === 'sess-w'
          ? {
              evaluate: () => ({ level: 'blocking', reasons: [] }),
              runBlocking,
            }
          : undefined,
      ),
      wireVerbatimThinker: thinkerWire,
      segment: {
        onProfile: (sessionId) => sessionId === 'sess-bunny',
      },
    });

    const wire = registry.resolveForRole('worker', 'wire_verbatim');
    const workerRes = await wire.compress({ role: 'worker', sessionId: 'sess-w', force: true });
    expect(workerRes.changed).toBe(true);
    expect(workerRes.tokensAfter).toBe(10_000);
    expect(runBlocking).toHaveBeenCalledWith(undefined, { force: true });

    const thinker = registry.resolveForRole('thinker', 'wire_verbatim');
    const thinkerRes = await thinker.compress({ role: 'thinker', tokensBefore: 80_000 } as never);
    expect(thinkerRes.changed).toBe(true);
    expect(thinkerWire).toHaveBeenCalledTimes(1);

    const seg = registry.resolveForRole('worker', 'segment');
    const inactiveSeg = await seg.compress({ role: 'worker', sessionId: 'sess-normal' });
    expect(inactiveSeg.changed).toBe(false);
    expect(inactiveSeg.method).toBe('segment_profile_inactive');

    const off = registry.resolveForRole('worker', 'off');
    expect(off.evaluate?.({ usedTokens: 199_000, contextWindowTokens: 200_000 }).level).toBe(
      'none',
    );
    const offRes = await off.compress({ tokensBefore: 50_000 });
    expect(offRes.changed).toBe(false);
  });

  it('ContextWirePipeline skips proactive background/blocking triggers when proactiveDisabled is true while preserving emergency runBlocking', async () => {
    const summarizer = vi.fn<Summarizer>(async () => ({
      text: 'Emergency compacted summary',
      stopReason: 'stop',
    }));
    const entries: LogEntry[] = [
      {
        id: 'e1',
        kind: 'mcode.message',
        payload: { role: 'user', content: 'A'.repeat(24_000), timestamp: 1 },
      },
      {
        id: 'e2',
        kind: 'mcode.message',
        payload: { role: 'assistant', content: [{ type: 'text', text: 'B'.repeat(24_000) }], timestamp: 2 },
      },
      {
        id: 'e3',
        kind: 'mcode.message',
        payload: { role: 'user', content: 'C'.repeat(4_000), timestamp: 3 },
      },
    ];
    let committed = false;
    let proactiveDisabled = true;

    const pipeline = new ContextWirePipeline({
      maxBytes: 1024 * 1024,
      compaction: {
        summarizer,
        entries: () => entries,
        append: async () => {
          committed = true;
        },
        budgets: {
          tokenBudget: 10_000,
          backgroundRatio: 0.5,
          blockingRatio: 0.7,
        },
        keepRecentTokens: 1_500,
        proactiveDisabled: () => proactiveDisabled,
        checkpointReplacement: () =>
          committed
            ? {
                compactionId: 'cmp-emergency',
                summary: 'Emergency compacted summary',
                replacement: [{ role: 'user', content: 'kept', timestamp: 3 }] as never,
                tokensBefore: 13_000,
                tokensAfter: 1_500,
                messagesBefore: 3,
                messagesAfter: 1,
              }
            : undefined,
      },
    });

    // Apply commit well over tokenBudget while proactive compaction is off (`workerCompaction: 'off'`).
    pipeline.applyCommit({
      seq: 1,
      head: 1,
      entryCount: 1,
      batchId: 'b1',
      codec: 'none',
      compressedBytes: 10,
      uncompressedBytes: 10,
      entries: [
        {
          id: 'e1',
          seq: 1,
          ordinal: 0,
          kind: 'mcode.message',
          payload: { role: 'user', content: 'A'.repeat(24_000), timestamp: 1 },
        } as never,
      ],
    });
    await pipeline.whenCompactionIdle();
    // Background compaction was NOT scheduled proactively!
    expect(summarizer).not.toHaveBeenCalled();

    // Blocking barrier evaluate returns `none` when proactiveDisabled is true.
    const barrier = pipeline.compactionBarrier();
    expect(barrier).toBeDefined();
    expect(barrier!.evaluate().level).toBe('none');

    // Emergency overflow recovery calls `runBlocking` directly -> STILL works as safety net!
    const recovery = await barrier!.runBlocking(undefined, { force: true });
    expect(summarizer).toHaveBeenCalledTimes(1);
    expect(recovery?.compactionId).toBe('cmp-emergency');

    // When proactiveDisabled flips to false, evaluate reflects the scheduler normally.
    proactiveDisabled = false;
    expect(barrier!.evaluate()).toBeDefined();
  });
});
