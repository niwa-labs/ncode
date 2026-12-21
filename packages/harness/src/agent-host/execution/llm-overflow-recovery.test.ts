/**
 * В1 (opus-decisions-20261101) — the host half of the llm-retry overflow
 * recovery: `createLlmContextOverflowRecovery` composes
 * `runWithOverflowRecovery` (the exactly-once contract of
 * `@mavis/context-compaction`) around the runner's single continuation.
 * The attempt sequence starts from the ALREADY-OBSERVED original verdict
 * (the failed request is replayed as a verdict, never re-sent), so the
 * compaction precedes the ONE continuation.
 *
 * Covered here (the chain the opus pins):
 * - compact → replaceMessages → exactly ONE retried request; the wire
 *   reseed receives the cut replacement WITHOUT the failed attempt's own
 *   (trailing assistant) record;
 * - the failed attempt's omission is recorded when the episode ends
 *   terminally (the second error), targeting the entries captured after
 *   the compaction — never for a successful recovery (invariant 3);
 * - a non-overflow original verdict or a non-overflow retry failure never
 *   compacts twice and never retries twice;
 * - no unified seam (the jsonl composition): the compaction fails and the
 *   overflow propagates — no retry on an uncompacted window.
 */

import { describe, expect, it } from 'vitest';

import type { LLMContextOverflowRecovery } from '@mavis/agent-core/pi-turn-runner';
import { CHARS_PER_TOKEN, CONTEXT_EDIT_ENTRY_KIND } from '@mavis/context-compaction';

import {
  EMERGENCY_SHRINK_WINDOW_RATIOS,
  createLlmContextOverflowRecovery,
} from './llm-overflow-recovery.js';
import type { CanonicalHistoryMessage } from '../history/contracts.js';
import type {
  WireCompactionBarrier,
  WireCompactionCheckpoint,
} from '../../compaction/context-wire-contracts.js';

function overflowError(): Error {
  return new Error('provider rejected the request: context_length_exceeded');
}

function networkError(): Error {
  return new Error('connection reset by peer');
}

function checkpoint(replacement: WireCompactionCheckpoint['replacement']): WireCompactionCheckpoint {
  return {
    compactionId: 'ctx_test_1',
    summary: 'overflow-recovery summary',
    replacement,
    tokensBefore: 900,
    tokensAfter: 120,
    messagesBefore: 9,
    messagesAfter: replacement.length,
  };
}

interface Harness {
  recovery: LLMContextOverflowRecovery;
  /** Continuations the recovery issued (the real provider requests). */
  continuations: number[];
  compactions: Array<Parameters<WireCompactionBarrier['runBlocking']>[1]>;
  reseeds: WireCompactionCheckpoint['replacement'][];
  omissions: { id: string; kind: string; targetIds: readonly string[]; reason: string }[];
  /** The trailing entry the unified log would report after each phase. */
  setLastLogEntry: (role: 'assistant' | undefined) => void;
  /** Removes the unified seam (the jsonl composition). */
  disableBarrier: () => void;
}

