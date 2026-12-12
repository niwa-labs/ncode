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

/**
 * Economy system-prompt guidance for `dual` mode: Worker may still invoke `advisor`,
 * while the companion Thinker also monitors high-stakes stage gates automatically.
 */
export const DUAL_ADVISOR_SYSTEM_PROMPT_GUIDANCE = `<advisor>
The advisor tool is available in this session (dual mode). Calling it hands a focused brief of your work to an expensive senior reviewer model and returns its advice. It takes no parameters; to ask about something specific, write the question clearly in your reply right before the call.

The advisor is expensive and the companion Thinker also monitors high-stakes stage gates automatically:
- Do NOT call advisor during routine file reading, searching, or exploration when direct file/line evidence is sufficient.
- Do NOT call advisor right after an advisor review already arrived — act on that guidance and gather fresh evidence first.
- Call advisor ONLY when you are genuinely stuck or looping without progress, hit contradictory evidence, or are genuinely uncertain before a risky code edit.

Give the advice serious weight. If primary-source evidence contradicts a specific claim, state the conflict clearly and adapt based on verified evidence.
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
   * When true (`--advisor-source brief`), applies ultra-lean serialization: omits `<system_prompt>`,
   * caps `toolResult` text at 3K chars, and strips stale `<prev_model_think>` on earlier assistant turns.
   */
  readonly briefPayload?: boolean;
  /**
   * Pre-built lean evidence packet (`--advisor-source evidence` or domain-native modes).
   * When present, sent directly to the advisor model instead of serializing the full raw transcript.
   */
  readonly evidencePacketText?: string;
  /** Unprojected Worker messages captured at tool-call time (used for Thinker triage evidence sync). */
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

const BRIEF_TAIL_VISIBLE_MESSAGES = 6;
const SYSTEM_REMINDER_BLOCK_RE = /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/giu;

function isHiddenCustomMessage(message: AgentMessage): boolean {
  const rec = message as unknown as Record<string, unknown>;
  return rec.role === 'custom' && rec.display === false;
}

function isReminderOnlyAgentUserMessage(message: AgentMessage): boolean {
  const rec = message as unknown as Record<string, unknown>;
  if (rec.role !== 'user') return false;
  const onlyReminders = (text: string) => text.replace(SYSTEM_REMINDER_BLOCK_RE, '').trim() === '';
  const content = rec.content;
  if (typeof content === 'string') return onlyReminders(content);
  if (Array.isArray(content)) {
    return (
      content.length > 0 &&
      content.every(
        (part) =>
          part !== null &&
          typeof part === 'object' &&
          (part as Record<string, unknown>).type === 'text' &&
          typeof (part as Record<string, unknown>).text === 'string' &&
          onlyReminders((part as Record<string, unknown>).text as string),
      )
    );
  }
  return false;
}

function extractContextRewriteSummary(messages: readonly AgentMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const rec = messages[i] as unknown as Record<string, unknown>;
    if (rec.role === 'custom' && rec.customType === 'context_rewrite') {
      const content = rec.content;
      if (typeof content === 'string' && content.trim().length > 0) {
        return content.trim();
      }
      if (Array.isArray(content)) {
        const joined = content
          .filter(
            (part): part is { type: 'text'; text: string } =>
              part !== null &&
              typeof part === 'object' &&
              (part as Record<string, unknown>).type === 'text' &&
              typeof (part as Record<string, unknown>).text === 'string',
          )
          .map((part) => part.text)
          .join('\n')
          .trim();
        if (joined.length > 0) return joined;
      }
    }
  }
  return undefined;
}

function buildBriefAdvisorMessages(
  input: AdvisorSourceMessageResolutionInput,
): readonly AgentMessage[] {
  const leadingTaskIndices = new Set<number>();
  const leadingTaskMessages: AgentMessage[] = [];
  let cursor = 0;
  while (cursor < input.workerMessages.length) {
    const msg = input.workerMessages[cursor]!;
    if (
      isSyntheticContextRewriteMessage(msg) ||
      isHiddenCustomMessage(msg) ||
      isReminderOnlyAgentUserMessage(msg)
    ) {
      cursor += 1;
      continue;
    }
    break;
  }
  while (cursor < input.workerMessages.length) {
    const msg = input.workerMessages[cursor]!;
    const rec = msg as unknown as Record<string, unknown>;
    if (rec.role === 'user' && !isReminderOnlyAgentUserMessage(msg)) {
      leadingTaskIndices.add(cursor);
      leadingTaskMessages.push(msg);
      cursor += 1;
      continue;
    }
    break;
  }
  if (leadingTaskMessages.length === 0 && input.workerMessages.length > 0) {
    const first = input.workerMessages[0]!;
    if ((first as unknown as Record<string, unknown>).role === 'user') {
      leadingTaskIndices.add(0);
      leadingTaskMessages.push(first);
    }
  }

  const thinkerHeader = input.getThinkerRawStream?.(input.sessionId)?.structuredStateHeader?.trim();
  const structuredSummary = thinkerHeader || extractContextRewriteSummary(input.workerMessages);

  const visibleTailCandidates: AgentMessage[] = [];
  for (let i = 0; i < input.workerMessages.length; i += 1) {
    if (leadingTaskIndices.has(i)) continue;
    const msg = input.workerMessages[i]!;
    if (
      isSyntheticContextRewriteMessage(msg) ||
      isHiddenCustomMessage(msg) ||
      isReminderOnlyAgentUserMessage(msg)
    ) {
      continue;
    }
    visibleTailCandidates.push(msg);
  }
  const tailMessages = visibleTailCandidates.slice(-BRIEF_TAIL_VISIBLE_MESSAGES);

  const output: AgentMessage[] = [...leadingTaskMessages];
  if (structuredSummary) {
    output.push({
      role: 'user',
      content: `<system-reminder>\n${structuredSummary}\n</system-reminder>`,
      timestamp: Date.now(),
    } as unknown as AgentMessage);
  }
  output.push(...tailMessages);
  return output;
}

/**
 * Lab 3 (`A4_m4_med_on_thinker_raw`): selects whether Advisor reads an ultra-lean `brief`
 * snapshot, Thinker's raw un-rewritten chronological Worker stream (plus structured state header
 * and any newest unobserved Worker tail messages), or Worker's active messages. Falls back
 * seamlessly to Worker messages whenever Thinker is inactive or has not observed raw messages yet.
 */
export function resolveAdvisorSourceMessages(
  input: AdvisorSourceMessageResolutionInput,
): readonly AgentMessage[] {
  if (input.binding.source === 'brief') {
    return buildBriefAdvisorMessages(input);
  }
  const effectiveSource =
    input.binding.source === 'thinker_raw'
      ? 'thinker_raw'
      : input.binding.source === 'worker' || input.binding.mode === 'thinker_gated'
        ? 'worker'
        : 'auto';
  if (effectiveSource === 'worker') {
    return input.workerMessages;
  }
  const thinkerRaw = input.getThinkerRawStream?.(input.sessionId);
  if (!thinkerRaw || thinkerRaw.messages.length === 0) {
    return input.workerMessages;
  }

  const output: AgentMessage[] = [];
  const seenRefs = new Set<AgentMessage>();
  const seenKeys = new Set<string>();
  for (const msg of thinkerRaw.messages) {
    output.push(msg);
    seenRefs.add(msg);
    seenKeys.add(advisorMessageDedupKey(msg));
  }

  for (const msg of input.workerMessages) {
    if (isSyntheticContextRewriteMessage(msg)) continue;
    if (seenRefs.has(msg)) continue;
    const key = advisorMessageDedupKey(msg);
    if (seenKeys.has(key)) continue;
    seenRefs.add(msg);
    seenKeys.add(key);
    output.push(msg);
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
  readonly briefPayload?: boolean;
  readonly evidencePacketText?: string;
  readonly rawWorkerMessages?: readonly AgentMessage[];
}): AdvisorCallMaterial {
  const briefPayload = input.briefPayload ?? input.binding.source === 'brief';
  const compactPayload =
    input.compactPayload ??
    (briefPayload ||
      input.binding.source === 'worker' ||
      input.binding.source === 'evidence' ||
      input.binding.mode === 'thinker_gated' ||
      input.binding.mode === 'triage' ||
      input.binding.mode === 'commit_gate' ||
      input.binding.mode === 'belief_ledger' ||
      input.binding.mode === 'dual');
  return {
    systemPrompt: input.systemPrompt,
    messages: projectAgentMessagesForModel(input.messages, input.model).messages,
    canAskUser: input.tools.some((tool) => tool.name === ASK_USER_TOOL_NAME),
    // The test the projection above uses, so a video-only model counts as reading no images.
    imagesKept: resolveRequestMediaSupport(input.model).image,
    binding: input.binding,
    ...(input.userInput === undefined ? {} : { userInput: input.userInput }),
    ...(compactPayload ? { compactPayload: true } : {}),
    ...(briefPayload ? { briefPayload: true } : {}),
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
        if (binding.mode === 'triage') {
          return process.env.NCODE_ADVISOR_TRIAGE_PROMPT === 'calm'
            ? DUAL_ADVISOR_SYSTEM_PROMPT_GUIDANCE
            : ADVISOR_SYSTEM_PROMPT_GUIDANCE;
        }
        if (binding.mode === 'dual') {
          return process.env.NCODE_ADVISOR_DUAL_PROMPT === 'calm'
            ? DUAL_ADVISOR_SYSTEM_PROMPT_GUIDANCE
            : ADVISOR_SYSTEM_PROMPT_GUIDANCE;
        }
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
