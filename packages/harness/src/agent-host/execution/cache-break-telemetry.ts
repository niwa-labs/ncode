import { createHash } from 'node:crypto';
import { stableJson } from '@mavis/shared';

export type CacheBreakPiece =
  | 'system'
  | 'tools'
  | 'cache_control'
  | 'effort'
  | 'model'
  | 'history_prefix'
  | 'server_eviction';

export type CacheBreakToolChangeKind = 'added' | 'removed' | 'changed';

export interface CacheBreakToolChange {
  readonly name: string;
  readonly change: CacheBreakToolChangeKind;
}

export interface LlmRequestCacheFingerprint {
  readonly callNumber: number;
  readonly systemHash: string;
  readonly toolsHash: string;
  /** Per-tool definition hashes keyed by tool name (add/remove/change diffing). */
  readonly perToolHashes: Record<string, string>;
  /** Hash of explicit cache-control settings and any cache_control markers in the request. */
  readonly cacheControlHash: string;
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
  readonly changedTools: readonly CacheBreakToolChange[];
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly prevCacheReadTokens: number;
  /** Cached-input-token drop versus the preceding comparable request. */
  readonly cacheReadDropTokens: number;
  readonly cacheHitRatio: number;
  readonly prevMessageCount: number;
  readonly currMessageCount: number;
  readonly systemHashPrev: string;
  readonly systemHashCurr: string;
  readonly toolsHashPrev: string;
  readonly toolsHashCurr: string;
  readonly cacheControlHashPrev: string;
  readonly cacheControlHashCurr: string;
  readonly effortPrev: string;
  readonly effortCurr: string;
  readonly modelPrev: string;
  readonly modelCurr: string;
  readonly prefixHashPrev: string;
  readonly prefixHashCurr: string;
}

export interface CacheBreakPrepareTool {
  readonly name: string;
  readonly description?: string;
  readonly parameters?: unknown;
}

export interface CacheBreakPrepareInput {
  readonly systemPrompt: string;
  readonly tools: readonly CacheBreakPrepareTool[];
  /**
   * Explicit cache-control setting (for example the call's cacheRetention).
   * Provider wire transforms that inject cache_control run later (`onPayload`),
   * so those later markers are not visible at prepare time.
   */
  readonly cacheControl?: unknown;
  readonly effort?: string;
  readonly model: string;
  readonly messages: readonly unknown[];
}

export interface CacheBreakUsageInput {
  readonly inputTokens?: number;
  readonly cacheReadTokens?: number;
}

export const CACHE_BREAK_MIN_CACHE_READ_DROP_TOKENS = 2_000;

const MAX_TRACKED_SESSIONS = 256;

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const OMIT_MESSAGE_DETAIL_KEYS: ReadonlySet<string> = new Set(['details', 'timestamp', 'usage']);
const CACHE_CONTROL_KEYS: ReadonlySet<string> = new Set(['cache_control', 'cacheControl']);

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

function normalizeTool(tool: CacheBreakPrepareTool): {
  readonly name: string;
  readonly description: string;
  readonly parameters: unknown;
} {
  return {
    name: tool.name,
    description: tool.description ?? '',
    parameters: tool.parameters ?? null,
  };
}

function computePerToolHashes(tools: readonly CacheBreakPrepareTool[]): Record<string, string> {
  const hashes = new Map<string, string>();
  for (const tool of tools) {
    hashes.set(tool.name, sha256(stableSerialize(normalizeTool(tool))));
  }
  const perToolHashes: Record<string, string> = {};
  for (const name of [...hashes.keys()].sort()) {
    perToolHashes[name] = hashes.get(name)!;
  }
  return perToolHashes;
}

/**
 * Collects cache_control markers with their structural paths, sorted by key so
 * the result is independent of property insertion order. Moving or editing a
 * marker changes the hash; prompt text is never retained.
 */
function collectCacheControlMarkers(
  tools: readonly unknown[],
  messages: readonly unknown[],
): readonly (readonly [string, unknown])[] {
  const markers: Array<readonly [string, unknown]> = [];
  const ancestors = new WeakSet<object>();
  const visit = (value: unknown, path: string): void => {
    if (value === null || typeof value !== 'object') return;
    const object = value as object;
    if (ancestors.has(object)) return;
    ancestors.add(object);
    try {
      if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index += 1) {
          visit(value[index], `${path}[${index}]`);
        }
        return;
      }
      const record = value as Record<string, unknown>;
      for (const key of Object.keys(record).sort()) {
        const entry = record[key];
        if (CACHE_CONTROL_KEYS.has(key)) {
          markers.push([`${path}.${key}`, entry]);
        } else if (!(typeof record.role === 'string' && OMIT_MESSAGE_DETAIL_KEYS.has(key))) {
          visit(entry, `${path}.${key}`);
        }
      }
    } finally {
      ancestors.delete(object);
    }
  };
  visit(tools, 'tools');
  visit(messages, 'messages');
  return markers;
}

/**
 * Cache-control identity visible at prepare time: explicit cacheControl intent
 * (production passes cacheRetention) plus any markers already present in the
 * prepared tools/messages. Message metadata subtrees (`details`, `timestamp`,
 * `usage`) are skipped so large provider-invisible payloads stay off the hot
 * path and cannot pollute the hash. Wire markers injected by a later
 * `onPayload` transform are deliberately out of scope.
 */
function computeCacheControlHash(input: CacheBreakPrepareInput): string {
  return sha256(
    stableSerialize({
      control: input.cacheControl ?? null,
      markers: collectCacheControlMarkers(input.tools, input.messages),
    }),
  );
}

