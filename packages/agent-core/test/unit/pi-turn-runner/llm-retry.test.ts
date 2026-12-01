import { describe, expect, it, vi } from "vitest";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Context,
  Model,
} from "@earendil-works/pi-ai";
import {
  LLM_ERROR_CODES,
  classifyLLMRequestRejectionMessage,
  isLLMDeterministicRequestRejection,
  isLLMImageLimitMessage,
  normalizeLLMError,
} from "@mavis/shared/llm-error-classifier";
import {
  DEFAULT_LLM_REPLY_GUARD_POLICY,
  DEFAULT_LLM_RETRY_POLICY,
  LLM_RETRY_REQUEST_SETTLED_OBSERVER,
  LLM_STREAM_FAILURE_DIAGNOSTIC_TYPE,
  isEmptyResponse,
  readStreamFailureCode,
  withLLMRetry,
  type LLMCallSettledEvent,
  type LLMRequestSettledEvent,
  type LLMRetryEvent,
} from "../../../src/pi-turn-runner/llm-retry.js";
import type { LLMNetworkRecovery } from "../../../src/pi-turn-runner/network-recovery.js";
import { TurnMetricsRecorder } from "../../../src/pi-turn-runner/metrics.js";

function fakeModel(provider = "fake-provider"): Model<any> {
  return {
    id: "fake-model",
    name: "fake-model",
    api: "test-messages",
    provider,
    baseUrl: "https://example.invalid",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8_192,
  } as Model<any>;
}

const CONTEXT: Context = { messages: [] };

function assistant(
  stopReason: AssistantMessage["stopReason"],
  content: AssistantMessage["content"],
  errorMessage?: string,
  usage?: Partial<AssistantMessage["usage"]>,
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "test-messages",
    provider: "fake-provider",
    model: "fake-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      ...(usage ?? {}),
    },
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: 0,
  } as AssistantMessage;
}

function stream(
  events: AssistantMessageEvent[],
  final: AssistantMessage,
): AssistantMessageEventStream {
  return {
    [Symbol.asyncIterator]() {
      let index = 0;
      return {
        async next() {
          if (index < events.length)
            return { value: events[index++], done: false };
          return { value: undefined, done: true };
        },
      } as AsyncIterableIterator<AssistantMessageEvent>;
    },
    async result() {
      return final;
    },
  } as unknown as AssistantMessageEventStream;
}

function successStream(text: string): AssistantMessageEventStream {
  const empty = assistant("stop", []);
  const partial = assistant("stop", [{ type: "text", text }]);
  const final = assistant("stop", [{ type: "text", text }]);
  return stream(
    [
      { type: "start", partial: empty },
      { type: "text_start", contentIndex: 0, partial: empty },
      { type: "text_delta", contentIndex: 0, delta: text, partial },
      { type: "text_end", contentIndex: 0, content: text, partial },
      { type: "done", reason: "stop", message: final },
    ],
    final,
  );
}

function errorStream(
  message: string,
  partialText = "",
  usage?: Partial<AssistantMessage["usage"]>,
): AssistantMessageEventStream {
  const empty = assistant("error", []);
  const content = partialText
    ? [{ type: "text" as const, text: partialText }]
    : [];
  const partial = assistant("error", content);
  const final = assistant("error", content, message, usage);
  return stream(
    [
      { type: "start", partial: empty },
      ...(partialText
        ? ([
            { type: "text_start", contentIndex: 0, partial: empty },
            {
              type: "text_delta",
              contentIndex: 0,
              delta: partialText,
              partial,
            },
          ] satisfies AssistantMessageEvent[])
        : []),
      { type: "error", reason: "error", error: final },
    ],
    final,
  );
}

async function collectEvents(
  value: Awaited<ReturnType<StreamFn>>,
): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];
  for await (const event of value) events.push(event);
  return events;
}

