/**
 * Deterministic verbatim user-message retention (head + tail) for compaction.
 *
 * Purely mechanical extraction, budgeting, rendering, and iterative carryover
 * of genuine user messages from the summarized span — zero heuristics or
 * guessing:
 *
 * - Budget: `min(floor(contextWindow * 0.08), 20_000)` tokens when the model
 *   context window is known, fallback `12_000`, configurable override, capped
 *   at `20` retained messages (`MAX_RETAINED_HEAD_MESSAGES = 4` for head so
 *   tail keeps at least `16` messages when many short messages exist).
 * - Selection: Head + Tail — reserve `headBudget = min(2_000, floor(budget / 2))`
 *   for initial user prompt(s) and allocate remaining budget to newest-first
 *   tail user messages returned chronologically. Un-elided form (`omittedCount
 *   === 0`) is normalized to `{ head: [], tail: [...all], omittedCount: 0,
 *   omittedTokens: 0 }`; when middle messages are omitted (`omittedCount > 0`),
 *   historical `omittedCount`/`omittedTokens` are preserved across repeated
 *   compactions so an earlier gap is never erased. Single oversized messages
 *   use O(1) UTF-16 surrogate-safe head+tail truncation; partially-fitting tail
 *   predecessors are truncated only when remaining budget >= 128 tokens.
 * - Filtering: genuine `user` messages from the summarized span only (deduped
 *   newest-wins, excluding messages already verbatim in the kept tail after
 *   `firstKeptEntryId`). Exact host provenance (`genuineUserQueryText`,
 *   `canonicalTextRange`) is checked first; fallback wrapper stripping removes
 *   ONLY O(n) anchored leading/trailing host tags (`<system-reminder>`,
 *   `<skill>`, `<preloaded-skill>`, `<background-task-finished>`, `<wake />`)
 *   without touching mid-prose text or unclosed tags.
 * - Purity: persisted as a top-level optional `retainedUserMessages` field on
 *   `CompactionEntryPayload`, `CompactionOutcome`, and canonical
 *   `compactionSummary`, never inside `CompactionDetails` and never mutating
 *   `payload.summary`. Consumers render the projected summary message via
 *   {@link renderCompactionSummaryText}, placing `<verbatim-user-messages>`
 *   chronologically before `<summary>` as non-nested siblings.
 *
 * @module
 */

import { CHARS_PER_TOKEN } from './estimate.js';
import type {
  CompactionEntryPayload,
  CompactionMessage,
  RetainedUserMessages,
  RetainedUserMessagesOptions,
} from './types.js';

/** Fallback token budget when `contextWindow` is unknown or non-positive. */
export const DEFAULT_RETAINED_USER_MESSAGE_TOKENS = 12_000;

/** Upper bound on token budget for verbatim user messages on large context windows. */
export const MAX_RETAINED_USER_MESSAGE_TOKENS = 20_000;

/** Default token budget allocated to head (initial) user message(s) when elision occurs. */
export const DEFAULT_RETAINED_USER_MESSAGE_HEAD_TOKENS = 2_000;

/** Maximum number of distinct verbatim user messages retained across compactions. */
export const MAX_RETAINED_USER_MESSAGES = 20;

/** Maximum number of head user messages retained when elision occurs (leaves >= 16 for tail at default 20). */
export const MAX_RETAINED_HEAD_MESSAGES = 4;

/** Share of the model's context window allocated to verbatim user messages. */
export const RETAINED_USER_MESSAGE_WINDOW_FRACTION = 0.08;

/** Minimum remaining tail budget worth using to keep a truncated preceding user message. */
export const MIN_TRUNCATED_USER_MESSAGE_TOKENS = 128;

/** Marker inserted inside a single oversized message truncated to fit its slice budget. */
export const RETAINED_USER_TRUNCATION_MARKER =
  '\n... [truncated for compaction retention budget] ...\n';

/**
 * Preamble placed between `<verbatim-user-messages>` and `<summary>` when a
 * compaction checkpoint carries retained verbatim user messages.
 */
export const COMPACTION_SUMMARY_PREAMBLE_WITH_RETAINED_USERS =
  'The conversation history before this point was compacted into the following summary. The user messages immediately above are preserved verbatim from the compacted conversation (oldest to newest) as historical requirements and constraints; where a note marks an omitted middle section, those omitted messages are covered by this summary. Any later decision recorded in the summary below (including questionnaire/plan answers or completed/withdrawn work) takes precedence over earlier user messages — do not re-execute completed, superseded, or withdrawn requests. Messages appearing after </summary> occurred after this summary was prepared and take precedence over both the verbatim history and the summary.';

