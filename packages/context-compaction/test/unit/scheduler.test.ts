/**
 * Scheduler and writer-gate tests: the 75% background / 90% blocking levels,
 * the background job never holding the writer during its summarizer call,
 * and P0–P4 priority ordering of the gate.
 */

import { describe, expect, it } from 'vitest';

import {
  BACKGROUND_COMPACTION_PRIORITY,
  COMPACTION_ENTRY_KIND,
  createBackgroundCompactionScheduler,
  createWriterGate,
  estimateContextTokens,
  projectContext,
} from '../../src/index.js';
import type { LogEntry } from '../../src/index.js';
import { MemoryLog, RecordingSummarizer, assistantMessage, filler, messageEntry, toolResultMessage, userMessage } from './helpers.js';

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Window of ~`tokens` tokens anchored by a usage record. */
function windowAtTokens(tokens: number): LogEntry[] {
  return [
    messageEntry(userMessage('question')),
    messageEntry(assistantMessage(filler(tokens * 4), { totalTokens: tokens })),
  ];
}

function createScheduler(
  entries: LogEntry[],
  summarizer: RecordingSummarizer,
  overrides: {
    tokenBudget?: number;
    byteBudget?: number;
    keepRecentTokens?: number;
    gate?: ReturnType<typeof createWriterGate>;
  } = {},
) {
  const log = new MemoryLog();
  log.entries.push(...entries);
  const scheduler = createBackgroundCompactionScheduler({
    budgets: {
      tokenBudget: overrides.tokenBudget ?? 100_000,
      ...(overrides.byteBudget === undefined ? {} : { byteBudget: overrides.byteBudget }),
    },
    ...(overrides.keepRecentTokens === undefined ? {} : { keepRecentTokens: overrides.keepRecentTokens }),
    session: {
      entries: log.entries,
      append: async (drafts) => {
        await log.append(drafts);
      },
    },
    summarizer: summarizer.call,
    ...(overrides.gate === undefined ? {} : { gate: overrides.gate }),
  });
  return { scheduler, log };
}

describe('writer gate priorities', () => {
  it('propagates explicit manual force without changing ordinary blocking retention', async () => {
    const { scheduler } = createScheduler(
      [messageEntry(userMessage('hi')), messageEntry(assistantMessage('hello'))],
      new RecordingSummarizer('S'),
    );
    expect(await scheduler.runBlocking()).toBeNull();
    expect(await scheduler.runBlocking({ force: true })).not.toBeNull();
  });

  it('grants waiters by priority: P0 before P4, FIFO within a priority', async () => {
    const gate = createWriterGate();
    const order: string[] = [];
    const release = await gate.acquire(2);
    expect(gate.held).toBe(true);

    const p4 = gate.acquire(4).then((r) => {
      order.push('P4');
      return r;
    });
    const p0 = gate.acquire(0).then((r) => {
      order.push('P0');
      return r;
    });
    const p0b = gate.acquire(0).then((r) => {
      order.push('P0b');
      return r;
    });
    await Promise.resolve(); // let the waiters register
    expect(gate.waiting).toEqual([2, 0, 0, 0, 1]);

    release();
    await p0.then((r) => r());
    await p0b.then((r) => r());
    await p4.then((r) => r());
    expect(order).toEqual(['P0', 'P0b', 'P4']);
    expect(gate.held).toBe(false);
  });

  it('withGate releases even when the body throws', async () => {
    const gate = createWriterGate();
    await expect(
      gate.withGate(1, async () => {
        throw new Error('body failed');
      }),
    ).rejects.toThrow('body failed');
    expect(gate.held).toBe(false);
    const release = await gate.acquire(1);
    release();
  });

  it('a double release grants exactly one waiter — mutual exclusion holds', async () => {
    const gate = createWriterGate();
    const release = await gate.acquire(1);
    let granted = 0;
    let w1Release: (() => void) | undefined;
    let w2Release: (() => void) | undefined;
    const w1 = gate.acquire(2).then((r) => {
      granted += 1;
      w1Release = r;
    });
    const w2 = gate.acquire(2).then((r) => {
      granted += 1;
      w2Release = r;
    });
    await Promise.resolve(); // let both waiters register

    release();
    release(); // BUG probe: a second release must be a no-op
    await w1;
    expect(granted).toBe(1); // only ONE waiter entered
    expect(gate.held).toBe(true); // the gate is still held by w1

    w1Release!();
    await w2;
    expect(granted).toBe(2);
    // The second waiter holds the writer until IT releases.
    expect(gate.held).toBe(true);
    w2Release!();
    expect(gate.held).toBe(false);
  });
});

