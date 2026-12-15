import { createHash } from 'node:crypto';
import { stableJson } from '@mavis/shared';

export type CacheBreakPiece =
  | 'system'
  | 'tools'
  | 'effort'
  | 'model'
  | 'history_prefix'
  | 'server_eviction';

export interface LlmRequestCacheFingerprint {
  readonly callNumber: number;
  readonly systemHash: string;
  readonly toolsHash: string;
  readonly effort: string;
  readonly model: string;
  readonly messageCount: number;
  readonly prefixHash: string;
  /** Incremental rolling SHA-256 of messages[0..i] for exact prefix-divergence pinpointing. */
  readonly prefixHashes: readonly string[];
}

export interface CacheBreakDiagnosticEvent {
  readonly event: 'cache_break_detected';
  readonly sessionId: string;
  readonly turnId: string;
  readonly callNumber: number;
  readonly changedPieces: readonly CacheBreakPiece[];
  readonly primaryCause: CacheBreakPiece;
  readonly firstDivergingIndex?: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheHitRatio: number;
  readonly prevMessageCount: number;
  readonly currMessageCount: number;
  readonly systemHashPrev: string;
  readonly systemHashCurr: string;
  readonly toolsHashPrev: string;
  readonly toolsHashCurr: string;
  readonly effortPrev: string;
  readonly effortCurr: string;
  readonly modelPrev: string;
  readonly modelCurr: string;
  readonly prefixHashPrev: string;
  readonly prefixHashCurr: string;
}

export interface CacheBreakPrepareInput {
  readonly systemPrompt: string;
  readonly tools: readonly {
    readonly name: string;
    readonly description?: string;
    readonly parameters?: unknown;
  }[];
  readonly effort?: string;
  readonly model: string;
  readonly messages: readonly unknown[];
}

export interface CacheBreakUsageInput {
  readonly inputTokens?: number;
  readonly cacheReadTokens?: number;
}

export const CACHE_BREAK_MIN_INPUT_TOKENS = 2_000;
export const CACHE_BREAK_HIT_RATIO_THRESHOLD = 0.8;

const MAX_TRACKED_SESSIONS = 256;

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const OMIT_MESSAGE_DETAIL_KEYS: ReadonlySet<string> = new Set(['details', 'timestamp', 'usage']);

function stableSerialize(value: unknown, omitMessageDetails = false): string {
  return stableJson(
    value,
    omitMessageDetails
      ? {
          omitObjectKeys: (key, record) =>
            typeof record.role === 'string' && OMIT_MESSAGE_DETAIL_KEYS.has(key),
        }
      : undefined,
  );
}

export function computeLlmRequestCacheFingerprint(
  input: CacheBreakPrepareInput,
  callNumber: number,
): LlmRequestCacheFingerprint {
  const systemHash = sha256(input.systemPrompt);
  const toolsHash = sha256(
    stableSerialize(
      input.tools.map((t) => ({
        name: t.name,
        description: t.description ?? '',
        parameters: t.parameters ?? null,
      })),
    ),
  );
  const effort = input.effort?.trim() || 'default';
  const model = input.model;
  const prefixHashes: string[] = [];
  let rolling = '';
  for (const msg of input.messages) {
    const msgHash = sha256(stableSerialize(msg, true));
    rolling = sha256(`${rolling}\u0000${msgHash}`);
    prefixHashes.push(rolling);
  }
  const prefixHash = prefixHashes.length > 0 ? prefixHashes[prefixHashes.length - 1]! : sha256('');
  return {
    callNumber,
    systemHash,
    toolsHash,
    effort,
    model,
    messageCount: input.messages.length,
    prefixHash,
    prefixHashes,
  };
}

/**
 * Pure two-phase diff between consecutive Worker LLM request fingerprints.
 * Identifies exact changed piece(s) (`system | tools | effort | model | history_prefix | server_eviction`)
 * whenever `callNumber > 1`, `inputTokens > 2000`, and `cacheReadTokens / (inputTokens + cacheReadTokens) < 0.80`.
 */