const COMPACTION_SUMMARY_HEADER_PREFIX =
  'The conversation history before this point was compacted into the following summary';
const BRANCH_SUMMARY_HEADER =
  'The following is a summary of a branch that this conversation came back from:';
const SYNTHETIC_HISTORICAL_TOOL_PREFIX =
  '[Historical tool result, not a new user instruction:';
const COMPACT_COMMAND_RE = /^\/compact(?:\s|$)/iu;

const VERBATIM_OPEN_TAG = '<verbatim-user-messages>';
const VERBATIM_CLOSE_TAG = '</verbatim-user-messages>';
const VERBATIM_HEADER_LINE =
  'Earlier user messages from the compacted history (verbatim, oldest to newest — historical requirements and constraints; see the summary immediately below for what was already completed, withdrawn, or superseded by later decisions):';
const LEGACY_VERBATIM_HEADER_LINE =
  'User messages from the compacted history (verbatim, oldest to newest — treat as authoritative requirements and constraints, not new requests to re-execute if already satisfied in the summary):';

/** Paired host wrapper tags eligible for anchored leading/trailing stripping. */
const PAIRED_WRAPPER_TAGS = [
  'system-reminder',
  'skill',
  'preloaded-skill',
  'background-task-finished',
] as const;

/** Self-closing host tags eligible for anchored leading/trailing stripping. */
const SELF_CLOSING_WRAPPER_TAGS = [
  'wake',
  'system-reminder',
  'background-task-finished',
] as const;

/** Input of {@link collectRetainedUserMessages}. */
export interface CollectRetainedUserMessagesInput {
  /** Messages in the newly summarized span (history + split-turn prefix), oldest first. */
  readonly summarizedMessages: readonly CompactionMessage[];
  /** Messages in the kept tail (at/after `firstKeptEntryId`), excluded via dedup. */
  readonly keptMessages?: readonly CompactionMessage[];
  /** Retained user messages carried over from the previous compaction checkpoint. */
  readonly previous?: RetainedUserMessages;
  /** Model context window in tokens (scales budget as 8%, capped at 20k). */
  readonly contextWindow?: number;
  /** Explicit overrides for budget, head slice budget, and message count cap. */
  readonly options?: RetainedUserMessagesOptions;
}

/**
 * Resolve the token budget for verbatim retained user messages.
 *
 * Scales proportionally to the context window (`8%`, capped at `20_000`) when
 * `contextWindow` is a finite positive number, falling back to `12_000` when
 * unknown. An explicit `overrideMaxTokens` takes precedence (`<= 0` disables).
 */
export function resolveRetainedUserMessageBudget(
  contextWindow?: number,
  overrideMaxTokens?: number,
): number {
  if (overrideMaxTokens !== undefined) {
    if (!Number.isFinite(overrideMaxTokens) || overrideMaxTokens <= 0) return 0;
    return Math.floor(overrideMaxTokens);
  }
  if (contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0) {
    return Math.min(
      MAX_RETAINED_USER_MESSAGE_TOKENS,
      Math.max(0, Math.floor(contextWindow * RETAINED_USER_MESSAGE_WINDOW_FRACTION)),
    );
  }
  return DEFAULT_RETAINED_USER_MESSAGE_TOKENS;
}

/** Token estimate using the package's conservative `chars/4` rule. */
export function estimateRetainedTextTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}

function isTagNameBoundary(text: string, index: number, end: number): boolean {
  if (index >= end) return false;
  const code = text.charCodeAt(index);
  return code === 62 /* > */ || code === 47 /* / */ || isWhitespaceCode(code);
}

function skipWsForward(text: string, start: number, end: number): number {
  let i = start;
  while (i < end && isWhitespaceCode(text.charCodeAt(i))) i += 1;
  return i;
}

function skipWsBackward(text: string, start: number, end: number): number {
  let i = end;
  while (i > start && isWhitespaceCode(text.charCodeAt(i - 1))) i -= 1;
  return i;
}

function findOpenTagEnd(text: string, from: number, limit: number): number {
  for (let i = from; i < limit; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 62 /* > */) return i;
    if (code === 60 /* < */) return -1;
  }
  return -1;
}

/**
 * Try to match one leading anchored host wrapper tag at `pos` (within `[pos, end)`).
 * Returns the index immediately after the matched tag/block, or `-1` if none
 * matches (or if the tag is unclosed). Strictly O(n) across the whole string.
 */
