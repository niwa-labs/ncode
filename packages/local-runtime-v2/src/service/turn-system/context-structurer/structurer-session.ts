import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import {
  normalizeContext,
  streamSimple,
  type Api,
  type AssistantMessage,
  type Context,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type Tool,
  type ToolCall,
} from '@earendil-works/pi-ai/compat';
import {
  BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS,
  collectRetainedUserMessages,
  createContextCompressorRegistry,
  evaluateAdaptiveCompressionTrigger,
  formatRetainedUserMessages,
  type CompactionMessage,
  type ContextCompressionResult,
  type ContextCompressionTriggerInput,
  type ContextCompressorRegistry,
  type ThinkerCompressionStrategyId,
} from '@mavis/context-compaction';
import type {
  ContextRewriteBlock,
  ContextRewriteMode,
  ContextRewriteSubtask,
  ContextRewriteSubtaskStatus,
  ContextRewriteTopology,
} from '@mavis/context-projection';
import { CHECKPOINT_SYSTEM_PROMPT, readGenuineUserQueryText } from '@mavis/harness/compaction';
import { createLogger } from '@mavis/logging';

import { replaceFileAtomically } from '../../../infra/file/jsonl.js';
import {
  CONTEXT_STRUCTURER_DEFAULTS,
  type ContextStructurerConfig,
  type StructurerEffort,
  type StructurerToolProtocol,
} from './config.js';
import {
  INIT_STAGE_PLAN_SPEC,
  STRUCTURER_TOPOLOGY_SPECS,
  UNIFIED_CRYSTALLIZE_PLAN_SPEC,
  UNIFIED_FOLD_TURN_LEDGER_SPEC,
  UNIFIED_FOLD_TURN_SPEC,
  UNIFIED_PATCH_WORK_STATE_LEDGER_SPEC,
  UNIFIED_PATCH_WORK_STATE_SPEC,
  UNIFIED_PREPARE_REVIEW_SPEC,
  UNIFIED_PROMOTE_LEVEL_SPEC,
  UPDATE_STAGE_PROGRESS_SPEC,
  buildStructurerModeInstruction,
  buildUnifiedCompanionSystemPrompt,
  extractBeliefLedger,
  extractMustKeepSteps,
  extractOutOfScope,
  extractStageTransition,
  extractStagesFromPlanOutput,
  extractSubtasksFromStructuredOutput,
  validateAndNormalizeStructurerPayload,
  type BeliefHypothesis,
  type BeliefLedger,
  type CrystallizedCommitPlan,
  type EvidenceQuoteRef,
  type PreparedReviewProjection,
  type ThinkerPromotionKind,
} from './schemas.js';

const log = createLogger('ncode:context-structurer');

export const STRUCTURER_SESSION_PURPOSE = 'context-structurer';
const MAX_SCHEMA_REPAIR_RETRIES = 2;
const UNIFIED_PATCH_MAX_TOKENS = 8_000;
const UNIFIED_FOLD_MAX_TOKENS = 16_000;
const UNIFIED_TRIAGE_MAX_TOKENS = 4_096;
const UNIFIED_CRYSTALLIZE_MAX_TOKENS = 4_096;
const LEGACY_STAGE_MAX_TOKENS = 6_000;
const LEGACY_FLUSH_MAX_TOKENS = 12_000;
const THINKER_ADVISOR_MAX_TOKENS = 4_096;
const DEFAULT_EVIDENCE_BUDGET_TOKENS = 8_000;
const HARD_CAP_EVIDENCE_BUDGET_TOKENS = 12_000;
const CITED_SNIPPET_MAX_CHARS = 2_200;
const CITED_QUOTE_WINDOW_LINES = 30;
const BLIND_SPOT_SNIPPET_MAX_CHARS = 1_800;
const EVIDENCE_MUTATION_ARGS_MAX_CHARS = 1_800;
const ONE_SHOT_WORKING_STATE_MAX_CHARS = 3_500;
const EVIDENCE_EXCLUDED_TOOLS = new Set(['advisor', 'advisor_review']);
const EVIDENCE_MUTATION_TOOLS = new Set([
  'edit',
  'write',
  'multi_edit',
  'apply_patch',
  'str_replace_editor',
  'create_file',
  'patch_file',
  'write_file',
  'edit_file',
  'patch',
]);

export interface EvidenceRecord {
  readonly id: string;
  readonly ordinal: number;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly pathHint?: string;
  readonly text: string;
  readonly isError: boolean;
  readonly timestampMs: number;
}

export interface EvidenceQuoteVerification {
  readonly found: boolean;
  readonly matched: boolean;
  readonly record?: EvidenceRecord;
}

export interface EvidenceBriefPendingToolCall {
  readonly toolName: string;
  readonly pathHint?: string;
  readonly argsText: string;
}

export interface EvidenceBriefPacketInput {
  readonly originalPrompts?: readonly string[];
  readonly workerMessages?: readonly AgentMessage[];
  readonly artifactTitle: string;
  readonly artifactBody: string;
  readonly citedRefs?: readonly EvidenceQuoteRef[];
  readonly citedStepIds?: readonly string[];
  readonly sinceEvidenceOrdinal?: number;
  readonly pendingToolCall?: EvidenceBriefPendingToolCall;
  readonly workerDraftText?: string;
  readonly question?: string;
  readonly budgetTokens?: number;
}

export interface EvidenceBriefPacketResult {
  readonly packetText: string;
  readonly citedEvidenceIds: readonly string[];
  readonly blindSpotEvidenceIds: readonly string[];
  readonly maxEvidenceOrdinal: number;
  readonly estimatedTokens: number;
}

export type ThinkerAdvisorTriggerKind =
  | 'promote_level'
  | 'need_advisor'
  | 'belief_prune'
  | 'belief_commit';

export interface StructurerPrepareReviewInput {
  readonly mainSessionId: string;
  readonly workspaceDir?: string;
  readonly config: ContextStructurerConfig;
  readonly originalPrompt?: string;
  readonly workerDraftText?: string;
  readonly workerMessages?: readonly AgentMessage[];
  readonly llm: StructurerLlmCallEnv;
}

export interface StructurerPrepareReviewResult {
  readonly projection: PreparedReviewProjection;
  readonly latencyMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface StructurerCrystallizePlanInput {
  readonly mainSessionId: string;
  readonly workspaceDir?: string;
  readonly config: ContextStructurerConfig;
  readonly originalPrompt?: string;
  readonly workerMessages?: readonly AgentMessage[];
  readonly pendingToolCall: EvidenceBriefPendingToolCall;
  readonly llm: StructurerLlmCallEnv;
}

export interface StructurerCrystallizePlanResult {
  readonly plan: CrystallizedCommitPlan;
  readonly latencyMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export const THINKER_ADVISOR_SYSTEM_PROMPT =
  "You are a stronger reviewer model auditing the Companion Thinker's stage plan or folded turn block against the raw Worker evidence.\n\n" +
  'Reply with exact NO_CONCERNS and nothing else unless at least one of these holds:\n' +
  '1. The Thinker dropped a load-bearing user constraint, exact file path, symbol name, line number, error/stacktrace, or edit applied from the raw Worker evidence.\n' +
  '2. The Thinker misattributed a file path, symbol, line number, or behavior not supported by the raw evidence.\n' +
  '3. The Thinker marked an unverified stage or step as `done` (or `100%`) despite missing verification or contradicting evidence.\n' +
  '4. The Thinker emitted misleading or harmful `stage_guidance` / `stage_transition` or `open_next` that would steer the Worker off track.\n\n' +
  'When raising a concern, respond in under 200 words with only the concrete corrections to apply now (quote exact file paths, symbols, constraints, or stage IDs). Do not restate the task or praise correct parts.';

export interface FoldedTurnBlock {
  readonly turnIndex: number;
  readonly blockId: string;
  readonly title: string;
  readonly status: ContextRewriteSubtaskStatus;
  readonly goal: string;
  readonly verifiedFacts: readonly string[];
  readonly filesTouched: readonly string[];
  readonly editsApplied: readonly string[];
  readonly decisionsAndConstraints: readonly string[];
  readonly doNotRepeat: readonly string[];
  readonly openNext: readonly string[];
  readonly mustKeepSteps: readonly string[];
  readonly stepRange?: readonly [string, string];
  readonly content: string;
  readonly updatedAtMs: number;
}

export interface ThinkerRawStreamSnapshot {
  readonly messages: readonly AgentMessage[];
  readonly structuredStateHeader?: string;
  readonly turnBlockCount: number;
  readonly flushCount: number;
}

export interface PendingThinkerAdvisorRequest {
  readonly requestedAtMs: number;
  readonly flushCount: number;
  readonly triggerKind?: ThinkerAdvisorTriggerKind;
  readonly promotionKind?: ThinkerPromotionKind;
  readonly fromStage?: string;
  readonly toStage?: string;
  readonly hypothesisOrPlan?: string;
  readonly verifiedFacts?: readonly string[];
  readonly failedOrBlocked?: readonly string[];
  readonly question?: string;
  readonly beliefLedger?: BeliefLedger;
  readonly priorLeadingId?: string;
  readonly evidenceRefs?: readonly EvidenceQuoteRef[];
  readonly evidenceOrdinal?: number;
  readonly decisionKey?: string;
  readonly consumed: boolean;
}

export interface ThinkerAdvisorRequest {
  readonly triggerKind?: ThinkerAdvisorTriggerKind;
  readonly promotionKind?: ThinkerPromotionKind;
  readonly fromStage?: string;
  readonly toStage?: string;
  readonly hypothesisOrPlan?: string;
  readonly verifiedFacts?: readonly string[];
  readonly failedOrBlocked?: readonly string[];
  readonly question?: string;
  readonly beliefLedger?: BeliefLedger;
  readonly priorLeadingId?: string;
  readonly evidenceRefs?: readonly EvidenceQuoteRef[];
  readonly evidenceOrdinal?: number;
  readonly decisionKey?: string;
}

export type ThinkerAdvisorRequestPeeker = (
  sessionId: string,
) => ThinkerAdvisorRequest | undefined;

export type ThinkerAdvisorRequestConsumer = (
  sessionId: string,
) => ThinkerAdvisorRequest | undefined;

export type ThinkerAdvisorRequestClearer = (sessionId: string) => void;

export interface StructurerUsageEvent {
  readonly mainSessionId: string;
  readonly structurerSessionId: string;
  readonly source?: 'thinker' | 'advisor';
  readonly label?: string;
  readonly phase: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens?: number;
  readonly costUsd: number;
}

export interface ThinkerSelfCompactionInput {
  readonly role: 'thinker';
  readonly mainSessionId: string;
  readonly structurerSessionId: string;
  readonly llm: StructurerLlmCallEnv;
  readonly effort: StructurerEffort;
  readonly history: readonly Message[];
  readonly originalPrompt: string;
  readonly userPrompts: readonly string[];
  readonly contextWindowTokens: number;
  readonly tokensBefore: number;
  readonly mode: ContextRewriteMode;
  readonly topology: ContextRewriteTopology;
  readonly flushCount: number;
  readonly blocks: readonly ContextRewriteBlock[];
  readonly turnBlocks?: readonly FoldedTurnBlock[];
  readonly subtasks?: readonly ContextRewriteSubtask[];
  readonly outOfScope?: readonly string[];
  readonly stageGuidance?: string;
  readonly verifiedFacts?: readonly string[];
  readonly openQuestions?: readonly string[];
  readonly doNotRepeat?: readonly string[];
  readonly continuationAck: string;
}

export interface StructurerPersistedState {
  readonly version: 1;
  readonly mainSessionId: string;
  readonly structurerSessionId: string;
  readonly mode: ContextRewriteMode;
  readonly topology: ContextRewriteTopology;
  readonly toolProtocol?: StructurerToolProtocol;
  readonly thinkerCompactionStrategy?: ThinkerCompressionStrategyId;
  /** Durable conversation history of the companion structurer session (preserves KV-cache). */
  readonly messages: readonly Message[];
  /** Number of main-session messages already ingested into the structurer session. */
  readonly lastIngestedMessageCount: number;
  /** Entry/message ID of the last ingested raw entry in the main session. */
  readonly lastIngestedEntryId: string | null;
  /** Entry/message ID of the last entry compacted by a full context rewrite. */
  readonly lastRewrittenEntryId?: string | null;
  /** Entry/message ID of the most recent user message for which a stage plan was created. */
  readonly lastPlannedUserEntryId?: string | null;
  /** Number of genuine non-rewrite user messages present when the stage plan was created. */
  readonly plannedUserMessageCount?: number;
  /** Normalized SHA-256 prefix of the user prompt for which the stage plan was created. */
  readonly lastPlannedUserPromptHash?: string | null;
  /** Whether the initial stage plan has been established. */
  readonly stagePlanInitialized?: boolean;
  /** Out-of-scope guardrails generated from the literal user request. */
  readonly outOfScope?: readonly string[];
  /** Latest optional next-stage transition nudge for Worker #1. */
  readonly stageGuidance?: string;
  /** Verified facts accumulated via unified `patch_work_state` / `fold_turn`. */
  readonly verifiedFacts?: readonly string[];
  /** Open questions accumulated via unified `patch_work_state`. */
  readonly openQuestions?: readonly string[];
  /** Dead ends / traps accumulated via unified `patch_work_state` / `fold_turn`. */
  readonly doNotRepeat?: readonly string[];
  /** Persisted typed belief ledger for `belief_ledger` and `dual` advisor modes. */
  readonly beliefLedger?: BeliefLedger;
  /** Genuine user prompts observed across turns for verbatim Thinker self-compaction. */
  readonly userPrompts?: readonly string[];
  /** Per-turn folded blocks (keyed and sorted by 1-based `turnIndex`) for L2a layout. */
  readonly turnBlocks?: readonly FoldedTurnBlock[];
  /** Accumulated structured blocks (backwards-compatible with living/shelf/tree_fold). */
  readonly blocks: readonly ContextRewriteBlock[];
  /** Normalized subtasks extracted from the latest structured output for TUI display. */
  readonly subtasks: readonly ContextRewriteSubtask[];
  /** Latest step IDs recommended to stay verbatim in `r2` retention. */
  readonly mustKeepSteps: readonly string[];
  readonly flushCount: number;
  readonly shelfBlocksSinceMerge: number;
  readonly rolloverCount: number;
  readonly usedTokens: number;
  readonly systemTokens?: number;
  readonly toolsTokens?: number;
  readonly contextWindowTokens: number;
  readonly modelId?: string;
  readonly effort?: StructurerEffort;
  readonly updatedAtMs: number;
}

export interface StructurerSessionLinkHost {
  /** Ensures or retrieves the hidden child SessionRecord (`visibility: 'hidden'`, `purpose: 'context-structurer'`). */
  ensureHiddenChildSession(input: {
    readonly parentSessionId: string;
    readonly workspaceDir?: string;
    readonly modelId?: string;
  }): Promise<string>;
}

export interface StructurerLlmCallEnv {
  readonly model: Model<Api>;
  readonly apiKey?: string;
  readonly headers?: Record<string, string>;
  readonly streamFn?: StreamFn;
  readonly auxiliaryPayloadTransform?: SimpleStreamOptions['onPayload'];
  readonly signal?: AbortSignal;
}

export interface StructurerBootstrapInput {
  readonly mainSessionId: string;
  readonly workspaceDir?: string;
  readonly config: ContextStructurerConfig;
  readonly originalPrompt: string;
  readonly firstUserEntryId: string | null;
  readonly userMessageCount?: number;
  readonly turnIndex?: number;
  readonly userPrompts?: readonly string[];
  readonly isFollowUp?: boolean;
  readonly priorDeltaText?: string;
  readonly currentTurnDeltaText?: string;
  readonly snapshotEntryId?: string;
  readonly snapshotMessageCount?: number;
  readonly allowAdvisorEscalation?: boolean;
  readonly requireBeliefLedger?: boolean;
  readonly enableLedgerCommitTrigger?: boolean;
  readonly llm: StructurerLlmCallEnv;
  readonly thinkerAdvisorLlm?: StructurerLlmCallEnv;
}

export interface StructurerStageUpdateInput {
  readonly mainSessionId: string;
  readonly workspaceDir?: string;
  readonly config: ContextStructurerConfig;
  readonly originalPrompt: string;
  readonly userPrompts?: readonly string[];
  readonly turnIndex?: number;
  readonly deltaText: string;
  readonly deltaStepRange: readonly [string, string];
  readonly snapshotMessageCount: number;
  readonly snapshotEntryId: string;
  readonly isTurnEnd?: boolean;
  readonly allowAdvisorEscalation?: boolean;
  readonly requireBeliefLedger?: boolean;
  readonly enableLedgerCommitTrigger?: boolean;
  readonly llm: StructurerLlmCallEnv;
}

export interface StructurerFlushInput {
  readonly mainSessionId: string;
  readonly workspaceDir?: string;
  readonly config: ContextStructurerConfig;
  readonly originalPrompt: string;
  readonly userPrompts?: readonly string[];
  readonly turnIndex?: number;
  readonly deltaText: string;
  readonly deltaStepRange: readonly [string, string];
  readonly snapshotMessageCount: number;
  readonly snapshotEntryId: string;
  readonly isTurnEnd?: boolean;
  readonly allowAdvisorEscalation?: boolean;
  readonly requireBeliefLedger?: boolean;
  readonly enableLedgerCommitTrigger?: boolean;
  readonly llm: StructurerLlmCallEnv;
  readonly thinkerAdvisorLlm?: StructurerLlmCallEnv;
}

interface StructurerCallResult {
  readonly assistant: AssistantMessage;
  readonly calledToolName: string;
  readonly parsed: Record<string, unknown>;
  readonly nextMessages: Message[];
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly lastTurnUsedTokens: number;
  readonly systemTokens: number;
  readonly toolsTokens: number;
}

export interface StructurerFlushResult {
  readonly state: StructurerPersistedState;
  readonly parsed: Readonly<Record<string, unknown>>;
  readonly latencyMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly rolledOver: boolean;
}

export interface ContextStructurerSessionManagerOptions {
  readonly stateDir?: string;
  readonly baseDir?: string;
  readonly sessionLinkHost?: StructurerSessionLinkHost;
  readonly compressorRegistry?: ContextCompressorRegistry;
  readonly onUsage?: (event: StructurerUsageEvent) => void;
}

function sessionHash(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex');
}

const TOKENS_PER_IMAGE = 1500;

export function hashNormalizedPrompt(prompt: string): string {
  const normalized = prompt.trim().replace(/\s+/g, ' ');
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

export function estimateMessageTokens(messages: readonly unknown[]): number {
  let chars = 0;
  let imageCount = 0;
  for (const m of messages) {
    const serialized = JSON.stringify(m, function (key, value) {
      if (this && typeof this === 'object') {
        const rec = this as Record<string, unknown>;
        if (rec.type === 'image' && key === 'data' && typeof value === 'string') {
          imageCount += 1;
          return '';
        }
        if (rec.type === 'image_url' && key === 'image_url') {
          imageCount += 1;
          return '';
        }
        if (rec.type === 'image' && key === 'source' && value && typeof value === 'object') {
          const src = value as Record<string, unknown>;
          if (typeof src.data === 'string') {
            imageCount += 1;
            return { ...src, data: '' };
          }
        }
      }
      return value;
    });
    if (serialized) chars += serialized.length;
  }
  return Math.ceil(chars / 3.8) + imageCount * TOKENS_PER_IMAGE;
}

function mapEffortToReasoning(effort: StructurerEffort): SimpleStreamOptions['reasoning'] {
  if (effort === 'minimal') return 'minimal';
  if (effort === 'low') return 'low';
  if (effort === 'high') return 'high';
  if (effort === 'xhigh') return 'xhigh';
  if (effort === 'max') return 'max';
  return 'medium';
}

function extractToolCallResult(
  assistant: AssistantMessage,
  allowedToolNames: readonly string[],
): { readonly toolCall: ToolCall; readonly args: Record<string, unknown> } | undefined {
  const allowedSet = new Set(allowedToolNames);
  for (const part of assistant.content) {
    if (
      part.type === 'toolCall' &&
      allowedSet.has(part.name) &&
      part.arguments &&
      typeof part.arguments === 'object'
    ) {
      return { toolCall: part, args: part.arguments as Record<string, unknown> };
    }
  }
  for (const part of assistant.content) {
    if (part.type === 'toolCall' && part.arguments && typeof part.arguments === 'object') {
      return { toolCall: part, args: part.arguments as Record<string, unknown> };
    }
  }
  return undefined;
}

function parseJsonFallback(assistant: AssistantMessage): Record<string, unknown> | undefined {
  const text = assistant.content
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
    .map((p) => p.text)
    .join('\n')
    .trim();
  if (!text) return undefined;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/u.exec(text);
  const candidate = fenced ? fenced[1]!.trim() : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function toDurableTextAssistantMessage(
  assistant: AssistantMessage,
  parsed: Readonly<Record<string, unknown>>,
): AssistantMessage {
  return {
    ...assistant,
    content: [{ type: 'text', text: JSON.stringify(parsed) }],
    stopReason: 'stop',
  };
}

/**
 * Builds a clean paired `assistant(toolCall)` + `toolResult` turn for `unified_f3`
 * history persistence so the model keeps issuing genuine tool calls instead of
 * imitating raw JSON text assistant replies.
 */
function toPairedToolCallMessages(params: {
  readonly assistant: AssistantMessage;
  readonly toolName: string;
  readonly toolCallId: string;
  readonly args: Record<string, unknown>;
  readonly resultText: string;
  readonly isError: boolean;
}): readonly [AssistantMessage, Message] {
  const toolCallPart: ToolCall = {
    type: 'toolCall',
    id: params.toolCallId,
    name: params.toolName,
    arguments: params.args as ToolCall['arguments'],
  };
  const assistantMsg: AssistantMessage = {
    ...params.assistant,
    content: [toolCallPart],
    stopReason: 'toolUse',
  };
  const toolResultMsg: Message = {
    role: 'toolResult',
    toolCallId: params.toolCallId,
    toolName: params.toolName,
    content: [{ type: 'text', text: params.resultText }],
    isError: params.isError,
    timestamp: Date.now(),
  };
  return [assistantMsg, toolResultMsg];
}

/**
 * Sanitizes persisted structurer conversation history on load:
 * - PRESERVES valid paired `assistant(toolCall)` + immediately following matching `toolResult`(s)
 *   (Lab 2D `unified_f3` fix — eliminates in-context JSON-text imitation).
 * - ONLY sanitizes orphaned/unpaired `assistant(toolCall)` messages (converting them to plain JSON
 *   text) and drops orphaned/unmatched `toolResult` messages (preventing provider HTTP 400 (2013)).
 */
export function sanitizePersistedStructurerHistory(messages: readonly Message[]): readonly Message[] {
  const out: Message[] = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') {
      i += 1;
      continue;
    }
    if (msg.role === 'toolResult') {
      // Orphaned toolResult not preceded by a matching assistant(toolCall): drop it.
      i += 1;
      continue;
    }
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      const toolCalls = msg.content.filter(
        (p): p is ToolCall =>
          p !== null &&
          typeof p === 'object' &&
          p.type === 'toolCall' &&
          typeof p.id === 'string' &&
          p.id.length > 0,
      );
      if (toolCalls.length > 0) {
        const expectedIds = new Set(toolCalls.map((tc) => tc.id));
        const matchedResults = new Map<string, Message>();
        let cursor = i + 1;
        while (cursor < messages.length) {
          const next = messages[cursor];
          if (!next || typeof next !== 'object' || next.role !== 'toolResult') break;
          const tcId = typeof next.toolCallId === 'string' ? next.toolCallId : '';
          if (expectedIds.has(tcId) && !matchedResults.has(tcId)) {
            matchedResults.set(tcId, next);
          }
          cursor += 1;
        }
        if (matchedResults.size === expectedIds.size) {
          // Every toolCall in this assistant turn has a contiguous matching toolResult: keep intact!
          out.push(msg);
          for (const tc of toolCalls) {
            out.push(matchedResults.get(tc.id)!);
          }
          i = cursor;
          continue;
        }
        // Orphaned or partially paired legacy toolCall: convert assistant turn to plain JSON text
        // and discard the incomplete/unmatched trailing toolResults.
        const firstTool = toolCalls[0];
        const text = firstTool?.arguments ? JSON.stringify(firstTool.arguments) : '{}';
        out.push({
          ...msg,
          content: [{ type: 'text', text }],
          stopReason: 'stop',
        });
        i = cursor;
        continue;
      }
    }
    out.push(msg);
    i += 1;
  }
  return out;
}

function asNonEmptyStrings(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed.length > 0) out.push(trimmed);
    }
  }
  return out;
}

