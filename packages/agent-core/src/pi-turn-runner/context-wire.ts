/**
 * Context-wire projection port (integration plan Ш4).
 *
 * The composition (`local-runtime-v2`) owns the memoized payload-assembly
 * pipeline (`ContextWirePipeline` over the wave-2 context packages). This
 * module is the ONLY bridge the turn runner needs: a structural port injected
 * on {@link RunTurnInput.contextWire}, plus the hydration of the projected
 * provider-bound records into the pi-ai messages the agent loop sends.
 *
 * `agent-core` deliberately imports neither the wire packages nor
 * `local-runtime-v2` (integration plan Ш4: "пайплайн внедряется через
 * опцию/hook из композиции, не прямым импортом"). Everything here is plain
 * data in, pi `Message` out.
 *
 * A projection may reject a request that exceeds the structured-image budget.
 * `project()` returning `undefined` or failing for other reasons degrades that
 * request to the legacy conversion; the payload is then assembled by
 * `projectAgentMessagesForModel` exactly as without the port, so a wire-mode
 * fault can never lose or corrupt provider context.
 *
 * @module
 */

import { projectAgentMessagesForModel } from './outbound-message-normalizer.js';
import { hasThinkingPrefixBinding } from './thinking-prefix-binding.js';
import type { SystemMessage } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, AssistantMessage, ImageContent, JsonObject, JsonValue, Message, Model, TextContent, ThinkingContent, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';
// The convert-to-llm marker contract (wave-0 item 0.5): the projection marks
// a structured image's position in the record text; hydration splits here.
import { imageBlockMarker, splitImageBlockMarkers } from '../../../convert-to-llm/src/index.js';

/** Assistant tool call of a projected record (provider shape). */
export interface ContextWireRecordToolCall {
  readonly id: string;
  readonly name: string;
  /** JSON-encoded arguments; byte-stable for identical stored payloads. */
  readonly arguments: string;
}

/** Assistant thinking/reasoning block of a projected record (optional). */
export interface ContextWireRecordThinking {
  readonly thinking: string;
  readonly thinkingSignature?: string;
  readonly redacted?: boolean;
  /** Optional source model provenance for cross-model/cross-API carryover checks. */
  readonly sourceApi?: string;
  readonly sourceProvider?: string;
  readonly sourceModel?: string;
}

/**
 * One provider-bound record of a context-wire payload. The wire projection
 * has already applied every payload-level rule (audit/control exclusion,
 * reminder tails, batch merging, image placeholders) — records arrive in
 * payload order and are sent in that order.
 */
export interface ContextWireRecord {
  /** Canonical source positions, including every member of a merged record. */
  readonly sourceIndexes?: readonly number[];
  readonly role: 'user' | 'assistant' | 'system' | 'toolResult';
  /**
   * Text content; non-resident images were already reduced to deterministic
   * placeholders. A RESIDENT image leaves an `imageBlockMarker` token here
   * (wave-0 item 0.5) and its bytes ride {@link ContextWireRecord.images}.
   */
  readonly text: string;
  /**
   * Structured RESIDENT image blocks of this record (wave-0 item 0.5, canon
   * 05 §2.5): hydration interleaves them with the text at the marker
   * positions, so the provider payload carries real image blocks. Absent on
   * the all-placeholder baseline.
   */
  readonly images?: readonly { readonly data: string; readonly mimeType: string }[];
  /** Assistant reasoning/thinking blocks with optional provider signature metadata. */
  readonly thinkingBlocks?: readonly ContextWireRecordThinking[];
  /** Assistant tool-call deltas (assistant records only). */
  readonly toolCalls?: readonly ContextWireRecordToolCall[];
  /** Provider token usage of the source canonical assistant message (when positive). */
  readonly usage?: AssistantMessage['usage'];
  /** Stop reason of the source canonical assistant message (when known). */
  readonly stopReason?: AssistantMessage['stopReason'];
  /** Tool-result correlation (`toolResult` records only). */
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly isError?: boolean;
  /**
   * Wall-clock of the source canonical message (Unix ms) when the projection
   * still knows it; `undefined` on merged/derived records.
   */
  readonly timestamp?: number;
}

/** A structured-image budget rejection must stop request preparation. */
export class ContextWireImageBudgetExceeded extends Error {
  constructor(cause: Error) {
    super(`${cause.message}. Reduce attached image data or compact the conversation.`, { cause });
    this.name = 'ContextWireImageBudgetExceeded';
  }
}

