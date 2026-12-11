import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { contextWireMessages } from "@mavis/agent-core/pi-turn-runner";
import { normalizeContext, type Api, type Context, type Model } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import {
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
/** Background line: 100 000 tokens (50% left). Blocking line: 150 000 (25% left). */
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
    const summary = /summar/i.test(lastUserText(context));
    if (summary) calls.summary += 1;
    else calls.main += 1;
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
function composeTurnPath(): TurnPath {
  const root = mkdtempSync(join(tmpdir(), "ncode-durable-ready-"));
  const operations = new ContextOperationStore(join(root, "context-operations"));
  const calls: ProviderCalls = { main: 0, summary: 0 };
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
    messages: [userMessage("start", 1)],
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

/** The provider's measurement of the latest answer: the trigger's anchor and the meter's numerator. */
function meterLeft(path: TurnPath): number {
  const last = path.canonical.messages[path.canonical.messages.length - 1] as
    | { role?: string; usage?: { totalTokens?: number } }
    | undefined;
  return percentLeft(last?.role === "assistant" ? (last.usage?.totalTokens ?? 0) : 0);
}

function hasSummary(path: TurnPath): boolean {
  return path.canonical.messages.some((message) => Reflect.get(message, "role") === "compactionSummary");
}

describe("the anchored trigger through the durable ready store", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("prepares a summary at about 50% left and installs it at the blocking edge without another request", async () => {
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
      const answer = await mainRequest(path, `turn-${round}`);
      path.contextWire.observeCommit({ sessionId: SESSION, reason: "messageDelta", messages: [answer] });
      // Read the trigger before any other step: a job the commit started
      // replaces the window as soon as it settles.
      const levelAtAnswer = path.contextWire.compactionBarrier(SESSION)!.evaluate().level;
      if (levelAtAnswer !== "none" && backgroundCrossingLeft === undefined) {
        backgroundCrossingLeft = meterLeft(path);
      }
      if (levelAtAnswer === "blocking") blockingCrossingLeft = meterLeft(path);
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
      if (levelAtAnswer === "blocking") {
        summaryRequestsAtTheEdge = path.calls.summary;
        break;
      }
      // Below the blocking line the prepared summary is held: no request per turn.
      expect(path.calls.summary, `round ${round}`).toBe(prepared ? 1 : 0);
      expect(hasSummary(path)).toBe(false);
    }

    expect(path.calls.main).toBe(13);
    expect(prepared, "a summary is prepared at the background line").toBe(true);
    expect(backgroundCrossingLeft).toBe(50);
    expect(summaryRequestsAtTheEdge, "one summary request from the background line to the blocking edge").toBe(1);
    expect(blockingCrossingLeft).toBe(25);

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
    // The request measures the cut window. The installed summary was planned
    // at the background line (keeping subsequent chunks plus bounded verbatim
    // user retention ≤8% of the window): the window went from 25% left to
    // ~39% free, for one summary request.
    const after = await mainRequest(path, "turn-after");
    expect(percentLeft(after.usage.totalTokens)).toBeGreaterThanOrEqual(35);
    expect(path.calls).toEqual({ main: 14, summary: 1 });
  });
});