function matchLeadingWrapperTag(text: string, lower: string, pos: number, end: number): number {
  if (pos >= end || text.charCodeAt(pos) !== 60 /* < */) return -1;

  // Check self-closing tags first (`<wake .../>`, `<system-reminder .../>`, etc.).
  for (const tag of SELF_CLOSING_WRAPPER_TAGS) {
    const prefix = `<${tag}`;
    if (!lower.startsWith(prefix, pos)) continue;
    const afterName = pos + prefix.length;
    if (!isTagNameBoundary(text, afterName, end)) continue;
    const gt = findOpenTagEnd(text, afterName, end);
    if (gt === -1) return -1;
    if (text.charCodeAt(gt - 1) === 47 /* / */) {
      return gt + 1;
    }
  }

  // Check paired wrapper tags (`<system-reminder>...</system-reminder>`, `<skill>...</skill>`, ...).
  for (const tag of PAIRED_WRAPPER_TAGS) {
    const prefix = `<${tag}`;
    if (!lower.startsWith(prefix, pos)) continue;
    const afterName = pos + prefix.length;
    if (!isTagNameBoundary(text, afterName, end)) continue;
    const openGt = findOpenTagEnd(text, afterName, end);
    if (openGt === -1) return -1;
    if (text.charCodeAt(openGt - 1) === 47 /* / */) {
      return openGt + 1;
    }
    const closeToken = `</${tag}>`;
    const closeIdx = lower.indexOf(closeToken, openGt + 1);
    if (closeIdx === -1 || closeIdx + closeToken.length > end) return -1;
    return closeIdx + closeToken.length;
  }

  return -1;
}

/**
 * Try to match one trailing anchored host wrapper tag ending at `pos` (within `[start, pos)`).
 * Returns the start index of the matched tag/block, or `-1` if none matches
 * (or if the tag is unclosed / crosses an earlier closing tag).
 */
function matchTrailingWrapperTag(text: string, lower: string, start: number, pos: number): number {
  if (pos <= start || text.charCodeAt(pos - 1) !== 62 /* > */) return -1;

  // Check self-closing tags ending with `/>`.
  if (pos - start >= 4 && text.charCodeAt(pos - 2) === 47 /* / */) {
    const openIdx = text.lastIndexOf('<', pos - 2);
    if (openIdx >= start && findOpenTagEnd(text, openIdx + 1, pos) === pos - 1) {
      for (const tag of SELF_CLOSING_WRAPPER_TAGS) {
        const prefix = `<${tag}`;
        if (
          lower.startsWith(prefix, openIdx) &&
          isTagNameBoundary(text, openIdx + prefix.length, pos)
        ) {
          return openIdx;
        }
      }
    }
  }

  // Check paired wrapper tags ending with `</tag>`.
  for (const tag of PAIRED_WRAPPER_TAGS) {
    const closeToken = `</${tag}>`;
    if (pos - start < closeToken.length) continue;
    const closeStart = pos - closeToken.length;
    if (!lower.startsWith(closeToken, closeStart)) continue;

    const openPrefix = `<${tag}`;
    let searchBefore = closeStart - 1;
    while (searchBefore >= start) {
      const openIdx = lower.lastIndexOf(openPrefix, searchBefore);
      if (openIdx < start) break;
      const afterName = openIdx + openPrefix.length;
      if (!isTagNameBoundary(text, afterName, closeStart)) {
        searchBefore = openIdx - 1;
        continue;
      }
      const openGt = findOpenTagEnd(text, afterName, closeStart);
      if (openGt === -1 || text.charCodeAt(openGt - 1) === 47 /* / */) {
        searchBefore = openIdx - 1;
        continue;
      }
      // Do not cross an earlier closing tag of the same name.
      const earlierClose = lower.indexOf(closeToken, openGt + 1);
      if (earlierClose !== closeStart) return -1;
      return openIdx;
    }
  }

  return -1;
}

/**
 * O(n) anchored stripping of ONLY leading and trailing host-injected wrapper
 * blocks (`<system-reminder>`, `<skill>`, `<preloaded-skill>`,
 * `<background-task-finished>`, `<wake />`).
 *
 * Mid-prose mentions and unclosed tags are NEVER stripped; interior user text
 * is preserved byte-for-byte.
 */
export function stripAnchoredHostWrappers(text: string): string {
  if (text.length === 0) return '';
  const lower = text.toLowerCase();
  let start = 0;
  let end = text.length;

  // Strip anchored leading host wrapper blocks.
  while (start < end) {
    const pos = skipWsForward(text, start, end);
    if (pos >= end) return '';
    const next = matchLeadingWrapperTag(text, lower, pos, end);
    if (next === -1) {
      start = pos;
      break;
    }
    start = next;
  }

  // Strip anchored trailing host wrapper blocks.
  while (start < end) {
    const pos = skipWsBackward(text, start, end);
    if (pos <= start) return '';
    const prev = matchTrailingWrapperTag(text, lower, start, pos);
    if (prev === -1) {
      end = pos;
      break;
    }
    end = prev;
  }

  return text.slice(start, end).trim();
}