/** The projected payload for one provider request. */
export interface ContextWireRequest {
  readonly records: readonly ContextWireRecord[];
  /** Canonical window bytes, including structured image data when present. */
  readonly totalBytes: number;
}

/**
 * Host-owned context-wire projection injected on the runner input. Called
 * once per provider request from the pi `convertToLlm` seam; implementations
 * must be warm-path O(delta) (the composition-side pipeline memoizes the
 * per-entry stage and caches compiled segments).
 */
export interface ContextWireProjection {
  /** The payload for this request, or `undefined` to use the legacy conversion. */
  project(): ContextWireRequest | undefined;
  /** Observe every physical provider invocation, beneath host cache-warming wrappers. */
  wrapProviderStreamFn?(inner: StreamFn, call: { readonly turnId: string; readonly kind: 'agent' | 'compaction' }): StreamFn;
  /** Capture the actual normalized main request over its fully composed transport. */
  wrapStreamFn?(inner: StreamFn, main?: StreamFn): StreamFn;
  /** Called only after the canonical-history mutation has succeeded. */
  commitResponses?(messages: readonly unknown[]): Promise<void>;
}

/**
 * Hydrates one projected payload into the pi-ai messages the agent loop
 * sends. Deterministic: identical records produce identical messages except
 * for the assistant bookkeeping fields (`api`/`provider`/`model`), which come
 * from the active model. Timestamps fall back to `0` — the records are a
 * request-scoped re-rendering, and no payload semantics read them.
 */
export function contextWireMessages(
  request: ContextWireRequest,
  model: Model<Api>,
): Message[] {
  const messages: Message[] = [];
  for (const record of request.records) {
    switch (record.role) {
      case 'user':
        messages.push(userRecordMessage(record));
        break;
      case 'system':
        messages.push({ role: 'system', content: record.text, timestamp: record.timestamp ?? 0 });
        break;
      case 'assistant':
        messages.push(assistantRecordMessage(record, model));
        break;
      case 'toolResult':
        messages.push(toolResultRecordMessage(record));
        break;
    }
  }
  return messages;
}

/**
 * Splits a record's text into provider content blocks (wave-0 item 0.5):
 * structured resident images interleave with the text at their marker
 * positions. A marker without a matching image entry (a projection bug)
 * degrades to the raw marker text — visible, never silently dropped.
 */
function recordContentBlocks(
  record: ContextWireRecord,
): readonly (TextContent | ImageContent)[] {
  if (record.images === undefined || record.images.length === 0) {
    return record.text.length > 0 ? [{ type: 'text', text: record.text }] : [];
  }
  const { segments, imageIndexes } = splitImageBlockMarkers(record.text);
  const blocks: (TextContent | ImageContent)[] = [];
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (segment.length > 0) blocks.push({ type: 'text', text: segment });
    const imageIndex = imageIndexes[index];
    if (imageIndex === undefined) continue;
    const image = record.images[imageIndex];
    if (image === undefined) {
      // The marker names an image the record does not carry: keep the marker
      // visible instead of silently dropping the position.
      blocks.push({ type: 'text', text: imageBlockMarker(imageIndex) });
      continue;
    }
    blocks.push({ type: 'image', data: image.data, mimeType: image.mimeType });
  }
  return blocks;
}

/**
 * Hydrates a projected payload while preserving the transcript's system
 * messages.
 *
 * The pi agent encodes the system prompt AND the tool declarations in
 * transcript system messages (`createInitialSystemMessage` plus
 * `declareToolChanges` deltas), and the provider request is shaped from those
 * same messages downstream (`normalizeContext` → `getInitialSystemMessage`
 * reads the prompt, `getCurrentTools` folds the tool deltas). The wire window
 * carries only conversation records, so replacing the transcript with the
 * projection alone would send the request with no system prompt and no tools
 * — the model would answer toolless. Runtime tool declarations remain ahead
 * of the projected records. Canonical named-section updates are reinserted
 * at their source positions so they do not rewrite earlier conversation.
 */
