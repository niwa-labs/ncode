import { createHash } from 'node:crypto';

import type { AfterToolCallResult, AgentMessage } from '@earendil-works/pi-agent-core';
import type { PiBeforeLlmCallReplaceMetadata } from '@mavis/agent-core/pi-turn-runner';
import type { AgentExtension } from '@mavis/agent-runtime';
import { createLogger } from '@mavis/logging';
import type { SessionContextStrategyPayload } from '@mavis/protocol/local';
import { stableJson } from '@mavis/shared';

import { parseBoolEnv, parsePositiveIntEnv } from './env-parsing.js';
import { isWorkspaceRepoMutation } from './workspace-mutations.js';

export { stableJson };

const log = createLogger('ncode:structural-guards');

export const STRUCTURAL_GUARD_NOTICE_CUSTOM_TYPE = 'structural_guard_observation';
export const LOOP_STREAK_CROP_CUSTOM_TYPE = 'loop_streak_crop';
export const LOOP_STREAK_CROP_STRATEGY_VERSION = 'loop_streak_crop_v1';
export const REPEAT_CALL_BLOCKED_CODE = 'REPEAT_CALL_BLOCKED';
export const DENIED_REPEAT_BLOCKED_CODE = 'DENIED_REPEAT_BLOCKED';
export const MAX_CYCLE_PERIOD = 5;
export const DEFAULT_DENIED_REPEAT_BLOCK_THRESHOLD = 2;
export const DEFAULT_LOOP_CROP_MIN_SINGLE_STEP_REPEATS = 4;
export const DEFAULT_LOOP_CROP_MIN_CYCLES = 3;

const RUNAWAY_GUARD_REMINDER_CUSTOM_TYPE = 'runaway_guard_reminder';

/**
 * Typed structured error codes counted by the dedicated denied-repeat breaker.
 * Checked strictly by typed object key (zero text regexes).
 */
const DENIED_ERROR_CODES: ReadonlySet<string> = new Set([
  'PERMISSION_DENIED',
  'PTC_PERMISSION_DENIED',
  'ACCESS_DENIED',
  'FORBIDDEN',
  'DENIED',
  'EACCES',
  'EPERM',
  'DENIED_REPEAT_BLOCKED',
]);

/** Explicitly typed polling/status tools exempt from repeat/oscillation guards. */
export const DEFAULT_EXEMPT_POLLING_TOOLS: ReadonlySet<string> = new Set([
  'task_output',
  'wait',
  'todo_read',
  'todo_write',
  'todoread',
  'todowrite',
  'task_status',
  'sleep',
]);

/**
 * Structural metadata keys excluded when hashing tool outputs (strictly by typed object key,
 * zero text regexes). Eliminates false misses from volatile wall-clock durations, PIDs, or
 * ephemeral spill artifact paths while keeping tool output semantics exact.
 */
const VOLATILE_DETAIL_KEYS: ReadonlySet<string> = new Set([
  'durationMs',
  'duration_ms',
  'elapsedMs',
  'elapsed_ms',
  'timestamp',
  'timestampMs',
  'timestamp_ms',
  'startedAt',
  'startedAtMs',
  'finishedAt',
  'finishedAtMs',
  'pid',
  'requestId',
  'request_id',
  'traceId',
  'trace_id',
  'artifactPath',
  'artifact_path',
  'spillPath',
  'spill_path',
  'spilledFilePath',
  'outputArtifactPath',
  'tempPath',
  'tempFile',
]);

const SPILL_CONTAINER_KEYS: ReadonlySet<string> = new Set([
  'artifact',
  'outputArtifact',
  'spill',
  'tempArtifact',
]);

const SPILL_PATH_KEYS: ReadonlySet<string> = new Set(['path', 'filePath', 'file_path', 'uri']);

const SLIDING_BATCH_WINDOW = MAX_CYCLE_PERIOD * 2;

