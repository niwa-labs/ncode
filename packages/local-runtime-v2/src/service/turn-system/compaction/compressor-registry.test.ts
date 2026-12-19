import { describe, expect, it, vi } from 'vitest';
import type { LogEntry, Summarizer } from '@mavis/context-compaction';

import {
  createRuntimeContextCompressorRegistry,
  createWireBarrierCompressorAdapter,
  isProactiveBackgroundCompactionEnabled,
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

  it('defaults to Auto (bg ON in interactive TUI, OFF in ACP/headless) while honoring session, config, and env overrides', () => {
    // Auto default: interactive TUI prepares in background (0ms swap); ACP/headless/exec compact on swap.
    expect(
      isProactiveBackgroundCompactionEnabled({ interactiveSurface: true, env: {} }),
    ).toBe(true);
    expect(
      isProactiveBackgroundCompactionEnabled({ interactiveSurface: false, env: {} }),
    ).toBe(false);
    expect(
      isProactiveBackgroundCompactionEnabled({ interactiveSurface: undefined, env: {} }),
    ).toBe(false);

    // Explicit per-session override beats everything (interactive surface, config, env).
    expect(
      isProactiveBackgroundCompactionEnabled({
        sessionOverride: true,
        configProactive: false,
        env: { NCODE_COMPACTION_PROACTIVE: '0' },
        interactiveSurface: false,
      }),
    ).toBe(true);
    expect(
      isProactiveBackgroundCompactionEnabled({
        sessionOverride: false,
        configProactive: true,
        env: { NCODE_COMPACTION_PROACTIVE: '1' },
        interactiveSurface: true,
      }),
    ).toBe(false);

    // Explicit config.yaml `compaction.proactive` beats env and default.
    expect(
      isProactiveBackgroundCompactionEnabled({
        configProactive: true,
        env: { NCODE_COMPACTION_PROACTIVE: '0' },
        interactiveSurface: false,
      }),
    ).toBe(true);
    expect(
      isProactiveBackgroundCompactionEnabled({
        configProactive: false,
        env: { NCODE_COMPACTION_PROACTIVE: '1' },
        interactiveSurface: true,
      }),
    ).toBe(false);

    // Explicit env knobs (`NCODE_COMPACTION_PROACTIVE` and `NCODE_COMPACTION_MODE`) override default.
    expect(
      isProactiveBackgroundCompactionEnabled({
        env: { NCODE_COMPACTION_PROACTIVE: 'true' },
        interactiveSurface: false,
      }),
    ).toBe(true);
    expect(
      isProactiveBackgroundCompactionEnabled({
        env: { NCODE_COMPACTION_PROACTIVE: 'off' },
        interactiveSurface: true,
      }),
    ).toBe(false);
    expect(
      isProactiveBackgroundCompactionEnabled({
        env: { NCODE_COMPACTION_MODE: 'on-swap' },
        interactiveSurface: true,
      }),
    ).toBe(false);
    expect(
      isProactiveBackgroundCompactionEnabled({
        env: { NCODE_COMPACTION_MODE: 'swap-only' },
        interactiveSurface: false,
      }),
    ).toBe(false);
    expect(
      isProactiveBackgroundCompactionEnabled({
        env: { NCODE_COMPACTION_MODE: 'off' },
        interactiveSurface: true,
      }),
    ).toBe(false);
    expect(
      isProactiveBackgroundCompactionEnabled({
        env: { NCODE_COMPACTION_MODE: 'always' },
        interactiveSurface: false,
      }),
    ).toBe(true);
    expect(
      isProactiveBackgroundCompactionEnabled({
        env: { NCODE_COMPACTION_MODE: 'adaptive' },
        interactiveSurface: false,
      }),
    ).toBe(true);
    // Explicit `auto` delegates to `interactiveSurface` even when BG threshold env is customized.
    expect(
      isProactiveBackgroundCompactionEnabled({
        env: { NCODE_COMPACTION_MODE: 'auto', NCODE_COMPACTION_BG_THRESHOLD: '65' },
        interactiveSurface: false,
      }),
    ).toBe(false);
    expect(
      isProactiveBackgroundCompactionEnabled({
        env: { NCODE_COMPACTION_MODE: 'auto', NCODE_COMPACTION_BG_THRESHOLD: '65' },
        interactiveSurface: true,
      }),
    ).toBe(true);
    expect(
      isProactiveBackgroundCompactionEnabled({
        env: { NCODE_COMPACTION_BG_THRESHOLD: '65' },
        interactiveSurface: false,
      }),
    ).toBe(true);
  });

  it('ContextWirePipeline with backgroundDisabled suppresses proactive background compaction while still compacting at the blocking threshold', async () => {
    const summarizer = vi.fn<Summarizer>(async () => ({
      text: 'Blocking threshold summary',
      stopReason: 'stop',
    }));
    // 10_000 token budget, 50% background (5_000), 90% blocking (9_000).
    // Start in the background band (~6_000 tokens = 24_000 chars): must NOT trigger!
    const entries: LogEntry[] = [
      {
        id: 'e1',
        kind: 'mcode.message',
        payload: { role: 'user', content: 'A'.repeat(12_000), timestamp: 1 },
      },
      {
        id: 'e2',
        kind: 'mcode.message',
        payload: { role: 'assistant', content: [{ type: 'text', text: 'B'.repeat(12_000) }], timestamp: 2 },
      },
    ];
    let committed = false;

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
          backgroundThresholdRatio: 0.5,
          blockingThresholdRatio: 0.9,
        },
        keepRecentTokens: 1_500,
        backgroundDisabled: () => true,
        checkpointReplacement: () =>
          committed
            ? {
                compactionId: 'cmp-blocking',
                summary: 'Blocking threshold summary',
                replacement: [{ role: 'user', content: 'kept', timestamp: 3 }] as never,
                tokensBefore: 10_000,
                tokensAfter: 1_500,
                messagesBefore: 3,
                messagesAfter: 1,
              }
            : undefined,
      },
    });

    // Commit in the 50%..89% background band (~60%): zero proactive background compaction!
    pipeline.applyCommit({
      seq: 1,
      head: 1,
      entryCount: 1,
      batchId: 'b-bg',
      codec: 'none',
      compressedBytes: 10,
      uncompressedBytes: 10,
      entries: [{ ...entries[0]!, seq: 1, ordinal: 0 } as never],
    });
    await pipeline.whenCompactionIdle();
    expect(summarizer).not.toHaveBeenCalled();

    const barrier = pipeline.compactionBarrier();
    expect(barrier).toBeDefined();
    expect(barrier!.evaluate().level).toBe('none');

    // Grow past the 90% blocking threshold (~95% = 38_000 chars):
    // applyCommit still skips eager background work (in case the turn ended),
    // while before-LLM barrier evaluate() reports 'blocking' and compacts cleanly.
    const bigTurn: LogEntry = {
      id: 'e3',
      kind: 'mcode.message',
      payload: { role: 'user', content: 'C'.repeat(14_000), timestamp: 3 },
    };
    entries.push(bigTurn);
    pipeline.applyCommit({
      seq: 2,
      head: 2,
      entryCount: 1,
      batchId: 'b-block',
      codec: 'none',
      compressedBytes: 10,
      uncompressedBytes: 10,
      entries: [{ ...bigTurn, seq: 2, ordinal: 0 } as never],
    });
    await pipeline.whenCompactionIdle();
    expect(summarizer).not.toHaveBeenCalled();
    expect(barrier!.evaluate().level).toBe('blocking');

    const result = await barrier!.runBlocking();
    expect(summarizer).toHaveBeenCalledTimes(1);
    expect(result?.compactionId).toBe('cmp-blocking');
  });
});