export function contextWireRequestMessages(
  transcript: readonly AgentMessage[],
  request: ContextWireRequest,
  model: Model<Api>,
): Message[] {
  const runtimeSystems = transcript.filter((message): message is SystemMessage => message.role === 'system' && message.sections === undefined);
  const canonical = transcript.filter((message) => message.role !== 'system' || message.sections !== undefined);
  const preserveThinking =
    hasThinkingPrefixBinding(model) ||
    (model.reasoning === true && model.api === 'anthropic-messages');
  const effectiveRequest: ContextWireRequest = {
    ...request,
    records: request.records.map((record) =>
      reconcileRecordCanonicalMetadata(
        reconcileRecordThinkingBlocks(record, canonical, model, preserveThinking),
        canonical,
      ),
    ),
  };
  const patches = canonical.flatMap((message, index) =>
    message.role === 'system' && message.sections !== undefined ? [{ message, index }] : []);
  if (patches.length === 0) return [...runtimeSystems, ...contextWireMessages(effectiveRequest, model)];
  // Never guess a chronological position for a projection without source anchors.
  if (effectiveRequest.records.some((record) => !record.sourceIndexes?.length)) {
    return projectAgentMessagesForModel(transcript, model).messages;
  }
  const result: Message[] = [...runtimeSystems];
  let next = 0;
  for (const record of effectiveRequest.records) {
    const start = Math.min(...record.sourceIndexes!);
    while (next < patches.length && patches[next]!.index <= start) {
      result.push(patches[next++]!.message);
    }
    result.push(...contextWireMessages({ records: [record], totalBytes: 0 }, model));
  }
  result.push(...patches.slice(next).map(({ message }) => message));
  return result;
}

function isUsableThinkingBlock(block: {
  readonly thinking: string;
  readonly thinkingSignature?: string;
  readonly redacted?: boolean;
}): boolean {
  return (
    block.thinking.length > 0 ||
    block.redacted === true ||
    typeof block.thinkingSignature === 'string'
  );
}

function isCompatibleThinkingProvenance(
  provenance: {
    readonly api?: unknown;
    readonly provider?: unknown;
    readonly model?: unknown;
  },
  model: Model<Api>,
): boolean {
  if (typeof provenance.api === 'string' && provenance.api !== model.api) {
    return false;
  }
  if (
    typeof provenance.provider === 'string' &&
    typeof provenance.model === 'string' &&
    (provenance.provider !== model.provider || provenance.model !== model.id)
  ) {
    return false;
  }
  return true;
}

function reconcileRecordThinkingBlocks(
  record: ContextWireRecord,
  canonical: readonly AgentMessage[],
  model: Model<Api>,
  preserveThinking: boolean,
): ContextWireRecord {
  if (record.role !== 'assistant') return record;
  if (!preserveThinking) {
    if (!record.thinkingBlocks?.length) return record;
    const { thinkingBlocks: _omitted, ...rest } = record;
    return rest;
  }
  if (record.thinkingBlocks && record.thinkingBlocks.length > 0) {
    const filtered = record.thinkingBlocks.filter(
      (block) =>
        isUsableThinkingBlock(block) &&
        isCompatibleThinkingProvenance(
          {
            api: block.sourceApi,
            provider: block.sourceProvider,
            model: block.sourceModel,
          },
          model,
        ),
    );
    if (filtered.length === record.thinkingBlocks.length) return record;
    if (filtered.length > 0) return { ...record, thinkingBlocks: filtered };
    const { thinkingBlocks: _omitted, ...rest } = record;
    return rest;
  }
  return attachCanonicalThinkingBlocks(record, canonical, model);
}

function extractThinkingFromAssistantMessage(
  source: AgentMessage,
  model: Model<Api>,
): ContextWireRecordThinking[] {
  if (source.role !== 'assistant' || !Array.isArray(source.content)) return [];
  if (
    !isCompatibleThinkingProvenance(
      {
        api: Reflect.get(source, 'api'),
        provider: Reflect.get(source, 'provider'),
        model: Reflect.get(source, 'model'),
      },
      model,
    )
  ) {
    return [];
  }
  const thinkingBlocks: ContextWireRecordThinking[] = [];
  for (const block of source.content) {
    if (!block || typeof block !== 'object') continue;
    const typed = block as Partial<ThinkingContent> & { readonly type?: unknown };
    if (typed.type !== 'thinking' || typeof typed.thinking !== 'string') continue;
    const candidate: ContextWireRecordThinking = {
      thinking: typed.thinking,
      ...(typeof typed.thinkingSignature === 'string'
        ? { thinkingSignature: typed.thinkingSignature }
        : {}),
      ...(typed.redacted === true ? { redacted: true } : {}),
    };
    if (!isUsableThinkingBlock(candidate)) continue;
    thinkingBlocks.push(candidate);
  }
  return thinkingBlocks;
}

/**
 * Fallback canonical thinking attachment when a wire producer did not carry
 * content-addressed `thinkingBlocks` directly on the record. Prefers direct
 * `sourceIndexes` lookup and falls back to `toolCallId` matching if
 * request-only `beforeLlmCall` injections shifted transcript indices.
 */