describe('BackgroundCompactionScheduler triggers', () => {
  it('does nothing below the background threshold', () => {
    const summarizer = new RecordingSummarizer('S');
    // Owner canon: the background default is the 50% knob.
    const { scheduler } = createScheduler(windowAtTokens(40_000), summarizer, { tokenBudget: 100_000 });
    const notification = scheduler.notify();
    expect(notification.level).toBe('none');
    expect(notification.started).toBe(false);
    expect(notification.job).toBeNull();
    expect(summarizer.callCount).toBe(0);
  });

  it('starts a background job at 50% (100K window) that the caller may drop', async () => {
    const summarizer = new RecordingSummarizer('S');
    const { scheduler, log } = createScheduler(windowAtTokens(55_000), summarizer, { tokenBudget: 100_000 });
    const notification = scheduler.notify();
    expect(notification.level).toBe('background');
    expect(notification.started).toBe(true);
    // Fire and forget is safe: the job promise never becomes unhandled.
    const outcome = await notification.job;
    expect(outcome).not.toBeNull();
    expect(summarizer.callCount).toBe(1);
    expect(log.entries.at(-1)!.kind).toBe(COMPACTION_ENTRY_KIND);
  });

  it('deduplicates: a second notification joins the in-flight job', async () => {
    const summarizer = new RecordingSummarizer('S');
    const gate = createWriterGate();
    const { scheduler } = createScheduler(windowAtTokens(80_000), summarizer, { tokenBudget: 100_000, gate });

    const release = await gate.acquire(0); // keep the first job from finishing its append
    const first = scheduler.notify();
    expect(first.started).toBe(true);
    const second = scheduler.notify();
    expect(second.started).toBe(false);
    expect(second.job).toBe(first.job);

    release();
    await first.job;
    await second.job;
  });

  it('reports the blocking level at 92% and the caller awaits the job', async () => {
    const summarizer = new RecordingSummarizer('S');
    const { scheduler } = createScheduler(windowAtTokens(93_000), summarizer, { tokenBudget: 100_000 });
    const notification = scheduler.notify();
    expect(notification.level).toBe('blocking');
    const outcome = await notification.job;
    expect(outcome).not.toBeNull();
  });

  it('byte axis alone triggers: huge manifest with tiny token usage', async () => {
    const summarizer = new RecordingSummarizer('S');
    // ~40k tokens across 200 entries (~166KB bytes): the byte budget trips in
    // the 81%..85% background band (1M token window) long before tokens do.
    const bigText = 'x'.repeat(800);
    const entries: LogEntry[] = Array.from({ length: 200 }, (_, i) => messageEntry(userMessage(`${bigText} ${i}`)));
    const { scheduler } = createScheduler(entries, summarizer, { tokenBudget: 1_000_000, byteBudget: 205_000 });
    const notification = scheduler.notify();
    expect(notification.level).toBe('background');
    expect(notification.evaluation.reasons[0]).toMatchObject({ axis: 'bytes' });
    await notification.job;
    expect(summarizer.callCount).toBe(1);
  });

  // Regression (wave-2 review): runBlocking used to await the in-flight
  // background job and then start a SECOND pass — re-summarizing the window
  // the background checkpoint had just cut (a wasted model call on the 90%
  // path). The joined checkpoint itself is the blocking compaction.
  it('runBlocking joins an in-flight background checkpoint without a second pass', async () => {
    const summarizer = new RecordingSummarizer('S');
    let release!: () => void;
    const summarizerGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let summarizerCalls = 0;
    const gated = async (prompt: string): Promise<string> => {
      summarizerCalls += 1;
      await summarizerGate;
      return summarizer.call(prompt);
    };

    const log = new MemoryLog();
    log.entries.push(...windowAtTokens(33_000));
    // 33k of a 40k budget = 82.5%: inside the 77%..92% background band, so the
    // job reaches the summarizer call synchronously within notify().
    const scheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 40_000 },
      session: {
        entries: log.entries,
        append: async (drafts) => {
          await log.append(drafts);
        },
      },
      summarizer: gated,
    });

    // A background job is in flight when the blocking request arrives; the
    // gate makes that deterministic (notify() reaches the summarizer call
    // synchronously).
    const notification = scheduler.notify();
    expect(summarizerCalls).toBe(1);
    const blocking = scheduler.runBlocking();
    release();
    const joined = await blocking;
    const backgroundOutcome = await notification.job;

    expect(joined).not.toBeNull();
    expect(joined).toBe(backgroundOutcome);
    expect(summarizerCalls).toBe(1); // no duplicate pass
    expect(log.entries.filter((entry) => entry.kind === COMPACTION_ENTRY_KIND)).toHaveLength(1);
  });

  // Live on 2026-11-29: a 1.2 MB message above the background line, its
  // summary in flight, then a 500 KB message that crosses the blocking line.
  // The joined cut was planned without the new message and keeps the 1.2 MB
  // one. Installed, it left the window at the blocking line (425 243 of 512
  // 000), and on the durable log a second cut inside that kept tail cannot be
  // expressed (local-runtime-v2 `history-event-log.ts`, `resolveSegmentRange`).
  it('declines a joined background cut that a later message made too shallow, and cuts once over the current log', async () => {
    const summarizer = new RecordingSummarizer('S');
    let release!: () => void;
    const summarizerGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gated = async (prompt: string): Promise<string> => {
      await summarizerGate;
      return summarizer.call(prompt);
    };
    const log = new MemoryLog();
    log.entries.push(
      messageEntry(userMessage('question')),
      messageEntry(assistantMessage(filler(220_000), { totalTokens: 55_000 })),
    );
    const scheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 100_000 },
      session: {
        entries: log.entries,
        append: async (drafts) => {
          await log.append(drafts);
        },
      },
      summarizer: gated,
    });

    // 55k anchored of a 100k budget: the background line (50%..65%). The job
    // reaches the summarizer; its cut keeps the 55k answer.
    expect(scheduler.notify().level).toBe('background');
    // The message that crosses the blocking line lands while the summary is
    // in flight.
    const crossing = messageEntry(userMessage(filler(160_000)));
    log.entries.push(crossing);
    expect(scheduler.evaluate().level).toBe('blocking');

    const blocking = scheduler.runBlocking();
    release();
    const outcome = await blocking;

    expect(outcome).not.toBeNull();
    expect(summarizer.callCount).toBe(2); // the declined cut, then the admission's own
    const checkpoints = log.entries.filter((entry) => entry.kind === COMPACTION_ENTRY_KIND);
    expect(checkpoints).toHaveLength(1);
    expect((checkpoints[0]!.payload as { firstKeptEntryId: string }).firstKeptEntryId).toBe(crossing.id);
    expect(scheduler.evaluate().level).toBe('none');
    // A declined cut is not a failure: nothing is counted.
    expect(scheduler.failureStatus()).toEqual({ breakerOpen: false, consecutiveFailures: 0 });
  });

  it('declines a held summary the same way when the admission adopts it itself', async () => {
    const log = new MemoryLog();
    log.entries.push(
      messageEntry(userMessage('question')),
      messageEntry(assistantMessage(filler(220_000), { totalTokens: 55_000 })),
    );
    const summarizer = new RecordingSummarizer('HELD SUMMARY', 'FRESH SUMMARY');
    let stored: import('../../src/index.js').ReadyCompaction | undefined;
    const readyStore = {
      load: async () => stored,
      save: async (candidate: import('../../src/index.js').ReadyCompaction) => { stored = structuredClone(candidate); },
      clear: async () => { stored = undefined; },
    };
    const scheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 100_000 },
      session: { entries: log.entries, append: (drafts) => log.append(drafts) },
      summarizer: summarizer.call,
      readyStore,
    });
    // The background crossing prepares and holds a summary.
    expect(scheduler.notify().level).toBe('background');
    await scheduler.whenIdle();
    expect(stored).toBeDefined();
    expect(summarizer.callCount).toBe(1);

    const crossing = messageEntry(userMessage(filler(160_000)));
    log.entries.push(crossing);
    expect(scheduler.evaluate().level).toBe('blocking');
    // Nothing is in flight: the admission starts the job that adopts the held
    // summary, and must still end with a cut over the current log.
    const installed = await scheduler.runBlocking();

    expect(installed).not.toBeNull();
    expect(installed!.summary).toContain('FRESH SUMMARY');
    expect(summarizer.callCount).toBe(2);
    expect(stored).toBeUndefined();
    const checkpoints = log.entries.filter((entry) => entry.kind === COMPACTION_ENTRY_KIND);
    expect(checkpoints).toHaveLength(1);
    expect((checkpoints[0]!.payload as { firstKeptEntryId: string }).firstKeptEntryId).toBe(crossing.id);
    expect(scheduler.evaluate().level).toBe('none');
  });

  it('runBlocking compacts immediately regardless of the triggers', async () => {
    const summarizer = new RecordingSummarizer('S');
    // 30k anchored tokens: below every trigger, big enough to summarize.
    const { scheduler, log } = createScheduler(windowAtTokens(30_000), summarizer, { tokenBudget: 100_000 });
    const outcome = await scheduler.runBlocking();
    expect(outcome).not.toBeNull();
    expect(summarizer.callCount).toBe(1);
    expect(log.entries.at(-1)!.kind).toBe(COMPACTION_ENTRY_KIND);
  });

  it('resolves the job with null when the projected window has nothing to summarize', async () => {
    const summarizer = new RecordingSummarizer('S');
    // 55% trigger from the anchor (100K window -> 53%..65% bg band), with an
    // explicit kept tail that covers the entire tiny window: nothing to
    // summarize, so the job resolves null instead of writing an empty checkpoint.
    const entries: LogEntry[] = [
      messageEntry(userMessage('tiny')),
      messageEntry(assistantMessage('x', { totalTokens: 55_000 })),
    ];
    const { scheduler } = createScheduler(entries, summarizer, {
      tokenBudget: 100_000,
      keepRecentTokens: 20_000,
    });
    const notification = scheduler.notify();
    expect(notification.level).toBe('background');
    const outcome = await notification.job;
    expect(outcome).toBeNull();
    expect(summarizer.callCount).toBe(0);
  });

  it('a background crossing whose only large message lies inside the kept tail asks nothing of the summarizer, on every later crossing', async () => {
    // Live on 2026-11-28 (turn A): a 500 KB prompt on a 200 000-token
    // window. Two background cycles started (`compaction cycle start
    // entries=2`, then `entries=3`) and no summary was requested, stored or
    // refused. The cut keeps the 20 000 most recent tokens; the prompt is
    // that tail, so nothing older remains to summarize. Each later crossing
    // costs a local cycle over the window and no provider request.
    const log = new MemoryLog();
    log.entries.push(messageEntry(userMessage(filler(480_000))));
    const summarizer = new RecordingSummarizer('S');
    let stored: import('../../src/index.js').ReadyCompaction | undefined;
    const scheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 200_000 },
      keepRecentTokens: 20_000,
      session: {
        entries: log.entries,
        append: async (drafts) => {
          await log.append(drafts);
        },
      },
      summarizer: summarizer.call,
      readyStore: {
        load: async () => stored,
        save: async (candidate: import('../../src/index.js').ReadyCompaction) => { stored = candidate; },
        clear: async () => { stored = undefined; },
      },
    });

    const first = scheduler.notify();
    expect(first.level).toBe('background');
    expect(first.started).toBe(true);
    expect(await first.job).toBeNull();

    log.entries.push(messageEntry(assistantMessage('an answer to the prompt')));
    const second = scheduler.notify();
    expect(second.level).toBe('background');
    expect(second.started).toBe(true);
    expect(await second.job).toBeNull();

    expect(summarizer.callCount).toBe(0);
    expect(stored).toBeUndefined();
    // Nothing failed either: no failure is counted and no backoff is set.
    expect(scheduler.failureStatus()).toEqual({ breakerOpen: false, consecutiveFailures: 0 });
  });
});

