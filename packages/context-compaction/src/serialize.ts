/**
 * Conversation serialization and summarizer prompts.
 *
 * Ported behaviors from pi v1.3: tool results are truncated to 2000
 * characters (the summary does not need full payloads), thinking blocks are
 * excluded entirely (visible text, tool calls, and tool results record what
 * happened), and the conversation is flattened to text inside
 * `<conversation>` tags so the model summarizes instead of continuing.
 *
 * @module
 */

import type { CompactionMessage, ToolCallBlock } from './types.js';

/** Maximum characters of one tool result in the serialized conversation. */
export const TOOL_RESULT_MAX_CHARS = 2000;

/** Truncate long text keeping the head, with an explicit marker of the loss. */
function truncateForSummary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const truncatedChars = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n\n[... ${truncatedChars} more characters truncated]`;
}

function textOf(
	content: string | readonly { type: string; text?: string }[] | undefined,
	separator = '',
): string {
	if (content === undefined) return '';
	if (typeof content === 'string') return content;
	return content
		.filter((block) => block.type === 'text')
		.map((block) => block.text ?? '')
		.join(separator);
}

/**
 * One OFFLOADED image block of a message content list (wave 2, canon 05
 * §2.5): the durable log stores the artifact reference instead of base64, and
 * this is the block shape that reaches the projection. Only the fields the
 * stub rendering needs are read; anything else is ignored.
 */
export interface ImageArtifactStubFields {
	readonly type: string;
	readonly artifact?: unknown;
	readonly mimeType?: unknown;
	readonly bytes?: unknown;
}

/**
 * The read-again stub of an offloaded image (pi codemode `execute.ts` shape):
 * `[Image saved to /…/artifacts/ab12….png (image/png, 1.0 MB) — use read to
 * view again]`. Shared by the summarizer serialization (the summary can
 * reference the path) and by the wire rendering of an evicted image.
 */
export function imageArtifactPlaceholder(ref: {
	readonly artifact: string;
	readonly mimeType: string;
	readonly bytes?: number;
}): string {
	return `[Image saved to ${ref.artifact} (${ref.mimeType}, ${formatImageBytes(ref.bytes)}) — use read to view again]`;
}

/** Human-readable byte size for the stub (`1.0 MB`, `640 KB`, `512 bytes`). */
function formatImageBytes(bytes: number | undefined): string {
	if (!Number.isFinite(bytes) || bytes === undefined || bytes <= 0) return 'unknown size';
	if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
	if (bytes >= 1_024) return `${Math.round(bytes / 1_024)} KB`;
	return `${bytes} bytes`;
}

/** Image stub lines of one message's content blocks, in block order. */
function imageStubLines(content: unknown): string[] {
	if (!Array.isArray(content)) return [];
	const lines: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== 'object') continue;
		const candidate = block as ImageArtifactStubFields;
		if (candidate.type !== 'image' || typeof candidate.artifact !== 'string' || !candidate.artifact) {
			continue;
		}
		lines.push(
			imageArtifactPlaceholder({
				artifact: candidate.artifact,
				mimeType: typeof candidate.mimeType === 'string' && candidate.mimeType ? candidate.mimeType : 'application/octet-stream',
				bytes: typeof candidate.bytes === 'number' ? candidate.bytes : undefined,
			}),
		);
	}
	return lines;
}

function formatToolCall(block: ToolCallBlock): string {
  const args = block.arguments && typeof block.arguments === 'object' ? (block.arguments as Record<string, unknown>) : {};
  const argsStr = Object.entries(args)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(', ');
  return `${block.name}(${argsStr})`;
}

/**
 * Serialize messages to plain text for the summarizer.
 *
 * - user text -> `[User]: ...`
 * - assistant text -> `[Assistant]: ...`, tool calls -> `[Assistant tool calls]: name(...)`
 * - tool results -> `[Tool result]: ...` truncated to {@link TOOL_RESULT_MAX_CHARS}
 * - offloaded images -> the read-again stub naming the artifact path (wave 2,
 *   canon 05 §2.5: the summary can reference the path; base64 never reaches
 *   the summarizer)
 * - thinking blocks are omitted everywhere
 * - empty messages contribute nothing
 */
export function serializeConversation(messages: readonly CompactionMessage[]): string {
	const parts: string[] = [];

	for (const message of messages) {
		switch (message.role) {
			case 'user': {
				const text = textOf(message.content);
				if (text) parts.push(`[User]: ${text}`);
				for (const line of imageStubLines(message.content)) parts.push(`[User image]: ${line}`);
				break;
			}
			case 'assistant': {
				// pi's serializeConversation renders assistant text with
				// `contentText(content)` — the DEFAULT "\n" separator — while user and
				// tool results use `contentText(content, "")`. Two text blocks of one
				// assistant message are two paragraphs, not one glued string.
				const text = textOf(message.content, '\n');
				if (text) parts.push(`[Assistant]: ${text}`);
				const toolCalls = message.content.filter((block): block is ToolCallBlock => block.type === 'toolCall');
				if (toolCalls.length > 0) {
					parts.push(`[Assistant tool calls]: ${toolCalls.map(formatToolCall).join('; ')}`);
				}
				break;
			}
			case 'toolResult': {
				const text = textOf(message.content);
				if (text) parts.push(`[Tool result]: ${truncateForSummary(text, TOOL_RESULT_MAX_CHARS)}`);
				for (const line of imageStubLines(message.content)) parts.push(`[Tool result image]: ${line}`);
				break;
			}
			case 'custom': {
				if (message.text) parts.push(`[${message.customType}]: ${message.text}`);
				break;
			}
		}
	}

	return parts.join('\n\n');
}

// ============================================================================
// Prompts
// ============================================================================

/** Role instruction prepended to every summarizer prompt. */
export const SUMMARIZATION_SYSTEM_PROMPT =
  'You are a context summarization assistant. Read the conversation between a user and an AI assistant ' +
  'and produce a structured summary following the exact format specified. Do NOT continue the conversation. ' +
  'Do NOT answer questions from the conversation. ONLY output the structured summary.';

/** Structured checkpoint format of the history summary. */
export const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? One item per task the session covers.]

## Constraints & Preferences
- [Constraints, preferences, or requirements mentioned by the user, or "(none)"]

## Progress
### Done
- [x] [Completed work]

### In Progress
- [ ] [Current work]

### Blocked
- [Blockers, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered next actions]

## Critical Context
- [Data, file paths, names, and error messages needed to continue, or "(none)"]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

/** Update rules when a previous summary already exists (iterative compaction). */
export const UPDATE_SUMMARIZATION_PROMPT = `The messages above are NEW conversation messages to merge into the existing summary in <previous-summary>.