function attachCanonicalThinkingBlocks(
  record: ContextWireRecord,
  canonical: readonly AgentMessage[],
  model: Model<Api>,
): ContextWireRecord {
  if (record.role !== 'assistant' || (record.thinkingBlocks && record.thinkingBlocks.length > 0)) {
    return record;
  }
  const thinkingBlocks: ContextWireRecordThinking[] = [];
  let matchedAssistant = false;
  if (record.sourceIndexes?.length) {
    for (const idx of record.sourceIndexes) {
      const source = canonical[idx];
      if (!source || source.role !== 'assistant') continue;
      matchedAssistant = true;
      thinkingBlocks.push(...extractThinkingFromAssistantMessage(source, model));
    }
  }
  if (!matchedAssistant && record.toolCalls?.length) {
    const wantedIds = new Set(record.toolCalls.map((call) => call.id).filter(Boolean));
    if (wantedIds.size > 0) {
      for (const source of canonical) {
        if (source.role !== 'assistant' || !Array.isArray(source.content)) continue;
        const hasMatch = source.content.some(
          (block) =>
            block &&
            typeof block === 'object' &&
            Reflect.get(block, 'type') === 'toolCall' &&
            typeof Reflect.get(block, 'id') === 'string' &&
            wantedIds.has(String(Reflect.get(block, 'id'))),
        );
        if (!hasMatch) continue;
        thinkingBlocks.push(...extractThinkingFromAssistantMessage(source, model));
        break;
      }
    }
  }
  return thinkingBlocks.length > 0 ? { ...record, thinkingBlocks } : record;
}

const VALID_ASSISTANT_STOP_REASONS = new Set<AssistantMessage['stopReason']>([
  'stop',
  'length',
  'toolUse',
  'error',
  'aborted',
]);

function positiveUsageTotal(usage: unknown): number {
  if (!usage || typeof usage !== 'object') return 0;
  const record = usage as Record<string, unknown>;
  const input = typeof record.input === 'number' && Number.isFinite(record.input) && record.input > 0 ? record.input : 0;
  const output = typeof record.output === 'number' && Number.isFinite(record.output) && record.output > 0 ? record.output : 0;
  const cacheRead =
    typeof record.cacheRead === 'number' && Number.isFinite(record.cacheRead) && record.cacheRead > 0
      ? record.cacheRead
      : 0;
  const cacheWrite =
    typeof record.cacheWrite === 'number' && Number.isFinite(record.cacheWrite) && record.cacheWrite > 0
      ? record.cacheWrite
      : 0;
  const sum = input + output + cacheRead + cacheWrite;
  if (sum > 0) return sum;
  const total =
    typeof record.totalTokens === 'number' && Number.isFinite(record.totalTokens) && record.totalTokens > 0
      ? record.totalTokens
      : 0;
  return total;
}

function normalizePositiveUsage(usage: unknown): AssistantMessage['usage'] | undefined {
  const total = positiveUsageTotal(usage);
  if (total <= 0 || !usage || typeof usage !== 'object') return undefined;
  const raw = usage as Partial<AssistantMessage['usage']>;
  const nonNeg = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
  const input = nonNeg(raw.input);
  const output = nonNeg(raw.output);
  const cacheRead = nonNeg(raw.cacheRead);
  const cacheWrite = nonNeg(raw.cacheWrite);
  const rawCost = raw.cost && typeof raw.cost === 'object' ? raw.cost : undefined;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: nonNeg(raw.totalTokens) > 0 ? nonNeg(raw.totalTokens) : input + output + cacheRead + cacheWrite,
    cost: {
      input: nonNeg(rawCost?.input),
      output: nonNeg(rawCost?.output),
      cacheRead: nonNeg(rawCost?.cacheRead),
      cacheWrite: nonNeg(rawCost?.cacheWrite),
      total: nonNeg(rawCost?.total),
    },
  };
}

function positiveTimestampOf(message: AgentMessage | undefined): number | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const ts = Reflect.get(message, 'timestamp');
  return typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? ts : undefined;
}

function findMatchingCanonicalAssistant(
  record: ContextWireRecord,
  canonical: readonly AgentMessage[],
): AgentMessage | undefined {
  if (record.sourceIndexes?.length) {
    for (let i = record.sourceIndexes.length - 1; i >= 0; i -= 1) {
      const source = canonical[record.sourceIndexes[i]!];
      if (source && source.role === 'assistant') return source;
    }
  }
  if (record.toolCalls?.length) {
    const wantedIds = new Set(record.toolCalls.map((call) => call.id).filter(Boolean));
    if (wantedIds.size > 0) {
      for (let i = canonical.length - 1; i >= 0; i -= 1) {
        const source = canonical[i];
        if (!source || source.role !== 'assistant' || !Array.isArray(source.content)) continue;
        const matched = source.content.some(
          (block) =>
            block &&
            typeof block === 'object' &&
            Reflect.get(block, 'type') === 'toolCall' &&
            typeof Reflect.get(block, 'id') === 'string' &&
            wantedIds.has(String(Reflect.get(block, 'id'))),
        );
        if (matched) return source;
      }
    }
  }
  return undefined;
}

