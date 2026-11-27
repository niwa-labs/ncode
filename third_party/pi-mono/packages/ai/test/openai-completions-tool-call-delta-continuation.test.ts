import { describe, expect, it, vi } from "vitest";
import { getModel, streamSimple } from "../src/compat.ts";
import type { AssistantMessage } from "../src/types.ts";

// Gemini's OpenAI-compatible endpoint sends a tool call's id and name in the first
// delta and the argument fragments afterwards without `index` or `id`. Each fragment
// used to open a new, empty tool call block.

const mockState = vi.hoisted(() => ({
	chunks: [] as unknown[],
}));

vi.mock("openai", () => {
	class FakeOpenAI {
		chat = {
			completions: {
				create: () => {
					const stream = {
						async *[Symbol.asyncIterator]() {
							for (const chunk of mockState.chunks) yield chunk;
						},
					};
					const promise = Promise.resolve(stream) as Promise<typeof stream> & {
						withResponse: () => Promise<{
							data: typeof stream;
							response: { status: number; headers: Headers };
						}>;
					};
					promise.withResponse = async () => ({
						data: stream,
						response: { status: 200, headers: new Headers() },
					});
					return promise;
				},
			},
		};
	}

	return { default: FakeOpenAI };
});

type ToolCallDelta = {
	index?: number;
	id?: string;
	function?: { name?: string; arguments?: string };
};

const delta = (toolCall: ToolCallDelta) => ({ choices: [{ delta: { tool_calls: [toolCall] } }] });
const finish = { choices: [{ delta: {}, finish_reason: "tool_calls" }] };

async function run(chunks: unknown[]): Promise<AssistantMessage> {
	mockState.chunks = chunks;
	const { compat: _compat, ...baseModel } = getModel("openai", "gpt-4o-mini")!;
	const model = { ...baseModel, api: "openai-completions" } as const;
	return streamSimple(
		model,
		{ messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
		{ apiKey: "test" },
	).result();
}

const toolCalls = (message: AssistantMessage) =>
	message.content.filter((block) => block.type === "toolCall");

describe("openai-completions tool call deltas without index or id", () => {
	it("continues the last tool call instead of opening an empty one", async () => {
		const message = await run([
			delta({ id: "call_1", function: { name: "read", arguments: '{"path":' } }),
			delta({ function: { arguments: '"a.ts"' } }),
			delta({ function: { arguments: "}" } }),
			finish,
		]);

		expect(toolCalls(message)).toMatchObject([
			{ id: "call_1", name: "read", arguments: { path: "a.ts" } },
		]);
	});

	it("keeps parallel calls with an index apart and still follows the last one touched", async () => {
		const message = await run([
			delta({ index: 0, id: "call_a", function: { name: "read", arguments: '{"path":"a"}' } }),
			delta({ index: 1, id: "call_b", function: { name: "grep", arguments: '{"pattern":' } }),
			delta({ function: { arguments: '"x"}' } }),
			finish,
		]);

		expect(toolCalls(message)).toMatchObject([
			{ id: "call_a", name: "read", arguments: { path: "a" } },
			{ id: "call_b", name: "grep", arguments: { pattern: "x" } },
		]);
	});

	it("opens a block when nothing has been started, as before", async () => {
		const message = await run([
			delta({ function: { name: "read", arguments: '{"path":"a"}' } }),
			finish,
		]);

		expect(toolCalls(message)).toMatchObject([{ name: "read", arguments: { path: "a" } }]);
	});

	it("is unchanged for deltas that carry an index", async () => {
		const message = await run([
			delta({ index: 0, id: "call_a", function: { name: "read", arguments: '{"path":' } }),
			delta({ index: 0, function: { arguments: '"a"}' } }),
			finish,
		]);

		expect(toolCalls(message)).toMatchObject([
			{ id: "call_a", name: "read", arguments: { path: "a" } },
		]);
	});
});
