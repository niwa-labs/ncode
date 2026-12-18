import { createHash } from 'node:crypto';

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, AssistantMessage, Message, Model } from '@earendil-works/pi-ai';
import {
  projectAgentMessagesForModel,
  resolveRequestMediaSupport,
  type PiLlmCallPreparedHookInput,
} from '@mavis/agent-core/pi-turn-runner';
import type { AgentExtension } from '@mavis/agent-runtime';

import type { ResolvedAdvisorModel } from '../../service/model-system/index.js';
import {
  ADVISOR_TOOL_NAME,
  readAdvisorToolBinding,
  type ThinkerRawStreamSnapshot,
} from '../../service/turn-system/index.js';

/** The main model's question tool; the advisor is told whether the agent could ask the user. */
const ASK_USER_TOOL_NAME = 'ask_user';

/**
 * When to call the advisor, in the System Prompt of exactly the Turns that offer the tool: both
 * follow the Turn's advisor binding. It is a runtime contribution rather than prompt-asset text,
 * so seeded and custom prompts carry it too, and it comes and goes with the tool.
 */
export const ADVISOR_SYSTEM_PROMPT_GUIDANCE = `<advisor>
The advisor tool is on in this session. Calling it hands your whole conversation so far to a stronger reviewer model and returns its advice. It takes no parameters; to ask about something specific, write the question in your reply right before the call.

Call advisor BEFORE substantive work: before writing, before committing to an interpretation, before building on an assumption. If the task needs orientation first (finding files, reading code), do that, then call advisor. Orientation is not substantive work; writing, editing and declaring an answer are.

Also call advisor:
- When you believe the task is complete. Before this call, make your deliverable durable: write the file, save the result.
  If the user will look at the result, look at it yourself first, the way the user will: the first screen at a desktop size and at any other screen size the request names, the rest of the page, and for anything that moves, two moments and the response to input. Use the screenshot or browser tools you have, and read the images in a step before the advisor call, because images read in the same step do not reach the advisor. If you cannot capture the result, say so in your reply.
- When stuck: errors recurring, approach not converging.
- When considering a change of approach.

On short reactive tasks where the next action is dictated by tool output you just read, you do not need to call it.

Give the advice serious weight. If a step fails empirically, or you have primary-source evidence that contradicts a specific claim, adapt. If your evidence points one way and the advisor points another, do not silently switch: state the conflict in your reply and call advisor once more.
</advisor>`;

/** Everything one `advisor` call needs, frozen when the main model issued the call. */
export interface AdvisorCallMaterial {
  readonly systemPrompt: string;
  /** Provider-visible messages, ending with the assistant message that called `advisor`. */
  readonly messages: readonly Message[];
  /** Whether the main request offered `ask_user`. */
  readonly canAskUser?: boolean;
  /**
   * False when the main model reads no images: its projection replaced every image with a
   * placeholder, so none can reach the advisor either. Absent reads as kept.
   */
  readonly imagesKept?: boolean;
  readonly binding: ResolvedAdvisorModel;
  /**
   * The Turn's user input when it is an ordinary input Turn: the text a managed main model's input
   * review covers. Continuations, recoveries and retries have none.
   */
  readonly userInput?: string;
  /**
   * When true, omits bulky Worker tool-boilerplate `<system_prompt>` and caps individual
   * oversized `toolResult` text blocks in the serialized Advisor transcript.
   */
  readonly compactPayload?: boolean;
  /**
   * Pre-built lean evidence packet (`--advisor-source evidence` or `guarded`/`adaptive` modes).
   * When present, sent directly to the advisor model instead of serializing the full raw transcript.
   */
  readonly evidencePacketText?: string;
  /** Unprojected Worker messages captured at tool-call time (used for evidence sync). */
  readonly rawWorkerMessages?: readonly AgentMessage[];
  /** Main Worker model metadata captured for Thinker helper fallback when no explicit Thinker override is set. */
  readonly workerModel?: Model<Api>;
}

export type ThinkerRawStreamReader = (
  sessionId: string,
) => ThinkerRawStreamSnapshot | undefined;

export interface AdvisorSourceMessageResolutionInput {
  readonly sessionId: string;
  readonly workerMessages: readonly AgentMessage[];
  readonly binding: ResolvedAdvisorModel;
  readonly getThinkerRawStream?: ThinkerRawStreamReader;
}