RULES:
- PRESERVE all still-relevant information from the previous summary.
- ADD new progress, decisions, and context from the new messages.
- MOVE completed items from "In Progress" to "Done"; refresh "Next Steps".
- PRESERVE exact file paths, function names, and error messages.
- Drop anything that is no longer relevant.

Use the same EXACT format as the previous summary (Goal / Constraints & Preferences / Progress / Key Decisions / Next Steps / Critical Context). Keep each section concise.`;

/** Prompt for the prefix of a turn the cut had to split. */
export const TURN_PREFIX_SUMMARIZATION_PROMPT = `The messages above are the earlier part of ONE user turn. The later part of the turn is kept separately and must NOT be reconstructed.

Create a concise checkpoint of the request and of the progress visible above. It will be placed before the later messages so the conversation can continue seamlessly.

## Original Request
[What did the user ask for?]

## Progress So Far
- [Key decisions and work completed in these messages]

## Context Needed to Continue
- [Information from these messages needed to understand the later work]

Only summarize information explicitly present above. Do not infer later messages.`;

/** Host-preserved compaction artifacts that the summarizer should NOT duplicate. */
export interface HostPreservedSummaryContext {
  /** Exact retained verbatim user-message counts that the host will place above the summary. */
  readonly retainedUserMessages?: {
    readonly headCount: number;
    readonly tailCount: number;
    readonly omittedCount: number;
  };
  /** Whether the host will append deterministic `<read-files>` / `<modified-files>` lists below the summary. */
  readonly hasFileOperations?: boolean;
  /** Whether trailing messages after the cut are kept verbatim after the summary. */
  readonly hasKeptTail?: boolean;
}

/**
 * Format an explicit notice telling the summarizer what the host preserves
 * deterministically so the model avoids duplicating user prompts, raw file
 * lists, or kept trailing messages. Returns `""` when nothing is active.
 */
export function formatHostPreservedNote(context?: HostPreservedSummaryContext): string {
  if (context === undefined) return '';
  const bullets: string[] = [];
  const retained = context.retainedUserMessages;
  const retainedTotal = retained ? retained.headCount + retained.tailCount : 0;
  const hasRetained = retained !== undefined && retainedTotal > 0;

  if (hasRetained) {
    if (retained.omittedCount <= 0) {
      bullets.push(
        `- The host preserves all ${String(retainedTotal)} genuine user message(s) from the compacted history verbatim in <verbatim-user-messages> immediately above your summary. Do NOT re-quote, copy, or restate user prompts or verbatim constraint lists. For "## Constraints & Preferences", list ONLY constraints modified/withdrawn later, implicit constraints from assistant/tool outcomes, or write "(see verbatim user messages above)" if none were changed.`,
      );
    } else if (retained.headCount > 0 && retained.tailCount > 0) {
      bullets.push(
        `- The host preserves the initial ${String(retained.headCount)} and most recent ${String(retained.tailCount)} genuine user message(s) verbatim in <verbatim-user-messages> immediately above your summary, while ${String(retained.omittedCount)} middle user message(s) are omitted. Do NOT re-quote the preserved initial or recent user prompts verbatim; DO capture any still-active constraints, requirements, or decisions from the ${String(retained.omittedCount)} omitted middle message(s).`,
      );
    } else if (retained.tailCount > 0) {
      bullets.push(
        `- The host preserves the most recent ${String(retained.tailCount)} genuine user message(s) verbatim in <verbatim-user-messages> immediately above your summary, while ${String(retained.omittedCount)} earlier user message(s) are omitted. Do NOT re-quote the preserved recent user prompts verbatim; DO capture any still-active constraints, requirements, or decisions from the ${String(retained.omittedCount)} omitted earlier message(s).`,
      );
    } else {
      bullets.push(
        `- The host preserves the initial ${String(retained.headCount)} genuine user message(s) verbatim in <verbatim-user-messages> immediately above your summary, while ${String(retained.omittedCount)} later user message(s) are omitted. Do NOT re-quote the preserved initial user prompts verbatim; DO capture any still-active constraints, requirements, or decisions from the ${String(retained.omittedCount)} omitted later message(s).`,
      );
    }
  }

  if (context.hasFileOperations) {
    bullets.push(
      `- The host automatically appends exact <read-files> and <modified-files> path lists below your summary. Do NOT emit standalone inventories of read or modified files — cite file paths only when explaining a specific change, finding, error, or next step.`,
    );
  }

  if (context.hasKeptTail) {
    bullets.push(
      `- Messages at and after the compaction cut (including any turns that happen while this summary is prepared in the background) are kept verbatim after your summary; summarize only the span above and do not reconstruct or speculate about later turns.`,
    );
  }

  if (hasRetained) {
    bullets.push(
      `- Focus your summary on what verbatim user messages and raw file lists do NOT show: completed vs remaining work, any earlier user request or constraint that was later withdrawn, superseded, or revised (especially via questionnaires, confirmations, or plan reviews), verified findings, errors, and concrete next steps.`,
    );
  }

  if (bullets.length === 0) return '';
  return `Host-preserved context (do NOT duplicate):\n${bullets.join('\n')}`;
}

/** Build the full history-summary prompt around the serialized conversation. */
export function buildSummaryPrompt(
  conversationText: string,
  previousSummary?: string,
  customInstructions?: string,
  hostPreserved?: HostPreservedSummaryContext,
): string {
  let base = previousSummary ? UPDATE_SUMMARIZATION_PROMPT : SUMMARIZATION_PROMPT;
  const hostNote = formatHostPreservedNote(hostPreserved);
  if (hostNote) base = `${base}\n\n${hostNote}`;
  if (customInstructions) base = `${base}\n\nAdditional focus: ${customInstructions}`;

  let prompt = `<conversation>\n${conversationText}\n</conversation>\n\n`;
  if (previousSummary) prompt += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
  return prompt + base;
}

/** Build the turn-prefix summary prompt for a split turn. */
export function buildTurnPrefixPrompt(
  conversationText: string,
  customInstructions?: string,
  hostPreserved?: HostPreservedSummaryContext,
): string {
  const hostNote = formatHostPreservedNote(hostPreserved);
  const preservedSection = hostNote ? `\n\n${hostNote}` : '';
  const focus = customInstructions ? `\n\nAdditional focus: ${customInstructions}` : '';
  return `<conversation>\n${conversationText}\n</conversation>\n\n# Instructions\n${TURN_PREFIX_SUMMARIZATION_PROMPT}${preservedSection}${focus}`;
}