describe('BackgroundCompactionScheduler writer discipline', () => {
  it('never holds the writer during the summarizer call; urgent commits sail through', async () => {
    const summarizer = new RecordingSummarizer('S');
    const gate = createWriterGate();

    const summarizerStarted = deferred();
    const finishSummarizer = deferred();
    let gateHeldDuringSummarize: boolean | undefined;
    const slowSummarizer = async (prompt: string): Promise<string> => {
      gateHeldDuringSummarize = gate.held; // MUST be false: no writer held while summarizing
      summarizerStarted.resolve();
      await finishSummarizer.promise;
      return summarizer.call(prompt);
    };

    const log = new MemoryLog();
    log.entries.push(...windowAtTokens(55_000));
    const scheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 100_000 },
      session: {
        entries: log.entries,
        append: async (drafts) => {
          await log.append(drafts);
        },
      },
      summarizer: slowSummarizer,
      gate,
    });

    const notification = scheduler.notify();
    expect(notification.level).toBe('background');

    // While the summarizer runs, the writer is free and an urgent commit lands.
    await summarizerStarted.promise;
    expect(gateHeldDuringSummarize).toBe(false);
    await gate.withGate(0, async () => {
      log.entries.push(messageEntry(userMessage('urgent commit')));
    });

    // Let the job finish: append takes the gate itself and completes after.
    finishSummarizer.resolve();
    const outcome = await notification.job;
    expect(outcome).not.toBeNull();
    expect(log.entries.at(-1)!.kind).toBe(COMPACTION_ENTRY_KIND);
    expect(gate.held).toBe(false);
  });

  it('an urgent waiter queued while the background append holds the gate goes first on release', async () => {
    const gate = createWriterGate();
    const order: string[] = [];
    let urgent: Promise<void>;
    let anotherBackground: Promise<void>;
    // The background append holds the gate while the urgent commit and a
    // second background append queue up; on release, P0 must go before P4.
    await gate.withGate(BACKGROUND_COMPACTION_PRIORITY, async () => {
      urgent = gate.withGate(0, async () => {
        order.push('urgent');
      });
      anotherBackground = gate.withGate(4, async () => {
        order.push('background-late');
      });
      order.push('background-append');
    });
    await urgent!;
    await anotherBackground!;
    expect(order).toEqual(['background-append', 'urgent', 'background-late']);
  });

  it('usage() reflects the projected window, not the raw log size', () => {
    const summarizer = new RecordingSummarizer('S');
    const entries = windowAtTokens(80_000);
    const { scheduler } = createScheduler(entries, summarizer, { tokenBudget: 100_000 });
    const usage = scheduler.usage();
    const projected = projectContext(entries);
    expect(usage.tokens).toBe(estimateContextTokens(projected.messages).tokens);
    expect(usage.tokens).toBe(80_000);
  });

  it('after a checkpoint the stale usage anchor does not re-fire the triggers', async () => {
    const summarizer = new RecordingSummarizer('S');
    // Anchor says 92k while the post-checkpoint window is ~8.8k tokens (one
    // unsplittable trailing tool result): the review probe showed the stale
    // anchor keeping the scheduler at ~100k of a 12k budget forever.
    const entries: LogEntry[] = [
      messageEntry(userMessage(filler(16_000))), // 4000 tokens
      messageEntry(assistantMessage('a0')),
      messageEntry(userMessage('q')),
      messageEntry(assistantMessage('running', { totalTokens: 92_000 })),
      messageEntry(toolResultMessage(filler(35_200), 'c1')), // 8800 tokens, never a cut point
    ];
    const { scheduler, log } = createScheduler(entries, summarizer, { tokenBudget: 12_000 });
    expect(scheduler.usage().tokens).toBe(100_800); // stale-anchor driven before compaction

    await scheduler.runBlocking();
    expect(log.entries.at(-1)!.kind).toBe(COMPACTION_ENTRY_KIND);

    const usageAfter = scheduler.usage();
    expect(usageAfter.tokens).toBeLessThan(10_000); // honest window, no stale anchor
    // Wave 3 (canon §2.7): the triggers went quiet about the STALE anchor —
    // any level now fires from the honest post-cut window only (below 65%
    // the level is `none`; above it the crossing's usage is the small number).
    const evaluation = scheduler.evaluate();
    if (evaluation.level !== 'none') {
      for (const reason of evaluation.reasons) {
        if (reason.axis === 'tokens') expect(reason.usage).toBeLessThan(10_000);
      }
    }
  });
});

