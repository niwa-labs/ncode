/**
 * Agent loop that works with AgentMessage throughout.
 * Transforms to Message[] only at the LLM call boundary.
 */

import {
	type AssistantMessage,
	type ClientIdentity,
	EventStream,
	getCurrentTools,
	getToolStateChanges,
	mergeClientIdentity,
	normalizeContext,
	PI_ATTRIBUTION,
	type SystemMessage,
	type ToolResultMessage,
	type ToolStateChanges,
	toToolDeclaration,
	validateToolArguments,
} from "@earendil-works/pi-ai";
import { getDefaultStreamFn } from "./stream-fn.ts";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolCall,
	AgentToolCallOutcome,
	AgentToolResult,
	BeforeToolCallContext,
	PrepareNextTurnContext,
	StreamFn,
} from "./types.ts";

export type AgentEventSink = (event: AgentEvent) => Promise<void> | void;

/**
 * Request identity of agent loops: pi-ai's defaults with provider attribution to pi. `AgentLoopConfig.identity`
 * overrides it field by field.
 */
export const DEFAULT_AGENT_IDENTITY: ClientIdentity = { attribution: PI_ATTRIBUTION };

/**
 * Start an agent loop with a new prompt message.
 * The prompt is added to the context and events are emitted for it.
 */
export function agentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	const stream = createAgentStream();

	void runAgentLoop(
		prompts,
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
	).then((messages) => {
		stream.end(messages);
	});

	return stream;
}

/**
 * Continue an agent loop from the current context without adding a new message.
 * Used for retries - context already has user message or tool results.
 *
 * **Important:** The last message in context must convert to a `user` or `toolResult` message
 * via `convertToLlm`. If it doesn't, the LLM provider will reject the request.
 * This cannot be validated here since `convertToLlm` is only called once per turn.
 */
export function agentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const stream = createAgentStream();

	void runAgentLoopContinue(
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
	).then((messages) => {
		stream.end(messages);
	});

	return stream;
}

export function runAgentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	const initialMessages = declareToolChanges(context, prompts);
	const currentContext: AgentContext = {
		...context,
		messages: [...context.messages, ...initialMessages],
	};
	return executeAgentLoop(initialMessages, currentContext, config, emit, signal, streamFn);
}

/** Separate frame, so a long run does not keep the caller's original context alive. */
async function executeAgentLoop(
	initialMessages: AgentMessage[],
	currentContext: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	const newMessages: AgentMessage[] = [...initialMessages];

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });
	for (const message of initialMessages) {
		await emit({ type: "message_start", message });
		await emit({ type: "message_end", message });
	}

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
	return newMessages;
}

export async function runAgentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const newMessages: AgentMessage[] = [];
	const currentContext: AgentContext = { ...context };

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
	return newMessages;
}

function createAgentStream(): EventStream<AgentEvent, AgentMessage[]> {
	return new EventStream<AgentEvent, AgentMessage[]>(
		(event: AgentEvent) => event.type === "agent_end",
		(event: AgentEvent) => (event.type === "agent_end" ? event.messages : []),
	);
}

/**
 * Main loop logic shared by agentLoop and agentLoopContinue.
 */
