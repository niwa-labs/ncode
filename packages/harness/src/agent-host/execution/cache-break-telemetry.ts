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
  /**
   * Hash of explicit cache-control settings and any cache_control markers in the
   * request. When the provider payload is observable through `onPayload`, the
   * wire-injected markers replace the prepared-view markers.
   */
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
   * Provider wire transforms that inject cache_control run later (`onPayload`);
   * those markers are observed from the provider payload where the transport
   * exposes it (see `SessionCacheBreakTracker.observeWirePayload`).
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
const CACHE_CONTROL_KEY_ORDER: readonly string[] = [...CACHE_CONTROL_KEYS].sort();

function stableSerialize(value: unknown, omitMessageDetails = false): string {
  return stableJson(
    value,
    omitMessageDetails
      ? {
          omitObjectKeys: omitMessageDetailKey,
        }
      : undefined,
  );
}

function omitMessageDetailKey(key: string, record: Readonly<Record<string, unknown>>): boolean {
  return typeof record.role === 'string' && OMIT_MESSAGE_DETAIL_KEYS.has(key);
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

function computeToolHashes(tools: readonly CacheBreakPrepareTool[]): {
  readonly toolsHash: string;
  readonly perToolHashes: Record<string, string>;
} {
  const serialized: string[] = [];
  const hashes = new Map<string, string>();
  for (const tool of tools) {
    const toolJson = stableSerialize(normalizeTool(tool));
    serialized.push(toolJson);
    hashes.set(tool.name, sha256(toolJson));
  }
  const perToolHashes: Record<string, string> = {};
  for (const name of [...hashes.keys()].sort()) {
    perToolHashes[name] = hashes.get(name)!;
  }
  // `stableSerialize(tools.map(normalizeTool))` is exactly the serialized
  // normalized tool objects in their request order; reuse those strings so
  // the default-on path serializes every tool definition once.
  return { toolsHash: sha256(`[${serialized.join(',')}]`), perToolHashes };
}

interface CachedShapeNodePrimitive {
  readonly kind: 'primitive';
  readonly value: unknown;
}

interface CachedShapeNodeArray {
  readonly kind: 'array';
  readonly items: readonly CachedShapeNode[];
}

interface CachedShapeNodeObject {
  readonly kind: 'object';
  readonly entries: readonly (readonly [string, CachedShapeNode])[];
}

type CachedShapeNode = CachedShapeNodePrimitive | CachedShapeNodeArray | CachedShapeNodeObject;

interface CachedMessageDigest {
  readonly hash: string;
  readonly shape: CachedShapeNode;
}

/**
 * Per-message content digests keyed by message identity. Prepared history
 * messages are immutable once committed (hooks and compaction replace arrays or
 * messages rather than editing prior records), so an unchanged message reuses
 * its digest instead of re-serializing and re-hashing on every call. The cached
 * structural shape is verified before reuse, which also catches an in-place
 * edit and recomputes the digest for the mutated message only.
 */
const messageDigestCache = new WeakMap<object, CachedMessageDigest>();

function digestMessage(message: unknown): string {
  if (message === null || typeof message !== 'object') {
    return sha256(stableSerialize(message, true));
  }
  const object = message as object;
  const cached = messageDigestCache.get(object);
  if (cached !== undefined && shapeMatches(object, cached.shape, new Set<object>())) {
    return cached.hash;
  }
  const hash = sha256(stableSerialize(object, true));
  const shape = buildShape(object, new Set<object>());
  if (shape === undefined) messageDigestCache.delete(object);
  else messageDigestCache.set(object, { hash, shape });
  return hash;
}

function buildShape(value: unknown, ancestors: Set<object>): CachedShapeNode | undefined {
  if (value === null || typeof value !== 'object') {
    return { kind: 'primitive', value };
  }
  const object = value as object;
  if (ancestors.has(object)) return undefined;
  ancestors.add(object);
  try {
    if (Array.isArray(value)) {
      const items: CachedShapeNode[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const item = buildShape(value[index], ancestors);
        if (item === undefined) return undefined;
        items.push(item);
      }
      return { kind: 'array', items };
    }
    const record = value as Record<string, unknown>;
    const entries: Array<readonly [string, CachedShapeNode]> = [];
    for (const key of Object.keys(record)) {
      if (omitMessageDetailKey(key, record)) continue;
      const entry = record[key];
      if (entry === undefined) continue;
      const shape = buildShape(entry, ancestors);
      if (shape === undefined) return undefined;
      entries.push([key, shape]);
    }
    return { kind: 'object', entries };
  } finally {
    ancestors.delete(object);
  }
}

function shapeMatches(
  value: unknown,
  shape: CachedShapeNode,
  ancestors: Set<object>,
): boolean {
  if (shape.kind === 'primitive') return Object.is(value, shape.value);
  if (value === null || typeof value !== 'object') return false;
  const object = value as object;
  if (ancestors.has(object)) return false;
  ancestors.add(object);
  try {
    if (shape.kind === 'array') {
      if (!Array.isArray(value) || value.length !== shape.items.length) return false;
      for (let index = 0; index < shape.items.length; index += 1) {
        if (!shapeMatches(value[index], shape.items[index]!, ancestors)) return false;
      }
      return true;
    }
    if (Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    let index = 0;
    for (const key of Object.keys(record)) {
      if (omitMessageDetailKey(key, record)) continue;
      const entry = record[key];
      if (entry === undefined) continue;
      const expected = shape.entries[index];
      if (expected === undefined || expected[0] !== key) return false;
      if (!shapeMatches(entry, expected[1], ancestors)) return false;
      index += 1;
    }
    return index === shape.entries.length;
  } finally {
    ancestors.delete(object);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Collects cache_control markers at the structural positions a provider puts
 * them in (system blocks, tool definitions, message records and their content
 * blocks, including nested tool-result content). Provider-invisible metadata
 * (`details`, `timestamp`, `usage`), base64 image payloads, tool schemas and
 * model-produced tool arguments are never walked, so a `cache_control` key
 * inside user/model data cannot masquerade as a breakpoint and the default-on
 * scan stays bounded. Moving or editing a real marker changes the hash; prompt
 * text is never retained.
 */
function collectCacheControlMarkers(input: {
  readonly system?: unknown;
  readonly tools: readonly unknown[];
  readonly messages: readonly unknown[];
}): readonly (readonly [string, unknown])[] {
  const markers: Array<readonly [string, unknown]> = [];
  const collectRecordMarkers = (record: Record<string, unknown>, path: string): void => {
    for (const key of CACHE_CONTROL_KEY_ORDER) {
      if (!Object.hasOwn(record, key)) continue;
      const entry = record[key];
      if (entry !== undefined) markers.push([`${path}.${key}`, entry]);
    }
  };
  const collectBlockMarkers = (blocks: unknown, path: string, depth: number): void => {
    if (!Array.isArray(blocks) || depth > 2) return;
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index];
      if (!isRecord(block)) continue;
      const blockPath = `${path}[${index}]`;
      collectRecordMarkers(block, blockPath);
      if (Array.isArray(block.content)) {
        collectBlockMarkers(block.content, `${blockPath}.content`, depth + 1);
      }
    }
  };
  if (Array.isArray(input.system)) {
    collectBlockMarkers(input.system, 'system', 0);
  } else if (isRecord(input.system)) {
    collectRecordMarkers(input.system, 'system');
  }
  for (let index = 0; index < input.tools.length; index += 1) {
    const tool = input.tools[index];
    if (isRecord(tool)) collectRecordMarkers(tool, `tools[${index}]`);
  }
  for (let index = 0; index < input.messages.length; index += 1) {
    const message = input.messages[index];
    if (!isRecord(message)) continue;
    const messagePath = `messages[${index}]`;
    collectRecordMarkers(message, messagePath);
    if (Array.isArray(message.content)) {
      collectBlockMarkers(message.content, `${messagePath}.content`, 0);
    }
  }
  return markers;
}

/**
 * Cache-control identity: explicit cacheControl intent (production passes
 * cacheRetention) plus markers present in the observed request view. At
 * prepare time only prepared tools/messages are visible; once the provider
 * payload is observed (`observeWirePayload`), the wire markers replace them.
 * Provider-invisible metadata (`details`, `timestamp`, `usage`) is never
 * scanned, so large payloads stay off the hot path and cannot pollute the hash.
 */
function computeCacheControlHash(input: {
  readonly control: unknown;
  readonly system?: unknown;
  readonly tools: readonly unknown[];
  readonly messages: readonly unknown[];
}): string {
  return sha256(
    stableSerialize({
      control: input.control ?? null,
      markers: collectCacheControlMarkers(input),
    }),
  );
}

/**
 * Hash of the cache-control markers actually present on the provider payload
 * after the request's own payload transform. Prefers the wire body over the
 * prepared view so transform-injected or relocated breakpoints are observed.
 */
function computeWireCacheControlHash(control: unknown, payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const system = payload['system'] ?? payload['instructions'];
  const tools = Array.isArray(payload['tools']) ? payload['tools'] : [];
  const messages = Array.isArray(payload['messages'])
    ? payload['messages']
    : Array.isArray(payload['input'])
      ? payload['input']
      : [];
  return computeCacheControlHash({ control, system, tools, messages });
}

export function computeLlmRequestCacheFingerprint(
  input: CacheBreakPrepareInput,
  callNumber: number,
): LlmRequestCacheFingerprint {
  const systemHash = sha256(input.systemPrompt);
  const { toolsHash, perToolHashes } = computeToolHashes(input.tools);
  const cacheControlHash = computeCacheControlHash({
    control: input.cacheControl,
    tools: input.tools,
    messages: input.messages,
  });
  const effort = input.effort?.trim() || 'default';
  const model = input.model;
  const prefixHashes: string[] = [];
  let rolling = '';
  for (const msg of input.messages) {
    const msgHash = digestMessage(msg);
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
  inflightCacheControl?: unknown;
}

/**
 * Bounded per-session two-phase cache-break tracker shared across turns of a Session.
 * Stores ONLY cryptographic hashes and message counts — zero prompt/secret retention.
 * The module-level digest cache is weak and holds no strong reference to a message.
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
    state.inflightCacheControl = input.cacheControl;
    return fingerprint;
  }

  /**
   * Updates the in-flight fingerprint with the cache-control markers of the
   * provider payload after the request's own transform. No-op when the call has
   * already settled or no payload observation is available.
   */
  observeWirePayload(sessionId: string, payload: unknown): void {
    const state = this.sessions.get(sessionId);
    if (!state?.inflight) return;
    const cacheControlHash = computeWireCacheControlHash(state.inflightCacheControl, payload);
    if (cacheControlHash === undefined || cacheControlHash === state.inflight.cacheControlHash) {
      return;
    }
    state.inflight = { ...state.inflight, cacheControlHash };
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
    state.inflightCacheControl = undefined;
    if (input.isError) return undefined;
    const cacheReadTokens = nonNegativeFinite(input.usage?.cacheReadTokens);
    // An unmeasured response must not advance the baseline fingerprint while
    // the cached-token sample stays behind: keep both as one measured baseline,
    // so the next measured call compares against the same request it measures
    // its token drop from.
    if (cacheReadTokens === undefined) return undefined;
    const previousUsage =
      state.previousCacheReadTokens !== undefined
        ? { cacheReadTokens: state.previousCacheReadTokens }
        : undefined;
    const diagnostic = evaluateCacheBreakDiagnostic({
      sessionId: input.sessionId,
      turnId: input.turnId,
      previous: state.previous,
      current,
      usage: input.usage,
      ...(previousUsage !== undefined ? { previousUsage } : {}),
    });
    state.previous = current;
    state.previousCacheReadTokens = cacheReadTokens;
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
