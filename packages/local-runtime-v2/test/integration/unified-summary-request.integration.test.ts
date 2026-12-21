import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// pi 48c8f322: `streamSimple` lives in the pi-ai `./compat` entry, not the root index.
import { streamSimple, type Model } from "@earendil-works/pi-ai/compat";
import { SqliteZstdBackend } from "@mavis/durable-backend-sqlite-zstd";
import {
  SEED_BEGIN_KIND,
  SEED_CHUNK_KIND,
  SEED_COMMIT_KIND,
  SEED_MAPPING_VERSION,
  seedBeginEntryId,
  seedChunkDigest,
  seedChunkEntryId,
  seedCommitEntryId,
  seedRootDigest,
} from "@mavis/legacy-history";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  UNIFIED_SUMMARY_TIMEOUT_MS,
  createProductUnifiedCompaction,
  resolveSessionRecoveryEventLog,
} from "../../src/service/turn-system/compaction/product-unified-compaction.js";
import {
  createTurnContextWire,
  type TurnContextWire,
} from "../../src/service/turn-system/compaction/context-wire.js";
import {
  decodeCanonicalHistoryEnvelope,
  safeHistoryPathSegment,
} from "../../src/infra/file/canonical-history.js";
import { canonicalActiveHistoryRevision } from "../../src/service/session-system/sessions/representation/canonical-history-contract.js";
import { resolveSessionHistoryPaths } from "../../src/service/session-system/messages/history/session-history-paths.js";
import type { AgentExecutionSource } from "../../src/service/turn-system/agent-host/preparation/contracts.js";
import type { ProductionAgentPreparation } from "../../src/service/turn-system/production-composition.js";
import type { SessionRecord } from "../../src/service/session-system/index.js";

/**
 * The cold summary request of the unified compaction, built by the real
 * provider transport.
 *
 * Live testing on 2026-11-28 (build 951cb629, a 200 000-token window at
 * 256 039 tokens): every summary of the blocking compaction was refused with
 * `400 invalid params, model "MiniMax-M3.1-Flash" requires adaptive thinking;
 * thinking.type="disabled" (including reasoning.effort=none) is not allowed`,
 * no checkpoint was published, and the turn failed on a window that could not
 * fit. The summarizer sends no thinking level unless it is given one, and the
 * request builder turns a missing level into `thinking: { type: "disabled" }`.
 *
 * The composition is the production one (`createProductUnifiedCompaction` over
 * `createTurnContextWire` with the feed glue between them); the summary
 * request is built by the real pi-ai `anthropic-messages` transport and sent
 * to a local fixture that answers like the provider. The fixture models the
 * provider's rule; it is not acceptance by the live service.
 */

const SESSION = "session-unified-summary-request";
const CONTEXT_WINDOW_TOKENS = 200_000;
const MODEL_MAX_TOKENS = 8192;
const SUMMARY = "The earlier question was answered. Continue with the latest request.";

/** The catalog facts of a model that thinks on every request (`thinking_config.mode: "forced_on"`). */
const FORCED_ON_THINKING = {
  forcedOn: true,
  efforts: ["default", "low", "medium", "high", "xhigh", "max"],
  defaultEffort: "default",
} as const;

interface RecordedRequest {
  readonly model?: string;
  readonly max_tokens?: number;
  readonly thinking?: { readonly type?: string };
  readonly output_config?: { readonly effort?: string };
  readonly [key: string]: unknown;
}

interface Fixture {
  readonly requests: RecordedRequest[];
  /** Model identities the preparation port was asked to build a config for. */
  readonly requestedModels: unknown[];
  readonly contextWire: TurnContextWire;
  /** Methods of the canonical compaction commits, in order. */
  readonly commits: string[];
}

function fixtureSession(modelId: string): SessionRecord {
  return {
    sessionId: SESSION,
    agentName: "fixture",
    workspaceDir: "/tmp/unified-summary-request-fixture",
    runtime: "v2",
    sessionType: "standard",
    sessionKind: "session",
    archived: false,
    status: "active",
    effectiveModel: `fixture/${modelId}`,
    createdAtMs: 1,
    updatedAtMs: 1,
  } as unknown as SessionRecord;
}