async function runLoop(
	initialContext: AgentContext,
	newMessages: AgentMessage[],
	initialConfig: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
): Promise<void> {
	let currentContext = initialContext;
	let config = initialConfig;
	let lastCompletedTurn: PrepareNextTurnContext | undefined;
	let explicitContinuation = false;
	// Check for steering messages at start (user may have typed while waiting)
	let pendingMessages: AgentMessage[] = (await config.getSteeringMessages?.()) || [];

	// Outer loop: continues when queued follow-up messages arrive after agent would stop
	while (true) {
		let hasMoreToolCalls = true;

		// Inner loop: process tool calls and steering messages
		while (hasMoreToolCalls || pendingMessages.length > 0) {
			let preparedMessages: AgentMessage[] = [];
			if (lastCompletedTurn) {
				const nextTurnSnapshot = await config.prepareNextTurn?.(lastCompletedTurn);
				if (nextTurnSnapshot) {
					currentContext = nextTurnSnapshot.context ?? currentContext;
					preparedMessages = nextTurnSnapshot.messages ?? [];
					config = {
						...config,
						model: nextTurnSnapshot.model ?? config.model,
						reasoning:
							nextTurnSnapshot.thinkingLevel === undefined
								? config.reasoning
								: nextTurnSnapshot.thinkingLevel === "off"
									? undefined
									: nextTurnSnapshot.thinkingLevel,
					};
				}
				// Preparation can be long-running (for example, compaction). Pick up steering
				// queued while it ran. Only poll again if the earlier poll returned nothing;
				// otherwise one-at-a-time mode would deliver two messages in this turn.
				if (pendingMessages.length === 0) {
					pendingMessages = (await config.getSteeringMessages?.()) || [];
				}
				await emit({ type: "turn_start" });
			}

			// Process prepared and queued messages before the next assistant response.
			for (const message of declareToolChanges(currentContext, [...preparedMessages, ...pendingMessages])) {
				await emit({ type: "message_start", message });
				await emit({ type: "message_end", message });
				currentContext.messages.push(message);
				newMessages.push(message);
			}
			pendingMessages = [];

			const requestUpdate = await config.prepareRequest?.(
				{
					context: currentContext,
					model: config.model,
					thinkingLevel: config.reasoning ?? "off",
				},
				signal,
			);
			if (requestUpdate) {
				currentContext = requestUpdate.context ?? currentContext;
				config = {
					...config,
					model: requestUpdate.model ?? config.model,
					reasoning:
						requestUpdate.thinkingLevel === undefined
							? config.reasoning
							: requestUpdate.thinkingLevel === "off"
								? undefined
								: requestUpdate.thinkingLevel,
				};
			}

			// Stream assistant response
			const message = await streamAssistantResponse(currentContext, config, signal, emit, streamFunction);
			newMessages.push(message);

			if (message.stopReason === "error" || message.stopReason === "aborted") {
				lastCompletedTurn = {
					message,
					toolResults: [],
					context: currentContext,
					newMessages,
				};
				await config.finishTurn?.(lastCompletedTurn, signal);
				await emit({ type: "turn_end", message, toolResults: [] });
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}

			// Check for tool calls
			const toolCalls = message.content.filter((c) => c.type === "toolCall");

			const toolResults: ToolResultMessage[] = [];
			hasMoreToolCalls = false;
			if (toolCalls.length > 0) {
				// A "length" stop means the output was cut off by the token limit, so
				// every tool call in the message may carry truncated arguments. Fail
				// them all instead of executing potentially borked calls.
				const executedToolBatch =
					message.stopReason === "length"
						? await failToolCallsFromTruncatedMessage(toolCalls, emit)
						: await executeToolCalls(currentContext, message, config, signal, emit);
				toolResults.push(...executedToolBatch.messages);
				hasMoreToolCalls = !executedToolBatch.terminate;

				for (const result of toolResults) {
					currentContext.messages.push(result);
					newMessages.push(result);
				}
			}

			lastCompletedTurn = {
				message,
				toolResults,
				context: currentContext,
				newMessages,
			};
			const decision = await config.finishTurn?.(lastCompletedTurn, signal);
			await emit({ type: "turn_end", message, toolResults });

			if (decision?.action === "end") {
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}

			explicitContinuation = decision?.action === "continue";
			pendingMessages = (await config.getSteeringMessages?.()) || [];
			// MiniMax host seam: post-dequeue steering admission veto. When admission
			// rejects continuation, end the run gracefully — the veto wins over pending
			// tool-call continuation, so no further provider request is issued for it.
			if ((await config.shouldStopAfterSteering?.()) === true) {
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}
			if (hasMoreToolCalls || pendingMessages.length > 0) {
				explicitContinuation = false;
			}
		}

		// Agent would stop here. Check for follow-up messages.
		const followUpMessages = (await config.getFollowUpMessages?.()) || [];
		if (followUpMessages.length > 0) {
			// Set as pending so inner loop processes them
			explicitContinuation = false;
			pendingMessages = followUpMessages;
			continue;
		}

		// No natural request was selected, so fulfill the continuation decision with one context-only turn.
		if (explicitContinuation) {
			explicitContinuation = false;
			continue;
		}

		// No more messages, exit
		break;
	}

	await emit({ type: "agent_end", messages: newMessages });
}

/**
 * Declare tool loadout changes to the model.
 *
 * `context.tools` is what the runtime can execute; the transcript's system messages declare
 * what the model may call. Before each request the difference becomes `toolsAdded` and
 * `toolsRemoved` on a system message. When a pending system message exists, its tool fields
 * are treated as intent and replaced with the delta between the committed transcript and
 * the executable set, so replay always yields exactly `context.tools`. Otherwise a new
 * system message is inserted before the first non-system pending message.
 */
export function declareToolChanges(context: AgentContext, pendingMessages: AgentMessage[]): AgentMessage[] {
	let systemIndex = -1;
	for (let i = pendingMessages.length - 1; i >= 0; i--) {
		if (pendingMessages[i].role === "system") {
			systemIndex = i;
			break;
		}
	}
	const pending = pendingMessages[systemIndex] as SystemMessage | undefined;
	const baseline = pending
		? pendingMessages.map((message, index) =>
				index === systemIndex ? withToolChanges(pending, NO_CHANGES) : message,
			)
		: pendingMessages;
	const changes = getToolStateChanges(
		getCurrentTools([...context.messages, ...baseline]),
		(context.tools ?? []).map(toToolDeclaration),
	);
	const unchanged = changes.toolsAdded.length === 0 && changes.toolsRemoved.length === 0;

	if (pending) {
		// Keep the caller's message object when it already declares no tool changes.
		if (unchanged && !pending.toolsAdded?.length && !pending.toolsRemoved?.length) return pendingMessages;
		return baseline.map((message, index) => (index === systemIndex ? withToolChanges(pending, changes) : message));
	}
	if (unchanged) return pendingMessages;
	const update = withToolChanges({ role: "system", content: "", timestamp: Date.now() }, changes);
	const insertIndex = pendingMessages.findIndex((message) => message.role !== "system");
	const index = insertIndex === -1 ? pendingMessages.length : insertIndex;
	return [...pendingMessages.slice(0, index), update, ...pendingMessages.slice(index)];
}