describe('durable ready summary', () => {
  it('holds the paid result, survives scheduler restart and preserves new tail without another model call', async () => {
    const log = new MemoryLog();
    log.entries.push(...windowAtTokens(55_000));
    const summarizer = new RecordingSummarizer('READY SUMMARY');
    const stages: string[] = [];
    const bufferEvents: import('../../src/index.js').CompactionBufferState[] = [];
    let stored: import('../../src/index.js').ReadyCompaction | undefined;
    const readyStore = {
      load: async () => stored,
      save: async (candidate: import('../../src/index.js').ReadyCompaction) => { stored = structuredClone(candidate); },
      clear: async () => { stored = undefined; },
    };
    const make = () => createBackgroundCompactionScheduler({
      session: { entries: log.entries, append: (drafts) => log.append(drafts) },
      budgets: { tokenBudget: 100_000 }, summarizer: summarizer.call, readyStore,
      onProgress: (stage) => stages.push(stage),
      onBufferChanged: (state) => bufferEvents.push(state),
    });
    const scheduler = make();
    expect(scheduler.notify().level).toBe('background');
    await scheduler.whenIdle();
    expect(stored).toBeDefined();
    expect(stages).toEqual(['preparing']);
    expect(bufferEvents.map((e) => e.status)).toEqual(['preparing', 'ready']);
    expect(bufferEvents[1]?.tokensBefore).toBeGreaterThan(0);
    expect(typeof bufferEvents[1]?.steps).toBe('number');
    expect(log.entries.some((entry) => entry.kind === COMPACTION_ENTRY_KIND)).toBe(false);
    const calls = summarizer.callCount;
    expect(scheduler.notify().skippedReason).toBe('summary-ready');
    log.entries.push(messageEntry(userMessage('NEW OWNER TAIL')));
    const restarted = make();
    const installed = await restarted.runBlocking();
    expect(installed?.summary).toContain('READY SUMMARY');
    expect(summarizer.callCount).toBe(calls);
    expect(stored).toBeUndefined();
    expect(stages).toEqual(['preparing', 'installed']);
    expect(bufferEvents.at(-1)).toEqual({ status: 'idle' });
    expect(JSON.stringify(projectContext(log.entries))).toContain('NEW OWNER TAIL');
  });

  it('discards a ready candidate after a source replacement and replans', async () => {
    const log = new MemoryLog(); log.entries.push(...windowAtTokens(55_000));
    const summarizer = new RecordingSummarizer('READY SUMMARY');
    let stored: import('../../src/index.js').ReadyCompaction | undefined;
    const readyStore = { load: async () => stored, save: async (value: import('../../src/index.js').ReadyCompaction) => { stored = value; }, clear: async () => { stored = undefined; } };
    const make = () => createBackgroundCompactionScheduler({ session: { entries: log.entries, append: (drafts) => log.append(drafts) }, budgets: { tokenBudget: 100_000 }, summarizer: summarizer.call, readyStore });
    const first = make(); first.notify(); await first.whenIdle();
    const calls = summarizer.callCount;
    log.entries[0] = messageEntry(userMessage('REPAIRED INPUT'));
    await make().runBlocking();
    expect(summarizer.callCount).toBeGreaterThan(calls);
    expect(stored).toBeUndefined();
  });
});