function retryOptions(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: "session-1",
    turnId: "turn-1",
    scope: "agent" as const,
    generateCallId: () => "call-1",
    random: () => 0,
    nowMs: () => 1_000,
    sleep: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("withLLMRetry", () => {
  it("observes each physical provider request, including a retry that fails first", async () => {
    let attempts = 0;
    const physical: LLMRequestSettledEvent[] = [];
    const inner = (async () => {
      attempts += 1;
      if (attempts === 1) {
        return errorStream("[Error] 429 Too Many Requests", "", {
          input: 11,
          output: 2,
          cacheRead: Number.NaN,
          cacheWrite: 4,
        });
      }
      const final = assistant(
        "stop",
        [{ type: "text", text: "ok" }],
        undefined,
        {
          input: 17,
          output: 3,
          cacheRead: 5,
          cacheWrite: 7,
        },
      );
      return stream([{ type: "done", reason: "stop", message: final }], final);
    }) as StreamFn;
    const wrapped = withLLMRetry(inner, retryOptions());

    const result = await wrapped(fakeModel(), CONTEXT, {
      [LLM_RETRY_REQUEST_SETTLED_OBSERVER]: (event: LLMRequestSettledEvent) => {
        physical.push(event);
      },
    });
    await collectEvents(result);

    expect(physical).toEqual([
      {
        requestAttempt: 1,
        outcome: "error",
        usage: { input: 11, output: 2, cacheRead: 0, cacheWrite: 4 },
        usageComplete: false,
      },
      {
        requestAttempt: 2,
        outcome: "success",
        usage: { input: 17, output: 3, cacheRead: 5, cacheWrite: 7 },
        usageComplete: true,
      },
    ]);
  });

  it("disables provider-native retries so the framework owns the request budget", async () => {
    const maxRetries: Array<number | undefined> = [];
    const inner = ((_model, _context, options) => {
      maxRetries.push(options?.maxRetries);
      return successStream("ok");
    }) as StreamFn;
    const wrapped = withLLMRetry(inner, retryOptions());

    const result = await wrapped(fakeModel(), CONTEXT, { maxRetries: 9 });
    await collectEvents(result);

    expect(maxRetries).toEqual([0]);
  });

  it("discards a pre-commit 429 attempt and exposes only the recovered stream", async () => {
    let attempts = 0;
    const observed: LLMRetryEvent[] = [];
    const settled: LLMCallSettledEvent[] = [];
    const inner = (async () => {
      attempts += 1;
      return attempts === 1
        ? errorStream("[Error] 429 Too Many Requests")
        : successStream("ok");
    }) as StreamFn;
    const sleep = vi.fn(async () => {});
    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        sleep,
        observer: (event: LLMRetryEvent) => observed.push(event),
        onCallSettled: (event: LLMCallSettledEvent) => settled.push(event),
      }),
    );

    const result = await wrapped(fakeModel(), CONTEXT, {});
    const events = await collectEvents(result);

    expect(attempts).toBe(2);
    expect(events.map((event) => event.type)).toEqual([
      "start",
      "text_start",
      "text_delta",
      "text_end",
      "done",
    ]);
    expect(sleep).toHaveBeenCalledWith(2_500, undefined);
    expect(observed).toMatchObject([
      {
        callId: "call-1",
        status: "waiting",
        retryAttempt: 1,
        maxRetries: DEFAULT_LLM_RETRY_POLICY.maxRetries,
        requestAttempt: 2,
        delayMs: 2_500,
        error: { reason: "rate_limited" },
      },
      {
        callId: "call-1",
        status: "recovered",
        retryAttempt: 1,
        maxRetries: DEFAULT_LLM_RETRY_POLICY.maxRetries,
        requestAttempt: 2,
      },
    ]);
    await result.result();
    expect(settled).toMatchObject([
      {
        sessionId: "session-1",
        turnId: "turn-1",
        callId: "call-1",
        scope: "agent",
        provider: "fake-provider",
        model: "fake-model",
        final: { outcome: "success", errorKind: "none" },
        retryTriggered: true,
        retryReason: "rate_limited",
        requestAttempts: 2,
        // Successful calls carry the raw provider buckets; this fixture reports
        // an all-zero usage.
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ]);
  });

  it("settles a successful logical Call with only its normalized tool identities", async () => {
    const final = assistant("toolUse", [
      {
        type: "toolCall",
        id: "tool-1",
        name: "read",
        arguments: { path: "README.md" },
      },
    ]);
    const settled: LLMCallSettledEvent[] = [];
    const wrapped = withLLMRetry(
      (async () =>
        stream(
          [{ type: "done", reason: "toolUse", message: final }],
          final,
        )) as StreamFn,
      retryOptions({
        onCallSettled: (event: LLMCallSettledEvent) => settled.push(event),
      }),
    );

    await (await wrapped(fakeModel(), CONTEXT, {})).result();

    expect(settled[0]?.expectedTools).toEqual([
      { toolCallId: "tool-1", toolName: "read" },
    ]);
    expect(settled[0]).not.toHaveProperty("assistantMessage");
    expect(JSON.stringify(settled[0])).not.toContain("README.md");
  });

  it("does not count a committed retry stream as recovered when its final result fails", async () => {
    let attempts = 0;
    const observed: LLMRetryEvent[] = [];
    const settled: LLMCallSettledEvent[] = [];
    const inner = (async () => {
      attempts += 1;
      return attempts === 1
        ? errorStream("[Error] 429 Too Many Requests")
        : errorStream("ECONNRESET", "partial");
    }) as StreamFn;
    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        observer: (event: LLMRetryEvent) => observed.push(event),
        onCallSettled: (event: LLMCallSettledEvent) => settled.push(event),
      }),
    );

    const result = await wrapped(fakeModel(), CONTEXT, {});
    await collectEvents(result);
    await result.result();

    expect(observed.map((event) => event.status)).toEqual([
      "waiting",
      "recovered",
    ]);
    expect(settled).toMatchObject([
      {
        final: { outcome: "error", errorKind: "network" },
        retryTriggered: true,
        retryReason: "rate_limited",
        requestAttempts: 2,
      },
    ]);
  });

  it.each([2056, 2067])(
    "never retries Token Plan exhaustion status %i even when the outer status looks transient",
    async (statusCode) => {
      let attempts = 0;
      const observed: LLMRetryEvent[] = [];
      const settled: LLMCallSettledEvent[] = [];
      const inner = (async () => {
        attempts += 1;
        return errorStream(
          `[Error] 429 {"status_code":${statusCode},"status_msg":"plan exhausted"}`,
        );
      }) as StreamFn;
      const wrapped = withLLMRetry(
        inner,
        retryOptions({
          observer: (event: LLMRetryEvent) => observed.push(event),
          onCallSettled: (event: LLMCallSettledEvent) => settled.push(event),
        }),
      );

      const result = await wrapped(fakeModel(), CONTEXT, {});
      const events = await collectEvents(result);

      expect(attempts).toBe(1);
      expect(events.at(-1)?.type).toBe("error");
      expect(observed).toEqual([]);
      await result.result();
      expect(settled).toMatchObject([
        {
          final: { outcome: "error", errorKind: "usage_limit" },
          retryTriggered: false,
          requestAttempts: 1,
        },
      ]);
    },
  );

  it("does not report recovered when a retry ends in a non-retryable quota error", async () => {
    let attempts = 0;
    const observed: LLMRetryEvent[] = [];
    const settled: LLMCallSettledEvent[] = [];
    const inner = (async () => {
      attempts += 1;
      return attempts === 1
        ? errorStream("[Error] 429 Too Many Requests")
        : errorStream(
            '[Error] 500 {"status_code":2056,"status_msg":"plan exhausted"}',
          );
    }) as StreamFn;
    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        observer: (event: LLMRetryEvent) => observed.push(event),
        onCallSettled: (event: LLMCallSettledEvent) => settled.push(event),
      }),
    );

    const result = await wrapped(fakeModel(), CONTEXT, {});
    await collectEvents(result);

    expect(attempts).toBe(2);
    expect(observed.map((event) => event.status)).toEqual([
      "waiting",
      "exhausted",
    ]);
    expect(observed.at(-1)?.error).toEqual({
      reason: "usage_limit",
      code: LLM_ERROR_CODES.USAGE_LIMIT_EXCEEDED,
      message: "LLM usage limit reached",
    });
    await expect(result.result()).resolves.toMatchObject({
      errorMessage:
        '[Error] 500 {"status_code":2056,"status_msg":"plan exhausted"}',
    });
    expect(settled).toMatchObject([
      {
        final: { outcome: "error", errorKind: "usage_limit" },
        retryTriggered: true,
        retryReason: "rate_limited",
        requestAttempts: 2,
      },
    ]);
  });

  it.each([
    {
      finalError: "[Error] 401 invalid api key",
      expectedReason: "auth",
      expectedCode: LLM_ERROR_CODES.LLM_AUTH_ERROR,
      expectedMessage: "LLM provider authentication failed",
    },
    {
      // 502/503/504 are retryable availability statuses now (the live
      // "ретраи сломаны" fix), so the terminal-final fixture uses 500 —
      // a mid-processing fault that deliberately stays fail-closed.
      finalError: "[Error] 500 upstream exploded",
      expectedReason: "server_error",
      expectedCode: LLM_ERROR_CODES.LLM_UPSTREAM_ERROR,
      expectedMessage: "LLM provider request failed",
    },
  ])(
    "attributes an exhausted retry to the final $expectedReason failure",
    async ({ finalError, expectedReason, expectedCode, expectedMessage }) => {
      let attempts = 0;
      const observed: LLMRetryEvent[] = [];
      const settled: LLMCallSettledEvent[] = [];
      const inner = (async () => {
        attempts += 1;
        return attempts === 1
          ? errorStream("[Error] 429 Too Many Requests")
          : errorStream(finalError);
      }) as StreamFn;
      const wrapped = withLLMRetry(
        inner,
        retryOptions({
          observer: (event: LLMRetryEvent) => observed.push(event),
          onCallSettled: (event: LLMCallSettledEvent) => settled.push(event),
        }),
      );

      const result = await wrapped(fakeModel(), CONTEXT, {});
      await collectEvents(result);

      expect(attempts).toBe(2);
      expect(observed.at(-1)).toMatchObject({
        status: "exhausted",
        error: {
          reason: expectedReason,
          code: expectedCode,
          message: expectedMessage,
        },
      });
      await expect(result.result()).resolves.toMatchObject({
        errorMessage: finalError,
      });
      expect(settled).toMatchObject([
        {
          final: { outcome: "error", errorKind: expectedReason },
          retryTriggered: true,
          retryReason: "rate_limited",
          requestAttempts: 2,
        },
      ]);
    },
  );

  it("retries a network error thrown before a stream is returned", async () => {
    let attempts = 0;
    const inner = (async () => {
      attempts += 1;
      if (attempts === 1)
        throw Object.assign(new Error("socket reset"), { code: "ECONNRESET" });
      return successStream("ok");
    }) as StreamFn;
    const wrapped = withLLMRetry(inner, retryOptions());

    const result = await wrapped(fakeModel(), CONTEXT, {});
    expect((await collectEvents(result)).at(-1)?.type).toBe("done");
    expect(attempts).toBe(2);
  });

  it("uses one hundred retries by default and emits exhausted after the 101st request", async () => {
    let attempts = 0;
    const observed: LLMRetryEvent[] = [];
    const settled: LLMCallSettledEvent[] = [];
    const sleep = vi.fn(async () => {});
    const inner = (async () => {
      attempts += 1;
      return errorStream("[Error] 529 overloaded");
    }) as StreamFn;
    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        sleep,
        observer: (event: LLMRetryEvent) => observed.push(event),
        onCallSettled: (event: LLMCallSettledEvent) => settled.push(event),
      }),
    );

    const result = await wrapped(fakeModel(), CONTEXT, {});
    await collectEvents(result);

    expect(DEFAULT_LLM_RETRY_POLICY.maxRetries).toBe(100);
    expect(attempts).toBe(101);
    const delays = sleep.mock.calls.map(([delayMs]) => delayMs);
    expect(delays).toHaveLength(100);
    expect(delays.slice(0, 4)).toEqual([2_500, 5_000, 10_000, 15_000]);
    // random is pinned to 0, so every capped attempt sleeps half the cap.
    expect(new Set(delays.slice(6))).toEqual(new Set([15_000]));
    expect(observed.filter((event) => event.status === "waiting")).toHaveLength(
      100,
    );
    expect(observed.at(-1)).toMatchObject({
      status: "exhausted",
      retryAttempt: 100,
      maxRetries: 100,
      requestAttempt: 101,
      error: { reason: "overloaded" },
    });
    await result.result();
    expect(settled).toMatchObject([
      {
        final: { outcome: "error", errorKind: "overloaded" },
        retryTriggered: true,
        retryReason: "overloaded",
        requestAttempts: 101,
      },
    ]);
  });

  it("limits BYOK errors to the default retry budget regardless of error classification", async () => {
    let attempts = 0;
    const inner = (async () => {
      attempts += 1;
      return errorStream("[Error] 401 invalid api key");
    }) as StreamFn;
    const wrapped = withLLMRetry(
      inner,
      retryOptions({ sleep: vi.fn(async () => {}) }),
    );

    const result = await wrapped(fakeModel("minimax_api"), CONTEXT, {});
    await collectEvents(result);

    expect(attempts).toBe(DEFAULT_LLM_RETRY_POLICY.maxRetries + 1);
  });

  // #425: a request the provider deterministically rejects (too many images,
  // invalid_request_error) fails the same way on every resend, so the BYOK
  // retry-all budget only delays the real reason by ~20 seconds.
  it.each([
    ["custom_provider:work", "400 Upstream [invalid_request_error] Too many images in request: 31 > 30"],
    ["minimax_api", "400 Upstream [invalid_request_error] Too many images in request: 31 > 30"],
    ["custom_provider:work", '400 {"type":"invalid_request_error","message":"messages: text content blocks must be non-empty"}'],
    ["fake-provider", "400 Too many images in request: 31 > 30"],
  ])("does not retry a deterministic request rejection from %s: %s", async (provider, message) => {
    let attempts = 0;
    const sleep = vi.fn(async () => {});
    const inner = (async () => {
      attempts += 1;
      return errorStream(message);
    }) as StreamFn;
    const wrapped = withLLMRetry(inner, retryOptions({ sleep }));

    const events = await collectEvents(await wrapped(fakeModel(provider), CONTEXT, {}));

    expect(attempts).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
    const error = events.find((event) => event.type === "error");
    expect(error?.type === "error" ? error.error.errorMessage : undefined).toBe(message);
  });

  // A request that is too large (HTTP 413, request_too_large, the local
  // pre-send body check, or a context-window overflow) is rejected again on
  // every resend; the BYOK retry-all budget used to send it six times.
  it.each([
    ["minimax_api", "413 Request Entity Too Large"],
    ["minimax_api", '413 {"type":"error","error":{"type":"request_too_large","message":"Request exceeds the maximum allowed number of bytes."}}'],
    ["custom_provider:work", "413 Payload Too Large"],
    ["custom_provider:work", "413 status code (no body)"],
    ["minimax_api", "Request body too large: 70000000 bytes exceeds client limit 67108864 bytes."],
    ["minimax_api", "400 invalid params, context window exceeds limit (2013)"],
    ["custom_provider:work", '400 {"error":{"message":"prompt is too long: 600000 tokens > 512000 maximum"}}'],
    ["minimax", "413 Request Entity Too Large"],
    ["minimax", "Request body too large: 70000000 bytes exceeds client limit 67108864 bytes."],
  ])("sends an oversized request from %s only once: %s", async (provider, message) => {
    let attempts = 0;
    const sleep = vi.fn(async () => {});
    const inner = (async () => {
      attempts += 1;
      return errorStream(message);
    }) as StreamFn;
    const wrapped = withLLMRetry(inner, retryOptions({ sleep }));

    const events = await collectEvents(await wrapped(fakeModel(provider), CONTEXT, {}));

    expect(attempts).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
    const error = events.find((event) => event.type === "error");
    expect(error?.type === "error" ? error.error.errorMessage : undefined).toBe(message);
  });

  it.each([
    "[Error] 400 Bad Request",
    "503 Service Unavailable: too many images queued, try again",
    "429 rate limited while processing images",
  ])("keeps the BYOK retry-all budget for transient or unclassified errors: %s", async (message) => {
    let attempts = 0;
    const inner = (async () => {
      attempts += 1;
      return errorStream(message);
    }) as StreamFn;
    const wrapped = withLLMRetry(inner, retryOptions({ sleep: vi.fn(async () => {}) }));

    await collectEvents(await wrapped(fakeModel("custom_provider:work"), CONTEXT, {}));

    expect(attempts).toBe(DEFAULT_LLM_RETRY_POLICY.maxRetries + 1);
  });

  it("keeps the exhausted attempt open when returning its terminal failure stream", async () => {
    const attemptReturns: Array<ReturnType<typeof vi.fn>> = [];
    const inner = (async () => {
      const failed = errorStream("[Error] 529 overloaded");
      const iterator = failed[Symbol.asyncIterator]();
      let cancelled = false;
      const closeAttempt = vi.fn(async () => {
        cancelled = true;
        return { value: undefined, done: true as const };
      });
      attemptReturns.push(closeAttempt);
      return {
        [Symbol.asyncIterator]() {
          return { next: () => iterator.next(), return: closeAttempt };
        },
        async result() {
          if (cancelled) throw new Error("provider stream was cancelled");
          return failed.result();
        },
      } as unknown as AssistantMessageEventStream;
    }) as StreamFn;
    const wrapped = withLLMRetry(
      inner,
      retryOptions({ policy: { maxRetries: 1 }, sleep: vi.fn(async () => {}) }),
    );

    const result = await wrapped(fakeModel(), CONTEXT, {});
    const events = await collectEvents(result);

    expect(events.at(-1)?.type).toBe("error");
    await expect(result.result()).resolves.toMatchObject({
      stopReason: "error",
      errorMessage: "[Error] 529 overloaded",
    });
    expect(attemptReturns).toHaveLength(2);
    expect(attemptReturns[0]).toHaveBeenCalledOnce();
    expect(attemptReturns[1]).not.toHaveBeenCalled();
  });

  it("settles result-only calls when every attempt disconnects before the first token", async () => {
    const disconnect = Object.assign(
      new Error("socket reset before first token"),
      {
        code: "ECONNRESET",
      },
    );
    const settled: LLMCallSettledEvent[] = [];
    let attempts = 0;
    const inner = (async () => {
      attempts += 1;
      return {
        [Symbol.asyncIterator]() {
          return {
            async next(): Promise<IteratorResult<AssistantMessageEvent>> {
              throw disconnect;
            },
          };
        },
        result: () => new Promise<AssistantMessage>(() => {}),
      } as unknown as AssistantMessageEventStream;
    }) as StreamFn;
    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        policy: { maxRetries: 1 },
        sleep: vi.fn(async () => {}),
        onCallSettled: (event: LLMCallSettledEvent) => settled.push(event),
      }),
    );

    const result = await wrapped(fakeModel(), CONTEXT, {});
    const timeout = Symbol("result timeout");
    const outcome = await Promise.race([
      result.result().catch((error: unknown) => error),
      new Promise<symbol>((resolve) => setTimeout(() => resolve(timeout), 100)),
    ]);

    expect(attempts).toBe(2);
    expect(outcome).toBe(disconnect);
    expect(settled).toMatchObject([
      {
        final: { outcome: "error", errorKind: "network" },
        retryTriggered: true,
        retryReason: "network",
        requestAttempts: 2,
      },
    ]);
  });

  it("stops before a backoff that would exceed the retry elapsed-time budget", async () => {
    let attempts = 0;
    const observed: LLMRetryEvent[] = [];
    const sleep = vi.fn(async () => {});
    const inner = (async () => {
      attempts += 1;
      return errorStream("[Error] 429 Too Many Requests");
    }) as StreamFn;
    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        sleep,
        observer: (event: LLMRetryEvent) => observed.push(event),
        policy: { maxRetryElapsedMs: 499 },
      }),
    );

    const result = await wrapped(fakeModel(), CONTEXT, {});
    await collectEvents(result);

    expect(attempts).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(observed).toMatchObject([
      { status: "exhausted", retryAttempt: 0, requestAttempt: 1 },
    ]);
  });

  it("initiates cleanup for a discarded attempt before the next provider request", async () => {
    let attempts = 0;
    const discardedReturn = vi.fn(async () => ({
      value: undefined,
      done: true as const,
    }));
    const inner = (async () => {
      attempts += 1;
      if (attempts > 1) return successStream("ok");
      const failed = errorStream("[Error] 429 Too Many Requests");
      return {
        [Symbol.asyncIterator]() {
          const iterator = failed[Symbol.asyncIterator]();
          return { next: () => iterator.next(), return: discardedReturn };
        },
        result: () => failed.result(),
      } as unknown as AssistantMessageEventStream;
    }) as StreamFn;
    const wrapped = withLLMRetry(inner, retryOptions());

    const result = await wrapped(fakeModel(), CONTEXT, {});
    await collectEvents(result);

    expect(discardedReturn).toHaveBeenCalledOnce();
    expect(attempts).toBe(2);
  });

  it("does not retry a disconnect after a visible text delta has committed", async () => {
    let attempts = 0;
    const observed: LLMRetryEvent[] = [];
    const inner = (async () => {
      attempts += 1;
      return errorStream("ECONNRESET", "partial");
    }) as StreamFn;
    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        observer: (event: LLMRetryEvent) => observed.push(event),
      }),
    );

    const result = await wrapped(fakeModel(), CONTEXT, {});
    const events = await collectEvents(result);

    expect(attempts).toBe(1);
    expect(events.some((event) => event.type === "text_delta")).toBe(true);
    expect(events.at(-1)?.type).toBe("error");
    expect(observed).toEqual([]);
  });

  it.each(["throw", "stream"] as const)(
    "recovers a TLS record failure from %s before output",
    async (failureKind) => {
      let attempts = 0;
      const observed: LLMRetryEvent[] = [];
      const inner = (async () => {
        attempts += 1;
        if (attempts === 1) {
          if (failureKind === "throw") {
            throw Object.assign(new Error("TLS record failure"), {
              code: "ERR_SSL_BAD_RECORD_MAC_ALERT",
            });
          }
          return errorStream("net::ERR_SSL_BAD_RECORD_MAC_ALERT");
        }
        return successStream("recovered");
      }) as StreamFn;
      const wrapped = withLLMRetry(
        inner,
        retryOptions({ observer: (event: LLMRetryEvent) => observed.push(event) }),
      );

      const result = await wrapped(fakeModel("minimax"), CONTEXT, {});
      const events = await collectEvents(result);

      expect(attempts).toBe(2);
      expect(observed.map((event) => event.status)).toEqual(["waiting", "recovered"]);
      expect(observed[0]?.error?.reason).toBe("network");
      expect(events.some((event) => event.type === "error")).toBe(false);
      await expect(result.result()).resolves.toMatchObject({
        stopReason: "stop",
        content: [{ type: "text", text: "recovered" }],
      });
    },
  );

  it("does not retry a TLS record failure after visible output", async () => {
    let attempts = 0;
    const observed: LLMRetryEvent[] = [];
    const inner = (async () => {
      attempts += 1;
      return errorStream("net::ERR_SSL_BAD_RECORD_MAC_ALERT", "partial");
    }) as StreamFn;
    const wrapped = withLLMRetry(
      inner,
      retryOptions({ observer: (event: LLMRetryEvent) => observed.push(event) }),
    );

    const result = await wrapped(fakeModel(), CONTEXT, {});
    const events = await collectEvents(result);

    expect(attempts).toBe(1);
    expect(events.at(-1)?.type).toBe("error");
    expect(observed).toEqual([]);
  });

  it.each(["fake-provider", "custom_provider:work"])(
    "treats a model safety refusal from %s as a terminal content_filter without retrying",
    async (provider) => {
      let attempts = 0;
      const observed: LLMRetryEvent[] = [];
      const settled: LLMCallSettledEvent[] = [];
      const inner = (async () => {
        attempts += 1;
        return errorStream(
          'Model declined the request (stop_reason: refusal; category: cyber): could enable cyber harm, see 500 {"x":1}',
        );
      }) as StreamFn;
      const wrapped = withLLMRetry(
        inner,
        retryOptions({
          observer: (event: LLMRetryEvent) => observed.push(event),
          onCallSettled: (event: LLMCallSettledEvent) => settled.push(event),
        }),
      );

      const result = await wrapped(fakeModel(provider), CONTEXT, {});
      const events = await collectEvents(result);

      expect(attempts).toBe(1);
      expect(observed).toEqual([]);
      expect(events.at(-1)?.type).toBe("error");
      expect((await result.result()).errorMessage).toContain("stop_reason: refusal");
      expect(settled).toMatchObject([
        { retryTriggered: false, final: { outcome: "error", errorKind: "content_filter" } },
      ]);
    },
  );

  // W06 review fix: the pinned adapters carry the provider's raw stop reason on
  // the assistant message (`rawStopReason`) — `refusal` arrives with an
  // ARBITRARY provider explanation as `errorMessage`, and `sensitive` arrives
  // as "Provider stopped with: sensitive". Neither matches the text marker;
  // the structural field is the only reliable signal, and BYOK must not
  // re-send (and re-bill) a request the provider already stopped.
  it.each([
    {
      name: "refusal with provider explanation",
      rawStopReason: "refusal",
      errorMessage: "The assistant declined because company policy forbids weapon instructions.",
    },
    {
      name: "sensitive safety stop",
      rawStopReason: "sensitive",
      errorMessage: "Provider stopped with: sensitive",
    },
  ])(
    "BYOK (minimax_api) treats a structural provider stop ($name) as terminal without retrying",
    async ({ rawStopReason, errorMessage }) => {
      let attempts = 0;
      const settled: LLMCallSettledEvent[] = [];
      const inner = (async () => {
        attempts += 1;
        const final = assistant("error", [], errorMessage);
        (final as { rawStopReason?: string }).rawStopReason = rawStopReason;
        return stream(
          [
            { type: "start", partial: assistant("error", []) },
            { type: "error", reason: "error", error: final },
          ],
          final,
        );
      }) as StreamFn;
      const wrapped = withLLMRetry(
        inner,
        retryOptions({ onCallSettled: (event: LLMCallSettledEvent) => settled.push(event) }),
      );

      const result = await wrapped(fakeModel("minimax_api"), CONTEXT, {});
      const events = await collectEvents(result);

      expect(attempts).toBe(1);
      expect(events.at(-1)?.type).toBe("error");
      expect(settled).toMatchObject([
        { retryTriggered: false, final: { outcome: "error", errorKind: "content_filter" } },
      ]);
    },
  );

  it("commits BYOK streaming after visible output in every host composition", async () => {
    let attempts = 0;
    const observed: LLMRetryEvent[] = [];
    const inner = (async () => {
      attempts += 1;
      return errorStream("[Error] 401 invalid api key", "partial");
    }) as StreamFn;
    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        observer: (event: LLMRetryEvent) => observed.push(event),
        sleep: vi.fn(async () => {}),
      }),
    );

    const result = await wrapped(
      fakeModel("custom_provider:work"),
      CONTEXT,
      {},
    );
    const events = await collectEvents(result);

    expect(attempts).toBe(1);
    expect(events.some((event) => event.type === "text_delta")).toBe(true);
    expect(events.at(-1)?.type).toBe("error");
    expect(observed).toEqual([]);
  });

  it("retries a BYOK provider stream that ended without any message event", async () => {
    let attempts = 0;
    const observed: LLMRetryEvent[] = [];
    const inner = (async () => {
      attempts += 1;
      return attempts === 1
        ? errorStream(
            "Provider stream ended without any message events (rawEventCount=0; messageEventCount=0; firstEventAtMs=none; lastEventAtMs=none; eofAtMs=61000)",
          )
        : successStream("recovered");
    }) as StreamFn;
    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        observer: (event: LLMRetryEvent) => observed.push(event),
        sleep: vi.fn(async () => {}),
      }),
    );

    const result = await wrapped(
      fakeModel("custom_provider:byok-gateway"),
      CONTEXT,
      {},
    );
    const events = await collectEvents(result);

    expect(attempts).toBe(2);
    expect(events.at(-1)?.type).toBe("done");
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect((await result.result()).stopReason).toBe("stop");
    expect(observed).toMatchObject([
      {
        status: "waiting",
        retryAttempt: 1,
        requestAttempt: 2,
        error: { reason: "network" },
      },
      { status: "recovered", retryAttempt: 1, requestAttempt: 2 },
    ]);
  });

  it("returns a BYOK stream before the provider finishes after its first visible delta", async () => {
    const empty = assistant("error", []);
    const partial = assistant("error", [
      { type: "thinking", thinking: "live" },
    ]);
    const final = assistant(
      "error",
      [{ type: "thinking", thinking: "live" }],
      "late disconnect",
    );
    let releaseTail = () => undefined;
    const tail = new Promise<void>((resolve) => {
      releaseTail = resolve;
    });
    let attempts = 0;
    const inner = (async () => {
      attempts += 1;
      let index = 0;
      return {
        [Symbol.asyncIterator]() {
          return {
            async next(): Promise<IteratorResult<AssistantMessageEvent>> {
              index += 1;
              if (index === 1)
                return {
                  value: { type: "start", partial: empty },
                  done: false,
                };
              if (index === 2) {
                return {
                  value: {
                    type: "thinking_delta",
                    contentIndex: 0,
                    delta: "live",
                    partial,
                  },
                  done: false,
                };
              }
              await tail;
              if (index === 3) {
                return {
                  value: { type: "error", reason: "error", error: final },
                  done: false,
                };
              }
              return { value: undefined, done: true };
            },
          };
        },
        async result() {
          await tail;
          return final;
        },
      } as AssistantMessageEventStream;
    }) as StreamFn;
    const order: string[] = [];
    const wrapped = withLLMRetry(
      inner,
      retryOptions({ sleep: vi.fn(async () => {}) }),
    );
    const committed = wrapped(
      fakeModel("custom_provider:work"),
      CONTEXT,
      {},
    ).then((result) => {
      order.push("committed");
      return result;
    });
    setTimeout(() => {
      order.push("tail");
      releaseTail();
    }, 0);

    const result = await committed;
    expect(order[0]).toBe("committed");
    expect(
      (await collectEvents(result)).some(
        (event) => event.type === "thinking_delta",
      ),
    ).toBe(true);
    expect(attempts).toBe(1);
  });

  it("honors a bounded Retry-After response header", async () => {
    let attempts = 0;
    const sleep = vi.fn(async () => {});
    const inner = (async (model, _context, options) => {
      attempts += 1;
      if (attempts === 1) {
        await options?.onResponse?.(
          { status: 429, headers: { "retry-after": "300" } },
          model,
        );
        return errorStream("provider throttled");
      }
      return successStream("ok");
    }) as StreamFn;
    const wrapped = withLLMRetry(inner, retryOptions({ sleep }));

    const result = await wrapped(fakeModel(), CONTEXT, {});
    await collectEvents(result);

    expect(sleep).toHaveBeenCalledWith(30_000, undefined);
  });

  it("cancels an in-flight backoff without starting another request", async () => {
    const controller = new AbortController();
    let attempts = 0;
    const observed: LLMRetryEvent[] = [];
    const settled: LLMCallSettledEvent[] = [];
    const sleep = vi.fn(
      async (_delayMs: number, signal?: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new Error("sleep aborted")),
            { once: true },
          );
        }),
    );
    const inner = (async () => {
      attempts += 1;
      return errorStream("[Error] 429 Too Many Requests");
    }) as StreamFn;
    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        sleep,
        observer: (event: LLMRetryEvent) => observed.push(event),
        onCallSettled: (event: LLMCallSettledEvent) => settled.push(event),
      }),
    );

    const pending = wrapped(fakeModel(), CONTEXT, {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(sleep).toHaveBeenCalledOnce());
    controller.abort("user_stop");

    await expect(pending).rejects.toThrow("sleep aborted");
    expect(attempts).toBe(1);
    expect(observed.at(-1)).toMatchObject({
      status: "cancelled",
      retryAttempt: 1,
      requestAttempt: 2,
    });
    expect(settled).toMatchObject([
      {
        final: { outcome: "abort", errorKind: "abort" },
        retryTriggered: true,
        retryReason: "rate_limited",
        requestAttempts: 1,
      },
    ]);
  });

  it("reports cancellation when the user aborts an active retry attempt", async () => {
    const controller = new AbortController();
    let attempts = 0;
    const observed: LLMRetryEvent[] = [];
    const inner = (async () => {
      attempts += 1;
      if (attempts === 1) return errorStream("[Error] 429 Too Many Requests");
      controller.abort("user_stop");
      throw new DOMException("The operation was aborted", "AbortError");
    }) as StreamFn;
    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        observer: (event: LLMRetryEvent) => observed.push(event),
      }),
    );

    await expect(
      wrapped(fakeModel(), CONTEXT, { signal: controller.signal }),
    ).rejects.toThrow("aborted");
    expect(attempts).toBe(2);
    expect(observed.map((event) => event.status)).toEqual([
      "waiting",
      "cancelled",
    ]);
  });
});