const NO_CHANGES: ToolStateChanges = { toolsAdded: [], toolsRemoved: [] };

/** Copy a system message with its tool fields replaced by `changes`; empty lists omit the field. */
function withToolChanges(message: SystemMessage, { toolsAdded, toolsRemoved }: ToolStateChanges): SystemMessage {
	const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
	return {
		...rest,
		...(toolsAdded.length > 0 ? { toolsAdded } : {}),
		...(toolsRemoved.length > 0 ? { toolsRemoved } : {}),
	};
}

/**
 * Stream an assistant response from the LLM.
 * This is where AgentMessage[] gets transformed to Message[] for the LLM.
 */
async function streamAssistantResponse(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
): Promise<AssistantMessage> {
	// Apply context transform if configured (AgentMessage[] → AgentMessage[])
	let messages = context.messages;
	if (config.transformContext) {
		messages = await config.transformContext(messages, signal);
	}

	// Convert to LLM-compatible messages (AgentMessage[] → Message[])
	const llmMessages = await config.convertToLlm(messages);

	const llmContext = normalizeContext({ messages: llmMessages });

	// Resolve API key (important for expiring tokens)
	const resolvedApiKey =
		(config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) || config.apiKey;

	const response = await streamFunction(config.model, llmContext, {
		...config,
		apiKey: resolvedApiKey,
		identity: mergeClientIdentity(DEFAULT_AGENT_IDENTITY, config.identity),
		signal,
	});
	// Record the requested level, whichever stream function answered. The
	// MiniMax unexpected-tool-call fallback (if configured) is applied to every
	// finalized result of this response: successful structural tool calls the
	// host did not declare become terminal text, never an execution.
	const result = async () =>
		normalizeUnexpectedToolCall(
			Object.assign(await response.result(), { thinkingLevel: config.reasoning ?? "off" }),
			config,
		);

	let partialMessage: AssistantMessage | null = null;
	let addedPartial = false;

	for await (const event of response) {
		switch (event.type) {
			case "start":
				partialMessage = event.partial;
				context.messages.push(partialMessage);
				addedPartial = true;
				await emit({ type: "message_start", message: { ...partialMessage } });
				break;

			case "text_start":
			case "text_delta":
			case "text_end":
			case "thinking_start":
			case "thinking_delta":
			case "thinking_end":
			case "toolcall_start":
			case "toolcall_delta":
			case "toolcall_end":
				if (partialMessage) {
					partialMessage = event.partial;
					context.messages[context.messages.length - 1] = partialMessage;
					await emit({
						type: "message_update",
						assistantMessageEvent: event,
						message: { ...partialMessage },
					});
				}
				break;

			case "done":
			case "error": {
				const finalMessage = await result();
				if (addedPartial) {
					context.messages[context.messages.length - 1] = finalMessage;
				} else {
					context.messages.push(finalMessage);
				}
				if (!addedPartial) {
					await emit({ type: "message_start", message: { ...finalMessage } });
				}
				await emit({ type: "message_end", message: finalMessage });
				return finalMessage;
			}
		}
	}

	const finalMessage = await result();
	if (addedPartial) {
		context.messages[context.messages.length - 1] = finalMessage;
	} else {
		context.messages.push(finalMessage);
		await emit({ type: "message_start", message: { ...finalMessage } });
	}
	await emit({ type: "message_end", message: finalMessage });
	return finalMessage;
}

/**
 * MiniMax host seam: finalize an unexpected provider tool call as a terminal text response.
 *
 * Only a SUCCESSFUL response carrying at least one `toolCall` block is normalized: the call
 * blocks are stripped, the fallback text is appended once after the provider text, and the
 * stop reason becomes "stop" — the loop then treats the turn as a plain text answer, with no
 * execution and no second hop. Error and aborted responses pass through untouched.
 */
export function normalizeUnexpectedToolCall(
	message: AssistantMessage,
	config: AgentLoopConfig,
): AssistantMessage {
	const fallback = config.unexpectedToolCallFallback?.trim();
	if (
		!fallback ||
		message.stopReason === "error" ||
		message.stopReason === "aborted" ||
		!message.content.some((block) => block.type === "toolCall")
	) {
		return message;
	}
	const content = message.content.filter((block) => block.type !== "toolCall");
	const existingFallback = content.some((block) => block.type === "text" && block.text.includes(fallback));
	if (!existingFallback) {
		const textIndex = content.findLastIndex((block) => block.type === "text");
		const textBlock = content[textIndex];
		if (textBlock?.type === "text" && textBlock.text.trim()) {
			content[textIndex] = { ...textBlock, text: `${textBlock.text.trimEnd()}\n\n${fallback}` };
		} else {
			content.push({ type: "text", text: fallback });
		}
	}
	return {
		...message,
		content,
		stopReason: "stop",
	};
}

/**
 * Fail all tool calls from an assistant message that was truncated by the
 * output token limit. Streamed tool-call arguments are finalized with a
 * best-effort JSON salvage parser, so a truncated message can yield tool calls
 * whose arguments parse and validate but are silently incomplete. None of them
 * are safe to execute; report each as an error so the model can re-issue them.
 */