// A stop (Esc, a cancelled `/compact`) reaches the admission through its
// signal. The barrier that waits on `runBlocking` returns at once; what the
// scheduler owes is that the stop goes no further than the admission's own
// job. Live on 2026-11-29, a manual `/compact` stopped while it had joined a
// background job: the job's paid summary was thrown away (`Compaction install
// cancelled`) and a second summary request was made after the stop.
describe('a stopped admission and the job it joined', () => {
  type Ready = import('../../src/index.js').ReadyCompaction;

  function memoryStore() {
    let stored: Ready | undefined;
    return {
      store: {
        load: async () => stored,
        save: async (candidate: Ready) => { stored = structuredClone(candidate); },
        clear: async () => { stored = undefined; },
      },
      get stored() { return stored; },
    };
  }

  const checkpointsOf = (log: MemoryLog) => log.entries.filter((entry) => entry.kind === COMPACTION_ENTRY_KIND);

  it('starts no job once the job it joined fails under the stop', async () => {
    const log = new MemoryLog();
    log.entries.push(...windowAtTokens(80_000));
    const calls: string[] = [];
    const admission = new AbortController();
    // The joined job's request is abandoned when the admission's signal
    // fires: the transport of the product carries that signal.
    const summarizer = async (prompt: string): Promise<string> => {
      calls.push(prompt);
      await new Promise<void>((_resolve, reject) => {
        admission.signal.addEventListener('abort', () => reject(admission.signal.reason), { once: true });
      });
      return 'S';
    };
    const scheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 100_000 },
      session: { entries: log.entries, append: async (drafts) => { await log.append(drafts); } },
      summarizer,
    });
    scheduler.notify(); // the background job, its request in flight

    const blocking = scheduler.runBlocking({ signal: admission.signal }); // joins it
    admission.abort(new DOMException('Compaction admission cancelled', 'AbortError'));
    await expect(blocking).rejects.toMatchObject({ name: 'AbortError' });
    await scheduler.whenIdle();

    expect(calls, 'no summary request is made for a stopped admission').toHaveLength(1);
    expect(checkpointsOf(log)).toHaveLength(0);
  });

  it('does not cancel the install of the blocking job a manual admission had joined', async () => {
    const log = new MemoryLog();
    log.entries.push(...windowAtTokens(93_000));
    let release!: () => void;
    const summarizerGate = new Promise<void>((resolve) => { release = resolve; });
    const summarizer = new RecordingSummarizer('S');
    const slow = async (prompt: string): Promise<string> => {
      await summarizerGate;
      return summarizer.call(prompt);
    };
    const scheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 100_000 },
      session: { entries: log.entries, append: async (drafts) => { await log.append(drafts); } },
      summarizer: slow,
    });
    scheduler.notify(); // the blocking level: a job in flight that will install
    const admission = new AbortController();
    const manual = scheduler.runBlocking({ force: true, signal: admission.signal }); // joins it
    await Promise.resolve(); // the admission reaches the join

    admission.abort('compaction_cancel');
    release();

    expect(await manual, 'the joined job records its checkpoint').not.toBeNull();
    expect(checkpointsOf(log)).toHaveLength(1);
    expect(summarizer.callCount, 'no request is made after the stop').toBe(1);
  });

  it('gives the background job a manual admission had joined back its hold', async () => {
    const log = new MemoryLog();
    log.entries.push(...windowAtTokens(55_000));
    const ready = memoryStore();
    let release!: () => void;
    const summarizerGate = new Promise<void>((resolve) => { release = resolve; });
    const summarizer = new RecordingSummarizer('HELD SUMMARY');
    const slow = async (prompt: string): Promise<string> => {
      await summarizerGate;
      return summarizer.call(prompt);
    };
    const scheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 100_000 },
      session: { entries: log.entries, append: async (drafts) => { await log.append(drafts); } },
      summarizer: slow,
      readyStore: ready.store,
    });
    scheduler.notify(); // the background job, its request in flight
    const admission = new AbortController();
    const manual = scheduler.runBlocking({ force: true, signal: admission.signal }); // joins and promotes it
    await Promise.resolve();

    admission.abort('compaction_cancel');
    release();

    await expect(manual, 'the stopped admission starts nothing after the join').rejects.toMatchObject({ name: 'AbortError' });
    await scheduler.whenIdle();
    expect(ready.stored, 'the job finishes and holds its summary').toMatchObject({
      version: 1,
      outcome: { summary: expect.stringContaining('HELD SUMMARY') },
    });
    expect(checkpointsOf(log)).toHaveLength(0);
    expect(summarizer.callCount).toBe(1);
  });

  it('an unstopped manual admission still takes the joined job that installs', async () => {
    // Without the stop nothing changes: the manual admission promotes the
    // job it joins and takes its checkpoint.
    const log = new MemoryLog();
    log.entries.push(...windowAtTokens(80_000));
    const ready = memoryStore();
    const summarizer = new RecordingSummarizer('JOINED');
    const scheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 100_000 },
      session: { entries: log.entries, append: async (drafts) => { await log.append(drafts); } },
      summarizer: summarizer.call,
      readyStore: ready.store,
    });
    scheduler.notify();
    const admission = new AbortController();
    const started: number[] = [];
    const manual = scheduler.runBlocking({ force: true, signal: admission.signal, onJobStart: () => { started.push(Date.now()); } });

    expect((await manual)?.summary).toContain('JOINED');
    expect(checkpointsOf(log)).toHaveLength(1);
    expect(ready.stored).toBeUndefined();
    expect(summarizer.callCount).toBe(1);
    expect(started, 'a joined job is not the admission\'s own').toHaveLength(0);
  });

  it('tells a manual admission when its own job starts', async () => {
    const summarizer = new RecordingSummarizer('S');
    const { scheduler, log } = createScheduler(windowAtTokens(30_000), summarizer, { tokenBudget: 100_000 });
    const started: number[] = [];
    const outcome = await scheduler.runBlocking({ force: true, onJobStart: () => { started.push(1); } });
    expect(outcome).not.toBeNull();
    expect(started).toHaveLength(1);
    expect(log.entries.at(-1)!.kind).toBe(COMPACTION_ENTRY_KIND);
  });
});

