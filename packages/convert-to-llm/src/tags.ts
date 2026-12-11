/**
 * pi coding-agent conversion tags — the custom message roles of the pinned
 * tree's `core/messages.ts` (pin 48c8f32), ported byte-exact as the single
 * owner of these templates in our tree (port-plan §4: the
 * convert-to-llm/outbound-normalizer row «сливается»; the vendored pin copy
 * remains the oracle in the parity tests only).
 *
 * V-C10 (plan §9.1): "Pi custom/bashExecution/!!/summary tags + наши
 * omit/merge/reminder/video/image/orphan rules". The tag TEXTS below are
 * pi-exact; how the records ride in our pipeline (reminder splitting, batch
 * joins, cache keys) stays our per-entry stage's own rules.
 */

/** pi `COMPACTION_SUMMARY_PREFIX` (coding-agent core/messages.ts:11). */
export const COMPACTION_SUMMARY_PREFIX =
	'The conversation history before this point was compacted into the following summary:\n\n<summary>\n';

/** pi `COMPACTION_SUMMARY_SUFFIX` (coding-agent core/messages.ts:16). */
export const COMPACTION_SUMMARY_SUFFIX = '\n</summary>';

/**
 * Preamble placed between `<verbatim-user-messages>` and `<summary>` when a
 * compaction checkpoint carries retained verbatim user messages. Byte-identical
 * to `@mavis/context-compaction`'s `COMPACTION_SUMMARY_PREAMBLE_WITH_RETAINED_USERS`.
 */
export const COMPACTION_SUMMARY_PREAMBLE_WITH_RETAINED_USERS =
	'The conversation history before this point was compacted into the following summary. The user messages immediately above are preserved verbatim from the compacted conversation (oldest to newest) as historical requirements and constraints; where a note marks an omitted middle section, those omitted messages are covered by this summary. Any later decision recorded in the summary below (including questionnaire/plan answers or completed/withdrawn work) takes precedence over earlier user messages — do not re-execute completed, superseded, or withdrawn requests. Messages appearing after </summary> occurred after this summary was prepared and take precedence over both the verbatim history and the summary.';

const VERBATIM_OPEN_TAG = '<verbatim-user-messages>';
const VERBATIM_CLOSE_TAG = '</verbatim-user-messages>';
const VERBATIM_HEADER_LINE =
	'Earlier user messages from the compacted history (verbatim, oldest to newest — historical requirements and constraints; see the summary immediately below for what was already completed, withdrawn, or superseded by later decisions):';

/**
 * Deterministic verbatim user messages retained across compaction boundaries
 * (structural mirror of `@mavis/context-compaction`'s `RetainedUserMessages`
 * and `@mavis/context-projection`'s `CompactionRetainedUserMessages`).
 */
export interface CompactionRetainedUserMessages {
	readonly head: readonly string[];
	readonly tail: readonly string[];
	readonly omittedCount: number;
	readonly omittedTokens: number;
}

/** pi `BRANCH_SUMMARY_PREFIX` (coding-agent core/messages.ts:19). */
export const BRANCH_SUMMARY_PREFIX =
	'The following is a summary of a branch that this conversation came back from:\n\n<summary>\n';

/** pi `BRANCH_SUMMARY_SUFFIX` (coding-agent core/messages.ts:24). */
export const BRANCH_SUMMARY_SUFFIX = '</summary>';

/** A bash-execution message as stored in the log — pi `BashExecutionMessage` (core/messages.ts:29). */
export interface BashExecutionFields {
	readonly command: string;
	readonly output: string;
	readonly exitCode: number | undefined;
	readonly cancelled: boolean;
	readonly truncated: boolean;
	readonly fullOutputPath?: string;
	/** The `!!` prefix: excluded from LLM context (pi `excludeFromContext`). */
	readonly excludeFromContext?: boolean;
}

/** A custom (extension-injected) message — pi `CustomMessage` (core/messages.ts:46). */
export interface CustomMessageFields {
	readonly customType: string;
	/** String or content blocks; a string is a single text block (pi convertToLlm). */
	readonly content: string | readonly unknown[];
	readonly display: boolean;
}

/** Branch-summary fields — pi `BranchSummaryMessage` (core/messages.ts:55). */
export interface BranchSummaryFields {
	readonly summary: string;
}