export async function failToolCallsFromTruncatedMessage(
	toolCalls: AgentToolCall[],
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const messages: ToolResultMessage[] = [];
	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});
		const finalized: FinalizedToolCallOutcome = {
			toolCall,
			result: createErrorToolResult(
				`Tool call "${toolCall.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`,
			),
			isError: true,
		};
		await emitToolExecutionEnd(finalized, emit);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		messages.push(toolResultMessage);
	}
	return { messages, terminate: false };
}

const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10;

type ToolCallExecutionGroup =
	| { mode: "sequential"; calls: AgentToolCall[] }
	| { mode: "parallel"; calls: AgentToolCall[] };

function isSequentialToolCall(
	toolCall: AgentToolCall,
	batchContext: AgentContext,
	config: AgentLoopConfig,
): boolean {
	if (config.toolExecution === "sequential") return true;
	return batchContext.tools?.find((t) => t.name === toolCall.name)?.executionMode === "sequential";
}

function partitionToolCallGroups(
	toolCalls: readonly AgentToolCall[],
	batchContext: AgentContext,
	config: AgentLoopConfig,
): ToolCallExecutionGroup[] {
	const groups: ToolCallExecutionGroup[] = [];
	for (const toolCall of toolCalls) {
		if (isSequentialToolCall(toolCall, batchContext, config)) {
			groups.push({ mode: "sequential", calls: [toolCall] });
			continue;
		}
		const previous = groups.at(-1);
		if (previous?.mode === "parallel") {
			previous.calls.push(toolCall);
		} else {
			groups.push({ mode: "parallel", calls: [toolCall] });
		}
	}
	return groups;
}

/**
 * Execute tool calls from an assistant message.
 *
 * Contiguous parallel-safe tool calls run concurrently up to a bounded rolling
 * pool, while `sequential` tools act as exclusive barriers so mixed batches
 * like `[read, read, edit, read, read]` overlap reads around mutations instead
 * of demoting the entire batch to sequential execution.
 */
async function executeToolCalls(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const toolCalls = assistantMessage.content.filter((c) => c.type === "toolCall");
	const batchContext = withResolvedMissingTools(currentContext, toolCalls, config);
	if (config.toolExecution === "sequential") {
		return executeToolCallsSequential(batchContext, assistantMessage, toolCalls, config, signal, emit);
	}
	const groups = partitionToolCallGroups(toolCalls, batchContext, config);
	if (groups.length === 1 && groups[0]!.mode === "parallel") {
		return executeToolCallsParallel(batchContext, assistantMessage, toolCalls, config, signal, emit);
	}
	if (groups.every((group) => group.mode === "sequential")) {
		return executeToolCallsSequential(batchContext, assistantMessage, toolCalls, config, signal, emit);
	}

	const messages: ToolResultMessage[] = [];
	const ownerInputGenerationAtBatchStart = await config.ownerInputGeneration?.();
	let nextCallOffset = 0;

	for (const [groupIndex, group] of groups.entries()) {
		if (
			groupIndex > 0 &&
			ownerInputGenerationAtBatchStart !== undefined &&
			(await config.ownerInputGeneration?.()) !== ownerInputGenerationAtBatchStart &&
			!signal?.aborted
		) {
			const skippedMessages = await emitSkippedToolCallsForReason(
				toolCalls.slice(nextCallOffset),
				(skipped) =>
					`Tool call "${skipped.name}" was not started because new user input was accepted while this batch was running; reconsider this call against the new instruction and issue it again if it is still needed.`,
				emit,
			);
			messages.push(...skippedMessages);
			return { messages, terminate: false };
		}

		const groupOutcome =
			group.mode === "parallel"
				? await executeToolCallsParallel(batchContext, assistantMessage, group.calls, config, signal, emit)
				: await executeToolCallsSequential(
						batchContext,
						assistantMessage,
						group.calls,
						config,
						signal,
						emit,
						ownerInputGenerationAtBatchStart,
					);
		messages.push(...groupOutcome.messages);
		nextCallOffset += group.calls.length;

		if (groupOutcome.terminate) {
			if (nextCallOffset < toolCalls.length) {
				const skippedMessages = await emitSkippedToolCallsForReason(
					toolCalls.slice(nextCallOffset),
					() => "Tool execution skipped because the agent was stopped by a hook",
					emit,
				);
				messages.push(...skippedMessages);
			}
			return { messages, terminate: true };
		}
	}

	return { messages, terminate: false };
}

async function emitSkippedToolCallsForReason(
	toolCalls: readonly AgentToolCall[],
	reasonFor: (toolCall: AgentToolCall) => string,
	emit: AgentEventSink,
): Promise<ToolResultMessage[]> {
	const messages: ToolResultMessage[] = [];
	for (const skippedToolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: skippedToolCall.id,
			toolName: skippedToolCall.name,
			args: skippedToolCall.arguments,
		});
		const skipped: FinalizedToolCallOutcome = {
			toolCall: skippedToolCall,
			result: createErrorToolResult(reasonFor(skippedToolCall)),
			isError: true,
		};
		await emitToolExecutionEnd(skipped, emit);
		const skippedMessage = createToolResultMessage(skipped);
		await emitToolResultMessage(skippedMessage, emit);
		messages.push(skippedMessage);
	}
	return messages;
}