describe('tail-share guard and strict progressive recovery passes', () => {
  it('declines a held ready summary whose appended tail exceeds 40% of the blocking budget', async () => {
    const log = new MemoryLog();
    // 400K window: background at 75% (300K), blocking at 85% (340K), 40% tail cap = 136K.
    log.entries.push(
      messageEntry(userMessage('initial request')),
      messageEntry(assistantMessage(filler(1_220_000), { totalTokens: 305_000 })),
    );
    const summarizer = new RecordingSummarizer('PRE_BURST_SUMMARY', 'POST_BURST_SUMMARY');
    let stored: import('../../src/index.js').ReadyCompaction | undefined;
    const scheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 400_000 },
      session: { entries: log.entries, append: (drafts) => log.append(drafts) },
      summarizer: summarizer.call,
      readyStore: {
        load: async () => stored,
        save: async (candidate) => { stored = structuredClone(candidate); },
        clear: async () => { stored = undefined; },
      },
    });

    expect(scheduler.notify().level).toBe('background');
    await scheduler.whenIdle();
    expect(stored).toBeDefined();
    expect(summarizer.callCount).toBe(1);

    // Burst of ~160K tokens (> 40% of 368K blocking target) arrives after the ready snapshot.
    const burst = messageEntry(userMessage(filler(640_000)));
    log.entries.push(burst);
    const installed = await scheduler.runBlocking();
    expect(installed?.summary).toContain('POST_BURST_SUMMARY');
    expect(summarizer.callCount).toBe(2);
    expect(stored).toBeUndefined();
  });

  it('strict keepRecentTokens=0 pass discards a held ready summary and compacts up to the latest message', async () => {
    const log = new MemoryLog();
    const older = messageEntry(userMessage(filler(40_000)));
    const olderAnswer = messageEntry(assistantMessage(filler(180_000), { totalTokens: 55_000 }));
    const middle = messageEntry(userMessage(filler(32_000)));
    const middleAnswer = messageEntry(assistantMessage(filler(32_000)));
    const latest = messageEntry(userMessage('final question'));
    log.entries.push(older, olderAnswer);

    const summarizer = new RecordingSummarizer('READY_SUMMARY', 'TIGHT_SUMMARY');
    let stored: import('../../src/index.js').ReadyCompaction | undefined;
    const scheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 100_000 },
      session: { entries: log.entries, append: (drafts) => log.append(drafts) },
      summarizer: summarizer.call,
      readyStore: {
        load: async () => stored,
        save: async (candidate) => { stored = structuredClone(candidate); },
        clear: async () => { stored = undefined; },
      },
    });
    scheduler.notify();
    await scheduler.whenIdle();
    expect(stored).toBeDefined();

    log.entries.push(middle, middleAnswer, latest);
    const outcome = await scheduler.runBlocking({ force: true, keepRecentTokens: 0 });
    expect(outcome?.summary).toContain('TIGHT_SUMMARY');
    expect(outcome?.firstKeptEntryId).toBe(latest.id);
    expect(stored).toBeUndefined();
  });

  it('falls back to deterministic summary when summarizer overflows during recovery compaction', async () => {
    const log = new MemoryLog();
    log.entries.push(
      messageEntry(userMessage(filler(40_000))),
      messageEntry(assistantMessage(filler(40_000))),
      messageEntry(userMessage('keep me')),
    );
    let deterministicCalls = 0;
    const scheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 100_000 },
      session: { entries: log.entries, append: (drafts) => log.append(drafts) },
      summarizer: async () => {
        throw new Error('context_length_exceeded: prompt is too long');
      },
      deterministicSummary: () => {
        deterministicCalls += 1;
        return 'DETERMINISTIC RECOVERY SUMMARY';
      },
    });

    const outcome = await scheduler.runBlocking({
      force: true,
      keepRecentTokens: 0,
      fallbackToDeterministicOnOverflow: true,
    });
    expect(deterministicCalls).toBe(1);
    expect(outcome?.deterministic).toBe(true);
    expect(outcome?.summary).toContain('DETERMINISTIC RECOVERY SUMMARY');
  });

  it('applies dynamic resolveThresholds changes mid-session on evaluate, measure, and notify', async () => {
    const log = new MemoryLog();
    log.entries.push(
      messageEntry(userMessage(filler(40_000))),
      messageEntry(assistantMessage(filler(240_000), { totalTokens: 60_000 })),
    );
    let dynamic: { backgroundThresholdRatio?: number; blockingThresholdRatio?: number } | undefined = {
      backgroundThresholdRatio: 0.8,
      blockingThresholdRatio: 0.94,
    };
    const summarizer = new RecordingSummarizer('DYNAMIC_SUMMARY');
    const scheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 100_000 },
      session: { entries: log.entries, append: (drafts) => log.append(drafts) },
      summarizer: summarizer.call,
      resolveThresholds: () => dynamic,
    });

    expect(scheduler.evaluate().level).toBe('none');
    expect(scheduler.measure().backgroundThresholdRatio).toBe(0.8);
    expect(scheduler.measure().blockingThresholdRatio).toBe(0.94);

    // Lower thresholds dynamically mid-session -> 60K/100K now crosses background (50%) immediately.
    dynamic = { backgroundThresholdRatio: 0.5, blockingThresholdRatio: 0.85 };
    expect(scheduler.measure().backgroundThresholdRatio).toBe(0.5);
    expect(scheduler.measure().blockingThresholdRatio).toBe(0.85);
    const notification = scheduler.notify();
    expect(notification.level).toBe('background');
    expect(notification.started).toBe(true);
    await scheduler.whenIdle();
    expect(summarizer.callCount).toBe(1);

    // Clearing dynamic override restores the scheduler's default adaptive thresholds.
    dynamic = undefined;
    expect(scheduler.measure().backgroundThresholdRatio).toBeCloseTo(0.53, 2);
    expect(scheduler.measure().blockingThresholdRatio).toBeCloseTo(0.65, 2);
  });

  it('applies dynamic resolveCompactionPolicy changes mid-session (keepRecentTokens & retainUserMessages)', async () => {
    const log = new MemoryLog();
    log.entries.push(
      messageEntry(userMessage('Initial strict requirement: never drop this line.')),
      messageEntry(assistantMessage(filler(80_000))),
      messageEntry(userMessage('Second turn prompt to test verbatim retention.')),
      messageEntry(assistantMessage(filler(80_000), { totalTokens: 60_000 })),
    );
    let policy: { keepRecentTokens?: number; retainUserMessages?: boolean } | undefined = {
      keepRecentTokens: 4_000,
      retainUserMessages: false,
    };
    const summarizer = new RecordingSummarizer('POLICY_SUMMARY');
    const scheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 100_000 },
      session: { entries: log.entries, append: (drafts) => log.append(drafts) },
      summarizer: summarizer.call,
      resolveCompactionPolicy: () => policy,
    });

    const first = await scheduler.runBlocking({ force: true });
    expect(first).not.toBeNull();
    expect(first?.retainedUserMessages).toBeUndefined();

    // Flip retainUserMessages back ON mid-session and add new user message -> retained on next pass.
    policy = { keepRecentTokens: 4_000, retainUserMessages: true };
    log.entries.push(
      messageEntry(userMessage('Third requirement MUST be preserved verbatim.')),
      messageEntry(assistantMessage(filler(80_000))),
      messageEntry(userMessage('Tail prompt')),
      messageEntry(assistantMessage(filler(40_000), { totalTokens: 70_000 })),
    );
    const second = await scheduler.runBlocking({ force: true });
    expect(second).not.toBeNull();
    expect(second?.retainedUserMessages?.tail.join('\n')).toContain(
      'Third requirement MUST be preserved verbatim.',
    );
  });

  it('uses pure percentage runway for blocking/manual cuts and 0 for background cuts without double-counting or overriding explicit keepRecentTokens', async () => {
    const build400kLog = (): MemoryLog => {
      const log = new MemoryLog();
      // 17 turns × 20K tokens = 340K tokens (85% of 400K).
      for (let i = 0; i < 17; i += 1) {
        log.entries.push(
          messageEntry(userMessage(`Turn ${String(i)} question`)),
          messageEntry(assistantMessage(`turn-${String(i)}:${filler(80_000)}`)),
        );
      }
      return log;
    };

    // Default threshold-driven blocking (on-swap) auto-compaction at 85% with bg=75%
    // keeps ~40K (pure 10% runway, zero legacy +20K), stopping at turn 15's assistant message.
    const blockingLog = build400kLog();
    const blockingScheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 400_000, backgroundThresholdRatio: 0.75, blockingThresholdRatio: 0.85 },
      session: { entries: blockingLog.entries, append: (drafts) => blockingLog.append(drafts) },
      summarizer: new RecordingSummarizer('BLOCKING_RUNWAY').call,
    });
    const blockingOutcome = await blockingScheduler.runBlocking();
    expect(blockingOutcome).not.toBeNull();
    const blockingFirstKept = blockingLog.entries.findIndex((e) => e.id === blockingOutcome!.firstKeptEntryId);
    const blockingKeptCount = blockingLog.entries.length - 1 - blockingFirstKept; // exclude appended checkpoint
    expect(blockingKeptCount).toBe(3); // 2 assistant messages + 1 intervening user message (~40K tokens)

    // Default threshold-driven background pre-compaction at 75% (300K = 15 turns)
    // summarizes up to the newest valid cut point (keepRecentTokens = 0).
    const bgLog = new MemoryLog();
    for (let i = 0; i < 15; i += 1) {
      bgLog.entries.push(
        messageEntry(userMessage(`Turn ${String(i)} question`)),
        messageEntry(assistantMessage(`turn-${String(i)}:${filler(80_000)}`)),
      );
    }
    const bgScheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 400_000, backgroundThresholdRatio: 0.75, blockingThresholdRatio: 0.85 },
      session: { entries: bgLog.entries, append: (drafts) => bgLog.append(drafts) },
      summarizer: new RecordingSummarizer('BG_ZERO_TAIL').call,
    });
    const bgNotification = bgScheduler.notify();
    expect(bgNotification.level).toBe('background');
    const bgOutcome = await bgNotification.job;
    expect(bgOutcome).not.toBeNull();
    const bgFirstKept = bgLog.entries.findIndex((e) => e.id === bgOutcome!.firstKeptEntryId);
    const bgKeptCount = bgLog.entries.length - 1 - bgFirstKept;
    expect(bgKeptCount).toBe(1); // newest valid cut point only (zero legacy +20K behind bg%)

    // Overflow recovery (`keepRecentTokens: 0`) stays strictly 0 (keeps only the last message).
    const recoveryLog = build400kLog();
    const recoveryScheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 400_000, backgroundThresholdRatio: 0.75, blockingThresholdRatio: 0.85 },
      session: { entries: recoveryLog.entries, append: (drafts) => recoveryLog.append(drafts) },
      summarizer: new RecordingSummarizer('RECOVERY_ZERO').call,
    });
    const recoveryOutcome = await recoveryScheduler.runBlocking({ force: true, keepRecentTokens: 0 });
    expect(recoveryOutcome).not.toBeNull();
    const recoveryFirstKept = recoveryLog.entries.findIndex((e) => e.id === recoveryOutcome!.firstKeptEntryId);
    expect(recoveryLog.entries.length - 1 - recoveryFirstKept).toBe(1);

    // Explicit `runOptions.keepRecentTokens` on blocking pass is honored directly without adding runway.
    const explicitLog = build400kLog();
    const explicitScheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 400_000, backgroundThresholdRatio: 0.75, blockingThresholdRatio: 0.85 },
      session: { entries: explicitLog.entries, append: (drafts) => explicitLog.append(drafts) },
      summarizer: new RecordingSummarizer('EXPLICIT_KEEP').call,
    });
    const explicitOutcome = await explicitScheduler.runBlocking({ keepRecentTokens: 20_000 });
    expect(explicitOutcome).not.toBeNull();
    const explicitFirstKept = explicitLog.entries.findIndex((e) => e.id === explicitOutcome!.firstKeptEntryId);
    expect(explicitLog.entries.length - 1 - explicitFirstKept).toBe(1); // exact 20K, not 40K

    // Explicit `policy.keepRecentTokens` (constructor option) is honored directly without adding runway.
    const policyLog = build400kLog();
    const policyScheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 400_000, backgroundThresholdRatio: 0.75, blockingThresholdRatio: 0.85 },
      keepRecentTokens: 20_000,
      session: { entries: policyLog.entries, append: (drafts) => policyLog.append(drafts) },
      summarizer: new RecordingSummarizer('POLICY_KEEP').call,
    });
    const policyOutcome = await policyScheduler.runBlocking();
    expect(policyOutcome).not.toBeNull();
    const policyFirstKept = policyLog.entries.findIndex((e) => e.id === policyOutcome!.firstKeptEntryId);
    expect(policyLog.entries.length - 1 - policyFirstKept).toBe(1); // exact 20K, not 40K
  });

  it('snaps background keepRecentTokens=0 cuts back to turn start for small trailing turns, but splits large turns and never snaps to start', async () => {
    // 1. Small completed trailing turn (<= min(8K, 25% of 40K = 10K) = 8K): snaps cleanly to user_N.
    const smallTailLog = new MemoryLog();
    const priorUser = messageEntry(userMessage(`earlier ${filler(40_000)}`));
    const priorAnswer = messageEntry(assistantMessage(`earlier answer ${filler(1_160_000)}`));
    const trailingUser = messageEntry(userMessage('quick follow-up'));
    const trailingAnswer = messageEntry(assistantMessage('short reply', { totalTokens: 305_000 }));
    smallTailLog.entries.push(priorUser, priorAnswer, trailingUser, trailingAnswer);
    const smallSummarizer = new RecordingSummarizer('SINGLE_CALL');
    const smallScheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 400_000, backgroundThresholdRatio: 0.75, blockingThresholdRatio: 0.85 },
      session: { entries: smallTailLog.entries, append: (drafts) => smallTailLog.append(drafts) },
      summarizer: smallSummarizer.call,
    });
    const smallNotify = smallScheduler.notify();
    expect(smallNotify.level).toBe('background');
    const smallOutcome = await smallNotify.job;
    expect(smallOutcome).not.toBeNull();
    expect(smallOutcome!.isSplitTurn).toBe(false);
    expect(smallOutcome!.firstKeptEntryId).toBe(trailingUser.id);
    expect(smallSummarizer.callCount).toBe(1);

    // 2. Large trailing turn (> 8K): does NOT snap back; cuts at 0 so the giant turn gets summarized.
    const largeTailLog = new MemoryLog();
    const largePriorUser = messageEntry(userMessage('initial prompt'));
    const largePriorAnswer = messageEntry(assistantMessage('initial reply'));
    const largeTrailingUser = messageEntry(userMessage(`huge prompt ${filler(40_000)}`)); // ~10K tokens > 8K cap
    const largeTrailingAnswer = messageEntry(assistantMessage('short reply', { totalTokens: 305_000 }));
    largeTailLog.entries.push(largePriorUser, largePriorAnswer, largeTrailingUser, largeTrailingAnswer);
    const largeSummarizer = new RecordingSummarizer('HISTORY_PART', 'PREFIX_PART');
    const largeScheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 400_000, backgroundThresholdRatio: 0.75, blockingThresholdRatio: 0.85 },
      session: { entries: largeTailLog.entries, append: (drafts) => largeTailLog.append(drafts) },
      summarizer: largeSummarizer.call,
    });
    const largeNotify = largeScheduler.notify();
    expect(largeNotify.level).toBe('background');
    const largeOutcome = await largeNotify.job;
    expect(largeOutcome).not.toBeNull();
    expect(largeOutcome!.isSplitTurn).toBe(true);
    expect(largeOutcome!.firstKeptEntryId).toBe(largeTrailingAnswer.id);
    expect(largeSummarizer.callCount).toBe(2);

    // 3. Single-turn session (turnStartIndex === start): does NOT snap back to start (would skip empty history).
    const singleTurnLog = new MemoryLog();
    const onlyUser = messageEntry(userMessage('only user message'));
    const onlyAnswer = messageEntry(assistantMessage('only reply', { totalTokens: 305_000 }));
    singleTurnLog.entries.push(onlyUser, onlyAnswer);
    const singleSummarizer = new RecordingSummarizer('TURN_ONLY');
    const singleScheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 400_000, backgroundThresholdRatio: 0.75, blockingThresholdRatio: 0.85 },
      session: { entries: singleTurnLog.entries, append: (drafts) => singleTurnLog.append(drafts) },
      summarizer: singleSummarizer.call,
    });
    const singleNotify = singleScheduler.notify();
    expect(singleNotify.level).toBe('background');
    const singleOutcome = await singleNotify.job;
    expect(singleOutcome).not.toBeNull();
    expect(singleOutcome!.isSplitTurn).toBe(true);
    expect(singleOutcome!.firstKeptEntryId).toBe(onlyAnswer.id);
    expect(singleSummarizer.callCount).toBe(1);
  });

  it('compacts small windows cleanly instead of falling back to 20K when blockingRatio <= backgroundRatio', async () => {
    const log = new MemoryLog();
    const u1 = messageEntry(userMessage(`small window payload ${filler(30_000)}`));
    const a1 = messageEntry(assistantMessage('ack', { totalTokens: 10_500 }));
    const u2 = messageEntry(userMessage('continue'));
    log.entries.push(u1, a1, u2);
    const summarizer = new RecordingSummarizer('SMALL_WINDOW_SUMMARY');
    const scheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 16_384, backgroundThresholdRatio: 0, blockingThresholdRatio: 0 },
      session: { entries: log.entries, append: (drafts) => log.append(drafts) },
      summarizer: summarizer.call,
    });
    const outcome = await scheduler.runBlocking();
    expect(outcome).not.toBeNull();
    expect(outcome!.firstKeptEntryId).toBe(u2.id);
    expect(summarizer.callCount).toBe(1);
  });
});