describe("deterministic request rejection classification", () => {
  const rejection = (errorMessage: string, statusCode?: number) =>
    isLLMDeterministicRequestRejection(normalizeLLMError({ errorMessage, statusCode }));

  it("recognises provider image-count limits in common phrasings", () => {
    for (const message of [
      "Upstream [invalid_request_error] Too many images in request: 31 > 30",
      "A maximum of 8 images may be provided in one request.",
      "Number of images exceeds the limit of 20",
      "You can only include at most 100 images",
    ]) {
      expect(isLLMImageLimitMessage(message), message).toBe(true);
      expect(classifyLLMRequestRejectionMessage(message), message).toBe("image_limit");
    }
    expect(isLLMImageLimitMessage("image too large")).toBe(false);
  });

  it("treats image limits and HTTP 400 invalid_request_error as terminal", () => {
    expect(rejection("400 Upstream [invalid_request_error] Too many images in request: 31 > 30")).toBe(true);
    expect(rejection("Too many images in request: 31 > 30")).toBe(true);
    expect(rejection("Too many images", 413)).toBe(true);
    expect(rejection('400 {"type":"invalid_request_error","message":"bad"}')).toBe(true);
    expect(classifyLLMRequestRejectionMessage('400 {"type":"invalid_request_error"}')).toBe("invalid_request");
  });

  it("classifies the BYOK-attributed form the retry loop actually sees", () => {
    // local-runtime-v2 wraps BYOK failures before withLLMRetry inspects them.
    const byok = (detail: string) =>
      `BYOK upstream error: ${JSON.stringify({
        errorCode: LLM_ERROR_CODES.LLM_UPSTREAM_ERROR,
        message: `BYOK provider custom_provider:fixture upstream error: ${detail}`,
        errorSource: "byok_upstream",
        errorDetail: detail,
        errorProviderId: "custom_provider:fixture",
      })}`;
    expect(rejection(byok("400 Upstream [invalid_request_error] Too many images in request: 31 > 30"))).toBe(true);
    expect(rejection(byok('400 {"type":"invalid_request_error","message":"bad"}'))).toBe(true);
    expect(rejection(byok("400 Bad Request"))).toBe(false);
    expect(rejection(byok("503 Service Unavailable"))).toBe(false);
  });

  it("keeps transient, unclassified or ambiguous errors retryable", () => {
    expect(rejection("400 Bad Request")).toBe(false);
    expect(rejection("invalid_request_error: overloaded")).toBe(false);
    expect(rejection("Too many images", 503)).toBe(false);
    expect(rejection("Too many images", 429)).toBe(false);
    expect(rejection("invalid_request_error", 500)).toBe(false);
    expect(rejection("401 invalid api key")).toBe(false);
    expect(classifyLLMRequestRejectionMessage("invalid_request_error without a status")).toBeUndefined();
  });

  it("treats HTTP 413, byte-limit and context-overflow rejections as deterministic", () => {
    const oversized = rejection;
    expect(oversized("413 Request Entity Too Large")).toBe(true);
    expect(oversized("anything", 413)).toBe(true);
    expect(oversized('{"type":"error","error":{"type":"request_too_large","message":"too big"}}')).toBe(true);
    expect(oversized("Request body too large: 9 bytes exceeds client limit 8 bytes.")).toBe(true);
    expect(oversized("400 invalid params, context window exceeds limit (2013)")).toBe(true);
    expect(oversized("prompt is too long: 213462 tokens > 200000 maximum")).toBe(true);
    expect(rejection("413 Payload Too Large")).toBe(true);
  });

  it("does not treat transient or unrelated size-like errors as deterministic", () => {
    const oversized = rejection;
    // The bare MiniMax 2013 code is a generic invalid-params code.
    expect(oversized("400 invalid params (2013)")).toBe(false);
    expect(oversized("400 Bad Request")).toBe(false);
    expect(oversized("prompt is too long", 503)).toBe(false);
    expect(oversized("429 rate limited: request too large for TPM")).toBe(false);
    expect(oversized("Request body too large: timeout while uploading")).toBe(false);
    expect(oversized("401 invalid api key")).toBe(false);
  });

  it("classifies the BYOK-attributed form of an oversized request", () => {
    const byok = (detail: string) =>
      `BYOK upstream error: ${JSON.stringify({
        errorCode: LLM_ERROR_CODES.LLM_UPSTREAM_ERROR,
        message: `BYOK provider custom_provider:fixture upstream error: ${detail}`,
        errorSource: "byok_upstream",
        errorDetail: detail,
        errorProviderId: "custom_provider:fixture",
      })}`;
    expect(rejection(byok("413 Payload Too Large"))).toBe(true);
    expect(rejection(byok("400 invalid params, context window exceeds limit (2013)"))).toBe(true);
    expect(rejection(byok("503 Service Unavailable"))).toBe(false);
  });
});

