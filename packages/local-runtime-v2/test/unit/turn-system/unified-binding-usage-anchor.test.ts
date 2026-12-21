import { describe, expect, it } from 'vitest';

import {
  estimateMessageTokens,
  estimateProjectedContextTokens,
  renderCompactionSummaryText,
  type RetainedUserMessages,
} from '@mavis/context-compaction';

import { createProductUnifiedCompaction } from '../../../src/service/turn-system/compaction/product-unified-compaction.js';
import { createTurnContextWire } from '../../../src/service/turn-system/compaction/context-wire.js';
import type { TurnContextWire } from '../../../src/service/turn-system/compaction/context-wire.js';

/**
 * The usage anchor of the unified compaction in the product composition.
 *
 * The compaction package anchors its window estimate on a successful answer's
 * provider usage (`estimate.ts` `validUsageAnchor`); the Context Usage meter
 * shows the same measurement. The log projection decides whether that anchor
 * exists. Without the answer's stop reason and usage the trigger estimated
 * the transcript with `chars/4`, which counts neither the system prompt, the
 * tool declarations nor the real tokenizer: it started a summary on a window
 * the provider measured at 9 % (an evicted image is charged a flat 1200
 * tokens) and never reached its blocking line on a window the provider
 * measured at 94 %.
 *
 * An answer anchors only when it closed after the last cut: the kept tail of
 * a cut still holds answers that measured the window the cut summarized away.
 */

interface ProviderUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

interface Composed {
  readonly binding: ReturnType<typeof createProductUnifiedCompaction>;
  readonly wire: TurnContextWire;
  readonly model: { readonly provider: string; readonly modelId: string; readonly contextWindowTokens: number };
  readonly commits: { readonly method: string; readonly messages: readonly unknown[] }[];
  readonly progress: string[];
}

/** The production assembly: the product binding, the context wire and the feed glue between them. */
function compose(window: number, nowMs?: () => number): Composed {
  const commits: Composed['commits'] = [];
  const progress: string[] = [];
  const canonical: { messages: unknown[] } = { messages: [] };
  const binding = createProductUnifiedCompaction({
    ...(nowMs !== undefined ? { nowMs } : {}),
    sessions: {
      get: async () =>
        ({
          sessionId: 's',
          agentName: 'fixture',
          workspaceDir: '/tmp/unified-binding-fixture',
          runtime: 'v2',
          sessionType: 'standard',
          sessionKind: 'session',
          archived: false,
          status: 'active',
          effectiveModel: 'p/m',
          createdAtMs: 1,
          updatedAtMs: 1,
        }) as never,
    },
    agents: { getExecutionSnapshot: async () => ({ agentName: 'fixture', systemPrompt: 'fixture prompt' }) } as never,
    preparation: {
      buildAgentConfig: async () => ({}),
      resolveModel: async () => ({
        model: { id: 'm', provider: 'p', contextWindow: window, maxTokens: 4096 },
        streamFn: async () => ({
          result: async () => ({
            content: [{ type: 'text', text: 'SUMMARY OF THE EARLIER CONVERSATION' }],
            stopReason: 'stop',
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
            api: 'anthropic-messages',
            provider: 'p',
            model: 'm',
            timestamp: 1,
          }),
        }),
      }),
    } as never,
    canonicalHistory: {
      readActive: async () => ({ messages: [...canonical.messages], identityVector: [] }),
      compact: async (change) => {
        commits.push({ method: change.method, messages: change.messages });
        canonical.messages = [...change.messages];
        return change;
      },
    },
    onProgress: (_sessionId, stage) => {
      if (stage !== 'installed') progress.push(stage);
    },
  });
  const wire = createTurnContextWire({ compactionFor: binding.compactionFor });
  const contextWire: TurnContextWire = {
    ...wire,
    seed: (input) => {
      canonical.messages = [...input.messages];
      binding.observeSeed(input);
      wire.seed(input);
    },
    observeCommit: (change) => {
      canonical.messages =
        change.reason === 'replaceMessages' ? [...change.messages] : [...canonical.messages, ...change.messages];
      binding.observeCommit(change);
      wire.observeCommit(change);
    },
  };
  return {
    binding,
    wire: contextWire,
    model: { provider: 'p', modelId: 'm', contextWindowTokens: window },
    commits,
    progress,
  };
}

function canonicalUser(text: string, timestamp: number): unknown {
  return { role: 'user', content: text, timestamp };
}