export function evaluateCacheBreakDiagnostic(input: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly previous: LlmRequestCacheFingerprint | undefined;
  readonly current: LlmRequestCacheFingerprint;
  readonly usage: CacheBreakUsageInput | undefined;
  readonly minInputTokens?: number;
  readonly hitRatioThreshold?: number;
}): CacheBreakDiagnosticEvent | undefined {
  const { sessionId, turnId, previous, current, usage } = input;
  if (!previous || current.callNumber <= 1 || !usage) return undefined;

  const inputTokens =
    typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens)
      ? Math.max(0, usage.inputTokens)
      : 0;
  const cacheReadTokens =
    typeof usage.cacheReadTokens === 'number' && Number.isFinite(usage.cacheReadTokens)
      ? Math.max(0, usage.cacheReadTokens)
      : 0;
  const minInput = input.minInputTokens ?? CACHE_BREAK_MIN_INPUT_TOKENS;
  const threshold = input.hitRatioThreshold ?? CACHE_BREAK_HIT_RATIO_THRESHOLD;

  if (inputTokens <= minInput) return undefined;
  const totalPrompt = inputTokens + cacheReadTokens;
  if (totalPrompt <= 0) return undefined;
  const cacheHitRatio = cacheReadTokens / totalPrompt;
  if (cacheHitRatio >= threshold) return undefined;

  const changedPieces: CacheBreakPiece[] = [];
  if (current.systemHash !== previous.systemHash) {
    changedPieces.push('system');
  }
  if (current.toolsHash !== previous.toolsHash) {
    changedPieces.push('tools');
  }
  if (current.effort !== previous.effort) {
    changedPieces.push('effort');
  }
  if (current.model !== previous.model) {
    changedPieces.push('model');
  }

  let firstDivergingIndex: number | undefined;
  const sharedLen = Math.min(previous.messageCount, current.messageCount);
  if (current.messageCount < previous.messageCount) {
    changedPieces.push('history_prefix');
    firstDivergingIndex = sharedLen;
    for (let i = 0; i < sharedLen; i += 1) {
      if (current.prefixHashes[i] !== previous.prefixHashes[i]) {
        firstDivergingIndex = i;
        break;
      }
    }
  } else if (
    previous.messageCount > 0 &&
    current.prefixHashes[previous.messageCount - 1] !== previous.prefixHash
  ) {
    changedPieces.push('history_prefix');
    for (let i = 0; i < previous.messageCount; i += 1) {
      if (current.prefixHashes[i] !== previous.prefixHashes[i]) {
        firstDivergingIndex = i;
        break;
      }
    }
  }

  if (changedPieces.length === 0) {
    changedPieces.push('server_eviction');
  }

  return {
    event: 'cache_break_detected',
    sessionId,
    turnId,
    callNumber: current.callNumber,
    changedPieces,
    primaryCause: changedPieces[0]!,
    ...(firstDivergingIndex !== undefined ? { firstDivergingIndex } : {}),
    inputTokens,
    cacheReadTokens,
    cacheHitRatio: Number(cacheHitRatio.toFixed(4)),
    prevMessageCount: previous.messageCount,
    currMessageCount: current.messageCount,
    systemHashPrev: previous.systemHash.slice(0, 16),
    systemHashCurr: current.systemHash.slice(0, 16),
    toolsHashPrev: previous.toolsHash.slice(0, 16),
    toolsHashCurr: current.toolsHash.slice(0, 16),
    effortPrev: previous.effort,
    effortCurr: current.effort,
    modelPrev: previous.model,
    modelCurr: current.model,
    prefixHashPrev: previous.prefixHash.slice(0, 16),
    prefixHashCurr: current.prefixHash.slice(0, 16),
  };
}

interface SessionCacheState {
  callCount: number;
  previous?: LlmRequestCacheFingerprint;
  inflight?: LlmRequestCacheFingerprint;
}

/**
 * Bounded per-session two-phase cache-break tracker shared across turns of a Session.
 * Stores ONLY cryptographic hashes and message counts — zero prompt/secret retention.
 */
export class SessionCacheBreakTracker {
  private readonly sessions = new Map<string, SessionCacheState>();

  prepareRequest(sessionId: string, input: CacheBreakPrepareInput): LlmRequestCacheFingerprint {
    let state = this.sessions.get(sessionId);
    if (!state) {
      if (this.sessions.size >= MAX_TRACKED_SESSIONS) {
        const oldestKey = this.sessions.keys().next().value;
        if (oldestKey !== undefined) this.sessions.delete(oldestKey);
      }
      state = { callCount: 0 };
      this.sessions.set(sessionId, state);
    }
    state.callCount += 1;
    const fingerprint = computeLlmRequestCacheFingerprint(input, state.callCount);
    state.inflight = fingerprint;
    return fingerprint;
  }

  settleResponse(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly usage?: CacheBreakUsageInput;
    readonly isError?: boolean;
  }): CacheBreakDiagnosticEvent | undefined {
    const state = this.sessions.get(input.sessionId);
    if (!state || !state.inflight) return undefined;
    const current = state.inflight;
    state.inflight = undefined;
    const diagnostic = input.isError
      ? undefined
      : evaluateCacheBreakDiagnostic({
          sessionId: input.sessionId,
          turnId: input.turnId,
          previous: state.previous,
          current,
          usage: input.usage,
        });
    if (!input.isError) {
      state.previous = current;
    }
    return diagnostic;
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}

export function isCacheBreakTelemetryEnvEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const truthy = (v: string | undefined): boolean => {
    if (!v) return false;
    const s = v.trim().toLowerCase();
    return s === '1' || s === 'true' || s === 'on' || s === 'yes';
  };
  return (
    truthy(env.NCODE_CACHE_BREAK_TELEMETRY) ||
    truthy(env.NCODE_CACHE_BREAK_LOG) ||
    truthy(env.NCODE_STRUCTURAL_GUARDS) ||
    truthy(env.NCODE_ADVISOR_LAB_LOG)
  );
}