describe('availability-status retries (the live "ретраи сломаны" fix)', () => {
  it.each([502, 503, 504])(
    'retries a gateway %i (CDN HTML body) and succeeds on the next attempt',
    async (status) => {
      let attempts = 0;
      const inner = (async () => {
        attempts += 1;
        return attempts === 1
          ? errorStream(
              `[Error] ${status} <HTML><HEAD><TITLE>Error</TITLE></HEAD><BODY>An error occurred while processing your request.</BODY></HTML>`,
            )
          : successStream('ok');
      }) as StreamFn;
      const wrapped = withLLMRetry(inner, retryOptions({}));
      const events = await collectEvents(await wrapped(fakeModel(), CONTEXT, {}));
      expect(attempts).toBe(2);
      expect(events.at(-1)).toMatchObject({ type: 'done' });
    },
  );

  // The relayed 50113 ("model provider is temporarily unavailable") carries
  // its code as a TYPED field on the wire object, not in the message text —
  // the decision for that shape is pinned at the classifier level
  // (llm-error-classifier.test.ts > availability statuses), which is the
  // single retry decision point this wrapper consumes.
});

describe('subscription quota waiting', () => {
  it('waits for a weekly reset outside transport deadlines and resumes the same request', async () => {
    let attempts = 0;
    const contexts: unknown[] = [];
    const observed: LLMRetryEvent[] = [];
    const sleep = vi.fn(async () => undefined);
    const resetAtMs = 7 * 24 * 60 * 60_000;
    const wrapped = withLLMRetry((async (_model, context) => {
      contexts.push(context);
      return ++attempts === 1 ? errorStream('[Error] 429 {"status_code":42212,"status_msg":"usage limit reached"}') : successStream('RESUMED');
    }) as StreamFn, retryOptions({ policy: { maxRetries: 0, maxRetryElapsedMs: 1 }, sleep,
      subscriptionQuota: async () => ({ resetAtMs }), observer: (event: LLMRetryEvent) => observed.push(event) }));
    const result = await wrapped(fakeModel('minimax'), CONTEXT, {});
    await collectEvents(result);
    expect((await result.result()).content).toEqual([{ type: 'text', text: 'RESUMED' }]);
    expect(sleep).toHaveBeenCalledWith(resetAtMs - 1000 + 2000, undefined);
    expect(contexts).toEqual([CONTEXT, CONTEXT]);
    expect(contexts[0]).toBe(contexts[1]);
    expect(observed.map((event) => event.status)).toEqual(['waiting', 'recovered']);
    expect(observed[0]?.error?.reason).toBe('usage_limit');
  });
  it('keeps waiting across stale quota rejections with a bounded fallback instead of guessing a reset', async () => {
    let attempts = 0;
    const sleep = vi.fn(async () => undefined);
    const wrapped = withLLMRetry((async () => ++attempts < 3 ? errorStream('status_code: 42212 usage limit exceeded') : successStream('OK')) as StreamFn,
      retryOptions({ policy: { maxRetries: 0 }, sleep, subscriptionQuota: async () => ({}) }));
    await collectEvents(await wrapped(fakeModel('minimax'), CONTEXT, {}));
    expect(attempts).toBe(3);
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([300_000, 300_000]);
  });
  it('Stop cancels a quota wait without sending another request', async () => {
    const controller = new AbortController();
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { started = resolve; });
    const inner = vi.fn(async () => errorStream('status_code: 42212 usage limit exceeded'));
    const observed: LLMRetryEvent[] = [];
    const wrapped = withLLMRetry(inner as StreamFn, retryOptions({ subscriptionQuota: async () => ({}),
      observer: (event: LLMRetryEvent) => observed.push(event), sleep: async (_delay: number, signal: AbortSignal) => {
        started(); return new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')), { once: true }));
      } }));
    const result = wrapped(fakeModel('minimax'), CONTEXT, { signal: controller.signal });
    await waiting; controller.abort();
    await expect(result).rejects.toThrow('Cancelled');
    expect(inner).toHaveBeenCalledTimes(1);
    expect(observed.map((event) => event.status)).toEqual(['waiting', 'cancelled']);
  });
});

