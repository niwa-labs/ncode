import {
  contextWireRequestMessages,
  createRequestFork,
} from '@mavis/agent-core/pi-turn-runner';
import {
  CORE_SESSION_PURPOSE,
  DEEP_SESSION_PURPOSE,
  MINI_SESSION_PURPOSE,
} from '@mavis/shared/mcode-context-mode';
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

// pi 48c8f322: `streamSimple` lives in the pi-ai `./compat` entry, not the root index.
import {
  streamSimple,
  normalizeContext,
  type Context,
  type Model,
  type Tool,
} from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { buildLocalTurnPayloadTransform } from "../../../harness/src/agent-host/assembly/payload/local-turn-payload-transform.js";
import { resolveProviderContextMode } from "../../../harness/src/agent-host/execution/prompt.js";
import { compactContext } from "../../../harness/src/compaction/algorithm/compact-context.js";
import { createCheckpointSession } from "../../../harness/src/compaction/execution/checkpoint-provider.js";
import type { CanonicalHistoryMessage } from "@mavis/harness/compaction";
import { createTurnContextWire } from "../../src/service/turn-system/compaction/context-wire.js";
import { createProductUnifiedCompaction } from "../../src/service/turn-system/compaction/product-unified-compaction.js";

const summary =
  "The synthetic file was read. Continue with the pending user request.";

function history(model: Model<"openai-completions">): Context["messages"] {
  return [
    { role: "user", content: "Read the synthetic file.", timestamp: 1 },
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "read-1",
          name: "read",
          arguments: { path: "fixture.txt" },
        },
      ],
      api: model.api,
      provider: model.provider,
      model: model.id,
      stopReason: "toolUse",
      timestamp: 2,
      usage: {
        input: 100,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 110,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
    {
      role: "toolResult",
      toolCallId: "read-1",
      toolName: "read",
      content: [{ type: "text", text: "Synthetic file contents." }],
      isError: false,
      timestamp: 3,
    },
  ];
}

