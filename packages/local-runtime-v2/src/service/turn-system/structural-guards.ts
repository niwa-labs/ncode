import { createHash } from 'node:crypto';

import type { AfterToolCallResult } from '@earendil-works/pi-agent-core';
import type { AgentExtension } from '@mavis/agent-runtime';
import { createLogger } from '@mavis/logging';
import type { SessionContextStrategyPayload } from '@mavis/protocol/local';
import { stableJson } from '@mavis/shared';

import { parseBoolEnv, parsePositiveIntEnv } from './env-parsing.js';
import { isWorkspaceRepoMutation } from './workspace-mutations.js';

export { stableJson };

const log = createLogger('ncode:structural-guards');

export const STRUCTURAL_GUARD_NOTICE_CUSTOM_TYPE = 'structural_guard_observation';
export const REPEAT_CALL_BLOCKED_CODE = 'REPEAT_CALL_BLOCKED';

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

const SLIDING_BATCH_WINDOW = 10;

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
  readonly kind: 'repeat_notice' | 'repeat_blocked' | 'batch_repeat' | 'oscillation';
  readonly toolName?: string;
  readonly stepCount: number;
  readonly repeatHits: number;
  readonly steps: readonly number[];
  readonly decisionKey: string;
  readonly notice: string;
}

export interface StructuralBeforeToolResult {
  readonly blocked: boolean;
  readonly errorCode?: typeof REPEAT_CALL_BLOCKED_CODE;
  readonly reason?: string;
  readonly callId: string;
  readonly stallEvent?: StructuralStallEvent;
}

export interface StructuralAfterToolResult {
  readonly callId: string;
  readonly outputId: string;
  readonly exempt: boolean;
  readonly notice?: string;
  readonly budgetFooter: string;
  readonly stallEvent?: StructuralStallEvent;
}

export interface StructuralBatchFinalizeResult {
  readonly batchId: string;
  readonly notice?: string;
  readonly stallEvent?: StructuralStallEvent;
}

interface UnchangedCallRecord {
  readonly outputId: string;
  readonly mutationEpoch: number;
  count: number;
  readonly steps: number[];
}

interface SessionStructuralState {
  stepCount: number;
  repoMutationCount: number;
  repeatHits: number;
  lastCacheHitPct: number;
  lastNoticedStep: number;
  readonly callOutputSteps: Map<string, number[]>;
  readonly unchangedCalls: Map<string, UnchangedCallRecord>;
  readonly currentBatch: { readonly callId: string; readonly outputId: string; readonly toolName: string }[];
  readonly batchOccurrences: Map<string, number[]>;
  readonly recentBatches: { readonly step: number; readonly batchId: string }[];
}

export interface StructuralGuardTrackerOptions {
  readonly exemptTools?: ReadonlySet<string>;
  readonly onStructuralStall?: (event: StructuralStallEvent) => void;
}

function formatSteps(steps: readonly number[]): string {
  return steps.map((s) => `s${s}`).join(', ');
}

/**
 * Pure structural per-session state machine for Upgrade 2:
 * - Canonical SHA-256 `(callId, outputId)` repeat tracking (3x notice, 4x `REPEAT_CALL_BLOCKED` short-circuit)
 * - 10-batch sliding-window `A -> B -> A -> B` oscillation detection (>= 2 full cycles)
 * - Explicitly typed polling-tool exemption
 * - Constant-size typed `[budget]` tool-result footer
 * Zero regexes, zero keyword matching, 100% canonical structural hashing.
 */
export class StructuralGuardTracker {
  private readonly sessions = new Map<string, SessionStructuralState>();
  private readonly exemptTools: ReadonlySet<string>;
  private readonly onStructuralStall?: (event: StructuralStallEvent) => void;

  constructor(options: StructuralGuardTrackerOptions = {}) {
    this.exemptTools = options.exemptTools ?? DEFAULT_EXEMPT_POLLING_TOOLS;
    this.onStructuralStall = options.onStructuralStall;
  }