it('does not hold background title generation for subscription recovery', async () => {
  const subscriptionQuota = vi.fn(async () => ({}));
  const wrapped = withLLMRetry((async () => errorStream('status_code: 42212 usage limit exceeded')) as StreamFn,
    retryOptions({ scope: 'title', subscriptionQuota }));
  const result = await wrapped(fakeModel('minimax'), CONTEXT, {});
  await collectEvents(result);
  expect((await result.result()).stopReason).toBe('error');
  expect(subscriptionQuota).not.toHaveBeenCalled();
});

it('clears subscription waiting when a later attempt ends with an authentication error', async () => {
  let attempts = 0;
  const observed: LLMRetryEvent[] = [];
  const wrapped = withLLMRetry((async () => ++attempts === 1 ? errorStream('status_code: 42212 usage limit exceeded') : errorStream('[Error] 401 invalid api key')) as StreamFn,
    retryOptions({ subscriptionQuota: async () => ({}), observer: (event: LLMRetryEvent) => observed.push(event) }));
  const result = await wrapped(fakeModel('minimax'), CONTEXT, {});
  await collectEvents(result);
  expect(observed.map((event) => event.status)).toEqual(['waiting', 'exhausted']);
  expect(observed.at(-1)?.error?.reason).toBe('auth');
});

function emptyReplyStream(
  content: AssistantMessage["content"] = [],
  overrides: { api?: string; usage?: Partial<AssistantMessage["usage"]> } = {},
): { stream: AssistantMessageEventStream; final: AssistantMessage } {
  const final = {
    ...assistant("stop", content, undefined, overrides.usage),
    ...(overrides.api ? { api: overrides.api } : {}),
  } as AssistantMessage;
  const start = assistant("stop", []);
  return {
    final,
    stream: stream(
      [
        { type: "start", partial: start },
        { type: "done", reason: "stop", message: final },
      ],
      final,
    ),
  };
}

describe("empty reply re-ask", () => {
  it("asks again for a reply with no text or tool call and returns the next real reply", async () => {
    let attempts = 0;
    const observed: LLMRetryEvent[] = [];
    const settled: LLMCallSettledEvent[] = [];
    const sleep = vi.fn(async () => {});
    const inner = (async () => {
      attempts += 1;
      return attempts === 1 ? emptyReplyStream().stream : successStream("hello");
    }) as StreamFn;
    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        sleep,
        observer: (event: LLMRetryEvent) => observed.push(event),
        onCallSettled: (event: LLMCallSettledEvent) => settled.push(event),
      }),
    );

    const result = await wrapped(fakeModel(), CONTEXT, {});
    const events = await collectEvents(result);
    await result.result();

    expect(attempts).toBe(2);
    expect(sleep.mock.calls.map(([delayMs]) => delayMs)).toEqual([2_500]);
    expect(events.some((event) => event.type === "text_delta")).toBe(true);
    expect(observed).toMatchObject([
      {
        status: "waiting",
        retryAttempt: 1,
        requestAttempt: 2,
        error: { reason: "empty_response", message: "LLM provider returned an empty response" },
      },
      { status: "recovered", retryAttempt: 1, requestAttempt: 2 },
    ]);
    expect(settled).toMatchObject([
      {
        final: { outcome: "success" },
        retryTriggered: true,
        retryReason: "network",
        requestAttempts: 2,
      },
    ]);
  });

  it("accepts the third empty reply as the answer", async () => {
    let attempts = 0;
    const observed: LLMRetryEvent[] = [];
    const inner = (async () => {
      attempts += 1;
      return emptyReplyStream().stream;
    }) as StreamFn;
    const wrapped = withLLMRetry(
      inner,
      retryOptions({ observer: (event: LLMRetryEvent) => observed.push(event) }),
    );

    const result = await wrapped(fakeModel(), CONTEXT, {});
    await collectEvents(result);
    const final = await result.result();

    expect(attempts).toBe(3);
    expect(final).toMatchObject({ stopReason: "stop", content: [] });
    expect(observed.filter((event) => event.status === "waiting")).toHaveLength(2);
    expect(observed.some((event) => event.status === "exhausted")).toBe(false);
  });

  it("charges re-asks to the same budget as transport retries", async () => {
    let attempts = 0;
    const inner = (async () => {
      attempts += 1;
      return attempts === 1 ? errorStream("[Error] 529 overloaded") : emptyReplyStream().stream;
    }) as StreamFn;
    const wrapped = withLLMRetry(inner, retryOptions({ policy: { maxRetries: 2 } }));

    const result = await wrapped(fakeModel(), CONTEXT, {});
    await collectEvents(result);

    // One transport retry plus one re-ask spend both retries; the next empty
    // reply is accepted instead of being asked for a third time.
    expect(attempts).toBe(3);
    expect(await result.result()).toMatchObject({ stopReason: "stop", content: [] });
  });

  it("does not re-ask when the budget for retries is already spent", async () => {
    let attempts = 0;
    const inner = (async () => {
      attempts += 1;
      return emptyReplyStream().stream;
    }) as StreamFn;
    const wrapped = withLLMRetry(inner, retryOptions({ policy: { maxRetries: 0 } }));

    const result = await wrapped(fakeModel(), CONTEXT, {});
    await collectEvents(result);

    expect(attempts).toBe(1);
  });

  it("can be turned off", async () => {
    let attempts = 0;
    const inner = (async () => {
      attempts += 1;
      return emptyReplyStream().stream;
    }) as StreamFn;
    const wrapped = withLLMRetry(inner, retryOptions({ emptyResponseRetries: 0 }));

    await collectEvents(await wrapped(fakeModel(), CONTEXT, {}));

    expect(attempts).toBe(1);
  });

  it("hands the empty reply over, without an error, when the retry window is spent", async () => {
    let attempts = 0;
    const observed: LLMRetryEvent[] = [];
    const sleep = vi.fn(async () => {});
    const inner = (async () => {
      attempts += 1;
      return emptyReplyStream().stream;
    }) as StreamFn;
    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        sleep,
        observer: (event: LLMRetryEvent) => observed.push(event),
        policy: { maxRetryElapsedMs: 499 },
      }),
    );

    const result = await wrapped(fakeModel(), CONTEXT, {});
    const events = await collectEvents(result);

    expect(attempts).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(observed).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "done" });
    expect(await result.result()).toMatchObject({ stopReason: "stop", content: [] });
  });

  it("re-asks when the provider stream ends without a done event", async () => {
    let attempts = 0;
    const inner = (async () => {
      attempts += 1;
      if (attempts > 1) return successStream("hello");
      const final = assistant("stop", []);
      return stream([{ type: "start", partial: final }], final);
    }) as StreamFn;
    const wrapped = withLLMRetry(inner, retryOptions());

    const events = await collectEvents(await wrapped(fakeModel(), CONTEXT, {}));

    expect(attempts).toBe(2);
    expect(events.some((event) => event.type === "text_delta")).toBe(true);
  });

  it("re-asks BYOK providers too", async () => {
    let attempts = 0;
    const inner = (async () => {
      attempts += 1;
      return attempts === 1 ? emptyReplyStream().stream : successStream("hello");
    }) as StreamFn;
    const wrapped = withLLMRetry(inner, retryOptions());

    await collectEvents(await wrapped(fakeModel("custom_provider:gateway"), CONTEXT, {}));

    expect(attempts).toBe(2);
  });

  it("does not re-ask once reasoning has been shown", async () => {
    let attempts = 0;
    const inner = (async () => {
      attempts += 1;
      const final = assistant("stop", [{ type: "thinking", thinking: "hmm" }]);
      return stream(
        [
          { type: "start", partial: assistant("stop", []) },
          { type: "thinking_delta", contentIndex: 0, delta: "hmm", partial: final },
          { type: "done", reason: "stop", message: final },
        ],
        final,
      );
    }) as StreamFn;
    const wrapped = withLLMRetry(inner, retryOptions());

    await collectEvents(await wrapped(fakeModel(), CONTEXT, {}));

    expect(attempts).toBe(1);
  });
});

describe("one retry budget per logical call", () => {
  it("keeps the retry policy values", () => {
    expect(DEFAULT_LLM_RETRY_POLICY).toEqual({
      maxRetries: 100,
      baseDelayMs: 5_000,
      maxDelayMs: 30_000,
      maxRetryElapsedMs: 3_600_000,
    });
  });

  it("measures the elapsed window across transport retries and re-asks", async () => {
    let attempts = 0;
    let now = 0;
    const observed: LLMRetryEvent[] = [];
    const inner = (async () => {
      attempts += 1;
      return attempts === 1 ? errorStream("[Error] 529 overloaded") : emptyReplyStream().stream;
    }) as StreamFn;
    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        // The first failure opens the window at t=0; the empty reply arrives at
        // t=400 and would have to wait 1_000 ms, ending at 1_400 > 1_000.
        nowMs: () => now,
        sleep: vi.fn(async () => {
          now += 400;
        }),
        policy: { baseDelayMs: 1_000, maxRetryElapsedMs: 1_000 },
        observer: (event: LLMRetryEvent) => observed.push(event),
      }),
    );

    const result = await wrapped(fakeModel(), CONTEXT, {});
    await collectEvents(result);

    expect(attempts).toBe(2);
    expect(await result.result()).toMatchObject({ stopReason: "stop", content: [] });
    expect(observed.map((event) => event.status)).toEqual(["waiting", "recovered"]);
  });

  it("reports the shared retry count in each waiting event", async () => {
    let attempts = 0;
    const observed: LLMRetryEvent[] = [];
    const inner = (async () => {
      attempts += 1;
      if (attempts === 1) return errorStream("[Error] 529 overloaded");
      if (attempts === 2) return emptyReplyStream().stream;
      return successStream("done");
    }) as StreamFn;
    const wrapped = withLLMRetry(
      inner,
      retryOptions({ observer: (event: LLMRetryEvent) => observed.push(event) }),
    );

    await collectEvents(await wrapped(fakeModel(), CONTEXT, {}));

    expect(
      observed
        .filter((event) => event.status === "waiting")
        .map((event) => [event.retryAttempt, event.requestAttempt, event.error?.reason]),
    ).toEqual([
      [1, 2, "overloaded"],
      [2, 3, "empty_response"],
    ]);
  });

  it("does not spend retries on a quota wait, and restarts the window after it", async () => {
    let attempts = 0;
    let now = 0;
    const sleep = vi.fn(async (delayMs: number) => {
      now += delayMs;
    });
    const inner = (async () => {
      attempts += 1;
      if (attempts === 1) return errorStream("status_code: 42212 usage limit exceeded");
      if (attempts === 2) return errorStream("[Error] 529 overloaded");
      return successStream("ok");
    }) as StreamFn;
    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        nowMs: () => now,
        sleep,
        policy: { maxRetries: 1, baseDelayMs: 1_000, maxRetryElapsedMs: 1_000 },
        subscriptionQuota: async () => ({}),
      }),
    );

    const result = await wrapped(fakeModel("minimax"), CONTEXT, {});
    await collectEvents(result);

    // The 5 minute quota wait is outside the 1 s window, and the only retry
    // was still available for the 529 that followed it.
    expect(attempts).toBe(3);
    expect(sleep.mock.calls.map(([delayMs]) => delayMs)).toEqual([300_000, 500]);
    expect((await result.result()).content).toEqual([{ type: "text", text: "ok" }]);
  });
});