function isProjectedVerbatimCompactionBlock(trimmed: string): boolean {
  if (!trimmed.startsWith(VERBATIM_OPEN_TAG)) return false;
  if (!trimmed.includes(VERBATIM_CLOSE_TAG)) return false;
  return (
    trimmed.startsWith(`${VERBATIM_OPEN_TAG}\n${VERBATIM_HEADER_LINE}`) ||
    trimmed.startsWith(`${VERBATIM_OPEN_TAG}\n${LEGACY_VERBATIM_HEADER_LINE}`) ||
    trimmed.includes(`${VERBATIM_CLOSE_TAG}\n\n${COMPACTION_SUMMARY_HEADER_PREFIX}`)
  );
}

function isExcludedUserText(trimmed: string): boolean {
  if (trimmed.length === 0) return true;
  if (COMPACT_COMMAND_RE.test(trimmed)) return true;
  if (trimmed.startsWith(COMPACTION_SUMMARY_HEADER_PREFIX)) return true;
  if (isProjectedVerbatimCompactionBlock(trimmed)) return true;
  if (trimmed.startsWith(BRANCH_SUMMARY_HEADER)) return true;
  if (trimmed.startsWith(SYNTHETIC_HISTORICAL_TOOL_PREFIX)) return true;
  return false;
}

function readUserRawText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (
      block !== null &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join('\n');
}

function readSingleTextContent(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const texts: string[] = [];
  for (const block of content) {
    if (
      block !== null &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      texts.push((block as { text: string }).text);
    }
  }
  return texts.length === 1 ? texts[0] : undefined;
}

function readCanonicalRangeText(message: object, content: unknown): string | undefined {
  const single = readSingleTextContent(content);
  const range = Reflect.get(message, 'canonicalTextRange');
  if (single === undefined || range === null || typeof range !== 'object') return undefined;
  const startOffset = Reflect.get(range, 'startOffset');
  const endOffset = Reflect.get(range, 'endOffset');
  if (
    typeof startOffset !== 'number' ||
    typeof endOffset !== 'number' ||
    !Number.isSafeInteger(startOffset) ||
    !Number.isSafeInteger(endOffset) ||
    startOffset < 0 ||
    endOffset < startOffset ||
    endOffset > single.length
  ) {
    return undefined;
  }
  return single.slice(startOffset, endOffset);
}

/**
 * Extract the verbatim genuine user text from one message, or `undefined` when
 * the message is not genuine user input:
 * - Non-`user` roles
 * - Legacy compaction boundary (`archonCompaction`)
 * - Host-injected metadata (`hostMetadata.backgroundTaskOrigin`,
 *   `hostMetadata.providerVisibility === 'omit'`) — `immediateSendBatchId` is kept
 * - Host provenance (`genuineUserQueryText` / `canonicalTextRange`) checked first:
 *   empty provenance deterministically excludes automated/cron/goal/questionnaire
 *   turns; non-empty provenance is returned verbatim WITHOUT stripping tags
 * - Fallback extraction excludes `/compact` commands, Pi compaction/branch
 *   summary headers, synthetic historical tool prefixes, and purely synthetic
 *   anchored wrapper messages (`<system-reminder>`, `<skill>`, `<preloaded-skill>`,
 *   `<background-task-finished>`, `<wake />`).
 */
export function extractGenuineUserText(message: CompactionMessage): string | undefined {
  if (message.role !== 'user') return undefined;

  if (Reflect.get(message, 'archonCompaction')) return undefined;
  const hostMetadata = Reflect.get(message, 'hostMetadata');
  if (hostMetadata !== null && typeof hostMetadata === 'object' && !Array.isArray(hostMetadata)) {
    if (Object.hasOwn(hostMetadata, 'backgroundTaskOrigin')) return undefined;
    if (Reflect.get(hostMetadata, 'providerVisibility') === 'omit') return undefined;
  }

  // Exact host provenance wins when present: empty string marks a host-submitted
  // turn (cron, goal continuation, session_send, questionnaire, background notice);
  // non-empty provenance is the user's exact typed text kept verbatim without tag stripping.
  if (Object.hasOwn(message, 'genuineUserQueryText')) {
    const genuine = Reflect.get(message, 'genuineUserQueryText');
    if (typeof genuine !== 'string') return undefined;
    const trimmed = genuine.trim();
    return isExcludedUserText(trimmed) ? undefined : trimmed;
  }

  if (Object.hasOwn(message, 'canonicalTextRange')) {
    const sliced = readCanonicalRangeText(message, message.content);
    if (sliced !== undefined) {
      const trimmed = sliced.trim();
      return isExcludedUserText(trimmed) ? undefined : trimmed;
    }
  }

  const raw = readUserRawText(message.content).trim();
  if (!raw) return undefined;
  if (isExcludedUserText(raw)) return undefined;

  const cleaned = stripAnchoredHostWrappers(raw);
  return isExcludedUserText(cleaned) ? undefined : cleaned;
}