/** The glue of a split-turn summary: history first, then the turn context. */
export const SPLIT_TURN_SEPARATOR = '\n\n---\n\n**Turn Context (split turn):**\n\n';

/** Merge the history summary and the turn-prefix summary of a split turn. */
export function mergeSplitTurnSummary(historySummary: string, turnPrefixSummary: string): string {
  // A summarizer that returned an empty string must not leave a dangling
  // separator at the end of the merged summary: a delimiter with no content
  // behind it reads as a corrupt checkpoint, not as an empty turn context.
  if (turnPrefixSummary.length === 0) return historySummary;
  return `${historySummary}${SPLIT_TURN_SEPARATOR}${turnPrefixSummary}`;
}

/** Fallback history text when a split turn has nothing before it to summarize. */
export const NO_PRIOR_HISTORY_TEXT = 'No prior history.';

/** Opening tag of the deterministic disk event-log recovery footer appended to standard summaries. */
export const EVENT_LOG_RECOVERY_OPEN_TAG = '<event-log-recovery>';
/** Closing tag of the deterministic disk event-log recovery footer appended to standard summaries. */
export const EVENT_LOG_RECOVERY_CLOSE_TAG = '</event-log-recovery>';

/** Verified on-disk event-log reference for recovering pre-compaction messages. */
export interface EventLogRecoveryInfo {
  /** Absolute path verified to exist on disk when the compaction commits. */
  readonly path: string;
  /** Actual storage format of the referenced file. */
  readonly format: 'sqlite-zstd' | 'jsonl';
}