/**
 * Adds the tools the host resolved for this batch's uncataloged calls to the context the batch
 * executes with. The context used for model requests keeps its own tools.
 */
function withResolvedMissingTools(
	context: AgentContext,
	toolCalls: readonly AgentToolCall[],
	config: AgentLoopConfig,
): AgentContext {
	if (!config.resolveMissingTool) return context;
	const catalogNames = new Set((context.tools ?? []).map((tool) => tool.name));
	const resolved: AgentTool<any>[] = [];
	for (const toolCall of toolCalls) {
		if (catalogNames.has(toolCall.name)) continue;
		const tool = config.resolveMissingTool(toolCall);
		if (tool?.name !== toolCall.name) continue;
		if (!resolved.some((candidate) => candidate.name === tool.name)) resolved.push(tool);
	}
	return resolved.length === 0 ? context : { ...context, tools: [...(context.tools ?? []), ...resolved] };
}

type ExecutedToolCallBatch = {
	messages: ToolResultMessage[];
	terminate: boolean;
};

async function executeToolCallsSequential(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	inheritedOwnerInputGeneration?: number,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallOutcome[] = [];
	const messages: ToolResultMessage[] = [];
	// MiniMax host seam (reactive subagents §1.7, wave 3): the accepted
	// owner-input boundary spans the WHOLE tool round. The generation captured
	// here already reflects inputs accepted and drained BEFORE this batch; a
	// CHANGE at an inter-call boundary means an owner input arrived while the
	// earlier calls of THIS batch were running.
	const ownerInputGenerationAtBatchStart =
		inheritedOwnerInputGeneration !== undefined
			? inheritedOwnerInputGeneration
			: await config.ownerInputGeneration?.();

	for (const [toolIndex, toolCall] of toolCalls.entries()) {
		if (
			toolIndex > 0 &&
			ownerInputGenerationAtBatchStart !== undefined &&
			(await config.ownerInputGeneration?.()) !== ownerInputGenerationAtBatchStart &&
			!signal?.aborted
		) {
			// Yield-to-owner-input boundary: the remaining calls of the batch are
			// not started blind against an instruction the runtime already
			// accepted. Each still receives exactly one honest skipped outcome
			// (same shape as the terminate seam, WITHOUT terminate-agent): the
			// loop continues so the steering drain runs and the model turn is
			// not ended.
			for (const skippedToolCall of toolCalls.slice(toolIndex)) {
				await emit({
					type: "tool_execution_start",
					toolCallId: skippedToolCall.id,
					toolName: skippedToolCall.name,
					args: skippedToolCall.arguments,
				});
				const skipped: FinalizedToolCallOutcome = {
					toolCall: skippedToolCall,
					result: createErrorToolResult(
						`Tool call "${skippedToolCall.name}" was not started because new user input was accepted while this batch was running; reconsider this call against the new instruction and issue it again if it is still needed.`,
					),
					isError: true,
				};
				await emitToolExecutionEnd(skipped, emit);
				const skippedMessage = createToolResultMessage(skipped);
				await emitToolResultMessage(skippedMessage, emit);
				finalizedCalls.push(skipped);
				messages.push(skippedMessage);
			}
			break;
		}
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
		let finalized: FinalizedToolCallOutcome;
		if (preparation.kind === "immediate") {
			finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			};
			if (preparation.terminateAgent === true) finalized.terminateAgent = true;
		} else {
			const executed = await executePreparedToolCall(
				currentContext,
				assistantMessage,
				preparation,
				signal,
				emitToolExecutionUpdate(toolCall, emit),
				admittedExecutionStart(config, currentContext, assistantMessage, preparation),
			);
			finalized = await finalizeExecutedToolCall(
				currentContext,
				assistantMessage,
				preparation,
				executed,
				config,
				signal,
			);
		}

		await emitToolExecutionEnd(finalized, emit);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		finalizedCalls.push(finalized);
		messages.push(toolResultMessage);

		if (finalized.terminateAgent === true) {
			// MiniMax host seam: whole-agent stop. Every remaining call of the batch
			// still receives exactly one (skipped, error) outcome.
			for (const skippedToolCall of toolCalls.slice(toolIndex + 1)) {
				await emit({
					type: "tool_execution_start",
					toolCallId: skippedToolCall.id,
					toolName: skippedToolCall.name,
					args: skippedToolCall.arguments,
				});
				const skipped: FinalizedToolCallOutcome = {
					toolCall: skippedToolCall,
					result: createErrorToolResult(
						"Tool execution skipped because the agent was stopped by a hook",
					),
					isError: true,
				};
				await emitToolExecutionEnd(skipped, emit);
				const skippedMessage = createToolResultMessage(skipped);
				await emitToolResultMessage(skippedMessage, emit);
				finalizedCalls.push(skipped);
				messages.push(skippedMessage);
			}
			break;
		}
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(finalizedCalls),
	};
}