describe("OpenAI compaction HTTP transport", () => {
  let server: ReturnType<typeof createServer>;
  let model: Model<"openai-completions">;
  let requests: Record<string, unknown>[];

  beforeEach(async () => {
    requests = [];
    // Exercise the real SDK serializer and stream parser with a local fixture.
    // This models the reported validation rule, not acceptance by a live service.
    server = createServer(async (request, response) => {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      requests.push(body);
      if (Array.isArray(body.tools) && body.tools.length === 0) {
        response.writeHead(400, { "content-type": "application/json" }).end(
          JSON.stringify({
            error: {
              message: "tools must not be an empty array",
              type: "invalid_request_error",
              param: "tools",
            },
          }),
        );
        return;
      }
      if (Array.isArray(body.input)) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        const item = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: summary, annotations: [] }] };
        const events = [
          { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
          { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: summary },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [item], usage: { input_tokens: 100, output_tokens: 15, total_tokens: 115, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } },
        ];
        for (const event of events) {
          response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        }
        response.end();
        return;
      }
      if (body.system || request.headers['anthropic-version']) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const event of [
          { type: 'message_start', message: { id: 'fixture', type: 'message', role: 'assistant', model: body.model, content: [], usage: { input_tokens: 10, output_tokens: 0 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: summary } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } },
          { type: 'message_stop' },
        ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          id: "synthetic-checkpoint",
          object: "chat.completion.chunk",
          model: body.model,
          choices: [
            { index: 0, delta: { content: summary }, finish_reason: null },
          ],
        })}\n\n`,
      );
      response.end(
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 15,
            total_tokens: 115,
          },
        })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    model = {
      id: "fixture-model",
      name: "Fixture model",
      api: "openai-completions",
      provider: "custom",
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      reasoning: false,
      input: ["text"],
      contextWindow: 32_768,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
  });

  afterEach(async () => {
    if (!server?.listening) return;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  it.each(["custom", "openai"])(
    "compacts tool history through the %s provider without empty tools",
    async (provider) => {
      model = { ...model, provider };
      const result = await compactContext({
        history: history(model),
        allowLegacyToolTrim: false,
        limits: {
          providerInputLimit: 20_000,
          maxSerializedInputBytes: 100_000,
        },
        // Admission is synthetic; checkpoint generation and HTTP transport are real.
        measurePair: async () => ({
          before: { inputTokens: 1000, serializedBytes: 10_000 },
          after: { inputTokens: 100, serializedBytes: 1000 },
        }),
        checkpoint: {
          tokensBefore: 1000,
          timestamp: 4,
          open: () =>
            createCheckpointSession({
              model,
              streamFn: streamSimple,
              thinkingLevel: "off",
              apiKey: "synthetic-key",
              maxOutputTokens: 1024,
              providerInputLimit: 20_000,
            }),
        },
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]).not.toHaveProperty("tools");
      expect(requests[0]).not.toHaveProperty("tool_choice");
      expect(requests[0].messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "assistant",
            tool_calls: [expect.objectContaining({ id: "read-1" })],
          }),
          expect.objectContaining({
            role: "tool",
            tool_call_id: "read-1",
            content: "Synthetic file contents.",
          }),
        ]),
      );
      expect(result).toMatchObject({
        method: "llm_checkpoint",
        summary,
        generationAttempts: 1,
      });
      expect(result.replacementMessages[0]).toMatchObject({
        role: "compactionSummary",
      });
    },
  );

  it.each([
    { label: "absent", tools: undefined },
    { label: "empty", tools: [] },
  ])("omits $label tool definitions with tool history", async ({ tools }) => {
    const result = await streamSimple(
      model,
      { messages: history(model), tools },
      { apiKey: "synthetic-key" },
    ).result();
    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toHaveProperty("tools");
    expect(result.stopReason).toBe("stop");
  });

  it.each(["explicit", "detected"])(
    "omits tools with %s Anthropic cache compatibility and tool history",
    async (mode) => {
      model =
        mode === "explicit"
          ? { ...model, compat: { cacheControlFormat: "anthropic" } }
          : { ...model, provider: "openrouter", id: "anthropic/fixture-model" };
      const result = await streamSimple(
        model,
        { messages: history(model) },
        {
          apiKey: "synthetic-key",
          cacheRetention: "none",
        },
      ).result();
      expect(result.stopReason).toBe("stop");
      expect(requests).toHaveLength(1);
      expect(requests[0]).not.toHaveProperty("tools");

      await streamSimple(
        model,
        {
          messages: [{ role: "user", content: "Hello", timestamp: 1 }],
          tools: [],
        },
        {
          apiKey: "synthetic-key",
          cacheRetention: "none",
        },
      ).result();
      expect(requests[1]).not.toHaveProperty("tools");
    },
  );

  it("preserves nonempty tool definitions on ordinary agent requests", async () => {
    const result = await streamSimple(
      model,
      {
        messages: history(model),
        tools: [
          {
            name: "read",
            description: "Read a synthetic file",
            parameters: Type.Object({ path: Type.String() }),
          },
        ],
      },
      { apiKey: "synthetic-key" },
    ).result();
    expect(result.stopReason).toBe("stop");
    expect(requests[0].tools).toEqual([
      expect.objectContaining({
        type: "function",
        function: expect.objectContaining({ name: "read" }),
      }),
    ]);
  });
  it('forks the actual prepared request through the same HTTP encoder with tools, route and an image-free exact prefix', async () => {
    model = { ...model, input: ['text', 'image'] };
    const context = normalizeContext({
      systemPrompt: 'Stable system prompt for the shared request builder.',
      tools: [{ name: 'read', description: 'Read a file', parameters: Type.Object({ path: Type.String() }) }],
      messages: [...history(model), { role: 'user', content: [
        { type: 'text', text: 'Current image stays in the retained suffix.' },
        { type: 'image', mimeType: 'image/png', data: 'AA==' },
      ], timestamp: 4 }],
    });
    const options = {
      apiKey: 'synthetic-key', sessionId: 'same-cache-route', cacheRetention: 'long' as const,
      maxTokens: 4096, headers: { 'x-test-route': 'inherited' },
      onPayload: (payload: unknown) => payload,
    };
    const fork = createRequestFork(streamSimple, model, context, options);
    await (await fork.main()).result();
    // The fork owns its snapshot, even if the main loop mutates its arrays.
    context.messages.length = 0;
    await (await fork.stream(4, 'Summarize the preceding transcript; do not call tools.')).result();
    expect(requests).toHaveLength(2);
    const main = requests[0]!;
    const summary = requests[1]!;
    expect(summary.messages.slice(0, -1)).toEqual(main.messages.slice(0, -1));
    expect(summary.tools).toEqual(main.tools);
    expect(summary.max_completion_tokens).toBe(4096);
    expect(summary.max_completion_tokens).toEqual(main.max_completion_tokens);
    expect(summary.prompt_cache_key).toEqual(main.prompt_cache_key);
    expect(JSON.stringify(summary)).not.toContain('image_url');
    expect(JSON.stringify(main)).toContain('image_url');
    expect(() => fork.stream(3, 'summary')).toThrow('inside a tool round');
    expect(() => fork.stream(5, 'summary')).toThrow('image-free prefix');
  });

  it('preserves the final Anthropic payload cache breakpoint when extending the full main anchor', async () => {
    const anthropicModel = { ...model, api: 'anthropic-messages' as const };
    const context = normalizeContext({
      systemPrompt: 'Stable system',
      tools: [{ name: 'read', description: 'Read a file', parameters: Type.Object({ path: Type.String() }) }],
      messages: [{ role: 'user', content: 'Covered history ' + 'x'.repeat(94_000), timestamp: 1 },
        { role: 'user', content: 'Retained tail and host reminders', timestamp: 2 }],
    });
    const oldSignal = new AbortController();
    const signal = new AbortController();
    const options = { apiKey: 'synthetic-key', sessionId: 'stable-route', maxTokens: 4096, signal: oldSignal.signal };
    const fork = createRequestFork(streamSimple, anthropicModel, context, options);
    expect((await (await fork.main()).result()).stopReason).toBe('stop');
    oldSignal.abort();
    const result = await (await fork.stream(fork.prefixLength, 'Summarize only the covered history.', signal.signal, 1024)).result();
    expect(result.stopReason, result.errorMessage).toBe('stop');
    expect(requests).toHaveLength(2);
    expect(requests[1]!.messages.slice(0, -1)).toEqual(requests[0]!.messages);
    expect(requests[1]!.max_tokens).toBe(1024);
    expect(requests[1]!.max_tokens).toBeLessThan(requests[0]!.max_tokens);
    expect(requests[1]!.system).toEqual(requests[0]!.system);
    expect(requests[1]!.tools).toEqual(requests[0]!.tools);
    expect(requests[1]!.messages.at(-1).content.at(-1).cache_control).toBeUndefined();
    expect(requests[0]!.messages.at(-1).content.at(-1).cache_control).toBeDefined();
    expect(requests[1]!.messages.at(-2).content.at(-1).cache_control).toEqual(requests[0]!.messages.at(-1).content.at(-1).cache_control);
  });

  it('refuses a cache identity change by onPayload before sending the fork', async () => {
    let calls = 0;
    const fork = createRequestFork(streamSimple, model, normalizeContext({
      systemPrompt: 'Stable system', messages: [{ role: 'user', content: 'History', timestamp: 1 }],
    }), { apiKey: 'synthetic-key', onPayload: (payload) => {
      calls += 1;
      return calls === 1 ? payload : { ...payload as object, temperature: 0.9 };
    } });
    await (await fork.main()).result();
    const result = await (await fork.stream(fork.prefixLength, 'Summarize.')).result();
    expect(result.stopReason).toBe('error');
    expect(result.errorMessage).toContain('changed provider temperature');
    expect(requests).toHaveLength(1);
  });

  it('freezes the main payload before later keep-alive callbacks and bypasses the main observer on forks', async () => {
    let replayOptions: Parameters<Parameters<typeof createRequestFork>[0]>[2];
    let mainCalls = 0;
    const main: Parameters<typeof createRequestFork>[0] = (m, c, o) => {
      mainCalls += 1;
      replayOptions = o;
      return streamSimple(m, c, o);
    };
    const context = normalizeContext({ systemPrompt: 'Stable main system', messages: [
      { role: 'user', content: 'Covered history', timestamp: 1 },
    ] });
    const fork = createRequestFork(streamSimple, model, context, { apiKey: 'synthetic-key' });
    await (await fork.main(main)).result();
    await (await streamSimple(model, normalizeContext({ systemPrompt: 'Later keep-alive callback', messages: [
      { role: 'user', content: 'Probe', timestamp: 2 },
    ] }), { ...replayOptions, maxTokens: 1 })).result();
    const result = await (await fork.stream(fork.prefixLength, 'Summarize.')).result();
    expect(result.stopReason, result.errorMessage).toBe('stop');
    expect(requests[2]!.messages.slice(0, -1)).toEqual(requests[0]!.messages);
    expect(mainCalls).toBe(1);
  });

  it('keeps MiniMax cacheablePrompt single-message Anthropic main and fork payloads byte-identical', async () => {
    const minimaxModel: Model<'anthropic-messages'> = {
      ...model,
      id: 'MiniMax-M3.1-Flash',
      api: 'anthropic-messages',
      provider: 'minimax',
    };
    const original = 'Full original system prompt.';
    const payloadTransform = buildLocalTurnPayloadTransform({
      system_prompt: original,
      cacheablePrompt: {
        system: 'Stable identity',
        runtimePrefix: 'Shared prefix',
        projectContext: 'Project instructions',
        runtime: 'Session workspace: /repo/app',
      },
    });
    const context = normalizeContext({
      systemPrompt: `Extension header\n\n${original}`,
      tools: [{ name: 'read', description: 'Read a file', parameters: Type.Object({ path: Type.String() }) }],
      messages: [{ role: 'user', content: 'Single user message ' + 'x'.repeat(2_000), timestamp: 1 }],
    });
    const options = {
      apiKey: 'synthetic-key',
      sessionId: 'minimax-single-msg-parity',
      cacheRetention: 'short' as const,
      maxTokens: 4096,
      onPayload: (payload: unknown, calledModel: Model<any>) => payloadTransform(payload, calledModel),
    };
    const fork = createRequestFork(streamSimple, minimaxModel, context, options);
    expect((await (await fork.main()).result()).stopReason).toBe('stop');
    const result = await (await fork.stream(fork.prefixLength, 'Summarize the preceding transcript.', undefined, 1024)).result();
    expect(result.stopReason, result.errorMessage).toBe('stop');
    expect(requests).toHaveLength(2);
    const mainBody = requests[0]!;
    const forkBody = requests[1]!;
    expect(JSON.stringify(forkBody.system)).toBe(JSON.stringify(mainBody.system));
    expect(JSON.stringify(forkBody.tools)).toBe(JSON.stringify(mainBody.tools));
    expect(JSON.stringify((forkBody.messages as unknown[]).slice(0, -1))).toBe(
      JSON.stringify(mainBody.messages),
    );
    const appended = (forkBody.messages as { role: string; content: { cache_control?: unknown }[] }[]).at(-1)!;
    expect(appended.role).toBe('user');
    expect(appended.content.at(-1)?.cache_control).toBeUndefined();
  });

  it.each([
    { mode: 'full', purpose: undefined },
    { mode: 'core', purpose: CORE_SESSION_PURPOSE },
    { mode: 'deep', purpose: DEEP_SESSION_PURPOSE },
    { mode: 'mini', purpose: MINI_SESSION_PURPOSE },
  ] as const)(
    'guarantees byte-identical live wire prefix through final line for $mode mode across real serialization',
    async ({ mode, purpose }) => {
      const anthropicModel: Model<'anthropic-messages'> = {
        ...model,
        id: 'claude-sonnet-4-5',
        api: 'anthropic-messages',
        provider: 'anthropic',
      };
      const fullTools = [
        { source: 'builtin', def: { name: 'read', description: 'Read a file', schema: Type.Object({ path: Type.String() }) } },
        { source: 'builtin', def: { name: 'write', description: 'Write a file', schema: Type.Object({ path: Type.String(), content: Type.String() }) } },
        { source: 'builtin', def: { name: 'edit', description: 'Edit a file', schema: Type.Object({ path: Type.String() }) } },
        { source: 'builtin', def: { name: 'bash', description: 'Run bash', schema: Type.Object({ command: Type.String() }) } },
        { source: 'builtin', def: { name: 'grep', description: 'Search text', schema: Type.Object({ pattern: Type.String() }) } },
        { source: 'builtin', def: { name: 'glob', description: 'Find files', schema: Type.Object({ pattern: Type.String() }) } },
        { source: 'builtin', def: { name: 'apply_patch', description: 'Apply patch', schema: Type.Object({ patch: Type.String() }) } },
        { source: 'builtin', def: { name: 'web_fetch', description: 'Fetch URL', schema: Type.Object({ url: Type.String() }) } },
        { source: 'builtin-matrix', def: { name: 'web_search', description: 'Web search', schema: Type.Object({ query: Type.String() }) } },
        { source: 'configured', def: { name: 'read', description: 'MCP read namesake', schema: Type.Object({ uri: Type.String() }) } },
      ];
      const session = {
        sessionId: `parity-${mode}`,
        agentName: 'mavis',
        workspaceDir: `/repo/${mode}`,
        sessionType: 'root' as const,
        sessionKind: 'conversation' as const,
        archived: false,
        status: 'idle' as const,
        createdAtMs: 1,
        updatedAtMs: 1,
        ...(purpose ? { purpose } : {}),
      };
      const modeOptions = {
        agentConfig: { projectInstructions: `Project rules for ${mode}.` },
        interactiveSurface: true,
      };
      const turnCtx = resolveProviderContextMode(
        session,
        { systemPrompt: 'Full runtime system prompt.', tools: fullTools },
        'turn',
        modeOptions,
      );
      const compactCtx = resolveProviderContextMode(
        session,
        { systemPrompt: 'Full runtime system prompt.', tools: fullTools },
        'compaction',
        modeOptions,
      );
      expect(compactCtx.systemPrompt).toBe(turnCtx.systemPrompt);
      expect(compactCtx.tools).toEqual(turnCtx.tools);
      const piTools: Tool[] = turnCtx.tools.map(({ def }) => ({
        name: def.name,
        description: def.description,
        parameters: def.schema,
      }));
      if (mode === 'full') {
        expect(piTools.some((t) => t.name === 'web_fetch')).toBe(true);
      } else {
        expect(piTools.some((t) => t.name === 'web_fetch')).toBe(false);
        expect(piTools.some((t) => t.name === 'web_search')).toBe(false);
        expect(piTools.filter((t) => t.name === 'read')).toHaveLength(1);
      }

      const rawHistory: CanonicalHistoryMessage[] = [
        { role: 'user', content: [{ type: 'text', text: `Start task in ${mode}.` }], timestamp: 1 },
        {
          role: 'custom',
          customType: 'background_task_cadence_reminder',
          content: '<system-reminder>1 active reminder in prefix</system-reminder>',
          display: false,
          timestamp: 2,
        },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking file.' },
            { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'src/index.ts' } },
          ],
          api: anthropicModel.api,
          provider: anthropicModel.provider,
          model: anthropicModel.id,
          stopReason: 'toolUse',
          timestamp: 3,
          usage: {
            input: 120,
            output: 20,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 140,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
        {
          role: 'toolResult',
          toolCallId: 'call_1',
          toolName: 'read',
          content: [{ type: 'text', text: 'export const ok = true;' }],
          isError: false,
          timestamp: 4,
        },
        { role: 'user', content: [{ type: 'text', text: 'Finalize summary.' }], timestamp: 5 },
      ] as unknown as CanonicalHistoryMessage[];

      for (const targetModel of [
        anthropicModel,
        { ...model, compat: { cacheControlFormat: 'anthropic' as const } },
      ] as const) {
        requests.length = 0;
        const wire = createTurnContextWire();
        const usageEvents: { path: string; model: string }[] = [];
        const unified = createProductUnifiedCompaction({
          requestFork: true,
          sessions: { get: async () => undefined },
          agents: { get: async () => undefined } as never,
          preparation: {} as never,
          canonicalHistory: {
            readActive: async () => ({ messages: rawHistory, identityVector: rawHistory.map((_, i) => `m${i}`) }),
            compact: async () => undefined,
          },
          onCompactionUsage: (event) => usageEvents.push({ path: event.path, model: event.model }),
        });
        unified.observeSeed({
          sessionId: session.sessionId,
          messages: rawHistory,
          model: {
            provider: targetModel.provider,
            modelId: targetModel.id,
            contextWindowTokens: targetModel.contextWindow,
            maxOutputTokens: targetModel.maxTokens,
          },
        });
        wire.seed({ sessionId: session.sessionId, messages: rawHistory });
        const bound = unified.bindRequestFork(session.sessionId, wire.projection(session.sessionId)!);
        const projected = bound.project()!;
        const transcript = normalizeContext({
          systemPrompt: turnCtx.systemPrompt,
          tools: piTools,
          messages: rawHistory as unknown as Context['messages'],
        });
        const wireMessages = contextWireRequestMessages(transcript.messages, projected, targetModel);

        const mainResult = await (
          await bound.wrapStreamFn!(streamSimple)(targetModel, { messages: wireMessages }, {
            apiKey: 'synthetic-key',
            sessionId: `sess-${mode}`,
            cacheRetention: 'short',
            maxTokens: 4096,
          })
        ).result();
        expect(mainResult.stopReason, mainResult.errorMessage).toBe('stop');
        // Wait for wrapStreamFn's .then() to publish the successful main requestFork.
        await new Promise((resolve) => setTimeout(resolve, 10));

        // Drive the REAL `seam.summarizer` -> `summaryTransport` -> `request_fork` HTTP call
        // with a realistic cut that retains the final user message (3 covered mcode.message
        // entries plus 1 custom reminder rendered as user = 4 non-system wire messages).
        const seam = unified.compactionFor(session.sessionId)!;
        const allMessageIds = seam.entries()
          .filter((entry) => entry.kind === 'mcode.message')
          .map((entry) => entry.id);
        expect(allMessageIds).toHaveLength(4);
        const coveredEntryIds = allMessageIds.slice(0, -1);
        expect(coveredEntryIds).toHaveLength(3);
        const summaryResult = await seam.summarizer('cold fallback prompt should not be sent', {
          coveredEntryIds,
          instruction: 'Summarize the preceding transcript; do not call tools.',
        });
        expect(summaryResult.text).toBe(summary);
        expect(usageEvents).toEqual([
          { path: 'request_fork', model: `${targetModel.provider}/${targetModel.id}` },
        ]);
        expect(requests).toHaveLength(2);
        const mainBody = requests[0]!;
        const forkBody = requests[1]!;

        // Verify exact serialized byte parity on system, tools, every message through the
        // final line of main (including the retained final user message), and all other
        // non-maxTokens keys.
        const omitMaxTokens = (body: Record<string, unknown>) =>
          Object.fromEntries(
            Object.entries(body).filter(
              ([key]) =>
                key !== 'messages' &&
                key !== 'max_tokens' &&
                key !== 'max_completion_tokens' &&
                key !== 'max_output_tokens',
            ),
          );
        expect(JSON.stringify(omitMaxTokens(forkBody))).toBe(JSON.stringify(omitMaxTokens(mainBody)));
        expect(JSON.stringify(forkBody.system)).toBe(JSON.stringify(mainBody.system));
        expect(JSON.stringify(forkBody.tools)).toBe(JSON.stringify(mainBody.tools));

        const mainMessages = mainBody.messages as Record<string, unknown>[];
        const forkMessages = forkBody.messages as Record<string, unknown>[];
        expect(forkMessages).toHaveLength(mainMessages.length + 1);
        expect(JSON.stringify(forkMessages.slice(0, mainMessages.length))).toBe(
          JSON.stringify(mainMessages),
        );
        expect(JSON.stringify(forkMessages.slice(0, -1))).toContain('1 active reminder in prefix');
        expect(JSON.stringify(forkMessages.slice(0, -1))).toContain('Finalize summary.');
        const lastFork = forkMessages.at(-1)!;
        expect(lastFork.role).toBe('user');
        expect(JSON.stringify(lastFork)).toContain('Summarize only the first 4 conversation messages');
        expect(JSON.stringify(lastFork)).toContain('Summarize the preceding transcript');
        expect(JSON.stringify(lastFork)).not.toContain('cache_control');
      }
    },
  );

  it('falls back to cold summary when RequestForkIneligibleError arrives via SDK stopReason:error', async () => {
    const anthropicModel: Model<'anthropic-messages'> = {
      ...model,
      id: 'claude-sonnet-4-5',
      api: 'anthropic-messages',
      provider: 'anthropic',
    };
    const rawHistory: CanonicalHistoryMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'Task 1' }], timestamp: 1 },
      { role: 'user', content: [{ type: 'text', text: 'Task 2' }], timestamp: 2 },
    ] as unknown as CanonicalHistoryMessage[];
    let coldSessionLookups = 0;
    const usageEvents: { path: string; model: string }[] = [];
    const sessionRecord = {
      sessionId: 'fork-fallback-session',
      agentName: 'mavis',
      workspaceDir: '/repo/app',
      sessionType: 'root' as const,
      sessionKind: 'conversation' as const,
      archived: false,
      status: 'idle' as const,
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    const unified = createProductUnifiedCompaction({
      requestFork: true,
      sessions: {
        get: async () => {
          coldSessionLookups += 1;
          return sessionRecord as never;
        },
      },
      agents: { getExecutionSnapshot: async () => ({ agentName: 'mavis' }) } as never,
      preparation: {
        buildAgentConfig: async () => ({}),
        resolveModel: async () => ({
          model: anthropicModel,
          apiKey: 'synthetic-key',
          streamFn: streamSimple,
        }),
      } as never,
      canonicalHistory: {
        readActive: async () => ({ messages: rawHistory, identityVector: ['m0', 'm1'] }),
        compact: async () => undefined,
      },
      onCompactionUsage: (event) => usageEvents.push({ path: event.path, model: event.model }),
    });
    const wire = createTurnContextWire();
    unified.observeSeed({
      sessionId: sessionRecord.sessionId,
      messages: rawHistory,
      model: {
        provider: anthropicModel.provider,
        modelId: anthropicModel.id,
        contextWindowTokens: anthropicModel.contextWindow,
        maxOutputTokens: anthropicModel.maxTokens,
      },
    });
    wire.seed({ sessionId: sessionRecord.sessionId, messages: rawHistory });
    const bound = unified.bindRequestFork(
      sessionRecord.sessionId,
      wire.projection(sessionRecord.sessionId)!,
    );
    const projected = bound.project()!;
    const transcript = normalizeContext({
      systemPrompt: 'Stable system prompt.',
      messages: rawHistory as unknown as Context['messages'],
    });
    const wireMessages = contextWireRequestMessages(transcript.messages, projected, anthropicModel);

    let onPayloadCalls = 0;
    const mainRes = await (
      await bound.wrapStreamFn!(streamSimple)(anthropicModel, { messages: wireMessages }, {
        apiKey: 'synthetic-key',
        sessionId: sessionRecord.sessionId,
        cacheRetention: 'short',
        maxTokens: 4096,
        onPayload: (payload) => {
          onPayloadCalls += 1;
          if (onPayloadCalls === 1) return payload;
          const copy = structuredClone(payload) as { messages: Record<string, unknown>[] };
          copy.messages.splice(copy.messages.length - 2, 1);
          return copy;
        },
      })
    ).result();
    expect(mainRes.stopReason, mainRes.errorMessage).toBe('stop');
    await new Promise((resolve) => setTimeout(resolve, 10));

    const seam = unified.compactionFor(sessionRecord.sessionId)!;
    const coveredEntryIds = seam.entries()
      .filter((entry) => entry.kind === 'mcode.message')
      .map((entry) => entry.id);
    const result = await seam.summarizer('Cold fallback summary prompt.', {
      coveredEntryIds,
      instruction: 'Summarize.',
    });
    expect(result.text).toBe(summary);
    expect(coldSessionLookups).toBe(1);
    expect(usageEvents).toEqual([
      { path: 'cold', model: `${anthropicModel.provider}/${anthropicModel.id}` },
    ]);
    // Main request + cold fallback request; the rejected fork never reached the HTTP server.
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1]!.messages)).toContain('Cold fallback summary prompt.');
  });

  it('declines production request_fork and uses cold fallback when retained final message carries an image or encoded-only image', async () => {
    const anthropicModel: Model<'anthropic-messages'> = {
      ...model,
      id: 'claude-sonnet-4-5',
      api: 'anthropic-messages',
      provider: 'anthropic',
      input: ['text', 'image'],
    };
    const openaiModel: Model<'openai-completions'> = {
      ...model,
      input: ['text', 'image'],
      compat: { cacheControlFormat: 'anthropic' as const },
    };

    for (const targetModel of [anthropicModel, openaiModel] as const) {
      for (const variant of ['input-image', 'encoded-only-image'] as const) {
        requests.length = 0;
        const rawHistory: CanonicalHistoryMessage[] = [
          { role: 'user', content: [{ type: 'text', text: 'Task 1' }], timestamp: 1 },
          {
            role: 'user',
            content:
              variant === 'input-image'
                ? [
                    { type: 'text', text: 'Retained final image turn' },
                    { type: 'image', mimeType: 'image/png', data: 'AA==' },
                  ]
                : [{ type: 'text', text: 'Retained final turn with encoded image' }],
            timestamp: 2,
          },
        ] as unknown as CanonicalHistoryMessage[];
        let coldLookups = 0;
        const usageEvents: { path: string; model: string }[] = [];
        const sessionRecord = {
          sessionId: `media-fallback-${targetModel.api}-${variant}`,
          agentName: 'mavis',
          workspaceDir: '/repo/app',
          sessionType: 'root' as const,
          sessionKind: 'conversation' as const,
          archived: false,
          status: 'idle' as const,
          createdAtMs: 1,
          updatedAtMs: 1,
        };
        const unified = createProductUnifiedCompaction({
          requestFork: true,
          sessions: {
            get: async () => {
              coldLookups += 1;
              return sessionRecord as never;
            },
          },
          agents: { getExecutionSnapshot: async () => ({ agentName: 'mavis' }) } as never,
          preparation: {
            buildAgentConfig: async () => ({}),
            resolveModel: async () => ({
              model: targetModel,
              apiKey: 'synthetic-key',
              streamFn: streamSimple,
            }),
          } as never,
          canonicalHistory: {
            readActive: async () => ({ messages: rawHistory, identityVector: ['m0', 'm1'] }),
            compact: async () => undefined,
          },
          onCompactionUsage: (event) => usageEvents.push({ path: event.path, model: event.model }),
        });
        const wire = createTurnContextWire(
          variant === 'input-image'
            ? {
                residency: {
                  mmu: { statusOf: () => 'resident' as const },
                  pageOf: (entry) =>
                    JSON.stringify(entry.payload).includes('"image"')
                      ? ({ id: entry.id, sha256: 'a'.repeat(64), bytes: 2, slot: 0 } as never)
                      : undefined,
                },
              }
            : undefined,
        );
        unified.observeSeed({
          sessionId: sessionRecord.sessionId,
          messages: rawHistory,
          model: {
            provider: targetModel.provider,
            modelId: targetModel.id,
            contextWindowTokens: targetModel.contextWindow,
            maxOutputTokens: targetModel.maxTokens,
          },
        });
        wire.seed({ sessionId: sessionRecord.sessionId, messages: rawHistory });
        const bound = unified.bindRequestFork(
          sessionRecord.sessionId,
          wire.projection(sessionRecord.sessionId)!,
        );
        const projected = bound.project()!;
        const transcript = normalizeContext({
          systemPrompt: 'Stable system prompt.',
          messages: rawHistory as unknown as Context['messages'],
        });
        const wireMessages = contextWireRequestMessages(transcript.messages, projected, targetModel);

        let payloadCalls = 0;
        const mainRes = await (
          await bound.wrapStreamFn!(streamSimple)(targetModel, { messages: wireMessages }, {
            apiKey: 'synthetic-key',
            sessionId: sessionRecord.sessionId,
            cacheRetention: 'short',
            maxTokens: 4096,
            ...(variant === 'encoded-only-image'
              ? {
                  onPayload: (payload) => {
                    payloadCalls += 1;
                    if (payloadCalls !== 1) return payload;
                    const copy = structuredClone(payload) as { messages: Record<string, unknown>[] };
                    copy.messages[copy.messages.length - 1] = {
                      role: 'user',
                      content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }],
                    };
                    return copy;
                  },
                }
              : {}),
          })
        ).result();
        expect(mainRes.stopReason, mainRes.errorMessage).toBe('stop');
        await new Promise((resolve) => setTimeout(resolve, 10));

        const seam = unified.compactionFor(sessionRecord.sessionId)!;
        const coveredEntryIds = seam.entries()
          .filter((entry) => entry.kind === 'mcode.message')
          .map((entry) => entry.id)
          .slice(0, 1);
        const result = await seam.summarizer('Cold fallback for image suffix.', {
          coveredEntryIds,
          instruction: 'Summarize.',
        });
        expect(result.text).toBe(summary);
        expect(coldLookups).toBe(1);
        expect(usageEvents).toEqual([
          { path: 'cold', model: `${targetModel.provider}/${targetModel.id}` },
        ]);
        expect(requests).toHaveLength(2);
        expect(JSON.stringify(requests[1]!.messages)).toContain('Cold fallback for image suffix.');
      }
    }

    // Direct full-length fork on encoded-only image truncation must reject explicitly.
    requests.length = 0;
    const directContext = normalizeContext({
      systemPrompt: 'Stable system prompt.',
      messages: [
        { role: 'user', content: 'Task 1', timestamp: 1 },
        { role: 'user', content: 'Task 2', timestamp: 2 },
      ],
    });
    let calls = 0;
    const directFork = createRequestFork(streamSimple, openaiModel, directContext, {
      apiKey: 'synthetic-key',
      sessionId: 'direct-encoded-image-reject',
      maxTokens: 4096,
      onPayload: (payload) => {
        calls += 1;
        if (calls !== 1) return payload;
        const copy = structuredClone(payload) as { messages: Record<string, unknown>[] };
        copy.messages[copy.messages.length - 1] = {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }],
        };
        return copy;
      },
    });
    expect((await (await directFork.main()).result()).stopReason).toBe('stop');
    expect(directFork.isFullPrefix()).toBe(false);
    const directRes = await (await directFork.stream(directFork.prefixLength, 'Summarize.')).result();
    expect(directRes.stopReason).toBe('error');
    expect(directRes.errorMessage).toContain('truncated by an encoded image');
    expect(requests).toHaveLength(1);
  });

  it('forks OpenAI Responses input payloads with exact prefix parity and fails closed on drift', async () => {
    const responsesModel: Model<'openai-responses'> = {
      ...model,
      id: 'gpt-5-mini',
      api: 'openai-responses',
      provider: 'openai',
      compat: { promptCacheKeyMode: 'enabled' },
    };
    const context = normalizeContext({
      systemPrompt: 'Stable Responses system prompt.',
      tools: [{ name: 'read', description: 'Read a file', parameters: Type.Object({ path: Type.String() }) }],
      messages: history(responsesModel as unknown as Model<'openai-completions'>),
    });
    const options = {
      apiKey: 'synthetic-key',
      sessionId: 'responses-prefix-parity',
      cacheRetention: 'long' as const,
      maxTokens: 4096,
    };
    const fork = createRequestFork(streamSimple, responsesModel, context, options);
    const mainRes = await (await fork.main()).result();
    expect(mainRes.stopReason, mainRes.errorMessage).toBe('stop');
    expect(fork.canFork()).toBe(true);
    const forkRes = await (
      await fork.stream(fork.prefixLength, 'Summarize the preceding transcript; do not call tools.', undefined, 1024)
    ).result();
    expect(forkRes.stopReason, forkRes.errorMessage).toBe('stop');
    expect(requests).toHaveLength(2);
    const mainBody = requests[0]!;
    const forkBody = requests[1]!;
    const omitMax = (body: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(body).filter(
          ([key]) => key !== 'input' && key !== 'max_output_tokens' && key !== 'max_completion_tokens' && key !== 'max_tokens',
        ),
      );
    expect(JSON.stringify(omitMax(forkBody))).toBe(JSON.stringify(omitMax(mainBody)));
    const mainInput = mainBody.input as Record<string, unknown>[];
    const forkInput = forkBody.input as Record<string, unknown>[];
    expect(forkInput).toHaveLength(mainInput.length + 1);
    expect(JSON.stringify(forkInput.slice(0, mainInput.length))).toBe(JSON.stringify(mainInput));
    expect(forkInput.at(-1)?.role).toBe('user');
    expect(JSON.stringify(forkInput.at(-1))).toContain('Summarize the preceding transcript');

    // Fail closed if an input prefix item changes before sending the fork.
    requests.length = 0;
    let calls = 0;
    const driftedFork = createRequestFork(streamSimple, responsesModel, context, {
      ...options,
      onPayload: (payload) => {
        calls += 1;
        if (calls === 1) return payload;
        const copy = structuredClone(payload) as { input: Record<string, unknown>[] };
        copy.input[0] = { role: 'developer', content: 'drifted' };
        return copy;
      },
    });
    await (await driftedFork.main()).result();
    const driftedRes = await (await driftedFork.stream(driftedFork.prefixLength, 'Summarize.')).result();
    expect(driftedRes.stopReason).toBe('error');
    expect(driftedRes.errorMessage).toContain('changed the encoded input prefix');
    expect(requests).toHaveLength(1);

    // Fail closed if a full-length Responses fork silently drops the final input item.
    requests.length = 0;
    calls = 0;
    const truncatedFork = createRequestFork(streamSimple, responsesModel, context, {
      ...options,
      onPayload: (payload) => {
        calls += 1;
        if (calls === 1) return payload;
        const copy = structuredClone(payload) as { input: Record<string, unknown>[] };
        copy.input.splice(copy.input.length - 2, 1);
        return copy;
      },
    });
    await (await truncatedFork.main()).result();
    const truncatedRes = await (await truncatedFork.stream(truncatedFork.prefixLength, 'Summarize.')).result();
    expect(truncatedRes.stopReason).toBe('error');
    expect(truncatedRes.errorMessage).toContain('changed the full encoded input prefix length');
    expect(requests).toHaveLength(1);
  });

  it('rejects Anthropic trailing mid-convo system updates cleanly (fail-closed) without moving system after user', async () => {
    const anthropicModel: Model<'anthropic-messages'> = {
      ...model,
      id: 'claude-sonnet-4-5',
      api: 'anthropic-messages',
      provider: 'anthropic',
      compat: {
        supportsMidConvoSystemMessages: true,
        supportsMidConvoToolChanges: true,
      },
    };
    const context = normalizeContext({
      systemPrompt: 'Stable system prompt.',
      tools: [{ name: 'read', description: 'Read a file', parameters: Type.Object({ path: Type.String() }) }],
      messages: [
        { role: 'user', content: 'First task ' + 'x'.repeat(2_000), timestamp: 1 },
        { role: 'system', content: 'Updated runtime guidance.', timestamp: 2 },
      ],
    });
    const options = {
      apiKey: 'synthetic-key',
      sessionId: 'anthropic-trailing-system',
      cacheRetention: 'short' as const,
      maxTokens: 4096,
    };
    const fork = createRequestFork(streamSimple, anthropicModel, context, options);
    expect((await (await fork.main()).result()).stopReason).toBe('stop');
    // Anthropic forbids system before user (#11091), so last serialized item cannot be user
    // while keeping the trailing system update in the prefix. Must fail closed.
    expect(fork.canFork()).toBe(false);
    const forkRes = await (
      await fork.stream(fork.prefixLength, 'Summarize the preceding transcript.', undefined, 1024)
    ).result();
    expect(forkRes.stopReason).toBe('error');
    expect(forkRes.errorMessage).toContain('final serialized item must be a user message');
    expect(requests).toHaveLength(1);
    expect((requests[0]!.messages as { role: string }[]).at(-1)?.role).toBe('system');
  });

  it('rejects Anthropic trailing output_config.effort marker forks cleanly (fail-closed) on full and partial forks', async () => {
    const effortModel: Model<'anthropic-messages'> = {
      ...model,
      id: 'claude-opus-4-7',
      api: 'anthropic-messages',
      provider: 'anthropic',
      reasoning: true,
      compat: {
        supportsMidConvoEffort: true,
        forceAdaptiveThinking: true,
      },
    };
    const context = normalizeContext({
      systemPrompt: 'Stable effort system prompt.',
      tools: [{ name: 'read', description: 'Read a file', parameters: Type.Object({ path: Type.String() }) }],
      messages: [
        { role: 'user', content: 'Turn 1', timestamp: 1 },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'Reply 1' }],
          api: effortModel.api,
          provider: effortModel.provider,
          model: effortModel.id,
          stopReason: 'stop',
          timestamp: 2,
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        },
        { role: 'user', content: 'Turn 2 retained tail', timestamp: 3 },
      ],
    });
    const options = {
      apiKey: 'synthetic-key',
      sessionId: 'anthropic-trailing-effort',
      cacheRetention: 'short' as const,
      reasoning: 'high' as const,
      maxTokens: 4096,
    };
    const fork = createRequestFork(streamSimple, effortModel, context, options);
    const mainRes = await (await fork.main()).result();
    expect(mainRes.stopReason, mainRes.errorMessage).toBe('stop');
    // Anthropic appends trailing effort marker after the final user message, so neither full
    // nor partial forks can end with role: 'user'. Must fail closed to cold fallback.
    expect(fork.canFork()).toBe(false);
    const fullForkRes = await (await fork.stream(fork.prefixLength, 'Summarize all.', undefined, 1024)).result();
    expect(fullForkRes.stopReason).toBe('error');
    expect(fullForkRes.errorMessage).toContain('final serialized item must be a user message');
    const partialForkRes = await (await fork.stream(3, 'Summarize turn 1.', undefined, 1024)).result();
    expect(partialForkRes.stopReason).toBe('error');
    expect(partialForkRes.errorMessage).toContain('final serialized item must be a user message');
    expect(requests).toHaveLength(1);
    expect((requests[0]!.messages as Record<string, unknown>[]).at(-1)).toEqual({
      role: 'system',
      content: [],
      output_config: { effort: 'high' },
    });
  });

  it('rejects silent final-item suffix loss on full-length messages forks while allowing intentional partial forks', async () => {
    const anthropicModel: Model<'anthropic-messages'> = {
      ...model,
      id: 'claude-sonnet-4-5',
      api: 'anthropic-messages',
      provider: 'anthropic',
    };
    const context = normalizeContext({
      systemPrompt: 'Stable system prompt.',
      tools: [{ name: 'read', description: 'Read a file', parameters: Type.Object({ path: Type.String() }) }],
      messages: [
        { role: 'user', content: 'Turn 1', timestamp: 1 },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'Reply 1' }],
          api: anthropicModel.api,
          provider: anthropicModel.provider,
          model: anthropicModel.id,
          stopReason: 'stop',
          timestamp: 2,
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        },
        { role: 'user', content: 'Turn 2 final line', timestamp: 3 },
      ],
    });
    const options = {
      apiKey: 'synthetic-key',
      sessionId: 'anthropic-suffix-loss-guard',
      cacheRetention: 'short' as const,
      maxTokens: 4096,
    };

    // Full-length fork dropping the final main item must fail closed.
    let calls = 0;
    const truncatedFork = createRequestFork(streamSimple, anthropicModel, context, {
      ...options,
      onPayload: (payload) => {
        calls += 1;
        if (calls === 1) return payload;
        const copy = structuredClone(payload) as { messages: Record<string, unknown>[] };
        copy.messages.splice(copy.messages.length - 2, 1);
        return copy;
      },
    });
    expect((await (await truncatedFork.main()).result()).stopReason).toBe('stop');
    const truncatedRes = await (await truncatedFork.stream(truncatedFork.prefixLength, 'Summarize all.')).result();
    expect(truncatedRes.stopReason).toBe('error');
    expect(truncatedRes.errorMessage).toContain('changed the full encoded messages prefix length');
    expect(requests).toHaveLength(1);

    // Intentional partial fork (through Reply 1, before Turn 2) remains allowed.
    requests.length = 0;
    const partialFork = createRequestFork(streamSimple, anthropicModel, context, options);
    expect((await (await partialFork.main()).result()).stopReason).toBe('stop');
    const partialRes = await (await partialFork.stream(3, 'Summarize turn 1.', undefined, 1024)).result();
    expect(partialRes.stopReason, partialRes.errorMessage).toBe('stop');
    expect(requests).toHaveLength(2);
    const mainMessages = requests[0]!.messages as Record<string, unknown>[];
    const forkMessages = requests[1]!.messages as Record<string, unknown>[];
    expect(forkMessages).toHaveLength(3);
    expect(JSON.stringify(forkMessages.slice(0, 2))).toBe(JSON.stringify(mainMessages.slice(0, 2)));
    expect(forkMessages.at(-1)?.role).toBe('user');
    expect(JSON.stringify(forkMessages.at(-1))).not.toContain('cache_control');
  });

});