  private ensureSession(sessionId: string): SessionStructuralState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = {
        stepCount: 0,
        repoMutationCount: 0,
        repeatHits: 0,
        lastCacheHitPct: 0,
        lastNoticedStep: -1,
        callOutputSteps: new Map(),
        unchangedCalls: new Map(),
        currentBatch: [],
        batchOccurrences: new Map(),
        recentBatches: [],
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  isExemptTool(toolName: string): boolean {
    return this.exemptTools.has(toolName.trim().toLowerCase());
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
    readonly lastCacheHitPct: number;
  } {
    const state = this.sessions.get(sessionId);
    if (!state) {
      return { stepCount: 0, repoMutationCount: 0, repeatHits: 0, lastCacheHitPct: 0 };
    }
    return {
      stepCount: state.stepCount,
      repoMutationCount: state.repoMutationCount,
      repeatHits: state.repeatHits,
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
   * Short-circuits on a 4th unchanged repeat of the exact same `callId` within the same
   * workspace mutation epoch (`REPEAT_CALL_BLOCKED`).
   */
  beforeToolCall(
    sessionId: string,
    input: { readonly toolName: string; readonly args: unknown },
  ): StructuralBeforeToolResult {
    const callId = computeToolCallSignature(input.toolName, input.args);
    if (this.isExemptTool(input.toolName)) {
      return { blocked: false, callId };
    }
    const state = this.ensureSession(sessionId);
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
   * workspace mutations, and formats the constant-size `[budget]` footer.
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
    },
  ): StructuralAfterToolResult {
    const state = this.ensureSession(sessionId);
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

    if (this.isExemptTool(input.toolName)) {
      return {
        callId,
        outputId,
        exempt: true,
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
    let stallEvent: StructuralStallEvent | undefined;
    if (pairSteps.length >= 3) {
      state.repeatHits += 1;
      state.lastNoticedStep = step;
      const stepsLabel = formatSteps(pairSteps.slice(-4));
      notice =
        `[runtime-observation] Identical call+output repeated ${pairSteps.length}x ` +
        `(steps ${stepsLabel}); observed state unchanged — advance to a different inspection or edit.`;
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

    return {
      callId,
      outputId,
      exempt: false,
      ...(notice ? { notice } : {}),
      budgetFooter: this.formatBudgetFooter(sessionId, input.maxSteps),
      ...(stallEvent ? { stallEvent } : {}),
    };
  }

  /**
   * Finalizes the previous turn's sorted tool batch at the next `before_llm_call` boundary:
   * - Detects identical `batchId` repeats (>= 3x)
   * - Detects `A -> B -> A -> B` oscillations (>= 2 full cycles) within a 10-batch sliding window
   */
  finalizeBatch(sessionId: string): StructuralBatchFinalizeResult | undefined {
    const state = this.sessions.get(sessionId);
    if (!state || state.currentBatch.length === 0) return undefined;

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

    // Check A -> B -> A -> B oscillation (>= 2 identical full cycles) in the 10-batch window.
    const recent = state.recentBatches;
    if (recent.length >= 4) {
      const b4 = recent[recent.length - 1]!;
      const b3 = recent[recent.length - 2]!;
      const b2 = recent[recent.length - 3]!;
      const b1 = recent[recent.length - 4]!;
      if (
        b4.batchId === b2.batchId &&
        b3.batchId === b1.batchId &&
        b4.batchId !== b3.batchId
      ) {
        state.repeatHits += 1;
        state.lastNoticedStep = step;
        const cycleSteps = [b1.step, b2.step, b3.step, b4.step];
        const notice =
          `[runtime-observation] Identical A->B->A->B call+output oscillation observed ` +
          `(steps ${formatSteps(cycleSteps)}); observed state unchanged — advance to a different inspection or edit.`;
        const stallEvent: StructuralStallEvent = {
          sessionId,
          kind: 'oscillation',
          stepCount: step,
          repeatHits: state.repeatHits,
          steps: cycleSteps,
          decisionKey: `structural_oscillation:${b1.batchId.slice(0, 8)}:${b2.batchId.slice(0, 8)}:${state.repeatHits}`,
          notice,
        };
        this.onStructuralStall?.(stallEvent);
        return { batchId, notice, stallEvent };
      }
    }

    // Check identical batchId >= 3x (skip emitting duplicate notice if single-call already noticed this step).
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
      return { batchId, notice, stallEvent };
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
  readonly onStructuralStall?: (event: StructuralStallEvent) => void;
}

function appendTextToToolContent(
  content: readonly { readonly type: string; readonly text?: string }[] | undefined,
  suffix: string,
): AfterToolCallResult['content'] {
  const existing = Array.isArray(content) ? [...content] : [];
  if (existing.length === 0) {
    return [{ type: 'text', text: suffix }];
  }
  const last = existing[existing.length - 1]!;
  if (last.type === 'text' && typeof last.text === 'string') {
    existing[existing.length - 1] = {
      ...last,
      text: last.text.length > 0 ? `${last.text}\n\n${suffix}` : suffix,
    };
    return existing as AfterToolCallResult['content'];
  }
  existing.push({ type: 'text', text: suffix });
  return existing as AfterToolCallResult['content'];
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
      'Opt-in canonical repeat/oscillation guard (3x notice, 4x REPEAT_CALL_BLOCKED) and constant-size [budget] tool-result footer.',
    init(api) {
      api.on('before_llm_call', (hookInput) => {
        if (!isActive(hookInput.sessionId)) return { type: 'continue' };
        const finalized = tracker.finalizeBatch(hookInput.sessionId);
        if (!finalized?.notice) return { type: 'continue' };
        log.info('structural guard injected batch/oscillation observation', {
          sessionId: hookInput.sessionId,
          turnId: hookInput.turnId,
          batchId: finalized.batchId.slice(0, 12),
          kind: finalized.stallEvent?.kind,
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
        const verdict = tracker.beforeToolCall(ctx.sessionId, { toolName, args });
        if (!verdict.blocked) return undefined;
        log.warn('structural guard blocked 4th unchanged repeat tool call', {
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
          ...(maxSteps !== undefined ? { maxSteps } : {}),
        });

        const suffix = outcome.notice
          ? `${outcome.notice}\n\n${outcome.budgetFooter}`
          : outcome.budgetFooter;
        const nextContent = appendTextToToolContent(
          toolContext.result?.content as readonly { readonly type: string; readonly text?: string }[] | undefined,
          suffix,
        );
        return {
          content: nextContent,
        };
      });
    },
  };
}