describe("the cold summary request of the unified compaction", () => {
  let server: ReturnType<typeof createServer>;
  let requests: RecordedRequest[];
  /** Whether the provider refuses a request with thinking disabled. */
  let refuseDisabledThinking: boolean;

  beforeEach(async () => {
    requests = [];
    refuseDisabledThinking = false;
    server = createServer(async (request, response) => {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw) as RecordedRequest;
      requests.push(body);
      if (refuseDisabledThinking && body.thinking?.type === "disabled") {
        response.writeHead(400, { "content-type": "application/json" }).end(
          JSON.stringify({
            type: "error",
            error: {
              type: "invalid_request_error",
              message:
                'invalid params, model "fixture-forced-on" requires adaptive thinking; ' +
                'thinking.type="disabled" (including reasoning.effort=none) is not allowed (2013)',
            },
          }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        {
          type: "message_start",
          message: {
            id: "fixture",
            type: "message",
            role: "assistant",
            model: body.model,
            content: [],
            usage: { input_tokens: 10, output_tokens: 0 },
          },
        },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: SUMMARY } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } },
        { type: "message_stop" },
      ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
  });

  afterEach(async () => {
    if (!server?.listening) return;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  /** One provider model of the fixture; `modelId` is what a request body names. */
  function providerModel(modelId: string): Model<"anthropic-messages"> {
    return {
      id: modelId,
      name: "Fixture model",
      api: "anthropic-messages",
      provider: "fixture",
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      reasoning: true,
      compat: { forceAdaptiveThinking: true },
      input: ["text"],
      contextWindow: CONTEXT_WINDOW_TOKENS,
      maxTokens: MODEL_MAX_TOKENS,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
  }

  /**
   * The production assembly over the canonical `compact` port (recording). The
   * preparation port resolves the real pi-ai transport against the fixture,
   * and it picks the model the way a turn does (`selectRequestedModel`,
   * session-model-selection.ts): the model the request named, else the
   * session's own model.
   */
  function compose(options: {
    /** The model the turn runs on (the wire seed's model). */
    readonly modelId: string;
    /** The session's own model; the turn's model when the request named none. */
    readonly sessionModelId?: string;
    /** The model the request named for the turn, when it named one. */
    readonly selection?: {
      readonly providerId: string;
      readonly modelId: string;
      readonly contextLimit?: number;
    };
    /** The catalog fact of the seed model, as the production composition reads it. */
    readonly thinking?: { readonly forcedOn: boolean };
    /** The thinking level the turn runs with. */
    readonly seedThinkingLevel?: string;
  }): Fixture {
    const model = providerModel(options.modelId);
    const sessionModelId = options.sessionModelId ?? options.modelId;
    const requestedModels: unknown[] = [];
    const commits: string[] = [];
    const canonicalStore: { messages: unknown[] } = { messages: [] };
    const unifiedCompaction = createProductUnifiedCompaction({
      sessions: { get: async (id) => (id === SESSION ? fixtureSession(sessionModelId) : undefined) },
      agents: {
        getExecutionSnapshot: async () => ({ agentName: "fixture", systemPrompt: "fixture prompt" }),
      } as AgentExecutionSource,
      preparation: {
        buildAgentConfig: async (input: { readonly model?: { readonly model_id?: string } }) => {
          requestedModels.push(input.model);
          return { model: input.model };
        },
        resolveModel: async ({ agentConfig }: { agentConfig: { model?: { model_id?: string } } }) => ({
          model: providerModel(agentConfig.model?.model_id ?? sessionModelId),
          apiKey: "synthetic-key",
          streamFn: streamSimple,
        }),
      } as unknown as ProductionAgentPreparation,
      canonicalHistory: {
        readActive: async () => ({ messages: [...canonicalStore.messages], identityVector: [] }),
        compact: async (change) => {
          canonicalStore.messages = [...change.messages];
          commits.push(change.method);
          return change;
        },
      },
      ...(options.thinking === undefined ? {} : { modelThinking: () => options.thinking }),
    });
    const wire = createTurnContextWire({ compactionFor: unifiedCompaction.compactionFor });
    const contextWire: TurnContextWire = {
      ...wire,
      seed: (input) => {
        canonicalStore.messages = [...input.messages];
        unifiedCompaction.observeSeed(input);
        wire.seed(input);
      },
      observeCommit: (change) => {
        canonicalStore.messages =
          change.reason === "replaceMessages"
            ? [...change.messages]
            : [...canonicalStore.messages, ...change.messages];
        unifiedCompaction.observeCommit(change);
        wire.observeCommit(change);
      },
    };
    contextWire.seed({
      sessionId: SESSION,
      // A window past the blocking line whose earlier turn can be summarized.
      messages: [
        { role: "user", content: "An earlier question, answered at length.", timestamp: 1 },
        {
          role: "assistant",
          content: [{ type: "text", text: "x".repeat(120_000) }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          stopReason: "stop",
          timestamp: 2,
          usage: {
            input: 100,
            output: 10,
            cacheRead: 185_000,
            cacheWrite: 0,
            totalTokens: 185_110,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
        { role: "user", content: "Continue from here.", timestamp: 3 },
      ],
      model: {
        provider: model.provider,
        modelId: model.id,
        contextWindowTokens: CONTEXT_WINDOW_TOKENS,
        maxOutputTokens: MODEL_MAX_TOKENS,
        ...(options.selection === undefined ? {} : { selection: options.selection }),
        ...(options.seedThinkingLevel === undefined ? {} : { thinkingLevel: options.seedThinkingLevel }),
      },
    });
    return { requests, requestedModels, contextWire, commits };
  }

  it("a model that thinks on every request gets its cheapest effort, not disabled thinking", async () => {
    refuseDisabledThinking = true;
    const fixture = compose({ modelId: "fixture-forced-on", thinking: FORCED_ON_THINKING });
    expect(fixture.contextWire.compactionBarrier(SESSION)!.evaluate().level).toBe("blocking");

    const checkpoint = await fixture.contextWire.compactionBarrier(SESSION)!.runBlocking();

    // The LLM wrote the summary; the deterministic fallback did not.
    expect(checkpoint).toMatchObject({ messagesBefore: 3 });
    expect(checkpoint).not.toHaveProperty("deterministic");
    expect(fixture.commits).toEqual(["llm_checkpoint"]);
    // One request, and the provider accepted the thinking it carried.
    expect(fixture.requests).toHaveLength(1);
    expect(fixture.requests[0]!.thinking).toMatchObject({ type: "adaptive" });
    expect(fixture.requests[0]!.output_config).toEqual({ effort: "low" });
  });

  it("the turn's own thinking level does not raise the price of the summary", async () => {
    const fixture = compose({
      modelId: "fixture-forced-on",
      thinking: FORCED_ON_THINKING,
      seedThinkingLevel: "high",
    });
    await fixture.contextWire.compactionBarrier(SESSION)!.runBlocking();
    expect(fixture.requests[0]!.output_config).toEqual({ effort: "low" });
  });

  it("a model that accepts disabled thinking keeps the cheapest setting there is", async () => {
    const fixture = compose({ modelId: "fixture-switchable", thinking: { forcedOn: false } });
    await fixture.contextWire.compactionBarrier(SESSION)!.runBlocking();
    expect(fixture.requests).toHaveLength(1);
    expect(fixture.requests[0]!.thinking).toEqual({ type: "disabled" });
    expect(fixture.requests[0]).not.toHaveProperty("output_config");
    expect(fixture.commits).toEqual(["llm_checkpoint"]);
  });

  it("goes to the model the request named for the turn, not to the session's default model", async () => {
    // Live on 2026-11-28: the turn ran on MiniMax-M2.7 (`--model`), the
    // attempt key named M2.7, and the summary request named the profile's
    // default model, MiniMax-M3.1-Flash. The summarizer is bound to the turn's
    // model by its budgets, its attempt key and its billing attribution; the
    // request has to reach that model.
    const fixture = compose({
      modelId: "fixture-run-model",
      sessionModelId: "default-model",
      selection: { providerId: "fixture", modelId: "fixture-run-model", contextLimit: CONTEXT_WINDOW_TOKENS },
    });
    await fixture.contextWire.compactionBarrier(SESSION)!.runBlocking();

    expect(fixture.requestedModels).toEqual([
      { provider_id: "fixture", model_id: "fixture-run-model", contextLimit: CONTEXT_WINDOW_TOKENS },
    ]);
    expect(fixture.requests).toHaveLength(1);
    expect(fixture.requests[0]!.model).toBe("fixture-run-model");
    expect(fixture.commits).toEqual(["llm_checkpoint"]);
  });

  it("a turn on the session's own model keeps summarizing on it", async () => {
    const fixture = compose({ modelId: "default-model" });
    await fixture.contextWire.compactionBarrier(SESSION)!.runBlocking();

    expect(fixture.requestedModels).toEqual([undefined]);
    expect(fixture.requests[0]!.model).toBe("default-model");
  });
});

describe("unified compaction summary timeout, cancellation, and recovery footer", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  function makeCompactionFixture(options: {
    readonly summaryTimeoutMs?: number;
    readonly resolveRecoveryEventLog?: Parameters<typeof createProductUnifiedCompaction>[0]["resolveRecoveryEventLog"];
    readonly streamFn: (
      model: Model<"anthropic-messages">,
      context: unknown,
      streamOptions: { readonly signal?: AbortSignal } | undefined,
    ) => Promise<{ result: () => Promise<unknown> }>;
  }) {
    const model: Model<"anthropic-messages"> = {
      id: "fixture-model",
      name: "Fixture model",
      api: "anthropic-messages",
      provider: "fixture",
      baseUrl: "http://127.0.0.1:1",
      reasoning: false,
      input: ["text"],
      contextWindow: CONTEXT_WINDOW_TOKENS,
      maxTokens: MODEL_MAX_TOKENS,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const canonicalStore: { messages: unknown[] } = { messages: [] };
    const commits: Array<{ readonly method: string; readonly summary: string; readonly compactionId: string }> = [];
    const unifiedCompaction = createProductUnifiedCompaction({
      sessions: { get: async (id) => (id === SESSION ? fixtureSession(model.id) : undefined) },
      agents: {
        getExecutionSnapshot: async () => ({ agentName: "fixture", systemPrompt: "fixture prompt" }),
      } as AgentExecutionSource,
      preparation: {
        buildAgentConfig: async () => ({}),
        resolveModel: async () => ({
          model,
          apiKey: "synthetic-key",
          streamFn: options.streamFn,
        }),
      } as unknown as ProductionAgentPreparation,
      canonicalHistory: {
        readActive: async () => ({ messages: [...canonicalStore.messages], identityVector: [] }),
        compact: async (change) => {
          canonicalStore.messages = [...change.messages];
          commits.push({
            method: change.method,
            summary: change.summary,
            compactionId: change.compactionId,
          });
          return change;
        },
      },
      proactiveDisabled: () => true,
      ...(options.summaryTimeoutMs !== undefined ? { summaryTimeoutMs: options.summaryTimeoutMs } : {}),
      ...(options.resolveRecoveryEventLog !== undefined
        ? { resolveRecoveryEventLog: options.resolveRecoveryEventLog }
        : {}),
    });
    const wire = createTurnContextWire({ compactionFor: unifiedCompaction.compactionFor });
    const contextWire: TurnContextWire = {
      ...wire,
      seed: (input) => {
        canonicalStore.messages = [...input.messages];
        unifiedCompaction.observeSeed(input);
        wire.seed(input);
      },
      observeCommit: (change) => {
        canonicalStore.messages =
          change.reason === "replaceMessages"
            ? [...change.messages]
            : [...canonicalStore.messages, ...change.messages];
        unifiedCompaction.observeCommit(change);
        wire.observeCommit(change);
      },
    };
    contextWire.seed({
      sessionId: SESSION,
      messages: [
        { role: "user", content: "Earlier question.", timestamp: 1 },
        {
          role: "assistant",
          content: [{ type: "text", text: "x".repeat(120_000) }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          stopReason: "stop",
          timestamp: 2,
          usage: {
            input: 100,
            output: 10,
            cacheRead: 185_000,
            cacheWrite: 0,
            totalTokens: 185_110,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
        { role: "user", content: "Continue.", timestamp: 3 },
      ],
      model: {
        provider: model.provider,
        modelId: model.id,
        contextWindowTokens: CONTEXT_WINDOW_TOKENS,
        maxOutputTokens: MODEL_MAX_TOKENS,
      },
    });
    return { contextWire, commits, canonicalStore };
  }

  it("defaults the unified summary wall-clock timeout to 300s", () => {
    expect(UNIFIED_SUMMARY_TIMEOUT_MS).toBe(300_000);
  });

  it("aborts a hung summary call with TimeoutError when summaryTimeoutMs elapses", async () => {
    let observedSignal: AbortSignal | undefined;
    const fixture = makeCompactionFixture({
      summaryTimeoutMs: 40,
      streamFn: async (_model, _context, streamOptions) => {
        observedSignal = streamOptions?.signal;
        return {
          result: () =>
            new Promise((_resolve, reject) => {
              const signal = streamOptions?.signal;
              if (!signal) return;
              if (signal.aborted) {
                reject(signal.reason);
                return;
              }
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            }),
        };
      },
    });

    const startedAt = Date.now();
    await expect(fixture.contextWire.compactionBarrier(SESSION)!.runBlocking()).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof Error &&
        (error.name === "TimeoutError" || String(error).toLowerCase().includes("timeout")),
    );
    expect(observedSignal).toBeDefined();
    expect(observedSignal!.aborted).toBe(true);
    expect(observedSignal!.reason?.name).toBe("TimeoutError");
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it("combines caller cancellation with the wall-clock timeout and aborts immediately on cancel", async () => {
    const controller = new AbortController();
    let observedSignal: AbortSignal | undefined;
    const fixture = makeCompactionFixture({
      summaryTimeoutMs: 30_000,
      streamFn: async (_model, _context, streamOptions) => {
        observedSignal = streamOptions?.signal;
        setTimeout(() => controller.abort(new DOMException("Cancelled by caller", "AbortError")), 20);
        return {
          result: () =>
            new Promise((_resolve, reject) => {
              const signal = streamOptions?.signal;
              if (!signal) return;
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            }),
        };
      },
    });

    const startedAt = Date.now();
    await expect(
      fixture.contextWire.compactionBarrier(SESSION)!.runBlocking(controller.signal),
    ).resolves.toBeNull();
    expect(observedSignal).toBeDefined();
    expect(observedSignal!.aborted).toBe(true);
    expect(observedSignal!.reason?.name).toBe("AbortError");
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it("aborts a hung cold sessions.get lookup within summaryTimeoutMs without calling streamFn", async () => {
    let streamCalled = false;
    const model: Model<"anthropic-messages"> = {
      id: "fixture-model",
      name: "Fixture model",
      api: "anthropic-messages",
      provider: "fixture",
      baseUrl: "http://127.0.0.1:1",
      reasoning: false,
      input: ["text"],
      contextWindow: CONTEXT_WINDOW_TOKENS,
      maxTokens: MODEL_MAX_TOKENS,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const unifiedCompaction = createProductUnifiedCompaction({
      sessions: { get: () => new Promise<undefined>(() => undefined) },
      agents: {
        getExecutionSnapshot: async () => ({ agentName: "fixture", systemPrompt: "fixture prompt" }),
      } as AgentExecutionSource,
      preparation: {
        buildAgentConfig: async () => ({}),
        resolveModel: async () => ({
          model,
          apiKey: "synthetic-key",
          streamFn: async () => {
            streamCalled = true;
            throw new Error("must not be called after sessions.get timeout");
          },
        }),
      } as unknown as ProductionAgentPreparation,
      canonicalHistory: {
        readActive: async () => ({ messages: [], identityVector: [] }),
        compact: async (change) => change,
      },
      proactiveDisabled: () => true,
      summaryTimeoutMs: 25,
    });
    const wire = createTurnContextWire({ compactionFor: unifiedCompaction.compactionFor });
    unifiedCompaction.observeSeed({
      sessionId: SESSION,
      messages: [
        { role: "user", content: "Earlier question.", timestamp: 1 },
        {
          role: "assistant",
          content: [{ type: "text", text: "x".repeat(120_000) }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          stopReason: "stop",
          timestamp: 2,
          usage: {
            input: 100,
            output: 10,
            cacheRead: 185_000,
            cacheWrite: 0,
            totalTokens: 185_110,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
        { role: "user", content: "Continue.", timestamp: 3 },
      ],
      model: {
        provider: model.provider,
        modelId: model.id,
        contextWindowTokens: CONTEXT_WINDOW_TOKENS,
        maxOutputTokens: MODEL_MAX_TOKENS,
      },
    });
    wire.seed({ sessionId: SESSION, messages: [] });

    const startedAt = Date.now();
    await expect(wire.compactionBarrier(SESSION)!.runBlocking()).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof Error &&
        (error.name === "TimeoutError" || String(error).toLowerCase().includes("timeout")),
    );
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(streamCalled).toBe(false);
  });

  it("aborts a hung cold resolveModel lookup and an uncooperative streamFn within summaryTimeoutMs", async () => {
    const model: Model<"anthropic-messages"> = {
      id: "fixture-model",
      name: "Fixture model",
      api: "anthropic-messages",
      provider: "fixture",
      baseUrl: "http://127.0.0.1:1",
      reasoning: false,
      input: ["text"],
      contextWindow: CONTEXT_WINDOW_TOKENS,
      maxTokens: MODEL_MAX_TOKENS,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const buildWith = (
      resolveModel: ProductionAgentPreparation["resolveModel"],
    ) => {
      const unifiedCompaction = createProductUnifiedCompaction({
        sessions: { get: async (id) => (id === SESSION ? fixtureSession(model.id) : undefined) },
        agents: {
          getExecutionSnapshot: async () => ({ agentName: "fixture", systemPrompt: "fixture prompt" }),
        } as AgentExecutionSource,
        preparation: {
          buildAgentConfig: async () => ({}),
          resolveModel,
        } as unknown as ProductionAgentPreparation,
        canonicalHistory: {
          readActive: async () => ({ messages: [], identityVector: [] }),
          compact: async (change) => change,
        },
        proactiveDisabled: () => true,
        summaryTimeoutMs: 25,
      });
      const wire = createTurnContextWire({ compactionFor: unifiedCompaction.compactionFor });
      unifiedCompaction.observeSeed({
        sessionId: SESSION,
        messages: [
          { role: "user", content: "Earlier.", timestamp: 1 },
          {
            role: "assistant",
            content: [{ type: "text", text: "x".repeat(120_000) }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            stopReason: "stop",
            timestamp: 2,
            usage: {
              input: 100,
              output: 10,
              cacheRead: 185_000,
              cacheWrite: 0,
              totalTokens: 185_110,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          },
          { role: "user", content: "Continue.", timestamp: 3 },
        ],
        model: {
          provider: model.provider,
          modelId: model.id,
          contextWindowTokens: CONTEXT_WINDOW_TOKENS,
          maxOutputTokens: MODEL_MAX_TOKENS,
        },
      });
      wire.seed({ sessionId: SESSION, messages: [] });
      return wire;
    };

    const hungResolve = buildWith(() => new Promise<never>(() => undefined));
    const t1 = Date.now();
    await expect(hungResolve.compactionBarrier(SESSION)!.runBlocking()).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof Error &&
        (error.name === "TimeoutError" || String(error).toLowerCase().includes("timeout")),
    );
    expect(Date.now() - t1).toBeLessThan(1_000);

    const uncooperativeStream = buildWith(async () => ({
      model,
      apiKey: "synthetic-key",
      // Deliberately ignores streamOptions.signal.
      streamFn: async () => ({
        result: () => new Promise<never>(() => undefined),
      }),
    }));
    const t2 = Date.now();
    await expect(uncooperativeStream.compactionBarrier(SESSION)!.runBlocking()).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof Error &&
        (error.name === "TimeoutError" || String(error).toLowerCase().includes("timeout")),
    );
    expect(Date.now() - t2).toBeLessThan(1_000);
  });

  it("does not emit late usage or overwrite duration when an uncooperative cold summary resolves after timeout", async () => {
    const usageEvents: unknown[] = [];
    const model: Model<"anthropic-messages"> = {
      id: "fixture-model",
      name: "Fixture model",
      api: "anthropic-messages",
      provider: "fixture",
      baseUrl: "http://127.0.0.1:1",
      reasoning: false,
      input: ["text"],
      contextWindow: CONTEXT_WINDOW_TOKENS,
      maxTokens: MODEL_MAX_TOKENS,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    let releaseLate!: () => void;
    const lateSettled = new Promise<void>((resolve) => {
      releaseLate = resolve;
    });
    const unifiedCompaction = createProductUnifiedCompaction({
      sessions: { get: async (id) => (id === SESSION ? fixtureSession(model.id) : undefined) },
      agents: {
        getExecutionSnapshot: async () => ({ agentName: "fixture", systemPrompt: "fixture prompt" }),
      } as AgentExecutionSource,
      preparation: {
        buildAgentConfig: async () => ({}),
        resolveModel: async () => ({
          model,
          apiKey: "synthetic-key",
          streamFn: async () => ({
            result: async () => {
              await new Promise((resolve) => setTimeout(resolve, 60));
              releaseLate();
              return {
                role: "assistant",
                content: [{ type: "text", text: "late summary" }],
                stopReason: "stop",
                usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 },
              };
            },
          }),
        }),
      } as unknown as ProductionAgentPreparation,
      canonicalHistory: {
        readActive: async () => ({ messages: [], identityVector: [] }),
        compact: async (change) => change,
      },
      proactiveDisabled: () => true,
      summaryTimeoutMs: 20,
      onCompactionUsage: (event) => usageEvents.push(event),
    });
    const wire = createTurnContextWire({ compactionFor: unifiedCompaction.compactionFor });
    unifiedCompaction.observeSeed({
      sessionId: SESSION,
      messages: [
        { role: "user", content: "Earlier.", timestamp: 1 },
        {
          role: "assistant",
          content: [{ type: "text", text: "x".repeat(120_000) }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          stopReason: "stop",
          timestamp: 2,
          usage: {
            input: 100,
            output: 10,
            cacheRead: 185_000,
            cacheWrite: 0,
            totalTokens: 185_110,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
        { role: "user", content: "Continue.", timestamp: 3 },
      ],
      model: {
        provider: model.provider,
        modelId: model.id,
        contextWindowTokens: CONTEXT_WINDOW_TOKENS,
        maxOutputTokens: MODEL_MAX_TOKENS,
      },
    });
    wire.seed({ sessionId: SESSION, messages: [] });

    await expect(wire.compactionBarrier(SESSION)!.runBlocking()).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof Error &&
        (error.name === "TimeoutError" || String(error).toLowerCase().includes("timeout")),
    );
    // Wait for the uncooperative promise to resolve after deadline.
    await lateSettled;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(usageEvents).toEqual([]);
  });

  it("resolves only recoverable history entries for the target session and rejects other sessions, non-history rows, live messages.jsonl, and empty DBs", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ncode-recovery-footer-"));
    tempDirs.push(dataDir);
    const session = fixtureSession("fixture-model");

    // Nothing on disk yet -> undefined.
    expect(
      await resolveSessionRecoveryEventLog({
        dataDir,
        sessionId: SESSION,
        getSession: async () => session,
      }),
    ).toBeUndefined();

    // Live messages.jsonl is replaced in place on compaction -> never referenced.
    const jsonlPath = resolveSessionHistoryPaths(dataDir, session).messages;
    await mkdir(dirname(jsonlPath), { recursive: true });
    await writeFile(jsonlPath, '{"role":"user","content":"live"}\n', "utf8");
    expect(
      await resolveSessionRecoveryEventLog({
        dataDir,
        sessionId: SESSION,
        getSession: async () => session,
      }),
    ).toBeUndefined();

    // Empty monolith sqlite-zstd DB (head === 0) -> undefined.
    const durableDir = join(dataDir, "durable-history");
    const monolith = SqliteZstdBackend.open(durableDir);
    monolith.close();
    expect(
      await resolveSessionRecoveryEventLog({
        dataDir,
        sessionId: SESSION,
        getSession: async () => session,
      }),
    ).toBeUndefined();

    // Monolith DB containing ONLY another session's history row -> undefined for target session.
    const monolithOther = SqliteZstdBackend.open(durableDir);
    await monolithOther.appendBatch([
      {
        id: "other-session|full|seed|r1",
        kind: "history.v1.full",
        payload: { sessionId: "other-session", reason: "seed", envelopes: [] },
      },
    ]);
    monolithOther.close();
    expect(
      await resolveSessionRecoveryEventLog({
        dataDir,
        sessionId: SESSION,
        getSession: async () => session,
      }),
    ).toBeUndefined();

    // Populated monolith with target session's real non-empty history entry -> resolved.
    const monolithTarget = SqliteZstdBackend.open(durableDir);
    await monolithTarget.appendBatch([
      {
        id: `${SESSION}|full|seed|r1`,
        kind: "history.v1.full",
        payload: {
          sessionId: SESSION,
          reason: "seed",
          envelopes: [{ message_id: "m1", message: { role: "user", content: "monolith" } }],
        },
      },
    ]);
    monolithTarget.close();
    expect(
      await resolveSessionRecoveryEventLog({
        dataDir,
        sessionId: SESSION,
        getSession: async () => session,
      }),
    ).toEqual({ path: join(durableDir, "sessions.g1.db"), format: "sqlite-zstd" });

    // Per-session DB containing only an empty legacy full seed (envelopes: []), summary metadata,
    // or an orphaned history.v2.seed.commit (count=1 with no begin/chunks) must not shadow the
    // populated monolith DB.
    const sessionLogDir = join(durableDir, "sessions", safeHistoryPathSegment(SESSION));
    const nonHistorySessionDb = SqliteZstdBackend.open(sessionLogDir);
    await nonHistorySessionDb.appendBatch([
      {
        id: `${SESSION}|driver|state|1`,
        kind: "mcode.usage",
        payload: { sessionId: SESSION, kind: "summary" },
      },
      {
        id: `${SESSION}|full|empty|r0`,
        kind: "history.v1.full",
        payload: { sessionId: SESSION, reason: "seed", envelopes: [] },
      },
      {
        id: `${SESSION}|cmp|c1|summary`,
        kind: "history.v2.compaction.summary",
        payload: { sessionId: SESSION, compactionId: "c1", text: "summary only", tokensBefore: 10 },
      },
      {
        id: seedCommitEntryId(SESSION, "orphan-import"),
        kind: SEED_COMMIT_KIND,
        payload: {
          sessionId: SESSION,
          importId: "orphan-import",
          chunkCount: 1,
          count: 1,
          activeRevision: "sha256:orphan",
          rootDigest: "orphan",
          casManifestDigest: null,
        },
      },
    ]);
    nonHistorySessionDb.close();
    expect(
      await resolveSessionRecoveryEventLog({
        dataDir,
        sessionId: SESSION,
        getSession: async () => session,
      }),
    ).toEqual({ path: join(durableDir, "sessions.g1.db"), format: "sqlite-zstd" });

    // Complete verified chunked seed import (begin + chunk + commit with matching digest & revision)
    // in the per-session sqlite-zstd DB takes precedence over the monolith.
    const importId = "valid-import-1";
    const seedEnvelope = {
      message_id: "msg-seed-1",
      turn_id: "turn-seed-1",
      message: {
        role: "user" as const,
        content: "COMPLETE_SEED_IMPORT_MARKER",
        timestamp: 1,
      },
    };
    const decodedSeed = decodeCanonicalHistoryEnvelope(seedEnvelope);
    const activeRevision = canonicalActiveHistoryRevision([decodedSeed]);
    const chunkDigest = seedChunkDigest([JSON.stringify(decodedSeed)]);
    const rootDigest = seedRootDigest([chunkDigest]);
    const perSession = SqliteZstdBackend.open(sessionLogDir);
    await perSession.appendBatch([
      {
        id: seedBeginEntryId(SESSION, importId),
        kind: SEED_BEGIN_KIND,
        payload: {
          sessionId: SESSION,
          importId,
          sourceFingerprint: "fp-1",
          mappingVersion: SEED_MAPPING_VERSION,
          expectedCount: 1,
          reason: "seed",
        },
      },
      {
        id: seedChunkEntryId(SESSION, importId, 1, chunkDigest),
        kind: SEED_CHUNK_KIND,
        payload: {
          sessionId: SESSION,
          importId,
          chunkNo: 1,
          sourceCursor: 1,
          count: 1,
          digest: chunkDigest,
          envelopes: [decodedSeed],
        },
      },
      {
        id: seedCommitEntryId(SESSION, importId),
        kind: SEED_COMMIT_KIND,
        payload: {
          sessionId: SESSION,
          importId,
          chunkCount: 1,
          count: 1,
          activeRevision,
          rootDigest,
          casManifestDigest: null,
        },
      },
    ]);
    perSession.close();
    expect(
      await resolveSessionRecoveryEventLog({
        dataDir,
        sessionId: SESSION,
        getSession: async () => session,
      }),
    ).toEqual({ path: join(sessionLogDir, "sessions.g1.db"), format: "sqlite-zstd" });
  });

  it("appends a compact deterministic recovery footer to standard summaries pointing to recoverable rows, skips deterministic fallbacks, and adjusts token counts", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ncode-summary-footer-"));
    tempDirs.push(dataDir);
    const sessionLogDir = join(dataDir, "durable-history", "sessions", safeHistoryPathSegment(SESSION));
    const replayableEnvelope = decodeCanonicalHistoryEnvelope({
      message_id: "msg-pre-1",
      turn_id: "turn-pre-1",
      message: {
        role: "user",
        content: "PRE_COMPACTION_MARKER_XYZ",
        timestamp: 1,
      },
    });
    const backend = SqliteZstdBackend.open(sessionLogDir);
    await backend.appendBatch([
      {
        id: `${SESSION}|append|pre-1|1`,
        kind: "history.v1.append",
        payload: { sessionId: SESSION, envelopes: [replayableEnvelope] },
      },
    ]);
    backend.close();
    const expectedDbPath = join(sessionLogDir, "sessions.g1.db");

    const standardFixture = makeCompactionFixture({
      resolveRecoveryEventLog: (sessionId) =>
        resolveSessionRecoveryEventLog({
          dataDir,
          sessionId,
          getSession: async () => fixtureSession("fixture-model"),
        }),
      streamFn: async () => ({
        result: async () => ({
          role: "assistant",
          content: [{ type: "text", text: SUMMARY }],
          stopReason: "stop",
          usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20 },
        }),
      }),
    });

    const checkpoint = await standardFixture.contextWire.compactionBarrier(SESSION)!.runBlocking();
    expect(checkpoint).not.toBeNull();
    expect(standardFixture.commits).toHaveLength(1);
    const commit = standardFixture.commits[0]!;
    expect(commit.method).toBe("llm_checkpoint");
    expect(commit.summary).toContain(SUMMARY);
    expect(commit.summary).toContain(
      `<event-log-recovery>path=${expectedDbPath} format=sqlite-zstd tables=batches,entries,meta compaction=${commit.compactionId} (read-only archive of pre-compaction messages)</event-log-recovery>`,
    );
    expect(checkpoint!.summary).toBe(commit.summary);
    const baseSummaryTokens = Math.ceil(SUMMARY.length / 4);
    expect(checkpoint!.summaryTokens).toBeGreaterThan(baseSummaryTokens);
    expect(checkpoint!.tokensAfter).toBeGreaterThan(baseSummaryTokens);

    // Actually reopen the path named in the footer and confirm the replayable envelope is recoverable.
    const pathMatch = /<event-log-recovery>path=([^ ]+) format=sqlite-zstd /.exec(commit.summary);
    expect(pathMatch?.[1]).toBe(expectedDbPath);
    const reader = SqliteZstdBackend.open(dirname(pathMatch![1]!), { readonly: true });
    try {
      const rows = reader.readDelta(0, 1024 * 1024);
      expect(rows.length).toBeGreaterThan(0);
      const envelopes = (rows[0]!.payload as { envelopes: unknown[] }).envelopes;
      const decoded = decodeCanonicalHistoryEnvelope(envelopes[0]);
      expect(decoded.message_id).toBe("msg-pre-1");
      expect(JSON.stringify(decoded.message)).toContain("PRE_COMPACTION_MARKER_XYZ");
    } finally {
      reader.close();
    }

    // Deterministic fallback summary omits the footer.
    const fallbackFixture = makeCompactionFixture({
      resolveRecoveryEventLog: (sessionId) =>
        resolveSessionRecoveryEventLog({
          dataDir,
          sessionId,
          getSession: async () => fixtureSession("fixture-model"),
        }),
      streamFn: async () => {
        throw new Error("should not call LLM on deterministic fallback");
      },
    });
    const fallbackCheckpoint = await fallbackFixture.contextWire
      .compactionBarrier(SESSION)!
      .runBlocking(undefined, { force: true, deterministic: true });
    expect(fallbackCheckpoint).not.toBeNull();
    expect(fallbackFixture.commits[0]!.method).toBe("deterministic_fallback");
    expect(fallbackFixture.commits[0]!.summary).not.toContain("<event-log-recovery>");
  });
});