describe("isEmptyResponse", () => {
  const text = (value: string) => [{ type: "text" as const, text: value }];
  const used = { input: 3, output: 5 };

  it("treats a normal stop without text or tool calls as empty", () => {
    expect(isEmptyResponse(assistant("stop", []))).toBe(true);
    expect(isEmptyResponse(assistant("stop", text(" \n\t")))).toBe(true);
    expect(isEmptyResponse(assistant("stop", [{ type: "thinking", thinking: "plan" }]))).toBe(true);
  });

  it("does not treat visible text, a tool call, or another stop reason as empty", () => {
    expect(isEmptyResponse(assistant("stop", text("hi")))).toBe(false);
    expect(
      isEmptyResponse(
        assistant("stop", [{ type: "toolCall", id: "t1", name: "read", arguments: {} }]),
      ),
    ).toBe(false);
    expect(isEmptyResponse(assistant("length", []))).toBe(false);
    expect(isEmptyResponse(assistant("toolUse", []))).toBe(false);
    expect(isEmptyResponse(undefined)).toBe(false);
  });

  it.each(["anthropic-messages", "openai-responses", "openai-codex-responses"])(
    "accepts a hidden-reasoning reply that reported usage on %s",
    (api) => {
      expect(isEmptyResponse(emptyReplyStreamFinal(api, used))).toBe(false);
      expect(isEmptyResponse(emptyReplyStreamFinal(api, {}))).toBe(true);
      expect(isEmptyResponse(emptyReplyStreamFinal(api, { cacheRead: 1 }))).toBe(false);
    },
  );

  it("ignores reported usage on other APIs", () => {
    expect(isEmptyResponse(emptyReplyStreamFinal("openai-completions", used))).toBe(true);
  });
});

function emptyReplyStreamFinal(
  api: string,
  usage: Partial<AssistantMessage["usage"]>,
): AssistantMessage {
  return emptyReplyStream([], { api, usage }).final;
}

describe("backoff hints from the provider error", () => {
  const retryDelays = async (
    first: (options: Parameters<StreamFn>[2], model: Model<any>) => Promise<AssistantMessageEventStream>,
  ) => {
    let attempts = 0;
    const sleep = vi.fn(async () => {});
    const inner = (async (model, _context, options) => {
      attempts += 1;
      return attempts === 1 ? first(options, model as Model<any>) : successStream("ok");
    }) as StreamFn;
    const wrapped = withLLMRetry(inner, retryOptions({ sleep }));
    await collectEvents(await wrapped(fakeModel(), CONTEXT, {}));
    return sleep.mock.calls.map(([delayMs]) => delayMs);
  };

  it("reads Retry-After from the headers of a thrown error", async () => {
    const delays = await retryDelays(async () => {
      throw Object.assign(new Error("429 Too Many Requests"), {
        headers: { "Retry-After": "7" },
      });
    });

    expect(delays).toEqual([7_000]);
  });

  it("reads Retry-After from a Headers object on the raw provider error", async () => {
    const delays = await retryDelays(async (options, model) => {
      options?.onProviderError?.(
        { status: 429, headers: new Headers({ "retry-after-ms": "2500" }) },
        model,
      );
      return errorStream("[Error] 429 Too Many Requests");
    });

    expect(delays).toEqual([2_500]);
  });

  it("still passes the raw provider error on to the caller", async () => {
    const seen: unknown[] = [];
    const providerError = { status: 429 };
    const inner = (async (model, _context, options) => {
      options?.onProviderError?.(providerError, model);
      return successStream("ok");
    }) as StreamFn;
    const wrapped = withLLMRetry(inner, retryOptions());

    await collectEvents(
      await wrapped(fakeModel(), CONTEXT, {
        onProviderError: (error: unknown) => seen.push(error),
      }),
    );

    expect(seen).toEqual([providerError]);
  });

  it("prefers the response headers over the error's headers", async () => {
    const delays = await retryDelays(async (options, model) => {
      await options?.onResponse?.({ status: 429, headers: { "retry-after": "3" } }, model);
      options?.onProviderError?.({ headers: { "retry-after": "9" } }, model);
      return errorStream("[Error] 429 Too Many Requests");
    });

    expect(delays).toEqual([3_000]);
  });

  it("uses a cooldown stated in the message as a floor for the backoff", async () => {
    const delays = await retryDelays(async () =>
      errorStream("[Error] 429 cooling down after refusal, please retry after 12.2 seconds"),
    );

    // The schedule alone would wait 500 ms; the gateway asked for 12.2 s.
    expect(delays).toEqual([12_200]);
  });

  it("does not shorten a longer backoff to the stated cooldown", async () => {
    const delays = await retryDelays(async (options, model) => {
      await options?.onResponse?.({ status: 429, headers: { "retry-after": "20" } }, model);
      return errorStream("[Error] 429 cooling down after refusal, retry after 5s");
    });

    expect(delays).toEqual([20_000]);
  });

  it("ignores text that only resembles a cooldown", async () => {
    const delays = await retryDelays(async () =>
      errorStream("[Error] 429 cooling down, retry after 12s"),
    );

    expect(delays).toEqual([2_500]);
  });
});

