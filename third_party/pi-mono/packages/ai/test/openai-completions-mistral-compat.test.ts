import { describe, expect, it, vi } from "vitest";
import { streamSimple } from "../src/compat.ts";
import type { Context, Model, OpenAICompletionsCompat, Tool } from "../src/types.ts";

function buildModel(overrides: Partial<Model<"openai-completions">> = {}): Model<"openai-completions"> {
	return {
		id: "mistral-large-latest",
		name: "Mistral Large",
		api: "openai-completions",
		provider: "mistral",
		baseUrl: "https://api.mistral.ai/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 4096,
		...overrides,
	};
}

const TOOL_WITH_KEYWORDS: Tool = {
	name: "search",
	description: "Search documents",
	parameters: {
		$schema: "https://json-schema.org/draft/2020-12/schema",
		$id: "https://example.invalid/schemas/search.json",
		type: "object",
		properties: {
			query: { type: "string" },
		},
		required: ["query"],
	} as unknown as Tool["parameters"],
};

const TEST_CONTEXT: Context = {
	messages: [{ role: "user", content: "hello", timestamp: 0 }],
	tools: [TOOL_WITH_KEYWORDS],
};

async function captureWireBody(
	model: Model<"openai-completions">,
	options: {
		reasoning?: "high";
		maxTokens?: number;
		sessionId?: string;
		cacheRetention?: "long" | "short";
	} = {},
): Promise<Record<string, unknown>> {
	let capturedBody: Record<string, unknown> | undefined;
	const sse =
		'data: {"id":"cmpl-1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
	const fakeFetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
		capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
		return new Response(sse, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	}) as unknown as typeof globalThis.fetch;

	const result = await streamSimple(model, TEST_CONTEXT, {
		apiKey: "test-key",
		maxRetries: 0,
		maxTokens: options.maxTokens ?? 512,
		reasoning: options.reasoning ?? "high",
		sessionId: options.sessionId ?? "session-123",
		cacheRetention: options.cacheRetention ?? "long",
		fetch: fakeFetch,
	}).result();

	expect(result.stopReason).toBe("stop");
	expect(capturedBody).toBeDefined();
	return capturedBody!;
}

describe("openai-completions Mistral compatibility", () => {
	it.each([
		{
			label: 'provider: "mistral"',
			model: buildModel({ provider: "mistral", baseUrl: "https://proxy.example.invalid/v1" }),
		},
		{
			label: 'custom provider with baseUrl "https://api.mistral.ai/v1"',
			model: buildModel({ provider: "custom-mistral", baseUrl: "https://api.mistral.ai/v1" }),
		},
	])("strips unsupported OpenAI params and schema keywords for $label", async ({ model }) => {
		const body = await captureWireBody(model);

		expect(body).not.toHaveProperty("store");
		expect(body).not.toHaveProperty("stream_options");
		expect(body).not.toHaveProperty("max_completion_tokens");
		expect(body).not.toHaveProperty("reasoning_effort");
		expect(body).not.toHaveProperty("prompt_cache_key");
		expect(body).not.toHaveProperty("prompt_cache_retention");
		expect(body.max_tokens).toBe(512);

		const tools = body.tools as Array<{ function: { strict?: unknown; parameters: Record<string, unknown> } }>;
		expect(tools).toHaveLength(1);
		expect(tools[0]?.function).not.toHaveProperty("strict");
		expect(tools[0]?.function.parameters).not.toHaveProperty("$schema");
		expect(tools[0]?.function.parameters).not.toHaveProperty("$id");
		expect(tools[0]?.function.parameters.type).toBe("object");
		expect(tools[0]?.function.parameters.required).toEqual(["query"]);
	});

	it("respects explicit model.compat overrides on Mistral models", async () => {
		const compat: OpenAICompletionsCompat = {
			supportsStore: true,
			supportsUsageInStreaming: true,
			maxTokensField: "max_completion_tokens",
			supportsReasoningEffort: true,
			supportsStrictMode: true,
		};
		const body = await captureWireBody(buildModel({ compat }));

		expect(body.store).toBe(false);
		expect(body.stream_options).toEqual({ include_usage: true });
		expect(body.max_completion_tokens).toBe(512);
		expect(body).not.toHaveProperty("max_tokens");
		expect(body.reasoning_effort).toBe("high");

		const tools = body.tools as Array<{ function: { strict?: unknown } }>;
		expect(tools[0]?.function.strict).toBe(false);
	});

	it("leaves non-Mistral lookalike hosts untouched", async () => {
		const model = buildModel({
			provider: "custom-openai",
			baseUrl: "https://api.mistral.ai.example.com/v1",
		});
		const body = await captureWireBody(model);

		expect(body.store).toBe(false);
		expect(body.stream_options).toEqual({ include_usage: true });
		expect(body.max_completion_tokens).toBe(512);
		expect(body).not.toHaveProperty("max_tokens");
		expect(body.reasoning_effort).toBe("high");
		expect(body.prompt_cache_key).toBe("session-123");

		const tools = body.tools as Array<{ function: { parameters: Record<string, unknown> } }>;
		expect(tools[0]?.function.parameters.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
		expect(tools[0]?.function.parameters.$id).toBe("https://example.invalid/schemas/search.json");
	});
});