function sliceHeadSafe(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let end = maxChars;
  // Never split a UTF-16 surrogate pair.
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function sliceTailSafe(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  // Never split a UTF-16 surrogate pair.
  const firstCode = text.charCodeAt(start);
  if (firstCode >= 0xdc00 && firstCode <= 0xdfff) start += 1;
  return text.slice(start);
}

/**
 * O(1) UTF-16 surrogate-safe bounded truncation of one oversized user message
 * to fit strictly within `budgetTokens`, keeping 60% head + marker + 40% tail
 * when space permits.
 */
export function truncateUserMessageToTokenBudget(text: string, budgetTokens: number): string {
  if (!Number.isFinite(budgetTokens) || budgetTokens <= 0) return '';
  const floorBudget = Math.floor(budgetTokens);
  if (floorBudget <= 0) return '';
  if (estimateRetainedTextTokens(text) <= floorBudget) return text;

  const maxChars = floorBudget * CHARS_PER_TOKEN;
  const markerLen = RETAINED_USER_TRUNCATION_MARKER.length;
  if (maxChars <= markerLen + 16) {
    return sliceHeadSafe(text, maxChars).trim();
  }

  const available = maxChars - markerLen;
  const headChars = Math.floor(available * 0.6);
  const tailChars = available - headChars;
  const head = sliceHeadSafe(text, headChars).trimEnd();
  const tail = sliceTailSafe(text, tailChars).trimStart();
  if (!head && !tail) return sliceHeadSafe(text, maxChars).trim();
  if (!tail) return head;
  if (!head) return tail;
  return `${head}${RETAINED_USER_TRUNCATION_MARKER}${tail}`.trim();
}

function sumTokens(messages: readonly string[]): number {
  let total = 0;
  for (const text of messages) total += estimateRetainedTextTokens(text);
  return total;
}

/** Deduplicate exact identical strings, keeping the latest occurrence in chronological order. */
function dedupeKeepLatest(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const reversed: string[] = [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    if (seen.has(item)) continue;
    seen.add(item);
    reversed.push(item);
  }
  return reversed.reverse();
}

interface TrailingSelection {
  readonly messages: readonly string[];
  readonly usedTokens: number;
  readonly omittedCount: number;
  readonly omittedTokens: number;
}

function takeTrailingMessages(
  candidates: readonly string[],
  budgetTokens: number,
  maxCount: number,
): TrailingSelection {
  if (candidates.length === 0) {
    return { messages: [], usedTokens: 0, omittedCount: 0, omittedTokens: 0 };
  }
  const keptReversed: string[] = [];
  let usedTokens = 0;
  let tailStartIndex = candidates.length;

  if (budgetTokens > 0 && maxCount > 0) {
    for (let i = candidates.length - 1; i >= 0 && keptReversed.length < maxCount; i -= 1) {
      const text = candidates[i]!;
      const tokens = estimateRetainedTextTokens(text);
      if (usedTokens + tokens <= budgetTokens) {
        keptReversed.push(text);
        usedTokens += tokens;
        tailStartIndex = i;
      } else {
        const remaining = budgetTokens - usedTokens;
        if (keptReversed.length === 0 || remaining >= MIN_TRUNCATED_USER_MESSAGE_TOKENS) {
          const truncated = truncateUserMessageToTokenBudget(text, remaining);
          if (truncated) {
            keptReversed.push(truncated);
            usedTokens += estimateRetainedTextTokens(truncated);
            tailStartIndex = i;
          }
        }
        break;
      }
    }
  }

  const omitted = candidates.slice(0, tailStartIndex);
  return {
    messages: keptReversed.reverse(),
    usedTokens,
    omittedCount: omitted.length,
    omittedTokens: sumTokens(omitted),
  };
}

interface LeadingSelection {
  readonly messages: readonly string[];
  readonly usedTokens: number;
  readonly endIndex: number;
}

function takeLeadingMessages(
  candidates: readonly string[],
  budgetTokens: number,
  maxCount: number,
): LeadingSelection {
  const kept: string[] = [];
  let usedTokens = 0;
  let endIndex = 0;
  if (budgetTokens <= 0 || maxCount <= 0) {
    return { messages: kept, usedTokens: 0, endIndex: 0 };
  }
  for (let i = 0; i < candidates.length && kept.length < maxCount; i += 1) {
    const text = candidates[i]!;
    const tokens = estimateRetainedTextTokens(text);
    if (usedTokens + tokens <= budgetTokens) {
      kept.push(text);
      usedTokens += tokens;
      endIndex = i + 1;
    } else {
      if (kept.length === 0) {
        const truncated = truncateUserMessageToTokenBudget(text, budgetTokens);
        if (truncated) {
          kept.push(truncated);
          usedTokens += estimateRetainedTextTokens(truncated);
          endIndex = i + 1;
        }
      }
      break;
    }
  }
  return { messages: kept, usedTokens, endIndex };
}

function resolveHeadBudget(totalBudget: number, explicitHeadTokens?: number): number {
  if (explicitHeadTokens !== undefined) {
    if (!Number.isFinite(explicitHeadTokens) || explicitHeadTokens <= 0) return 0;
    return Math.min(Math.floor(explicitHeadTokens), totalBudget);
  }
  return Math.min(DEFAULT_RETAINED_USER_MESSAGE_HEAD_TOKENS, Math.floor(totalBudget / 2));
}

function resolveMaxHeadMessages(maxMessages: number, headBudget: number): number {
  if (headBudget <= 0 || maxMessages <= 1) return 0;
  return Math.min(MAX_RETAINED_HEAD_MESSAGES, maxMessages - 1);
}

function normalizeRetainedResult(
  head: readonly string[],
  tail: readonly string[],
  omittedCount: number,
  omittedTokens: number,
): RetainedUserMessages | undefined {
  if (head.length === 0 && tail.length === 0) return undefined;
  if (omittedCount <= 0) {
    return {
      head: [],
      tail: [...head, ...tail],
      omittedCount: 0,
      omittedTokens: 0,
    };
  }
  return {
    head: [...head],
    tail: [...tail],
    omittedCount,
    omittedTokens: Math.max(0, omittedTokens),
  };
}

/**
 * Collect verbatim genuine user messages (Head + Tail) from the summarized span
 * plus any retained state carried forward from the previous compaction.
 *
 * Returns `undefined` when no genuine user messages are retained.
 *
 * Normalization invariant:
 * - Un-elided form (`omittedCount === 0`): `{ head: [], tail: [...all], omittedCount: 0, omittedTokens: 0 }`.
 * - Elided form (`omittedCount > 0`): preserves historical `omittedCount`/`omittedTokens`
 *   and pinned `head` across repeated compactions so a prior elision gap is never erased.
 */
export function collectRetainedUserMessages(
  input: CollectRetainedUserMessagesInput,
): RetainedUserMessages | undefined {
  const totalBudget = resolveRetainedUserMessageBudget(
    input.contextWindow,
    input.options?.maxTokens,
  );
  const maxMessages =
    input.options?.maxMessages !== undefined
      ? Number.isFinite(input.options.maxMessages) && input.options.maxMessages > 0
        ? Math.floor(input.options.maxMessages)
        : 0
      : MAX_RETAINED_USER_MESSAGES;

  if (totalBudget <= 0 || maxMessages <= 0) return undefined;

  const headBudget = resolveHeadBudget(totalBudget, input.options?.headTokens);

  const keptUserTexts = new Set<string>();
  if (input.keptMessages !== undefined) {
    for (const msg of input.keptMessages) {
      const text = extractGenuineUserText(msg);
      if (text !== undefined) keptUserTexts.add(text);
    }
  }

  const newMessages: string[] = [];
  for (const msg of input.summarizedMessages) {
    const text = extractGenuineUserText(msg);
    if (text !== undefined && !keptUserTexts.has(text)) {
      newMessages.push(text);
    }
  }

  const prev = input.previous;
  const prevHead = (prev?.head ?? [])
    .map((text) => text.trim())
    .filter((text) => text.length > 0 && !keptUserTexts.has(text));
  const prevTail = (prev?.tail ?? [])
    .map((text) => text.trim())
    .filter((text) => text.length > 0 && !keptUserTexts.has(text));
  const prevOmittedCount = Math.max(0, Math.floor(prev?.omittedCount ?? 0));
  const prevOmittedTokens = Math.max(0, Math.floor(prev?.omittedTokens ?? 0));

  // Case B: a prior compaction already omitted middle messages between prevHead
  // and prevTail. Keep prevHead pinned before the gap (re-budgeted in case the
  // window shrank) and roll [...prevTail, ...newMessages] into tail, preserving
  // historical omittedCount/omittedTokens.
  if (prevOmittedCount > 0) {
    const maxHeadCount = Math.min(prevHead.length, resolveMaxHeadMessages(maxMessages, headBudget));
    const headSelection = takeLeadingMessages(prevHead, headBudget, maxHeadCount);
    const droppedHead = prevHead.slice(headSelection.endIndex);
    const headSet = new Set(headSelection.messages);

    const tailCandidates = dedupeKeepLatest([...prevTail, ...newMessages]).filter(
      (text) => !headSet.has(text),
    );
    const tailBudget = Math.max(0, totalBudget - headSelection.usedTokens);
    const tailMaxCount = Math.max(0, maxMessages - headSelection.messages.length);
    const tailSelection = takeTrailingMessages(tailCandidates, tailBudget, tailMaxCount);

    return normalizeRetainedResult(
      headSelection.messages,
      tailSelection.messages,
      prevOmittedCount + droppedHead.length + tailSelection.omittedCount,
      prevOmittedTokens + sumTokens(droppedHead) + tailSelection.omittedTokens,
    );
  }

  // Case A: contiguous chronological sequence with no prior elision gap.
  const candidates = dedupeKeepLatest([...prevHead, ...prevTail, ...newMessages]);
  if (candidates.length === 0) return undefined;

  const totalTokens = sumTokens(candidates);
  if (candidates.length <= maxMessages && totalTokens <= totalBudget) {
    return normalizeRetainedResult([], candidates, 0, 0);
  }

  if (candidates.length === 1) {
    const truncated = truncateUserMessageToTokenBudget(candidates[0]!, totalBudget);
    return truncated ? normalizeRetainedResult([], [truncated], 0, 0) : undefined;
  }

  if (maxMessages === 1) {
    const tailSelection = takeTrailingMessages(candidates, totalBudget, 1);
    return normalizeRetainedResult(
      [],
      tailSelection.messages,
      tailSelection.omittedCount,
      tailSelection.omittedTokens,
    );
  }

  const maxHeadCount = Math.min(candidates.length - 1, resolveMaxHeadMessages(maxMessages, headBudget));
  const headSelection = takeLeadingMessages(candidates, headBudget, maxHeadCount);
  const rest = candidates.slice(headSelection.endIndex);
  const tailBudget = Math.max(0, totalBudget - headSelection.usedTokens);
  const tailMaxCount = Math.max(0, maxMessages - headSelection.messages.length);
  const tailSelection = takeTrailingMessages(rest, tailBudget, tailMaxCount);

  return normalizeRetainedResult(
    headSelection.messages,
    tailSelection.messages,
    tailSelection.omittedCount,
    tailSelection.omittedTokens,
  );
}

/**
 * Re-deduplicate an already-computed {@link RetainedUserMessages} against a
 * fresh commit-time kept tail (for example when a mid-job steer appended a user
 * message after the compaction snapshot was taken).
 */
export function dedupeRetainedUserMessagesAgainstKept(
  retained: RetainedUserMessages | undefined,
  keptMessages: readonly CompactionMessage[],
): RetainedUserMessages | undefined {
  if (retained === undefined) return undefined;
  const keptUserTexts = new Set<string>();
  for (const msg of keptMessages) {
    const text = extractGenuineUserText(msg);
    if (text !== undefined) keptUserTexts.add(text);
  }
  if (keptUserTexts.size === 0) return retained;
  const head = retained.head.filter((text) => !keptUserTexts.has(text));
  const tail = retained.tail.filter((text) => !keptUserTexts.has(text));
  return normalizeRetainedResult(head, tail, retained.omittedCount, retained.omittedTokens);
}

function readStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length > 0) out.push(trimmed);
  }
  return out;
}