export function computeLlmRequestCacheFingerprint(
  input: CacheBreakPrepareInput,
  callNumber: number,
): LlmRequestCacheFingerprint {
  const systemHash = sha256(input.systemPrompt);
  const toolsHash = sha256(stableSerialize(input.tools.map(normalizeTool)));
  const perToolHashes = computePerToolHashes(input.tools);
  const cacheControlHash = computeCacheControlHash(input);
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
    perToolHashes,
    cacheControlHash,
    effort,
    model,
    messageCount: input.messages.length,
    prefixHash,
    prefixHashes,
  };
}

/**
 * Pure two-phase diff between consecutive Worker LLM request fingerprints.
 * Identifies exact changed piece(s) (`system | tools | cache_control | effort | model | history_prefix | server_eviction`)
 * whenever `callNumber > 1` and cached input tokens dropped by at least 2000
 * versus the preceding comparable request. Absolute input size and cache-hit
 * ratio do not gate diagnostics.
 */
export function evaluateCacheBreakDiagnostic(input: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly previous: LlmRequestCacheFingerprint | undefined;
  readonly current: LlmRequestCacheFingerprint;
  readonly usage: CacheBreakUsageInput | undefined;
  readonly previousUsage?: CacheBreakUsageInput;
  readonly minCacheReadDropTokens?: number;
}): CacheBreakDiagnosticEvent | undefined {
  const { sessionId, turnId, previous, current, usage } = input;
  if (!previous || current.callNumber <= 1 || !usage) return undefined;

  const inputTokens = nonNegativeFinite(usage.inputTokens) ?? 0;
  const cacheReadTokens = nonNegativeFinite(usage.cacheReadTokens);
  const prevCacheReadTokens = nonNegativeFinite(input.previousUsage?.cacheReadTokens);
  if (cacheReadTokens === undefined || prevCacheReadTokens === undefined) return undefined;
  const cacheReadDropTokens = prevCacheReadTokens - cacheReadTokens;
  const minDrop = input.minCacheReadDropTokens ?? CACHE_BREAK_MIN_CACHE_READ_DROP_TOKENS;
  if (cacheReadDropTokens < minDrop) return undefined;

  const totalPrompt = inputTokens + cacheReadTokens;
  const cacheHitRatio = totalPrompt > 0 ? cacheReadTokens / totalPrompt : 0;

  const previousToolHashes = previous.perToolHashes ?? {};
  const currentToolHashes = current.perToolHashes ?? {};
  const changedTools = diffToolHashes(previousToolHashes, currentToolHashes);

  const changedPieces: CacheBreakPiece[] = [];
  if (current.systemHash !== previous.systemHash) {
    changedPieces.push('system');
  }
  if (current.toolsHash !== previous.toolsHash) {
    changedPieces.push('tools');
  }
  if (current.cacheControlHash !== previous.cacheControlHash) {
    changedPieces.push('cache_control');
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
    changedTools,
    inputTokens,
    cacheReadTokens,
    prevCacheReadTokens,
    cacheReadDropTokens,
    cacheHitRatio: Number(cacheHitRatio.toFixed(4)),
    prevMessageCount: previous.messageCount,
    currMessageCount: current.messageCount,
    systemHashPrev: previous.systemHash.slice(0, 16),
    systemHashCurr: current.systemHash.slice(0, 16),
    toolsHashPrev: previous.toolsHash.slice(0, 16),
    toolsHashCurr: current.toolsHash.slice(0, 16),
    cacheControlHashPrev: previous.cacheControlHash.slice(0, 16),
    cacheControlHashCurr: current.cacheControlHash.slice(0, 16),
    effortPrev: previous.effort,
    effortCurr: current.effort,
    modelPrev: previous.model,
    modelCurr: current.model,
    prefixHashPrev: previous.prefixHash.slice(0, 16),
    prefixHashCurr: current.prefixHash.slice(0, 16),
  };
}

function nonNegativeFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : undefined;
}

function diffToolHashes(
  previous: Readonly<Record<string, string>>,
  current: Readonly<Record<string, string>>,
): CacheBreakToolChange[] {
  const changes: CacheBreakToolChange[] = [];
  const names = new Set([...Object.keys(previous), ...Object.keys(current)]);
  for (const name of [...names].sort()) {
    const previousHash = previous[name];
    const currentHash = current[name];
    if (previousHash === undefined) {
      if (currentHash !== undefined) changes.push({ name, change: 'added' });
    } else if (currentHash === undefined) {
      changes.push({ name, change: 'removed' });
    } else if (previousHash !== currentHash) {
      changes.push({ name, change: 'changed' });
    }
  }
  return changes;
}

interface SessionCacheState {
  callCount: number;
  previous?: LlmRequestCacheFingerprint;
  previousCacheReadTokens?: number;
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
    const previousUsage =
      state.previousCacheReadTokens !== undefined
        ? { cacheReadTokens: state.previousCacheReadTokens }
        : undefined;
    const diagnostic = input.isError
      ? undefined
      : evaluateCacheBreakDiagnostic({
          sessionId: input.sessionId,
          turnId: input.turnId,
          previous: state.previous,
          current,
          usage: input.usage,
          ...(previousUsage !== undefined ? { previousUsage } : {}),
        });
    if (!input.isError) {
      const cacheReadTokens = nonNegativeFinite(input.usage?.cacheReadTokens);
      // Fingerprint and usage sample are one paired baseline. Advance both only
      // when this response measured cached input tokens; otherwise the next
      // call would diff one request against another request's usage.
      if (cacheReadTokens !== undefined) {
        state.previous = current;
        state.previousCacheReadTokens = cacheReadTokens;
      }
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