/** Compaction-summary fields — pi `CompactionSummaryMessage` (core/messages.ts:62). */
export interface CompactionSummaryFields {
	readonly summary: string;
	readonly tokensBefore: number;
	readonly retainedUserMessages?: CompactionRetainedUserMessages;
}

function readNonEmptyStringList(value: unknown): string[] | undefined {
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
 * Tolerant parser for a compaction record's optional `retainedUserMessages`
 * field. Mirrors `@mavis/context-compaction`'s `readSavedRetainedUserMessages`
 * and `@mavis/context-projection`'s `readCompactionRetainedUserMessages`.
 */
export function readCompactionRetainedUserMessages(
	raw: unknown,
): CompactionRetainedUserMessages | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (Array.isArray(raw)) {
		const items = readNonEmptyStringList(raw);
		if (items === undefined || items.length === 0) return undefined;
		return {
			head: [],
			tail: items,
			omittedCount: 0,
			omittedTokens: 0,
		};
	}
	if (typeof raw !== 'object') return undefined;
	const record = raw as {
		head?: unknown;
		tail?: unknown;
		omittedCount?: unknown;
		omittedTokens?: unknown;
	};
	const head = readNonEmptyStringList(record.head) ?? [];
	const tail = readNonEmptyStringList(record.tail) ?? [];
	if (head.length === 0 && tail.length === 0) return undefined;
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
	if (omittedCount <= 0) {
		return {
			head: [],
			tail: [...head, ...tail],
			omittedCount: 0,
			omittedTokens: 0,
		};
	}
	return {
		head,
		tail,
		omittedCount,
		omittedTokens,
	};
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

function formatRetainedUserMessages(
	retained: CompactionRetainedUserMessages | undefined,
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
 * Renders a compaction checkpoint's LLM-visible user message text, byte-identical
 * to `@mavis/context-compaction`'s `renderCompactionSummaryText`: returns
 * `fields.summary` unchanged when no retained user messages are present, or
 * `<verbatim-user-messages>...</verbatim-user-messages>` chronologically before
 * the preamble and `<summary>...</summary>` when non-empty.
 */
export function renderCompactionSummaryWithRetainedUsers(fields: {
	readonly summary: string;
	readonly retainedUserMessages?: CompactionRetainedUserMessages;
}): string {
	const verbatimBlock = formatRetainedUserMessages(fields.retainedUserMessages);
	if (verbatimBlock.length === 0) return fields.summary;
	return `${verbatimBlock}\n\n${COMPACTION_SUMMARY_PREAMBLE_WITH_RETAINED_USERS}\n\n<summary>\n${fields.summary}\n</summary>`;
}

/**
 * Renders one bash execution as its user-message text — pi
 * `bashExecutionToText` (core/messages.ts:82) byte-exact: output fence,
 * `(no output)`, cancelled / non-zero exit notes, truncation pointer.
 */
export function bashExecutionToText(fields: BashExecutionFields): string {
	let text = `Ran \`${fields.command}\`\n`;
	if (fields.output) {
		text += `\`\`\`\n${fields.output}\n\`\`\``;
	} else {
		text += '(no output)';
	}
	if (fields.cancelled) {
		text += '\n\n(command cancelled)';
	} else if (fields.exitCode !== null && fields.exitCode !== undefined && fields.exitCode !== 0) {
		text += `\n\nCommand exited with code ${fields.exitCode}`;
	}
	if (fields.truncated && fields.fullOutputPath) {
		text += `\n\n[Output truncated. Full output: ${fields.fullOutputPath}]`;
	}
	return text;
}

/** Branch-summary user text: pi prefix + summary + suffix (pi convertToLlm, core/messages.ts:170). */
export function branchSummaryText(fields: BranchSummaryFields): string {
	return BRANCH_SUMMARY_PREFIX + fields.summary + BRANCH_SUMMARY_SUFFIX;
}

/** Compaction-summary user text: `E_single_before` when retained user messages are present, else pi prefix + summary + suffix. */
export function compactionSummaryText(fields: CompactionSummaryFields): string {
	if (
		fields.retainedUserMessages !== undefined &&
		(fields.retainedUserMessages.head.length > 0 || fields.retainedUserMessages.tail.length > 0)
	) {
		return renderCompactionSummaryWithRetainedUsers(fields);
	}
	return COMPACTION_SUMMARY_PREFIX + fields.summary + COMPACTION_SUMMARY_SUFFIX;
}