function mergeDistinctStrings(
  existing: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of [existing ?? [], incoming ?? []]) {
    for (const item of list) {
      const trimmed = item.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

function upsertFoldedTurnBlock(
  existing: readonly FoldedTurnBlock[] | undefined,
  block: FoldedTurnBlock,
): readonly FoldedTurnBlock[] {
  const byTurn = new Map<number, FoldedTurnBlock>();
  for (const item of existing ?? []) {
    byTurn.set(item.turnIndex, item);
  }
  byTurn.set(block.turnIndex, block);
  return [...byTurn.values()].sort((a, b) => a.turnIndex - b.turnIndex);
}

function extractFoldedTurnBlockFromParsed(
  parsed: Readonly<Record<string, unknown>>,
  fallbackTurnIndex: number,
  stepRange: readonly [string, string],
  blockId: string,
): FoldedTurnBlock {
  const turnIndex =
    typeof parsed.turn_index === 'number' && Number.isFinite(parsed.turn_index) && parsed.turn_index >= 1
      ? Math.floor(parsed.turn_index)
      : Math.max(1, Math.floor(fallbackTurnIndex));
  const rawStatus = typeof parsed.status === 'string' ? parsed.status : 'in_progress';
  const status: ContextRewriteSubtaskStatus =
    rawStatus === 'done' || rawStatus === 'in_progress' || rawStatus === 'todo' || rawStatus === 'blocked'
      ? rawStatus
      : 'in_progress';
  return {
    turnIndex,
    blockId,
    title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : `Turn ${turnIndex}`,
    status,
    goal: typeof parsed.goal === 'string' ? parsed.goal.trim() : '',
    verifiedFacts: asNonEmptyStrings(parsed.verified_facts),
    filesTouched: asNonEmptyStrings(parsed.files_touched),
    editsApplied: asNonEmptyStrings(parsed.edits_applied),
    decisionsAndConstraints: asNonEmptyStrings(parsed.decisions_and_constraints),
    doNotRepeat: asNonEmptyStrings(parsed.do_not_repeat),
    openNext: asNonEmptyStrings(parsed.open_next),
    mustKeepSteps: asNonEmptyStrings(parsed.must_keep_steps),
    stepRange,
    content: JSON.stringify(parsed, null, 2),
    updatedAtMs: Date.now(),
  };
}

function isSyntheticStructurerMessage(message: AgentMessage): boolean {
  const rec = message as unknown as Record<string, unknown>;
  if (rec.role !== 'custom') return false;
  const ct = rec.customType;
  return (
    ct === 'context_rewrite' ||
    ct === 'context_stage_plan' ||
    ct === 'context_stage_guidance'
  );
}

function rawWorkerMessageDedupKey(message: AgentMessage): string {
  const rec = message as unknown as Record<string, unknown>;
  const role = typeof rec.role === 'string' ? rec.role : 'unknown';
  for (const key of ['id', 'entryId', 'messageId']) {
    const val = rec[key];
    if (typeof val === 'string' && val.length > 0) {
      return `${role}:id:${val}`;
    }
  }
  if (role === 'toolResult' && typeof rec.toolCallId === 'string' && rec.toolCallId.length > 0) {
    return `toolResult:tc:${rec.toolCallId}`;
  }
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        role,
        timestamp: typeof rec.timestamp === 'number' ? rec.timestamp : null,
        toolName: typeof rec.toolName === 'string' ? rec.toolName : null,
        content: rec.content ?? null,
      }),
      'utf8',
    )
    .digest('hex')
    .slice(0, 16);
  return `${role}:hash:${digest}`;
}

export function stripLeadingRuntimeNotices(text: string | undefined): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  let rest = text;
  for (;;) {
    const trimmedStart = rest.trimStart();
    const afterReminder = trimmedStart.replace(
      /^<system-reminder>[\s\S]*?<\/system-reminder>\s*/u,
      '',
    );
    if (afterReminder !== trimmedStart) {
      rest = afterReminder;
      continue;
    }
    const afterPtc = trimmedStart.replace(
      /^PTC is enabled for this turn\.[^\n]*(?:\n+|$)/u,
      '',
    );
    if (afterPtc !== trimmedStart) {
      rest = afterPtc;
      continue;
    }
    return trimmedStart;
  }
}

function extractUserTextFromAgentMessage(message: AgentMessage): string | undefined {
  const rec = message as unknown as Record<string, unknown>;
  if (rec.role !== 'user') return undefined;
  if (Reflect.get(message, 'archonCompaction')) return undefined;
  const recorded = readGenuineUserQueryText(message);
  if (recorded !== undefined) {
    const trimmed = recorded.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  const content = rec.content;
  let raw = '';
  if (typeof content === 'string') {
    raw = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (block && typeof block === 'object' && (block as Record<string, unknown>).type === 'text') {
        const text = (block as Record<string, unknown>).text;
        if (typeof text === 'string' && text.trim()) parts.push(text.trim());
      }
    }
    raw = parts.join('\n');
  }
  const cleaned = stripLeadingRuntimeNotices(raw).trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function formatStructuredStateHeaderForAdvisor(state: StructurerPersistedState | undefined): string | undefined {
  if (!state) return undefined;
  const lines: string[] = [];
  if (state.subtasks.length > 0) {
    const stages = state.subtasks.filter((s) => s.isStage || !s.parentId);
    const items = stages.length > 0 ? stages : state.subtasks;
    lines.push(
      'Stages: ' +
        items
          .map((s) => `${s.id} ${s.title} (${s.status}${s.progressPct !== undefined ? ` ${s.progressPct}%` : ''})`)
          .join(' | '),
    );
  }
  if (state.turnBlocks && state.turnBlocks.length > 0) {
    for (const tb of state.turnBlocks) {
      const bits: string[] = [`Turn ${tb.turnIndex} [${tb.status}] ${tb.title}`];
      if (tb.verifiedFacts.length > 0) bits.push(`facts: ${tb.verifiedFacts.slice(0, 6).join('; ')}`);
      if (tb.editsApplied.length > 0) bits.push(`edits: ${tb.editsApplied.slice(0, 6).join('; ')}`);
      if (tb.doNotRepeat.length > 0) bits.push(`do_not_repeat: ${tb.doNotRepeat.slice(0, 4).join('; ')}`);
      if (tb.openNext.length > 0) bits.push(`open_next: ${tb.openNext.slice(0, 4).join('; ')}`);
      lines.push(`- ${bits.join(' | ')}`);
    }
  } else if (state.blocks.length > 0) {
    const latest = state.blocks[state.blocks.length - 1]!;
    const clipped = latest.content.length > 1_500 ? `${latest.content.slice(0, 1_500)}…` : latest.content;
    lines.push(`Latest structured state (${state.mode}/${state.topology}, flush #${state.flushCount}):\n${clipped}`);
  }
  if (state.verifiedFacts && state.verifiedFacts.length > 0 && (!state.turnBlocks || state.turnBlocks.length === 0)) {
    lines.push(`Verified facts: ${state.verifiedFacts.slice(0, 8).join('; ')}`);
  }
  if (state.doNotRepeat && state.doNotRepeat.length > 0 && (!state.turnBlocks || state.turnBlocks.length === 0)) {
    lines.push(`Do not repeat: ${state.doNotRepeat.slice(0, 6).join('; ')}`);
  }
  if (state.outOfScope && state.outOfScope.length > 0) {
    lines.push(`Out of scope: ${state.outOfScope.join('; ')}`);
  }
  if (lines.length === 0) return undefined;
  return `<thinker-structured-state>\n${lines.join('\n')}\n</thinker-structured-state>`;
}

function formatStructuredWorkingStateForOneShot(
  state: StructurerPersistedState | undefined,
  maxChars = ONE_SHOT_WORKING_STATE_MAX_CHARS,
): string | undefined {
  if (!state) return undefined;
  const lines: string[] = [];
  if (state.subtasks.length > 0) {
    const stages = state.subtasks.filter((s) => s.isStage || !s.parentId);
    const items = stages.length > 0 ? stages : state.subtasks;
    lines.push(
      'Stages: ' +
        items
          .map(
            (s) =>
              `${s.id} ${s.title} (${s.status}${s.progressPct !== undefined ? ` ${s.progressPct}%` : ''})`,
          )
          .join(' | '),
    );
  }
  if (state.turnBlocks && state.turnBlocks.length > 0) {
    for (const tb of state.turnBlocks) {
      const bits: string[] = [`Turn ${tb.turnIndex} [${tb.status}] ${tb.title}`];
      if (tb.goal.trim()) bits.push(`goal: ${tb.goal.trim()}`);
      if (tb.filesTouched.length > 0) bits.push(`files: ${tb.filesTouched.slice(0, 6).join(', ')}`);
      if (tb.verifiedFacts.length > 0) bits.push(`facts: ${tb.verifiedFacts.slice(0, 6).join('; ')}`);
      if (tb.editsApplied.length > 0) bits.push(`edits: ${tb.editsApplied.slice(0, 6).join('; ')}`);
      if (tb.doNotRepeat.length > 0) bits.push(`do_not_repeat: ${tb.doNotRepeat.slice(0, 4).join('; ')}`);
      if (tb.openNext.length > 0) bits.push(`open_next: ${tb.openNext.slice(0, 4).join('; ')}`);
      lines.push(`- ${bits.join(' | ')}`);
    }
  } else if (state.blocks.length > 0) {
    const latest = state.blocks[state.blocks.length - 1]!;
    const clipped = capVerbatimSnippet(latest.content, 1_400);
    lines.push(
      `Latest block (${state.mode}/${state.topology}, flush #${state.flushCount}):\n${clipped}`,
    );
  }
  if (state.verifiedFacts && state.verifiedFacts.length > 0) {
    lines.push(`Verified facts: ${state.verifiedFacts.slice(0, 10).join('; ')}`);
  }
  if (state.openQuestions && state.openQuestions.length > 0) {
    lines.push(`Open questions: ${state.openQuestions.slice(0, 6).join('; ')}`);
  }
  if (state.doNotRepeat && state.doNotRepeat.length > 0) {
    lines.push(`Do not repeat: ${state.doNotRepeat.slice(0, 6).join('; ')}`);
  }
  if (state.outOfScope && state.outOfScope.length > 0) {
    lines.push(`Out of scope: ${state.outOfScope.join('; ')}`);
  }
  if (state.beliefLedger && state.beliefLedger.hypotheses.length > 0) {
    const ledgerSummary = state.beliefLedger.hypotheses
      .map((h) => `${h.id} [${h.state}/${h.basis}]: ${h.statement}`)
      .join(' | ');
    lines.push(
      `Belief ledger (leading=${state.beliefLedger.leading ?? 'null'}): ${ledgerSummary}`,
    );
  }
  if (lines.length === 0) return undefined;
  return capVerbatimSnippet(lines.join('\n'), maxChars);
}

function readUsageCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function readUsageCost(usage: AssistantMessage['usage'] | undefined): number {
  const total = usage?.cost?.total;
  return typeof total === 'number' && Number.isFinite(total) && total > 0 ? total : 0;
}

function isThinkerAdvisorNoConcerns(text: string): boolean {
  const cleaned = text.trim().replace(/^[*_`\s]+|[*_`.!\s]+$/gu, '');
  return cleaned.length === 0 || cleaned.toUpperCase() === 'NO_CONCERNS';
}

function clipTextForThinkerAdvisor(text: string, contextWindowTokens: number): string {
  const budgetChars = Math.max(
    24_000,
    Math.floor(Math.max(16_000, contextWindowTokens) * 0.65 * 3.8),
  );
  if (text.length <= budgetChars) return text;
  const half = Math.floor(budgetChars / 2);
  return `${text.slice(0, half)}\n\n[... truncated ${text.length - budgetChars} chars for reviewer budget ...]\n\n${text.slice(-half)}`;
}

function buildAnchorAssistantMessage(model: Model<Api>, ackText: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: ackText }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}

interface SessionEvidenceStore {
  readonly records: EvidenceRecord[];
  readonly byToolCallId: Map<string, EvidenceRecord>;
  readonly byId: Map<string, EvidenceRecord>;
  readonly toolCallArgsById: Map<string, Record<string, unknown>>;
  readonly toolCallNameById: Map<string, string>;
}

function normalizeEvidenceStepId(raw: string): string | undefined {
  const trimmed = raw.trim();
  const match = /^\[?\s*E0*(\d+)\s*\]?$/iu.exec(trimmed);
  if (!match) return undefined;
  const num = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(num) && num >= 1 ? `E${num}` : undefined;
}

function extractToolResultText(message: AgentMessage): string {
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
      }
    }
    return parts.join('\n');
  }
  return '';
}