const EVENT_LOG_RECOVERY_FOOTER_RE =
  /(?:\r?\n){0,2}<event-log-recovery>[\s\S]*?<\/event-log-recovery>/gu;

/**
 * Format the compact, deterministic footer pointing to the verified on-disk
 * event log holding pre-compaction history (append-only; read-only recovery).
 */
export function formatEventLogRecoveryFooter(
  info: EventLogRecoveryInfo,
  compactionId: string,
): string {
  const detail =
    info.format === 'sqlite-zstd'
      ? `path=${info.path} format=sqlite-zstd tables=batches,entries,meta compaction=${compactionId} (read-only archive of pre-compaction messages)`
      : `path=${info.path} format=jsonl compaction=${compactionId} (read-only transcript)`;
  return `${EVENT_LOG_RECOVERY_OPEN_TAG}${detail}${EVENT_LOG_RECOVERY_CLOSE_TAG}`;
}

/**
 * Remove any previously appended deterministic `<event-log-recovery>` footer so
 * iterative compactions neither feed stale footer lines back to the LLM nor
 * accumulate duplicate footers.
 */
export function stripEventLogRecoveryFooter(summary: string): string {
  if (!summary.includes(EVENT_LOG_RECOVERY_OPEN_TAG)) return summary;
  return summary.replace(EVENT_LOG_RECOVERY_FOOTER_RE, '').trimEnd();
}

/** Wrap system instructions + task into the single prompt string the Summarizer receives. */
export function withSystemInstructions(prompt: string): string {
  return `${SUMMARIZATION_SYSTEM_PROMPT}\n\n${prompt}`;
}