async function executeToolCallsParallel(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallEntry[] = [];
	const STOPPED_BY_HOOK = "Tool execution skipped because the agent was stopped by a hook";

	for (const [toolIndex, toolCall] of toolCalls.entries()) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
		if (preparation.kind === "immediate") {
			const finalized: FinalizedToolCallOutcome = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			};
			if (preparation.terminateAgent === true) finalized.terminateAgent = true;
			await emitToolExecutionEnd(finalized, emit);
			finalizedCalls.push(finalized);
			if (preparation.terminateAgent === true) {
				// MiniMax host seam: whole-agent stop. Prepared-but-unstarted calls and
				// the not-yet-prefetched tail all receive skipped error outcomes.
				await skipPreparedParallelToolCalls(finalizedCalls, STOPPED_BY_HOOK, emit);
				await appendSkippedParallelToolCalls(finalizedCalls, toolCalls.slice(toolIndex + 1), STOPPED_BY_HOOK, emit);
				break;
			}
			continue;
		}

		finalizedCalls.push({ kind: "prepared-entry", preparation });
	}

	const orderedFinalizedCalls = new Array<FinalizedToolCallOutcome>(finalizedCalls.length);
	const preparedIndices: number[] = [];
	for (const [index, entry] of finalizedCalls.entries()) {
		if (isPreparedToolCallEntry(entry)) {
			preparedIndices.push(index);
		} else {
			orderedFinalizedCalls[index] = entry;
		}
	}

	let nextPreparedCursor = 0;
	const workerCount = Math.min(DEFAULT_MAX_PARALLEL_TOOL_CALLS, preparedIndices.length);
	const runPreparedWorker = async (): Promise<void> => {
		for (;;) {
			const cursor = nextPreparedCursor;
			if (cursor >= preparedIndices.length) return;
			nextPreparedCursor += 1;
			const slotIndex = preparedIndices[cursor]!;
			const entry = finalizedCalls[slotIndex] as { kind: "prepared-entry"; preparation: PreparedToolCall };
			if (signal?.aborted) {
				const finalized: FinalizedToolCallOutcome = {
					toolCall: entry.preparation.toolCall,
					result: createErrorToolResult("Operation aborted"),
					isError: true,
				};
				await emitToolExecutionEnd(finalized, emit);
				orderedFinalizedCalls[slotIndex] = finalized;
				continue;
			}
			const executed = await executePreparedToolCall(
				currentContext,
				assistantMessage,
				entry.preparation,
				signal,
				emitToolExecutionUpdate(entry.preparation.toolCall, emit),
				admittedExecutionStart(config, currentContext, assistantMessage, entry.preparation),
			);
			const finalized = await finalizeExecutedToolCall(
				currentContext,
				assistantMessage,
				entry.preparation,
				executed,
				config,
				signal,
			);
			await emitToolExecutionEnd(finalized, emit);
			orderedFinalizedCalls[slotIndex] = finalized;
		}
	};
	await Promise.all(Array.from({ length: workerCount }, () => runPreparedWorker()));
	const messages: ToolResultMessage[] = [];
	for (const finalized of orderedFinalizedCalls) {
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		messages.push(toolResultMessage);
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(orderedFinalizedCalls),
	};
}

type PreparedToolCall = {
	kind: "prepared";
	toolCall: AgentToolCall;
	tool: AgentTool<any>;
	args: unknown;
};

type ImmediateToolCallOutcome = {
	kind: "immediate";
	result: AgentToolResult<any>;
	isError: boolean;
	/** MiniMax host seam: the blocked call requested whole-agent stop. */
	terminateAgent?: boolean;
};

type ExecutedToolCallOutcome = {
	result: AgentToolResult<any>;
	isError: boolean;
	durationMs: number;
};

type FinalizedToolCallOutcome = AgentToolCallOutcome;

/** The `beforeToolCall`, `onToolExecutionStart`, `afterToolCall`, and `missingToolMessage` hooks of {@link AgentLoopConfig}. */
export type ToolCallHooks = Pick<
	AgentLoopConfig,
	"beforeToolCall" | "onToolExecutionStart" | "afterToolCall" | "missingToolMessage"
>;

type ToolUpdateSink = (partialResult: AgentToolResult<any>) => Promise<void> | void;

/**
 * A parallel-batch entry: either an already-finalized outcome, or a prepared
 * call whose execution starts when the batch's `Promise.all` begins. The object
 * form (not a closure) lets whole-agent termination replace prepared entries
 * with skipped outcomes before any effect starts.
 */
type FinalizedToolCallEntry = FinalizedToolCallOutcome | { kind: "prepared-entry"; preparation: PreparedToolCall };

function isPreparedToolCallEntry(
	entry: FinalizedToolCallEntry,
): entry is { kind: "prepared-entry"; preparation: PreparedToolCall } {
	return typeof entry === "object" && entry !== null && "kind" in entry && entry.kind === "prepared-entry";
}

