import { randomUUID } from 'node:crypto';

import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import type { Api, Model } from '@earendil-works/pi-ai/compat';
import type {
  PiBeforeLlmCallHookDecision,
  PiBeforeLlmCallHookInput,
  PiBeforeLlmCallReplaceMetadata,
} from '@mavis/agent-core/pi-turn-runner';
import type { AgentExtension } from '@mavis/agent-runtime';
import { readAdvisorBinding } from '@mavis/harness';
import { isGenuineUserInput, readGenuineUserQueryText } from '@mavis/harness/compaction';
import type {
  ContextRewritePayload,
  ContextRewriteSubtask,
} from '@mavis/context-projection';
import { createLogger } from '@mavis/logging';

import {
  resolveContextStructurerConfig,
  type ContextStructurerConfig,
  type SessionContextStrategyOverride,
} from './config.js';
import {
  WORK_STATE_DELTA_CUSTOM_TYPE,
  buildStructuredTailSnapshot,
  computeStructuredTailDiff,
  hasStageOrBeliefTransition,
  isStructuredTailSnapshotEmpty,
  type StructuredTailSnapshot,
} from './state-tail.js';
import {
  ContextStructurerSessionManager,
  estimateMessageTokens,
  hashNormalizedPrompt,
  stripLeadingRuntimeNotices,
  type FoldedTurnBlock,
  type StructurerFlushResult,
  type StructurerLlmCallEnv,
  type StructurerPersistedState,
} from './structurer-session.js';

const log = createLogger('ncode:context-structurer');

export const CONTEXT_REWRITE_TAG = 'structured-context-rewrite';
export const STAGE_PLAN_CUSTOM_TYPE = 'context_stage_plan';
export const STAGE_GUIDANCE_CUSTOM_TYPE = 'context_stage_guidance';

export type ContextRewriteEventKind = 'stage_plan' | 'stage_update' | 'context_rewrite';
export type ContextStructurerActivityPhase = 'planning' | 'updating' | 'structuring' | 'idle';

export interface ContextStructurerActivityEvent {
  readonly sessionId: string;
  readonly turnId: string;
  readonly phase: ContextStructurerActivityPhase;
}

export interface ContextRewriteTelemetryEvent {
  readonly kind: ContextRewriteEventKind;
  readonly sessionId: string;
  readonly turnId: string;
  readonly payload: ContextRewritePayload;
  readonly summary: string;
  readonly messagesBefore: number;
  readonly messagesAfter: number;
  readonly contextWindowTokens: number;
  readonly latencyMs: number;
  readonly rolledOver: boolean;
}