describe("LLMCallLifecycle integration", () => {
  it("preserves ncode's DEFAULT_LLM_RETRY_POLICY budget (100 retries / 1 hour)", () => {
    expect(DEFAULT_LLM_RETRY_POLICY.maxRetries).toBe(100);
    expect(DEFAULT_LLM_RETRY_POLICY.maxRetryElapsedMs).toBe(3_600_000);
  });

  it("opens, wraps attempts, rotates via classifyFailure, and closes once on settlement", async () => {
    const close = vi.fn();
    let currentKey = "key-1";
    const seenKeys: string[] = [];
    const seenProviderErrors: unknown[] = [];

    const inner = (async (model, _context, options) => {
      seenKeys.push(String(options?.apiKey));
      if (options?.apiKey === "key-1") {
        options?.onProviderError?.({ status: 401, message: "Unauthorized" }, model);
        return errorStream("401 Unauthorized");
      }
      return successStream("ok-with-key-2");
    }) as StreamFn;

    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        sleep: vi.fn(async () => {}),
        lifecycle: {
          async open({ signal }) {
            return {
              signal,
              wrapAttempt(next) {
                return (model, context, options) =>
                  next(model, context, { ...(options ?? {}), apiKey: currentKey });
              },
              classifyFailure(failure) {
                seenProviderErrors.push(failure.providerError);
                if (currentKey === "key-1") {
                  currentKey = "key-2";
                  return { kind: "retry", errorKind: "auth", retryAfterMs: 0 };
                }
                return undefined;
              },
              close,
            };
          },
        },
      }),
    );

    const stream = await wrapped(fakeModel(), CONTEXT, {});
    const events = await collectEvents(stream);
    const final = await stream.result();

    expect(final.stopReason).toBe("stop");
    expect(events.some((event) => event.type === "done")).toBe(true);
    expect(seenKeys).toEqual(["key-1", "key-2"]);
    expect(seenProviderErrors).toEqual([{ status: 401, message: "Unauthorized" }]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes the lease once when a terminal failure stream settles or throws", async () => {
    const close = vi.fn();
    const inner = (async () => {
      throw new Error("400 bad request");
    }) as StreamFn;

    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        policy: { maxRetries: 0 },
        lifecycle: {
          async open({ signal }) {
            return {
              signal,
              wrapAttempt: (next) => next,
              close,
            };
          },
        },
      }),
    );

    await expect(wrapped(fakeModel(), CONTEXT, {})).rejects.toThrow("400 bad request");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("propagates errors thrown from lifecycle.open and still notifies onCallSettled", async () => {
    const onCallSettled = vi.fn();
    const inner = vi.fn() as unknown as StreamFn;

    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        onCallSettled,
        lifecycle: {
          async open() {
            throw new Error("BYOK_API_KEYS_RESTING");
          },
        },
      }),
    );

    await expect(wrapped(fakeModel(), CONTEXT, {})).rejects.toThrow("BYOK_API_KEYS_RESTING");
    expect(inner).not.toHaveBeenCalled();
    expect(onCallSettled).toHaveBeenCalledTimes(1);
  });

  describe("reply loop guard", () => {
    const REPEATED_THINKING = "Let me check again.\n".repeat(256);
    const REPEATED_TEXT = "Repeating the same sentence.\n".repeat(256);

    it("auto re-asks once on a pre-commit reasoning loop and recovers on the retry", async () => {
      const retryEvents: LLMRetryEvent[] = [];
      const settled: LLMCallSettledEvent[] = [];
      const abortReasons: unknown[] = [];
      let attempts = 0;

      const inner = (async (_model, _context, options) => {
        attempts += 1;
        options?.signal?.addEventListener("abort", () => {
          abortReasons.push(options.signal?.reason);
        });
        if (attempts === 1) {
          const empty = assistant("stop", []);
          const partial = assistant("stop", [{ type: "thinking", thinking: REPEATED_THINKING }]);
          return stream(
            [
              { type: "start", partial: empty },
              { type: "thinking_start", contentIndex: 0, partial: empty },
              { type: "thinking_delta", contentIndex: 0, delta: REPEATED_THINKING, partial },
            ],
            partial,
          );
        }
        return successStream("Recovered answer");
      }) as StreamFn;

      const wrapped = withLLMRetry(
        inner,
        retryOptions({
          observer: (event) => {
            retryEvents.push(event);
          },
          onCallSettled: (event) => {
            settled.push(event);
          },
        }),
      );

      const resultStream = await wrapped(fakeModel(), CONTEXT, {});
      const events = await collectEvents(resultStream);
      const final = await resultStream.result();

      expect(attempts).toBe(2);
      expect(abortReasons).toHaveLength(1);
      expect(abortReasons[0]).toBeInstanceOf(Error);
      expect((abortReasons[0] as Error).name).toBe("AbortError");
      expect(final.stopReason).toBe("stop");
      expect(events.some((event) => event.type === "done")).toBe(true);
      expect(retryEvents).toMatchObject([
        {
          status: "waiting",
          retryAttempt: 1,
          requestAttempt: 2,
          error: { reason: "reply_loop", message: "LLM request failed" },
        },
        {
          status: "recovered",
          retryAttempt: 1,
          requestAttempt: 2,
        },
      ]);
      expect(settled).toHaveLength(1);
      expect(settled[0]?.final).toEqual({ outcome: "success", errorKind: "none" });
    });

    it("stops on the second pre-commit reasoning loop with diagnostic and reply_loop attribution", async () => {
      const retryEvents: LLMRetryEvent[] = [];
      const settled: LLMCallSettledEvent[] = [];
      let attempts = 0;

      const inner = (async () => {
        attempts += 1;
        const empty = assistant("stop", []);
        const partial = assistant("stop", [{ type: "thinking", thinking: REPEATED_THINKING }]);
        return stream(
          [
            { type: "start", partial: empty },
            { type: "thinking_start", contentIndex: 0, partial: empty },
            { type: "thinking_delta", contentIndex: 0, delta: REPEATED_THINKING, partial },
          ],
          partial,
        );
      }) as StreamFn;

      const wrapped = withLLMRetry(
        inner,
        retryOptions({
          observer: (event) => {
            retryEvents.push(event);
          },
          onCallSettled: (event) => {
            settled.push(event);
          },
        }),
      );

      const resultStream = await wrapped(fakeModel(), CONTEXT, {});
      const events = await collectEvents(resultStream);
      const final = await resultStream.result();

      expect(attempts).toBe(2);
      expect(final.stopReason).toBe("error");
      expect(final.errorMessage).toContain("model's reasoning was stuck in a loop");
      expect(readStreamFailureCode({ final })).toBe("llm_reply_loop");
      expect(final.diagnostics?.[0]?.type).toBe(LLM_STREAM_FAILURE_DIAGNOSTIC_TYPE);
      expect(final.diagnostics?.[0]?.details).toEqual({
        channel: "reasoning",
        window: 256,
        runOn: false,
      });
      expect(events.at(-1)).toMatchObject({ type: "error", reason: "error", error: final });
      expect(retryEvents.map((event) => event.status)).toEqual(["waiting", "exhausted"]);
      expect(settled).toHaveLength(1);
      expect(settled[0]?.final).toEqual({ outcome: "error", errorKind: "reply_loop" });
    });

    it("does not retry a pre-commit text loop, aborts provider, and preserves partial content", async () => {
      const settled: LLMCallSettledEvent[] = [];
      let abortedError: unknown;
      let attempts = 0;

      const inner = (async (_model, _context, options) => {
        attempts += 1;
        options?.signal?.addEventListener("abort", () => {
          abortedError = options.signal?.reason;
        });
        const empty = assistant("stop", []);
        const partial = assistant("stop", [{ type: "text", text: REPEATED_TEXT }]);
        return stream(
          [
            { type: "start", partial: empty },
            { type: "text_start", contentIndex: 0, partial: empty },
            { type: "text_delta", contentIndex: 0, delta: REPEATED_TEXT, partial },
          ],
          partial,
        );
      }) as StreamFn;

      const wrapped = withLLMRetry(
        inner,
        retryOptions({
          onCallSettled: (event) => {
            settled.push(event);
          },
        }),
      );

      const resultStream = await wrapped(fakeModel(), CONTEXT, {});
      const events = await collectEvents(resultStream);
      const final = await resultStream.result();

      expect(attempts).toBe(1);
      expect(abortedError).toBeInstanceOf(Error);
      expect((abortedError as Error).name).toBe("AbortError");
      expect(final.stopReason).toBe("error");
      expect(final.content).toEqual([{ type: "text", text: REPEATED_TEXT }]);
      expect(final.errorMessage).toContain("model's text was stuck in a loop");
      expect(readStreamFailureCode({ final })).toBe("llm_reply_loop");
      expect(events.some((event) => event.type === "text_delta")).toBe(true);
      expect(events.at(-1)).toMatchObject({ type: "error", reason: "error", error: final });
      expect(settled[0]?.final).toEqual({ outcome: "error", errorKind: "reply_loop" });
    });

    it("stops a post-commit streaming loop in replayStream, aborts provider, and reports reply_loop", async () => {
      const settled: LLMCallSettledEvent[] = [];
      let abortedError: unknown;
      let attempts = 0;

      const inner = (async (_model, _context, options) => {
        attempts += 1;
        options?.signal?.addEventListener("abort", () => {
          abortedError = options.signal?.reason;
        });
        const empty = assistant("stop", []);
        const firstPartial = assistant("stop", [{ type: "text", text: "Hello " }]);
        const loopPartial = assistant("stop", [
          { type: "text", text: `Hello ${REPEATED_TEXT}` },
        ]);
        const doneMsg = assistant("stop", [
          { type: "text", text: `Hello ${REPEATED_TEXT} trailing` },
        ]);
        return stream(
          [
            { type: "start", partial: empty },
            { type: "text_start", contentIndex: 0, partial: empty },
            { type: "text_delta", contentIndex: 0, delta: "Hello ", partial: firstPartial },
            { type: "text_delta", contentIndex: 0, delta: REPEATED_TEXT, partial: loopPartial },
            { type: "done", reason: "stop", message: doneMsg },
          ],
          doneMsg,
        );
      }) as StreamFn;

      const wrapped = withLLMRetry(
        inner,
        retryOptions({
          onCallSettled: (event) => {
            settled.push(event);
          },
        }),
      );

      const resultStream = await wrapped(fakeModel(), CONTEXT, {});
      const events = await collectEvents(resultStream);
      const final = await resultStream.result();

      expect(attempts).toBe(1);
      expect(abortedError).toBeInstanceOf(Error);
      expect((abortedError as Error).name).toBe("AbortError");
      expect(final.stopReason).toBe("error");
      expect(readStreamFailureCode({ final })).toBe("llm_reply_loop");
      expect(events.some((event) => event.type === "done")).toBe(false);
      expect(events.at(-1)).toMatchObject({ type: "error", reason: "error", error: final });
      expect(settled[0]?.final).toEqual({ outcome: "error", errorKind: "reply_loop" });
    });

    it("holds multi-chunk reasoning when holdReasoning is enabled and retries on loop", async () => {
      let attempts = 0;
      const chunk = "Let me check again.\n".repeat(64);
      const inner = (async () => {
        attempts += 1;
        if (attempts === 1) {
          const empty = assistant("stop", []);
          const partial = assistant("stop", [{ type: "thinking", thinking: chunk }]);
          return stream(
            [
              { type: "start", partial: empty },
              { type: "thinking_start", contentIndex: 0, partial: empty },
              { type: "thinking_delta", contentIndex: 0, delta: chunk, partial },
              { type: "thinking_delta", contentIndex: 0, delta: chunk, partial },
              { type: "thinking_delta", contentIndex: 0, delta: chunk, partial },
              { type: "thinking_delta", contentIndex: 0, delta: chunk, partial },
            ],
            partial,
          );
        }
        return successStream("Clean response");
      }) as StreamFn;

      const wrapped = withLLMRetry(
        inner,
        retryOptions({
          replyGuard: { holdReasoning: true },
        }),
      );

      const resultStream = await wrapped(fakeModel(), CONTEXT, {});
      const final = await resultStream.result();
      expect(attempts).toBe(2);
      expect(final.stopReason).toBe("stop");
      expect(final.content).toEqual([{ type: "text", text: "Clean response" }]);
    });

    it("releases held reasoning on timeout without dropping the in-flight event", async () => {
      const empty = assistant("stop", []);
      const thinkPartial = assistant("stop", [{ type: "thinking", thinking: "Step 1\n" }]);
      const finalMsg = assistant("stop", [
        { type: "thinking", thinking: "Step 1\n" },
        { type: "text", text: "Done" },
      ]);
      const inner = (async () => {
        const events: AssistantMessageEvent[] = [
          { type: "start", partial: empty },
          { type: "thinking_start", contentIndex: 0, partial: empty },
          { type: "thinking_delta", contentIndex: 0, delta: "Step 1\n", partial: thinkPartial },
          { type: "text_delta", contentIndex: 1, delta: "Done", partial: finalMsg },
          { type: "done", reason: "stop", message: finalMsg },
        ];
        return {
          [Symbol.asyncIterator]() {
            let index = 0;
            return {
              async next() {
                if (index === 3) {
                  await new Promise((resolve) => setTimeout(resolve, 40));
                }
                if (index < events.length) {
                  return { value: events[index++], done: false };
                }
                return { value: undefined, done: true };
              },
            } as AsyncIterableIterator<AssistantMessageEvent>;
          },
          async result() {
            return finalMsg;
          },
        } as unknown as AssistantMessageEventStream;
      }) as StreamFn;

      const wrapped = withLLMRetry(
        inner,
        retryOptions({
          replyGuard: { holdReasoning: true, holdReasoningMaxMs: 10 },
        }),
      );

      const resultStream = await wrapped(fakeModel(), CONTEXT, {});
      const events = await collectEvents(resultStream);
      const final = await resultStream.result();

      expect(final.stopReason).toBe("stop");
      expect(events.some((event) => event.type === "thinking_delta")).toBe(true);
      expect(events.some((event) => event.type === "text_delta" && event.delta === "Done")).toBe(true);
    });

    it("disables loop detection when replyGuard.loopGuard is false and preserves DEFAULT_LLM_RETRY_POLICY", async () => {
      expect(DEFAULT_LLM_RETRY_POLICY).toEqual({
        maxRetries: 100,
        baseDelayMs: 5_000,
        maxDelayMs: 30_000,
        maxRetryElapsedMs: 3_600_000,
      });
      expect(DEFAULT_LLM_REPLY_GUARD_POLICY).toMatchObject({
        emptyRetries: 2,
        holdReasoning: false,
        loopGuard: true,
        loopRetries: 1,
      });

      const inner = (async () => successStream(REPEATED_TEXT)) as StreamFn;
      const wrapped = withLLMRetry(
        inner,
        retryOptions({
          replyGuard: { loopGuard: false },
        }),
      );
      const resultStream = await wrapped(fakeModel(), CONTEXT, {});
      const final = await resultStream.result();
      expect(final.stopReason).toBe("stop");
    });
  });
});