/** Replace every prepared-but-unstarted parallel entry with a skipped error outcome. */
async function skipPreparedParallelToolCalls(
	finalizedCalls: FinalizedToolCallEntry[],
	reason: string,
	emit: AgentEventSink,
): Promise<void> {
	for (const [index, entry] of finalizedCalls.entries()) {
		if (!isPreparedToolCallEntry(entry)) continue;
		const skipped: FinalizedToolCallOutcome = {
			toolCall: entry.preparation.toolCall,
			result: createErrorToolResult(reason),
			isError: true,
		};
		await emitToolExecutionEnd(skipped, emit);
		finalizedCalls[index] = skipped;
	}
}

/** Give the not-yet-prefetched tail of a parallel batch skipped error outcomes. */
async function appendSkippedParallelToolCalls(
	finalizedCalls: FinalizedToolCallEntry[],
	toolCalls: readonly AgentToolCall[],
	reason: string,
	emit: AgentEventSink,
): Promise<void> {
	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});
		const skipped: FinalizedToolCallOutcome = {
			toolCall,
			result: createErrorToolResult(reason),
			isError: true,
		};
		await emitToolExecutionEnd(skipped, emit);
		finalizedCalls.push(skipped);
	}
}

function shouldTerminateToolBatch(finalizedCalls: FinalizedToolCallOutcome[]): boolean {
	return (
		finalizedCalls.some((finalized) => finalized.terminateAgent === true) ||
		(finalizedCalls.length > 0 && finalizedCalls.every((finalized) => finalized.result.terminate === true))
	);
}

function prepareToolCallArguments(tool: AgentTool<any>, toolCall: AgentToolCall): AgentToolCall {
	if (!tool.prepareArguments) {
		return toolCall;
	}
	const preparedArguments = tool.prepareArguments(toolCall.arguments);
	if (preparedArguments === toolCall.arguments) {
		return toolCall;
	}
	return {
		...toolCall,
		arguments: preparedArguments as Record<string, any>,
	};
}

/**
 * MiniMax host seam wiring: build the admitted-execution boundary callback for one
 * prepared call, or undefined when the host did not configure `onToolExecutionStart`.
 */
function admittedExecutionStart(
	config: Pick<AgentLoopConfig, "onToolExecutionStart">,
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	prepared: PreparedToolCall,
): (() => void) | undefined {
	const hook = config.onToolExecutionStart;
	if (!hook) return undefined;
	return () =>
		hook({
			assistantMessage,
			toolCall: prepared.toolCall,
			args: prepared.args,
			context: currentContext,
		});
}

async function prepareToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCall: AgentToolCall,
	config: ToolCallHooks,
	signal: AbortSignal | undefined,
	tools: readonly AgentTool<any>[] = currentContext.tools ?? [],
): Promise<PreparedToolCall | ImmediateToolCallOutcome> {
	// Once aborted, skip preparation and the hooks; callers still record this result, so no call
	// is left without one (#9986).
	if (signal?.aborted) {
		return {
			kind: "immediate",
			result: createErrorToolResult("Operation aborted"),
			isError: true,
		};
	}
	const tool = tools.find((t) => t.name === toolCall.name);
	if (!tool) {
		return {
			kind: "immediate",
			result: createErrorToolResult(config.missingToolMessage?.(toolCall.name) ?? `Tool ${toolCall.name} not found`),
			isError: true,
		};
	}

	try {
		const preparedToolCall = prepareToolCallArguments(tool, toolCall);
		const validatedArgs = validateToolArguments(tool, preparedToolCall);
		let args: unknown = validatedArgs;
		if (config.beforeToolCall) {
			const hookContext: BeforeToolCallContext = {
				assistantMessage,
				toolCall,
				args: validatedArgs,
				context: currentContext,
			};
			const beforeResult = await config.beforeToolCall(hookContext, signal);
			if (signal?.aborted) {
				return {
					kind: "immediate",
					result: createErrorToolResult("Operation aborted"),
					isError: true,
				};
			}
			if (beforeResult?.block) {
				const result = createErrorToolResult(beforeResult.reason || "Tool execution was blocked");
				if (beforeResult.terminate === true) {
					result.terminate = true;
				}
				return {
					kind: "immediate",
					result,
					isError: true,
					...(beforeResult.terminateAgent === true ? { terminateAgent: true } : {}),
				};
			}
			args = hookContext.args;
		}
		return {
			kind: "prepared",
			toolCall,
			tool,
			args,
		};
	} catch (error) {
		return {
			kind: "immediate",
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
		};
	}
}

function emitToolExecutionUpdate(toolCall: AgentToolCall, emit: AgentEventSink): ToolUpdateSink {
	return (partialResult) =>
		emit({
			type: "tool_execution_update",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
			partialResult,
		});
}

/** Options for {@link runToolCall}. */
export interface RunToolCallOptions extends ToolCallHooks {
	/** Tools the call resolves against. */
	tools: readonly AgentTool<any>[];
	/** Passed to the hooks as the message that issued the call. */
	assistantMessage: AssistantMessage;
	/** Passed to the hooks as the current agent context. */
	context: AgentContext;
	signal?: AbortSignal;
	onUpdate?: ToolUpdateSink;
}

/**
 * Run one tool call through the same steps as a model-issued call: argument preparation, schema
 * validation, `beforeToolCall`, execution, and `afterToolCall`. Emits no events and adds no
 * messages. Tools that call other tools use this so the hooks (for example permission checks)
 * apply to those calls too.
 *
 * Never rejects for tool failures: an aborted `signal`, unknown tools, validation errors, blocked
 * calls, and thrown errors come back as `isError: true`. An aborted `signal` is checked first,
 * before the hooks run.
 */