/** A canonical pi AssistantMessage: the shape the runner commits, usage included. */
function canonicalAnswer(timestamp: number, usage: ProviderUsage, text = 'answer'): unknown {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'anthropic-messages',
    provider: 'p',
    model: 'm',
    stopReason: 'stop',
    timestamp,
    usage: {
      ...usage,
      totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

/** The reference block the durable history stores for an offloaded image (`image-offload.ts`). */
interface EvictedImage {
  readonly type: 'image';
  readonly mimeType: string;
  readonly sha256: string;
  readonly artifact: string;
  readonly bytes: number;
}

function evictedImage(index: number): EvictedImage {
  return {
    type: 'image',
    mimeType: 'image/png',
    sha256: index.toString(16).padStart(64, '0'),
    artifact: `/tmp/artifacts/shot-${index}.png`,
    bytes: 150_000,
  };
}

describe('the product binding projects the usage anchor of the unified compaction', () => {
  it('a projected answer carries its stop reason and its provider usage', () => {
    const { binding, model } = compose(512_000);
    binding.observeSeed({
      sessionId: 's',
      messages: [
        canonicalUser('question', 1),
        canonicalAnswer(2, { input: 8_000, output: 2_000, cacheRead: 240_000, cacheWrite: 2_000 }),
      ],
      model,
    });
    const entries = binding.compactionFor('s')!.entries();
    expect(entries[1]!.payload).toEqual({
      role: 'assistant',
      content: [{ type: 'text', text: 'answer' }],
      timestamp: 2,
      stopReason: 'stop',
      usage: { input: 8_000, output: 2_000, cacheRead: 240_000, cacheWrite: 2_000, totalTokens: 252_000 },
    });

    // An answer without a measurement carries no usage; a failed one keeps its stop reason.
    binding.observeCommit({
      sessionId: 's',
      reason: 'messageDelta',
      messages: [{ ...canonicalAnswer(3, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), usage: undefined }],
    });
    binding.observeCommit({
      sessionId: 's',
      reason: 'messageDelta',
      messages: [
        { ...canonicalAnswer(4, { input: 12, output: 0, cacheRead: 0, cacheWrite: 0 }), stopReason: 'error' },
      ],
    });
    const appended = binding.compactionFor('s')!.entries().slice(2);
    expect(appended[0]!.payload).not.toHaveProperty('usage');
    expect(appended[1]!.payload).toMatchObject({ stopReason: 'error', usage: { input: 12, totalTokens: 12 } });
  });

  it('the trigger measures the window by the provider usage, not by the transcript', () => {
    const { binding, wire, model } = compose(512_000);
    // 200_000 characters of transcript estimate to 50_000 tokens; the provider counted 252_000.
    wire.seed({
      sessionId: 's',
      messages: [
        canonicalUser('question', 1),
        canonicalAnswer(2, { input: 8_000, output: 2_000, cacheRead: 240_000, cacheWrite: 2_000 }, 'a'.repeat(200_000)),
      ],
      model,
    });
    const measure = wire.contextMeasure('s')!;
    const entries = binding.compactionFor('s')!.entries();
    expect(measure.estimated).toBe(false);
    expect(measure.usageAnchorTokens).toBe(252_000);
    expect(measure.tokens).toBe(estimateProjectedContextTokens(entries).tokens);
    expect(measure.tokens).toBe(252_000);
  });

  it('messages after the answer add their estimate until the next answer re-anchors', () => {
    const { wire, model } = compose(512_000);
    wire.seed({
      sessionId: 's',
      messages: [
        canonicalUser('question', 1),
        canonicalAnswer(2, { input: 250_000, output: 2_000, cacheRead: 0, cacheWrite: 0 }),
      ],
      model,
    });
    wire.observeCommit({
      sessionId: 's',
      reason: 'messageDelta',
      messages: [
        {
          role: 'toolResult',
          toolCallId: 'c1',
          toolName: 'read',
          content: [{ type: 'text', text: 'r'.repeat(4_000) }],
          timestamp: 3,
        },
      ],
    });
    expect(wire.contextMeasure('s')!.tokens).toBe(253_000);
    wire.observeCommit({
      sessionId: 's',
      reason: 'messageDelta',
      messages: [canonicalAnswer(4, { input: 260_000, output: 2_000, cacheRead: 0, cacheWrite: 0 })],
    });
    expect(wire.contextMeasure('s')).toMatchObject({ tokens: 262_000, estimated: false, usageAnchorTokens: 262_000 });
  });

  it('a window of evicted images the provider measured at 9 % does not start a summary', () => {
    const window = 512_000;
    const { wire, model, progress } = compose(window);
    wire.seed({ sessionId: 's', messages: [canonicalUser('start', 1)], model });
    // Durable history stores an offloaded image as a reference block; the wire renders
    // it as a one-line stub. Each round adds one answer and a tool result with two images.
    for (let round = 0; round < 120; round += 1) {
      const timestamp = 10 + round * 2;
      wire.observeCommit({
        sessionId: 's',
        reason: 'messageDelta',
        messages: [
          {
            ...canonicalAnswer(timestamp, { input: 20_000, output: 500, cacheRead: 24_000, cacheWrite: 1_000 }),
            stopReason: 'toolUse',
          },
          {
            role: 'toolResult',
            toolCallId: `call-${round}`,
            toolName: 'read',
            content: [{ type: 'text', text: `screenshot ${round}` }, evictedImage(round * 2), evictedImage(round * 2 + 1)],
            timestamp: timestamp + 1,
          },
        ],
      });
    }
    expect(wire.contextMeasure('s')!.tokens).toBe(47_904);
    expect(wire.contextMeasure('s')!.estimated).toBe(false);
    expect(wire.compactionBarrier('s')!.evaluate()).toMatchObject({ level: 'none', reasons: [] });
    expect(progress).toEqual([]);
  });

  it('a window the provider measured past the blocking line blocks', () => {
    const window = 200_000;
    const { wire, model } = compose(window);
    // 640_000 characters estimate to 160_000 tokens (80 %, a background crossing);
    // the provider counted 190_400 (95.2 %, past the 91.8 % blocking line).
    wire.seed({
      sessionId: 's',
      messages: [
        canonicalUser('question', 1),
        canonicalAnswer(2, { input: 190_000, output: 400, cacheRead: 0, cacheWrite: 0 }, 't'.repeat(640_000)),
      ],
      model,
    });
    expect(wire.contextMeasure('s')!.tokens).toBe(190_400);
    expect(wire.compactionBarrier('s')!.evaluate()).toMatchObject({ level: 'blocking' });
  });

  it('an answer that closed before a cut does not anchor the cut window', async () => {
    const window = 200_000;
    const { binding, wire, model, commits } = compose(window);
    // Twenty-five-thousand-token messages: on a 200k window the unified pure
    // runway tail budget is 24_000 tokens (58% -> 70%), so the cut keeps only the last assistant message.
    const text = 'm'.repeat(100_000);
    wire.seed({
      sessionId: 's',
      messages: [
        canonicalUser(`first ${text}`, 1),
        canonicalAnswer(2, { input: 100_000, output: 400, cacheRead: 0, cacheWrite: 0 }, text),
        canonicalUser(`second ${text}`, 3),
        canonicalAnswer(4, { input: 150_000, output: 400, cacheRead: 0, cacheWrite: 0 }, text),
        canonicalUser(`third ${text}`, 5),
        // Answered on the uncut window: 190_800 tokens.
        canonicalAnswer(6, { input: 190_000, output: 800, cacheRead: 0, cacheWrite: 0 }, text),
      ],
      model,
    });
    expect(wire.contextMeasure('s')).toMatchObject({ tokens: 190_800, estimated: false });

    const checkpoint = (await wire.compactionBarrier('s')!.runBlocking())!;
    expect(commits).toHaveLength(1);
    expect(commits[0]!.method).toBe('llm_checkpoint');
    expect(commits[0]!.messages.map((message) => (message as { role: string }).role)).toEqual([
      'compactionSummary',
      'assistant',
    ]);
    // The canonical answer keeps its usage; only the log projection leaves it out.
    expect(commits[0]!.messages[1]).toMatchObject({ usage: { totalTokens: 190_800 } });

    // The runner delivers the replacement; the history hook feeds the bridge.
    wire.observeCommit({ sessionId: 's', reason: 'replaceMessages', messages: checkpoint.replacement });
    const measure = wire.contextMeasure('s')!;
    expect(measure.estimated).toBe(true);
    // Kept tail (~50k) + summary + bounded verbatim user retention (≤8% of 200k = 16k).
    expect(measure.tokens).toBeLessThan(75_000);
    expect(measure.tokens).toBe(estimateProjectedContextTokens(binding.compactionFor('s')!.entries()).tokens);
    const renderedSummary = renderCompactionSummaryText(
      commits[0]!.messages[0] as { summary: string; retainedUserMessages?: RetainedUserMessages },
    );
    expect(renderedSummary).toContain('<verbatim-user-messages>');
    // The completed fact carries the estimate of the cut window (four entries were summarized).
    expect(checkpoint.contextUsage).toMatchObject({ usedTokens: measure.tokens, totalCountSource: 'LOCAL_ESTIMATE' });

    // The first answer of the new window measured that window; it is stamped after the cut.
    wire.observeCommit({
      sessionId: 's',
      reason: 'messageDelta',
      messages: [canonicalAnswer(Date.now() + 500, { input: 30_000, output: 400, cacheRead: 0, cacheWrite: 0 })],
    });
    expect(wire.contextMeasure('s')).toMatchObject({ tokens: 30_400, estimated: false, usageAnchorTokens: 30_400 });
  });

  it('the completed fact carries the estimate of the cut window when the oversized answer triggers fallback to zero tail', async () => {
    const window = 200_000;
    const { binding, wire, model } = compose(window);
    // The 150k-token answer exceeds the 200k window's blocking target (140k), so
    // blocking auto-compaction tightens the tail from 24k to 0 and keeps only `'continue'`.
    wire.seed({
      sessionId: 's',
      messages: [
        canonicalUser('start', 1),
        canonicalAnswer(2, { input: 5_000, output: 800, cacheRead: 185_000, cacheWrite: 0 }, 'x'.repeat(600_000)),
        canonicalUser('continue', 3),
      ],
      model,
    });
    expect(wire.contextMeasure('s')).toMatchObject({ tokens: 190_802, estimated: false });

    const checkpoint = (await wire.compactionBarrier('s')!.runBlocking())!;
    expect(checkpoint).toMatchObject({ messagesBefore: 3, messagesAfter: 2 });
    // The binding rebuilt its log in place; the cut window includes the
    // rendered summary (with verbatim `'start'`) plus the kept tail (`'continue'` = 2 tokens).
    const cutWindow = estimateProjectedContextTokens(binding.compactionFor('s')!.entries()).tokens;
    const renderedSummaryTokens = estimateMessageTokens({
      role: 'user',
      content: renderCompactionSummaryText(
        checkpoint.replacement[0] as unknown as {
          summary: string;
          retainedUserMessages?: RetainedUserMessages;
        },
      ),
    });
    expect(cutWindow).toBe(renderedSummaryTokens + 2);
    // The fact must not carry the pre-cut reading of the pipeline that ran the job.
    expect(checkpoint.contextUsage).toMatchObject({ usedTokens: cutWindow, totalCountSource: 'LOCAL_ESTIMATE' });
    expect(wire.contextMeasure('s')).toMatchObject({ tokens: cutWindow, estimated: true });
  });

  it('an answer whose request started before a cut does not anchor the cut window when it lands after the cut', async () => {
    const window = 200_000;
    const clock = 1_000;
    const { binding, wire, model } = compose(window, () => clock);
    // The cut test's layout; the cut is committed at 1000.
    const text = 'm'.repeat(40_000);
    wire.seed({
      sessionId: 's',
      messages: [
        canonicalUser(`first ${text}`, 1),
        canonicalAnswer(2, { input: 100_000, output: 400, cacheRead: 0, cacheWrite: 0 }, text),
        canonicalUser(`second ${text}`, 3),
        canonicalAnswer(4, { input: 150_000, output: 400, cacheRead: 0, cacheWrite: 0 }, text),
        canonicalUser(`third ${text}`, 5),
        canonicalAnswer(6, { input: 190_000, output: 800, cacheRead: 0, cacheWrite: 0 }, text),
      ],
      model,
    });
    const checkpoint = (await wire.compactionBarrier('s')!.runBlocking())!;
    wire.observeCommit({ sessionId: 's', reason: 'replaceMessages', messages: checkpoint.replacement });

    // A request that started before the cut (stamped 900) lands now. The provider
    // measured the uncut window; the turn appends the answer through `messageDelta`.
    const late = canonicalAnswer(900, { input: 190_000, output: 400, cacheRead: 0, cacheWrite: 0 }, 'late answer');
    wire.observeCommit({ sessionId: 's', reason: 'messageDelta', messages: [late] });
    const appended = wire.contextMeasure('s')!;
    const appendedId = binding.compactionFor('s')!.entries().at(-1)!.id;
    expect(appended.estimated).toBe(true);
    expect(wire.compactionBarrier('s')!.evaluate()).toMatchObject({ level: 'none' });

    // The same history through the rebuild path reads the same and names the answer the same.
    wire.observeCommit({ sessionId: 's', reason: 'replaceMessages', messages: [...checkpoint.replacement, late] });
    expect(wire.contextMeasure('s')).toEqual(appended);
    expect(binding.compactionFor('s')!.entries().at(-1)!.id).toBe(appendedId);
  });

  it("a later cut still resolves when its first kept entry is an answer of the previous cut's tail", async () => {
    const window = 200_000;
    const { wire, model, commits } = compose(window);
    const rolesOf = (messages: readonly unknown[]) =>
      messages.map((message) => (message as { role: string }).role);
    const text = 'm'.repeat(40_000);
    wire.seed({
      sessionId: 's',
      messages: [
        canonicalUser(`first ${text}`, 1),
        canonicalAnswer(2, { input: 100_000, output: 400, cacheRead: 0, cacheWrite: 0 }, text),
        canonicalUser(`second ${text}`, 3),
        canonicalAnswer(4, { input: 150_000, output: 400, cacheRead: 0, cacheWrite: 0 }, text),
        // 5 000 then 23 500 estimated tokens: on a 200k window (24k pure
        // runway tail), the first cut keeps the user turn, and adding ~600
        // tokens pushes the next cut to start right on the previous tail's answer.
        canonicalUser(`third ${'u'.repeat(20_000)}`, 5),
        canonicalAnswer(6, { input: 190_000, output: 800, cacheRead: 0, cacheWrite: 0 }, 'n'.repeat(94_000)),
      ],
      model,
    });
    const first = (await wire.compactionBarrier('s')!.runBlocking())!;
    wire.observeCommit({ sessionId: 's', reason: 'replaceMessages', messages: first.replacement });
    expect(rolesOf(commits[0]!.messages)).toEqual(['compactionSummary', 'user', 'assistant']);

    // New input crosses the keep budget inside the previous tail's answer, then an
    // answer measured on the cut window is past the blocking line again.
    wire.observeCommit({
      sessionId: 's',
      reason: 'messageDelta',
      messages: [canonicalUser(`continue ${'v'.repeat(2_400)}`, Date.now() + 500)],
    });
    wire.observeCommit({
      sessionId: 's',
      reason: 'messageDelta',
      messages: [
        canonicalAnswer(Date.now() + 1_000, { input: 190_000, output: 400, cacheRead: 0, cacheWrite: 0 }),
      ],
    });
    expect(wire.contextMeasure('s')).toMatchObject({ tokens: 190_400, estimated: false });
    expect(wire.compactionBarrier('s')!.evaluate()).toMatchObject({ level: 'blocking' });

    // The second cut keeps the previous tail's answer first. That answer's id was
    // projected without its stale usage; the commit-time cut resolution must read it
    // the same way, or the round is cancelled and nothing is committed.
    const second = (await wire.compactionBarrier('s')!.runBlocking())!;
    expect(second).not.toBeNull();
    expect(commits).toHaveLength(2);
    expect(rolesOf(commits[1]!.messages)).toEqual([
      'compactionSummary',
      'assistant',
      'user',
      'assistant',
    ]);
  });

  it('an answer keeps its entry id through the JSON round trip of its message', () => {
    const { binding, model } = compose(512_000);
    const answer = canonicalAnswer(2, { input: 8_000, output: 2_000, cacheRead: 240_000, cacheWrite: 2_000 });
    binding.observeSeed({ sessionId: 's', messages: [canonicalUser('question', 1), answer], model });
    const stored = binding.compactionFor('s')!.entries()[1]!.id;
    // The durable store hands the message back as JSON, with the usage keys in
    // storage order and a cost the anchor does not read.
    const readBack = {
      ...answer,
      usage: {
        cacheRead: 240_000,
        cost: { total: 0 },
        input: 8_000,
        totalTokens: 252_000,
        cacheWrite: 2_000,
        output: 2_000,
      },
    };
    binding.observeSeed({
      sessionId: 's',
      messages: [canonicalUser('question', 1), JSON.parse(JSON.stringify(readBack))],
      model,
    });
    expect(binding.compactionFor('s')!.entries()[1]!.id).toBe(stored);
  });
});