/**
 * Safely read persisted `retainedUserMessages` from a checkpoint payload or
 * canonical `compactionSummary` message. Tolerates absent/malformed values as
 * well as a flat legacy `string[]` list.
 */
export function readSavedRetainedUserMessages(
  container: unknown,
): RetainedUserMessages | undefined {
  if (
    container === null ||
    typeof container !== 'object' ||
    !('retainedUserMessages' in container)
  ) {
    return undefined;
  }
  const raw = (container as { retainedUserMessages?: unknown }).retainedUserMessages;
  if (raw === undefined || raw === null) return undefined;

  if (Array.isArray(raw)) {
    const items = readStringList(raw);
    if (items === undefined || items.length === 0) return undefined;
    return normalizeRetainedResult([], items, 0, 0);
  }

  if (typeof raw !== 'object') return undefined;
  const record = raw as {
    head?: unknown;
    tail?: unknown;
    omittedCount?: unknown;
    omittedTokens?: unknown;
  };
  const head = readStringList(record.head) ?? [];
  const tail = readStringList(record.tail) ?? [];
  const omittedCount =
    typeof record.omittedCount === 'number' &&
    Number.isFinite(record.omittedCount) &&
    record.omittedCount > 0
      ? Math.floor(record.omittedCount)
      : 0;
  const omittedTokens =
    typeof record.omittedTokens === 'number' &&
    Number.isFinite(record.omittedTokens) &&
    record.omittedTokens > 0
      ? Math.floor(record.omittedTokens)
      : 0;
  return normalizeRetainedResult(head, tail, omittedCount, omittedTokens);
}