/**
 * Preserves real provider usage, stopReason, and canonical timestamps on
 * wire-projected records so downstream pi-ai context-window estimators
 * (`clampMaxTokensToContext` -> `estimateContextTokens`) keep the real
 * provider usage anchor instead of falling back to an unanchored `chars/3.5`
 * heuristic that can starve `max_tokens` down to 1 token.
 */
function reconcileRecordCanonicalMetadata(
  record: ContextWireRecord,
  canonical: readonly AgentMessage[],
): ContextWireRecord {
  const existingTimestamp =
    typeof record.timestamp === 'number' && Number.isFinite(record.timestamp) && record.timestamp > 0
      ? record.timestamp
      : undefined;

  if (record.role !== 'assistant') {
    if (existingTimestamp !== undefined || !record.sourceIndexes?.length) return record;
    let latestTimestamp: number | undefined;
    for (const idx of record.sourceIndexes) {
      const ts = positiveTimestampOf(canonical[idx]);
      if (ts !== undefined && (latestTimestamp === undefined || ts > latestTimestamp)) {
        latestTimestamp = ts;
      }
    }
    return latestTimestamp !== undefined ? { ...record, timestamp: latestTimestamp } : record;
  }

  const source = findMatchingCanonicalAssistant(record, canonical);
  if (!source) return record;

  const usage =
    normalizePositiveUsage(record.usage) ??
    normalizePositiveUsage(Reflect.get(source, 'usage'));
  const rawStopReason = Reflect.get(source, 'stopReason');
  const stopReason =
    record.stopReason ??
    (typeof rawStopReason === 'string' &&
    VALID_ASSISTANT_STOP_REASONS.has(rawStopReason as AssistantMessage['stopReason'])
      ? (rawStopReason as AssistantMessage['stopReason'])
      : undefined);
  const timestamp = existingTimestamp ?? positiveTimestampOf(source);

  if (
    usage === record.usage &&
    stopReason === record.stopReason &&
    timestamp === record.timestamp
  ) {
    return record;
  }
  return {
    ...record,
    ...(usage !== undefined ? { usage } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
  };
}

function userRecordMessage(record: ContextWireRecord): UserMessage {
  return {
    role: 'user',
    content: [...recordContentBlocks(record)],
    timestamp: record.timestamp ?? 0,
  };
}

function assistantRecordMessage(record: ContextWireRecord, model: Model<Api>): AssistantMessage {
  const content: AssistantMessage['content'] = [];
  for (const thought of record.thinkingBlocks ?? []) {
    content.push({
      type: 'thinking',
      thinking: thought.thinking,
      ...(thought.thinkingSignature !== undefined
        ? { thinkingSignature: thought.thinkingSignature }
        : {}),
      ...(thought.redacted === true ? { redacted: true } : {}),
    });
  }
  if (record.text.length > 0) content.push({ type: 'text', text: record.text });
  for (const call of record.toolCalls ?? []) {
    content.push({ type: 'toolCall', id: call.id, name: call.name, arguments: decodeArguments(call.arguments) });
  }
  const usage = normalizePositiveUsage(record.usage) ?? {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason: record.stopReason ?? (record.toolCalls?.length ? 'toolUse' : 'stop'),
    timestamp: record.timestamp ?? 0,
  };
}

function toolResultRecordMessage(record: ContextWireRecord): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId: record.toolCallId ?? '',
    toolName: record.toolName ?? '',
    content: [...recordContentBlocks(record)],
    isError: record.isError === true,
    timestamp: record.timestamp ?? 0,
  };
}

/** Tool-call arguments travel JSON-encoded; a corrupt string stays visible. */
function decodeArguments(encoded: string): JsonObject {
  try {
    const parsed = JSON.parse(encoded) as JsonValue;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      // JSON.parse output is JSON by construction — pi toolCall `arguments`
      // carry `JsonObject`.
      return parsed as JsonObject;
    }
    return { value: parsed ?? null };
  } catch {
    return { raw: encoded };
  }
}