describe("withLLMRetry network offline wait and system resume recovery", () => {
  function fakeNetworkRecovery(overrides: {
    offline?: boolean | (() => boolean);
    maxOfflineWaitMs?: number;
  } = {}) {
    const resumeListeners = new Set<() => void>();
    const onlineListeners = new Set<() => void>();
    const reachableUrls: Array<string | undefined> = [];
    const recovery: LLMNetworkRecovery = {
      maxOfflineWaitMs: overrides.maxOfflineWaitMs ?? 6 * 60 * 60 * 1_000,
      markReachable(url) {
        reachableUrls.push(url);
      },
      async isOffline() {
        return typeof overrides.offline === "function"
          ? overrides.offline()
          : (overrides.offline ?? true);
      },
      onResume(listener) {
        resumeListeners.add(listener);
        return () => resumeListeners.delete(listener);
      },
      onOnline(listener) {
        onlineListeners.add(listener);
        return () => onlineListeners.delete(listener);
      },
    };
    return {
      recovery,
      reachableUrls,
      resumeListeners,
      onlineListeners,
      fireResume: () => {
        for (const l of [...resumeListeners]) l();
      },
      fireOnline: () => {
        for (const l of [...onlineListeners]) l();
      },
    };
  }

  it("preserves ncode's extended default retry budget", () => {
    expect(DEFAULT_LLM_RETRY_POLICY).toEqual({
      maxRetries: 100,
      baseDelayMs: 5_000,
      maxDelayMs: 30_000,
      maxRetryElapsedMs: 3_600_000,
    });
  });

  it("waits in offline mode without consuming maxRetries and recovers once back online", async () => {
    let now = 1_000;
    let attempts = 0;
    const events: LLMRetryEvent[] = [];
    const { recovery, reachableUrls, resumeListeners } = fakeNetworkRecovery({
      offline: () => attempts < 4,
    });

    const inner = (async () => {
      attempts += 1;
      if (attempts <= 3) {
        return errorStream("TypeError: fetch failed (ENETUNREACH)");
      }
      return successStream("back online");
    }) as StreamFn;

    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        policy: { maxRetries: 1, baseDelayMs: 100, maxDelayMs: 500, maxRetryElapsedMs: 5_000 },
        nowMs: () => now,
        sleep: async (ms: number) => {
          now += ms;
        },
        observer: (event: LLMRetryEvent) => {
          events.push(event);
        },
        networkRecovery: recovery,
      }),
    );

    const out = await wrapped(fakeModel(), CONTEXT, {});
    const collected = await collectEvents(out);
    const final = await out.result();

    expect(final.stopReason).toBe("stop");
    expect(final.content).toEqual([{ type: "text", text: "back online" }]);
    expect(attempts).toBe(4);
    expect(reachableUrls).toEqual(["https://example.invalid"]);
    expect(resumeListeners.size).toBe(0);
    expect(collected.at(-1)?.type).toBe("done");

    const waitingEvents = events.filter((e) => e.status === "waiting");
    expect(waitingEvents).toHaveLength(3);
    expect(waitingEvents.every((e) => e.waitingFor === "network")).toBe(true);
    expect(waitingEvents.map((e) => e.retryAttempt)).toEqual([0, 0, 0]);
    expect(events.at(-1)?.status).toBe("recovered");
  });

  it("wakes immediately from offline wait when onOnline fires", async () => {
    let attempts = 0;
    const { recovery, fireOnline } = fakeNetworkRecovery({ offline: true });

    const inner = (async () => {
      attempts += 1;
      if (attempts === 1) return errorStream("TypeError: fetch failed");
      return successStream("woke up");
    }) as StreamFn;

    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        policy: { maxRetries: 1, baseDelayMs: 60_000, maxDelayMs: 60_000, maxRetryElapsedMs: 60_000 },
        sleep: async (_ms: number, signal?: AbortSignal) =>
          new Promise<void>((_resolve, reject) => {
            if (signal?.aborted) {
              reject(signal.reason ?? new Error("aborted"));
              return;
            }
            signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), {
              once: true,
            });
          }),
        networkRecovery: recovery,
      }),
    );

    const outPromise = Promise.resolve(wrapped(fakeModel(), CONTEXT, {}));
    // Give the first attempt + isOffline a tick to enter sleepWithNetworkWake.
    await new Promise((resolve) => setTimeout(resolve, 10));
    fireOnline();
    const out = await outPromise;
    await collectEvents(out);
    const final = await out.result();

    expect(attempts).toBe(2);
    expect(final.stopReason).toBe("stop");
    expect(final.content).toEqual([{ type: "text", text: "woke up" }]);
  });

  it("resets the offline wait deadline and backoff after system resume", async () => {
    let now = 0;
    let attempts = 0;
    const delays: number[] = [];
    const { recovery, fireResume } = fakeNetworkRecovery({
      offline: true,
      maxOfflineWaitMs: 10_000,
    });

    const inner = (async () => {
      attempts += 1;
      if (attempts <= 3) return errorStream("TypeError: fetch failed");
      return successStream("survived sleep");
    }) as StreamFn;

    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        random: () => 1,
        nowMs: () => now,
        sleep: async (ms: number) => {
          delays.push(ms);
          if (attempts === 1) {
            // Simulate sleeping 60s (far past maxOfflineWaitMs=10s) and firing resume.
            now += 60_000;
            fireResume();
          } else {
            now += ms;
          }
        },
        networkRecovery: recovery,
      }),
    );

    const out = await wrapped(fakeModel(), CONTEXT, {});
    await collectEvents(out);
    const final = await out.result();

    expect(final.stopReason).toBe("stop");
    expect(attempts).toBe(4);
    // Backoff restarted at 1_000ms after resume instead of escalating from attempt 2.
    expect(delays).toEqual([1_000, 1_000, 2_000]);
  });

  it("exhausts offline wait once maxOfflineWaitMs elapses without a system resume", async () => {
    let now = 0;
    let attempts = 0;
    const events: LLMRetryEvent[] = [];
    const { recovery } = fakeNetworkRecovery({
      offline: true,
      maxOfflineWaitMs: 3_500,
    });

    const inner = (async () => {
      attempts += 1;
      return errorStream("TypeError: fetch failed");
    }) as StreamFn;

    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        random: () => 1,
        nowMs: () => now,
        sleep: async (ms: number) => {
          now += ms;
        },
        observer: (event: LLMRetryEvent) => {
          events.push(event);
        },
        networkRecovery: recovery,
      }),
    );

    const out = await wrapped(fakeModel(), CONTEXT, {});
    await collectEvents(out);
    const final = await out.result();

    expect(final.stopReason).toBe("error");
    // Attempt 1 fails at 0 (waits 1000ms) -> Attempt 2 fails at 1000 (waits 2000ms) ->
    // Attempt 3 fails at 3000 (waits 4000ms) -> Attempt 4 fails at 7000 (> 3500ms cap) -> exhausted.
    expect(attempts).toBe(4);
    expect(events.at(-1)?.status).toBe("exhausted");
  });

  it("cancels offline wait cleanly when caller aborts", async () => {
    const controller = new AbortController();
    const events: LLMRetryEvent[] = [];
    const { recovery } = fakeNetworkRecovery({ offline: true });

    const inner = (async () => errorStream("TypeError: fetch failed")) as StreamFn;

    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        observer: (event: LLMRetryEvent) => {
          events.push(event);
          if (event.status === "waiting" && event.waitingFor === "network") {
            controller.abort(new Error("user cancelled"));
          }
        },
        sleep: async (_ms: number, signal?: AbortSignal) =>
          new Promise<void>((_resolve, reject) => {
            if (signal?.aborted) {
              reject(signal.reason ?? new Error("aborted"));
              return;
            }
            signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), {
              once: true,
            });
          }),
        networkRecovery: recovery,
      }),
    );

    await expect(wrapped(fakeModel(), CONTEXT, { signal: controller.signal })).rejects.toThrow(
      "user cancelled",
    );
    expect(events.at(-1)?.status).toBe("cancelled");
  });

  it("restarts the normal retry elapsed window when the machine sleeps during backoff", async () => {
    let now = 0;
    let attempts = 0;
    const { recovery, fireResume } = fakeNetworkRecovery({ offline: false });

    const inner = (async () => {
      attempts += 1;
      if (attempts <= 2) return errorStream("[Error] 503 Service Unavailable");
      return successStream("recovered after sleep");
    }) as StreamFn;

    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        policy: { maxRetries: 5, baseDelayMs: 1_000, maxDelayMs: 5_000, maxRetryElapsedMs: 10_000 },
        nowMs: () => now,
        sleep: async (ms: number) => {
          if (attempts === 1) {
            // Wall clock jumps 2 hours during sleep (well past maxRetryElapsedMs=10s).
            now += 2 * 60 * 60 * 1_000;
            fireResume();
          } else {
            now += ms;
          }
        },
        networkRecovery: recovery,
      }),
    );

    const out = await wrapped(fakeModel(), CONTEXT, {});
    await collectEvents(out);
    const final = await out.result();

    expect(final.stopReason).toBe("stop");
    expect(final.content).toEqual([{ type: "text", text: "recovered after sleep" }]);
    expect(attempts).toBe(3);
  });

  it("records pi_llm_offline_wait_total instead of pi_llm_retry_total for network offline waits", () => {
    const counters: Array<{ name: string; value: number; labels?: Record<string, string> }> = [];
    const histograms: Array<{ name: string; value: number; labels?: Record<string, string> }> = [];
    const recorder = new TurnMetricsRecorder(
      {
        client: {
          counter(name: string, value: number, labels?: Record<string, string>) {
            counters.push({ name, value, labels });
          },
          histogram(name: string, value: number, labels?: Record<string, string>) {
            histograms.push({ name, value, labels });
          },
          gauge() {},
        },
        nowMs: () => 1_000,
        bumpActiveTurns() {},
      } as never,
      "tui",
      fakeModel(),
      {
        sessionId: "session-1",
        turnId: "turn-1",
        logger: { debug() {}, info() {}, warn() {}, error() {} },
      },
    );

    recorder.observeRetry({
      sessionId: "session-1",
      turnId: "turn-1",
      callId: "call-1",
      scope: "agent",
      status: "waiting",
      retryAttempt: 0,
      maxRetries: 100,
      requestAttempt: 1,
      delayMs: 1_000,
      waitingFor: "network",
      error: { reason: "network", message: "fetch failed" },
    });

    expect(counters).toHaveLength(1);
    expect(counters[0]?.name).toBe("pi_llm_offline_wait_total");
    expect(counters[0]?.labels?.scope).toBe("agent");
    expect(histograms).toHaveLength(0);
  });

  it("resets the offline wait start clock after returning online into a normal retry", async () => {
    let now = 0;
    let attempts = 0;
    let offline = true;
    const { recovery } = fakeNetworkRecovery({ offline: true });
    recovery.isOffline = async () => offline;

    const inner = (async () => {
      attempts += 1;
      if (attempts === 1) {
        offline = true;
        return errorStream("fetch failed: ECONNRESET");
      }
      if (attempts === 2) {
        offline = false;
        return errorStream("[Error] 503 Service Unavailable");
      }
      if (attempts === 3) {
        offline = true;
        return errorStream("fetch failed: ECONNRESET");
      }
      return successStream("recovered after second offline period");
    }) as StreamFn;

    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        policy: { maxRetries: 5, baseDelayMs: 1_000, maxDelayMs: 5_000, maxRetryElapsedMs: 600_000 },
        nowMs: () => now,
        sleep: async (ms: number) => {
          // Advance past maxOfflineWaitMs (10s) during the online retry sleep,
          // so the second offline period would immediately exhaust if offlineStartedAtMs wasn't reset.
          now += attempts === 2 ? 15_000 : ms;
        },
        networkRecovery: { ...recovery, maxOfflineWaitMs: 10_000 },
      }),
    );

    const out = await wrapped(fakeModel(), CONTEXT, {});
    await collectEvents(out);
    const final = await out.result();

    expect(final.stopReason).toBe("stop");
    expect(final.content).toEqual([{ type: "text", text: "recovered after second offline period" }]);
    expect(attempts).toBe(4);
  });

  it("refreshes the lifecycle deadlineAt when system sleep restarts the retry window", async () => {
    let now = 1_000;
    let attempts = 0;
    const recoverDeadlines: number[] = [];
    const { recovery, fireResume } = fakeNetworkRecovery({ offline: false });

    const inner = (async () => {
      attempts += 1;
      if (attempts <= 2) return errorStream("[Error] 503 Service Unavailable");
      return successStream("recovered with fresh lifecycle deadline");
    }) as StreamFn;

    const wrapped = withLLMRetry(
      inner,
      retryOptions({
        policy: { maxRetries: 5, baseDelayMs: 1_000, maxDelayMs: 5_000, maxRetryElapsedMs: 10_000 },
        nowMs: () => now,
        sleep: async (ms: number) => {
          if (attempts === 1) {
            now += 60_000;
            fireResume();
          } else {
            now += ms;
          }
        },
        networkRecovery: recovery,
        lifecycle: {
          async open({ signal }) {
            return {
              signal,
              wrapAttempt: (next) => next,
              classifyFailure() {
                return { kind: "recover", errorKind: "server_error", retryReason: "server_error" };
              },
              async recover({ deadlineAt }) {
                recoverDeadlines.push(deadlineAt);
              },
              close() {},
            };
          },
        },
      }),
    );

    const out = await wrapped(fakeModel(), CONTEXT, {});
    await collectEvents(out);
    const final = await out.result();

    expect(final.stopReason).toBe("stop");
    expect(recoverDeadlines).toHaveLength(2);
    expect(recoverDeadlines[0]).toBe(11_000);
    // After waking at now=61_000, deadlineAt must be refreshed (61_000 + 10_000 = 71_000), not stale 11_000.
    expect(recoverDeadlines[1]).toBe(71_000);
  });
});