function isSyntheticContextRewriteMessage(message: AgentMessage): boolean {
  const rec = message as unknown as Record<string, unknown>;
  if (rec.role === 'compactionSummary' || Boolean(rec.archonCompaction)) return true;
  if (rec.role === 'custom') {
    const customType = rec.customType;
    return (
      customType === 'context_rewrite' ||
      customType === 'context_stage_plan' ||
      customType === 'context_stage_guidance'
    );
  }
  return false;
}

function advisorMessageDedupKey(message: AgentMessage): string {
  const rec = message as unknown as Record<string, unknown>;
  for (const key of ['id', 'entryId', 'messageId']) {
    const val = rec[key];
    if (typeof val === 'string' && val.length > 0) return `${key}:${val}`;
  }
  if (rec.role === 'toolResult' && typeof rec.toolCallId === 'string' && rec.toolCallId.length > 0) {
    return `toolResult:${rec.toolCallId}`;
  }
  const role = typeof rec.role === 'string' ? rec.role : 'unknown';
  const ts = typeof rec.timestamp === 'number' && Number.isFinite(rec.timestamp) ? rec.timestamp : 0;
  let serialized = '';
  try {
    serialized = JSON.stringify(rec.content ?? '').slice(0, 512);
  } catch {
    serialized = String(rec.content ?? '').slice(0, 512);
  }
  const digest = createHash('sha256')
    .update(`${role}|${ts}|${serialized}`)
    .digest('hex')
    .slice(0, 16);
  return `hash:${role}:${ts}:${digest}`;
}

function readAdvisorMessageTimestamp(msg: AgentMessage): number {
  const rec = msg as unknown as Record<string, unknown>;
  return typeof rec.timestamp === 'number' && Number.isFinite(rec.timestamp) && rec.timestamp > 0
    ? rec.timestamp
    : 0;
}

/**
 * Selects whether Advisor reads Thinker's raw un-rewritten chronological Worker stream (plus
 * structured state header and any newest unobserved Worker tail messages) or Worker's active
 * messages. Falls back seamlessly to Worker messages whenever Thinker is inactive or has not
 * observed raw messages yet.
 *
 * Preserves chronological order when Thinker activates mid-session so pre-Thinker Worker
 * messages stay at index 0 instead of being pushed after Thinker's growing raw stream,
 * keeping the Advisor prompt prefix byte-identical for KV-cache hits across calls.
 */
export function resolveAdvisorSourceMessages(
  input: AdvisorSourceMessageResolutionInput,
): readonly AgentMessage[] {
  const effectiveSource =
    input.binding.source === 'thinker_raw'
      ? 'thinker_raw'
      : input.binding.source === 'worker'
        ? 'worker'
        : 'auto';
  if (effectiveSource === 'worker') {
    return input.workerMessages;
  }
  const thinkerRaw = input.getThinkerRawStream?.(input.sessionId);
  if (!thinkerRaw || thinkerRaw.messages.length === 0) {
    return input.workerMessages;
  }

  const nonSyntheticWorker: AgentMessage[] = [];
  for (const msg of input.workerMessages) {
    if (!isSyntheticContextRewriteMessage(msg)) {
      nonSyntheticWorker.push(msg);
    }
  }

  const thinkerRefs = new Set<AgentMessage>(thinkerRaw.messages);
  const thinkerKeys = new Set<string>(thinkerRaw.messages.map((msg) => advisorMessageDedupKey(msg)));
  const firstThinkerIndexInWorker = nonSyntheticWorker.findIndex(
    (msg) => thinkerRefs.has(msg) || thinkerKeys.has(advisorMessageDedupKey(msg)),
  );

  let preThinkerWorkerCount = 0;
  if (firstThinkerIndexInWorker > 0) {
    preThinkerWorkerCount = firstThinkerIndexInWorker;
  } else if (firstThinkerIndexInWorker === -1 && nonSyntheticWorker.length > 0) {
    const firstWorkerTs = readAdvisorMessageTimestamp(nonSyntheticWorker[0]!);
    const firstThinkerTs = readAdvisorMessageTimestamp(thinkerRaw.messages[0]!);
    if (firstWorkerTs > 0 && firstThinkerTs > 0 && firstWorkerTs < firstThinkerTs) {
      preThinkerWorkerCount = nonSyntheticWorker.length;
    }
  }

  const output: AgentMessage[] = [];
  const seenRefs = new Set<AgentMessage>();
  const seenKeys = new Set<string>();
  const pushUnique = (msg: AgentMessage): void => {
    if (seenRefs.has(msg)) return;
    const key = advisorMessageDedupKey(msg);
    if (seenKeys.has(key)) return;
    seenRefs.add(msg);
    seenKeys.add(key);
    output.push(msg);
  };

  for (let i = 0; i < preThinkerWorkerCount; i += 1) {
    pushUnique(nonSyntheticWorker[i]!);
  }
  for (const msg of thinkerRaw.messages) {
    pushUnique(msg);
  }
  for (let i = preThinkerWorkerCount; i < nonSyntheticWorker.length; i += 1) {
    pushUnique(nonSyntheticWorker[i]!);
  }

  // Place mutable Thinker structured state at the TAIL (never index 0!) so the append-only
  // raw chronological transcript prefix stays byte-identical for Advisor KV-cache hits.
  const header = thinkerRaw.structuredStateHeader?.trim();
  if (header) {
    output.push({
      role: 'user',
      content: `<system-reminder>\n${header}\n</system-reminder>`,
      timestamp: Date.now(),
    } as unknown as AgentMessage);
  }

  return output;
}