function harness(options?: { readonly maxRetries?: number }): Harness {
  const continuations: number[] = [];
  const compactions: Array<Parameters<WireCompactionBarrier['runBlocking']>[1]> = [];
  const reseeds: WireCompactionCheckpoint['replacement'][] = [];
  const omissions: Harness['omissions'][number][] = [];
  // The recovery starts AFTER the failed request committed its assistant
  // response: the log tail is the failed record from the outset (and stays
  // it through the compaction rebuild, which keeps the recent tail).
  let lastLogRole: 'assistant' | undefined = 'assistant';
  let barrierLive = true;
  const barrier = (): WireCompactionBarrier | undefined => {
    if (!barrierLive) return undefined;
    return {
      evaluate: () => {
        throw new Error('evaluate is not part of the overflow recovery path');
      },
      runBlocking: async (_signal, runOptions) => {
        if (!barrierLive) return null;
        compactions.push(runOptions);
        return checkpoint([
          {
            role: 'compactionSummary',
            summary: 'overflow-recovery summary',
            tokensBefore: 900,
            timestamp: 1,
          },
          { role: 'user', content: [{ type: 'text', text: 'kept' }], timestamp: 2 },
          { role: 'assistant', content: [{ type: 'text', text: '' }], timestamp: 3 },
        ] as unknown as WireCompactionCheckpoint['replacement']);
      },
    };
  };
  const harness: Harness = {
    recovery: createLlmContextOverflowRecovery({
      sessionId: 's1',
      ...(options?.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
      barrier,
      reseed: (messages) => reseeds.push(messages),
      resolveFailedAttemptEntryIds: () => (lastLogRole === 'assistant' ? ['mcode.message#failed'] : []),
      appendOmissionDraft: async (_sessionId, draft) => {
        const payload = draft.payload as { targetIds: readonly string[]; reason: string };
        omissions.push({
          id: draft.id,
          kind: draft.kind,
          targetIds: payload.targetIds,
          reason: payload.reason,
        });
      },
    }),
    continuations,
    compactions,
    reseeds,
    omissions,
    setLastLogEntry: (role) => {
      lastLogRole = role;
    },
    disableBarrier: () => {
      barrierLive = false;
    },
  };
  return harness;
}

describe('В1 overflow recovery — progressive compact (up to 3 passes) → replaceMessages → retry → omission on exhaustion', () => {
  it('progressively tightens up to 3 passes (ready/normal -> keepRecent=0 -> minimal deterministic) and reseeds without failed record', async () => {
    const h = harness();
    let terminalError: unknown;
    try {
      await h.recovery.recover(
        async () => {
          h.continuations.push(1);
          // Every retried request still overflows — exhausts all 3 passes.
          throw overflowError();
        },
        { error: overflowError() },
      );
    } catch (error) {
      terminalError = error;
    }

    expect(String(terminalError)).toContain('context_length_exceeded');
    expect(h.compactions).toEqual([
      undefined,
      { force: true, keepRecentTokens: 0, fallbackToDeterministicOnOverflow: true },
      {
        force: true,
        keepRecentTokens: 0,
        retainUserMessages: false,
        deterministic: true,
        fallbackToDeterministicOnOverflow: true,
      },
    ]);
    expect(h.continuations).toHaveLength(3);
    // Each reseed received the cut replacement minus the trailing failed assistant record.
    expect(h.reseeds).toHaveLength(3);
    expect(h.reseeds[0]!.map((message) => Reflect.get(message, 'role'))).toEqual([
      'compactionSummary',
      'user',
    ]);
  });

  it('succeeds on pass 2 (keepRecentTokens=0) with zero omissions recorded', async () => {
    const h = harness();
    await h.recovery.recover(
      async () => {
        h.continuations.push(1);
        if (h.continuations.length === 1) throw overflowError();
      },
      { error: overflowError() },
    );

    expect(h.continuations).toHaveLength(2);
    expect(h.compactions).toEqual([
      undefined,
      { force: true, keepRecentTokens: 0, fallbackToDeterministicOnOverflow: true },
    ]);
    expect(h.omissions).toHaveLength(0);
  });

  it('records ONE omission on terminal overflow exhaustion — targets captured after compaction', async () => {
    const h = harness();
    let recoverError: unknown;
    try {
      await h.recovery.recover(
        async () => {
          h.continuations.push(1);
          throw overflowError();
        },
        { error: overflowError() },
      );
    } catch (error) {
      recoverError = error;
    }

    expect(h.continuations).toHaveLength(3);
    expect(recoverError).toBeInstanceOf(Error);
    expect(h.omissions).toHaveLength(1);
    const omission = h.omissions[0]!;
    expect(omission.kind).toBe(CONTEXT_EDIT_ENTRY_KIND);
    expect(omission.targetIds).toEqual(['mcode.message#failed']);
    expect(omission.reason).toContain('overflow recovery failed');
    expect(omission.reason).toContain('context_length_exceeded');
  });

  it('a successful retry records no omission (invariant 3)', async () => {
    const h = harness();
    await h.recovery.recover(
      async () => {
        h.continuations.push(1);
      },
      { error: overflowError() },
    );

    expect(h.continuations).toHaveLength(1);
    expect(h.compactions).toHaveLength(1);
    expect(h.omissions).toHaveLength(0);
  });

  it('a terminal retry failure of any kind records the omission of the FAILED attempt — one compaction, one retry', async () => {
    const h = harness();
    let recoverError: unknown;
    try {
      await h.recovery.recover(
        async () => {
          h.continuations.push(1);
          throw networkError();
        },
        { error: overflowError() },
      );
    } catch (error) {
      recoverError = error;
    }

    // The failed attempt's entries are hidden behind the omission whenever
    // the episode ends terminally (recovery-contract §"A second failure is
    // terminal"); the retry's own error propagates.
    expect(String(recoverError)).toContain('connection reset');
    expect(h.compactions).toHaveLength(1);
    expect(h.continuations).toHaveLength(1);
    expect(h.omissions).toHaveLength(1);
    expect(h.omissions[0]!.targetIds).toEqual(['mcode.message#failed']);
  });

  it('a non-overflow original verdict never compacts and never retries', async () => {
    const h = harness();
    let recoverError: unknown;
    try {
      await h.recovery.recover(
        async () => {
          h.continuations.push(1);
        },
        { error: networkError() },
      );
    } catch (error) {
      recoverError = error;
    }

    expect(String(recoverError)).toContain('connection reset');
    expect(h.compactions).toHaveLength(0);
    expect(h.continuations).toHaveLength(0);
    expect(h.omissions).toHaveLength(0);
  });

  it('no unified seam (jsonl composition): the compaction fails and the overflow propagates — no uncompacted retry', async () => {
    const h = harness();
    h.disableBarrier();
    let recoverError: unknown;
    try {
      await h.recovery.recover(
        async () => {
          h.continuations.push(1);
        },
        { error: overflowError() },
      );
    } catch (error) {
      recoverError = error;
    }

    // The compaction failure replaced the retry: the request is never
    // re-sent on an uncompacted window.
    expect(String(recoverError)).toContain('unified compaction seam is unavailable');
    expect(h.continuations).toHaveLength(0);
    expect(h.reseeds).toHaveLength(0);
    expect(h.omissions).toHaveLength(0);
  });

  it('escalates immediately to tier 2 (force, keepRecentTokens=0) when tier 1 returns null and succeeds with zero omissions', async () => {
    const compactions: Array<Parameters<WireCompactionBarrier['runBlocking']>[1]> = [];
    const reseeds: WireCompactionCheckpoint['replacement'][] = [];
    const continuations: number[] = [];
    const omissions: unknown[] = [];
    const recovery = createLlmContextOverflowRecovery({
      sessionId: 's-escalate',
      barrier: () => ({
        evaluate: () => {
          throw new Error('unused');
        },
        runBlocking: async (_signal, runOptions) => {
          compactions.push(runOptions);
          if (runOptions === undefined) return null;
          return checkpoint([
            { role: 'compactionSummary', summary: 'tier2', tokensBefore: 900, timestamp: 1 },
            { role: 'user', content: 'kept', timestamp: 2 },
            { role: 'assistant', content: [{ type: 'text', text: '' }], timestamp: 3 },
          ] as unknown as WireCompactionCheckpoint['replacement']);
        },
      }),
      reseed: (messages) => reseeds.push(messages),
      resolveFailedAttemptEntryIds: () => ['mcode.message#failed'],
      appendOmissionDraft: async (_id, draft) => {
        omissions.push(draft);
      },
    });

    await recovery.recover(
      async () => {
        continuations.push(1);
      },
      { error: overflowError() },
    );

    expect(compactions).toEqual([
      undefined,
      { force: true, keepRecentTokens: 0, fallbackToDeterministicOnOverflow: true },
    ]);
    expect(continuations).toHaveLength(1);
    expect(reseeds).toHaveLength(1);
    expect(omissions).toHaveLength(0);
  });

  it('emergency-shrinks a 1.5 MB trailing user message along the 70/50/35% window shrink ladder when all compaction tiers return null', async () => {
    const compactions: Array<Parameters<WireCompactionBarrier['runBlocking']>[1]> = [];
    const reseeds: (readonly CanonicalHistoryMessage[])[] = [];
    const continuations: number[] = [];
    const contextWindow = 200_000;
    const windowBytes = contextWindow * CHARS_PER_TOKEN; // 800,000 bytes
    const hugeLines = [
      '<background-task-finished>START-MARKER',
      ...Array.from({ length: 16_000 }, (_, i) => `log-line-${i}-${'x'.repeat(90)}`),
      'END-MARKER</background-task-finished>',
    ].join('\n');
    expect(Buffer.byteLength(hugeLines, 'utf8')).toBeGreaterThan(1_500_000);
    const currentMessages = [
      { role: 'user', content: [{ type: 'text', text: hugeLines }], timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: '' }], stopReason: 'error', timestamp: 2 },
    ] as unknown as readonly CanonicalHistoryMessage[];

    const recovery = createLlmContextOverflowRecovery({
      sessionId: 's-shrink',
      barrier: () => ({
        evaluate: () => {
          throw new Error('unused');
        },
        runBlocking: async (_signal, runOptions) => {
          compactions.push(runOptions);
          return null;
        },
      }),
      reseed: (messages) => reseeds.push(messages),
      getCurrentMessages: () => currentMessages,
      maxContextTokens: () => contextWindow,
    });

    await expect(
      recovery.recover(
        async () => {
          continuations.push(1);
          // Force all three ladder rungs (70% -> 50% -> 35%) and verify terminal failure after 35%.
          throw overflowError();
        },
        { error: overflowError() },
      ),
    ).rejects.toThrow('context_length_exceeded');

    expect(EMERGENCY_SHRINK_WINDOW_RATIOS).toEqual([0.7, 0.5, 0.35]);
    expect(compactions).toHaveLength(3);
    expect(continuations).toHaveLength(3);
    expect(reseeds).toHaveLength(3);

    const expectedCaps = EMERGENCY_SHRINK_WINDOW_RATIOS.map((ratio) =>
      Math.floor(windowBytes * ratio),
    );
    expect(expectedCaps).toEqual([560_000, 400_000, 280_000]);

    const sizes = reseeds.map((reseed) => {
      expect(reseed.map((m) => Reflect.get(m, 'role'))).toEqual(['user']);
      const text = (Reflect.get(reseed[0]!, 'content') as Array<{ text: string }>)[0]!.text;
      expect(text).toContain('START-MARKER');
      expect(text).toContain('END-MARKER');
      expect(text).toContain('message truncated during context overflow recovery');
      return Buffer.byteLength(text, 'utf8');
    });

    expect(sizes[0]!).toBeLessThanOrEqual(expectedCaps[0]!);
    expect(sizes[0]!).toBeGreaterThan(expectedCaps[1]!);
    expect(sizes[1]!).toBeLessThanOrEqual(expectedCaps[1]!);
    expect(sizes[1]!).toBeGreaterThan(expectedCaps[2]!);
    expect(sizes[2]!).toBeLessThanOrEqual(expectedCaps[2]!);
  });

  it('water-fills multiple oversized messages under the 70% budget while leaving a small sibling untouched', async () => {
    const reseeds: (readonly CanonicalHistoryMessage[])[] = [];
    const contextWindow = 100_000; // 400,000 bytes -> 70% = 280,000 bytes
    const smallPrompt = 'keep this short prompt verbatim';
    const bigA = Array.from({ length: 2_000 }, (_, i) => `A-${i}-${'a'.repeat(90)}`).join('\n');
    const bigB = Array.from({ length: 2_000 }, (_, i) => `B-${i}-${'b'.repeat(90)}`).join('\n');
    const currentMessages = [
      { role: 'user', content: smallPrompt, timestamp: 1 },
      { role: 'toolResult', content: [{ type: 'text', text: bigA }], timestamp: 2 },
      { role: 'toolResult', content: [{ type: 'text', text: bigB }], timestamp: 3 },
      { role: 'assistant', content: [{ type: 'text', text: '' }], stopReason: 'error', timestamp: 4 },
    ] as unknown as readonly CanonicalHistoryMessage[];

    const recovery = createLlmContextOverflowRecovery({
      sessionId: 's-waterfill',
      barrier: () => ({
        evaluate: () => {
          throw new Error('unused');
        },
        runBlocking: async () => null,
      }),
      reseed: (messages) => reseeds.push(messages),
      getCurrentMessages: () => currentMessages,
      maxContextTokens: () => contextWindow,
    });

    await recovery.recover(async () => undefined, { error: overflowError() });
    expect(reseeds).toHaveLength(1);
    const reseed = reseeds[0]!;
    expect(Reflect.get(reseed[0]!, 'content')).toBe(smallPrompt);
    const textA = (Reflect.get(reseed[1]!, 'content') as Array<{ text: string }>)[0]!.text;
    const textB = (Reflect.get(reseed[2]!, 'content') as Array<{ text: string }>)[0]!.text;
    const totalBytes =
      Buffer.byteLength(smallPrompt, 'utf8') +
      Buffer.byteLength(textA, 'utf8') +
      Buffer.byteLength(textB, 'utf8');
    expect(totalBytes).toBeLessThanOrEqual(Math.floor(contextWindow * CHARS_PER_TOKEN * 0.7));
  });

  it('skips the 70% rung straight to 50% when a single message already fits under 70% of the window', async () => {
    const reseeds: (readonly CanonicalHistoryMessage[])[] = [];
    const contextWindow = 200_000; // 70% = 560,000, 50% = 400,000, 35% = 280,000
    const body = Array.from({ length: 4_800 }, (_, i) => `L-${i}-${'z'.repeat(95)}`).join('\n');
    const bodyBytes = Buffer.byteLength(body, 'utf8');
    expect(bodyBytes).toBeGreaterThan(400_000);
    expect(bodyBytes).toBeLessThan(560_000);
    const currentMessages = [
      { role: 'user', content: body, timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: '' }], stopReason: 'error', timestamp: 2 },
    ] as unknown as readonly CanonicalHistoryMessage[];

    const recovery = createLlmContextOverflowRecovery({
      sessionId: 's-skip70',
      barrier: () => ({
        evaluate: () => {
          throw new Error('unused');
        },
        runBlocking: async () => null,
      }),
      reseed: (messages) => reseeds.push(messages),
      getCurrentMessages: () => currentMessages,
      maxContextTokens: () => contextWindow,
    });

    await expect(
      recovery.recover(async () => {
        throw overflowError();
      }, { error: overflowError() }),
    ).rejects.toThrow('context_length_exceeded');

    expect(reseeds).toHaveLength(2);
    expect(Buffer.byteLength(Reflect.get(reseeds[0]![0]!, 'content') as string, 'utf8')).toBeLessThanOrEqual(400_000);
    expect(Buffer.byteLength(Reflect.get(reseeds[1]![0]!, 'content') as string, 'utf8')).toBeLessThanOrEqual(280_000);
  });

  it('uses the 128k fallback window for the 70/50/35% ladder when maxContextTokens is absent', async () => {
    const reseeds: (readonly CanonicalHistoryMessage[])[] = [];
    const huge = Array.from({ length: 6_000 }, (_, i) => `F-${i}-${'q'.repeat(90)}`).join('\n');
    const currentMessages = [
      { role: 'user', content: huge, timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: '' }], stopReason: 'error', timestamp: 2 },
    ] as unknown as readonly CanonicalHistoryMessage[];

    const recovery = createLlmContextOverflowRecovery({
      sessionId: 's-fallback-window',
      barrier: () => ({
        evaluate: () => {
          throw new Error('unused');
        },
        runBlocking: async () => null,
      }),
      reseed: (messages) => reseeds.push(messages),
      getCurrentMessages: () => currentMessages,
    });

    await recovery.recover(async () => undefined, { error: overflowError() });
    expect(reseeds).toHaveLength(1);
    const expected70 = Math.floor(128_000 * CHARS_PER_TOKEN * 0.7);
    expect(Buffer.byteLength(Reflect.get(reseeds[0]![0]!, 'content') as string, 'utf8')).toBeLessThanOrEqual(expected70);
  });

  it('fails with clear diagnostics when all compaction tiers return null and no oversized message can be shrunk', async () => {
    const smallMessages = [
      { role: 'user', content: 'short prompt', timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: '' }], stopReason: 'error', timestamp: 2 },
    ] as unknown as readonly CanonicalHistoryMessage[];
    const continuations: number[] = [];
    const recovery = createLlmContextOverflowRecovery({
      sessionId: 's-unshrinkable',
      barrier: () => ({
        evaluate: () => {
          throw new Error('unused');
        },
        runBlocking: async () => null,
      }),
      reseed: () => {
        throw new Error('must not reseed when nothing shrank');
      },
      getCurrentMessages: () => smallMessages,
      maxContextTokens: () => 128_000,
    });

    let err: unknown;
    try {
      await recovery.recover(
        async () => {
          continuations.push(1);
        },
        { error: overflowError() },
      );
    } catch (caught) {
      err = caught;
    }

    expect(continuations).toHaveLength(0);
    expect(String(err)).toContain('context overflow recovery: the compaction committed no checkpoint');
    expect(String(err)).toContain('remaining_messages=1');
    expect(String(err)).toContain('largest_message_bytes=12');
  });

  it('records ONE omission when pass 1 commits a checkpoint, retry overflows, and later tiers return null with nothing shrinkable', async () => {
    const omissions: Array<{ targetIds: readonly string[]; reason: string }> = [];
    let calls = 0;
    const recovery = createLlmContextOverflowRecovery({
      sessionId: 's-omit-after-pass1',
      barrier: () => ({
        evaluate: () => {
          throw new Error('unused');
        },
        runBlocking: async () => {
          calls += 1;
          if (calls === 1) {
            return checkpoint([
              { role: 'compactionSummary', summary: 'pass1', tokensBefore: 900, timestamp: 1 },
              { role: 'user', content: 'tiny', timestamp: 2 },
              { role: 'assistant', content: [{ type: 'text', text: '' }], timestamp: 3 },
            ] as unknown as WireCompactionCheckpoint['replacement']);
          }
          return null;
        },
      }),
      reseed: () => undefined,
      getCurrentMessages: () =>
        [{ role: 'user', content: 'tiny', timestamp: 2 }] as unknown as readonly CanonicalHistoryMessage[],
      resolveFailedAttemptEntryIds: () => ['mcode.message#failed'],
      appendOmissionDraft: async (_id, draft) => {
        const payload = draft.payload as { targetIds: readonly string[]; reason: string };
        omissions.push({ targetIds: payload.targetIds, reason: payload.reason });
      },
    });

    let err: unknown;
    try {
      await recovery.recover(
        async () => {
          throw overflowError();
        },
        { error: overflowError() },
      );
    } catch (caught) {
      err = caught;
    }

    expect(String(err)).toContain('context_length_exceeded');
    expect(omissions).toHaveLength(1);
    expect(omissions[0]!.targetIds).toEqual(['mcode.message#failed']);
  });

  it('includes the terminal failed retry entry id in the omission targets', async () => {
    const omissions: Array<{ targetIds: readonly string[] }> = [];
    let attemptIndex = 0;
    const recovery = createLlmContextOverflowRecovery({
      sessionId: 's-terminal-target',
      barrier: () => ({
        evaluate: () => {
          throw new Error('unused');
        },
        runBlocking: async () =>
          checkpoint([
            { role: 'compactionSummary', summary: 'pass', tokensBefore: 900, timestamp: 1 },
            { role: 'user', content: 'kept', timestamp: 2 },
            { role: 'assistant', content: [{ type: 'text', text: '' }], timestamp: 3 },
          ] as unknown as WireCompactionCheckpoint['replacement']),
      }),
      reseed: () => undefined,
      resolveFailedAttemptEntryIds: () => [`mcode.message#failed-${attemptIndex}`],
      appendOmissionDraft: async (_id, draft) => {
        const payload = draft.payload as { targetIds: readonly string[] };
        omissions.push({ targetIds: payload.targetIds });
      },
    });

    await expect(
      recovery.recover(
        async () => {
          attemptIndex += 1;
          throw overflowError();
        },
        { error: overflowError() },
      ),
    ).rejects.toThrow('context_length_exceeded');

    expect(omissions).toHaveLength(1);
    // Passes 1..2 captured #0..#1 after compaction, and final omission also polls #3 (terminal retry).
    expect(omissions[0]!.targetIds).toContain('mcode.message#failed-0');
    expect(omissions[0]!.targetIds).toContain('mcode.message#failed-3');
  });

  it('does not leak failed-attempt entry ids from an earlier successful recovery episode', async () => {
    const omissions: Array<{ targetIds: readonly string[] }> = [];
    let currentId = 'mcode.message#episode1';
    const recovery = createLlmContextOverflowRecovery({
      sessionId: 's-episode-isolation',
      barrier: () => ({
        evaluate: () => {
          throw new Error('unused');
        },
        runBlocking: async () =>
          checkpoint([
            { role: 'compactionSummary', summary: 'pass', tokensBefore: 900, timestamp: 1 },
            { role: 'user', content: 'kept', timestamp: 2 },
            { role: 'assistant', content: [{ type: 'text', text: '' }], timestamp: 3 },
          ] as unknown as WireCompactionCheckpoint['replacement']),
      }),
      reseed: () => undefined,
      resolveFailedAttemptEntryIds: () => [currentId],
      appendOmissionDraft: async (_id, draft) => {
        const payload = draft.payload as { targetIds: readonly string[] };
        omissions.push({ targetIds: payload.targetIds });
      },
    });

    // Episode 1 succeeds.
    await recovery.recover(async () => undefined, { error: overflowError() });
    expect(omissions).toHaveLength(0);

    // Episode 2 fails terminally — must omit only episode 2's id, not episode 1's.
    currentId = 'mcode.message#episode2';
    await expect(
      recovery.recover(
        async () => {
          throw overflowError();
        },
        { error: overflowError() },
      ),
    ).rejects.toThrow('context_length_exceeded');

    expect(omissions).toHaveLength(1);
    expect(omissions[0]!.targetIds).toEqual(['mcode.message#episode2']);
  });

  it('shrinks 1,000 small messages × 650 bytes across all 70/50/35% rungs on a 100k window without plateauing at 512 bytes/message', async () => {
    const reseeds: (readonly CanonicalHistoryMessage[])[] = [];
    const contextWindow = 100_000; // 400,000 bytes -> 280,000 / 200,000 / 140,000
    const currentMessages = [
      ...Array.from({ length: 1_000 }, (_, i) => ({
        role: 'user' as const,
        content: `msg-${String(i).padStart(4, '0')}-${'x'.repeat(641)}`,
        timestamp: i + 1,
      })),
      { role: 'assistant', content: [{ type: 'text', text: '' }], stopReason: 'error', timestamp: 1_001 },
    ] as unknown as readonly CanonicalHistoryMessage[];

    const recovery = createLlmContextOverflowRecovery({
      sessionId: 's-1000-small-msgs',
      barrier: () => ({
        evaluate: () => {
          throw new Error('unused');
        },
        runBlocking: async () => null,
      }),
      reseed: (messages) => reseeds.push(messages),
      getCurrentMessages: () => currentMessages,
      maxContextTokens: () => contextWindow,
    });

    await expect(
      recovery.recover(async () => {
        throw overflowError();
      }, { error: overflowError() }),
    ).rejects.toThrow('context_length_exceeded');

    expect(reseeds).toHaveLength(3);
    const totalTextBytes = (messages: readonly CanonicalHistoryMessage[]) =>
      messages.reduce((sum, message) => {
        const content = Reflect.get(message, 'content');
        return sum + (typeof content === 'string' ? Buffer.byteLength(content, 'utf8') : 0);
      }, 0);
    const sizes = reseeds.map(totalTextBytes);
    expect(sizes[0]!).toBeLessThanOrEqual(280_000);
    expect(sizes[1]!).toBeLessThanOrEqual(200_000);
    expect(sizes[2]!).toBeLessThanOrEqual(140_000);
    expect(sizes[1]!).toBeLessThan(sizes[0]!);
    expect(sizes[2]!).toBeLessThan(sizes[1]!);
  });

  it('shrinks 1,000 small blocks × 650 bytes in one message across all 70/50/35% rungs on a 100k window', async () => {
    const reseeds: (readonly CanonicalHistoryMessage[])[] = [];
    const contextWindow = 100_000; // 400,000 bytes -> 280,000 / 200,000 / 140,000
    const blocks = Array.from({ length: 1_000 }, (_, i) => ({
      type: 'text',
      text: `blk-${String(i).padStart(4, '0')}-${'y'.repeat(641)}`,
    }));
    const currentMessages = [
      { role: 'user', content: blocks, timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: '' }], stopReason: 'error', timestamp: 2 },
    ] as unknown as readonly CanonicalHistoryMessage[];

    const recovery = createLlmContextOverflowRecovery({
      sessionId: 's-1000-small-blocks',
      barrier: () => ({
        evaluate: () => {
          throw new Error('unused');
        },
        runBlocking: async () => null,
      }),
      reseed: (messages) => reseeds.push(messages),
      getCurrentMessages: () => currentMessages,
      maxContextTokens: () => contextWindow,
    });

    await expect(
      recovery.recover(async () => {
        throw overflowError();
      }, { error: overflowError() }),
    ).rejects.toThrow('context_length_exceeded');

    expect(reseeds).toHaveLength(3);
    const totalSerializedBytes = (messages: readonly CanonicalHistoryMessage[]) =>
      Buffer.byteLength(JSON.stringify(messages), 'utf8');
    const sizes = reseeds.map(totalSerializedBytes);
    expect(sizes[0]!).toBeLessThanOrEqual(280_100);
    expect(sizes[1]!).toBeLessThanOrEqual(200_100);
    expect(sizes[2]!).toBeLessThanOrEqual(140_100);
    expect(sizes[1]!).toBeLessThan(sizes[0]!);
    expect(sizes[2]!).toBeLessThan(sizes[1]!);
  });

  it('shrinks a 1,000 × 500-byte multi-block user message cleanly <= the 50% rung while preserving non-text blocks', async () => {
    const reseeds: (readonly CanonicalHistoryMessage[])[] = [];
    const blocks = [
      ...Array.from({ length: 1_000 }, (_, i) => ({
        type: 'text',
        text: `blk-${i}-${'m'.repeat(490)}`,
      })),
      { type: 'image', mimeType: 'image/png', data: 'QUFB' },
    ];
    const currentMessages = [
      { role: 'user', content: blocks, timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: '' }], stopReason: 'error', timestamp: 2 },
    ] as unknown as readonly CanonicalHistoryMessage[];

    const recovery = createLlmContextOverflowRecovery({
      sessionId: 's-multiblock',
      barrier: () => ({
        evaluate: () => {
          throw new Error('unused');
        },
        runBlocking: async () => null,
      }),
      reseed: (messages) => reseeds.push(messages),
      getCurrentMessages: () => currentMessages,
      maxContextTokens: () => 200_000,
    });

    await recovery.recover(async () => undefined, { error: overflowError() });

    expect(reseeds).toHaveLength(1);
    const content = Reflect.get(reseeds[0]![0]!, 'content') as Array<{
      type: string;
      text?: string;
      data?: string;
    }>;
    const textBlocks = content.filter((b) => b.type === 'text');
    const imageBlocks = content.filter((b) => b.type === 'image');
    expect(textBlocks).toHaveLength(1);
    expect(Buffer.byteLength(textBlocks[0]!.text!, 'utf8')).toBeLessThanOrEqual(400_000);
    expect(textBlocks[0]!.text).toContain('blk-0-');
    expect(textBlocks[0]!.text).toContain('blk-999-');
    expect(imageBlocks).toEqual([{ type: 'image', mimeType: 'image/png', data: 'QUFB' }]);
  });
});
