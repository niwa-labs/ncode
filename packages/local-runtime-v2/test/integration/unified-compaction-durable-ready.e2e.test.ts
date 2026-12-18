import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { contextWireMessages } from "@mavis/agent-core/pi-turn-runner";
import { normalizeContext, type Api, type Context, type Model } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import {
  COMPACTION_SUMMARY_PREAMBLE_WITH_RETAINED_USERS,
  renderCompactionSummaryText,
  type RetainedUserMessages,
} from "@mavis/context-compaction";

import { ContextOperationStore } from "../../src/service/turn-system/compaction/context-operation-store.js";
import { createProductUnifiedCompaction } from "../../src/service/turn-system/compaction/product-unified-compaction.js";
import {
  createTurnContextWire,
  type ContextWireCommitInput,
  type TurnContextWire,
} from "../../src/service/turn-system/compaction/context-wire.js";
import type { AgentExecutionSource } from "../../src/service/turn-system/agent-host/preparation/contracts.js";
import type { ProductionAgentPreparation } from "../../src/service/turn-system/production-composition.js";
import type { SessionRecord } from "../../src/service/session-system/index.js";

/**
 * The anchored trigger through the durable ready store, in the production
 * shape.
 *
 * The other committed tests of the product binding pass neither `operations`
 * nor `requestFork`; production composes both (production-composition.ts,
 * `createProductUnifiedCompaction`). With them a background crossing only
 * prepares a summary: the job waits for the main request's anchor, reuses that
 * request's prefix through a fork, and stores the result in the ready store.
 * Every later notification below the blocking line skips. At the blocking
 * edge the stored summary is installed without another provider request.
 *
 * The provider is a fixture that reports its final payload the way the real
 * adapters do (`onPayload`), so the real request fork applies. Its
 * measurement is a stated model: a fixed 20 000 tokens of system prompt and
 * tools, and one token per three characters of user text. The trigger reads
 * that measurement off each committed answer.
 */

const SESSION = "session-unified-durable-ready";
const WINDOW = 200_000;
/** Adaptive 200K defaults: background at 52.23% (104 460, ~48% left), blocking at 67.23% (134 460, ~33% left). */
const MODEL_MAX_TOKENS = 4096;
const SYSTEM_PROMPT = "fixture system prompt";
/** One owner message of a round: 10 000 tokens to the provider, 7 500 to the estimate. */
const CHUNK_CHARS = 30_000;
const FIXED_PROMPT_TOKENS = 20_000;
const SUMMARY_TEXT = "SUMMARY OF THE EARLIER CONVERSATION";