/**
 * The material for one consultation from a main request: its messages projected for the main
 * model exactly as that request is, and whether it offered `ask_user`. The `advisor` tool and the
 * proactive review both build it here, so the advisor reads the same conversation in either mode.
 */
export function buildAdvisorMaterial(input: {
  readonly systemPrompt: string;
  readonly messages: readonly AgentMessage[];
  readonly model: Model<Api>;
  readonly tools: readonly { readonly name: string }[];
  readonly binding: ResolvedAdvisorModel;
  readonly userInput?: string;
  readonly compactPayload?: boolean;
  readonly evidencePacketText?: string;
  readonly rawWorkerMessages?: readonly AgentMessage[];
}): AdvisorCallMaterial {
  const compactPayload =
    input.compactPayload ??
    (input.binding.source === 'worker' ||
      input.binding.source === 'evidence' ||
      input.binding.mode === 'guarded' ||
      input.binding.mode === 'adaptive');
  return {
    systemPrompt: input.systemPrompt,
    messages: projectAgentMessagesForModel(input.messages, input.model).messages,
    canAskUser: input.tools.some((tool) => tool.name === ASK_USER_TOOL_NAME),
    // The test the projection above uses, so a video-only model counts as reading no images.
    imagesKept: resolveRequestMediaSupport(input.model).image,
    binding: input.binding,
    ...(input.userInput === undefined ? {} : { userInput: input.userInput }),
    ...(compactPayload ? { compactPayload: true } : {}),
    ...(input.evidencePacketText !== undefined
      ? { evidencePacketText: input.evidencePacketText }
      : {}),
    ...(input.rawWorkerMessages !== undefined
      ? { rawWorkerMessages: input.rawWorkerMessages }
      : {}),
    workerModel: input.model,
  };
}

interface PreparedRequestView {
  readonly systemPrompt: string;
  readonly messages: readonly AgentMessage[];
  readonly model: Model<Api>;
  readonly tools: readonly { readonly name: string }[];
}

interface TurnCaptures {
  latest?: PreparedRequestView;
  userInput?: string;
  readonly calls: Map<string, AdvisorCallMaterial>;
}

export interface AdvisorCaptureStoreOptions {
  readonly getThinkerRawStream?: ThinkerRawStreamReader;
}

/**
 * Turn-scoped material for `advisor` calls. The latest prepared main request is kept per Turn;
 * each `advisor` call freezes it with its own assistant message under its tool call id. Every
 * entry is dropped after its call and at Turn end, so nothing survives a Turn.
 */
export class AdvisorCaptureStore {
  private readonly turns = new Map<string, TurnCaptures>();
  private readonly getThinkerRawStream?: ThinkerRawStreamReader;

  constructor(options?: AdvisorCaptureStoreOptions) {
    this.getThinkerRawStream = options?.getThinkerRawStream;
  }

  observeUserInput(sessionId: string, turnId: string, userInput: string): void {
    this.turn(sessionId, turnId).userInput = userInput;
  }

  observePrepared(input: PiLlmCallPreparedHookInput): void {
    this.turn(input.sessionId, input.turnId).latest = {
      systemPrompt: input.systemPrompt,
      messages: input.messages,
      model: input.model,
      tools: input.tools.map((tool) => ({ name: tool.name })),
    };
  }

