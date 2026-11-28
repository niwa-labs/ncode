import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

// pi 48c8f322: `streamSimple` lives in the pi-ai `./compat` entry, not the root index.
import { streamSimple, type Model } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createProductUnifiedCompaction } from "../../src/service/turn-system/compaction/product-unified-compaction.js";
import {
  createTurnContextWire,
  type TurnContextWire,
} from "../../src/service/turn-system/compaction/context-wire.js";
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
            cacheRead: 159_990,
            cacheWrite: 0,
            totalTokens: 160_100,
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
