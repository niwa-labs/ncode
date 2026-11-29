import { describe, expect, it, vi } from "vitest";
import { buildBaseOptions } from "../src/api/simple-options.ts";
import { getModel, streamSimple } from "../src/compat.ts";
import { createModels } from "../src/models.ts";
import { fauxProvider } from "../src/providers/faux.ts";
import type { Api, Context, Model } from "../src/types.ts";
import { notifyProviderError } from "../src/utils/provider-error.ts";

const USER_CONTEXT: Context = {
	messages: [{ role: "user", content: "hi", timestamp: 0 }],
};

function openaiCompletionsModel(): Model<"openai-completions"> {
	const { compat: _compat, ...baseModel } = getModel("openai", "gpt-4o-mini")!;
	return { ...baseModel, api: "openai-completions", baseUrl: "https://example.invalid/v1" };
}

function anthropicModel(): Model<"anthropic-messages"> {
	const baseModel = getModel("anthropic", "claude-sonnet-4-5")!;
	return { ...baseModel, baseUrl: "https://example.invalid" };
}

function rateLimitFetch(retryAfter: string, body: string): typeof globalThis.fetch {
	return vi.fn(async () => {
		return new Response(body, {
			status: 429,
			headers: {
				"content-type": "application/json",
				"retry-after": retryAfter,
			},
		});
	}) as unknown as typeof globalThis.fetch;
}

describe("onProviderError observer seam", () => {
	it("forwards onProviderError through buildBaseOptions", () => {
		const onProviderError = vi.fn();
		const base = buildBaseOptions(openaiCompletionsModel(), USER_CONTEXT, { onProviderError });
		expect(base.onProviderError).toBe(onProviderError);
	});

	it("delivers the raw OpenAI SDK error with Retry-After headers before formatting output.errorMessage", async () => {
		const observed: Array<{ error: unknown; model: Model<Api> }> = [];
		const model = openaiCompletionsModel();
		const result = await streamSimple(model, USER_CONTEXT, {
			apiKey: "test-key",
			maxRetries: 0,
			fetch: rateLimitFetch("17", JSON.stringify({ error: { message: "rate limited" } })),
			onProviderError: (error, errorModel) => {
				observed.push({ error, model: errorModel });
			},
		}).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("429");
		expect(observed).toHaveLength(1);
		expect(observed[0]?.model).toBe(model);
		const rawError = observed[0]?.error as { status?: number; headers?: Headers };
		expect(rawError.status).toBe(429);
		expect(rawError.headers?.get("retry-after")).toBe("17");
	});

	it("delivers the raw Anthropic SDK error with Retry-After headers", async () => {
		const observed: Array<{ error: unknown; model: Model<Api> }> = [];
		const model = anthropicModel();
		const result = await streamSimple(model, USER_CONTEXT, {
			apiKey: "test-key",
			maxRetries: 0,
			fetch: rateLimitFetch(
				"23",
				JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow down" } }),
			),
			onProviderError: (error, errorModel) => {
				observed.push({ error, model: errorModel });
			},
		}).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("429");
		expect(observed).toHaveLength(1);
		expect(observed[0]?.model).toBe(model);
		const rawError = observed[0]?.error as { status?: number; headers?: Headers };
		expect(rawError.status).toBe(429);
		expect(rawError.headers?.get("retry-after")).toBe("23");
	});

	it("isolates throws from onProviderError without altering the formatted error result", async () => {
		const model = openaiCompletionsModel();
		const result = await streamSimple(model, USER_CONTEXT, {
			apiKey: "test-key",
			maxRetries: 0,
			fetch: rateLimitFetch("5", JSON.stringify({ error: { message: "too many requests" } })),
			onProviderError: () => {
				throw new Error("observer boom");
			},
		}).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("too many requests");
		expect(result.errorMessage).not.toContain("observer boom");
	});

	it("notifies onProviderError from the faux provider and isolates helper throws", async () => {
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const thrown = Object.assign(new Error("faux rate limit"), {
			status: 429,
			headers: new Headers({ "retry-after": "9" }),
		});
		faux.setResponses([
			() => {
				throw thrown;
			},
		]);
		const observed: Array<{ error: unknown; model: Model<Api> }> = [];
		const model = faux.getModel();
		const result = await models.completeSimple(model, USER_CONTEXT, {
			onProviderError: (error, errorModel) => {
				observed.push({ error, model: errorModel });
			},
		});

		expect(result.stopReason).toBe("error");
		expect(observed).toEqual([{ error: thrown, model }]);
		expect(() =>
			notifyProviderError(
				() => {
					throw new Error("helper boom");
				},
				thrown,
				model,
			),
		).not.toThrow();
	});
});