  captureCall(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly toolCallId: string;
    readonly assistantMessage: AssistantMessage;
    readonly binding: ResolvedAdvisorModel;
  }): void {
    const turn = this.turns.get(turnKey(input.sessionId, input.turnId));
    const view = turn?.latest;
    if (!turn || !view) return;
    const workerMessages = [...view.messages, input.assistantMessage];
    const sourceMessages = resolveAdvisorSourceMessages({
      sessionId: input.sessionId,
      workerMessages,
      binding: input.binding,
      ...(this.getThinkerRawStream ? { getThinkerRawStream: this.getThinkerRawStream } : {}),
    });
    // The same projection the main request went through, so the advisor reads what the
    // main model's next request would see (or Thinker's raw stream when A4 is active).
    turn.calls.set(
      input.toolCallId,
      buildAdvisorMaterial({
        systemPrompt: view.systemPrompt,
        messages: sourceMessages,
        model: view.model,
        tools: view.tools,
        binding: input.binding,
        rawWorkerMessages: workerMessages,
        ...(turn.userInput === undefined ? {} : { userInput: turn.userInput }),
      }),
    );
  }

  read(sessionId: string, turnId: string, toolCallId: string): AdvisorCallMaterial | undefined {
    return this.turns.get(turnKey(sessionId, turnId))?.calls.get(toolCallId);
  }

  releaseCall(sessionId: string, turnId: string, toolCallId: string): void {
    this.turns.get(turnKey(sessionId, turnId))?.calls.delete(toolCallId);
  }

  releaseTurn(sessionId: string, turnId: string): void {
    this.turns.delete(turnKey(sessionId, turnId));
  }

  /** Number of Turns holding material; for tests. */
  get size(): number {
    return this.turns.size;
  }

  private turn(sessionId: string, turnId: string): TurnCaptures {
    const key = turnKey(sessionId, turnId);
    const existing = this.turns.get(key);
    if (existing) return existing;
    const created: TurnCaptures = { calls: new Map() };
    this.turns.set(key, created);
    return created;
  }
}

export interface AdvisorExtensionOptions {
  /** Optional gate hiding the `<advisor>` prompt and capture hooks when tools or advisor are disabled. */
  readonly isEnabled?: (sessionId?: string) => boolean;
}

/**
 * The advisor tool's part of a Turn (tool mode only; a proactive Turn has neither the tool nor
 * this guidance): the System Prompt guidance on when to call it, and the capture store fed from the
 * Turn hooks (an ordinary Turn's user input, the final prepared request of
 * each main model call, the assistant message of each top-level `advisor` call, and cleanup).
 */
export function createAdvisorExtension(
  store: AdvisorCaptureStore,
  options?: AdvisorExtensionOptions,
): AgentExtension {
  const isEnabled = options?.isEnabled ?? (() => true);
  return {
    id: 'advisor',
    description:
      'Tell the main model when to call the advisor, and capture the conversation it sees for those calls.',
    init(api) {
      api.contributeSystemPrompt((context) => {
        if (!isEnabled(context.sessionId)) return undefined;
        const binding = readAdvisorToolBinding(context.agentConfig.advisor);
        if (!binding) return undefined;
        return ADVISOR_SYSTEM_PROMPT_GUIDANCE;
      });
      api.on('turn_start', (event, ctx) => {
        if (
          event.isOrdinaryInputTurn &&
          isEnabled(event.sessionId) &&
          readAdvisorToolBinding(ctx.agentConfig.advisor)
        ) {
          store.observeUserInput(event.sessionId, event.turnId, event.userInput.text);
        }
      });
      api.on('on_llm_call_prepared', (input, ctx) => {
        if (isEnabled(ctx.sessionId) && readAdvisorToolBinding(ctx.agentConfig.advisor)) {
          store.observePrepared(input);
        }
      });
      api.on('before_tool_call', (toolContext, _signal, ctx) => {
        const parentToolCallId = (toolContext as { readonly parentToolCallId?: string })
          .parentToolCallId;
        if (toolContext.toolCall.name !== ADVISOR_TOOL_NAME || parentToolCallId) {
          return undefined;
        }
        if (!isEnabled(ctx.sessionId)) return undefined;
        const binding = readAdvisorToolBinding(ctx.agentConfig.advisor);
        if (!binding) return undefined;
        store.captureCall({
          sessionId: ctx.sessionId,
          turnId: ctx.turnId,
          toolCallId: toolContext.toolCall.id,
          assistantMessage: toolContext.assistantMessage,
          binding,
        });
        return undefined;
      });
      api.on('after_tool_call', (toolContext, _signal, ctx) => {
        if (toolContext.toolCall.name === ADVISOR_TOOL_NAME) {
          store.releaseCall(ctx.sessionId, ctx.turnId, toolContext.toolCall.id);
        }
        return undefined;
      });
      api.on('turn_end', (event) => {
        store.releaseTurn(event.sessionId, event.turnId);
      });
    },
  };
}

function turnKey(sessionId: string, turnId: string): string {
  return `${sessionId}\u0000${turnId}`;
}