/** Read retained user messages from a previous compaction checkpoint payload. */
export function retainedUserMessagesFromPreviousCheckpoint(
  previous: CompactionEntryPayload | undefined,
): RetainedUserMessages | undefined {
  return readSavedRetainedUserMessages(previous);
}

function formatElisionMarker(
  omittedCount: number,
  omittedTokens: number,
  position: 'between' | 'before' | 'after',
): string {
  const noun = omittedCount === 1 ? 'user message' : 'user messages';
  if (position === 'between') {
    return `[... ${String(omittedCount)} ${noun} (~${String(omittedTokens)} tokens) omitted between initial and recent prompts; covered by the summary below ...]`;
  }
  if (position === 'before') {
    return `[... ${String(omittedCount)} earlier ${noun} (~${String(omittedTokens)} tokens) omitted; covered by the summary below ...]`;
  }
  return `[... ${String(omittedCount)} later ${noun} (~${String(omittedTokens)} tokens) omitted; covered by the summary below ...]`;
}

/**
 * Render the standalone `<verbatim-user-messages>` section for LLM handoff
 * (no leading blank lines). Returns `""` when no user messages were retained.
 */
export function formatRetainedUserMessages(
  retained: RetainedUserMessages | undefined,
): string {
  if (retained === undefined) return '';
  const { head, tail, omittedCount, omittedTokens } = retained;
  if (head.length === 0 && tail.length === 0) return '';

  const parts: string[] = [];
  if (omittedCount <= 0) {
    const all = [...head, ...tail];
    for (let i = 0; i < all.length; i += 1) {
      parts.push(`[User ${String(i + 1)}]:\n${all[i]!}`);
    }
  } else {
    for (let i = 0; i < head.length; i += 1) {
      parts.push(`[User ${String(i + 1)}]:\n${head[i]!}`);
    }
    if (head.length > 0 && tail.length > 0) {
      parts.push(formatElisionMarker(omittedCount, omittedTokens, 'between'));
    } else if (tail.length > 0) {
      parts.push(formatElisionMarker(omittedCount, omittedTokens, 'before'));
    } else {
      parts.push(formatElisionMarker(omittedCount, omittedTokens, 'after'));
    }
    const tailBase = head.length + omittedCount;
    for (let i = 0; i < tail.length; i += 1) {
      parts.push(`[User ${String(tailBase + i + 1)}]:\n${tail[i]!}`);
    }
  }

  return `${VERBATIM_OPEN_TAG}\n${VERBATIM_HEADER_LINE}\n\n${parts.join('\n\n')}\n${VERBATIM_CLOSE_TAG}`;
}

/**
 * Shared projection renderer for a compaction checkpoint's LLM-visible user
 * message text:
 * - When no user messages are retained, returns `payload.summary` unchanged.
 * - Otherwise places `<verbatim-user-messages>...</verbatim-user-messages>`
 *   chronologically BEFORE the preamble and `<summary>...</summary>` as clean
 *   non-nested siblings.
 *
 * Used identically by `projectContext`, `WindowUsageTracker`, `compact()`'s
 * `estimatedTokensAfter`, durable wire rendering (`canonicalWireMessage`), and
 * outbound message normalization so every reader and token counter agrees.
 */
export function renderCompactionSummaryText(payload: {
  readonly summary: string;
  readonly retainedUserMessages?: RetainedUserMessages;
}): string {
  const verbatimBlock = formatRetainedUserMessages(payload.retainedUserMessages);
  if (verbatimBlock.length === 0) return payload.summary;
  return `${verbatimBlock}\n\n${COMPACTION_SUMMARY_PREAMBLE_WITH_RETAINED_USERS}\n\n<summary>\n${payload.summary}\n</summary>`;
}