export async function runToolCall(toolCall: AgentToolCall, options: RunToolCallOptions): Promise<AgentToolCallOutcome> {
	const { assistantMessage, context, signal } = options;
	const preparation = await prepareToolCall(context, assistantMessage, toolCall, options, signal, options.tools);
	if (preparation.kind === "immediate") {
		return {
			toolCall,
			result: preparation.result,
			isError: preparation.isError,
			...(preparation.terminateAgent === true ? { terminateAgent: true } : {}),
		};
	}
	const executed = await executePreparedToolCall(
		context,
		assistantMessage,
		preparation,
		signal,
		options.onUpdate ?? (() => {}),
		admittedExecutionStart(options, context, assistantMessage, preparation),
	);
	return finalizeExecutedToolCall(context, assistantMessage, preparation, executed, options, signal);
}

async function executePreparedToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	prepared: PreparedToolCall,
	signal: AbortSignal | undefined,
	onUpdate: ToolUpdateSink,
	onExecutionStart?: () => void,
): Promise<ExecutedToolCallOutcome> {
	const updateEvents: Promise<void>[] = [];
	let acceptingUpdates = true;
	const startedAt = performance.now();
	const elapsed = () => Math.round(performance.now() - startedAt);

	try {
		// MiniMax host seam: the admitted-execution boundary. This runs after
		// argument validation and beforeToolCall admission, immediately before
		// the first effect — denied/blocked/skipped calls never reach it.
		onExecutionStart?.();
		const result = await prepared.tool.execute(
			prepared.toolCall.id,
			prepared.args as never,
			signal,
			(partialResult) => {
				if (!acceptingUpdates) return;
				let updatePromise: Promise<void>;
				try {
					updatePromise = Promise.resolve(onUpdate(partialResult));
				} catch (error) {
					updatePromise = Promise.reject(error);
				}
				// Prevent premature unhandledRejection while tool.execute is still pending;
				// Promise.all(updateEvents) below still observes and propagates the failure.
				updatePromise.catch(() => {});
				updateEvents.push(updatePromise);
			},
		);
		const durationMs = elapsed();
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		return { result, isError: result.isError === true, durationMs };
	} catch (error) {
		const durationMs = elapsed();
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		return {
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
			durationMs,
		};
	} finally {
		acceptingUpdates = false;
	}
}

async function finalizeExecutedToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	prepared: PreparedToolCall,
	executed: ExecutedToolCallOutcome,
	config: ToolCallHooks,
	signal: AbortSignal | undefined,
): Promise<FinalizedToolCallOutcome> {
	let result = executed.result;
	let isError = executed.isError;
	let terminateAgent = false;

	if (config.afterToolCall) {
		try {
			const afterResult = await config.afterToolCall(
				{
					assistantMessage,
					toolCall: prepared.toolCall,
					args: prepared.args,
					result,
					isError,
					context: currentContext,
				},
				signal,
			);
			if (afterResult) {
				// Structured content not replaced along with the content may no longer match it.
				const structuredContent =
					afterResult.structuredContent ?? (afterResult.content ? undefined : result.structuredContent);
				result = {
					...result,
					content: afterResult.content ?? result.content,
					details: afterResult.details ?? result.details,
					usage: afterResult.usage ?? result.usage,
					terminate: afterResult.terminate ?? result.terminate,
				};
				if (structuredContent === undefined) delete result.structuredContent;
				else result.structuredContent = structuredContent;
				isError = afterResult.isError ?? isError;
				// MiniMax host seam: whole-agent stop requested by this call's hook.
				terminateAgent = afterResult.terminateAgent === true;
			}
		} catch (error) {
			result = createErrorToolResult(error instanceof Error ? error.message : String(error));
			isError = true;
		}
	}

	return {
		toolCall: prepared.toolCall,
		result,
		isError,
		durationMs: executed.durationMs,
		...(terminateAgent ? { terminateAgent: true } : {}),
	};
}

function createErrorToolResult(message: string): AgentToolResult<any> {
	return {
		content: [{ type: "text", text: message }],
		details: {},
	};
}

async function emitToolExecutionEnd(finalized: FinalizedToolCallOutcome, emit: AgentEventSink): Promise<void> {
	await emit({
		type: "tool_execution_end",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		result: finalized.result,
		isError: finalized.isError,
		...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
	});
}

function createToolResultMessage(finalized: FinalizedToolCallOutcome): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		// Untyped tools (JS extensions) can return results without content; normalize
		// so the null never enters session history or provider payloads.
		content: finalized.result.content ?? [],
		details: finalized.result.details,
		usage: finalized.result.usage,
		isError: finalized.isError,
		...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
		timestamp: Date.now(),
	};
}

async function emitToolResultMessage(toolResultMessage: ToolResultMessage, emit: AgentEventSink): Promise<void> {
	await emit({ type: "message_start", message: toolResultMessage });
	await emit({ type: "message_end", message: toolResultMessage });
}