function extractPathHintFromToolArgs(args: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (!args) return undefined;
  for (const key of ['file_path', 'path', 'target_file', 'filePath']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  if (typeof args.command === 'string' && args.command.trim().length > 0) {
    const cmd = args.command.trim().replace(/\s+/gu, ' ');
    return cmd.length > 160 ? `${cmd.slice(0, 157)}...` : cmd;
  }
  if (typeof args.pattern === 'string' && args.pattern.trim().length > 0) {
    return `pattern:${args.pattern.trim().slice(0, 80)}`;
  }
  return undefined;
}

function asRawString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asTrimmedNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isEvidenceMutationTool(toolName: string, precedingCallName?: string): boolean {
  if (EVIDENCE_MUTATION_TOOLS.has(toolName.trim().toLowerCase())) {
    return true;
  }
  return Boolean(
    precedingCallName && EVIDENCE_MUTATION_TOOLS.has(precedingCallName.trim().toLowerCase()),
  );
}

function formatMutationArgsForEvidence(
  args: Readonly<Record<string, unknown>>,
  maxChars = EVIDENCE_MUTATION_ARGS_MAX_CHARS,
): string | undefined {
  const pathVal =
    asTrimmedNonEmptyString(args.file_path) ??
    asTrimmedNonEmptyString(args.path) ??
    asTrimmedNonEmptyString(args.target_file) ??
    asTrimmedNonEmptyString(args.filePath);
  const headerParts: string[] = [];
  if (pathVal) headerParts.push(`path=${pathVal}`);
  const commandVal = asTrimmedNonEmptyString(args.command);
  if (commandVal) headerParts.push(`command=${commandVal}`);
  if (args.replace_all === true) headerParts.push('replace_all=true');

  const innerCap = Math.max(80, maxChars - '[mutation args: ]'.length);
  const bodyBlocks: string[] = [];

  const oldText =
    asRawString(args.old_string) ?? asRawString(args.old_str) ?? asRawString(args.oldText);
  const newText =
    asRawString(args.new_string) ?? asRawString(args.new_str) ?? asRawString(args.newText);
  if (oldText !== undefined || newText !== undefined) {
    const budget = Math.max(120, innerCap - headerParts.join(' | ').length - 48);
    if (oldText !== undefined && newText !== undefined && oldText.length + newText.length > budget) {
      const oldCap = Math.max(60, Math.floor(budget * 0.45));
      const newCap = Math.max(80, budget - oldCap);
      bodyBlocks.push(`--- old ---\n${capVerbatimSnippet(oldText, oldCap)}`);
      bodyBlocks.push(`+++ new +++\n${capVerbatimSnippet(newText, newCap)}`);
    } else {
      if (oldText !== undefined) bodyBlocks.push(`--- old ---\n${oldText}`);
      if (newText !== undefined) bodyBlocks.push(`+++ new +++\n${newText}`);
    }
  }

  if (Array.isArray(args.edits) && args.edits.length > 0) {
    for (let i = 0; i < args.edits.length; i += 1) {
      const item = args.edits[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      const ePath =
        asTrimmedNonEmptyString(entry.file_path) ??
        asTrimmedNonEmptyString(entry.path) ??
        asTrimmedNonEmptyString(entry.target_file);
      const eOld =
        asRawString(entry.old_string) ?? asRawString(entry.old_str) ?? asRawString(entry.oldText);
      const eNew =
        asRawString(entry.new_string) ?? asRawString(entry.new_str) ?? asRawString(entry.newText);
      const sub: string[] = [`edit[${i}]${ePath ? ` (${ePath})` : ''}:`];
      if (eOld !== undefined) sub.push(`--- old ---\n${eOld}`);
      if (eNew !== undefined) sub.push(`+++ new +++\n${eNew}`);
      bodyBlocks.push(sub.join('\n'));
    }
  }

  const contentText = asRawString(args.content) ?? asRawString(args.file_text);
  if (contentText !== undefined) {
    bodyBlocks.push(`+++ content +++\n${contentText}`);
  }

  const patchText =
    asRawString(args.patch) ?? asRawString(args.diff) ?? asRawString(args.input);
  if (patchText !== undefined) {
    bodyBlocks.push(`+++ patch +++\n${patchText}`);
  }

  if (bodyBlocks.length === 0) {
    let serialized = '';
    try {
      serialized = JSON.stringify(args);
    } catch {
      serialized = '';
    }
    if (!serialized || serialized === '{}') {
      return headerParts.length > 0 ? `[mutation args: ${headerParts.join(' | ')}]` : undefined;
    }
    bodyBlocks.push(serialized);
  }

  const header = headerParts.length > 0 ? `${headerParts.join(' | ')}\n` : '';
  const inner = capVerbatimSnippet(`${header}${bodyBlocks.join('\n')}`, innerCap);
  return `[mutation args: ${inner}]`;
}

function normalizeWhitespaceLower(text: string): string {
  return text.replace(/\s+/gu, ' ').trim().toLowerCase();
}

function extractDistinctIdentifierTokens(text: string): ReadonlySet<string> {
  const matches = text.toLowerCase().match(/[a-z0-9_]{3,}/gu);
  return new Set(matches ?? []);
}

function capVerbatimSnippet(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 80) return text.slice(0, maxChars);
  const marker = `\n...[truncated ${text.length - maxChars} chars]...\n`;
  const avail = Math.max(40, maxChars - marker.length);
  const head = Math.floor(avail * 0.6);
  const tail = avail - head;
  return `${text.slice(0, head)}${marker}${text.slice(-tail)}`;
}

function extractQuotedVerbatimSpan(
  recordText: string,
  quotes: readonly string[],
  maxChars: number,
): string {
  const nonEmptyQuotes = quotes.map((q) => q.trim()).filter((q) => q.length > 0);
  if (nonEmptyQuotes.length === 0) {
    return capVerbatimSnippet(recordText, maxChars);
  }
  const lines = recordText.split(/\r?\n/u);
  let anchorLine = -1;
  for (const quote of nonEmptyQuotes) {
    const firstLineNorm = normalizeWhitespaceLower(quote.split(/\r?\n/u)[0] ?? quote);
    if (firstLineNorm.length >= 4) {
      const idx = lines.findIndex((line) => normalizeWhitespaceLower(line).includes(firstLineNorm));
      if (idx >= 0) {
        anchorLine = idx;
        break;
      }
    }
    const tokens = [...extractDistinctIdentifierTokens(quote)];
    if (tokens.length > 0) {
      let bestLine = -1;
      let bestScore = 0;
      for (let i = 0; i < lines.length; i += 1) {
        const lowerLine = lines[i]!.toLowerCase();
        let score = 0;
        for (const tok of tokens) {
          if (lowerLine.includes(tok)) score += 1;
        }
        if (score > bestScore) {
          bestScore = score;
          bestLine = i;
        }
      }
      if (bestLine >= 0 && bestScore >= Math.max(1, Math.ceil(tokens.length * 0.4))) {
        anchorLine = bestLine;
        break;
      }
    }
  }
  if (anchorLine < 0) {
    return capVerbatimSnippet(recordText, maxChars);
  }
  // Shrink the +/- line window symmetrically around anchorLine so the cited quote
  // line is NEVER cut out of the middle when enforcing maxChars.
  let radius = CITED_QUOTE_WINDOW_LINES;
  while (radius >= 0) {
    const start = Math.max(0, anchorLine - radius);
    const end = Math.min(lines.length, anchorLine + radius + 1);
    const prefix = start > 0 || end < lines.length ? `[lines ${start + 1}..${end} of ${lines.length}]\n` : '';
    const candidate = `${prefix}${lines.slice(start, end).join('\n')}`;
    if (candidate.length <= maxChars) {
      return candidate;
    }
    radius = radius > 8 ? Math.floor(radius / 2) : radius - 1;
  }
  const singleLine = lines[anchorLine] ?? '';
  const prefix = `[line ${anchorLine + 1} of ${lines.length}]\n`;
  return capVerbatimSnippet(`${prefix}${singleLine}`, maxChars);
}

function resolveEvidenceBudgetTokens(explicitBudgetTokens?: number): number {
  let target = explicitBudgetTokens;
  if (target === undefined) {
    const envRaw = process.env.NCODE_ADVISOR_EVIDENCE_BUDGET_TOKENS?.trim();
    if (envRaw) {
      const parsed = Number.parseInt(envRaw, 10);
      if (Number.isFinite(parsed) && parsed >= 1_000) {
        target = parsed;
      }
    }
  }
  const chosen = target ?? DEFAULT_EVIDENCE_BUDGET_TOKENS;
  return Math.max(1_000, Math.min(HARD_CAP_EVIDENCE_BUDGET_TOKENS, Math.floor(chosen)));
}

function formatBeliefLedgerEchoSection(priorLedger: BeliefLedger | undefined): string {
  const shapeReminder =
    'Schema rule: `belief_ledger` ONLY has `{ "hypotheses": [...], "leading": "H1" | null }`. ' +
    'Put `mode`, `stages`, `turn_index`, `title`, `status`, `goal`, `verified_facts`, etc. at TOP LEVEL — NEVER inside `belief_ledger`!\n' +
    '```json\n' +
    '{"hypotheses": [{"id": "H1", "statement": "...", "state": "open", "basis": "observed", "evidence": [{"step": "E1", "quote": "..."}]}], "leading": "H1"}\n' +
    '```';
  if (!priorLedger || priorLedger.hypotheses.length === 0) {
    return (
      '## Belief Ledger Requirement (REQUIRED)\n' +
      'Populate top-level `belief_ledger` with immutable hypothesis IDs (`H1`, `H2`, ...), exact `state` ' +
      '(`open` | `supported` | `refuted` | `committed`), `basis` (`observed` ONLY when directly ' +
      'supported by verbatim `[E<n>]` quotes; `inferred` otherwise), verbatim `evidence: [{ step: "E<n>", quote }]`, ' +
      'and `leading` (the ID of the current leading hypothesis, or `null`).\n' +
      shapeReminder
    );
  }
  return (
    '## Prior Belief Ledger (PRESERVE immutable hypothesis IDs; update states/evidence ONLY from observed `[E<n>]` facts)\n' +
    `\`\`\`json\n${JSON.stringify(priorLedger, null, 2)}\n\`\`\`\n` +
    shapeReminder
  );
}

function emitAdvisorLabLog(fields: Record<string, unknown>, event: string): void {
  log.info(`[advisor-lab] ${event}`, fields);
  if (process.env.NCODE_ADVISOR_LAB_LOG === '1') {
    process.stderr.write(`[advisor-lab] ${JSON.stringify({ event, ...fields })}\n`);
  }
}

function pendingToRequest(pending: PendingThinkerAdvisorRequest): ThinkerAdvisorRequest {
  const isBeliefTrigger =
    pending.triggerKind === 'belief_prune' || pending.triggerKind === 'belief_commit';
  return {
    ...(isBeliefTrigger ? { triggerKind: pending.triggerKind } : {}),
    ...(pending.promotionKind !== undefined ? { promotionKind: pending.promotionKind } : {}),
    ...(pending.fromStage !== undefined ? { fromStage: pending.fromStage } : {}),
    ...(pending.toStage !== undefined ? { toStage: pending.toStage } : {}),
    ...(pending.hypothesisOrPlan !== undefined
      ? { hypothesisOrPlan: pending.hypothesisOrPlan }
      : {}),
    ...(pending.verifiedFacts !== undefined ? { verifiedFacts: pending.verifiedFacts } : {}),
    ...(pending.failedOrBlocked !== undefined
      ? { failedOrBlocked: pending.failedOrBlocked }
      : {}),
    ...(pending.question !== undefined ? { question: pending.question } : {}),
    ...(pending.beliefLedger !== undefined ? { beliefLedger: pending.beliefLedger } : {}),
    ...(pending.priorLeadingId !== undefined ? { priorLeadingId: pending.priorLeadingId } : {}),
    ...(pending.evidenceRefs !== undefined ? { evidenceRefs: pending.evidenceRefs } : {}),
    ...(pending.evidenceOrdinal !== undefined ? { evidenceOrdinal: pending.evidenceOrdinal } : {}),
    ...(pending.decisionKey !== undefined ? { decisionKey: pending.decisionKey } : {}),
  };
}

/**
 * Manages durable hidden companion `context-structurer` child sessions.
 * Persists atomic state per main session so stop/restart restores both the
 * hidden session link and `lastIngestedEntryId` watermark without losing KV-cache.
 */
export class ContextStructurerSessionManager {
  private readonly cache = new Map<string, StructurerPersistedState>();
  private readonly rawWorkerStreams = new Map<
    string,
    { readonly messages: AgentMessage[]; readonly seenKeys: Set<string> }
  >();
  private readonly evidenceStores = new Map<string, SessionEvidenceStore>();
  private readonly pendingAdvisorRequests = new Map<string, PendingThinkerAdvisorRequest>();
  private readonly stateDir: string;
  private readonly sessionHost?: StructurerSessionLinkHost;
  private readonly onUsage?: (event: StructurerUsageEvent) => void;
  private compressorRegistry: ContextCompressorRegistry;

  constructor(
    stateDirOrOptions: string | ContextStructurerSessionManagerOptions,
    sessionHost?: StructurerSessionLinkHost,
  ) {
    if (typeof stateDirOrOptions === 'string') {
      this.stateDir = stateDirOrOptions;
      this.sessionHost = sessionHost;
      this.compressorRegistry = this.createDefaultThinkerCompressorRegistry();
    } else {
      this.stateDir = stateDirOrOptions.stateDir ?? stateDirOrOptions.baseDir ?? '';
      this.sessionHost = stateDirOrOptions.sessionLinkHost;
      this.onUsage = stateDirOrOptions.onUsage;
      this.compressorRegistry =
        stateDirOrOptions.compressorRegistry ?? this.createDefaultThinkerCompressorRegistry();
    }
  }

  /**
   * Binds the shared runtime `ContextCompressorRegistry` so Thinker self-compaction
   * and Worker compaction execute through the exact same universal registry instance.
   */
  setCompressorRegistry(registry: ContextCompressorRegistry): void {
    this.compressorRegistry = registry;
  }

  getCompressorRegistry(): ContextCompressorRegistry {
    return this.compressorRegistry;
  }

  private createDefaultThinkerCompressorRegistry(): ContextCompressorRegistry {
    return createContextCompressorRegistry([
      {
        ...BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS.wire_verbatim,
        evaluate: (input) => evaluateAdaptiveCompressionTrigger(input),
        compress: (input) => this.compactThinkerWireVerbatim(input as ThinkerSelfCompactionInput),
      },
      {
        ...BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS.hybrid_rollover,
        evaluate: (input) => evaluateAdaptiveCompressionTrigger(input),
        compress: (input) => this.compactThinkerHybridRollover(input as ThinkerSelfCompactionInput),
      },
    ]);
  }

  private statePath(mainSessionId: string): string {
    return join(this.stateDir, sessionHash(mainSessionId), 'structurer-session.json');
  }

  private ensureEvidenceStore(mainSessionId: string): SessionEvidenceStore {
    let store = this.evidenceStores.get(mainSessionId);
    if (!store) {
      store = {
        records: [],
        byToolCallId: new Map<string, EvidenceRecord>(),
        byId: new Map<string, EvidenceRecord>(),
        toolCallArgsById: new Map<string, Record<string, unknown>>(),
        toolCallNameById: new Map<string, string>(),
      };
      this.evidenceStores.set(mainSessionId, store);
    }
    return store;
  }

  /**
   * Accumulates un-rewritten Worker messages chronologically so Advisor (`A4`) can
   * inspect full raw tool outputs & stacktraces without broken telephone even after
   * Worker context rewrites, and appends stable monotonic `E1, E2, ...` evidence records.
   */
  observeRawWorkerMessages(mainSessionId: string, messages: readonly AgentMessage[]): void {
    if (messages.length === 0) return;
    let stream = this.rawWorkerStreams.get(mainSessionId);
    if (!stream) {
      stream = { messages: [], seenKeys: new Set<string>() };
      this.rawWorkerStreams.set(mainSessionId, stream);
    }
    const evidence = this.ensureEvidenceStore(mainSessionId);

    // First pass: register assistant toolCall names & arguments so preceding calls supply pathHint and mutation diffs.
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue;
      if (isSyntheticStructurerMessage(msg)) continue;
      const rec = msg as unknown as Record<string, unknown>;
      if (rec.role === 'assistant' && Array.isArray(rec.content)) {
        for (const part of rec.content) {
          if (!part || typeof part !== 'object') continue;
          const p = part as Record<string, unknown>;
          if (p.type === 'toolCall' && typeof p.id === 'string' && p.id.length > 0) {
            if (typeof p.name === 'string' && p.name.trim().length > 0) {
              evidence.toolCallNameById.set(p.id, p.name.trim());
            }
            if (p.arguments && typeof p.arguments === 'object' && !Array.isArray(p.arguments)) {
              evidence.toolCallArgsById.set(p.id, p.arguments as Record<string, unknown>);
            }
          }
        }
      }
    }

    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue;
      if (isSyntheticStructurerMessage(msg)) continue;
      const key = rawWorkerMessageDedupKey(msg);
      if (!stream.seenKeys.has(key)) {
        stream.seenKeys.add(key);
        stream.messages.push(msg);
      }

      const rec = msg as unknown as Record<string, unknown>;
      if (rec.role === 'toolResult') {
        const toolName = typeof rec.toolName === 'string' && rec.toolName.trim() ? rec.toolName.trim() : 'tool';
        if (EVIDENCE_EXCLUDED_TOOLS.has(toolName.toLowerCase())) {
          continue;
        }
        const toolCallId =
          typeof rec.toolCallId === 'string' && rec.toolCallId.trim().length > 0
            ? rec.toolCallId.trim()
            : `synthetic:${key}`;
        if (evidence.byToolCallId.has(toolCallId)) continue;
        const ordinal = evidence.records.length + 1;
        const id = `E${ordinal}`;
        const args = evidence.toolCallArgsById.get(toolCallId);
        const precedingCallName = evidence.toolCallNameById.get(toolCallId);
        const pathHint = extractPathHintFromToolArgs(args);
        const rawText = extractToolResultText(msg);
        const mutationPrefix =
          args && isEvidenceMutationTool(toolName, precedingCallName)
            ? formatMutationArgsForEvidence(args, EVIDENCE_MUTATION_ARGS_MAX_CHARS)
            : undefined;
        const text = mutationPrefix
          ? rawText.length > 0
            ? `${mutationPrefix}\n${rawText}`
            : mutationPrefix
          : rawText;
        const timestampMs =
          typeof rec.timestamp === 'number' && Number.isFinite(rec.timestamp)
            ? rec.timestamp
            : Date.now();
        const record: EvidenceRecord = {
          id,
          ordinal,
          toolCallId,
          toolName,
          ...(pathHint ? { pathHint } : {}),
          text,
          isError: rec.isError === true,
          timestampMs,
        };
        evidence.records.push(record);
        evidence.byToolCallId.set(toolCallId, record);
        evidence.byId.set(id, record);
      }
    }
  }

  /** Alias for `observeRawWorkerMessages`. */
  recordRawWorkerMessages(mainSessionId: string, messages: readonly AgentMessage[]): void {
    this.observeRawWorkerMessages(mainSessionId, messages);
  }

  getEvidenceStore(mainSessionId: string): readonly EvidenceRecord[] {
    return this.evidenceStores.get(mainSessionId)?.records ?? [];
  }

  getMaxEvidenceOrdinal(mainSessionId: string): number {
    const records = this.evidenceStores.get(mainSessionId)?.records;
    return records && records.length > 0 ? records[records.length - 1]!.ordinal : 0;
  }

  getEvidenceIdForToolCall(mainSessionId: string, toolCallId: string): string | undefined {
    if (!toolCallId) return undefined;
    return this.evidenceStores.get(mainSessionId)?.byToolCallId.get(toolCallId)?.id;
  }

  /**
   * Deterministically verifies a cited quote against a primary `E<n>` evidence record.
   * - `exact`: whitespace-normalized case-insensitive substring match.
   * - `tokens`: exact match OR >= 75% of distinct 3+ char alphanumeric/identifier tokens appear in `record.text`.
   */
  verifyEvidenceQuote(
    mainSessionId: string,
    stepId: string,
    quote: string,
    mode: 'exact' | 'tokens' = 'tokens',
  ): EvidenceQuoteVerification {
    const normalizedId = normalizeEvidenceStepId(stepId);
    if (!normalizedId) return { found: false, matched: false };
    const record = this.evidenceStores.get(mainSessionId)?.byId.get(normalizedId);
    if (!record) return { found: false, matched: false };
    const normQuote = normalizeWhitespaceLower(quote);
    if (normQuote.length === 0) {
      return { found: true, matched: false, record };
    }
    const normText = normalizeWhitespaceLower(record.text);
    if (normText.includes(normQuote)) {
      return { found: true, matched: true, record };
    }
    if (mode === 'exact') {
      return { found: true, matched: false, record };
    }
    const tokens = extractDistinctIdentifierTokens(quote);
    if (tokens.size === 0) {
      return { found: true, matched: false, record };
    }
    const lowerText = record.text.toLowerCase();
    let hits = 0;
    for (const token of tokens) {
      if (lowerText.includes(token)) hits += 1;
    }
    return {
      found: true,
      matched: hits / tokens.size >= 0.75,
      record,
    };
  }

  /**
   * Builds a lean, high-signal evidence packet for M4 within a tunable token budget
   * (`NCODE_ADVISOR_EVIDENCE_BUDGET_TOKENS`, default 8,000, hard cap 12,000):
   * - Verbatim genuine user prompt(s)
   * - Thinker's structured domain artifact (plan / claims / belief ledger / question)
   * - Pending tool-call arguments/diff (when invoked at a commit barrier)
   * - Verbatim raw spans for each cited `E<n>` (±30 lines around matched quote or <=2,200 chars)
   * - Blind-Spot Safety Slot: latest raw tool round (`E<max>`, `E<max-1>` if uncited) PLUS
   *   any uncited `isError === true` record since `sinceEvidenceOrdinal`.
   */
  buildEvidenceBriefPacket(
    mainSessionId: string,
    input: EvidenceBriefPacketInput,
  ): EvidenceBriefPacketResult {
    if (input.workerMessages && input.workerMessages.length > 0) {
      this.observeRawWorkerMessages(mainSessionId, input.workerMessages);
    }
    const budgetTokens = resolveEvidenceBudgetTokens(input.budgetTokens);
    const budgetChars = Math.floor(budgetTokens * 3.8);
    const records = this.getEvidenceStore(mainSessionId);
    const store = this.evidenceStores.get(mainSessionId);
    const maxEvidenceOrdinal = records.length > 0 ? records[records.length - 1]!.ordinal : 0;

    // 1. Collect verbatim genuine user prompts
    const promptsFromRaw: string[] = [];
    const candidateMessages =
      this.rawWorkerStreams.get(mainSessionId)?.messages ?? input.workerMessages ?? [];
    for (const msg of candidateMessages) {
      const text = extractUserTextFromAgentMessage(msg);
      if (text) promptsFromRaw.push(text);
    }
    const prompts = mergeDistinctStrings(
      mergeDistinctStrings(this.cache.get(mainSessionId)?.userPrompts, promptsFromRaw),
      input.originalPrompts?.map((p) => stripLeadingRuntimeNotices(p).trim()).filter(Boolean),
    );

    const headerSections: string[] = [];
    if (prompts.length > 0) {
      const renderedPrompts = prompts.map((p, idx) =>
        prompts.length === 1 ? p : `${idx + 1}. ${p}`,
      );
      headerSections.push(
        `## User Request (Verbatim)\n${capVerbatimSnippet(renderedPrompts.join('\n\n'), Math.floor(budgetChars * 0.22))}`,
      );
    }
    headerSections.push(
      `## ${input.artifactTitle}\n${capVerbatimSnippet(input.artifactBody.trim(), Math.floor(budgetChars * 0.28))}`,
    );
    if (input.question?.trim()) {
      headerSections.push(`## Review Question\n${input.question.trim()}`);
    }
    if (input.workerDraftText?.trim()) {
      headerSections.push(
        `## Worker Draft / Latest Note\n${capVerbatimSnippet(input.workerDraftText.trim(), Math.floor(budgetChars * 0.14))}`,
      );
    }
    if (input.pendingToolCall) {
      const pathLine = input.pendingToolCall.pathHint
        ? ` | path=${input.pendingToolCall.pathHint}`
        : '';
      headerSections.push(
        `## Pending Repository Mutation (${input.pendingToolCall.toolName}${pathLine})\n\`\`\`\n${capVerbatimSnippet(input.pendingToolCall.argsText, Math.floor(budgetChars * 0.2))}\n\`\`\``,
      );
    }

    // 2. Collect cited E<n> records and quotes
    const quotesByStepId = new Map<string, string[]>();
    const citedOrderedIds: string[] = [];
    const citedSet = new Set<string>();
    for (const ref of input.citedRefs ?? []) {
      const normId = normalizeEvidenceStepId(ref.step);
      if (!normId || !store?.byId.has(normId)) continue;
      if (!citedSet.has(normId)) {
        citedSet.add(normId);
        citedOrderedIds.push(normId);
      }
      const list = quotesByStepId.get(normId) ?? [];
      if (ref.quote.trim().length > 0) list.push(ref.quote.trim());
      quotesByStepId.set(normId, list);
    }
    for (const rawId of input.citedStepIds ?? []) {
      const normId = normalizeEvidenceStepId(rawId);
      if (!normId || !store?.byId.has(normId)) continue;
      if (!citedSet.has(normId)) {
        citedSet.add(normId);
        citedOrderedIds.push(normId);
      }
    }

    // 3. Collect Blind-Spot Safety Slot records (latest 2 uncited + all uncited errors since sinceEvidenceOrdinal)
    const sinceOrd = Math.max(0, Math.floor(input.sinceEvidenceOrdinal ?? 0));
    const blindSpotRecords: EvidenceRecord[] = [];
    const blindSpotSeen = new Set<string>();
    const pushBlindSpot = (rec: EvidenceRecord | undefined): void => {
      if (!rec) return;
      if (citedSet.has(rec.id) || blindSpotSeen.has(rec.id)) return;
      blindSpotSeen.add(rec.id);
      blindSpotRecords.push(rec);
    };
    // Uncited error records since last consultation take highest priority in the blind-spot slot!
    for (const rec of records) {
      if (rec.isError && rec.ordinal > sinceOrd) {
        pushBlindSpot(rec);
      }
    }
    // Plus latest raw tool round: E<max> and E<max-1> if uncited
    if (records.length >= 1) pushBlindSpot(records[records.length - 1]);
    if (records.length >= 2) pushBlindSpot(records[records.length - 2]);

    const baseText = headerSections.join('\n\n');
    const remainingForEvidence = Math.max(800, budgetChars - baseText.length - 200);
    // Reserve up to 35% of evidence space for the blind-spot safety slot whenever blind-spot records exist
    const blindSpotReserve =
      blindSpotRecords.length > 0
        ? Math.min(Math.floor(remainingForEvidence * 0.38), blindSpotRecords.length * (BLIND_SPOT_SNIPPET_MAX_CHARS + 120))
        : 0;
    let citedBudget = Math.max(400, remainingForEvidence - blindSpotReserve);

    const citedBlocks: string[] = [];
    const includedCitedIds: string[] = [];
    for (let i = 0; i < citedOrderedIds.length; i += 1) {
      const id = citedOrderedIds[i]!;
      const rec = store!.byId.get(id)!;
      const slotsLeft = citedOrderedIds.length - i;
      const perItemCap = Math.min(
        CITED_SNIPPET_MAX_CHARS,
        Math.max(300, Math.floor(citedBudget / slotsLeft) - 100),
      );
      if (citedBudget < 160) break;
      const span = extractQuotedVerbatimSpan(rec.text, quotesByStepId.get(id) ?? [], perItemCap);
      const pathBit = rec.pathHint ? ` | path=${rec.pathHint}` : '';
      const block = `### [${rec.id}] tool=${rec.toolName}${pathBit} | err=${rec.isError}\n\`\`\`\n${span}\n\`\`\``;
      if (block.length > citedBudget && includedCitedIds.length > 0) break;
      citedBlocks.push(block);
      includedCitedIds.push(rec.id);
      citedBudget = Math.max(0, citedBudget - block.length - 2);
    }

    let blindSpotBudget = Math.max(
      blindSpotReserve,
      Math.max(0, remainingForEvidence - citedBlocks.join('\n\n').length - 80),
    );
    const blindSpotBlocks: string[] = [];
    const includedBlindSpotIds: string[] = [];
    for (let i = 0; i < blindSpotRecords.length; i += 1) {
      const rec = blindSpotRecords[i]!;
      const slotsLeft = blindSpotRecords.length - i;
      const perItemCap = Math.min(
        BLIND_SPOT_SNIPPET_MAX_CHARS,
        Math.max(240, Math.floor(blindSpotBudget / slotsLeft) - 100),
      );
      if (blindSpotBudget < 140) break;
      const span = capVerbatimSnippet(rec.text, perItemCap);
      const pathBit = rec.pathHint ? ` | path=${rec.pathHint}` : '';
      const reasonTag = rec.isError ? 'uncited-error' : 'latest-round';
      const block = `### [${rec.id}] (${reasonTag}) tool=${rec.toolName}${pathBit} | err=${rec.isError}\n\`\`\`\n${span}\n\`\`\``;
      if (block.length > blindSpotBudget && includedBlindSpotIds.length > 0) break;
      blindSpotBlocks.push(block);
      includedBlindSpotIds.push(rec.id);
      blindSpotBudget = Math.max(0, blindSpotBudget - block.length - 2);
    }

    const sections = [...headerSections];
    if (citedBlocks.length > 0) {
      sections.push(`## Cited Primary Evidence (Verbatim)\n\n${citedBlocks.join('\n\n')}`);
    }
    if (blindSpotBlocks.length > 0) {
      sections.push(
        `## Blind-Spot Safety Slot (Uncited Latest Tool Results & Errors)\n\n${blindSpotBlocks.join('\n\n')}`,
      );
    }

    let packetText = sections.join('\n\n');
    if (packetText.length > budgetChars) {
      packetText = capVerbatimSnippet(packetText, budgetChars);
    }
    return {
      packetText,
      citedEvidenceIds: includedCitedIds,
      blindSpotEvidenceIds: includedBlindSpotIds,
      maxEvidenceOrdinal,
      estimatedTokens: Math.ceil(packetText.length / 3.8),
    };
  }

  /**
   * Exposes Thinker's accumulated un-rewritten Worker transcript plus a concise
   * latest structured state summary header for Advisor (`A4_m4_med_on_thinker_raw`).
   * Returns `undefined` when no raw stream has been observed for this session.
   */
  getRawStreamForAdvisor(mainSessionId: string): ThinkerRawStreamSnapshot | undefined {
    const stream = this.rawWorkerStreams.get(mainSessionId);
    if (!stream || stream.messages.length === 0) return undefined;
    const state = this.cache.get(mainSessionId);
    const structuredStateHeader = formatStructuredStateHeaderForAdvisor(state);
    return {
      messages: [...stream.messages],
      ...(structuredStateHeader ? { structuredStateHeader } : {}),
      turnBlockCount: state?.turnBlocks?.length ?? 0,
      flushCount: state?.flushCount ?? 0,
    };
  }

  /**
   * Records a pending Thinker advisor escalation when `patch_work_state` or `fold_turn`
   * explicitly sets `need_advisor: true` (skipped if an unconsumed request is already pending).
   */
  private recordPendingAdvisorRequestFromParsed(
    mainSessionId: string,
    parsed: Readonly<Record<string, unknown>>,
    flushCount: number,
  ): void {
    if (parsed.need_advisor !== true) return;
    const existing = this.pendingAdvisorRequests.get(mainSessionId);
    if (existing && !existing.consumed) return;
    const rawQuestion =
      typeof parsed.advisor_question === 'string' ? parsed.advisor_question.trim() : '';
    this.pendingAdvisorRequests.set(mainSessionId, {
      requestedAtMs: Date.now(),
      flushCount,
      triggerKind: 'need_advisor',
      ...(rawQuestion.length > 0 ? { question: rawQuestion } : {}),
      consumed: false,
    });
  }

  /**
   * Records a rich structured pending Thinker advisor escalation when `promote_level` is called.
   */
  private recordPendingAdvisorRequestFromPromoteLevel(
    mainSessionId: string,
    parsed: Readonly<Record<string, unknown>>,
    flushCount: number,
  ): void {
    const rawKind = parsed.promotion_kind;
    const promotionKind: ThinkerPromotionKind | undefined =
      rawKind === 'stage_gate' || rawKind === 'dead_end' || rawKind === 'contradiction'
        ? rawKind
        : undefined;
    const fromStage =
      typeof parsed.from_stage === 'string' && parsed.from_stage.trim().length > 0
        ? parsed.from_stage.trim()
        : undefined;
    const toStage =
      typeof parsed.to_stage === 'string' && parsed.to_stage.trim().length > 0
        ? parsed.to_stage.trim()
        : undefined;
    const hypothesisOrPlan =
      typeof parsed.hypothesis_or_plan === 'string' && parsed.hypothesis_or_plan.trim().length > 0
        ? parsed.hypothesis_or_plan.trim()
        : undefined;
    const verifiedFacts = asNonEmptyStrings(parsed.verified_facts);
    const failedOrBlocked = asNonEmptyStrings(parsed.failed_or_blocked);
    const question =
      typeof parsed.advisor_question === 'string' && parsed.advisor_question.trim().length > 0
        ? parsed.advisor_question.trim()
        : undefined;
    this.pendingAdvisorRequests.set(mainSessionId, {
      requestedAtMs: Date.now(),
      flushCount,
      triggerKind: 'promote_level',
      ...(promotionKind !== undefined ? { promotionKind } : {}),
      ...(fromStage !== undefined ? { fromStage } : {}),
      ...(toStage !== undefined ? { toStage } : {}),
      ...(hypothesisOrPlan !== undefined ? { hypothesisOrPlan } : {}),
      ...(verifiedFacts.length > 0 ? { verifiedFacts } : {}),
      ...(failedOrBlocked.length > 0 ? { failedOrBlocked } : {}),
      ...(question !== undefined ? { question } : {}),
      consumed: false,
    });
  }

  /**
   * Computes deterministic state transitions across immutable hypothesis IDs in `belief_ledger`:
   * - Prune transition: prior `leading` existed AND now has `state === 'refuted'`
   *   (and in strict mode `NCODE_ADVISOR_LEDGER_PRUNE_STRICT !== '0'`, no hypothesis is `'supported'`).
   * - Commit transition (when enabled): a hypothesis newly entered `state === 'committed'` with
   *   `basis === 'inferred'`, failed/missing quote verification, or competing `'open'` hypotheses.
   * Logs `[advisor-lab]` diagnostics and queues a `PendingThinkerAdvisorRequest` unless shadow mode is enabled.
   */
  private evaluateAndQueueBeliefLedgerTrigger(input: {
    readonly mainSessionId: string;
    readonly priorLedger: BeliefLedger | undefined;
    readonly nextLedger: BeliefLedger | undefined;
    readonly flushCount: number;
    readonly enableCommitTrigger: boolean;
  }): void {
    const { mainSessionId, priorLedger, nextLedger, flushCount, enableCommitTrigger } = input;
    if (!nextLedger) return;

    const priorById = new Map<string, BeliefHypothesis>();
    for (const h of priorLedger?.hypotheses ?? []) {
      priorById.set(h.id, h);
    }
    const nextById = new Map<string, BeliefHypothesis>();
    for (const h of nextLedger.hypotheses) {
      nextById.set(h.id, h);
    }
    const maxEvidenceOrdinal = this.getMaxEvidenceOrdinal(mainSessionId);
    const quoteMode: 'exact' | 'tokens' =
      process.env.NCODE_ADVISOR_QUOTE_MODE === 'exact' ? 'exact' : 'tokens';
    const strictPrune = process.env.NCODE_ADVISOR_LEDGER_PRUNE_STRICT !== '0';
    const shadowMode = process.env.NCODE_ADVISOR_LEDGER_SHADOW === '1';

    // 1. Prune transition on prior leading hypothesis refutation
    const priorLeadingId = priorLedger?.leading ?? null;
    if (priorLeadingId) {
      const updatedLeading = nextById.get(priorLeadingId);
      const hasSupportedAlternative = nextLedger.hypotheses.some((h) => h.state === 'supported');
      if (
        updatedLeading?.state === 'refuted' &&
        (!strictPrune || !hasSupportedAlternative)
      ) {
        const evidenceRefs: EvidenceQuoteRef[] = [
          ...updatedLeading.evidence,
          ...nextLedger.hypotheses
            .filter((h) => h.id !== updatedLeading.id && (h.state === 'open' || h.state === 'supported'))
            .flatMap((h) => h.evidence),
        ];
        const decisionKey = `belief_prune:${priorLeadingId}`;
        emitAdvisorLabLog(
          {
            session_id: mainSessionId,
            trigger: 'belief_prune',
            prior_leading: priorLeadingId,
            refuted_statement: updatedLeading.statement,
            strict_prune: strictPrune,
            has_supported_alternative: hasSupportedAlternative,
            evidence_ordinal: maxEvidenceOrdinal,
            would_fire: shadowMode,
            shadow: shadowMode,
          },
          shadowMode ? 'belief_ledger_shadow_would_fire' : 'belief_ledger_prune_triggered',
        );
        if (!shadowMode) {
          this.pendingAdvisorRequests.set(mainSessionId, {
            requestedAtMs: Date.now(),
            flushCount,
            triggerKind: 'belief_prune',
            priorLeadingId,
            beliefLedger: nextLedger,
            evidenceRefs,
            evidenceOrdinal: maxEvidenceOrdinal,
            decisionKey,
            hypothesisOrPlan: `Prior leading hypothesis ${priorLeadingId} was refuted: ${updatedLeading.statement}`,
            question: `Leading hypothesis ${priorLeadingId} ("${updatedLeading.statement}") was refuted by primary evidence. Which remaining root-cause direction or verification check should the agent pursue next?`,
            consumed: false,
          });
        }
        return;
      }
    }

    // 2. Commit transition on newly committed hypothesis with inference, unverified quote, or open competitors
    const commitEnv = process.env.NCODE_ADVISOR_LEDGER_COMMIT_TRIGGER;
    const commitTriggerActive =
      commitEnv === '1' ? true : commitEnv === '0' ? false : enableCommitTrigger;
    if (!commitTriggerActive) return;

    for (const h of nextLedger.hypotheses) {
      if (h.state !== 'committed') continue;
      const priorH = priorById.get(h.id);
      if (priorH?.state === 'committed') continue;
      const hasCompetingOpen = nextLedger.hypotheses.some(
        (other) => other.id !== h.id && other.state === 'open',
      );
      const quoteFailed =
        h.evidence.length === 0 ||
        h.evidence.some(
          (ref) => !this.verifyEvidenceQuote(mainSessionId, ref.step, ref.quote, quoteMode).matched,
        );
      const reasons: string[] = [];
      if (h.basis === 'inferred') reasons.push('inferred_basis');
      if (quoteFailed) reasons.push('unverified_quote');
      if (hasCompetingOpen) reasons.push('competing_open_hypotheses');
      if (reasons.length === 0) continue;

      const decisionKey = `belief_commit:${h.id}`;
      emitAdvisorLabLog(
        {
          session_id: mainSessionId,
          trigger: 'belief_commit',
          hypothesis_id: h.id,
          statement: h.statement,
          reasons,
          evidence_ordinal: maxEvidenceOrdinal,
          would_fire: shadowMode,
          shadow: shadowMode,
        },
        shadowMode ? 'belief_ledger_shadow_would_fire' : 'belief_ledger_commit_triggered',
      );
      if (!shadowMode) {
        this.pendingAdvisorRequests.set(mainSessionId, {
          requestedAtMs: Date.now(),
          flushCount,
          triggerKind: 'belief_commit',
          beliefLedger: nextLedger,
          evidenceRefs: h.evidence,
          evidenceOrdinal: maxEvidenceOrdinal,
          decisionKey,
          hypothesisOrPlan: `Committed hypothesis ${h.id}: ${h.statement}`,
          question: `Hypothesis ${h.id} ("${h.statement}") entered committed state (${reasons.join(', ')}). Verify whether the primary evidence supports committing to this explanation or if a counterexample/open hypothesis rules it out.`,
          consumed: false,
        });
      }
      return;
    }
  }

  /**
   * Peeks at the latest unconsumed pending Thinker advisor request WITHOUT consuming it.
   */
  peekPendingAdvisorRequest(mainSessionId: string): ThinkerAdvisorRequest | undefined {
    const pending = this.pendingAdvisorRequests.get(mainSessionId);
    if (!pending || pending.consumed) return undefined;
    return pendingToRequest(pending);
  }

  /**
   * Returns and marks consumed the latest pending Thinker advisor request (`promote_level`,
   * `need_advisor: true`, or `belief_ledger` trigger) for `mainSessionId`, or `undefined` if none is pending.
   */
  consumePendingAdvisorRequest(mainSessionId: string): ThinkerAdvisorRequest | undefined {
    const pending = this.pendingAdvisorRequests.get(mainSessionId);
    if (!pending || pending.consumed) return undefined;
    this.pendingAdvisorRequests.set(mainSessionId, {
      ...pending,
      consumed: true,
    });
    return pendingToRequest(pending);
  }

  /**
   * Clears any queued Thinker advisor escalation (e.g. when Worker consults `advisor()`
   * directly in `dual` mode so a stale escalation does not double-fire).
   */
  clearPendingAdvisorRequest(mainSessionId: string): void {
    this.pendingAdvisorRequests.delete(mainSessionId);
  }

  clearSession(mainSessionId: string): void {
    this.cache.delete(mainSessionId);
    this.rawWorkerStreams.delete(mainSessionId);
    this.evidenceStores.delete(mainSessionId);
    this.pendingAdvisorRequests.delete(mainSessionId);
  }

  async load(mainSessionId: string): Promise<StructurerPersistedState | undefined> {
    const cached = this.cache.get(mainSessionId);
    if (cached) return cached;
    try {
      const raw = await readFile(this.statePath(mainSessionId), 'utf8');
      const parsed = JSON.parse(raw) as StructurerPersistedState;
      if (parsed && parsed.version === 1 && typeof parsed.structurerSessionId === 'string') {
        const sanitized: StructurerPersistedState = {
          ...parsed,
          messages: sanitizePersistedStructurerHistory(parsed.messages ?? []),
        };
        this.cache.set(mainSessionId, sanitized);
        return sanitized;
      }
      return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      log.warn('failed to read persisted structurer state; starting fresh', {
        mainSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  getCached(mainSessionId: string): StructurerPersistedState | undefined {
    return this.cache.get(mainSessionId);
  }

  async save(state: StructurerPersistedState): Promise<void> {
    await replaceFileAtomically(this.statePath(state.mainSessionId), JSON.stringify(state));
    this.cache.set(state.mainSessionId, state);
  }

  private emitUsageFromAssistant(params: {
    readonly mainSessionId: string;
    readonly structurerSessionId: string;
    readonly source?: 'thinker' | 'advisor';
    readonly label?: string;
    readonly phase: string;
    readonly model: Model<Api>;
    readonly assistant: AssistantMessage;
  }): void {
    if (!this.onUsage) return;
    const usage = params.assistant.usage;
    if (!usage) return;
    const inputTokens = readUsageCount(usage.input);
    const outputTokens = readUsageCount(usage.output);
    const reasoningTokens = readUsageCount(Reflect.get(usage as unknown as object, 'reasoning'));
    const cacheReadTokens = readUsageCount(usage.cacheRead);
    const cacheWriteTokens = readUsageCount(usage.cacheWrite);
    const explicitTotal = readUsageCount(usage.totalTokens);
    const totalTokens =
      explicitTotal > 0
        ? explicitTotal
        : inputTokens + outputTokens + reasoningTokens + cacheReadTokens + cacheWriteTokens;
    const costUsd = readUsageCost(usage);
    if (
      inputTokens +
        outputTokens +
        reasoningTokens +
        cacheReadTokens +
        cacheWriteTokens +
        totalTokens ===
        0 &&
      costUsd === 0
    ) {
      return;
    }
    const source = params.source ?? 'thinker';
    const label = params.label ?? (source === 'advisor' ? 'thinker_advisor' : 'thinker');
    try {
      this.onUsage({
        mainSessionId: params.mainSessionId,
        structurerSessionId: params.structurerSessionId,
        source,
        label,
        phase: params.phase,
        model: `${params.model.provider}/${params.model.id}`,
        inputTokens,
        outputTokens,
        reasoningTokens,
        cacheReadTokens,
        cacheWriteTokens,
        totalTokens,
        costUsd,
      });
    } catch {
      // Usage attribution is best-effort and never interrupts Thinker execution.
    }
  }

  private async resolveStructurerSessionId(
    existing: StructurerPersistedState | undefined,
    mainSessionId: string,
    workspaceDir: string | undefined,
    model: Model<Api>,
  ): Promise<string> {
    return (
      existing?.structurerSessionId ??
      (await this.sessionHost?.ensureHiddenChildSession({
        parentSessionId: mainSessionId,
        workspaceDir,
        modelId: `${model.provider}/${model.id}`,
      })) ??
      `mvs_struct_${randomUUID().replaceAll('-', '').slice(0, 24)}`
    );
  }

  private buildUnifiedCompanionTools(options?: {
    readonly includeBeliefLedger?: boolean;
    readonly includePromoteLevel?: boolean;
  }): readonly Tool[] {
    const patchSpec = options?.includeBeliefLedger
      ? UNIFIED_PATCH_WORK_STATE_LEDGER_SPEC
      : UNIFIED_PATCH_WORK_STATE_SPEC;
    const foldSpec = options?.includeBeliefLedger
      ? UNIFIED_FOLD_TURN_LEDGER_SPEC
      : UNIFIED_FOLD_TURN_SPEC;
    const tools: Tool[] = [
      {
        name: patchSpec.toolName,
        description: patchSpec.description,
        parameters: patchSpec.parameters,
      },
      {
        name: foldSpec.toolName,
        description: foldSpec.description,
        parameters: foldSpec.parameters,
      },
    ];
    if (options?.includePromoteLevel === true) {
      tools.push({
        name: UNIFIED_PROMOTE_LEVEL_SPEC.toolName,
        description: UNIFIED_PROMOTE_LEVEL_SPEC.description,
        parameters: UNIFIED_PROMOTE_LEVEL_SPEC.parameters,
      });
    }
    return tools;
  }

  private buildLegacyCompanionTools(topology: ContextRewriteTopology): readonly Tool[] {
    const spec = STRUCTURER_TOPOLOGY_SPECS[topology];
    return [
      {
        name: UPDATE_STAGE_PROGRESS_SPEC.toolName,
        description: UPDATE_STAGE_PROGRESS_SPEC.description,
        parameters: UPDATE_STAGE_PROGRESS_SPEC.parameters,
      },
      {
        name: spec.toolName,
        description: `Emit the structured working context (${spec.topology}).`,
        parameters: spec.parameters,
      },
    ];
  }

  private buildLegacyCompanionSystemPrompt(topology: ContextRewriteTopology): string {
    const spec = STRUCTURER_TOPOLOGY_SPECS[topology];
    return `${spec.systemPrompt}\n\n${UPDATE_STAGE_PROGRESS_SPEC.systemPrompt}`;
  }

  private collectVerbatimUserPrompts(
    mainSessionId: string,
    existing: StructurerPersistedState | undefined,
    originalPrompt: string | undefined,
    inputUserPrompts?: readonly string[],
  ): readonly string[] {
    const rawUserTexts: string[] = [];
    const rawStream = this.rawWorkerStreams.get(mainSessionId);
    if (rawStream) {
      for (const msg of rawStream.messages) {
        const text = extractUserTextFromAgentMessage(msg);
        if (text) rawUserTexts.push(text);
      }
    }
    const cleanedOriginal = stripLeadingRuntimeNotices(originalPrompt).trim();
    const cleanedInputPrompts = (inputUserPrompts ?? [])
      .map((p) => stripLeadingRuntimeNotices(p).trim())
      .filter((p) => p.length > 0);
    return mergeDistinctStrings(
      mergeDistinctStrings(existing?.userPrompts, rawUserTexts),
      [...cleanedInputPrompts, ...(cleanedOriginal ? [cleanedOriginal] : [])],
    );
  }

  /**
   * Executes a single structurer LLM turn with schema validation and up to
   * `MAX_SCHEMA_REPAIR_RETRIES` (2) self-repair turns.
   *
   * When `persistPairedToolCalls` is true (`unified_f3` default), real paired
   * `assistant(toolCall)` + `toolResult` messages are persisted into `nextMessages`
   * so subsequent turns never drift into raw JSON text imitation.
   */
  private async callStructurerWithSchemaRepair(params: {
    readonly mainSessionId: string;
    readonly structurerSessionId: string;
    readonly llm: StructurerLlmCallEnv;
    readonly systemPrompt: string;
    readonly initialMessages: readonly Message[];
    readonly tools: Tool[];
    readonly expectedToolName: string;
    readonly allowedToolNames?: readonly string[];
    readonly maxTokens: number;
    readonly effort: StructurerEffort;
    readonly persistPairedToolCalls: boolean;
    readonly requireBeliefLedger?: boolean;
  }): Promise<StructurerCallResult> {
    const callStream = params.llm.streamFn ?? streamSimple;
    const workingMessages: Message[] = [...params.initialMessages];
    const allowedTools =
      params.allowedToolNames && params.allowedToolNames.length > 0
        ? params.allowedToolNames
        : [params.expectedToolName];
    const allowedToolSet = new Set(allowedTools);
    const toolChoice =
      allowedTools.length === 1
        ? { type: 'tool', name: allowedTools[0]! }
        : { type: 'any' };
    const allowedListText = allowedTools.map((name) => `\`${name}\``).join(' or ');
    let totalInputTokens = 0;
    let totalOutputTokens = 0;

    for (let attempt = 0; attempt <= MAX_SCHEMA_REPAIR_RETRIES; attempt += 1) {
      const context: Context = {
        systemPrompt: params.systemPrompt,
        messages: workingMessages,
        tools: params.tools,
      };
      const streamOpts: SimpleStreamOptions = {
        apiKey: params.llm.apiKey,
        headers: params.llm.headers,
        maxTokens: params.maxTokens,
        reasoning: mapEffortToReasoning(params.effort),
        signal: params.llm.signal,
        onPayload: (payload, model) => {
          const patched =
            payload && typeof payload === 'object'
              ? {
                  ...(payload as Record<string, unknown>),
                  tool_choice: toolChoice,
                }
              : payload;
          return params.llm.auxiliaryPayloadTransform
            ? params.llm.auxiliaryPayloadTransform(patched, model)
            : patched;
        },
      };

      const normalized = normalizeContext(context);
      const stream = await callStream(params.llm.model, normalized, streamOpts);
      const assistant = await stream.result();
      const extracted = extractToolCallResult(assistant, allowedTools);
      const usagePhase =
        extracted && allowedToolSet.has(extracted.toolCall.name)
          ? extracted.toolCall.name
          : params.expectedToolName;
      this.emitUsageFromAssistant({
        mainSessionId: params.mainSessionId,
        structurerSessionId: params.structurerSessionId,
        phase: usagePhase,
        model: params.llm.model,
        assistant,
      });

      const turnInputTokens =
        (assistant.usage?.input ?? 0) +
        (assistant.usage?.cacheRead ?? 0) +
        (assistant.usage?.cacheWrite ?? 0);
      const turnOutputTokens = assistant.usage?.output ?? 0;
      totalInputTokens += turnInputTokens;
      totalOutputTokens += turnOutputTokens;

      if (allowedTools.length > 1 && extracted && !allowedToolSet.has(extracted.toolCall.name)) {
        const disallowedError = `Tool \`${extracted.toolCall.name}\` is not allowed on this pass. Call ${allowedListText} with valid JSON arguments.`;
        log.warn('context-structurer called disallowed tool; requesting self-repair', {
          calledToolName: extracted.toolCall.name,
          allowedTools,
          attempt: attempt + 1,
        });
        if (attempt < MAX_SCHEMA_REPAIR_RETRIES) {
          if (params.persistPairedToolCalls) {
            const [pairedAssistant, pairedErrorResult] = toPairedToolCallMessages({
              assistant,
              toolName: extracted.toolCall.name,
              toolCallId: extracted.toolCall.id,
              args: extracted.args,
              resultText: disallowedError,
              isError: true,
            });
            workingMessages.push(pairedAssistant, pairedErrorResult);
          } else {
            workingMessages.push(toDurableTextAssistantMessage(assistant, extracted.args), {
              role: 'user',
              content: disallowedError,
              timestamp: Date.now(),
            });
          }
          continue;
        }
        throw new Error(
          `context-structurer called disallowed tool ${extracted.toolCall.name} after ${MAX_SCHEMA_REPAIR_RETRIES + 1} attempts`,
        );
      }

      const targetToolName =
        extracted && allowedToolSet.has(extracted.toolCall.name)
          ? extracted.toolCall.name
          : params.expectedToolName;
      const rawParsed = extracted?.args ?? parseJsonFallback(assistant);
      if (!rawParsed) {
        if (params.llm.signal?.aborted || assistant.stopReason === 'aborted') {
          throw new Error('This operation was aborted');
        }
        if (attempt < MAX_SCHEMA_REPAIR_RETRIES) {
          log.warn('context-structurer missing tool payload; requesting self-repair', {
            toolName: targetToolName,
            attempt: attempt + 1,
            stopReason: assistant.stopReason,
          });
          workingMessages.push(
            toDurableTextAssistantMessage(assistant, {}),
            {
              role: 'user',
              content:
                `Your previous response did not produce a valid ${allowedListText} tool call payload ` +
                `(stopReason=${assistant.stopReason}). Call ${allowedListText} now with valid JSON arguments.`,
              timestamp: Date.now(),
            },
          );
          continue;
        }
        throw new Error(
          `context-structurer failed to produce ${targetToolName} payload (stopReason=${assistant.stopReason})`,
        );
      }

      const validation = validateAndNormalizeStructurerPayload(targetToolName, rawParsed, {
        ...(params.requireBeliefLedger ? { requireBeliefLedger: true } : {}),
      });
      if (validation.ok) {
        let nextMessages: Message[];
        if (params.persistPairedToolCalls) {
          const toolCallId =
            extracted?.toolCall.id || `tc_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
          const [pairedAssistant, pairedResult] = toPairedToolCallMessages({
            assistant,
            toolName: targetToolName,
            toolCallId,
            args: validation.value,
            resultText: JSON.stringify({ ok: true, tool: targetToolName }),
            isError: false,
          });
          nextMessages = [...workingMessages, pairedAssistant, pairedResult];
        } else {
          nextMessages = [
            ...workingMessages,
            toDurableTextAssistantMessage(assistant, validation.value),
          ];
        }
        return {
          assistant,
          calledToolName: targetToolName,
          parsed: validation.value,
          nextMessages,
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          lastTurnUsedTokens: turnInputTokens + turnOutputTokens,
          systemTokens: Math.max(0, Math.ceil(params.systemPrompt.length / 4)),
          toolsTokens: Math.max(0, Math.ceil(JSON.stringify(params.tools).length / 4)),
        };
      }

      log.warn('context-structurer schema validation failed; requesting self-repair', {
        toolName: targetToolName,
        attempt: attempt + 1,
        issuesCount: validation.issues.length,
        firstIssue: validation.issues[0]?.message,
      });

      if (attempt < MAX_SCHEMA_REPAIR_RETRIES) {
        if (params.persistPairedToolCalls && extracted) {
          const [pairedAssistant, pairedErrorResult] = toPairedToolCallMessages({
            assistant,
            toolName: extracted.toolCall.name || targetToolName,
            toolCallId: extracted.toolCall.id,
            args: rawParsed,
            resultText: validation.errorText,
            isError: true,
          });
          workingMessages.push(pairedAssistant, pairedErrorResult);
        } else {
          workingMessages.push(
            toDurableTextAssistantMessage(assistant, rawParsed),
            {
              role: 'user',
              content: validation.errorText,
              timestamp: Date.now(),
            },
          );
        }
        continue;
      }

      throw new Error(
        `context-structurer ${targetToolName} schema validation failed after ${MAX_SCHEMA_REPAIR_RETRIES + 1} attempts:\n${validation.errorText}`,
      );
    }

    throw new Error(`context-structurer exhausted schema repair retries for ${params.expectedToolName}`);
  }

  /**
   * Optional Thinker Advisor review (`thinker: M3.1 + M4-advisor`):
   * Audits Thinker's candidate stage plan or folded turn block against the raw Worker evidence.
   * - Replies `NO_CONCERNS` (or empty / error): returns original Thinker result with zero extra Thinker calls.
   * - Substantive critique: appends `<thinker-advisor-review>` to Thinker's history and executes
   *   exactly 1 refinement call via `callStructurerWithSchemaRepair`, preserving paired tool calls.
   */
  private async reviewThinkerOutputWithAdvisor(params: {
    readonly mainSessionId: string;
    readonly structurerSessionId: string;
    readonly reviewKind: 'stage_plan' | 'fold_turn';
    readonly thinkerLlm: StructurerLlmCallEnv;
    readonly thinkerAdvisorLlm: StructurerLlmCallEnv;
    readonly thinkerEffort: StructurerEffort;
    readonly advisorEffort: StructurerEffort;
    readonly systemPrompt: string;
    readonly tools: Tool[];
    readonly expectedToolName: string;
    readonly maxTokens: number;
    readonly persistPairedToolCalls: boolean;
    readonly requireBeliefLedger?: boolean;
    readonly originalPrompt: string;
    readonly userPrompts?: readonly string[];
    readonly rawEvidenceText?: string;
    readonly candidateResult: StructurerCallResult;
  }): Promise<StructurerCallResult> {
    if (params.thinkerAdvisorLlm.signal?.aborted) {
      return params.candidateResult;
    }

    const evidenceSections: string[] = [
      `## Review Target\n${
        params.reviewKind === 'stage_plan'
          ? `Stage plan (\`${params.expectedToolName}\`)`
          : `Folded turn working state (\`${params.expectedToolName}\`)`
      }`,
      `## User Request\n${params.originalPrompt}`,
    ];
    if (params.userPrompts && params.userPrompts.length > 1) {
      evidenceSections.push(
        `## All User Prompts\n${params.userPrompts.map((p, idx) => `${idx + 1}. ${p}`).join('\n')}`,
      );
    }
    if (params.rawEvidenceText && params.rawEvidenceText.trim().length > 0) {
      const clipped = clipTextForThinkerAdvisor(
        params.rawEvidenceText.trim(),
        params.thinkerAdvisorLlm.model.contextWindow || 200_000,
      );
      evidenceSections.push(`## Raw Worker Evidence\n${clipped}`);
    }
    evidenceSections.push(
      `## Candidate Thinker Output (\`${params.expectedToolName}\`)\n\`\`\`json\n${JSON.stringify(params.candidateResult.parsed, null, 2)}\n\`\`\``,
    );

    let advisorText = '';
    try {
      const callStream = params.thinkerAdvisorLlm.streamFn ?? streamSimple;
      const context: Context = {
        systemPrompt: THINKER_ADVISOR_SYSTEM_PROMPT,
        messages: [
          {
            role: 'user',
            content: evidenceSections.join('\n\n'),
            timestamp: Date.now(),
          },
        ],
        tools: [],
      };
      const streamOpts: SimpleStreamOptions = {
        apiKey: params.thinkerAdvisorLlm.apiKey,
        headers: params.thinkerAdvisorLlm.headers,
        maxTokens: THINKER_ADVISOR_MAX_TOKENS,
        reasoning: mapEffortToReasoning(params.advisorEffort),
        sessionId: `${params.mainSessionId}:thinker-advisor`,
        signal: params.thinkerAdvisorLlm.signal,
        ...(params.thinkerAdvisorLlm.auxiliaryPayloadTransform
          ? {
              onPayload: (payload, model) =>
                params.thinkerAdvisorLlm.auxiliaryPayloadTransform!(payload, model),
            }
          : {}),
      };
      const normalized = normalizeContext(context);
      const stream = await callStream(params.thinkerAdvisorLlm.model, normalized, streamOpts);
      const advisorAssistant = await stream.result();
      this.emitUsageFromAssistant({
        mainSessionId: params.mainSessionId,
        structurerSessionId: params.structurerSessionId,
        source: 'advisor',
        label: 'thinker_advisor',
        phase: `thinker_advisor:${params.reviewKind}`,
        model: params.thinkerAdvisorLlm.model,
        assistant: advisorAssistant,
      });
      if (advisorAssistant.stopReason === 'error' || advisorAssistant.stopReason === 'aborted') {
        log.warn('thinker-advisor returned non-terminal stopReason; keeping original Thinker output', {
          mainSessionId: params.mainSessionId,
          reviewKind: params.reviewKind,
          stopReason: advisorAssistant.stopReason,
        });
        return params.candidateResult;
      }
      advisorText = advisorAssistant.content
        .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
        .map((part) => part.text)
        .join('\n')
        .trim();
    } catch (error) {
      log.warn('thinker-advisor review failed; keeping original Thinker output', {
        mainSessionId: params.mainSessionId,
        reviewKind: params.reviewKind,
        error: error instanceof Error ? error.message : String(error),
      });
      return params.candidateResult;
    }

    if (isThinkerAdvisorNoConcerns(advisorText)) {
      return params.candidateResult;
    }

    const reviewUserMsg: Message = {
      role: 'user',
      content:
        `<thinker-advisor-review>\n${advisorText}\n</thinker-advisor-review>\n` +
        'Apply only the valid concrete corrections above and emit the updated payload.',
      timestamp: Date.now(),
    };
    const workingMessages: Message[] = [...params.candidateResult.nextMessages, reviewUserMsg];

    try {
      const refined = await this.callStructurerWithSchemaRepair({
        mainSessionId: params.mainSessionId,
        structurerSessionId: params.structurerSessionId,
        llm: params.thinkerLlm,
        systemPrompt: params.systemPrompt,
        initialMessages: workingMessages,
        tools: params.tools,
        expectedToolName: params.expectedToolName,
        maxTokens: params.maxTokens,
        effort: params.thinkerEffort,
        persistPairedToolCalls: params.persistPairedToolCalls,
        ...(params.requireBeliefLedger ? { requireBeliefLedger: true } : {}),
      });
      return {
        ...refined,
        inputTokens: params.candidateResult.inputTokens + refined.inputTokens,
        outputTokens: params.candidateResult.outputTokens + refined.outputTokens,
      };
    } catch (error) {
      log.warn('thinker refinement after advisor review failed; keeping original Thinker output', {
        mainSessionId: params.mainSessionId,
        reviewKind: params.reviewKind,
        error: error instanceof Error ? error.message : String(error),
      });
      return params.candidateResult;
    }
  }

  /**
   * Routes Thinker companion self-compaction through the universal `ContextCompressorRegistry`.
   * Trigger thresholds come from `evaluateAdaptiveCompressionTrigger` (honoring explicit
   * `selfRolloverRatio` overrides when provided, otherwise adaptive window thresholds).
   */
  private async maybeCompactThinkerHistory(params: {
    readonly mainSessionId: string;
    readonly structurerSessionId: string;
    readonly phase: string;
    readonly config: ContextStructurerConfig;
    readonly llm: StructurerLlmCallEnv;
    readonly effort: StructurerEffort;
    readonly history: readonly Message[];
    readonly projectedTokens: number;
    readonly contextWindowTokens: number;
    readonly originalPrompt: string;
    readonly userPrompts: readonly string[];
    readonly mode: ContextRewriteMode;
    readonly topology: ContextRewriteTopology;
    readonly flushCount: number;
    readonly blocks: readonly ContextRewriteBlock[];
    readonly turnBlocks?: readonly FoldedTurnBlock[];
    readonly subtasks?: readonly ContextRewriteSubtask[];
    readonly outOfScope?: readonly string[];
    readonly stageGuidance?: string;
    readonly verifiedFacts?: readonly string[];
    readonly openQuestions?: readonly string[];
    readonly doNotRepeat?: readonly string[];
    readonly continuationAck: string;
  }): Promise<{
    readonly history: Message[];
    readonly rolledOver: boolean;
    readonly strategyId: ThinkerCompressionStrategyId;
  }> {
    const thinkerStrategy: ThinkerCompressionStrategyId =
      params.config.thinkerCompaction ?? 'wire_verbatim';
    const compressor = this.compressorRegistry.resolveForRole<ThinkerSelfCompactionInput, Message>(
      'thinker',
      thinkerStrategy,
    );
    if (compressor.id === 'off' || params.history.length === 0) {
      return {
        history: [...params.history],
        rolledOver: false,
        strategyId: compressor.id === 'off' ? 'off' : thinkerStrategy,
      };
    }

    const hasCustomRatio =
      params.config.explicitSelfRolloverRatio !== undefined ||
      params.config.selfRolloverRatio !== CONTEXT_STRUCTURER_DEFAULTS.selfRolloverRatio;
    const triggerInput: ContextCompressionTriggerInput = {
      usedTokens: params.projectedTokens,
      contextWindowTokens: params.contextWindowTokens,
      ...(hasCustomRatio
        ? {
            backgroundRatio: Math.max(
              0.05,
              Math.min(params.config.selfRolloverRatio * 0.85, params.config.selfRolloverRatio - 0.05),
            ),
            blockingRatio: params.config.selfRolloverRatio,
          }
        : {}),
    };
    const evaluation = compressor.evaluate
      ? compressor.evaluate(triggerInput)
      : evaluateAdaptiveCompressionTrigger(triggerInput);

    if (evaluation.level !== 'blocking') {
      return {
        history: [...params.history],
        rolledOver: false,
        strategyId: thinkerStrategy,
      };
    }

    const result = await compressor.compress({
      role: 'thinker',
      mainSessionId: params.mainSessionId,
      structurerSessionId: params.structurerSessionId,
      llm: params.llm,
      effort: params.effort,
      history: params.history,
      originalPrompt: params.originalPrompt,
      userPrompts: params.userPrompts,
      contextWindowTokens: params.contextWindowTokens,
      tokensBefore: params.projectedTokens,
      mode: params.mode,
      topology: params.topology,
      flushCount: params.flushCount,
      blocks: params.blocks,
      turnBlocks: params.turnBlocks,
      subtasks: params.subtasks,
      outOfScope: params.outOfScope,
      stageGuidance: params.stageGuidance,
      verifiedFacts: params.verifiedFacts,
      openQuestions: params.openQuestions,
      doNotRepeat: params.doNotRepeat,
      continuationAck: params.continuationAck,
    });

    if (!result.changed || !result.messages || result.messages.length === 0) {
      return {
        history: [...params.history],
        rolledOver: false,
        strategyId: thinkerStrategy,
      };
    }

    log.info('context-structurer self-compaction completed', {
      mainSessionId: params.mainSessionId,
      structurerSessionId: params.structurerSessionId,
      phase: params.phase,
      strategyId: result.strategyId,
      projectedTokens: params.projectedTokens,
      tokensAfter: result.tokensAfter,
      contextWindowTokens: params.contextWindowTokens,
      ...(result.metadata ?? {}),
    });

    return {
      history: [...result.messages],
      rolledOver: true,
      strategyId: (result.strategyId === 'hybrid_rollover' || result.strategyId === 'off'
        ? result.strategyId
        : 'wire_verbatim') as ThinkerCompressionStrategyId,
    };
  }

  /**
   * Call #1 of the companion session (or follow-up user turn re-planning).
   * In `unified_f3` (default), uses ONE stable system prompt + `[patch_work_state, fold_turn]`
   * from Call 0 onward and persists real paired `assistant(toolCall)` + `toolResult` turns.
   */
  async bootstrapStagePlan(input: StructurerBootstrapInput): Promise<StructurerFlushResult> {
    const startedAt = Date.now();
    const contextWindowTokens = input.llm.model.contextWindow || 200_000;
    const protocol: StructurerToolProtocol = input.config.toolProtocol ?? 'unified_f3';
    const isUnified = protocol === 'unified_f3';
    const existing = await this.load(input.mainSessionId);
    const structurerSessionId = await this.resolveStructurerSessionId(
      existing,
      input.mainSessionId,
      input.workspaceDir,
      input.llm.model,
    );

    const isFollowUp = input.isFollowUp === true && Boolean(existing && existing.messages.length > 0);
    let historyMessages: Message[] = isFollowUp && existing ? [...existing.messages] : [];
    let rolloverCount = existing?.rolloverCount ?? 0;
    let rolledOver = false;

    const userPrompts = this.collectVerbatimUserPrompts(
      input.mainSessionId,
      existing,
      input.originalPrompt,
      input.userPrompts,
    );

    const userSections: string[] = [];
    if (isUnified && input.requireBeliefLedger === true) {
      userSections.push(formatBeliefLedgerEchoSection(existing?.beliefLedger));
    }
    if (input.priorDeltaText && input.priorDeltaText.trim().length > 0) {
      userSections.push(`## Prior Un-ingested Activity\n\n${input.priorDeltaText}`);
    }
    if (isFollowUp) {
      userSections.push(`## New User Follow-up Request\n\n${input.originalPrompt}`);
      if (input.currentTurnDeltaText && input.currentTurnDeltaText.trim().length > 0) {
        userSections.push(`## Initial Worker Activity\n\n${input.currentTurnDeltaText}`);
      }
      userSections.push(
        isUnified
          ? 'The user submitted a new follow-up request in this session. Call `patch_work_state` now: if the request genuinely warrants a plan, emit `mode: "patch"` with sequential stages (`progress_pct` in 5% increments, starting at 0), concise boolean child `steps` (`done: false`), and `out_of_scope` guardrails tailored to this request; if there is nothing meaningful to decompose, emit `mode: "noop"` with `stages: []` and `out_of_scope: []`.'
          : 'The user submitted a new follow-up request in this session. Call `init_stage_plan` now: if the request genuinely warrants a plan, emit sequential stages (`progress_pct` in 5% increments, starting at 0), concise boolean child `steps` (`done: false`), and `out_of_scope` guardrails tailored to this request; if there is nothing meaningful to decompose, return `stages: []` and `out_of_scope: []`.',
      );
    } else {
      userSections.push('## Initial User Request', input.originalPrompt);
      if (input.currentTurnDeltaText && input.currentTurnDeltaText.trim().length > 0) {
        userSections.push(`## Initial Worker Activity\n\n${input.currentTurnDeltaText}`);
      }
      userSections.push(
        isUnified
          ? 'Call `patch_work_state` now: if the request genuinely warrants a plan, emit `mode: "patch"` with top-level stages (`progress_pct` in 5% increments, starting at 0), concise boolean child `steps` (`done: false`), and `out_of_scope` guardrails; if there is nothing meaningful to decompose, emit `mode: "noop"` with `stages: []` and `out_of_scope: []`.'
          : 'Call `init_stage_plan` now: if the request genuinely warrants a plan, emit top-level stages (`progress_pct` in 5% increments, starting at 0), concise boolean child `steps` (`done: false`), and `out_of_scope` guardrails; if there is nothing meaningful to decompose, return `stages: []` and `out_of_scope: []`.',
      );
    }
    const userContent = userSections.join('\n\n');

    if (
      isFollowUp &&
      existing &&
      (existing.blocks.length > 0 || existing.subtasks.length > 0)
    ) {
      const projectedTokens =
        (existing.usedTokens ?? estimateMessageTokens(historyMessages)) +
        Math.ceil(userContent.length / 3.8);
      const compacted = await this.maybeCompactThinkerHistory({
        mainSessionId: input.mainSessionId,
        structurerSessionId,
        phase: isUnified ? 'patch_work_state:bootstrap' : 'init_stage_plan',
        config: input.config,
        llm: input.llm,
        effort: input.config.bootstrapEffort,
        history: historyMessages,
        projectedTokens,
        contextWindowTokens,
        originalPrompt: input.originalPrompt,
        userPrompts,
        mode: existing.mode,
        topology: existing.topology,
        flushCount: existing.flushCount,
        blocks: existing.blocks,
        turnBlocks: existing.turnBlocks,
        subtasks: existing.subtasks,
        outOfScope: existing.outOfScope,
        stageGuidance: existing.stageGuidance,
        verifiedFacts: existing.verifiedFacts,
        openQuestions: existing.openQuestions,
        doNotRepeat: existing.doNotRepeat,
        continuationAck: 'Understood. Continuing session planning from this checkpoint.',
      });
      if (compacted.rolledOver) {
        historyMessages = compacted.history;
        rolloverCount += 1;
        rolledOver = true;
      }
    }

    const userMsg: Message = {
      role: 'user',
      content: userContent,
      timestamp: Date.now(),
    };
    const messagesForCall = [...historyMessages, userMsg];

    const includeBeliefLedger = isUnified && input.requireBeliefLedger === true;
    const includePromoteLevel = isUnified && input.allowAdvisorEscalation === true;
    const tools: Tool[] = isUnified
      ? [...this.buildUnifiedCompanionTools({ includeBeliefLedger, includePromoteLevel })]
      : [
          {
            name: INIT_STAGE_PLAN_SPEC.toolName,
            description: INIT_STAGE_PLAN_SPEC.description,
            parameters: INIT_STAGE_PLAN_SPEC.parameters,
          },
        ];

    const bootstrapSystemPrompt = isUnified
      ? buildUnifiedCompanionSystemPrompt({ includeBeliefLedger, includePromoteLevel })
      : INIT_STAGE_PLAN_SPEC.systemPrompt;
    const bootstrapExpectedToolName = isUnified
      ? UNIFIED_PATCH_WORK_STATE_SPEC.toolName
      : INIT_STAGE_PLAN_SPEC.toolName;
    const bootstrapMaxTokens = isUnified ? UNIFIED_PATCH_MAX_TOKENS : LEGACY_STAGE_MAX_TOKENS;

    let callResult = await this.callStructurerWithSchemaRepair({
      mainSessionId: input.mainSessionId,
      structurerSessionId,
      llm: input.llm,
      systemPrompt: bootstrapSystemPrompt,
      initialMessages: messagesForCall,
      tools,
      expectedToolName: bootstrapExpectedToolName,
      maxTokens: bootstrapMaxTokens,
      effort: input.config.bootstrapEffort,
      persistPairedToolCalls: isUnified,
      ...(isUnified && input.requireBeliefLedger ? { requireBeliefLedger: true } : {}),
    });

    const initialIsNoopEmptyPlan =
      isUnified &&
      callResult.parsed.mode === 'noop' &&
      !Array.isArray(callResult.parsed.stages);
    const initialSubtasks = initialIsNoopEmptyPlan
      ? ([] as readonly ContextRewriteSubtask[])
      : extractStagesFromPlanOutput(callResult.parsed).subtasks;

    if (initialSubtasks.length > 0 && input.thinkerAdvisorLlm) {
      const rawEvidenceParts: string[] = [];
      if (input.priorDeltaText?.trim()) {
        rawEvidenceParts.push(`### Prior Un-ingested Activity\n${input.priorDeltaText.trim()}`);
      }
      if (input.currentTurnDeltaText?.trim()) {
        rawEvidenceParts.push(`### Initial Worker Activity\n${input.currentTurnDeltaText.trim()}`);
      }
      callResult = await this.reviewThinkerOutputWithAdvisor({
        mainSessionId: input.mainSessionId,
        structurerSessionId,
        reviewKind: 'stage_plan',
        thinkerLlm: input.llm,
        thinkerAdvisorLlm: input.thinkerAdvisorLlm,
        thinkerEffort: input.config.bootstrapEffort,
        advisorEffort: input.config.thinkerAdvisorEffort,
        systemPrompt: bootstrapSystemPrompt,
        tools,
        expectedToolName: bootstrapExpectedToolName,
        maxTokens: bootstrapMaxTokens,
        persistPairedToolCalls: isUnified,
        ...(includeBeliefLedger ? { requireBeliefLedger: true } : {}),
        originalPrompt: input.originalPrompt,
        userPrompts,
        ...(rawEvidenceParts.length > 0 ? { rawEvidenceText: rawEvidenceParts.join('\n\n') } : {}),
        candidateResult: callResult,
      });
    }

    const {
      parsed,
      nextMessages: nextHistory,
      inputTokens,
      outputTokens,
      lastTurnUsedTokens,
      systemTokens,
      toolsTokens,
    } = callResult;

    const isNoopEmptyPlan =
      isUnified && parsed.mode === 'noop' && !Array.isArray(parsed.stages);
    const { subtasks, outOfScope, stageGuidance } = isNoopEmptyPlan
      ? { subtasks: [] as readonly ContextRewriteSubtask[], outOfScope: [] as readonly string[], stageGuidance: undefined }
      : extractStagesFromPlanOutput(parsed);
    const verifiedFacts = mergeDistinctStrings(
      existing?.verifiedFacts,
      asNonEmptyStrings(parsed.verified_facts),
    );
    const openQuestions = Array.isArray(parsed.open_questions)
      ? asNonEmptyStrings(parsed.open_questions)
      : existing?.openQuestions;
    const doNotRepeat = mergeDistinctStrings(
      existing?.doNotRepeat,
      asNonEmptyStrings(parsed.do_not_repeat),
    );
    const nextBeliefLedger = extractBeliefLedger(parsed) ?? existing?.beliefLedger;
    const usedTokens =
      lastTurnUsedTokens > 0 ? lastTurnUsedTokens : estimateMessageTokens(nextHistory);

    const nextState: StructurerPersistedState = {
      version: 1,
      mainSessionId: input.mainSessionId,
      structurerSessionId,
      mode: input.config.mode,
      topology: input.config.topology,
      toolProtocol: protocol,
      thinkerCompactionStrategy: input.config.thinkerCompaction ?? 'wire_verbatim',
      messages: nextHistory,
      lastIngestedMessageCount:
        input.snapshotMessageCount ?? existing?.lastIngestedMessageCount ?? 0,
      lastIngestedEntryId:
        input.snapshotEntryId ?? input.firstUserEntryId ?? existing?.lastIngestedEntryId ?? null,
      lastRewrittenEntryId: existing?.lastRewrittenEntryId ?? null,
      lastPlannedUserEntryId: input.firstUserEntryId ?? existing?.lastPlannedUserEntryId ?? null,
      plannedUserMessageCount: input.userMessageCount ?? existing?.plannedUserMessageCount ?? 1,
      lastPlannedUserPromptHash: hashNormalizedPrompt(input.originalPrompt),
      stagePlanInitialized: true,
      outOfScope: subtasks.length > 0 ? outOfScope : [],
      ...(stageGuidance ? { stageGuidance } : {}),
      ...(verifiedFacts.length > 0 ? { verifiedFacts } : {}),
      ...(openQuestions && openQuestions.length > 0 ? { openQuestions } : {}),
      ...(doNotRepeat.length > 0 ? { doNotRepeat } : {}),
      ...(nextBeliefLedger ? { beliefLedger: nextBeliefLedger } : {}),
      ...(userPrompts.length > 0 ? { userPrompts } : {}),
      ...(existing?.turnBlocks && existing.turnBlocks.length > 0
        ? { turnBlocks: existing.turnBlocks }
        : {}),
      blocks: existing?.blocks ?? [],
      subtasks,
      mustKeepSteps: existing?.mustKeepSteps ?? [],
      flushCount: existing?.flushCount ?? 0,
      shelfBlocksSinceMerge: existing?.shelfBlocksSinceMerge ?? 0,
      rolloverCount,
      usedTokens,
      systemTokens,
      toolsTokens,
      contextWindowTokens,
      modelId: input.llm.model.id,
      effort: input.config.bootstrapEffort,
      updatedAtMs: Date.now(),
    };

    await this.save(nextState);
    if (input.requireBeliefLedger) {
      this.evaluateAndQueueBeliefLedgerTrigger({
        mainSessionId: input.mainSessionId,
        priorLedger: existing?.beliefLedger,
        nextLedger: nextBeliefLedger,
        flushCount: nextState.flushCount,
        enableCommitTrigger: input.enableLedgerCommitTrigger !== false,
      });
    } else {
      this.recordPendingAdvisorRequestFromParsed(input.mainSessionId, parsed, nextState.flushCount);
    }
    return {
      state: nextState,
      parsed,
      latencyMs: Date.now() - startedAt,
      inputTokens,
      outputTokens,
      rolledOver,
    };
  }

  /**
   * Lightweight progress-tracking pass: updates 5%-step stage progress, boolean leaf
   * checkboxes, verified facts, open questions, do_not_repeat, and optional stage guidance.
   */
  async updateStageProgress(input: StructurerStageUpdateInput): Promise<StructurerFlushResult> {
    const startedAt = Date.now();
    const contextWindowTokens = input.llm.model.contextWindow || 200_000;
    const protocol: StructurerToolProtocol = input.config.toolProtocol ?? 'unified_f3';
    const isUnified = protocol === 'unified_f3';
    const existing = await this.load(input.mainSessionId);
    const structurerSessionId = await this.resolveStructurerSessionId(
      existing,
      input.mainSessionId,
      input.workspaceDir,
      input.llm.model,
    );
    let historyMessages: Message[] = existing ? [...existing.messages] : [];
    let rolloverCount = existing?.rolloverCount ?? 0;
    let rolledOver = false;

    const userPrompts = this.collectVerbatimUserPrompts(
      input.mainSessionId,
      existing,
      input.originalPrompt,
      input.userPrompts,
    );

    if (
      existing &&
      historyMessages.length > 0 &&
      (existing.blocks.length > 0 || existing.subtasks.length > 0)
    ) {
      const projectedTokens =
        (existing.usedTokens ?? estimateMessageTokens(historyMessages)) +
        Math.ceil(input.deltaText.length / 3.8);
      const compacted = await this.maybeCompactThinkerHistory({
        mainSessionId: input.mainSessionId,
        structurerSessionId,
        phase: isUnified ? 'patch_work_state:update' : 'update_stage_progress',
        config: input.config,
        llm: input.llm,
        effort: input.config.helperEffort,
        history: historyMessages,
        projectedTokens,
        contextWindowTokens,
        originalPrompt: input.originalPrompt,
        userPrompts,
        mode: existing.mode,
        topology: existing.topology,
        flushCount: existing.flushCount,
        blocks: existing.blocks,
        turnBlocks: existing.turnBlocks,
        subtasks: existing.subtasks,
        outOfScope: existing.outOfScope,
        stageGuidance: existing.stageGuidance,
        verifiedFacts: existing.verifiedFacts,
        openQuestions: existing.openQuestions,
        doNotRepeat: existing.doNotRepeat,
        continuationAck: 'Understood. Continuing stage tracking from this checkpoint.',
      });
      if (compacted.rolledOver) {
        historyMessages = compacted.history;
        rolloverCount += 1;
        rolledOver = true;
      }
    }

    const includeBeliefLedger = isUnified && input.requireBeliefLedger === true;
    const includePromoteLevel = isUnified && input.allowAdvisorEscalation === true;
    const tools: Tool[] = isUnified
      ? [...this.buildUnifiedCompanionTools({ includeBeliefLedger, includePromoteLevel })]
      : [...this.buildLegacyCompanionTools(input.config.topology)];
    const canPromoteLevel =
      isUnified && !input.isTurnEnd && input.allowAdvisorEscalation === true;
    const allowedToolNames = canPromoteLevel
      ? [UNIFIED_PATCH_WORK_STATE_SPEC.toolName, UNIFIED_PROMOTE_LEVEL_SPEC.toolName]
      : [
          isUnified
            ? UNIFIED_PATCH_WORK_STATE_SPEC.toolName
            : UPDATE_STAGE_PROGRESS_SPEC.toolName,
        ];

    const deltaMsg: Message = {
      role: 'user',
      content: [
        ...(isUnified && input.requireBeliefLedger
          ? [formatBeliefLedgerEchoSection(existing?.beliefLedger)]
          : []),
        `## Worker Activity Stream (${input.deltaStepRange[0]}..${input.deltaStepRange[1]})`,
        input.isTurnEnd
          ? isUnified
            ? 'The Worker just finished its turn. Evaluate the complete activity and final response below and call `patch_work_state` (`mode: "patch"`) to mark all completed stages (`100%`, `status: "done"`), child `done` flags, and verified facts accurately.'
            : 'The Worker just finished its turn. Evaluate the complete activity and final response below and call `update_stage_progress` to mark all completed stages (`100%`, `status: "done"`) and child `done` flags accurately.'
          : canPromoteLevel
            ? 'Choose `patch_work_state` (`mode: "patch"` or `"noop"` if unchanged) for normal stage progress, verified facts, open questions, do_not_repeat, and optional `stage_transition` — OR choose `promote_level` to escalate to the Senior Advisor ONLY for a high-stakes `stage_gate` (e.g. Diagnosis -> Code Edit or complex verification), `dead_end`, or `contradiction` (NEVER for routine read-only exploration).'
            : isUnified
              ? 'Update stage progress (`progress_pct` in 5% steps), boolean child `done` flags, verified facts, open questions, do_not_repeat, and optional `stage_transition` via `patch_work_state` (`mode: "patch"` or `"noop"` if unchanged).'
              : 'Update stage progress (`progress_pct` in 5% steps), boolean child `done` flags, and optional `stage_transition` nudge via `update_stage_progress`.',
        input.deltaText,
      ].join('\n\n'),
      timestamp: Date.now(),
    };
    const messagesForCall = [...historyMessages, deltaMsg];

    const callResult = await this.callStructurerWithSchemaRepair({
      mainSessionId: input.mainSessionId,
      structurerSessionId,
      llm: input.llm,
      systemPrompt: isUnified
        ? buildUnifiedCompanionSystemPrompt({ includeBeliefLedger, includePromoteLevel })
        : this.buildLegacyCompanionSystemPrompt(input.config.topology),
      initialMessages: messagesForCall,
      tools,
      expectedToolName: isUnified
        ? UNIFIED_PATCH_WORK_STATE_SPEC.toolName
        : UPDATE_STAGE_PROGRESS_SPEC.toolName,
      allowedToolNames,
      maxTokens: isUnified ? UNIFIED_PATCH_MAX_TOKENS : LEGACY_STAGE_MAX_TOKENS,
      effort: input.config.helperEffort,
      persistPairedToolCalls: isUnified,
      ...(isUnified && input.requireBeliefLedger ? { requireBeliefLedger: true } : {}),
    });
    const {
      calledToolName,
      parsed,
      nextMessages: nextHistory,
      inputTokens,
      outputTokens,
      lastTurnUsedTokens,
      systemTokens,
      toolsTokens,
    } = callResult;

    const { subtasks, outOfScope, stageGuidance } = extractStagesFromPlanOutput(parsed);
    const verifiedFacts = mergeDistinctStrings(
      existing?.verifiedFacts,
      asNonEmptyStrings(parsed.verified_facts),
    );
    const openQuestions = Array.isArray(parsed.open_questions)
      ? asNonEmptyStrings(parsed.open_questions)
      : existing?.openQuestions;
    const doNotRepeat = mergeDistinctStrings(
      existing?.doNotRepeat,
      asNonEmptyStrings(parsed.do_not_repeat),
    );
    const nextBeliefLedger = extractBeliefLedger(parsed) ?? existing?.beliefLedger;
    const usedTokens =
      lastTurnUsedTokens > 0 ? lastTurnUsedTokens : estimateMessageTokens(nextHistory);

    const nextState: StructurerPersistedState = {
      version: 1,
      mainSessionId: input.mainSessionId,
      structurerSessionId,
      mode: input.config.mode,
      topology: input.config.topology,
      toolProtocol: protocol,
      thinkerCompactionStrategy: input.config.thinkerCompaction ?? 'wire_verbatim',
      messages: nextHistory,
      lastIngestedMessageCount: input.snapshotMessageCount,
      lastIngestedEntryId: input.snapshotEntryId,
      lastRewrittenEntryId: existing?.lastRewrittenEntryId ?? null,
      lastPlannedUserEntryId: existing?.lastPlannedUserEntryId ?? null,
      ...(existing?.plannedUserMessageCount !== undefined
        ? { plannedUserMessageCount: existing.plannedUserMessageCount }
        : {}),
      ...(existing?.lastPlannedUserPromptHash !== undefined
        ? { lastPlannedUserPromptHash: existing.lastPlannedUserPromptHash }
        : {}),
      stagePlanInitialized: true,
      outOfScope: outOfScope.length > 0 ? outOfScope : existing?.outOfScope,
      ...(stageGuidance ? { stageGuidance } : {}),
      ...(verifiedFacts.length > 0 ? { verifiedFacts } : {}),
      ...(openQuestions && openQuestions.length > 0 ? { openQuestions } : {}),
      ...(doNotRepeat.length > 0 ? { doNotRepeat } : {}),
      ...(nextBeliefLedger ? { beliefLedger: nextBeliefLedger } : {}),
      ...(userPrompts.length > 0 ? { userPrompts } : {}),
      ...(existing?.turnBlocks && existing.turnBlocks.length > 0
        ? { turnBlocks: existing.turnBlocks }
        : {}),
      blocks: existing?.blocks ?? [],
      subtasks: Array.isArray(parsed.stages) ? subtasks : (existing?.subtasks ?? []),
      mustKeepSteps: existing?.mustKeepSteps ?? [],
      flushCount: existing?.flushCount ?? 0,
      shelfBlocksSinceMerge: existing?.shelfBlocksSinceMerge ?? 0,
      rolloverCount,
      usedTokens,
      systemTokens,
      toolsTokens,
      contextWindowTokens,
      modelId: input.llm.model.id,
      effort: input.config.helperEffort,
      updatedAtMs: Date.now(),
    };

    await this.save(nextState);
    if (calledToolName === UNIFIED_PROMOTE_LEVEL_SPEC.toolName) {
      this.recordPendingAdvisorRequestFromPromoteLevel(
        input.mainSessionId,
        parsed,
        nextState.flushCount,
      );
    } else if (input.requireBeliefLedger) {
      this.evaluateAndQueueBeliefLedgerTrigger({
        mainSessionId: input.mainSessionId,
        priorLedger: existing?.beliefLedger,
        nextLedger: nextBeliefLedger,
        flushCount: nextState.flushCount,
        enableCommitTrigger: input.enableLedgerCommitTrigger !== false,
      });
    } else {
      this.recordPendingAdvisorRequestFromParsed(input.mainSessionId, parsed, nextState.flushCount);
    }
    return {
      state: nextState,
      parsed,
      latencyMs: Date.now() - startedAt,
      inputTokens,
      outputTokens,
      rolledOver,
    };
  }

  /**
   * Feeds a new raw delta from the main session into the durable hidden child session
   * and returns the updated structured representation (supporting `unified_f3` `fold_turn`
   * per-turn blocks, legacy 5-topology outputs, living/shelf/tree_fold modes, and universal
   * Thinker self-compaction through `ContextCompressorRegistry`).
   */
  async flushDelta(input: StructurerFlushInput): Promise<StructurerFlushResult> {
    const startedAt = Date.now();
    const protocol: StructurerToolProtocol = input.config.toolProtocol ?? 'unified_f3';
    const isUnified = protocol === 'unified_f3';
    const spec = STRUCTURER_TOPOLOGY_SPECS[input.config.topology];
    const contextWindowTokens = input.llm.model.contextWindow || 200_000;

    const existing = await this.load(input.mainSessionId);
    const structurerSessionId = await this.resolveStructurerSessionId(
      existing,
      input.mainSessionId,
      input.workspaceDir,
      input.llm.model,
    );

    let historyMessages: Message[] = existing ? [...existing.messages] : [];
    let rolloverCount = existing?.rolloverCount ?? 0;
    let rolledOver = false;

    const userPrompts = this.collectVerbatimUserPrompts(
      input.mainSessionId,
      existing,
      input.originalPrompt,
      input.userPrompts,
    );

    // Pre-flush self-compaction via the universal ContextCompressorRegistry.
    if (existing && (existing.blocks.length > 0 || (existing.turnBlocks?.length ?? 0) > 0)) {
      const projectedTokens =
        (existing.usedTokens ?? estimateMessageTokens(historyMessages)) +
        Math.ceil(input.deltaText.length / 3.8);
      const compacted = await this.maybeCompactThinkerHistory({
        mainSessionId: input.mainSessionId,
        structurerSessionId,
        phase: 'pre_flush',
        config: input.config,
        llm: input.llm,
        effort: input.config.helperEffort,
        history: historyMessages,
        projectedTokens,
        contextWindowTokens,
        originalPrompt: input.originalPrompt,
        userPrompts,
        mode: existing.mode,
        topology: existing.topology,
        flushCount: existing.flushCount,
        blocks: existing.blocks,
        turnBlocks: existing.turnBlocks,
        subtasks: existing.subtasks,
        outOfScope: existing.outOfScope,
        stageGuidance: existing.stageGuidance,
        verifiedFacts: existing.verifiedFacts,
        openQuestions: existing.openQuestions,
        doNotRepeat: existing.doNotRepeat,
        continuationAck: 'Understood. Continuing incremental context structuring from this checkpoint.',
      });
      if (compacted.rolledOver) {
        historyMessages = compacted.history;
        rolloverCount += 1;
        rolledOver = true;
      }
    }

    const includeBeliefLedger = isUnified && input.requireBeliefLedger === true;
    const includePromoteLevel = isUnified && input.allowAdvisorEscalation === true;
    const tools: Tool[] = isUnified
      ? [...this.buildUnifiedCompanionTools({ includeBeliefLedger, includePromoteLevel })]
      : [...this.buildLegacyCompanionTools(input.config.topology)];
    const companionSystemPrompt = isUnified
      ? buildUnifiedCompanionSystemPrompt({ includeBeliefLedger, includePromoteLevel })
      : this.buildLegacyCompanionSystemPrompt(input.config.topology);
    const expectedToolName = isUnified ? UNIFIED_FOLD_TURN_SPEC.toolName : spec.toolName;
    const maxTokens = isUnified ? UNIFIED_FOLD_MAX_TOKENS : LEGACY_FLUSH_MAX_TOKENS;

    const invokeStructurerTurn = (messagesForCall: Message[], requireLedgerForTurn = false) =>
      this.callStructurerWithSchemaRepair({
        mainSessionId: input.mainSessionId,
        structurerSessionId,
        llm: input.llm,
        systemPrompt: companionSystemPrompt,
        initialMessages: messagesForCall,
        tools,
        expectedToolName,
        maxTokens,
        effort: input.config.helperEffort,
        persistPairedToolCalls: isUnified,
        ...(requireLedgerForTurn ? { requireBeliefLedger: true } : {}),
      });

    const effectiveTurnIndex = Math.max(
      1,
      Math.floor(input.turnIndex ?? existing?.plannedUserMessageCount ?? 1),
    );

    // Hierarchical binary/pyramid tree fold (`tree_fold` mode):
    let carriedBlocks: readonly ContextRewriteBlock[] = existing?.blocks ?? [];
    let foldInputTokens = 0;
    let foldOutputTokens = 0;
    if (
      input.config.mode === 'tree_fold' &&
      carriedBlocks.length >= 2 &&
      (carriedBlocks[carriedBlocks.length - 1]!.level ?? 0) === 0 &&
      (carriedBlocks[carriedBlocks.length - 2]!.level ?? 0) === 0
    ) {
      const maxExistingLevel = carriedBlocks.reduce((m, b) => Math.max(m, b.level ?? 0), 0);
      const nextLevel = maxExistingLevel + 1;
      const firstRangeStart = carriedBlocks[0]?.stepRange?.[0] ?? 'S01';
      const lastRangeEnd = carriedBlocks[carriedBlocks.length - 1]?.stepRange?.[1] ?? 'S??';
      const foldSummaryLabel = `L${nextLevel} rollup of ${carriedBlocks.map((b) => b.id).join(' + ')}`;
      const foldPromptText = [
        `## Tree Fold Request (${foldSummaryLabel})`,
        `## Mode\n${buildStructurerModeInstruction('tree_fold', true, foldSummaryLabel)}`,
        ...(isUnified
          ? [
              `REQUIRED TOOL: \`fold_turn\` (do NOT emit \`patch_work_state\` arguments). Call \`fold_turn\` with \`turn_index: ${effectiveTurnIndex}\` to fold these sibling blocks.`,
            ]
          : []),
        '## Blocks to Fold into ONE Parent Summary Node',
        ...carriedBlocks.map(
          (b) => `### ${b.id} (L${b.level ?? 0}${b.title ? ` — ${b.title}` : ''})\n${b.content}`,
        ),
      ].join('\n\n');
      const foldRes = await invokeStructurerTurn([
        ...historyMessages,
        { role: 'user', content: foldPromptText, timestamp: Date.now() },
      ]);
      historyMessages = foldRes.nextMessages;
      foldInputTokens += foldRes.inputTokens;
      foldOutputTokens += foldRes.outputTokens;
      const foldedBlock: ContextRewriteBlock = {
        id: `fold-L${nextLevel}-${existing?.flushCount ?? carriedBlocks.length}`,
        title: `Tree Summary L${nextLevel} (${firstRangeStart}..${lastRangeEnd})`,
        content: JSON.stringify(foldRes.parsed, null, 2),
        stepRange: [firstRangeStart, lastRangeEnd],
        level: nextLevel,
      };
      carriedBlocks = [foldedBlock];
    }

    const isShelfMerge =
      input.config.mode === 'shelf' &&
      (existing?.shelfBlocksSinceMerge ?? 0) + 1 >= input.config.shelfMergeEvery;
    const modeInstruction = buildStructurerModeInstruction(input.config.mode, isShelfMerge);

    const turnEndNote = input.isTurnEnd
      ? 'The Worker just finished its turn. Incorporate the complete final response and all completed work into the structured working state, marking all finished stages/epics as `done` (`100%`).'
      : undefined;
    const unifiedFoldHint = isUnified
      ? [
          `REQUIRED TOOL: \`fold_turn\` (do NOT emit \`patch_work_state\` arguments). Call \`fold_turn\` now with \`turn_index: ${effectiveTurnIndex}\`, preserving exact file paths, symbols, line numbers, verified_facts, edits_applied, decisions_and_constraints, do_not_repeat, open_next, and must_keep_steps.`,
          ...(input.allowAdvisorEscalation === true
            ? [
                'You may set `need_advisor: true` with a concise `advisor_question` ONLY if Worker is stuck without progress or at a critical stage gate.',
              ]
            : []),
        ].join(' ')
      : undefined;
    const userTurnText =
      historyMessages.length === 0
        ? [
            ...(isUnified && input.requireBeliefLedger
              ? [formatBeliefLedgerEchoSection(existing?.beliefLedger)]
              : []),
            `## Original User Task\n${input.originalPrompt}`,
            `## Mode\n${modeInstruction}`,
            ...(unifiedFoldHint ? [unifiedFoldHint] : []),
            ...(turnEndNote ? [turnEndNote] : []),
            `## Full Raw Session Stream (${input.deltaStepRange[0]}..${input.deltaStepRange[1]})\n\n${input.deltaText}`,
          ].join('\n\n')
        : [
            ...(isUnified && input.requireBeliefLedger
              ? [formatBeliefLedgerEchoSection(existing?.beliefLedger)]
              : []),
            `## Incremental Delta (${input.deltaStepRange[0]}..${input.deltaStepRange[1]})`,
            `## Mode\n${modeInstruction}`,
            ...(unifiedFoldHint ? [unifiedFoldHint] : []),
            ...(turnEndNote ? [turnEndNote] : []),
            input.deltaText,
          ].join('\n\n');

    const deltaMessage: Message = {
      role: 'user',
      content: userTurnText,
      timestamp: Date.now(),
    };
    let leafRes = await invokeStructurerTurn(
      [...historyMessages, deltaMessage],
      isUnified && input.requireBeliefLedger === true,
    );
    if (input.thinkerAdvisorLlm) {
      leafRes = await this.reviewThinkerOutputWithAdvisor({
        mainSessionId: input.mainSessionId,
        structurerSessionId,
        reviewKind: 'fold_turn',
        thinkerLlm: input.llm,
        thinkerAdvisorLlm: input.thinkerAdvisorLlm,
        thinkerEffort: input.config.helperEffort,
        advisorEffort: input.config.thinkerAdvisorEffort,
        systemPrompt: companionSystemPrompt,
        tools,
        expectedToolName,
        maxTokens,
        persistPairedToolCalls: isUnified,
        ...(includeBeliefLedger ? { requireBeliefLedger: true } : {}),
        originalPrompt: input.originalPrompt,
        userPrompts,
        rawEvidenceText: `### Raw Worker Delta (${input.deltaStepRange[0]}..${input.deltaStepRange[1]})\n${input.deltaText}`,
        candidateResult: leafRes,
      });
    }
    const { parsed, nextMessages: nextHistory } = leafRes;

    const flushCount = (existing?.flushCount ?? 0) + 1;
    const serializedContent = JSON.stringify(parsed, null, 2);
    const newBlockId =
      input.config.mode === 'living'
        ? isUnified
          ? `turn-${effectiveTurnIndex}`
          : `live-${flushCount}`
        : input.config.mode === 'tree_fold'
          ? `leaf-${flushCount}`
          : `shelf-${flushCount}`;

    const foldedTurnBlock = isUnified
      ? extractFoldedTurnBlockFromParsed(parsed, effectiveTurnIndex, input.deltaStepRange, newBlockId)
      : undefined;
    const nextTurnBlocks = foldedTurnBlock
      ? upsertFoldedTurnBlock(existing?.turnBlocks, foldedTurnBlock)
      : existing?.turnBlocks;

    const newBlock: ContextRewriteBlock = {
      id: newBlockId,
      title: isUnified && foldedTurnBlock
        ? input.config.mode === 'tree_fold'
          ? `Leaf L0 #${flushCount} — Turn ${foldedTurnBlock.turnIndex}: ${foldedTurnBlock.title}`
          : `Turn ${foldedTurnBlock.turnIndex} — ${foldedTurnBlock.title}`
        : input.config.mode === 'living'
          ? `Living Context (${spec.topology}, flush #${flushCount})`
          : input.config.mode === 'tree_fold'
            ? `Leaf L0 #${flushCount} (${input.deltaStepRange[0]}..${input.deltaStepRange[1]})`
            : isShelfMerge
              ? `Consolidated Shelf (${spec.topology}, up to ${input.deltaStepRange[1]})`
              : `Block #${flushCount} (${input.deltaStepRange[0]}..${input.deltaStepRange[1]})`,
      content: serializedContent,
      stepRange: input.deltaStepRange,
      ...(input.config.mode === 'tree_fold' ? { level: 0 } : {}),
    };

    let nextBlocks: readonly ContextRewriteBlock[];
    let nextShelfCount: number;
    if (input.config.mode === 'living') {
      if (isUnified && nextTurnBlocks && nextTurnBlocks.length > 0) {
        nextBlocks = nextTurnBlocks.map((tb) => ({
          id: tb.blockId,
          title: `Turn ${tb.turnIndex} — ${tb.title}`,
          content: tb.content,
          ...(tb.stepRange ? { stepRange: tb.stepRange } : {}),
        }));
      } else {
        nextBlocks = [newBlock];
      }
      nextShelfCount = 0;
    } else if (isShelfMerge) {
      nextBlocks = [newBlock];
      nextShelfCount = 0;
    } else if (input.config.mode === 'tree_fold') {
      nextBlocks = [...carriedBlocks, newBlock];
      nextShelfCount = 0;
    } else {
      nextBlocks = [...(existing?.blocks ?? []), newBlock];
      nextShelfCount = (existing?.shelfBlocksSinceMerge ?? 0) + 1;
    }

    const extractedSubtasks = isUnified
      ? Array.isArray(parsed.stages)
        ? extractStagesFromPlanOutput(parsed).subtasks
        : []
      : extractSubtasksFromStructuredOutput(input.config.topology, parsed);
    const subtasks =
      extractedSubtasks.length > 0 ? extractedSubtasks : (existing?.subtasks ?? []);
    const mustKeepSteps = extractMustKeepSteps(parsed).slice(0, input.config.maxMustKeepSteps);
    const parsedOutOfScope = extractOutOfScope(parsed);
    const outOfScope = parsedOutOfScope.length > 0 ? parsedOutOfScope : existing?.outOfScope;
    const stageGuidance = extractStageTransition(parsed);
    const verifiedFacts = foldedTurnBlock
      ? mergeDistinctStrings(existing?.verifiedFacts, foldedTurnBlock.verifiedFacts)
      : existing?.verifiedFacts;
    const doNotRepeat = foldedTurnBlock
      ? mergeDistinctStrings(existing?.doNotRepeat, foldedTurnBlock.doNotRepeat)
      : existing?.doNotRepeat;
    const nextBeliefLedger = extractBeliefLedger(parsed) ?? existing?.beliefLedger;

    const inputTokens = foldInputTokens + leafRes.inputTokens;
    const outputTokens = foldOutputTokens + leafRes.outputTokens;
    let usedTokens =
      leafRes.lastTurnUsedTokens > 0
        ? leafRes.lastTurnUsedTokens
        : estimateMessageTokens(nextHistory);

    // Post-flush self-compaction via the universal ContextCompressorRegistry.
    let persistedHistory: Message[] = nextHistory;
    if (!rolledOver) {
      const compacted = await this.maybeCompactThinkerHistory({
        mainSessionId: input.mainSessionId,
        structurerSessionId,
        phase: 'post_flush',
        config: input.config,
        llm: input.llm,
        effort: input.config.helperEffort,
        history: nextHistory,
        projectedTokens: usedTokens,
        contextWindowTokens,
        originalPrompt: input.originalPrompt,
        userPrompts,
        mode: input.config.mode,
        topology: input.config.topology,
        flushCount,
        blocks: nextBlocks,
        turnBlocks: nextTurnBlocks,
        subtasks,
        outOfScope,
        stageGuidance,
        verifiedFacts,
        openQuestions: existing?.openQuestions,
        doNotRepeat,
        continuationAck: 'Understood. Continuing incremental context structuring from this checkpoint.',
      });
      if (compacted.rolledOver) {
        persistedHistory = compacted.history;
        usedTokens = estimateMessageTokens(persistedHistory);
        rolloverCount += 1;
        rolledOver = true;
      }
    }

    const nextState: StructurerPersistedState = {
      version: 1,
      mainSessionId: input.mainSessionId,
      structurerSessionId,
      mode: input.config.mode,
      topology: input.config.topology,
      toolProtocol: protocol,
      thinkerCompactionStrategy: input.config.thinkerCompaction ?? 'wire_verbatim',
      messages: persistedHistory,
      lastIngestedMessageCount: input.snapshotMessageCount,
      lastIngestedEntryId: input.snapshotEntryId,
      lastRewrittenEntryId: input.snapshotEntryId,
      lastPlannedUserEntryId: existing?.lastPlannedUserEntryId ?? null,
      ...(existing?.plannedUserMessageCount !== undefined
        ? { plannedUserMessageCount: existing.plannedUserMessageCount }
        : {}),
      ...(existing?.lastPlannedUserPromptHash !== undefined
        ? { lastPlannedUserPromptHash: existing.lastPlannedUserPromptHash }
        : {}),
      stagePlanInitialized: true,
      ...(outOfScope && outOfScope.length > 0 ? { outOfScope } : {}),
      ...(stageGuidance ? { stageGuidance } : {}),
      ...(verifiedFacts && verifiedFacts.length > 0 ? { verifiedFacts } : {}),
      ...(existing?.openQuestions && existing.openQuestions.length > 0
        ? { openQuestions: existing.openQuestions }
        : {}),
      ...(doNotRepeat && doNotRepeat.length > 0 ? { doNotRepeat } : {}),
      ...(nextBeliefLedger ? { beliefLedger: nextBeliefLedger } : {}),
      ...(userPrompts.length > 0 ? { userPrompts } : {}),
      ...(nextTurnBlocks && nextTurnBlocks.length > 0 ? { turnBlocks: nextTurnBlocks } : {}),
      blocks: nextBlocks,
      subtasks,
      mustKeepSteps,
      flushCount,
      shelfBlocksSinceMerge: nextShelfCount,
      rolloverCount,
      usedTokens,
      systemTokens: leafRes.systemTokens,
      toolsTokens: leafRes.toolsTokens,
      contextWindowTokens,
      modelId: input.llm.model.id,
      effort: input.config.helperEffort,
      updatedAtMs: Date.now(),
    };

    await this.save(nextState);
    if (input.requireBeliefLedger) {
      this.evaluateAndQueueBeliefLedgerTrigger({
        mainSessionId: input.mainSessionId,
        priorLedger: existing?.beliefLedger,
        nextLedger: nextBeliefLedger,
        flushCount: nextState.flushCount,
        enableCommitTrigger: input.enableLedgerCommitTrigger !== false,
      });
    } else {
      this.recordPendingAdvisorRequestFromParsed(input.mainSessionId, parsed, nextState.flushCount);
    }
    return {
      state: nextState,
      parsed,
      latencyMs: Date.now() - startedAt,
      inputTokens,
      outputTokens,
      rolledOver,
    };
  }

  /**
   * Builds a compact evidence index of recorded `[E<n>]` tool observations so synchronous
   * forced Thinker calls (`prepare_review` and `crystallize_plan`) can cite exact `E<n>` IDs
   * and verbatim quotes even when called before a full background Thinker delta sync.
   */
  private formatEvidenceLedgerForThinker(mainSessionId: string, maxTotalChars = 28_000): string {
    const records = this.getEvidenceStore(mainSessionId);
    if (records.length === 0) return '(No tool results observed yet.)';
    const blocks: string[] = [];
    let remaining = maxTotalChars;
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const rec = records[i]!;
      if (remaining < 160) break;
      const perCap = Math.min(2_400, Math.max(240, remaining - 80));
      const pathBit = rec.pathHint ? ` | path=${rec.pathHint}` : '';
      const snippet = capVerbatimSnippet(rec.text, perCap);
      const block = `### [${rec.id}] tool=${rec.toolName}${pathBit} | err=${rec.isError}\n${snippet}`;
      blocks.push(block);
      remaining = Math.max(0, remaining - block.length - 2);
    }
    blocks.reverse();
    return blocks.join('\n\n');
  }

  /**
   * Synchronous forced Thinker tool call (`prepare_review`) for Pull-Through Triage (`triage` / `dual`).
   * Runs as a clean, isolated 1-shot single-tool call (fresh 1-message context + dedicated system prompt
   * + ONLY `[prepare_review]` + forced `{ type: 'tool', name: 'prepare_review' }`) so prior `fold_turn`
   * history never pollutes schema adherence.
   */
  async prepareReviewProjection(
    input: StructurerPrepareReviewInput,
  ): Promise<StructurerPrepareReviewResult> {
    const startedAt = Date.now();
    if (input.workerMessages && input.workerMessages.length > 0) {
      this.observeRawWorkerMessages(input.mainSessionId, input.workerMessages);
    }
    const existing = await this.load(input.mainSessionId);
    const structurerSessionId = await this.resolveStructurerSessionId(
      existing,
      input.mainSessionId,
      input.workspaceDir,
      input.llm.model,
    );
    const userPrompts = this.collectVerbatimUserPrompts(
      input.mainSessionId,
      existing,
      input.originalPrompt ?? '',
    );

    const sections: string[] = [];
    if (userPrompts.length > 0) {
      sections.push(`## User Request\n${userPrompts.join('\n\n')}`);
    }
    const workingState = formatStructuredWorkingStateForOneShot(
      existing,
      ONE_SHOT_WORKING_STATE_MAX_CHARS,
    );
    if (workingState) {
      sections.push(`## Current Structured Working State\n${workingState}`);
    }
    sections.push(
      `## Recorded Primary Evidence ([E1..E${this.getMaxEvidenceOrdinal(input.mainSessionId)}])\n${this.formatEvidenceLedgerForThinker(input.mainSessionId)}`,
    );
    if (input.workerDraftText?.trim()) {
      sections.push(
        `## Worker Draft / Question\n${capVerbatimSnippet(input.workerDraftText.trim(), 4_000)}`,
      );
    }
    sections.push(
      'Call `prepare_review` NOW using ONLY the 4 top-level keys (`kind`, `question`, `claims`, `gaps`) grounded strictly in the `[E1..En]` evidence above.',
    );

    const callResult = await this.callStructurerWithSchemaRepair({
      mainSessionId: input.mainSessionId,
      structurerSessionId,
      llm: input.llm,
      systemPrompt: UNIFIED_PREPARE_REVIEW_SPEC.systemPrompt,
      initialMessages: [
        { role: 'user', content: sections.join('\n\n'), timestamp: Date.now() },
      ],
      tools: [
        {
          name: UNIFIED_PREPARE_REVIEW_SPEC.toolName,
          description: UNIFIED_PREPARE_REVIEW_SPEC.description,
          parameters: UNIFIED_PREPARE_REVIEW_SPEC.parameters,
        },
      ],
      expectedToolName: UNIFIED_PREPARE_REVIEW_SPEC.toolName,
      allowedToolNames: [UNIFIED_PREPARE_REVIEW_SPEC.toolName],
      maxTokens: UNIFIED_TRIAGE_MAX_TOKENS,
      effort: input.config.helperEffort,
      persistPairedToolCalls: true,
    });

    const projection = callResult.parsed as unknown as PreparedReviewProjection;
    const latencyMs = Date.now() - startedAt;
    emitAdvisorLabLog(
      {
        session_id: input.mainSessionId,
        kind: projection.kind,
        claims_count: projection.claims.length,
        gaps_count: projection.gaps.length,
        latency_ms: latencyMs,
        input_tokens: callResult.inputTokens,
        output_tokens: callResult.outputTokens,
      },
      'prepare_review_completed',
    );
    return {
      projection,
      latencyMs,
      inputTokens: callResult.inputTokens,
      outputTokens: callResult.outputTokens,
    };
  }

  /**
   * Synchronous forced Thinker tool call (`crystallize_plan`) for Pre-Mutation Commit Gate (`commit_gate` / `dual`).
   * Runs as a clean, isolated 1-shot single-tool call (fresh 1-message context + dedicated system prompt
   * + ONLY `[crystallize_plan]` + forced `{ type: 'tool', name: 'crystallize_plan' }`) so prior `fold_turn`
   * history never pollutes schema adherence.
   */
  async crystallizeCommitPlan(
    input: StructurerCrystallizePlanInput,
  ): Promise<StructurerCrystallizePlanResult> {
    const startedAt = Date.now();
    if (input.workerMessages && input.workerMessages.length > 0) {
      this.observeRawWorkerMessages(input.mainSessionId, input.workerMessages);
    }
    const existing = await this.load(input.mainSessionId);
    const structurerSessionId = await this.resolveStructurerSessionId(
      existing,
      input.mainSessionId,
      input.workspaceDir,
      input.llm.model,
    );
    const userPrompts = this.collectVerbatimUserPrompts(
      input.mainSessionId,
      existing,
      input.originalPrompt ?? '',
    );

    const pathLine = input.pendingToolCall.pathHint
      ? ` | path=${input.pendingToolCall.pathHint}`
      : '';
    const sections: string[] = [];
    if (userPrompts.length > 0) {
      sections.push(`## User Request\n${userPrompts.join('\n\n')}`);
    }
    const workingState = formatStructuredWorkingStateForOneShot(
      existing,
      ONE_SHOT_WORKING_STATE_MAX_CHARS,
    );
    if (workingState) {
      sections.push(`## Current Structured Working State\n${workingState}`);
    }
    sections.push(
      `## Recorded Primary Evidence ([E1..E${this.getMaxEvidenceOrdinal(input.mainSessionId)}])\n${this.formatEvidenceLedgerForThinker(input.mainSessionId)}`,
    );
    sections.push(
      `## Pending Repository Mutation (${input.pendingToolCall.toolName}${pathLine})\n\`\`\`\n${capVerbatimSnippet(input.pendingToolCall.argsText, 5_000)}\n\`\`\``,
    );
    sections.push(
      'Call `crystallize_plan` NOW using ALL 7 top-level keys (`root_cause`, `affected_symbols`, `proposed_changes`, `invariants`, `evidence`, `unverified`, `question`) grounded strictly in the `[E1..En]` evidence above.',
    );

    const callResult = await this.callStructurerWithSchemaRepair({
      mainSessionId: input.mainSessionId,
      structurerSessionId,
      llm: input.llm,
      systemPrompt: UNIFIED_CRYSTALLIZE_PLAN_SPEC.systemPrompt,
      initialMessages: [
        { role: 'user', content: sections.join('\n\n'), timestamp: Date.now() },
      ],
      tools: [
        {
          name: UNIFIED_CRYSTALLIZE_PLAN_SPEC.toolName,
          description: UNIFIED_CRYSTALLIZE_PLAN_SPEC.description,
          parameters: UNIFIED_CRYSTALLIZE_PLAN_SPEC.parameters,
        },
      ],
      expectedToolName: UNIFIED_CRYSTALLIZE_PLAN_SPEC.toolName,
      allowedToolNames: [UNIFIED_CRYSTALLIZE_PLAN_SPEC.toolName],
      maxTokens: UNIFIED_CRYSTALLIZE_MAX_TOKENS,
      effort: input.config.helperEffort,
      persistPairedToolCalls: true,
    });

    const plan = callResult.parsed as unknown as CrystallizedCommitPlan;
    const latencyMs = Date.now() - startedAt;
    emitAdvisorLabLog(
      {
        session_id: input.mainSessionId,
        tool_name: input.pendingToolCall.toolName,
        ...(input.pendingToolCall.pathHint ? { path_hint: input.pendingToolCall.pathHint } : {}),
        affected_symbols_count: plan.affected_symbols.length,
        invariants_count: plan.invariants.length,
        unverified_count: plan.unverified.length,
        latency_ms: latencyMs,
        input_tokens: callResult.inputTokens,
        output_tokens: callResult.outputTokens,
      },
      'crystallize_plan_completed',
    );
    return {
      plan,
      latencyMs,
      inputTokens: callResult.inputTokens,
      outputTokens: callResult.outputTokens,
    };
  }

  /**
   * Fast-forwards every persisted stage to 100% / done and every leaf step to done when
   * Worker #1 explicitly closed all its tasks via `TodoWrite`, avoiding an unnecessary LLM call.
   */
  async markAllStagesCompleted(
    mainSessionId: string,
    snapshotEntryId?: string | null,
    snapshotMessageCount?: number,
  ): Promise<StructurerPersistedState | undefined> {
    const existing = await this.load(mainSessionId);
    if (!existing || existing.subtasks.length === 0) return undefined;
    const completedSubtasks = existing.subtasks.map((s) => ({
      ...s,
      status: 'done' as const,
      done: true,
      ...(s.isStage || !s.parentId ? { progressPct: 100 } : {}),
    }));
    const nextState: StructurerPersistedState = {
      ...existing,
      subtasks: completedSubtasks,
      stageGuidance: undefined,
      ...(snapshotEntryId ? { lastIngestedEntryId: snapshotEntryId } : {}),
      ...(snapshotMessageCount !== undefined && snapshotMessageCount > existing.lastIngestedMessageCount
        ? { lastIngestedMessageCount: snapshotMessageCount }
        : {}),
      updatedAtMs: Date.now(),
    };
    await this.save(nextState);
    return nextState;
  }

  /**
   * Universal `wire_verbatim` Thinker self-compaction adapter (NEW DEFAULT):
   * preserves genuine user turns verbatim in a deterministic head+tail archive
   * placed BEFORE the concise native summary + latest structured state & stage plan.
   */
  async compactThinkerWireVerbatim(
    input: ThinkerSelfCompactionInput,
  ): Promise<ContextCompressionResult<Message>> {
    const nativeSummary = await this.generateNativeCheckpointSummary({
      mainSessionId: input.mainSessionId,
      structurerSessionId: input.structurerSessionId,
      llm: input.llm,
      effort: input.effort,
      history: input.history,
    });

    const userCompactionMessages: CompactionMessage[] = input.userPrompts.map((text, idx) => ({
      role: 'user',
      content: text,
      timestamp: idx + 1,
      genuineUserQueryText: text,
    }));
    const retained = collectRetainedUserMessages({
      summarizedMessages: userCompactionMessages,
      contextWindow: input.contextWindowTokens,
    });
    const verbatimArchiveBlock = retained ? formatRetainedUserMessages(retained) : '';

    const sections: string[] = [];
    if (verbatimArchiveBlock) {
      sections.push(verbatimArchiveBlock);
    } else if (input.originalPrompt.trim()) {
      sections.push(
        `<verbatim-user-messages>\n1. ${input.originalPrompt.trim()}\n</verbatim-user-messages>`,
      );
    }
    sections.push('## Thinker Self-Compaction Checkpoint (Wire Verbatim + Structured State)');
    if (nativeSummary) {
      sections.push(`### Native Conversation Checkpoint\n${nativeSummary}`);
    }
    if (input.subtasks && input.subtasks.length > 0) {
      sections.push(
        `### Latest Stage Plan & Progress\n${JSON.stringify({
          subtasks: input.subtasks,
          ...(input.outOfScope && input.outOfScope.length > 0
            ? { out_of_scope: input.outOfScope }
            : {}),
          ...(input.stageGuidance ? { stage_transition: input.stageGuidance } : {}),
        })}`,
      );
    }
    if (
      (input.verifiedFacts && input.verifiedFacts.length > 0) ||
      (input.openQuestions && input.openQuestions.length > 0) ||
      (input.doNotRepeat && input.doNotRepeat.length > 0)
    ) {
      sections.push(
        `### Latest Working State Notes\n${JSON.stringify({
          ...(input.verifiedFacts && input.verifiedFacts.length > 0
            ? { verified_facts: input.verifiedFacts }
            : {}),
          ...(input.openQuestions && input.openQuestions.length > 0
            ? { open_questions: input.openQuestions }
            : {}),
          ...(input.doNotRepeat && input.doNotRepeat.length > 0
            ? { do_not_repeat: input.doNotRepeat }
            : {}),
        })}`,
      );
    }
    if (input.turnBlocks && input.turnBlocks.length > 0) {
      sections.push(
        `### Latest Folded Turn Blocks (${input.turnBlocks.length} turns, after ${input.flushCount} flushes):`,
        ...input.turnBlocks.map((tb) => `### Turn ${tb.turnIndex}: ${tb.title}\n${tb.content}`),
      );
    } else if (input.blocks.length > 0) {
      sections.push(
        `### Latest Verified Structured State (${input.mode}/${input.topology}, after ${input.flushCount} flushes):`,
        ...input.blocks.map((b) => `### ${b.id}${b.title ? `: ${b.title}` : ''}\n${b.content}`),
      );
    }

    const seedContent = sections.join('\n\n');
    const compactedMessages: Message[] = [
      { role: 'user', content: seedContent, timestamp: Date.now() },
      buildAnchorAssistantMessage(input.llm.model, input.continuationAck),
    ];
    const tokensAfter = estimateMessageTokens(compactedMessages);
    return {
      changed: true,
      strategyId: 'wire_verbatim',
      method: 'thinker_wire_verbatim',
      tokensBefore: input.tokensBefore,
      tokensAfter,
      messages: compactedMessages,
      summaryText: nativeSummary || seedContent,
      metadata: {
        usedNativeSummary: nativeSummary.length > 0,
        nativeSummaryChars: nativeSummary.length,
        retainedUserCount: retained ? retained.head.length + retained.tail.length : 0,
      },
    };
  }

  /**
   * Universal `hybrid_rollover` Thinker self-compaction adapter:
   * preserves the legacy hybrid rollover checkpoint combining native summary + structured blocks.
   */
  async compactThinkerHybridRollover(
    input: ThinkerSelfCompactionInput,
  ): Promise<ContextCompressionResult<Message>> {
    const rollover = await this.buildHybridRolloverSeed({
      mainSessionId: input.mainSessionId,
      structurerSessionId: input.structurerSessionId,
      llm: input.llm,
      effort: input.effort,
      history: input.history,
      originalPrompt: input.originalPrompt,
      mode: input.mode,
      topology: input.topology,
      flushCount: input.flushCount,
      blocks: input.blocks,
      subtasks: input.subtasks,
      outOfScope: input.outOfScope,
      stageGuidance: input.stageGuidance,
    });
    const compactedMessages: Message[] = [
      { role: 'user', content: rollover.seedContent, timestamp: Date.now() },
      buildAnchorAssistantMessage(input.llm.model, input.continuationAck),
    ];
    const tokensAfter = estimateMessageTokens(compactedMessages);
    return {
      changed: true,
      strategyId: 'hybrid_rollover',
      method: 'thinker_hybrid_rollover',
      tokensBefore: input.tokensBefore,
      tokensAfter,
      messages: compactedMessages,
      summaryText: rollover.seedContent,
      metadata: {
        usedNativeSummary: rollover.usedNativeSummary,
        nativeSummaryChars: rollover.nativeSummaryChars,
      },
    };
  }

  private async generateNativeCheckpointSummary(params: {
    readonly mainSessionId: string;
    readonly structurerSessionId: string;
    readonly llm: StructurerLlmCallEnv;
    readonly effort: StructurerEffort;
    readonly history: readonly Message[];
  }): Promise<string> {
    if (params.history.length === 0 || params.llm.signal?.aborted) return '';
    try {
      const callStream = params.llm.streamFn ?? streamSimple;
      const context: Context = {
        systemPrompt: CHECKPOINT_SYSTEM_PROMPT,
        messages: [
          ...params.history,
          {
            role: 'user',
            content:
              'Summarize the companion context-structurer conversation above into a concise checkpoint preserving key findings, dead ends, and rationale.',
            timestamp: Date.now(),
          },
        ],
        tools: [],
      };
      const streamOpts: SimpleStreamOptions = {
        apiKey: params.llm.apiKey,
        headers: params.llm.headers,
        maxTokens: 8_000,
        reasoning: mapEffortToReasoning(params.effort),
        signal: params.llm.signal,
        ...(params.llm.auxiliaryPayloadTransform
          ? {
              onPayload: (payload, model) =>
                params.llm.auxiliaryPayloadTransform!(payload, model),
            }
          : {}),
      };
      const normalized = normalizeContext(context);
      const stream = await callStream(params.llm.model, normalized, streamOpts);
      const assistant = await stream.result();
      this.emitUsageFromAssistant({
        mainSessionId: params.mainSessionId,
        structurerSessionId: params.structurerSessionId,
        phase: 'rollover',
        model: params.llm.model,
        assistant,
      });
      const text = assistant.content
        .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
        .trim();
      return text;
    } catch (error) {
      log.warn('context-structurer native compaction fallback during rollover', {
        error: error instanceof Error ? error.message : String(error),
      });
      return '';
    }
  }

  /**
   * Builds a hybrid rollover seed combining native model checkpoint summarization of the
   * Thinker's own conversation with its latest verified structured blocks. Falls back cleanly
   * to the structured blocks alone if native summarization fails or returns empty text.
   */
  private async buildHybridRolloverSeed(params: {
    readonly mainSessionId: string;
    readonly structurerSessionId: string;
    readonly llm: StructurerLlmCallEnv;
    readonly effort: StructurerEffort;
    readonly history: readonly Message[];
    readonly originalPrompt: string;
    readonly mode: ContextRewriteMode;
    readonly topology: ContextRewriteTopology;
    readonly flushCount: number;
    readonly blocks: readonly ContextRewriteBlock[];
    readonly subtasks?: readonly ContextRewriteSubtask[];
    readonly outOfScope?: readonly string[];
    readonly stageGuidance?: string;
  }): Promise<{
    readonly seedContent: string;
    readonly usedNativeSummary: boolean;
    readonly nativeSummaryChars: number;
  }> {
    const nativeSummary = await this.generateNativeCheckpointSummary({
      mainSessionId: params.mainSessionId,
      structurerSessionId: params.structurerSessionId,
      llm: params.llm,
      effort: params.effort,
      history: params.history,
    });

    const sections: string[] = [
      '## Self-Rollover Checkpoint (Native Compaction + Structured State)',
      `Original User Goal:\n${params.originalPrompt}`,
    ];
    if (nativeSummary) {
      sections.push(`### Native Conversation Checkpoint\n${nativeSummary}`);
    }
    if (params.subtasks && params.subtasks.length > 0) {
      sections.push(
        `### Latest Stage Plan & Progress\n${JSON.stringify({
          subtasks: params.subtasks,
          ...(params.outOfScope && params.outOfScope.length > 0
            ? { out_of_scope: params.outOfScope }
            : {}),
          ...(params.stageGuidance ? { stage_transition: params.stageGuidance } : {}),
        })}`,
      );
    }
    if (params.blocks.length > 0) {
      sections.push(
        `### Latest Verified Structured State (${params.mode}/${params.topology}, after ${params.flushCount} flushes):`,
        ...params.blocks.map((b) => `### ${b.id}${b.title ? `: ${b.title}` : ''}\n${b.content}`),
      );
    }
    return {
      seedContent: sections.join('\n\n'),
      usedNativeSummary: nativeSummary.length > 0,
      nativeSummaryChars: nativeSummary.length,
    };
  }
}