const FIXTURE_MODEL: Model<Api> = {
  id: "fixture-model",
  name: "Fixture model",
  api: "anthropic-messages",
  provider: "fixture",
  baseUrl: "http://fixture.invalid",
  reasoning: false,
  input: ["text"],
  contextWindow: WINDOW,
  maxTokens: MODEL_MAX_TOKENS,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

interface ProviderCalls {
  /** The turn's own requests. */
  main: number;
  /** Summary requests, through a fork or cold. */
  summary: number;
  /** Captured summary request prompt text(s), in call order. */
  summaryPrompts?: string[];
}

/** Text of a context's user messages: what the fixture provider measures. */
function userChars(context: Context): number {
  let chars = 0;
  for (const message of context.messages) {
    if (message.role !== "user") continue;
    if (typeof message.content === "string") chars += message.content.length;
    else for (const block of message.content) if (block.type === "text") chars += block.text.length;
  }
  return chars;
}

function lastUserText(context: Context): string {
  const last = context.messages[context.messages.length - 1];
  if (last === undefined || last.role !== "user") return "";
  return typeof last.content === "string"
    ? last.content
    : last.content.filter((block) => block.type === "text").map((block) => block.text).join("");
}

/** The fixture provider: an adapter that reports its final payload through `onPayload`. */
function fixtureProvider(calls: ProviderCalls): StreamFn {
  return (async (model: Model<Api>, context: Context, options?: { maxTokens?: number; onPayload?: (payload: unknown, requestModel: Model<Api>) => Promise<unknown> }) => {
    await options?.onPayload?.(
      { model: model.id, max_tokens: options?.maxTokens, messages: structuredClone(context.messages) },
      model,
    );
    const used = FIXED_PROMPT_TOKENS + Math.round(userChars(context) / 3);
    const lastPrompt = lastUserText(context);
    const summary = /summar/i.test(lastPrompt);
    if (summary) {
      calls.summary += 1;
      calls.summaryPrompts?.push(lastPrompt);
    } else calls.main += 1;
    const message = {
      role: "assistant",
      content: [{ type: "text", text: summary ? SUMMARY_TEXT : "ok" }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      stopReason: "stop",
      timestamp: 1,
      usage: {
        input: 5_000,
        output: 10,
        cacheRead: Math.max(0, used - 5_000),
        cacheWrite: 0,
        totalTokens: used + 10,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    return { result: async () => message };
  }) as unknown as StreamFn;
}

/** A durable user message: the immediate-send batch linkage the canonical validator requires. */
function userMessage(text: string, timestamp: number): AgentMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp,
    hostMetadata: { immediateSendBatchId: `fixture-batch-${timestamp}` },
  } as unknown as AgentMessage;
}

function fixtureSession(): SessionRecord {
  return {
    sessionId: SESSION,
    agentName: "fixture",
    workspaceDir: "/tmp/unified-durable-ready-fixture",
    runtime: "v2",
    sessionType: "standard",
    sessionKind: "session",
    archived: false,
    status: "active",
    effectiveModel: "fixture/fixture-model",
    createdAtMs: 1,
    updatedAtMs: 1,
  } as unknown as SessionRecord;
}

type BoundProjection = ReturnType<ReturnType<typeof createProductUnifiedCompaction>["bindRequestFork"]>;

interface TurnPath {
  readonly contextWire: TurnContextWire;
  /** The runner's projection port over the binding: `project`, then the stream wrappers. */
  readonly bound: BoundProjection;
  readonly operations: ContextOperationStore;
  /** The canonical history the commit seam reads and replaces. */
  readonly canonical: { messages: unknown[] };
  readonly progress: string[];
  readonly calls: ProviderCalls;
  /** The fixture store's directory, removed after the test. */
  readonly root: string;
}

/** The production assembly: the product binding over the durable store, the context wire and the feed glue. */
function composeTurnPath(options?: {
  readonly root?: string;
  readonly seedMessages?: readonly AgentMessage[];
  readonly captureSummaryPrompts?: boolean;
}): TurnPath {
  const root = options?.root ?? mkdtempSync(join(tmpdir(), "ncode-durable-ready-"));
  const operations = new ContextOperationStore(join(root, "context-operations"));
  const calls: ProviderCalls = {
    main: 0,
    summary: 0,
    ...(options?.captureSummaryPrompts ? { summaryPrompts: [] } : {}),
  };
  const progress: string[] = [];
  const canonical: { messages: unknown[] } = { messages: [] };
  const provider = fixtureProvider(calls);
  const unifiedCompaction = createProductUnifiedCompaction({
    // The production shape (production-composition.ts): the durable ready
    // store and the request fork are composed.
    requestFork: true,
    operations,
    sessions: { get: async (id) => (id === SESSION ? fixtureSession() : undefined) },
    agents: {
      getExecutionSnapshot: async () => ({ agentName: "fixture", systemPrompt: SYSTEM_PROMPT }),
    } as AgentExecutionSource,
    preparation: {
      buildAgentConfig: async () => ({}),
      resolveModel: async () => ({ model: FIXTURE_MODEL, streamFn: provider }),
    } as unknown as ProductionAgentPreparation,
    canonicalHistory: {
      readActive: async () => ({ messages: [...canonical.messages], identityVector: [] }),
      compact: async (change) => {
        canonical.messages = [...change.messages];
        return change;
      },
    },
    onProgress: (_sessionId, stage) => {
      if (stage !== "installed") progress.push(stage);
    },
  });
  const wire = createTurnContextWire({ compactionFor: unifiedCompaction.compactionFor });
  const contextWire: TurnContextWire = {
    ...wire,
    seed: (input) => {
      canonical.messages = [...input.messages];
      unifiedCompaction.observeSeed(input);
      wire.seed(input);
    },
    observeCommit: (change: ContextWireCommitInput) => {
      canonical.messages =
        change.reason === "replaceMessages"
          ? [...change.messages]
          : [...canonical.messages, ...change.messages];
      unifiedCompaction.observeCommit(change);
      wire.observeCommit(change);
    },
  };
  contextWire.seed({
    sessionId: SESSION,
    messages: options?.seedMessages ?? [userMessage("start", 1)],
    model: {
      provider: FIXTURE_MODEL.provider,
      modelId: FIXTURE_MODEL.id,
      contextWindowTokens: WINDOW,
      maxOutputTokens: MODEL_MAX_TOKENS,
    },
  });
  return {
    contextWire,
    // Resolved after the seed, as the executor resolves the runner's port.
    bound: unifiedCompaction.bindRequestFork(SESSION, wire.projection(SESSION)!),
    operations,
    canonical,
    progress,
    calls,
    root,
  };
}

/**
 * One provider request of the turn, the way the runner sends it: the wire
 * projection's payload, hydrated to messages behind the system prompt,
 * through the stream wrapper that captures the request's fork.
 */
async function mainRequest(path: TurnPath, turnId: string): Promise<AgentMessage & { usage: { totalTokens: number } }> {
  const request = path.bound.project();
  expect(request).toBeDefined();
  const context = normalizeContext({
    messages: [
      { role: "system", content: SYSTEM_PROMPT, timestamp: 0 },
      ...contextWireMessages(request!, FIXTURE_MODEL),
    ],
  });
  const hostStream = path.bound.wrapProviderStreamFn(fixtureProvider(path.calls), { turnId, kind: "agent" });
  const summaryStream = path.bound.wrapProviderStreamFn(fixtureProvider(path.calls), { turnId, kind: "compaction" });
  const stream = path.bound.wrapStreamFn!(summaryStream, hostStream);
  return (await (await stream(FIXTURE_MODEL, context, { maxTokens: MODEL_MAX_TOKENS })).result()) as never;
}

/** What the meter shows: the share of the window left after a measured usage. */
function percentLeft(usedTokens: number): number {
  return Math.round(((WINDOW - Math.max(0, Math.min(usedTokens, WINDOW))) / WINDOW) * 100);
}

/** The unified measure's window share left at the crossing point. */
function meterLeft(path: TurnPath): number {
  return percentLeft(path.contextWire.contextMeasure(SESSION)?.tokens ?? 0);
}

function hasSummary(path: TurnPath): boolean {
  return path.canonical.messages.some((message) => Reflect.get(message, "role") === "compactionSummary");
}

describe("the anchored trigger through the durable ready store", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("prepares a summary at the adaptive background line (~48% left) and installs it at the blocking edge without another request", async () => {
    const path = composeTurnPath();
    roots.push(path.root);
    /** The meter at the first crossing of each line. */
    let backgroundCrossingLeft: number | undefined;
    let blockingCrossingLeft: number | undefined;
    let summaryRequestsAtTheEdge: number | undefined;
    let prepared = false;

    // Each round is one owner message and the model's answer to it. Every
    // commit evaluates the trigger, as the turn's commits do.
    for (let round = 1; round <= 20; round += 1) {
      path.contextWire.observeCommit({
        sessionId: SESSION,
        reason: "messageDelta",
        messages: [userMessage(`chunk-${round}-${"x".repeat(CHUNK_CHARS)}`, round * 10)],
      });
      const levelAtPrompt = path.contextWire.compactionBarrier(SESSION)!.evaluate().level;
      if (levelAtPrompt !== "none" && backgroundCrossingLeft === undefined) {
        backgroundCrossingLeft = meterLeft(path);
      }
      if (levelAtPrompt === "blocking") blockingCrossingLeft = meterLeft(path);
      const answer = await mainRequest(path, `turn-${round}`);
      path.contextWire.observeCommit({ sessionId: SESSION, reason: "messageDelta", messages: [answer] });
      // Read the trigger before any other step: a job the commit started
      // replaces the window as soon as it settles.
      const levelAtAnswer = path.contextWire.compactionBarrier(SESSION)!.evaluate().level;
      if (levelAtAnswer !== "none" && backgroundCrossingLeft === undefined) {
        backgroundCrossingLeft = meterLeft(path);
      }
      if (levelAtAnswer === "blocking" && blockingCrossingLeft === undefined) {
        blockingCrossingLeft = meterLeft(path);
      }
      await path.bound.commitResponses([answer]);
      // Let a job the commits started run to its end, as it does before the
      // next turn begins.
      await path.contextWire.whenCompactionIdle(SESSION);

      if (!prepared && path.progress.includes("preparing")) {
        prepared = true;
        // Prepared and held: the store has it, the history is unchanged.
        const stored = await path.operations.readyStore(SESSION).load();
        expect(stored).toMatchObject({ version: 1, outcome: { summary: SUMMARY_TEXT } });
        expect(hasSummary(path)).toBe(false);
        expect(path.progress).not.toContain("installed");
      }
      if (levelAtPrompt === "blocking" || levelAtAnswer === "blocking") {
        summaryRequestsAtTheEdge = path.calls.summary;
        break;
      }
      // Below the blocking line the prepared summary is held: no request per turn.
      expect(path.calls.summary, `round ${round}`).toBe(prepared ? 1 : 0);
      expect(hasSummary(path)).toBe(false);
    }

    expect(path.calls.main).toBe(12);
    expect(prepared, "a summary is prepared at the background line").toBe(true);
    expect(backgroundCrossingLeft).toBe(46);
    expect(summaryRequestsAtTheEdge, "one summary request from the background line to the blocking edge").toBe(1);
    expect(blockingCrossingLeft).toBe(31);

    // The blocking edge: the commit that crossed the line installed the
    // prepared summary. The store is empty and the provider was not asked again.
    expect(hasSummary(path)).toBe(true);
    expect(path.calls.summary).toBe(1);
    expect(await path.operations.readyStore(SESSION).load()).toBeUndefined();
    const roles = path.canonical.messages.map((message) => Reflect.get(message, "role"));
    expect(roles[0]).toBe("compactionSummary");
    expect(roles.slice(-2)).toEqual(["user", "assistant"]);

    // The turn's request compiles the cut window: the barrier hands the
    // committed replacement to the runner, which delivers it through the same
    // commit feed (the barrier e2e test covers that delivery).
    path.contextWire.observeCommit({
      sessionId: SESSION,
      reason: "replaceMessages",
      messages: path.canonical.messages as never,
    });
    await path.contextWire.whenCompactionIdle(SESSION);
    expect(path.contextWire.compactionBarrier(SESSION)!.evaluate().level).toBe("none");
    const request = path.bound.project()!;
    const expectedRendered = renderCompactionSummaryText(
      path.canonical.messages[0] as { summary: string; retainedUserMessages?: RetainedUserMessages },
    );
    expect(expectedRendered).toContain(SUMMARY_TEXT);
    expect(expectedRendered).toContain("<verbatim-user-messages>");
    expect(expectedRendered).toContain("start");
    expect(request.records[0]).toMatchObject({ role: "user", text: expectedRendered });
    // The request measures the cut window. With the tight 30K background lead,
    // installing at ~92% leaves ~50%+ free for a single summary request.
    const after = await mainRequest(path, "turn-after");
    expect(percentLeft(after.usage.totalTokens)).toBeGreaterThanOrEqual(45);
    expect(path.calls).toEqual({ main: 13, summary: 1 });
  });

  it("background-prepare -> readyStore reload -> post-bg turns -> blocking deferred install preserves retainedUserMessages, 3-tier precedence preamble, and every post-bg turn verbatim", async () => {
    const phase1 = composeTurnPath({ captureSummaryPrompts: true });
    roots.push(phase1.root);

    let preparedAtRound = 0;
    let storedAt50: Awaited<ReturnType<ReturnType<ContextOperationStore["readyStore"]>["load"]>>;

    // Phase 1: drive rounds until the adaptive background trigger prepares and saves ready.json.
    for (let round = 1; round <= 20; round += 1) {
      phase1.contextWire.observeCommit({
        sessionId: SESSION,
        reason: "messageDelta",
        messages: [userMessage(`phase1-turn-${round}-${"a".repeat(CHUNK_CHARS)}`, round * 10)],
      });
      const answer = await mainRequest(phase1, `p1-turn-${round}`);
      phase1.contextWire.observeCommit({ sessionId: SESSION, reason: "messageDelta", messages: [answer] });
      await phase1.bound.commitResponses([answer]);
      await phase1.contextWire.whenCompactionIdle(SESSION);

      if (phase1.progress.includes("preparing")) {
        preparedAtRound = round;
        storedAt50 = await phase1.operations.readyStore(SESSION).load();
        break;
      }
    }

    expect(preparedAtRound).toBeGreaterThan(0);
    expect(phase1.calls.summary).toBe(1);
    expect(hasSummary(phase1)).toBe(false);
    expect(storedAt50).toBeDefined();

    // Verify ready.json persisted retainedUserMessages cleanly and can be reloaded
    // from disk by an independent ContextOperationStore instance.
    const diskReloaded = await new ContextOperationStore(join(phase1.root, "context-operations"))
      .readyStore(SESSION)
      .load();
    expect(diskReloaded).toEqual(storedAt50);
    const retained50 = diskReloaded!.outcome.retainedUserMessages;
    expect(retained50).toBeDefined();
    const retained50Count = retained50!.head.length + retained50!.tail.length;
    expect(retained50Count).toBeGreaterThan(0);

    // Verify the summarizer received the Host-preserved context notice with the
    // exact 50%-span retained user count and background-safe kept-tail instruction.
    expect(phase1.calls.summaryPrompts).toHaveLength(1);
    const summaryPrompt = phase1.calls.summaryPrompts![0]!;
    expect(summaryPrompt).toContain("Host-preserved context (do NOT duplicate):");
    if (retained50!.omittedCount === 0) {
      expect(summaryPrompt).toContain(
        `The host preserves all ${String(retained50Count)} genuine user message(s) from the compacted history verbatim in <verbatim-user-messages> immediately above your summary.`,
      );
    } else {
      expect(summaryPrompt).toContain(
        `The host preserves the initial ${String(retained50!.head.length)} and most recent ${String(retained50!.tail.length)} genuine user message(s) verbatim in <verbatim-user-messages> immediately above your summary, while ${String(retained50!.omittedCount)} middle user message(s) are omitted.`,
      );
    }
    expect(summaryPrompt).toContain(
      "Messages at and after the compaction cut (including any turns that happen while this summary is prepared in the background) are kept verbatim after your summary; summarize only the span above and do not reconstruct or speculate about later turns.",
    );

    // Phase 2: reload from the SAME operations dir (simulating restart / fresh
    // scheduler adopting ready.json from disk) with the exact 50% canonical history,
    // then append post-50% turns up to the 75% blocking admission edge.
    const persistedHistory = JSON.parse(JSON.stringify(phase1.canonical.messages)) as AgentMessage[];
    const phase2 = composeTurnPath({
      root: phase1.root,
      seedMessages: persistedHistory,
      captureSummaryPrompts: true,
    });
    // Establish a fresh anchor before continuing post-50% turns.
    const post50Markers: string[] = [];
    for (let extra = 1; extra <= 12; extra += 1) {
      const marker = `post50-supersede-${extra}`;
      post50Markers.push(marker);
      phase2.contextWire.observeCommit({
        sessionId: SESSION,
        reason: "messageDelta",
        messages: [userMessage(`${marker}-${"b".repeat(CHUNK_CHARS)}`, 10_000 + extra * 10)],
      });
      const levelAtPrompt = phase2.contextWire.compactionBarrier(SESSION)!.evaluate().level;
      const answer = await mainRequest(phase2, `p2-turn-${extra}`);
      phase2.contextWire.observeCommit({ sessionId: SESSION, reason: "messageDelta", messages: [answer] });
      const levelAtAnswer = phase2.contextWire.compactionBarrier(SESSION)!.evaluate().level;
      await phase2.bound.commitResponses([answer]);
      await phase2.contextWire.whenCompactionIdle(SESSION);
      if (levelAtPrompt === "blocking" || levelAtAnswer === "blocking" || hasSummary(phase2)) break;
    }

    // Zero second summarizer call: ready.json from 50% was adopted & installed at 75%!
    expect(phase2.calls.summary).toBe(0);
    expect(post50Markers.length).toBeGreaterThan(0);
    expect(hasSummary(phase2)).toBe(true);
    expect(await phase2.operations.readyStore(SESSION).load()).toBeUndefined();

    const installedSummary = phase2.canonical.messages[0] as {
      role: string;
      summary: string;
      retainedUserMessages?: RetainedUserMessages;
    };
    expect(installedSummary.role).toBe("compactionSummary");
    expect(installedSummary.summary).toBe(SUMMARY_TEXT);
    expect(installedSummary.retainedUserMessages).toEqual(retained50);

    // Wire output has <verbatim-user-messages> strictly before preamble + single <summary>,
    // with the full 3-tier precedence chain, followed verbatim by EVERY post-50% turn.
    phase2.contextWire.observeCommit({
      sessionId: SESSION,
      reason: "replaceMessages",
      messages: phase2.canonical.messages as never,
    });
    const wireRecords = phase2.bound.project()!.records;
    const summaryWireText = wireRecords[0]!.text;
    expect(wireRecords[0]!.role).toBe("user");
    expect(summaryWireText).toBe(renderCompactionSummaryText(installedSummary));
    expect(summaryWireText.startsWith("<verbatim-user-messages>\n")).toBe(true);
    expect(summaryWireText.indexOf("</verbatim-user-messages>")).toBeLessThan(
      summaryWireText.indexOf("\n<summary>\n"),
    );
    expect(summaryWireText.indexOf("\n<summary>\n")).toBeLessThan(
      summaryWireText.indexOf("\n</summary>"),
    );
    expect(summaryWireText.match(/^<summary>$/gmu)).toHaveLength(1);
    expect(summaryWireText.match(/^<\/summary>$/gmu)).toHaveLength(1);
    expect(summaryWireText).toContain(COMPACTION_SUMMARY_PREAMBLE_WITH_RETAINED_USERS);
    expect(summaryWireText).toContain(
      "Messages appearing after </summary> occurred after this summary was prepared and take precedence over both the verbatim history and the summary.",
    );

    // Every post-50%..75% turn survives verbatim AFTER the compaction summary,
    // each appearing exactly once (no duplication, no loss).
    const postSummaryTexts = wireRecords.slice(1).map((record) => record.text);
    for (const marker of post50Markers) {
      const matches = postSummaryTexts.filter((text) => text.includes(marker));
      expect(matches, `post-50% marker ${marker} kept verbatim once after summary`).toHaveLength(1);
      expect(summaryWireText, `post-50% marker ${marker} not duplicated inside 50% verbatim block`).not.toContain(
        marker,
      );
    }
  });
});