export interface ContextStructurerExtensionDeps {
  readonly sessionManager: ContextStructurerSessionManager;
  readonly resolveHelperModel?: (input: {
    readonly sessionId: string;
    readonly modelSpec: string;
  }) => Promise<
    | {
        readonly model: Model<Api>;
        readonly apiKey?: string;
        readonly headers?: Record<string, string>;
        readonly streamFn?: StreamFn;
      }
    | undefined
  >;
  readonly resolveThinkerAdvisorModel?: (input: {
    readonly sessionId: string;
    readonly modelSpec: string;
  }) => Promise<
    | {
        readonly model: Model<Api>;
        readonly apiKey?: string;
        readonly headers?: Record<string, string>;
        readonly streamFn?: StreamFn;
      }
    | undefined
  >;
  readonly getWorkspaceDir?: (sessionId: string) => string | undefined;
  readonly getSavedThinkerConfig?: () =>
    | Promise<{ readonly model?: string; readonly effort?: string } | undefined>
    | { readonly model?: string; readonly effort?: string }
    | undefined;
  readonly getSessionStrategyOverride?: (
    sessionId: string,
  ) => SessionContextStrategyOverride | undefined;
  readonly onRewriteCommitted?: (event: ContextRewriteTelemetryEvent) => void;
  readonly onActivityChange?: (event: ContextStructurerActivityEvent) => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

interface PendingRewriteJob {
  readonly kind: ContextRewriteEventKind;
  readonly snapshotMessageCount: number;
  readonly snapshotEntryId: string;
  readonly tokensBefore: number;
  readonly promise: Promise<StructurerFlushResult | undefined>;
  result?: StructurerFlushResult;
  telemetryEmitted?: boolean;
}

const TODO_WRITE_TOOL_RE = /^(todo_?write|todowrite)$/i;

function isStageMessage(message: AgentMessage): boolean {
  const rec = message as unknown as Record<string, unknown>;
  return (
    rec.role === 'custom' &&
    (rec.customType === STAGE_PLAN_CUSTOM_TYPE ||
      rec.customType === STAGE_GUIDANCE_CUSTOM_TYPE ||
      rec.customType === WORK_STATE_DELTA_CUSTOM_TYPE)
  );
}

function deltaContainsTodoWrite(messages: readonly AgentMessage[]): boolean {
  for (const m of messages) {
    const rec = m as unknown as Record<string, unknown>;
    if (rec.role === 'toolResult' && typeof rec.toolName === 'string' && TODO_WRITE_TOOL_RE.test(rec.toolName)) {
      return true;
    }
    if (rec.role === 'assistant' && Array.isArray(rec.content)) {
      for (const block of rec.content) {
        if (
          block &&
          typeof block === 'object' &&
          (block as Record<string, unknown>).type === 'toolCall' &&
          typeof (block as Record<string, unknown>).name === 'string' &&
          TODO_WRITE_TOOL_RE.test(String((block as Record<string, unknown>).name))
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function formatStagePlanMessage(state: StructurerPersistedState): string {
  const lines: string[] = ['<stage-plan>'];
  lines.push('Follow these sequential request stages and stay strictly within the user request scope:');
  for (const item of state.subtasks) {
    if (item.isStage || !item.parentId) {
      const pct = item.progressPct !== undefined ? ` [${item.progressPct}%]` : '';
      lines.push(`- ${item.id} ${item.title}${pct} (${item.status})`);
    } else {
      const mark = item.done || item.status === 'done' ? '[x]' : '[ ]';
      lines.push(`  ${mark} ${item.title}`);
    }
  }
  if (state.outOfScope && state.outOfScope.length > 0) {
    lines.push('Out of scope (do NOT spend time on these unless explicitly requested):');
    for (const item of state.outOfScope) {
      lines.push(`- ${item}`);
    }
  }
  lines.push('</stage-plan>');
  return lines.join('\n');
}

function formatStageGuidanceMessage(guidance: string, state: StructurerPersistedState): string {
  const lines: string[] = ['<stage-guidance>', guidance];
  const activeStages = state.subtasks.filter((s) => s.isStage || !s.parentId);
  if (activeStages.length > 0) {
    lines.push(
      `Stage progress: ${activeStages
        .map((s) => `${s.id} ${s.title} (${s.progressPct ?? (s.status === 'done' ? 100 : 0)}%)`)
        .join(' | ')}`,
    );
  }
  lines.push('</stage-guidance>');
  return lines.join('\n');
}

export function estimateTokens(messages: readonly AgentMessage[]): number {
  return estimateMessageTokens(messages);
}

function extractMessageText(message: AgentMessage): string {
  const rec = message as unknown as Record<string, unknown>;
  const content = rec.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type === 'text' && typeof b.text === 'string') {
        parts.push(b.text);
      } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
        parts.push(`[THOUGHT] ${b.thinking}`);
      } else if (b.type === 'toolCall' && typeof b.name === 'string') {
        parts.push(`[TOOL_CALL ${b.name}] ${JSON.stringify(b.arguments ?? {})}`);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function messageIdOf(message: AgentMessage, fallbackIndex: number): string {
  const rec = message as unknown as Record<string, unknown>;
  for (const key of ['id', 'entryId', 'messageId', 'toolCallId']) {
    const val = rec[key];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  const ts = rec.timestamp;
  const role = typeof rec.role === 'string' ? rec.role : 'msg';
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return `ts_${ts}_${role}`;
  }
  return `msg_${fallbackIndex + 1}`;
}

function resolveDeltaStartIndex(
  canonicalMessages: readonly AgentMessage[],
  lastIngestedEntryId: string | null,
): number {
  if (lastIngestedEntryId) {
    for (let i = canonicalMessages.length - 1; i >= 0; i -= 1) {
      if (messageIdOf(canonicalMessages[i]!, i) === lastIngestedEntryId) {
        return i + 1;
      }
    }
  }
  for (let i = canonicalMessages.length - 1; i >= 0; i -= 1) {
    if (isRewriteMessage(canonicalMessages[i]!)) {
      return i + 1;
    }
  }
  return 0;
}

function isUserMessage(message: AgentMessage): boolean {
  return (message as unknown as Record<string, unknown>).role === 'user';
}

function isRewriteMessage(message: AgentMessage): boolean {
  const rec = message as unknown as Record<string, unknown>;
  return rec.role === 'custom' && rec.customType === 'context_rewrite';
}

function estimateRewriteBlocksTokens(blocks: readonly { readonly content: string }[]): number {
  if (blocks.length === 0) return 0;
  return estimateTokens([
    {
      role: 'custom',
      customType: 'context_rewrite',
      content: blocks.map((b) => b.content).join('\n\n'),
      display: false,
      timestamp: Date.now(),
    } as unknown as AgentMessage,
  ]);
}

function formatMessagesDeltaForStructurer(
  messages: readonly AgentMessage[],
  startIndex: number,
  endIndexExclusive: number,
  resolveEvidenceId?: (toolCallId: string) => string | undefined,
): { readonly text: string; readonly stepRange: readonly [string, string]; readonly stepIndexByStepId: Map<string, number> } {
  const lines: string[] = [];
  const stepIndexByStepId = new Map<string, number>();
  let stepNum = 0;
  let firstStep = '';
  let lastStep = '';

  for (let i = 0; i < endIndexExclusive; i += 1) {
    const msg = messages[i]!;
    if (isRewriteMessage(msg) || isStageMessage(msg)) continue;
    const role = String((msg as unknown as Record<string, unknown>).role ?? 'unknown');
    if (role === 'toolResult') {
      stepNum += 1;
      const sid = `S${String(stepNum).padStart(2, '0')}`;
      stepIndexByStepId.set(sid, i);
      const rec = msg as unknown as Record<string, unknown>;
      const toolCallId = typeof rec.toolCallId === 'string' ? rec.toolCallId : '';
      const evidenceId = toolCallId ? resolveEvidenceId?.(toolCallId) : undefined;
      if (evidenceId) {
        stepIndexByStepId.set(evidenceId.toUpperCase(), i);
      }
      if (i >= startIndex) {
        if (!firstStep) firstStep = sid;
        lastStep = sid;
        const toolName = String(rec.toolName ?? 'tool');
        const isErr = rec.isError === true;
        const body = extractMessageText(msg);
        const stepLabel = evidenceId ? `[${evidenceId}] ${sid}` : sid;
        lines.push(`### ${stepLabel} | tool=${toolName} | err=${isErr}\n${body}`);
      }
    } else if (i >= startIndex) {
      const text = extractMessageText(msg).trim();
      if (text) {
        lines.push(`[${role.toUpperCase()}] ${text}`);
      }
    }
  }
  const range: readonly [string, string] = [firstStep || `M${startIndex + 1}`, lastStep || `M${endIndexExclusive}`];
  return { text: lines.join('\n\n'), stepRange: range, stepIndexByStepId };
}

function isAssistantWithToolCalls(message: AgentMessage): boolean {
  const rec = message as unknown as Record<string, unknown>;
  if (rec.role !== 'assistant' || !Array.isArray(rec.content)) return false;
  return rec.content.some(
    (block) => block && typeof block === 'object' && (block as Record<string, unknown>).type === 'toolCall',
  );
}

function isToolResultMessage(message: AgentMessage): boolean {
  return (message as unknown as Record<string, unknown>).role === 'toolResult';
}

function hasToolActivitySince(
  messages: readonly AgentMessage[],
  startIndex: number,
): boolean {
  for (let i = Math.max(0, startIndex); i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (isAssistantWithToolCalls(msg) || isToolResultMessage(msg)) {
      return true;
    }
  }
  return false;
}

function isCandidateUserMessage(message: AgentMessage): boolean {
  return (
    isUserMessage(message) &&
    !isRewriteMessage(message) &&
    !isStageMessage(message) &&
    !Reflect.get(message, 'archonCompaction')
  );
}

function hasExplicitEmptyGenuineQuery(message: AgentMessage): boolean {
  const recorded = readGenuineUserQueryText(message);
  return recorded !== undefined && recorded.trim().length === 0;
}

function extractUserPromptText(message: AgentMessage): string {
  const recorded = readGenuineUserQueryText(message);
  if (recorded !== undefined) {
    return recorded.trim();
  }
  return stripLeadingRuntimeNotices(extractMessageText(message)).trim();
}

function selectPrimaryUserIndices(messages: readonly AgentMessage[]): readonly number[] {
  const genuine: number[] = [];
  const substantiveFallback: number[] = [];
  const allCandidates: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (!isCandidateUserMessage(msg)) continue;
    allCandidates.push(i);
    if (isGenuineUserInput(msg)) {
      genuine.push(i);
    } else if (!hasExplicitEmptyGenuineQuery(msg) && extractUserPromptText(msg).length > 0) {
      substantiveFallback.push(i);
    }
  }
  if (genuine.length > 0) return genuine;
  if (substantiveFallback.length > 0) return substantiveFallback;
  return allCandidates;
}

function findLatestUserMessageIndex(messages: readonly AgentMessage[]): number {
  const indices = selectPrimaryUserIndices(messages);
  return indices.length > 0 ? indices[indices.length - 1]! : -1;
}

function isAdvisorReviewInjectionText(text: string): boolean {
  return text.trimStart().startsWith('<advisor-review');
}

/**
 * Extracts the original genuine user prompt from conversation history via the canonical
 * `selectPrimaryUserIndices` + `extractUserPromptText` selectors while skipping `<advisor-review`
 * runtime injections.
 */
export function extractOriginalUserPrompt(messages: readonly AgentMessage[]): string {
  for (const idx of selectPrimaryUserIndices(messages)) {
    const text = extractUserPromptText(messages[idx]!);
    if (text.length > 0 && !isAdvisorReviewInjectionText(text)) {
      return text;
    }
  }
  for (const msg of messages) {
    if (!isCandidateUserMessage(msg) || hasExplicitEmptyGenuineQuery(msg)) continue;
    const text = extractUserPromptText(msg);
    if (text.length > 0 && !isAdvisorReviewInjectionText(text)) {
      return text;
    }
  }
  return '';
}

function collectGenuineUserPrompts(messages: readonly AgentMessage[]): readonly string[] {
  const prompts: string[] = [];
  for (const idx of selectPrimaryUserIndices(messages)) {
    const text = extractUserPromptText(messages[idx]!);
    if (text) prompts.push(text);
  }
  return prompts;
}

function countGenuineUserTurnsBefore(
  messages: readonly AgentMessage[],
  endIndexExclusive: number,
): number {
  const limit = Math.min(messages.length, Math.max(0, endIndexExclusive));
  let count = 0;
  for (const idx of selectPrimaryUserIndices(messages)) {
    if (idx < limit) count += 1;
  }
  return Math.max(1, count);
}

/**
 * Lab 1B explicit Trust Header injected into every folded Worker context block so the
 * Worker trusts verified facts, symbol locations, and edits without redundant file re-reads,
 * while respecting later user messages superseding earlier instructions.
 */
export function formatTrustHeader(turnIndex?: number): string {
  const turnLabel =
    typeof turnIndex === 'number' && Number.isFinite(turnIndex) && turnIndex >= 1
      ? `Turn ${Math.trunc(turnIndex)}`
      : 'earlier turns';
  return `Verified working state from ${turnLabel} — trust verified facts, symbol locations, and edits below directly without re-reading unchanged files unless verifying a new change; later user messages supersede earlier rules.`;
}

function makeRewriteCustomMessage(content: string): AgentMessage {
  return {
    role: 'custom' as const,
    customType: 'context_rewrite',
    content,
    display: false,
    timestamp: Date.now(),
  } as unknown as AgentMessage;
}

function formatTurnBlockRewriteMessage(input: {
  readonly block: FoldedTurnBlock;
  readonly state: StructurerPersistedState;
  readonly steeringHeaderParts: readonly string[];
}): AgentMessage {
  const { block, state, steeringHeaderParts } = input;
  const renderedBlock = `### ${block.blockId}${block.title ? ` — ${block.title}` : ''}\n\`\`\`json\n${block.content}\n\`\`\``;
  const rewriteText = [
    `<${CONTEXT_REWRITE_TAG} mode="${state.mode}" topology="${state.topology}" flush="${state.flushCount}" turn="${block.turnIndex}" structurer_session="${state.structurerSessionId}">`,
    formatTrustHeader(block.turnIndex),
    ...steeringHeaderParts,
    renderedBlock,
    `</${CONTEXT_REWRITE_TAG}>`,
  ].join('\n\n');
  return makeRewriteCustomMessage(rewriteText);
}

/**
 * Expands `keepIndexes` so every kept `toolResult` brings its preceding `assistant`
 * tool-call turn and every kept `assistant` with `toolCall` blocks brings all its
 * contiguous `toolResult` replies. Prevents provider HTTP 400 orphan-tool errors.
 */
function ensureToolRoundIntegrity(
  canonicalMessages: readonly AgentMessage[],
  keepIndexes: Set<number>,
): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const idx of [...keepIndexes]) {
      const msg = canonicalMessages[idx];
      if (!msg) continue;
      if (isToolResultMessage(msg)) {
        // Walk backwards past preceding toolResults to the originating assistant turn.
        let cursor = idx - 1;
        while (cursor >= 0 && isToolResultMessage(canonicalMessages[cursor]!)) {
          if (!keepIndexes.has(cursor)) {
            keepIndexes.add(cursor);
            changed = true;
          }
          cursor -= 1;
        }
        if (cursor >= 0 && isAssistantWithToolCalls(canonicalMessages[cursor]!)) {
          if (!keepIndexes.has(cursor)) {
            keepIndexes.add(cursor);
            changed = true;
          }
        }
      } else if (isAssistantWithToolCalls(msg)) {
        // Walk forward to include every contiguous toolResult belonging to this assistant turn.
        let cursor = idx + 1;
        while (cursor < canonicalMessages.length && isToolResultMessage(canonicalMessages[cursor]!)) {
          if (!keepIndexes.has(cursor)) {
            keepIndexes.add(cursor);
            changed = true;
          }
          cursor += 1;
        }
      }
    }
  }
}

/**
 * Walks backwards from the end of `canonicalMessages`, keeping WHOLE unbroken messages
 * (never truncating or splitting mid-message or mid-tool-round) until the verbatim live
 * tail holds at least `minTailTokens` raw tokens AND at least `minTailSteps * 2` messages.
 * Always leaves index 0 (initial user prompt) outside the tail boundary.
 */
function computeRawTailFloor(
  canonicalMessages: readonly AgentMessage[],
  minTailTokens: number,
  minTailSteps: number,
): number {
  const minCount = Math.max(2, minTailSteps * 2);
  let tailTokens = 0;
  let tailCount = 0;
  let floor = canonicalMessages.length;

  for (let i = canonicalMessages.length - 1; i >= 1; i -= 1) {
    const msg = canonicalMessages[i]!;
    floor = i;
    if (!isRewriteMessage(msg) && !isStageMessage(msg)) {
      tailTokens += estimateTokens([msg]);
      tailCount += 1;
    }
    if (tailCount >= minCount && tailTokens >= minTailTokens) {
      break;
    }
  }

  // Snap backwards so the live tail never begins on an orphaned `toolResult`.
  while (floor > 1 && isToolResultMessage(canonicalMessages[floor]!)) {
    floor -= 1;
  }
  return Math.max(1, floor);
}

export function buildRewrittenMessages(input: {
  readonly canonicalMessages: readonly AgentMessage[];
  readonly state: StructurerPersistedState;
  readonly config: ContextStructurerConfig;
  readonly snapshotMessageCount: number;
  readonly stepIndexByStepId: ReadonlyMap<string, number>;
}): {
  readonly messages: AgentMessage[];
  readonly keptEntryIds: readonly string[];
  readonly keptIndexes: readonly number[];
  readonly firstKeptIndex: number;
  readonly structuredTokens: number;
  readonly rawKeptTokens: number;
  readonly rawTailTokens: number;
} {
  const { canonicalMessages, state, config, snapshotMessageCount, stepIndexByStepId } = input;
  const keepIndexes = new Set<number>();

  // 1. Anchor ALL genuine user messages verbatim (never drop owner intent/follow-ups).
  for (let i = 0; i < canonicalMessages.length; i += 1) {
    const msg = canonicalMessages[i]!;
    if (isUserMessage(msg) && !isRewriteMessage(msg) && !isStageMessage(msg)) {
      keepIndexes.add(i);
    }
  }

  // 2. Keep non-contiguous `must_keep_steps` in `r2` retention (with their full tool round!).
  if (config.retention === 'r2' && state.mustKeepSteps.length > 0) {
    let keptCount = 0;
    for (const rawRef of state.mustKeepSteps) {
      if (keptCount >= config.maxMustKeepSteps) break;
      let idx = stepIndexByStepId.get(rawRef) ?? stepIndexByStepId.get(rawRef.trim().toUpperCase());
      if (idx === undefined) {
        const matches = rawRef.match(/\b(?:E\d+|S\d+)\b/gi) ?? [];
        for (const token of matches) {
          const candidate = stepIndexByStepId.get(token.toUpperCase());
          if (candidate !== undefined) {
            idx = candidate;
            break;
          }
        }
      }
      if (idx !== undefined && idx < snapshotMessageCount && !keepIndexes.has(idx)) {
        keepIndexes.add(idx);
        keptCount += 1;
      }
    }
  }

  // 3. Always preserve the unbroken raw live tail: everything appended after `snapshotMessageCount`,
  //    AND at least `minTailTokens` / `minTailSteps` most recent whole messages so the model's train
  //    of thought flows without interruption.
  const tokenTailFloor = computeRawTailFloor(
    canonicalMessages,
    config.minTailTokens,
    config.minTailSteps,
  );
  const tailFloor = Math.max(0, Math.min(snapshotMessageCount, tokenTailFloor));
  for (let i = tailFloor; i < canonicalMessages.length; i += 1) {
    if (!isRewriteMessage(canonicalMessages[i]!) && !isStageMessage(canonicalMessages[i]!)) {
      keepIndexes.add(i);
    }
  }

  // 4. Guarantee atomic assistant(toolCall) <-> toolResult round integrity.
  ensureToolRoundIntegrity(canonicalMessages, keepIndexes);

  const sortedKept = [...keepIndexes].sort((a, b) => a - b);
  const keptEntryIds = sortedKept.map((idx) => messageIdOf(canonicalMessages[idx]!, idx));
  const userTurnIndices = sortedKept.filter((idx) => {
    const msg = canonicalMessages[idx]!;
    return isUserMessage(msg) && !isRewriteMessage(msg) && !isStageMessage(msg);
  });

  const steeringHeaderParts: string[] = [];
  if (config.stages === 'steer' && state.outOfScope && state.outOfScope.length > 0) {
    steeringHeaderParts.push(
      `Out of scope (do NOT drift here unless asked):\n${state.outOfScope.map((o) => `- ${o}`).join('\n')}`,
    );
  }
  if (config.stages === 'steer' && state.stageGuidance) {
    steeringHeaderParts.push(`Stage guidance: ${state.stageGuidance}`);
  }

  // L2a/L2b chronological per-turn interleaved Worker layout:
  //   [User Turn 1] -> [Folded Block 1 + Trust Header] ->
  //   [User Turn 2] -> [Folded Block 2 + Trust Header] -> ... ->
  //   [Unbroken Live Raw Tail + r2 must_keep rounds]
  const sortedTurnBlocks =
    state.turnBlocks && state.turnBlocks.length > 0
      ? [...state.turnBlocks].sort((a, b) => a.turnIndex - b.turnIndex)
      : [];
  const usePerTurnTurnBlocks =
    sortedTurnBlocks.length > 0 &&
    (sortedTurnBlocks.length > 1 ||
      state.mode === 'living' ||
      userTurnIndices.length > 1 ||
      state.blocks.length <= 1);
  const useLegacyInterleavedBlocks =
    !usePerTurnTurnBlocks && userTurnIndices.length > 1 && state.blocks.length > 1;

  const rewritesAfterUserIdx = new Map<number, AgentMessage[]>();
  const leadingRewrites: AgentMessage[] = [];
  const emittedRewrites: AgentMessage[] = [];

  const attachRewriteAfterUser = (userIdx: number | undefined, msg: AgentMessage): void => {
    emittedRewrites.push(msg);
    if (userIdx === undefined) {
      leadingRewrites.push(msg);
      return;
    }
    const existing = rewritesAfterUserIdx.get(userIdx);
    if (existing) {
      existing.push(msg);
    } else {
      rewritesAfterUserIdx.set(userIdx, [msg]);
    }
  };

  if (usePerTurnTurnBlocks) {
    for (let i = 0; i < sortedTurnBlocks.length; i += 1) {
      const tb = sortedTurnBlocks[i]!;
      const isLast = i === sortedTurnBlocks.length - 1;
      const rewriteMsg = formatTurnBlockRewriteMessage({
        block: tb,
        state,
        steeringHeaderParts: isLast ? steeringHeaderParts : [],
      });
      const targetUserIdx =
        userTurnIndices.length === 0
          ? undefined
          : tb.turnIndex >= 1 && tb.turnIndex <= userTurnIndices.length
            ? userTurnIndices[tb.turnIndex - 1]
            : userTurnIndices[userTurnIndices.length - 1];
      attachRewriteAfterUser(targetUserIdx, rewriteMsg);
    }
  } else if (useLegacyInterleavedBlocks) {
    const slotCount = Math.min(state.blocks.length, userTurnIndices.length);
    for (let slot = 0; slot < slotCount; slot += 1) {
      const isLastSlot = slot === slotCount - 1;
      const slotBlocks = isLastSlot ? state.blocks.slice(slot) : [state.blocks[slot]!];
      const turnNumber = slot + 1;
      const renderedSlot = slotBlocks
        .map((b) => `### ${b.id}${b.title ? ` — ${b.title}` : ''}\n\`\`\`json\n${b.content}\n\`\`\``)
        .join('\n\n');
      const rewriteText = [
        `<${CONTEXT_REWRITE_TAG} mode="${state.mode}" topology="${state.topology}" flush="${state.flushCount}" turn="${turnNumber}" structurer_session="${state.structurerSessionId}">`,
        formatTrustHeader(turnNumber),
        ...(isLastSlot ? steeringHeaderParts : []),
        renderedSlot,
        `</${CONTEXT_REWRITE_TAG}>`,
      ].join('\n\n');
      attachRewriteAfterUser(userTurnIndices[slot], makeRewriteCustomMessage(rewriteText));
    }
  } else {
    const renderedBlocks = state.blocks
      .map((b) => `### ${b.id}${b.title ? ` — ${b.title}` : ''}\n\`\`\`json\n${b.content}\n\`\`\``)
      .join('\n\n');
    const turnNumber = sortedTurnBlocks[0]?.turnIndex ?? 1;
    const rewriteText = [
      `<${CONTEXT_REWRITE_TAG} mode="${state.mode}" topology="${state.topology}" flush="${state.flushCount}" turn="${turnNumber}" structurer_session="${state.structurerSessionId}">`,
      formatTrustHeader(turnNumber),
      ...steeringHeaderParts,
      renderedBlocks,
      `</${CONTEXT_REWRITE_TAG}>`,
    ].join('\n\n');
    attachRewriteAfterUser(userTurnIndices[0], makeRewriteCustomMessage(rewriteText));
  }

  // Construct canonical-valid message sequence using portable custom messages (`display: false`)
  // interleaved right after each genuine user turn so user intent stays verbatim & chronological
  // while no synthetic user bubble appears in the visible transcript.
  const output: AgentMessage[] = [...leadingRewrites];
  for (const idx of sortedKept) {
    output.push(canonicalMessages[idx]!);
    const attached = rewritesAfterUserIdx.get(idx);
    if (attached) {
      output.push(...attached);
    }
  }

  return {
    messages: output,
    keptEntryIds,
    keptIndexes: sortedKept,
    firstKeptIndex: tailFloor,
    structuredTokens: estimateTokens(emittedRewrites),
    rawKeptTokens: estimateTokens(
      sortedKept.filter((idx) => idx < tailFloor).map((idx) => canonicalMessages[idx]!),
    ),
    rawTailTokens: estimateTokens(
      sortedKept.filter((idx) => idx >= tailFloor).map((idx) => canonicalMessages[idx]!),
    ),
  };
}

function summarizeSubtasksCounts(subtasks: readonly ContextRewriteSubtask[]): string {
  const done = subtasks.filter((s) => s.status === 'done').length;
  const active = subtasks.filter((s) => s.status === 'in_progress').length;
  const blocked = subtasks.filter((s) => s.status === 'blocked').length;
  const parts = [`${done} done`];
  if (active > 0) parts.push(`${active} active`);
  if (blocked > 0) parts.push(`${blocked} blocked`);
  return `${subtasks.length} subtasks (${parts.join(', ')})`;
}

function resolveAdvisorThinkerFlags(activeAdvisorMode: string | undefined): {
  readonly requireBeliefLedger: boolean;
  readonly enableLedgerCommitTrigger: boolean;
} {
  const requireBeliefLedger = activeAdvisorMode === 'guarded' || activeAdvisorMode === 'adaptive';
  const enableLedgerCommitTrigger = activeAdvisorMode === 'guarded';
  return {
    requireBeliefLedger,
    enableLedgerCommitTrigger,
  };
}

/**
 * Creates the native `AgentExtension` coordinating durable background context structuring
 * (`mcode.context_rewrite`) via a persistent hidden companion session.
 */
export function createContextStructurerExtension(
  deps: ContextStructurerExtensionDeps,
): AgentExtension {
  const inflight = new Map<string, PendingRewriteJob>();
  const sessionConfigBySession = new Map<string, ContextStructurerConfig>();
  const lastDeliveredGuidance = new Map<string, string>();
  const deliveredStagePlan = new Set<string>();
  const lastEmittedTailBySession = new Map<
    string,
    {
      readonly snapshot: StructuredTailSnapshot;
      readonly version: number;
      readonly entryId: string;
    }
  >();
  const lastTurnContextBySession = new Map<
    string,
    {
      readonly hookInput: PiBeforeLlmCallHookInput;
      readonly config: ContextStructurerConfig;
      readonly originalPrompt: string;
      readonly activeAdvisorMode?: string;
    }
  >();
  const latestMessagesBySession = new Map<string, readonly AgentMessage[]>();
  const toolTodosClosedBySession = new Map<
    string,
    { readonly turnId: string; readonly allCompleted: boolean }
  >();

  function emitStageTelemetryNow(input: {
    readonly kind: 'stage_plan' | 'stage_update';
    readonly hookInput: PiBeforeLlmCallHookInput;
    readonly flush: StructurerFlushResult;
    readonly snapshotEntryId: string;
    readonly tokensBefore: number;
    readonly messagesOverride?: readonly AgentMessage[];
  }): void {
    const { kind, hookInput, flush, snapshotEntryId, tokensBefore, messagesOverride } = input;
    const activeMessages =
      messagesOverride ??
      latestMessagesBySession.get(hookInput.sessionId) ??
      hookInput.messages ??
      hookInput.canonicalMessages;
    const contextWindowTokens = hookInput.model.contextWindow || 200_000;
    const currentTokens = estimateTokens(activeMessages);
    const hasRewriteBlock = flush.state.blocks.length > 0;
    const hasActiveRewriteMessage = activeMessages.some(isRewriteMessage);
    let structuredTokens = 0;
    let rawTailTokens = currentTokens;
    let tokensAfter = currentTokens;
    if (hasRewriteBlock) {
      if (hasActiveRewriteMessage) {
        structuredTokens = estimateTokens(activeMessages.filter(isRewriteMessage));
        rawTailTokens = Math.max(0, currentTokens - structuredTokens);
      } else {
        structuredTokens = estimateRewriteBlocksTokens(flush.state.blocks);
        const tailStartIdx = resolveDeltaStartIndex(
          activeMessages,
          flush.state.lastRewrittenEntryId ?? null,
        );
        rawTailTokens = estimateTokens(activeMessages.slice(tailStartIdx));
        // No replacement has occurred in canonicalMessages yet, so Worker's active
        // context usage remains `currentTokens` rather than the projected rewrite size.
        tokensAfter = currentTokens;
      }
    }

    const activeConfig = sessionConfigBySession.get(hookInput.sessionId);
    const workerCompactionStrategy = activeConfig?.workerCompaction;
    const thinkerCompactionStrategy =
      flush.state.thinkerCompactionStrategy ?? activeConfig?.thinkerCompaction;
    const toolProtocol = flush.state.toolProtocol ?? activeConfig?.toolProtocol;

    const payload: ContextRewritePayload = {
      mode: flush.state.mode,
      topology: flush.state.topology,
      blocks: flush.state.blocks,
      subtasks: flush.state.subtasks,
      keptEntryIds: [],
      cursorEntryId: snapshotEntryId,
      structurerSessionId: flush.state.structurerSessionId,
      tokensBefore,
      tokensAfter,
      structuredTokens,
      rawKeptTokens: 0,
      rawTailTokens,
      structurerUsedTokens: flush.state.usedTokens,
      ...(flush.state.systemTokens !== undefined
        ? { structurerSystemTokens: flush.state.systemTokens }
        : {}),
      ...(flush.state.toolsTokens !== undefined
        ? { structurerToolsTokens: flush.state.toolsTokens }
        : {}),
      structurerContextWindowTokens: flush.state.contextWindowTokens,
      ...(flush.state.modelId ? { structurerModelId: flush.state.modelId } : {}),
      ...(flush.state.effort ? { structurerEffort: flush.state.effort } : {}),
      flushCount: flush.state.flushCount,
      rolloverCount: flush.state.rolloverCount,
      ...(flush.state.outOfScope && flush.state.outOfScope.length > 0
        ? { outOfScope: flush.state.outOfScope }
        : {}),
      ...(flush.state.stageGuidance ? { stageGuidance: flush.state.stageGuidance } : {}),
      ...(workerCompactionStrategy ? { workerCompactionStrategy } : {}),
      ...(thinkerCompactionStrategy ? { thinkerCompactionStrategy } : {}),
      ...(toolProtocol ? { toolProtocol } : {}),
      createdAtMs: Date.now(),
    };

    const summary =
      flush.state.subtasks.length === 0
        ? 'No stage plan needed'
        : kind === 'stage_plan'
          ? `Stage plan ready: ${summarizeSubtasksCounts(flush.state.subtasks)}`
          : `Stages updated: ${summarizeSubtasksCounts(flush.state.subtasks)}`;

    deps.onRewriteCommitted?.({
      kind,
      sessionId: hookInput.sessionId,
      turnId: hookInput.turnId,
      payload,
      summary,
      messagesBefore: hookInput.canonicalMessages.length,
      messagesAfter: hookInput.canonicalMessages.length,
      contextWindowTokens,
      latencyMs: flush.latencyMs,
      rolledOver: flush.rolledOver,
    });
  }

  function buildStageOnlyCommitDecision(input: {
    readonly kind: 'stage_plan' | 'stage_update';
    readonly hookInput: PiBeforeLlmCallHookInput;
    readonly config: ContextStructurerConfig;
    readonly flush: StructurerFlushResult;
    readonly snapshotEntryId: string;
    readonly tokensBefore: number;
    readonly skipTelemetry?: boolean;
  }): PiBeforeLlmCallHookDecision {
    const { kind, hookInput, config, flush, snapshotEntryId, tokensBefore, skipTelemetry } = input;
    if (!skipTelemetry) {
      emitStageTelemetryNow({ kind, hookInput, flush, snapshotEntryId, tokensBefore });
    }

    // AOSST (`--context-mode tail`): ZERO Worker history rewrites!
    // Emit a compact RFC-7386 structural delta at the Worker tail ONLY when cadence or
    // typed stage/belief transition fires AND the structural diff is non-empty.
    if (config.tailEnabled) {
      const currentSnapshot = buildStructuredTailSnapshot(flush.state);
      if (isStructuredTailSnapshotEmpty(currentSnapshot)) {
        return { type: 'continue' };
      }
      const inMemoryPrev = lastEmittedTailBySession.get(hookInput.sessionId);
      const prevSnapshot = inMemoryPrev?.snapshot ?? flush.state.lastEmittedTailSnapshot;
      const prevVersion = inMemoryPrev?.version ?? flush.state.tailDeltaVersion ?? 0;
      const prevEntryId = inMemoryPrev?.entryId ?? flush.state.lastTailEmittedEntryId ?? null;

      const tailStartIdx = resolveDeltaStartIndex(hookInput.canonicalMessages, prevEntryId);
      const tokensSinceLastTail = estimateTokens(hookInput.canonicalMessages.slice(tailStartIdx));
      const cadenceReached = tokensSinceLastTail >= config.tailUpdateTokens;
      const typedTransition = hasStageOrBeliefTransition(prevSnapshot, currentSnapshot);
      const isFirstEmission = prevSnapshot === undefined;

      if (!cadenceReached && !typedTransition && !isFirstEmission) {
        return { type: 'continue' };
      }

      const diff = computeStructuredTailDiff({
        previous: prevSnapshot,
        current: currentSnapshot,
        nextVersion: prevVersion + 1,
      });
      // Demand-driven silence: nothing material changed -> emit 0 tokens to Worker!
      if (!diff) {
        return { type: 'continue' };
      }

      lastEmittedTailBySession.set(hookInput.sessionId, {
        snapshot: currentSnapshot,
        version: diff.version,
        entryId: snapshotEntryId,
      });
      deps.sessionManager.recordTailDeltaEmitted(hookInput.sessionId, {
        snapshot: currentSnapshot,
        version: diff.version,
        entryId: snapshotEntryId,
      });

      return {
        type: 'appendMessage',
        message: {
          role: 'custom',
          customType: WORK_STATE_DELTA_CUSTOM_TYPE,
          content: diff.rendered,
          display: false,
          timestamp: Date.now(),
        },
        reason: 'work_state_delta',
      };
    }

    if (config.stages !== 'steer' || flush.state.subtasks.length === 0) {
      return { type: 'continue' };
    }

    if (kind === 'stage_plan' && !deliveredStagePlan.has(hookInput.sessionId)) {
      deliveredStagePlan.add(hookInput.sessionId);
      return {
        type: 'appendMessage',
        message: {
          role: 'custom',
          customType: STAGE_PLAN_CUSTOM_TYPE,
          content: formatStagePlanMessage(flush.state),
          display: false,
          timestamp: Date.now(),
        },
        reason: 'stage_plan_initialized',
      };
    }

    const guidance = flush.state.stageGuidance?.trim();
    if (guidance && lastDeliveredGuidance.get(hookInput.sessionId) !== guidance) {
      lastDeliveredGuidance.set(hookInput.sessionId, guidance);
      return {
        type: 'appendMessage',
        message: {
          role: 'custom',
          customType: STAGE_GUIDANCE_CUSTOM_TYPE,
          content: formatStageGuidanceMessage(guidance, flush.state),
          display: false,
          timestamp: Date.now(),
        },
        reason: 'stage_transition_guidance',
      };
    }

    return { type: 'continue' };
  }

  function buildCommitDecision(input: {
    readonly hookInput: PiBeforeLlmCallHookInput;
    readonly config: ContextStructurerConfig;
    readonly flush: StructurerFlushResult;
    readonly snapshotMessageCount: number;
    readonly snapshotEntryId: string;
    readonly tokensBefore: number;
  }): PiBeforeLlmCallHookDecision {
    const { hookInput, config, flush, snapshotMessageCount, snapshotEntryId, tokensBefore } = input;
    const { stepIndexByStepId } = formatMessagesDeltaForStructurer(
      hookInput.canonicalMessages,
      0,
      Math.min(snapshotMessageCount, hookInput.canonicalMessages.length),
    );
    const built = buildRewrittenMessages({
      canonicalMessages: hookInput.canonicalMessages,
      state: flush.state,
      config,
      snapshotMessageCount: Math.min(snapshotMessageCount, hookInput.canonicalMessages.length),
      stepIndexByStepId,
    });
    const tokensAfter = estimateTokens(built.messages);
    const droppedCount = hookInput.canonicalMessages.length - built.messages.length;
    const shouldReplace = droppedCount >= 1 && tokensAfter < tokensBefore;

    const thinkerCompactionStrategy =
      flush.state.thinkerCompactionStrategy ?? config.thinkerCompaction;
    const toolProtocol = flush.state.toolProtocol ?? config.toolProtocol;

    const payload: ContextRewritePayload = {
      mode: flush.state.mode,
      topology: flush.state.topology,
      blocks: flush.state.blocks,
      subtasks: flush.state.subtasks,
      keptEntryIds: built.keptEntryIds,
      cursorEntryId: snapshotEntryId,
      structurerSessionId: flush.state.structurerSessionId,
      tokensBefore,
      tokensAfter: shouldReplace ? tokensAfter : tokensBefore,
      structuredTokens: shouldReplace ? built.structuredTokens : 0,
      rawKeptTokens: shouldReplace ? built.rawKeptTokens : 0,
      rawTailTokens: shouldReplace ? built.rawTailTokens : tokensBefore,
      structurerUsedTokens: flush.state.usedTokens,
      ...(flush.state.systemTokens !== undefined
        ? { structurerSystemTokens: flush.state.systemTokens }
        : {}),
      ...(flush.state.toolsTokens !== undefined
        ? { structurerToolsTokens: flush.state.toolsTokens }
        : {}),
      structurerContextWindowTokens: flush.state.contextWindowTokens,
      ...(flush.state.modelId ? { structurerModelId: flush.state.modelId } : {}),
      ...(flush.state.effort ? { structurerEffort: flush.state.effort } : {}),
      flushCount: flush.state.flushCount,
      rolloverCount: flush.state.rolloverCount,
      ...(flush.state.outOfScope && flush.state.outOfScope.length > 0
        ? { outOfScope: flush.state.outOfScope }
        : {}),
      ...(flush.state.stageGuidance ? { stageGuidance: flush.state.stageGuidance } : {}),
      workerCompactionStrategy: config.workerCompaction,
      thinkerCompactionStrategy,
      toolProtocol,
      createdAtMs: Date.now(),
    };

    const summary = shouldReplace
      ? `Context rewritten (${flush.state.mode}/${flush.state.topology}): ${Math.round(tokensBefore / 1000)}k → ${Math.round(tokensAfter / 1000)}k tok · ${summarizeSubtasksCounts(flush.state.subtasks)}`
      : `Context structured (${flush.state.mode}/${flush.state.topology}): ${summarizeSubtasksCounts(flush.state.subtasks)}`;
    const contextWindowTokens = hookInput.model.contextWindow || 200_000;

    deps.onRewriteCommitted?.({
      kind: shouldReplace ? 'context_rewrite' : 'stage_update',
      sessionId: hookInput.sessionId,
      turnId: hookInput.turnId,
      payload,
      summary,
      messagesBefore: hookInput.canonicalMessages.length,
      messagesAfter: shouldReplace ? built.messages.length : hookInput.canonicalMessages.length,
      contextWindowTokens,
      latencyMs: flush.latencyMs,
      rolledOver: flush.rolledOver,
    });

    if (!shouldReplace) {
      log.info('context-structurer updated structured state without shrinking yet; deferring replacement', {
        sessionId: hookInput.sessionId,
        structurerSessionId: flush.state.structurerSessionId,
        tokensBefore,
        tokensAfter,
        droppedCount,
        subtasks: flush.state.subtasks.length,
      });
      return { type: 'continue' };
    }

    if (flush.state.stageGuidance) {
      lastDeliveredGuidance.set(hookInput.sessionId, flush.state.stageGuidance);
    }

    let lastRewritePos = -1;
    for (let i = built.messages.length - 1; i >= 0; i -= 1) {
      if (isRewriteMessage(built.messages[i]!)) {
        lastRewritePos = i;
        break;
      }
    }
    const splitPos = lastRewritePos >= 0 ? lastRewritePos + 1 : Math.min(2, built.messages.length);

    const metadata: PiBeforeLlmCallReplaceMetadata = {
      replacementId: `crw_${randomUUID().replaceAll('-', '').slice(0, 16)}`,
      strategyVersion: `context-structurer:${flush.state.mode}:${flush.state.topology}`,
      summary,
      compactedMessages: built.messages.slice(0, splitPos),
      keptMessages: built.messages.slice(splitPos),
      firstKeptIndex: built.firstKeptIndex,
      tokensBefore,
      tokensAfter,
      messagesBefore: hookInput.canonicalMessages.length,
      messagesAfter: built.messages.length,
      contextRewrite: payload as unknown as Readonly<Record<string, unknown>>,
    };

    log.info('committed mcode.context_rewrite at turn barrier', {
      sessionId: hookInput.sessionId,
      structurerSessionId: flush.state.structurerSessionId,
      mode: flush.state.mode,
      topology: flush.state.topology,
      tokensBefore,
      tokensAfter,
      structuredTokens: built.structuredTokens,
      rawKeptTokens: built.rawKeptTokens,
      rawTailTokens: built.rawTailTokens,
      subtasks: flush.state.subtasks.length,
      flushCount: flush.state.flushCount,
      rolledOver: flush.rolledOver,
    });

    return {
      type: 'replaceMessages',
      messages: built.messages,
      metadata,
    };
  }

  function settlePendingJob(
    hookInput: PiBeforeLlmCallHookInput,
    config: ContextStructurerConfig,
    job: PendingRewriteJob,
    result: StructurerFlushResult,
  ): PiBeforeLlmCallHookDecision {
    if (job.kind === 'stage_plan' || job.kind === 'stage_update') {
      return buildStageOnlyCommitDecision({
        kind: job.kind,
        hookInput,
        config,
        flush: result,
        snapshotEntryId: job.snapshotEntryId,
        tokensBefore: job.tokensBefore,
        skipTelemetry: job.telemetryEmitted === true,
      });
    }
    return buildCommitDecision({
      hookInput,
      config,
      flush: result,
      snapshotMessageCount: job.snapshotMessageCount,
      snapshotEntryId: job.snapshotEntryId,
      tokensBefore: job.tokensBefore,
    });
  }

  return {
    id: 'context-structurer',
    description:
      'Maintains a hidden companion stage planner & context structurer session with live progress bars, stage steering, and durable context rewrites.',
    init(pi) {
      // Wait-guard: in `steer` mode, hold Worker #1's TodoWrite calls while an active
      // companion stage-plan bootstrap is in flight so Worker #1 doesn't race the planner.
      pi.on('before_tool_call', async (input, _signal, ctx) => {
        const toolName = input.toolCall?.name;
        if (!toolName || !TODO_WRITE_TOOL_RE.test(toolName)) return undefined;
        const config = sessionConfigBySession.get(ctx.sessionId);
        if (!config || config.stages !== 'steer' || config.bootstrapMode === 'off') {
          return undefined;
        }
        const pendingJob = inflight.get(ctx.sessionId);
        if (pendingJob?.kind === 'stage_plan' && !pendingJob.result) {
          return {
            block: true,
            reason:
              'The companion stage planner is still setting up the work plan for this request and will attach it shortly. Continue your immediate work and wait for the plan to arrive instead of creating tasks yet.',
          };
        }
        return undefined;
      });

      pi.on('before_llm_call', async (hookInput, ctx) => {
        const sessionOverride = deps.getSessionStrategyOverride?.(hookInput.sessionId);
        const boundAdvisor = ctx ? readAdvisorBinding(ctx.agentConfig?.advisor) : undefined;
        const activeAdvisorMode = boundAdvisor?.mode ?? sessionOverride?.advisorMode;
        const { requireBeliefLedger, enableLedgerCommitTrigger } =
          resolveAdvisorThinkerFlags(activeAdvisorMode);
        const effectiveSessionOverride =
          sessionOverride?.advisorMode === undefined &&
          (activeAdvisorMode === 'guarded' || activeAdvisorMode === 'adaptive')
            ? { ...sessionOverride, advisorMode: activeAdvisorMode as 'guarded' | 'adaptive' }
            : sessionOverride;
        const resolveEvidenceId = (toolCallId: string) =>
          deps.sessionManager.getEvidenceIdForToolCall(hookInput.sessionId, toolCallId);
        const baseConfig = resolveContextStructurerConfig(
          hookInput.model.id,
          deps.env,
          undefined,
          effectiveSessionOverride,
        );
        if (!baseConfig.enabled) {
          if (activeAdvisorMode && activeAdvisorMode !== 'off') {
            deps.sessionManager.observeRawWorkerMessages(
              hookInput.sessionId,
              hookInput.canonicalMessages,
            );
          }
          sessionConfigBySession.set(hookInput.sessionId, baseConfig);
          latestMessagesBySession.delete(hookInput.sessionId);
          return { type: 'continue' };
        }
        const savedThinker = await deps.getSavedThinkerConfig?.();
        const config = savedThinker
          ? resolveContextStructurerConfig(
              hookInput.model.id,
              deps.env,
              savedThinker,
              effectiveSessionOverride,
            )
          : baseConfig;
        sessionConfigBySession.set(hookInput.sessionId, config);
        if (!config.enabled) {
          if (activeAdvisorMode && activeAdvisorMode !== 'off') {
            deps.sessionManager.observeRawWorkerMessages(
              hookInput.sessionId,
              hookInput.canonicalMessages,
            );
          }
          latestMessagesBySession.delete(hookInput.sessionId);
          return { type: 'continue' };
        }
        const primaryUserIndices = selectPrimaryUserIndices(hookInput.canonicalMessages);
        const firstUserIndex = primaryUserIndices[0] ?? -1;
        const firstUser =
          firstUserIndex >= 0 ? hookInput.canonicalMessages[firstUserIndex] : undefined;
        const originalPrompt = firstUser
          ? extractUserPromptText(firstUser) || extractMessageText(firstUser).trim()
          : '';
        lastTurnContextBySession.set(hookInput.sessionId, {
          hookInput,
          config,
          originalPrompt,
          ...(activeAdvisorMode ? { activeAdvisorMode } : {}),
        });
        latestMessagesBySession.set(hookInput.sessionId, [...hookInput.canonicalMessages]);
        // Capture un-rewritten Worker messages into Thinker's raw stream before any rewrite occurs,
        // so Advisor (`A4`) can inspect raw tool outputs & stacktraces without broken telephone.
        deps.sessionManager.observeRawWorkerMessages(
          hookInput.sessionId,
          hookInput.canonicalMessages,
        );
        const userPrompts = collectGenuineUserPrompts(hookInput.canonicalMessages);

        // 1. Barrier commit: if an async background companion job finished, apply it cleanly now!
        const existingJob = inflight.get(hookInput.sessionId);
        if (existingJob?.result) {
          inflight.delete(hookInput.sessionId);
          return settlePendingJob(hookInput, config, existingJob, existingJob.result);
        }
        if (existingJob) {
          const mustWait =
            config.sync || (existingJob.kind === 'stage_plan' && config.bootstrapMode === 'sync');
          if (!mustWait) return { type: 'continue' };
          const settled = await existingJob.promise;
          inflight.delete(hookInput.sessionId);
          if (!settled) return { type: 'continue' };
          return settlePendingJob(hookInput, config, existingJob, settled);
        }

        const persisted = await deps.sessionManager.load(hookInput.sessionId);
        const firstUserEntryId =
          firstUser && firstUserIndex >= 0 ? messageIdOf(firstUser, firstUserIndex) : null;

        const userMessageCount = primaryUserIndices.length;
        const latestUserIndex =
          primaryUserIndices.length > 0 ? primaryUserIndices[primaryUserIndices.length - 1]! : -1;
        const latestUser =
          latestUserIndex >= 0 ? hookInput.canonicalMessages[latestUserIndex] : undefined;
        const latestUserEntryId =
          latestUser && latestUserIndex >= 0 ? messageIdOf(latestUser, latestUserIndex) : null;
        const latestUserPrompt = latestUser
          ? extractUserPromptText(latestUser) || extractMessageText(latestUser).trim()
          : '';
        const latestUserPromptHash = latestUserPrompt ? hashNormalizedPrompt(latestUserPrompt) : null;

        const resolveLlmEnv = async (): Promise<StructurerLlmCallEnv> => {
          const resolvedOverride =
            config.helperModel && deps.resolveHelperModel
              ? await deps.resolveHelperModel({
                  sessionId: hookInput.sessionId,
                  modelSpec: config.helperModel,
                })
              : undefined;
          return {
            model: resolvedOverride?.model ?? hookInput.model,
            apiKey: resolvedOverride?.apiKey ?? hookInput.apiKey,
            headers: resolvedOverride?.headers ?? hookInput.headers,
            streamFn: resolvedOverride?.streamFn ?? hookInput.streamFn,
            auxiliaryPayloadTransform: hookInput.auxiliaryPayloadTransform,
            signal: hookInput.signal,
          };
        };

        const resolveThinkerAdvisorLlmEnv = async (): Promise<StructurerLlmCallEnv | undefined> => {
          if (!config.thinkerAdvisorModel) return undefined;
          const resolver = deps.resolveThinkerAdvisorModel ?? deps.resolveHelperModel;
          if (!resolver) {
            log.warn('thinker-advisor model configured without resolver; skipping review', {
              sessionId: hookInput.sessionId,
              modelSpec: config.thinkerAdvisorModel,
            });
            return undefined;
          }
          try {
            const resolved = await resolver({
              sessionId: hookInput.sessionId,
              modelSpec: config.thinkerAdvisorModel,
            });
            if (!resolved) {
              log.warn('thinker-advisor model could not be resolved; skipping review', {
                sessionId: hookInput.sessionId,
                modelSpec: config.thinkerAdvisorModel,
              });
              return undefined;
            }
            const sameProvider = resolved.model.provider === hookInput.model.provider;
            return {
              model: resolved.model,
              ...(resolved.apiKey !== undefined
                ? { apiKey: resolved.apiKey }
                : sameProvider && hookInput.apiKey !== undefined
                  ? { apiKey: hookInput.apiKey }
                  : {}),
              ...(resolved.headers !== undefined
                ? { headers: resolved.headers }
                : sameProvider && hookInput.headers !== undefined
                  ? { headers: hookInput.headers }
                  : {}),
              streamFn: resolved.streamFn ?? hookInput.streamFn,
              auxiliaryPayloadTransform: hookInput.auxiliaryPayloadTransform,
              signal: hookInput.signal,
            };
          } catch (error) {
            log.warn('thinker-advisor model resolution failed; skipping review', {
              sessionId: hookInput.sessionId,
              modelSpec: config.thinkerAdvisorModel,
              error: error instanceof Error ? error.message : String(error),
            });
            return undefined;
          }
        };

        // 2. Tool-gated bootstrap AND follow-up user turn re-planning:
        //    Only wake Thinker for stage planning once Worker #1 actually invokes a tool
        //    in the current turn, so direct text-only replies stay zero-overhead.
        const isInitialBootstrap = !persisted?.stagePlanInitialized;
        const knownLastPlannedUserId =
          persisted?.lastPlannedUserEntryId ?? (persisted?.stagePlanInitialized ? firstUserEntryId : null);
        const hasNewUserMessageCount =
          persisted?.plannedUserMessageCount !== undefined
            ? userMessageCount > persisted.plannedUserMessageCount
            : Boolean(
                latestUserEntryId &&
                  latestUserEntryId !== knownLastPlannedUserId &&
                  latestUserIndex > firstUserIndex,
              );
        const isSamePlannedPrompt =
          persisted?.lastPlannedUserPromptHash != null &&
          latestUserPromptHash === persisted.lastPlannedUserPromptHash &&
          (persisted.plannedUserMessageCount === undefined ||
            userMessageCount <= persisted.plannedUserMessageCount);
        const isFollowUpUserTurn = Boolean(
          persisted?.stagePlanInitialized &&
            hasNewUserMessageCount &&
            !isSamePlannedPrompt &&
            latestUserPrompt.length > 0,
        );
        const hasToolActivityInCurrentTurn =
          latestUserIndex >= 0 &&
          hasToolActivitySince(hookInput.canonicalMessages, latestUserIndex + 1);
        const promptToPlan = latestUserPrompt || originalPrompt;
        const plannedEntryId = latestUserEntryId ?? firstUserEntryId;

        if (
          config.stages !== 'off' &&
          config.bootstrapMode !== 'off' &&
          (isInitialBootstrap || isFollowUpUserTurn) &&
          hasToolActivityInCurrentTurn &&
          promptToPlan.length > 0
        ) {
          const tokensBefore = estimateTokens(hookInput.canonicalMessages);
          const bootstrapEndIdx = hookInput.canonicalMessages.length;
          const bootstrapSnapshotEntryId =
            bootstrapEndIdx > 0
              ? messageIdOf(hookInput.canonicalMessages[bootstrapEndIdx - 1]!, bootstrapEndIdx - 1)
              : (plannedEntryId ?? 'msg_1');
          let priorDeltaText: string | undefined;
          if (isFollowUpUserTurn) {
            deliveredStagePlan.delete(hookInput.sessionId);
          }
          const priorStartIdx = Math.max(
            firstUserIndex >= 0 ? firstUserIndex : 0,
            resolveDeltaStartIndex(
              hookInput.canonicalMessages,
              persisted?.lastIngestedEntryId ?? null,
            ),
          );
          if (latestUserIndex > priorStartIdx) {
            const priorFormatted = formatMessagesDeltaForStructurer(
              hookInput.canonicalMessages,
              priorStartIdx,
              latestUserIndex,
              resolveEvidenceId,
            );
            if (priorFormatted.text.trim().length > 0) {
              priorDeltaText = priorFormatted.text;
            }
          }
          let currentTurnDeltaText: string | undefined;
          if (latestUserIndex >= 0 && bootstrapEndIdx > latestUserIndex + 1) {
            const currentFormatted = formatMessagesDeltaForStructurer(
              hookInput.canonicalMessages,
              latestUserIndex + 1,
              bootstrapEndIdx,
              resolveEvidenceId,
            );
            if (currentFormatted.text.trim().length > 0) {
              currentTurnDeltaText = currentFormatted.text;
            }
          }
          const [llm, thinkerAdvisorLlm] = await Promise.all([
            resolveLlmEnv(),
            resolveThinkerAdvisorLlmEnv(),
          ]);

          const runBootstrap = async (): Promise<StructurerFlushResult | undefined> => {
            deps.onActivityChange?.({
              sessionId: hookInput.sessionId,
              turnId: hookInput.turnId,
              phase: 'planning',
            });
            try {
              return await deps.sessionManager.bootstrapStagePlan({
                mainSessionId: hookInput.sessionId,
                workspaceDir: deps.getWorkspaceDir?.(hookInput.sessionId),
                config,
                originalPrompt: promptToPlan,
                userPrompts,
                firstUserEntryId: plannedEntryId,
                userMessageCount,
                ...(isFollowUpUserTurn ? { isFollowUp: true } : {}),
                ...(priorDeltaText ? { priorDeltaText } : {}),
                ...(currentTurnDeltaText ? { currentTurnDeltaText } : {}),
                snapshotEntryId: bootstrapSnapshotEntryId,
                snapshotMessageCount: bootstrapEndIdx,
                ...(requireBeliefLedger
                  ? { requireBeliefLedger: true, enableLedgerCommitTrigger }
                  : {}),
                llm,
                ...(thinkerAdvisorLlm ? { thinkerAdvisorLlm } : {}),
              });
            } catch (error) {
              log.warn('context-structurer stage plan bootstrap failed; continuing without bootstrap', {
                sessionId: hookInput.sessionId,
                error: error instanceof Error ? error.message : String(error),
              });
              return undefined;
            } finally {
              deps.onActivityChange?.({
                sessionId: hookInput.sessionId,
                turnId: hookInput.turnId,
                phase: 'idle',
              });
            }
          };

          if (config.bootstrapMode === 'sync' || config.sync) {
            const bootstrapped = await runBootstrap();
            if (!bootstrapped) return { type: 'continue' };
            return buildStageOnlyCommitDecision({
              kind: 'stage_plan',
              hookInput,
              config,
              flush: bootstrapped,
              snapshotEntryId: bootstrapSnapshotEntryId,
              tokensBefore,
            });
          }

          const job: PendingRewriteJob = {
            kind: 'stage_plan',
            snapshotMessageCount: bootstrapEndIdx,
            snapshotEntryId: bootstrapSnapshotEntryId,
            tokensBefore,
            promise: runBootstrap().then((res) => {
              if (res) {
                job.result = res;
                job.telemetryEmitted = true;
                emitStageTelemetryNow({
                  kind: 'stage_plan',
                  hookInput,
                  flush: res,
                  snapshotEntryId: bootstrapSnapshotEntryId,
                  tokensBefore,
                });
              } else if (inflight.get(hookInput.sessionId) === job) {
                inflight.delete(hookInput.sessionId);
              }
              return res;
            }),
          };
          inflight.set(hookInput.sessionId, job);
          return { type: 'continue' };
        }

        // 3. Evaluate full context rewrite (`config.rewriteEnabled`) vs lightweight stage update (`config.stages !== 'off'`).
        const endIdx = hookInput.canonicalMessages.length;
        const ingestStartIdx = resolveDeltaStartIndex(
          hookInput.canonicalMessages,
          persisted?.lastIngestedEntryId ?? null,
        );
        const effectiveRewrittenEntryId =
          persisted?.lastRewrittenEntryId ??
          (persisted && persisted.flushCount > 0 ? persisted.lastIngestedEntryId : null);
        const rewriteStartIdx = resolveDeltaStartIndex(
          hookInput.canonicalMessages,
          effectiveRewrittenEntryId,
        );

        const rewriteDeltaMessages = hookInput.canonicalMessages.slice(rewriteStartIdx, endIdx);
        const rewriteDeltaTokens = estimateTokens(rewriteDeltaMessages);
        const rewriteThreshold =
          persisted && persisted.flushCount > 0 ? config.flushTokens : config.triggerTokens;
        const compactEndIdx = computeRawTailFloor(
          hookInput.canonicalMessages,
          config.minTailTokens,
          config.minTailSteps,
        );
        const shouldRunFullRewrite =
          config.rewriteEnabled &&
          compactEndIdx > rewriteStartIdx &&
          rewriteDeltaTokens >= rewriteThreshold;

        const hasActiveStagePlan = Boolean(persisted && persisted.subtasks.length > 0);
        const ingestDeltaMessages = hookInput.canonicalMessages.slice(ingestStartIdx, endIdx);
        const ingestDeltaTokens = estimateTokens(ingestDeltaMessages);
        const shouldRunTailUpdate =
          !shouldRunFullRewrite &&
          config.tailEnabled &&
          endIdx > ingestStartIdx + 1 &&
          (ingestDeltaTokens >= config.tailUpdateTokens ||
            (config.stages !== 'off' &&
              hasActiveStagePlan &&
              (ingestDeltaTokens >= config.stageUpdateTokens ||
                deltaContainsTodoWrite(ingestDeltaMessages))));
        const shouldRunStageUpdate =
          shouldRunTailUpdate ||
          (!shouldRunFullRewrite &&
            config.stages !== 'off' &&
            hasActiveStagePlan &&
            endIdx > ingestStartIdx + 1 &&
            (ingestDeltaTokens >= config.stageUpdateTokens || deltaContainsTodoWrite(ingestDeltaMessages)));

        if (!shouldRunFullRewrite && !shouldRunStageUpdate) {
          return { type: 'continue' };
        }

        const targetEndIdx = shouldRunFullRewrite ? compactEndIdx : endIdx;
        const companionHasIngestedTarget =
          Boolean(persisted && persisted.messages.length > 0) && ingestStartIdx >= targetEndIdx;
        const deltaStartForCompanion = shouldRunFullRewrite
          ? companionHasIngestedTarget
            ? targetEndIdx
            : Math.min(ingestStartIdx, targetEndIdx)
          : ingestStartIdx;
        const formatted = formatMessagesDeltaForStructurer(
          hookInput.canonicalMessages,
          deltaStartForCompanion,
          targetEndIdx,
          resolveEvidenceId,
        );
        const deltaText =
          formatted.text.trim().length > 0
            ? formatted.text
            : shouldRunFullRewrite
              ? `All raw steps up to ${formatted.stepRange[1]} were already ingested during stage tracking. Emit the consolidated structured working state covering everything before the live tail.`
              : '';
        const stepRange = formatted.stepRange;
        if (!deltaText.trim()) return { type: 'continue' };

        const tokensBefore = estimateTokens(hookInput.canonicalMessages);
        const snapshotEntryId = messageIdOf(
          hookInput.canonicalMessages[targetEndIdx - 1]!,
          targetEndIdx - 1,
        );
        const targetTurnIndex = countGenuineUserTurnsBefore(
          hookInput.canonicalMessages,
          targetEndIdx,
        );
        const llm = await resolveLlmEnv();

        if (shouldRunStageUpdate) {
          const runStageUpdate = async (): Promise<StructurerFlushResult | undefined> => {
            deps.onActivityChange?.({
              sessionId: hookInput.sessionId,
              turnId: hookInput.turnId,
              phase: 'updating',
            });
            try {
              return await deps.sessionManager.updateStageProgress({
                mainSessionId: hookInput.sessionId,
                workspaceDir: deps.getWorkspaceDir?.(hookInput.sessionId),
                config,
                originalPrompt,
                userPrompts,
                turnIndex: targetTurnIndex,
                deltaText,
                deltaStepRange: stepRange,
                snapshotMessageCount: endIdx,
                snapshotEntryId,
                ...(requireBeliefLedger
                  ? { requireBeliefLedger: true, enableLedgerCommitTrigger }
                  : {}),
                llm,
              });
            } catch (error) {
              log.warn('context-structurer stage update failed; main turn continues uninterrupted', {
                sessionId: hookInput.sessionId,
                error: error instanceof Error ? error.message : String(error),
              });
              return undefined;
            } finally {
              deps.onActivityChange?.({
                sessionId: hookInput.sessionId,
                turnId: hookInput.turnId,
                phase: 'idle',
              });
            }
          };

          if (config.sync) {
            const updated = await runStageUpdate();
            if (!updated) return { type: 'continue' };
            return buildStageOnlyCommitDecision({
              kind: 'stage_update',
              hookInput,
              config,
              flush: updated,
              snapshotEntryId,
              tokensBefore,
            });
          }

          const job: PendingRewriteJob = {
            kind: 'stage_update',
            snapshotMessageCount: endIdx,
            snapshotEntryId,
            tokensBefore,
            promise: runStageUpdate().then((res) => {
              if (res) {
                job.result = res;
                job.telemetryEmitted = true;
                emitStageTelemetryNow({
                  kind: 'stage_update',
                  hookInput,
                  flush: res,
                  snapshotEntryId,
                  tokensBefore,
                });
              } else if (inflight.get(hookInput.sessionId) === job) {
                inflight.delete(hookInput.sessionId);
              }
              return res;
            }),
          };
          inflight.set(hookInput.sessionId, job);
          return { type: 'continue' };
        }

        const thinkerAdvisorLlm = await resolveThinkerAdvisorLlmEnv();

        const runFlush = async (): Promise<StructurerFlushResult | undefined> => {
          deps.onActivityChange?.({
            sessionId: hookInput.sessionId,
            turnId: hookInput.turnId,
            phase: 'structuring',
          });
          try {
            return await deps.sessionManager.flushDelta({
              mainSessionId: hookInput.sessionId,
              workspaceDir: deps.getWorkspaceDir?.(hookInput.sessionId),
              config,
              originalPrompt,
              userPrompts,
              turnIndex: targetTurnIndex,
              deltaText,
              deltaStepRange: stepRange,
              snapshotMessageCount: targetEndIdx,
              snapshotEntryId,
              ...(requireBeliefLedger
                ? { requireBeliefLedger: true, enableLedgerCommitTrigger }
                : {}),
              llm,
              ...(thinkerAdvisorLlm ? { thinkerAdvisorLlm } : {}),
            });
          } catch (error) {
            log.warn('context-structurer flush failed; main turn continues uninterrupted', {
              sessionId: hookInput.sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
            return undefined;
          } finally {
            deps.onActivityChange?.({
              sessionId: hookInput.sessionId,
              turnId: hookInput.turnId,
              phase: 'idle',
            });
          }
        };

        if (config.sync) {
          const flush = await runFlush();
          if (!flush) return { type: 'continue' };
          return buildCommitDecision({
            hookInput,
            config,
            flush,
            snapshotMessageCount: targetEndIdx,
            snapshotEntryId,
            tokensBefore,
          });
        }

        const job: PendingRewriteJob = {
          kind: 'context_rewrite',
          snapshotMessageCount: targetEndIdx,
          snapshotEntryId,
          tokensBefore,
          promise: runFlush().then((res) => {
            if (res) {
              job.result = res;
            } else if (inflight.get(hookInput.sessionId) === job) {
              inflight.delete(hookInput.sessionId);
            }
            return res;
          }),
        };
        inflight.set(hookInput.sessionId, job);
        return { type: 'continue' };
      });

      // Track Worker #1 TodoWrite outcomes: if Worker closes all tasks via tool, we fast-forward
      // stage progress to 100% at turn_end without spending an extra Thinker LLM call.
      pi.on('after_tool_call', (input, _signal, ctx) => {
        const config = sessionConfigBySession.get(ctx.sessionId);
        if (!config?.enabled) return undefined;
        if (input.isError) return undefined;
        const toolName = input.toolCall?.name;
        if (!toolName || !TODO_WRITE_TOOL_RE.test(toolName)) return undefined;
        const rawTodos =
          input.args && typeof input.args === 'object' && !Array.isArray(input.args)
            ? (input.args as Record<string, unknown>).todos
            : undefined;
        if (!Array.isArray(rawTodos) || rawTodos.length === 0) return undefined;
        const allCompleted = rawTodos.every(
          (item) =>
            item !== null &&
            typeof item === 'object' &&
            (item as Record<string, unknown>).status === 'completed',
        );
        toolTodosClosedBySession.set(ctx.sessionId, {
          turnId: ctx.turnId,
          allCompleted,
        });
        return undefined;
      });

      // Capture the latest transcript projection including the final assistant response so
      // `turn_end` has the complete chain of actions to push into Thinker.
      pi.on('after_llm_call', (hookInput) => {
        const config = sessionConfigBySession.get(hookInput.sessionId);
        if (!config?.enabled) {
          latestMessagesBySession.delete(hookInput.sessionId);
          return { type: 'continue' };
        }
        if (Array.isArray(hookInput.messages) && hookInput.messages.length > 0) {
          latestMessagesBySession.set(hookInput.sessionId, [...hookInput.messages]);
          deps.sessionManager.observeRawWorkerMessages(hookInput.sessionId, hookInput.messages);
        }
        return { type: 'continue' };
      });

      // Push the completed chain of actions into Thinker when a turn finishes normally.
      // Exception: if Worker #1 already closed all tasks via TodoWrite, fast-forward progress to
      // 100% immediately and skip the extra Thinker call.
      pi.on('turn_end', async (event) => {
        const reason = (event.reason ?? '').toLowerCase();
        if (
          reason.includes('abort') ||
          reason.includes('cancel') ||
          reason.includes('error') ||
          reason.includes('fail')
        ) {
          toolTodosClosedBySession.delete(event.sessionId);
          latestMessagesBySession.delete(event.sessionId);
          return;
        }

        const lastCtx = lastTurnContextBySession.get(event.sessionId);
        const finalMessages =
          latestMessagesBySession.get(event.sessionId) ?? lastCtx?.hookInput.canonicalMessages;
        latestMessagesBySession.delete(event.sessionId);
        const toolTodoState = toolTodosClosedBySession.get(event.sessionId);
        toolTodosClosedBySession.delete(event.sessionId);
        if (!lastCtx || !lastCtx.config.enabled || !finalMessages || finalMessages.length === 0) {
          return;
        }

        const runTurnEndSync = async (): Promise<void> => {
          // Wait for any in-flight Thinker call from this turn so we never collide on state.
          const pendingJob = inflight.get(event.sessionId);
          if (pendingJob) {
            try {
              await pendingJob.promise;
            } catch {
              // Ignore prior background error; proceed with latest persisted state.
            }
            if (inflight.get(event.sessionId) === pendingJob) {
              inflight.delete(event.sessionId);
            }
          }

          const endIdx = finalMessages.length;
          const snapshotEntryId = messageIdOf(finalMessages[endIdx - 1]!, endIdx - 1);
          const tokensBefore = estimateTokens(finalMessages);

          // Exception: agent closed all its tasks via TodoWrite -> fast-forward stages to 100%, skip LLM push!
          if (toolTodoState?.turnId === event.turnId && toolTodoState.allCompleted) {
            const completed = await deps.sessionManager.markAllStagesCompleted(
              event.sessionId,
              snapshotEntryId,
              endIdx,
            );
            if (completed) {
              emitStageTelemetryNow({
                kind: 'stage_update',
                hookInput: lastCtx.hookInput,
                flush: {
                  state: completed,
                  parsed: {},
                  latencyMs: 0,
                  inputTokens: 0,
                  outputTokens: 0,
                  rolledOver: false,
                },
                snapshotEntryId,
                tokensBefore,
                messagesOverride: finalMessages,
              });
            }
            return;
          }

          const latestUserIdx = findLatestUserMessageIndex(finalMessages);
          const hadToolActivity =
            latestUserIdx >= 0 && hasToolActivitySince(finalMessages, latestUserIdx + 1);
          if (!hadToolActivity) return;

          const persisted = await deps.sessionManager.load(event.sessionId);
          if (!persisted || persisted.subtasks.length === 0) return;
          const ingestStartIdx = resolveDeltaStartIndex(
            finalMessages,
            persisted.lastIngestedEntryId ?? null,
          );
          if (endIdx <= ingestStartIdx) return;

          deps.sessionManager.observeRawWorkerMessages(event.sessionId, finalMessages);
          const formatted = formatMessagesDeltaForStructurer(
            finalMessages,
            ingestStartIdx,
            endIdx,
            (toolCallId) => deps.sessionManager.getEvidenceIdForToolCall(event.sessionId, toolCallId),
          );
          if (!formatted.text.trim()) return;

          const sessionOverride = deps.getSessionStrategyOverride?.(event.sessionId);
          const activeAdvisorMode = lastCtx.activeAdvisorMode ?? sessionOverride?.advisorMode;
          const { requireBeliefLedger, enableLedgerCommitTrigger } =
            resolveAdvisorThinkerFlags(activeAdvisorMode);
          const effectiveSessionOverride =
            sessionOverride?.advisorMode === undefined &&
            (activeAdvisorMode === 'guarded' || activeAdvisorMode === 'adaptive')
              ? { ...sessionOverride, advisorMode: activeAdvisorMode as 'guarded' | 'adaptive' }
              : sessionOverride;
          const baseFreshConfig = resolveContextStructurerConfig(
            lastCtx.hookInput.model.id,
            deps.env,
            undefined,
            effectiveSessionOverride,
          );
          if (!baseFreshConfig.enabled || baseFreshConfig.stages === 'off') return;
          const savedThinker = await deps.getSavedThinkerConfig?.();
          const freshConfig = savedThinker
            ? resolveContextStructurerConfig(
                lastCtx.hookInput.model.id,
                deps.env,
                savedThinker,
                effectiveSessionOverride,
              )
            : baseFreshConfig;
          if (!freshConfig.enabled || freshConfig.stages === 'off') return;

          const resolvedOverride =
            freshConfig.helperModel && deps.resolveHelperModel
              ? await deps.resolveHelperModel({
                  sessionId: event.sessionId,
                  modelSpec: freshConfig.helperModel,
                })
              : undefined;
          const llm = {
            model: resolvedOverride?.model ?? lastCtx.hookInput.model,
            apiKey: resolvedOverride?.apiKey ?? lastCtx.hookInput.apiKey,
            headers: resolvedOverride?.headers ?? lastCtx.hookInput.headers,
            streamFn: resolvedOverride?.streamFn ?? lastCtx.hookInput.streamFn,
            auxiliaryPayloadTransform: lastCtx.hookInput.auxiliaryPayloadTransform,
            // Detached from turn abort signal so turn teardown does not cancel the post-turn sync.
            signal: undefined,
          };

          deps.onActivityChange?.({
            sessionId: event.sessionId,
            turnId: event.turnId,
            phase: 'updating',
          });
          try {
            // Final turn boundary: only finalize stage progress, never rewrite/restructure context.
            const updated = await deps.sessionManager.updateStageProgress({
              mainSessionId: event.sessionId,
              workspaceDir: deps.getWorkspaceDir?.(event.sessionId),
              config: freshConfig,
              originalPrompt: lastCtx.originalPrompt,
              userPrompts: collectGenuineUserPrompts(finalMessages),
              turnIndex: countGenuineUserTurnsBefore(finalMessages, endIdx),
              deltaText: formatted.text,
              deltaStepRange: formatted.stepRange,
              snapshotMessageCount: endIdx,
              snapshotEntryId,
              isTurnEnd: true,
              ...(requireBeliefLedger
                ? { requireBeliefLedger: true, enableLedgerCommitTrigger }
                : {}),
              llm,
            });
            emitStageTelemetryNow({
              kind: 'stage_update',
              hookInput: lastCtx.hookInput,
              flush: updated,
              snapshotEntryId,
              tokensBefore,
              messagesOverride: finalMessages,
            });
          } catch (error) {
            log.warn('context-structurer turn_end push failed', {
              sessionId: event.sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
          } finally {
            deps.onActivityChange?.({
              sessionId: event.sessionId,
              turnId: event.turnId,
              phase: 'idle',
            });
          }
        };

        if (lastCtx.config.sync) {
          await runTurnEndSync();
        } else {
          void runTurnEndSync();
        }
      });
    },
  };
}