export function isStructuralGuardsEnabled(
  sessionOverride?: SessionContextStrategyPayload,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (sessionOverride?.structuralGuards === true) return true;
  if (sessionOverride?.structuralGuards === false) return false;
  return parseBoolEnv(env.NCODE_STRUCTURAL_GUARDS);
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function computeToolCallSignature(toolName: string, args: unknown): string {
  const normalizedName = toolName.trim().toLowerCase();
  return sha256Hex(`${normalizedName}\u0000${stableJson(args ?? {})}`);
}

/**
 * Normalizes tool result metadata structurally by stripping known volatile fields
 * (wall-clock durations, PIDs, temporary spill paths) strictly by object key — zero regexes.
 */
export function stripVolatileResultMetadata(
  value: unknown,
  insideSpillContainer = false,
  seen = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => stripVolatileResultMetadata(item, insideSpillContainer, seen));
    }
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(rec).sort()) {
      if (VOLATILE_DETAIL_KEYS.has(key)) continue;
      if (insideSpillContainer && SPILL_PATH_KEYS.has(key)) continue;
      const val = rec[key];
      if (val === undefined) continue;
      out[key] = stripVolatileResultMetadata(
        val,
        insideSpillContainer || SPILL_CONTAINER_KEYS.has(key),
        seen,
      );
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function computeNormalizedToolOutputId(input: {
  readonly isError?: boolean;
  readonly content?: unknown;
  readonly details?: unknown;
}): string {
  const normalizedContent = Array.isArray(input.content)
    ? input.content.map((block) => {
        if (!block || typeof block !== 'object') return block;
        const b = block as Record<string, unknown>;
        if (b.type === 'text' && typeof b.text === 'string') {
          return { type: 'text', text: b.text };
        }
        return stripVolatileResultMetadata(b);
      })
    : input.content;
  const normalized = {
    isError: input.isError === true,
    content: normalizedContent ?? [],
    details: stripVolatileResultMetadata(input.details ?? null),
  };
  return sha256Hex(stableJson(normalized));
}

export interface StructuralStallEvent {
  readonly sessionId: string;
  readonly kind: 'repeat_notice' | 'repeat_blocked' | 'denied_repeat' | 'batch_repeat' | 'oscillation';
  readonly toolName?: string;
  readonly stepCount: number;
  readonly repeatHits: number;
  readonly steps: readonly number[];
  readonly decisionKey: string;
  readonly notice: string;
}

export interface StructuralBeforeToolResult {
  readonly blocked: boolean;
  readonly errorCode?: typeof REPEAT_CALL_BLOCKED_CODE | typeof DENIED_REPEAT_BLOCKED_CODE;
  readonly reason?: string;
  readonly callId: string;
  readonly stallEvent?: StructuralStallEvent;
}

export interface StructuralDeniedCallResult {
  readonly callId: string;
  readonly count: number;
  readonly thresholdReached: boolean;
  readonly notice?: string;
  readonly stallEvent?: StructuralStallEvent;
}

export interface StructuralAfterToolResult {
  readonly callId: string;
  readonly outputId: string;
  readonly exempt: boolean;
  readonly notice?: string;
  readonly deniedNotice?: string;
  readonly budgetFooter: string;
  readonly stallEvent?: StructuralStallEvent;
}

export interface StructuralBatchFinalizeResult {
  readonly batchId: string;
  readonly period?: number;
  readonly notice?: string;
  readonly stallEvent?: StructuralStallEvent;
}

export interface AppendedSuffixRecord {
  readonly suffix: string;
  readonly mode: 'joined' | 'replaced-empty' | 'block';
}

export interface LoopStreakCropOptions {
  readonly exemptTools?: ReadonlySet<string>;
  readonly maxPeriod?: number;
  readonly minSingleStepRepeats?: number;
  readonly minCycles?: number;
  readonly timestamp?: number;
  /** Exact host-appended footer/notice suffixes keyed by `toolCallId` (never heuristic). */
  readonly appendedSuffixes?: ReadonlyMap<string, AppendedSuffixRecord>;
}

export interface LoopStreakCropMarkerMessage {
  readonly role: 'custom';
  readonly customType: typeof LOOP_STREAK_CROP_CUSTOM_TYPE;
  readonly content: string;
  readonly display: false;
  readonly timestamp: number;
}

export interface LoopStreakCropPlan {
  readonly replacementId: string;
  readonly period: number;
  readonly cycleCount: number;
  readonly totalSpanSteps: number;
  readonly croppedStepCount: number;
  readonly croppedMessageCount: number;
  readonly cropStartIndex: number;
  readonly cropEndIndex: number;
  readonly marker: LoopStreakCropMarkerMessage;
  readonly messages: AgentMessage[];
  readonly metadata: PiBeforeLlmCallReplaceMetadata;
}

interface UnchangedCallRecord {
  readonly outputId: string;
  readonly mutationEpoch: number;
  count: number;
  readonly steps: number[];
}

interface DeniedCallRecord {
  count: number;
  blockedBy?: 'permission';
  lastCode?: string;
  readonly steps: number[];
}

interface SessionStructuralState {
  stepCount: number;
  repoMutationCount: number;
  repeatHits: number;
  cropCount: number;
  lastCacheHitPct: number;
  lastNoticedStep: number;
  activeTurnId?: string;
  activeCycleKey?: string;
  readonly appliedCropIds: Set<string>;
  readonly appendedSuffixByCallId: Map<string, AppendedSuffixRecord>;
  readonly callOutputSteps: Map<string, number[]>;
  readonly unchangedCalls: Map<string, UnchangedCallRecord>;
  readonly deniedCalls: Map<string, DeniedCallRecord>;
  readonly currentBatch: { readonly callId: string; readonly outputId: string; readonly toolName: string }[];
  readonly batchOccurrences: Map<string, number[]>;
  readonly recentBatches: { readonly step: number; readonly batchId: string }[];
}

export interface StructuralGuardTrackerOptions {
  readonly exemptTools?: ReadonlySet<string>;
  readonly deniedRepeatThreshold?: number;
  readonly onStructuralStall?: (event: StructuralStallEvent) => void;
}

function formatSteps(steps: readonly number[]): string {
  return steps.map((s) => `s${s}`).join(', ');
}

function formatCycleLabel(cycleIds: readonly string[], repeats: number): string {
  const letters = new Map<string, string>();
  const single = cycleIds.map((id) => {
    let label = letters.get(id);
    if (!label) {
      label = String.fromCharCode(65 + (letters.size % 26));
      letters.set(id, label);
    }
    return label;
  });
  const expanded: string[] = [];
  for (let i = 0; i < repeats; i += 1) {
    expanded.push(...single);
  }
  return expanded.join('->');
}

function canonicalCycleKey(cycleIds: readonly string[]): string {
  const len = cycleIds.length;
  if (len === 0) return '';
  let best = cycleIds.join('\u0000');
  for (let shift = 1; shift < len; shift += 1) {
    const rotated = [...cycleIds.slice(shift), ...cycleIds.slice(0, shift)].join('\u0000');
    if (rotated < best) best = rotated;
  }
  return `${len}\u0000${best}`;
}

function hasSmallerPeriod(ids: readonly string[]): boolean {
  const len = ids.length;
  for (let p = 1; p <= Math.floor(len / 2); p += 1) {
    if (len % p !== 0) continue;
    let periodic = true;
    for (let i = p; i < len; i += 1) {
      if (ids[i] !== ids[i % p]) {
        periodic = false;
        break;
      }
    }
    if (periodic) return true;
  }
  return false;
}

function detectTrailingBatchCycle(
  recent: readonly { readonly step: number; readonly batchId: string }[],
  maxPeriod: number,
): {
  readonly period: number;
  readonly repeats: number;
  readonly cycleIds: readonly string[];
  readonly cycleSteps: readonly number[];
  readonly cycleKey: string;
} | undefined {
  const len = recent.length;
  for (let k = 1; k <= maxPeriod; k += 1) {
    if (k === 1) {
      const needed = 3;
      if (len < needed) continue;
      const last = recent[len - 1]!.batchId;
      if (recent[len - 2]!.batchId === last && recent[len - 3]!.batchId === last) {
        return {
          period: 1,
          repeats: needed,
          cycleIds: [last],
          cycleSteps: recent.slice(len - needed).map((entry) => entry.step),
          cycleKey: canonicalCycleKey([last]),
        };
      }
      continue;
    }
    const needed = 2 * k;
    if (len < needed) continue;
    const cycleIds: string[] = [];
    let match = true;
    for (let i = 0; i < k; i += 1) {
      const first = recent[len - needed + i]!.batchId;
      const second = recent[len - k + i]!.batchId;
      if (first !== second) {
        match = false;
        break;
      }
      cycleIds.push(first);
    }
    if (!match) continue;
    if (new Set(cycleIds).size <= 1 || hasSmallerPeriod(cycleIds)) continue;
    return {
      period: k,
      repeats: 2,
      cycleIds,
      cycleSteps: recent.slice(len - needed).map((entry) => entry.step),
      cycleKey: canonicalCycleKey(cycleIds),
    };
  }
  return undefined;
}

function extractStructuredDenialCode(details: unknown): string | undefined {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const rec = details as Record<string, unknown>;
  for (const key of ['errorCode', 'error_code', 'code', 'status']) {
    const val = rec[key];
    if (typeof val === 'string') {
      const normalized = val.trim().toUpperCase();
      if (DENIED_ERROR_CODES.has(normalized) || normalized === '403') return normalized;
    } else if (typeof val === 'number' && val === 403) {
      return '403';
    }
  }
  return undefined;
}

type CanonicalUnit =
  | { readonly kind: 'step'; readonly start: number; readonly end: number; readonly signature: string }
  | { readonly kind: 'marker'; readonly start: number; readonly end: number }
  | { readonly kind: 'boundary'; readonly start: number; readonly end: number };

function isTransparentNoticeMessage(message: AgentMessage): boolean {
  if (message.role !== 'custom') return false;
  const customType = (message as { readonly customType?: unknown }).customType;
  return (
    customType === STRUCTURAL_GUARD_NOTICE_CUSTOM_TYPE ||
    customType === RUNAWAY_GUARD_REMINDER_CUSTOM_TYPE
  );
}

const MAX_RECORDED_APPENDED_SUFFIXES = 512;

function stripExactAppendedSuffix(
  content: unknown,
  record: AppendedSuffixRecord | undefined,
): unknown {
  if (!record || !Array.isArray(content) || content.length === 0) return content;
  const last = content[content.length - 1];
  if (!last || typeof last !== 'object') return content;
  const block = last as { readonly type?: unknown; readonly text?: unknown };
  if (block.type !== 'text' || typeof block.text !== 'string') return content;
  if (record.mode === 'block') {
    if (block.text !== record.suffix) return content;
    return content.slice(0, -1);
  }
  if (record.mode === 'replaced-empty') {
    if (block.text !== record.suffix) return content;
    const next = [...content];
    next[next.length - 1] = { ...block, text: '' };
    return next;
  }
  const trailer = `\n\n${record.suffix}`;
  if (!block.text.endsWith(trailer)) return content;
  const next = [...content];
  next[next.length - 1] = { ...block, text: block.text.slice(0, -trailer.length) };
  return next;
}

function groupCanonicalUnits(
  messages: readonly AgentMessage[],
  exemptTools: ReadonlySet<string>,
  appendedSuffixes?: ReadonlyMap<string, AppendedSuffixRecord>,
): CanonicalUnit[] {
  const units: CanonicalUnit[] = [];
  let index = 0;
  while (index < messages.length) {
    const message = messages[index]!;
    if (isTransparentNoticeMessage(message)) {
      units.push({ kind: 'marker', start: index, end: index + 1 });
      index += 1;
      continue;
    }
    if (message.role !== 'assistant' || !Array.isArray(message.content)) {
      units.push({ kind: 'boundary', start: index, end: index + 1 });
      index += 1;
      continue;
    }
    const toolCalls: { readonly id: string; readonly name: string; readonly arguments: unknown }[] = [];
    for (const block of message.content) {
      if (
        block &&
        typeof block === 'object' &&
        (block as { readonly type?: unknown }).type === 'toolCall'
      ) {
        const b = block as { readonly id?: unknown; readonly name?: unknown; readonly arguments?: unknown };
        if (typeof b.id === 'string' && typeof b.name === 'string') {
          toolCalls.push({ id: b.id, name: b.name, arguments: b.arguments });
        }
      }
    }
    if (toolCalls.length === 0) {
      units.push({ kind: 'boundary', start: index, end: index + 1 });
      index += 1;
      continue;
    }
    const expected = new Map(toolCalls.map((call) => [call.id, call]));
    const matched = new Map<string, AgentMessage>();
    let cursor = index + 1;
    while (cursor < messages.length) {
      const next = messages[cursor]!;
      if (next.role !== 'toolResult') break;
      const callId = (next as { readonly toolCallId?: unknown }).toolCallId;
      if (typeof callId !== 'string' || !expected.has(callId) || matched.has(callId)) break;
      matched.set(callId, next);
      cursor += 1;
    }
    if (matched.size !== expected.size || matched.size === 0) {
      units.push({ kind: 'boundary', start: index, end: index + 1 });
      index += 1;
      continue;
    }
    const hasNonExempt = toolCalls.some(
      (call) => !exemptTools.has(call.name.trim().toLowerCase()),
    );
    if (!hasNonExempt) {
      units.push({ kind: 'boundary', start: index, end: cursor });
      index = cursor;
      continue;
    }
    const proseBlocks = message.content
      .filter((block) => {
        if (!block || typeof block !== 'object') return false;
        const b = block as {
          readonly type?: unknown;
          readonly text?: unknown;
          readonly thinking?: unknown;
        };
        if (b.type === 'toolCall') return false;
        if (b.type === 'text') return typeof b.text === 'string' && b.text.trim().length > 0;
        if (b.type === 'thinking') {
          return typeof b.thinking === 'string' && b.thinking.trim().length > 0;
        }
        return true;
      })
      .map((block) => stripVolatileResultMetadata(block));
    const entries = toolCalls
      .map((call) => {
        const result = matched.get(call.id)! as {
          readonly isError?: boolean;
          readonly content?: unknown;
          readonly details?: unknown;
        };
        const callSig = computeToolCallSignature(call.name, call.arguments);
        const outSig = computeNormalizedToolOutputId({
          isError: result.isError,
          content: stripExactAppendedSuffix(result.content, appendedSuffixes?.get(call.id)),
          details: result.details,
        });
        return `${callSig}:${outSig}`;
      })
      .sort();
    const signaturePayload =
      proseBlocks.length > 0 ? { prose: proseBlocks, calls: entries } : entries;
    units.push({
      kind: 'step',
      start: index,
      end: cursor,
      signature: sha256Hex(stableJson(signaturePayload)),
    });
    index = cursor;
  }
  return units;
}

/**
 * Pure structural planner for persistent `loop_streak_crop` canonical history replacement.
 * Scans the contiguous trailing span of completed non-exempt tool steps (skipping hidden
 * observation/reminder markers while stopping at `user`, `system`, prior `loop_streak_crop`
 * markers, pure-text replies, exempt polling steps, and incomplete tool calls).
 *
 * When a primitive cycle of period `k = 1..5` repeats sufficiently (`>= 4` for `k = 1`,
 * `>= 3` cycles for `k = 2..5`), preserves the first cycle and the latest cycle verbatim
 * (keeping toolCall/toolResult pairs intact) and replaces only the redundant middle slice
 * with a durable hidden `loop_streak_crop` custom marker.
 */
export function planLoopStreakCrop(
  messages: readonly AgentMessage[],
  options: LoopStreakCropOptions = {},
): LoopStreakCropPlan | undefined {
  if (!Array.isArray(messages) || messages.length === 0) return undefined;
  const exemptTools = options.exemptTools ?? DEFAULT_EXEMPT_POLLING_TOOLS;
  const maxPeriod = Math.max(1, Math.min(MAX_CYCLE_PERIOD, Math.floor(options.maxPeriod ?? MAX_CYCLE_PERIOD)));
  const minSingleStepRepeats = Math.max(
    3,
    Math.floor(options.minSingleStepRepeats ?? DEFAULT_LOOP_CROP_MIN_SINGLE_STEP_REPEATS),
  );
  const minCycles = Math.max(3, Math.floor(options.minCycles ?? DEFAULT_LOOP_CROP_MIN_CYCLES));
  const timestamp =
    typeof options.timestamp === 'number' && Number.isFinite(options.timestamp)
      ? options.timestamp
      : Date.now();

  const units = groupCanonicalUnits(messages, exemptTools, options.appendedSuffixes);
  const trailingSteps: Extract<CanonicalUnit, { kind: 'step' }>[] = [];
  for (let i = units.length - 1; i >= 0; i -= 1) {
    const unit = units[i]!;
    if (unit.kind === 'marker') continue;
    if (unit.kind === 'boundary') break;
    trailingSteps.push(unit);
  }
  trailingSteps.reverse();
  if (trailingSteps.length < Math.min(minSingleStepRepeats, 2 * minCycles)) return undefined;

  for (let k = 1; k <= maxPeriod; k += 1) {
    const requiredCycles = k === 1 ? minSingleStepRepeats : minCycles;
    if (trailingSteps.length < k * requiredCycles) continue;

    const pattern = trailingSteps.slice(trailingSteps.length - k).map((step) => step.signature);
    if (k >= 2 && (new Set(pattern).size <= 1 || hasSmallerPeriod(pattern))) continue;

    let cycleCount = 1;
    let cursor = trailingSteps.length - k;
    while (cursor >= k) {
      let matches = true;
      for (let offset = 0; offset < k; offset += 1) {
        if (trailingSteps[cursor - k + offset]!.signature !== pattern[offset]) {
          matches = false;
          break;
        }
      }
      if (!matches) break;
      cycleCount += 1;
      cursor -= k;
    }

    if (cycleCount < requiredCycles) continue;

    const spanStartIdx = trailingSteps.length - cycleCount * k;
    const firstCycleLastStep = trailingSteps[spanStartIdx + k - 1]!;
    const lastCycleFirstStep = trailingSteps[trailingSteps.length - k]!;
    const cropStartIndex = firstCycleLastStep.end;
    const cropEndIndex = lastCycleFirstStep.start;
    if (cropEndIndex <= cropStartIndex) continue;

    const croppedStepCount = (cycleCount - 2) * k;
    const compactedMessages = messages.slice(cropStartIndex, cropEndIndex);
    const prefix = messages.slice(0, cropStartIndex);
    const tail = messages.slice(cropEndIndex);
    const cycleLabel = formatCycleLabel(pattern, 1);
    const replacementId = `${LOOP_STREAK_CROP_CUSTOM_TYPE}:${sha256Hex(
      `${cropStartIndex}:${cropEndIndex}:${pattern.join(',')}:${cycleCount}`,
    ).slice(0, 16)}`;
    const content =
      `[${LOOP_STREAK_CROP_CUSTOM_TYPE}] Cropped ${compactedMessages.length} messages ` +
      `(${croppedStepCount} repeated steps, k=${k}, cycle=${cycleLabel}, streak=${cycleCount}x) ` +
      'from canonical history to break a runaway loop; first and latest cycle preserved — ' +
      'advance to a different inspection or edit.';
    const marker: LoopStreakCropMarkerMessage = {
      role: 'custom',
      customType: LOOP_STREAK_CROP_CUSTOM_TYPE,
      content,
      display: false,
      timestamp,
    };
    const nextMessages = [...prefix, marker as unknown as AgentMessage, ...tail];
    const replacementSourceIndexes = [
      ...prefix.map((_, idx) => idx),
      -1,
      ...tail.map((_, offset) => cropEndIndex + offset),
    ];
    const metadata: PiBeforeLlmCallReplaceMetadata = {
      replacementId,
      compactionMethod: 'tool_trim',
      strategyVersion: LOOP_STREAK_CROP_STRATEGY_VERSION,
      summary: content,
      compactedMessages: [...compactedMessages],
      keptMessages: [...prefix, ...tail],
      firstKeptIndex: cropEndIndex,
      messagesBefore: messages.length,
      messagesAfter: nextMessages.length,
      replacementSourceIndexes,
    };

    return {
      replacementId,
      period: k,
      cycleCount,
      totalSpanSteps: cycleCount * k,
      croppedStepCount,
      croppedMessageCount: compactedMessages.length,
      cropStartIndex,
      cropEndIndex,
      marker,
      messages: nextMessages,
      metadata,
    };
  }

  return undefined;
}

/**
 * Pure structural per-session state machine for Upgrade 2:
 * - Canonical SHA-256 `(callId, outputId)` repeat tracking (3x notice, 4x `REPEAT_CALL_BLOCKED` short-circuit)
 * - Dedicated denied-repeat breaker (`DENIED_REPEAT_BLOCKED`), incl. trusted `blockedBy: 'permission'`
 * - Generalized 10-batch sliding-window `k = 1..5` cycle/oscillation detection
 * - Explicitly typed polling-tool exemption (bypassed only by explicit denial breaker)
 * - Constant-size typed `[budget]` tool-result footer
 * Zero regexes, zero keyword matching, 100% canonical structural hashing.
 */
export class StructuralGuardTracker {
  private readonly sessions = new Map<string, SessionStructuralState>();
  private readonly exemptTools: ReadonlySet<string>;
  private readonly deniedRepeatThreshold: number;
  private readonly onStructuralStall?: (event: StructuralStallEvent) => void;

  constructor(options: StructuralGuardTrackerOptions = {}) {
    this.exemptTools = options.exemptTools ?? DEFAULT_EXEMPT_POLLING_TOOLS;
    const rawThreshold = options.deniedRepeatThreshold ?? DEFAULT_DENIED_REPEAT_BLOCK_THRESHOLD;
    if (!Number.isInteger(rawThreshold) || rawThreshold < 1) {
      throw new Error('StructuralGuardTracker: deniedRepeatThreshold must be an integer >= 1');
    }
    this.deniedRepeatThreshold = rawThreshold;
    this.onStructuralStall = options.onStructuralStall;
  }

  private ensureSession(sessionId: string): SessionStructuralState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = {
        stepCount: 0,
        repoMutationCount: 0,
        repeatHits: 0,
        cropCount: 0,
        lastCacheHitPct: 0,
        lastNoticedStep: -1,
        appliedCropIds: new Set(),
        appendedSuffixByCallId: new Map(),
        callOutputSteps: new Map(),
        unchangedCalls: new Map(),
        deniedCalls: new Map(),
        currentBatch: [],
        batchOccurrences: new Map(),
        recentBatches: [],
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  private syncTurn(state: SessionStructuralState, turnId: string | undefined): void {
    if (turnId === undefined) return;
    if (state.activeTurnId !== undefined && state.activeTurnId !== turnId) {
      state.deniedCalls.clear();
    }
    state.activeTurnId = turnId;
  }

  getExemptTools(): ReadonlySet<string> {
    return this.exemptTools;
  }

  isExemptTool(toolName: string): boolean {
    return this.exemptTools.has(toolName.trim().toLowerCase());
  }

  clearTurnDeniedCalls(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (state) state.deniedCalls.clear();
  }

  hasAppliedCrop(sessionId: string, replacementId: string): boolean {
    return this.sessions.get(sessionId)?.appliedCropIds.has(replacementId) ?? false;
  }

  recordLoopStreakCrop(sessionId: string, plan: LoopStreakCropPlan): void {
    const state = this.ensureSession(sessionId);
    if (state.appliedCropIds.has(plan.replacementId)) return;
    state.appliedCropIds.add(plan.replacementId);
    state.cropCount += 1;
  }

  recordAppendedSuffix(sessionId: string, toolCallId: string, record: AppendedSuffixRecord): void {
    if (!toolCallId) return;
    const state = this.ensureSession(sessionId);
    state.appendedSuffixByCallId.delete(toolCallId);
    state.appendedSuffixByCallId.set(toolCallId, record);
    if (state.appendedSuffixByCallId.size > MAX_RECORDED_APPENDED_SUFFIXES) {
      const oldest = state.appendedSuffixByCallId.keys().next().value;
      if (oldest !== undefined) state.appendedSuffixByCallId.delete(oldest);
    }
  }

  getAppendedSuffixes(sessionId: string): ReadonlyMap<string, AppendedSuffixRecord> | undefined {
    const map = this.sessions.get(sessionId)?.appendedSuffixByCallId;
    return map && map.size > 0 ? map : undefined;
  }

  /** Records one completed assistant LLM response and updates the cached hit percentage. */
  recordAssistantStep(
    sessionId: string,
    usage?: { readonly input?: number; readonly cacheRead?: number },
  ): number {
    const state = this.ensureSession(sessionId);
    state.stepCount += 1;
    if (usage) {
      const input = typeof usage.input === 'number' && Number.isFinite(usage.input) ? Math.max(0, usage.input) : 0;
      const cacheRead =
        typeof usage.cacheRead === 'number' && Number.isFinite(usage.cacheRead)
          ? Math.max(0, usage.cacheRead)
          : 0;
      const total = input + cacheRead;
      if (total > 0) {
        state.lastCacheHitPct = Math.round((cacheRead / total) * 100);
      }
    }
    return state.stepCount;
  }

  getSessionSnapshot(sessionId: string): {
    readonly stepCount: number;
    readonly repoMutationCount: number;
    readonly repeatHits: number;
    readonly cropCount: number;
    readonly lastCacheHitPct: number;
  } {
    const state = this.sessions.get(sessionId);
    if (!state) {
      return { stepCount: 0, repoMutationCount: 0, repeatHits: 0, cropCount: 0, lastCacheHitPct: 0 };
    }
    return {
      stepCount: state.stepCount,
      repoMutationCount: state.repoMutationCount,
      repeatHits: state.repeatHits,
      cropCount: state.cropCount,
      lastCacheHitPct: state.lastCacheHitPct,
    };
  }

  formatBudgetFooter(sessionId: string, maxSteps?: number): string {
    const state = this.ensureSession(sessionId);
    const step = Math.max(1, state.stepCount);
    const maxLabel =
      typeof maxSteps === 'number' && Number.isSafeInteger(maxSteps) && maxSteps > 0
        ? String(maxSteps)
        : 'unbounded';
    return `[budget] step=${step}/${maxLabel} edits=${state.repoMutationCount} repeats=${state.repeatHits} cache_hit=${state.lastCacheHitPct}%`;
  }

  /**
   * Records a denied tool call for the dedicated denied-repeat breaker.
   * Covers trusted `blockedBy: 'permission'` admission blocks as well as typed
   * structured denial errors (e.g. `EACCES`, `EPERM`, `PERMISSION_DENIED`, `403`).
   */
  recordDeniedCall(
    sessionId: string,
    input: {
      readonly toolName: string;
      readonly args: unknown;
      readonly blockedBy?: 'permission';
      readonly code?: string;
      readonly turnId?: string;
    },
  ): StructuralDeniedCallResult {
    const state = this.ensureSession(sessionId);
    this.syncTurn(state, input.turnId);
    const step = Math.max(1, state.stepCount);
    const callId = computeToolCallSignature(input.toolName, input.args);
    let record = state.deniedCalls.get(callId);
    if (!record) {
      record = {
        count: 0,
        steps: [],
      };
      state.deniedCalls.set(callId, record);
    }
    record.count += 1;
    record.steps.push(step);
    if (input.blockedBy) record.blockedBy = input.blockedBy;
    if (input.code) record.lastCode = input.code;

    const thresholdReached = record.count >= this.deniedRepeatThreshold;
    let notice: string | undefined;
    let stallEvent: StructuralStallEvent | undefined;
    if (thresholdReached) {
      state.repeatHits += 1;
      state.lastNoticedStep = step;
      const stepsLabel = formatSteps(record.steps.slice(-4));
      const cause =
        record.blockedBy === 'permission'
          ? 'permission policy'
          : record.lastCode
            ? `error code ${record.lastCode}`
            : 'denial';
      notice =
        `[runtime-observation] Identical tool call \`${input.toolName}\` denied ${record.count}x ` +
        `by ${cause} (steps ${stepsLabel}); further identical attempts in this turn will be blocked ` +
        `with ${DENIED_REPEAT_BLOCKED_CODE}.`;
      stallEvent = {
        sessionId,
        kind: 'denied_repeat',
        toolName: input.toolName,
        stepCount: step,
        repeatHits: state.repeatHits,
        steps: [...record.steps],
        decisionKey: `structural_denied_repeat:${callId.slice(0, 12)}:${record.count}`,
        notice,
      };
      this.onStructuralStall?.(stallEvent);
    }

    return {
      callId,
      count: record.count,
      thresholdReached,
      ...(notice ? { notice } : {}),
      ...(stallEvent ? { stallEvent } : {}),
    };
  }

  /**
   * Short-circuits on:
   * - Repeated denials (`DENIED_REPEAT_BLOCKED`) once `deniedCalls[callId] >= deniedRepeatThreshold`
   * - 4th unchanged repeat of the exact same `callId` within the same workspace mutation epoch (`REPEAT_CALL_BLOCKED`)
   */
  beforeToolCall(
    sessionId: string,
    input: { readonly toolName: string; readonly args: unknown; readonly turnId?: string },
  ): StructuralBeforeToolResult {
    const callId = computeToolCallSignature(input.toolName, input.args);
    const state = this.ensureSession(sessionId);
    this.syncTurn(state, input.turnId);

    // Denied-repeat breaker applies even to exempt polling tools when explicitly denied.
    const denied = state.deniedCalls.get(callId);
    if (denied && denied.count >= this.deniedRepeatThreshold) {
      state.repeatHits += 1;
      const step = Math.max(1, state.stepCount);
      const stepsLabel = formatSteps(denied.steps.slice(-4));
      const cause =
        denied.blockedBy === 'permission'
          ? 'permission policy'
          : denied.lastCode
            ? `error code ${denied.lastCode}`
            : 'denial';
      const reason =
        `${DENIED_REPEAT_BLOCKED_CODE}: Identical tool call \`${input.toolName}\` was previously ` +
        `denied ${denied.count}x by ${cause} (${stepsLabel}); do not retry the same call unchanged ` +
        'in this turn — adjust arguments, use an alternative approach, or report the blocker.';
      const stallEvent: StructuralStallEvent = {
        sessionId,
        kind: 'denied_repeat',
        toolName: input.toolName,
        stepCount: step,
        repeatHits: state.repeatHits,
        steps: [...denied.steps],
        decisionKey: `structural_denied_repeat:${callId.slice(0, 12)}:${state.repeatHits}`,
        notice: reason,
      };
      this.onStructuralStall?.(stallEvent);
      return {
        blocked: true,
        errorCode: DENIED_REPEAT_BLOCKED_CODE,
        reason,
        callId,
        stallEvent,
      };
    }

    if (this.isExemptTool(input.toolName)) {
      return { blocked: false, callId };
    }
    const prev = state.unchangedCalls.get(callId);
    if (prev && prev.count >= 3 && prev.mutationEpoch === state.repoMutationCount) {
      state.repeatHits += 1;
      const step = Math.max(1, state.stepCount);
      const stepsLabel = formatSteps(prev.steps.slice(-4));
      const reason =
        `${REPEAT_CALL_BLOCKED_CODE}: Identical tool call \`${input.toolName}\` previously returned ` +
        `unchanged output ${prev.count}x (${stepsLabel}) with no intervening workspace edits; ` +
        'advance to a different inspection or edit.';
      const stallEvent: StructuralStallEvent = {
        sessionId,
        kind: 'repeat_blocked',
        toolName: input.toolName,
        stepCount: step,
        repeatHits: state.repeatHits,
        steps: [...prev.steps],
        decisionKey: `structural_repeat_blocked:${callId.slice(0, 12)}:${state.repeatHits}`,
        notice: reason,
      };
      this.onStructuralStall?.(stallEvent);
      return {
        blocked: true,
        errorCode: REPEAT_CALL_BLOCKED_CODE,
        reason,
        callId,
        stallEvent,
      };
    }
    return { blocked: false, callId };
  }

  /**
   * Records a completed tool execution, checks `(callId, outputId)` >= 3 repeats, tracks
   * typed denial errors and workspace mutations, and formats the constant-size `[budget]` footer.
   */
  afterToolCall(
    sessionId: string,
    input: {
      readonly toolName: string;
      readonly args: unknown;
      readonly result: { readonly content?: unknown; readonly details?: unknown };
      readonly isError?: boolean;
      readonly workspaceDir?: string;
      readonly maxSteps?: number;
      readonly turnId?: string;
    },
  ): StructuralAfterToolResult {
    const state = this.ensureSession(sessionId);
    this.syncTurn(state, input.turnId);
    const step = Math.max(1, state.stepCount);
    const callId = computeToolCallSignature(input.toolName, input.args);
    const outputId = computeNormalizedToolOutputId({
      isError: input.isError,
      content: input.result.content,
      details: input.result.details,
    });

    if (
      !input.isError &&
      isWorkspaceRepoMutation(input.toolName, input.args, input.workspaceDir)
    ) {
      state.repoMutationCount += 1;
    }

    let deniedNotice: string | undefined;
    let deniedStallEvent: StructuralStallEvent | undefined;
    if (input.isError === true) {
      const denialCode = extractStructuredDenialCode(input.result.details);
      if (denialCode) {
        const denied = this.recordDeniedCall(sessionId, {
          toolName: input.toolName,
          args: input.args,
          code: denialCode,
          turnId: input.turnId,
        });
        deniedNotice = denied.notice;
        deniedStallEvent = denied.stallEvent;
      }
    } else {
      state.deniedCalls.delete(callId);
    }

    if (this.isExemptTool(input.toolName)) {
      return {
        callId,
        outputId,
        exempt: true,
        ...(deniedNotice ? { deniedNotice } : {}),
        ...(deniedStallEvent ? { stallEvent: deniedStallEvent } : {}),
        budgetFooter: this.formatBudgetFooter(sessionId, input.maxSteps),
      };
    }

    state.currentBatch.push({ callId, outputId, toolName: input.toolName });

    const pairKey = `${callId}:${outputId}`;
    let pairSteps = state.callOutputSteps.get(pairKey);
    if (!pairSteps) {
      pairSteps = [];
      state.callOutputSteps.set(pairKey, pairSteps);
    }
    pairSteps.push(step);

    const prevUnchanged = state.unchangedCalls.get(callId);
    if (
      prevUnchanged &&
      prevUnchanged.outputId === outputId &&
      prevUnchanged.mutationEpoch === state.repoMutationCount
    ) {
      prevUnchanged.count += 1;
      prevUnchanged.steps.push(step);
    } else {
      state.unchangedCalls.set(callId, {
        outputId,
        mutationEpoch: state.repoMutationCount,
        count: 1,
        steps: [step],
      });
    }

    let notice: string | undefined;
    let stallEvent: StructuralStallEvent | undefined = deniedStallEvent;
    if (pairSteps.length >= 3) {
      state.repeatHits += 1;
      state.lastNoticedStep = step;
      const stepsLabel = formatSteps(pairSteps.slice(-4));
      notice =
        `[runtime-observation] Identical call+output repeated ${pairSteps.length}x ` +
        `(steps ${stepsLabel}); observed state unchanged — advance to a different inspection or edit.`;
      if (!deniedStallEvent) {
        stallEvent = {
          sessionId,
          kind: 'repeat_notice',
          toolName: input.toolName,
          stepCount: step,
          repeatHits: state.repeatHits,
          steps: [...pairSteps],
          decisionKey: `structural_repeat:${pairKey.slice(0, 12)}:${pairSteps.length}`,
          notice,
        };
        this.onStructuralStall?.(stallEvent);
      }
    }

    return {
      callId,
      outputId,
      exempt: false,
      ...(notice ? { notice } : {}),
      ...(deniedNotice ? { deniedNotice } : {}),
      budgetFooter: this.formatBudgetFooter(sessionId, input.maxSteps),
      ...(stallEvent ? { stallEvent } : {}),
    };
  }

  /**
   * Finalizes the previous turn's sorted tool batch at the next `before_llm_call` boundary:
   * - Detects contiguous cycles of minimal period `k = 1..5` within a 10-batch sliding window
   *   (`k = 1`: >= 3x consecutive identical batch; `k = 2..5`: >= 2 full cycles)
   * - Detects non-contiguous identical `batchId` repeats (>= 3x)
   */
  finalizeBatch(sessionId: string): StructuralBatchFinalizeResult | undefined {
    const state = this.sessions.get(sessionId);
    if (!state) return undefined;
    if (state.currentBatch.length === 0) {
      // An empty step (pure text reply, exempt-only polling, or permission-only block)
      // breaks contiguous cycle detection so `A, B, empty, A, B` never falsely oscillates.
      state.recentBatches.length = 0;
      state.activeCycleKey = undefined;
      return undefined;
    }

    const step = Math.max(1, state.stepCount);
    const sortedEntries = state.currentBatch
      .map((item) => `${item.callId}:${item.outputId}`)
      .sort();
    const batchId = sha256Hex(stableJson(sortedEntries));
    state.currentBatch.length = 0;

    let occurrences = state.batchOccurrences.get(batchId);
    if (!occurrences) {
      occurrences = [];
      state.batchOccurrences.set(batchId, occurrences);
    }
    occurrences.push(step);

    state.recentBatches.push({ step, batchId });
    if (state.recentBatches.length > SLIDING_BATCH_WINDOW) {
      state.recentBatches.splice(0, state.recentBatches.length - SLIDING_BATCH_WINDOW);
    }

    const cycle = detectTrailingBatchCycle(state.recentBatches, MAX_CYCLE_PERIOD);
    if (cycle) {
      if (cycle.period >= 2) {
        if (state.activeCycleKey !== cycle.cycleKey) {
          state.activeCycleKey = cycle.cycleKey;
          state.repeatHits += 1;
          state.lastNoticedStep = step;
          const label = formatCycleLabel(cycle.cycleIds, cycle.repeats);
          const keyIds = cycle.cycleIds.map((id) => id.slice(0, 8)).join(':');
          const notice =
            `[runtime-observation] Identical ${label} call+output oscillation observed ` +
            `(k=${cycle.period}, steps ${formatSteps(cycle.cycleSteps)}); observed state unchanged — advance to a different inspection or edit.`;
          const stallEvent: StructuralStallEvent = {
            sessionId,
            kind: 'oscillation',
            stepCount: step,
            repeatHits: state.repeatHits,
            steps: [...cycle.cycleSteps],
            decisionKey: `structural_oscillation:${keyIds}:${state.repeatHits}`,
            notice,
          };
          this.onStructuralStall?.(stallEvent);
          return { batchId, period: cycle.period, notice, stallEvent };
        }
        return { batchId, period: cycle.period };
      }
      // Period k = 1 (A->A->A): skip emitting duplicate notice if single-call already noticed this step.
      if (state.activeCycleKey !== cycle.cycleKey && state.lastNoticedStep !== step) {
        state.activeCycleKey = cycle.cycleKey;
        state.repeatHits += 1;
        state.lastNoticedStep = step;
        const stepsLabel = formatSteps(cycle.cycleSteps);
        const notice =
          `[runtime-observation] Identical call+output batch repeated ${occurrences.length}x ` +
          `(k=1, steps ${stepsLabel}); observed state unchanged — advance to a different inspection or edit.`;
        const stallEvent: StructuralStallEvent = {
          sessionId,
          kind: 'batch_repeat',
          stepCount: step,
          repeatHits: state.repeatHits,
          steps: [...cycle.cycleSteps],
          decisionKey: `structural_batch_repeat:${batchId.slice(0, 12)}:${occurrences.length}`,
          notice,
        };
        this.onStructuralStall?.(stallEvent);
        return { batchId, period: 1, notice, stallEvent };
      }
      state.activeCycleKey = cycle.cycleKey;
      return { batchId, period: 1 };
    }

    state.activeCycleKey = undefined;

    // Check non-contiguous identical batchId >= 3x (skip emitting duplicate notice if single-call already noticed this step).
    if (occurrences.length >= 3 && state.lastNoticedStep !== step) {
      state.repeatHits += 1;
      state.lastNoticedStep = step;
      const stepsLabel = formatSteps(occurrences.slice(-4));
      const notice =
        `[runtime-observation] Identical call+output batch repeated ${occurrences.length}x ` +
        `(steps ${stepsLabel}); observed state unchanged — advance to a different inspection or edit.`;
      const stallEvent: StructuralStallEvent = {
        sessionId,
        kind: 'batch_repeat',
        stepCount: step,
        repeatHits: state.repeatHits,
        steps: [...occurrences],
        decisionKey: `structural_batch_repeat:${batchId.slice(0, 12)}:${occurrences.length}`,
        notice,
      };
      this.onStructuralStall?.(stallEvent);
      return { batchId, period: 1, notice, stallEvent };
    }

    return { batchId };
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}

export interface StructuralGuardsExtensionDeps {
  readonly getSessionStrategyOverride?: (
    sessionId: string,
  ) => SessionContextStrategyPayload | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly tracker?: StructuralGuardTracker;
  readonly loopStreakCrop?: Omit<LoopStreakCropOptions, 'exemptTools' | 'timestamp'> | false;
  readonly onStructuralStall?: (event: StructuralStallEvent) => void;
}

function appendTextToToolContent(
  content: readonly { readonly type: string; readonly text?: string }[] | undefined,
  suffix: string,
): { readonly content: AfterToolCallResult['content']; readonly mode: AppendedSuffixRecord['mode'] } {
  const existing = Array.isArray(content) ? [...content] : [];
  if (existing.length === 0) {
    return { content: [{ type: 'text', text: suffix }], mode: 'block' };
  }
  const last = existing[existing.length - 1]!;
  if (last.type === 'text' && typeof last.text === 'string') {
    if (last.text.length > 0) {
      existing[existing.length - 1] = { ...last, text: `${last.text}\n\n${suffix}` };
      return { content: existing as AfterToolCallResult['content'], mode: 'joined' };
    }
    existing[existing.length - 1] = { ...last, text: suffix };
    return { content: existing as AfterToolCallResult['content'], mode: 'replaced-empty' };
  }
  existing.push({ type: 'text', text: suffix });
  return { content: existing as AfterToolCallResult['content'], mode: 'block' };
}

/**
 * Strictly opt-in `AgentExtension` for Upgrade 2 (`--structural-guards` / `NCODE_STRUCTURAL_GUARDS=1`).
 * When disabled, every hook is an instant no-op so baseline runs remain byte-for-byte identical.
 */
export function createStructuralGuardsExtension(
  deps: StructuralGuardsExtensionDeps = {},
): AgentExtension {
  const tracker =
    deps.tracker ??
    new StructuralGuardTracker({
      ...(deps.onStructuralStall ? { onStructuralStall: deps.onStructuralStall } : {}),
    });

  const isActive = (sessionId: string): boolean =>
    isStructuralGuardsEnabled(deps.getSessionStrategyOverride?.(sessionId), deps.env);

  return {
    id: 'structural-guards',
    description:
      'Opt-in canonical repeat/oscillation guard (k=1..5 cycles, 3x notice, 4x REPEAT_CALL_BLOCKED, DENIED_REPEAT_BLOCKED, persistent loop_streak_crop) and constant-size [budget] tool-result footer.',
    init(api) {
      api.on('before_llm_call', (hookInput) => {
        if (!isActive(hookInput.sessionId)) return { type: 'continue' };
        const finalized = tracker.finalizeBatch(hookInput.sessionId);

        if (
          deps.loopStreakCrop !== false &&
          Array.isArray(hookInput.canonicalMessages) &&
          hookInput.canonicalMessages.length > 0
        ) {
          const plan = planLoopStreakCrop(hookInput.canonicalMessages, {
            ...(deps.loopStreakCrop ?? {}),
            exemptTools: tracker.getExemptTools(),
            appendedSuffixes: tracker.getAppendedSuffixes(hookInput.sessionId),
            timestamp: Date.now(),
          });
          if (plan && !tracker.hasAppliedCrop(hookInput.sessionId, plan.replacementId)) {
            const markerContent = finalized?.notice
              ? `${plan.marker.content}\n\n${finalized.notice}`
              : plan.marker.content;
            const marker = { ...plan.marker, content: markerContent };
            const messages = [...plan.messages];
            messages[plan.cropStartIndex] = marker as unknown as AgentMessage;
            log.info('structural guard proposed persistent loop_streak_crop', {
              sessionId: hookInput.sessionId,
              turnId: hookInput.turnId,
              replacementId: plan.replacementId,
              period: plan.period,
              cycleCount: plan.cycleCount,
              croppedStepCount: plan.croppedStepCount,
              croppedMessageCount: plan.croppedMessageCount,
            });
            return {
              type: 'replaceMessages',
              messages,
              metadata: {
                ...plan.metadata,
                summary: markerContent,
              },
              // Record cropCount only after durable history replacement actually commits.
              afterCommit: () => {
                tracker.recordLoopStreakCrop(hookInput.sessionId, plan);
                return undefined;
              },
            };
          }
        }

        if (!finalized?.notice) return { type: 'continue' };
        log.info('structural guard injected batch/oscillation observation', {
          sessionId: hookInput.sessionId,
          turnId: hookInput.turnId,
          batchId: finalized.batchId.slice(0, 12),
          kind: finalized.stallEvent?.kind,
          period: finalized.period,
        });
        return {
          type: 'appendMessage',
          message: {
            role: 'custom',
            customType: STRUCTURAL_GUARD_NOTICE_CUSTOM_TYPE,
            content: finalized.notice,
            display: false,
            timestamp: Date.now(),
          },
          reason: 'structural_guard_observation',
        };
      });

      api.on('after_llm_call', (hookInput) => {
        if (!isActive(hookInput.sessionId)) return { type: 'continue' };
        tracker.recordAssistantStep(hookInput.sessionId, hookInput.message?.usage);
        return { type: 'continue' };
      });

      api.on('before_tool_call', (toolContext, _signal, ctx) => {
        if (!isActive(ctx.sessionId)) return undefined;
        const parentToolCallId = (toolContext as { readonly parentToolCallId?: string })
          .parentToolCallId;
        if (parentToolCallId) return undefined;
        const toolName = toolContext.toolCall?.name;
        if (!toolName) return undefined;
        const args =
          toolContext.args ??
          (toolContext.toolCall as { readonly arguments?: unknown } | undefined)?.arguments;
        const verdict = tracker.beforeToolCall(ctx.sessionId, {
          toolName,
          args,
          turnId: ctx.turnId,
        });
        if (!verdict.blocked) return undefined;
        log.warn('structural guard blocked repeated tool call', {
          sessionId: ctx.sessionId,
          turnId: ctx.turnId,
          toolName,
          callId: verdict.callId.slice(0, 12),
          errorCode: verdict.errorCode,
        });
        return {
          block: true,
          reason: verdict.reason ?? REPEAT_CALL_BLOCKED_CODE,
        };
      });

      api.on('on_step_end', (event, ctx) => {
        if (!isActive(ctx.sessionId)) return;
        const blocked = event.blockedToolCalls;
        if (!Array.isArray(blocked) || blocked.length === 0) return;
        if (event.message.role !== 'assistant' || !Array.isArray(event.message.content)) return;
        const callsById = new Map<string, { readonly name: string; readonly arguments: unknown }>();
        for (const block of event.message.content) {
          if (block && typeof block === 'object' && block.type === 'toolCall') {
            callsById.set(block.id, { name: block.name, arguments: block.arguments });
          }
        }
        for (const entry of blocked) {
          if (entry.blockedBy !== 'permission') continue;
          const call = callsById.get(entry.toolCallId);
          if (!call) continue;
          tracker.recordDeniedCall(ctx.sessionId, {
            toolName: call.name,
            args: call.arguments,
            blockedBy: 'permission',
            turnId: ctx.turnId,
          });
        }
      });

      api.on('after_tool_call', (toolContext, _signal, ctx) => {
        if (!isActive(ctx.sessionId)) return undefined;
        const parentToolCallId = (toolContext as { readonly parentToolCallId?: string })
          .parentToolCallId;
        if (parentToolCallId) return undefined;
        const toolName = toolContext.toolCall?.name;
        if (!toolName) return undefined;
        const args =
          toolContext.args ??
          (toolContext.toolCall as { readonly arguments?: unknown } | undefined)?.arguments;
        const strategy = deps.getSessionStrategyOverride?.(ctx.sessionId);
        const envMaxSteps = parsePositiveIntEnv((deps.env ?? process.env).NCODE_MAX_STEPS);
        const maxSteps = strategy?.maxSteps ?? envMaxSteps;

        const outcome = tracker.afterToolCall(ctx.sessionId, {
          toolName,
          args,
          result: toolContext.result ?? {},
          isError: toolContext.isError,
          workspaceDir: ctx.workspaceDir,
          turnId: ctx.turnId,
          ...(maxSteps !== undefined ? { maxSteps } : {}),
        });

        const parts = [outcome.deniedNotice, outcome.notice, outcome.budgetFooter].filter(
          (part): part is string => typeof part === 'string' && part.length > 0,
        );
        const suffix = parts.join('\n\n');
        const appended = appendTextToToolContent(
          toolContext.result?.content as readonly { readonly type: string; readonly text?: string }[] | undefined,
          suffix,
        );
        const toolCallId = (toolContext.toolCall as { readonly id?: unknown } | undefined)?.id;
        if (typeof toolCallId === 'string' && toolCallId.length > 0) {
          tracker.recordAppendedSuffix(ctx.sessionId, toolCallId, {
            suffix,
            mode: appended.mode,
          });
        }
        return {
          content: appended.content,
        };
      });

      api.on('turn_end', (_event, ctx) => {
        if (!isActive(ctx.sessionId)) return;
        tracker.clearTurnDeniedCalls(ctx.sessionId);
      });
    },
  };
}
