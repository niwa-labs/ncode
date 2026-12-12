// Reserved entry kinds of the context projection.
//
// The durable log is kind-agnostic: `Entry.kind` is an application-defined
// discriminator. The projection applies one filter rule and three control
// interpretations on top of that open set:
//
//   - every kind prefixed with `mcode.` is an audit/control entry: it advances
//     the fold position but NEVER becomes an LLM-visible segment;
//   - `mcode.compaction` and `mcode.context_edit` carry payload that rewrites
//     the derived view (compaction cut / per-target edits); the fold applies
//     them through the same single `foldEntry` step as every other kind, so
//     incremental application stays identical to a full rebuild;
//   - `mcode.usage` accumulates into the persisted usage fold without ever
//     touching the LLM-visible window.
//
// All other kinds are LLM context: one segment per entry, in log order.

/** Prefix of every audit/control kind; such entries never enter the LLM context. */
export const CONTROL_KIND_PREFIX = 'mcode.';

/** Control entry that replaces an older context span with a summary. */
export const COMPACTION_KIND = 'mcode.compaction';

/** Control entry that rewrites (prunes) the current derived context. */
export const CONTEXT_EDIT_KIND = 'mcode.context_edit';

/** Control entry that replaces older context with structured blocks while keeping selected entries + live tail. */
export const CONTEXT_REWRITE_KIND = 'mcode.context_rewrite';

/** Control entry recording model-attributed usage that never enters LLM context. */
export const USAGE_KIND = 'mcode.usage';

/**
 * The full frozen pi-SystemMessage a checkpoint may freeze (V-C09, pin
 * `CompactionEntry.systemMessage`: "Complete prompt and tool state at this
 * compaction boundary"). The shape is the pi-ai `SystemMessage` JSON: `role`
 * `"system"`, `content` a string or text blocks, optional named `sections`
 * (`null` removes), complete `toolsAdded` declarations, and the wall-clock
 * `timestamp`. Declared locally (like every payload type here) so the
 * projection keeps importing nothing but the backend contract types; the
 * compaction core owns the writer (`@mavis/context-compaction`
 * `frozen-system.ts`) and the two shapes are pinned equal by the
 * cross-package checkpoint test.
 */
export interface FrozenCompactionSystemMessage {
	readonly role: 'system';
	readonly content: string | readonly { readonly type: 'text'; readonly text: string }[];
	readonly sections?: Readonly<Record<string, string | null>>;
	readonly toolsAdded?: readonly { readonly name: string; readonly [field: string]: unknown }[];
	readonly toolsRemoved?: readonly { readonly name: string; readonly [field: string]: unknown }[];
	readonly timestamp: number;
}

/** Structural guard of {@link FrozenCompactionSystemMessage} (JSON-level, tolerant). */
export function isFrozenCompactionSystemMessage(value: unknown): value is FrozenCompactionSystemMessage {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	if (record.role !== undefined && record.role !== 'system') return false;
	const { content } = record;
	if (typeof content !== 'string') {
		if (!Array.isArray(content)) return false;
		for (const part of content) {
			if (typeof part !== 'object' || part === null) return false;
			if ((part as { type?: unknown }).type !== 'text') return false;
			if (typeof (part as { text?: unknown }).text !== 'string') return false;
		}
	}
	if (record.sections !== undefined) {
		if (typeof record.sections !== 'object' || record.sections === null || Array.isArray(record.sections)) {
			return false;
		}
		for (const section of Object.values(record.sections as Record<string, unknown>)) {
			if (typeof section !== 'string' && section !== null) return false;
		}
	}
	for (const list of [record.toolsAdded, record.toolsRemoved]) {
		if (list === undefined) continue;
		if (!Array.isArray(list)) return false;
		for (const item of list) {
			if (typeof item !== 'object' || item === null) return false;
			if (typeof (item as { name?: unknown }).name !== 'string') return false;
		}
	}
	if (record.timestamp !== undefined && (typeof record.timestamp !== 'number' || !Number.isFinite(record.timestamp))) {
		return false;
	}
	return true;
}

/**
 * Deterministic verbatim user messages retained across compaction boundaries
 * (structural mirror of `@mavis/context-compaction`'s `RetainedUserMessages`).
 * Declared locally so the projection keeps importing nothing but the backend
 * contract types.
 */
export interface CompactionRetainedUserMessages {
	readonly head: readonly string[];
	readonly tail: readonly string[];
	readonly omittedCount: number;
	readonly omittedTokens: number;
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
 * Tolerant parser for a checkpoint's optional `retainedUserMessages` field.
 *
 * Mirrors `@mavis/context-compaction`'s `readSavedRetainedUserMessages`:
 * returns `undefined` when absent, null, malformed, or empty; normalizes
 * `omittedCount === 0` to `{ head: [], tail: [...head, ...tail], omittedCount: 0,
 * omittedTokens: 0 }`; tolerates a legacy flat `string[]` list; and never
 * throws on foreign or legacy records.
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

/** Payload of a {@link COMPACTION_KIND} entry. */
export interface CompactionPayload {
	/** Human- or model-readable summary standing in for the dropped prefix. */
	readonly summary: string;
	/**
	 * Entry id of the first entry still kept as a segment after the cut;
	 * `null` is pi's retain-none checkpoint (the cut drops every segment).
	 * pi never persists the null on disk — `appendCompaction` substitutes the
	 * compaction entry's OWN id (`firstKeptEntryId ?? id`,
	 * coding-agent session-manager) — so the decoder normalizes that
	 * self-reference to `null` too: both spellings mean "keep nothing".
	 */
	readonly firstKeptEntryId: string | null;
	/**
	 * The frozen prompt state at the boundary — legacy prompt text
	 * (`string`), retain-none (`null`), or the V-C09 full frozen
	 * SystemMessage (object). The FOLD never reads it (it is the compaction
	 * core's replay baseline, `convert-to-llm` transcript fold), so an
	 * ABSENT field stays legal; a PRESENT value of any other shape is the
	 * same writer-contract breach a corrupt summary is.
	 */
	readonly systemMessage?: string | null | FrozenCompactionSystemMessage;
	/** Verbatim user messages retained across the compacted span, when non-empty. */
	readonly retainedUserMessages?: CompactionRetainedUserMessages;
}

/**
 * The omission variant of a {@link CONTEXT_EDIT_KIND} payload — the format
 * `@mavis/context-compaction` writes (`createOmissionEntryDraft`, the
 * overflow-recovery retraction). An omission HIDES its targets from the
 * derived context; targets that are not current segments (already cut by a
 * compaction, or never projected) stay hidden and do not raise.
 */
export interface OmissionEditPayload {
	readonly action: 'omission';
	/** Ids of the entries the projection must hide. */
	readonly targetIds: readonly string[];
	/** Human-readable cause (the overflow error, for example). Unused by the fold. */
	readonly reason?: unknown;
	/** Wall-clock stamp of the omission. Unused by the fold. */
	readonly createdAtMs?: unknown;
}

/**
 * The strict pruning variant of a {@link CONTEXT_EDIT_KIND} payload (the
 * local `pi-context-edit` shape). Unknown ids REJECT the entry — unlike the
 * omission variant, a strict prune asserts exact knowledge of the window.
 */
export interface PruneEditPayload {
	/** Entry ids to drop from the current derived segments. Unknown ids are rejected. */
	readonly removedEntryIds: readonly string[];
}

/**
 * The pi replacement variant of a {@link CONTEXT_EDIT_KIND} payload — the
 * pinned `ContextEditEntry` shape (`targetId`/`replacement`,
 * coding-agent session-manager). One append-only edit of ONE earlier entry's
 * contribution: `replacement: null` omits the target from model context,
 * `{ content }` replaces only its content. When several edits target the same
 * entry, the NEWEST edit wins (both pi projectors agree: the session-manager
 * `edits` map overwrites per target; durable `harness/context.ts` keeps "per
 * target, the newest edit in the range wins").
 */
export interface ReplacementEditPayload {
	/** Id of the edited entry; must be a current window member or the edit is inert. */
	readonly targetId: string;
	/** `null` omits the target; `{ content }` replaces its model-visible content. */
	readonly replacement: { readonly content: string | readonly unknown[] } | null;
}

/**
 * Payload of a {@link CONTEXT_EDIT_KIND} entry: the pi replacement/omission
 * variant ({@link ReplacementEditPayload}, the pinned 1.3 writer format), the
 * cross-package omission format ({@link OmissionEditPayload}, what
 * `@mavis/context-compaction` writes) or the local strict-prune format
 * ({@link PruneEditPayload}). `asContextEditPayload` throws on any other
 * shape — an unknown variant is a contract breach, never silently ignored.
 */
export type ContextEditPayload = OmissionEditPayload | PruneEditPayload | ReplacementEditPayload;

/**
 * Model-attributed usage recorded outside the LLM context — the pinned
 * `UsageEntry` shape (coding-agent session-manager: "Append model-attributed
 * usage that does not participate in LLM context"). Structurally identical to
 * pi's `Usage`; declared locally so this package keeps importing nothing but
 * the backend contract types.
 */
export interface UsagePayload {
	/** Usage category, e.g. `context`, `cache_warm`, `summary`. Writer-defined. */
	readonly kind: string;
	/** Provider id the spend is attributed to. */
	readonly provider: string;
	/** Model id the spend is attributed to. */
	readonly model: string;
	/** Token/cost counters of the recorded call. */
	readonly usage: UsageDelta;
	/** Optional human-readable qualifier; the fold does not accumulate it. */
	readonly note?: string;
}

/**
 * One usage record's counters (pi `Usage`): required core counters plus the
 * optional splits providers may omit (`cacheWrite1h`, `reasoning`).
 */
export interface UsageDelta {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly cacheWrite1h?: number;
	readonly reasoning?: number;
	readonly totalTokens: number;
	readonly cost: UsageCost;
}

/** Cost breakdown of one usage record (pi `Usage.cost`). */
export interface UsageCost {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly total: number;
}

/** Whether `kind` marks an audit/control entry that must stay out of the LLM context. */
export function isControlKind(kind: string): boolean {
	return kind.startsWith(CONTROL_KIND_PREFIX);
}

/** Narrows an unknown entry payload to a {@link CompactionPayload}; throws when malformed. */
export function asCompactionPayload(payload: unknown, entryId: string): CompactionPayload {
	if (typeof payload !== 'object' || payload === null) {
		throw new TypeError(`mcode.compaction entry ${entryId}: payload must be an object`);
	}
	const {
		summary,
		firstKeptEntryId,
		systemMessage,
		retainedUserMessages: rawRetainedUserMessages,
	} = payload as Record<string, unknown>;
	if (typeof summary !== 'string') {
		throw new TypeError(`mcode.compaction entry ${entryId}: payload.summary must be a string`);
	}
	// `null` is pi's retain-none checkpoint (the cut drops every segment). pi
	// never persists the null on disk — `appendCompaction` substitutes the
	// compaction entry's OWN id (`firstKeptEntryId ?? id`, coding-agent
	// session-manager) — so BOTH spellings mean "keep nothing"; the fold
	// (which owns the entry's id) normalizes the self-reference, while this
	// decoder only validates the shape.
	if (firstKeptEntryId !== null && (typeof firstKeptEntryId !== 'string' || firstKeptEntryId.length === 0)) {
		throw new TypeError(
			`mcode.compaction entry ${entryId}: payload.firstKeptEntryId must be a non-empty string or null`,
		);
	}
	// The fold never reads `systemMessage` (it is the compaction core's frozen
	// prompt, not the projection's), so an ABSENT field stays legal — this
	// package's declared payload shape treats it as optional. A PRESENT but
	// corrupt value, though, is the same writer-contract breach a corrupt
	// summary is: the stricter compaction parsers treat such a checkpoint as
	// malformed (audit noise), so accepting it here would let a record one
	// consumer rejected apply a cut in another. Legal spellings: legacy prompt
	// text (`string`), retain-none (`null`), and the V-C09 full frozen
	// SystemMessage (object — shape-checked here, rendered by the compaction
	// core's readers).
	if (
		systemMessage !== undefined &&
		typeof systemMessage !== 'string' &&
		systemMessage !== null &&
		!isFrozenCompactionSystemMessage(systemMessage)
	) {
		throw new TypeError(
			`mcode.compaction entry ${entryId}: payload.systemMessage must be a string, null, or a frozen system message object`,
		);
	}
	const retainedUserMessages = readCompactionRetainedUserMessages(rawRetainedUserMessages);
	return {
		summary,
		firstKeptEntryId: firstKeptEntryId as string | null,
		...(systemMessage !== undefined ? { systemMessage: systemMessage as CompactionPayload['systemMessage'] } : {}),
		...(retainedUserMessages !== undefined ? { retainedUserMessages } : {}),
	};
}

/** Narrows an unknown entry payload to a {@link ContextEditPayload}; throws when malformed or of an unknown variant. */
export function asContextEditPayload(payload: unknown, entryId: string): ContextEditPayload {
	if (typeof payload !== 'object' || payload === null) {
		throw new TypeError(`mcode.context_edit entry ${entryId}: payload must be an object`);
	}
	const record = payload as Record<string, unknown>;
	// Omission variant (the format `@mavis/context-compaction` writes). Checked
	// first: a payload carrying several variants is read as an omission — never
	// as a strict prune (which would REJECT unknown ids).
	if (record.action === 'omission') {
		const { targetIds } = record;
		if (!Array.isArray(targetIds) || targetIds.some((id) => typeof id !== 'string')) {
			throw new TypeError(`mcode.context_edit entry ${entryId}: payload.targetIds must be a string array`);
		}
		return { action: 'omission', targetIds };
	}
	// pi replacement variant (the pinned 1.3 writer format): `targetId` +
	// `replacement` (null or `{ content }`). Recognized before the legacy
	// strict prune so a mixed payload keeps the pi meaning.
	if (record.targetId !== undefined) {
		if (typeof record.targetId !== 'string' || record.targetId.length === 0) {
			throw new TypeError(`mcode.context_edit entry ${entryId}: payload.targetId must be a non-empty string`);
		}
		if (!('replacement' in record) || record.replacement === undefined) {
			throw new TypeError(
				`mcode.context_edit entry ${entryId}: payload.replacement must be present — null to omit, { content } to replace`,
			);
		}
		const { replacement } = record;
		if (replacement === null) return { targetId: record.targetId, replacement: null };
		if (typeof replacement !== 'object' || !('content' in replacement)) {
			throw new TypeError(
				`mcode.context_edit entry ${entryId}: payload.replacement must be null or an object carrying content`,
			);
		}
		const { content } = replacement as Record<string, unknown>;
		if (typeof content !== 'string' && !Array.isArray(content)) {
			throw new TypeError(
				`mcode.context_edit entry ${entryId}: payload.replacement.content must be a string or an array`,
			);
		}
		return { targetId: record.targetId, replacement: { content } };
	}
	// Strict prune variant (the local `pi-context-edit` shape).
	if (record.removedEntryIds !== undefined) {
		if (!Array.isArray(record.removedEntryIds) || record.removedEntryIds.some((id) => typeof id !== 'string')) {
			throw new TypeError(`mcode.context_edit entry ${entryId}: payload.removedEntryIds must be a string array`);
		}
		return { removedEntryIds: record.removedEntryIds };
	}
	throw new TypeError(
		`mcode.context_edit entry ${entryId}: unknown payload variant — expected ` +
			`{targetId, replacement}, {action:"omission", targetIds:[...]} or {removedEntryIds:[...]}`,
	);
}

export type ContextRewriteMode = 'living' | 'shelf' | 'tree_fold';
export type ContextRewriteTopology = 'flat_list' | 'tree' | 'dag' | 'nested_graph' | 'file_map';
export type ContextRewriteSubtaskStatus = 'done' | 'in_progress' | 'todo' | 'blocked';

export interface ContextRewriteBlock {
	readonly id: string;
	readonly title?: string;
	readonly content: string;
	readonly stepRange?: readonly [string, string];
	/** Hierarchical tree-fold depth (0 = leaf block, 1+ = folded summary of child blocks). */
	readonly level?: number;
}

export interface ContextRewriteSubtask {
	readonly id: string;
	readonly parentId?: string;
	readonly title: string;
	readonly status: ContextRewriteSubtaskStatus;
	/** Stage-level completion progress in 5% increments (0..100). */
	readonly progressPct?: number;
	/** Boolean completion flag for fine-grained leaf steps inside a stage. */
	readonly done?: boolean;
	/** True when this entry is a top-level request stage (rendered with a progress bar). */
	readonly isStage?: boolean;
	readonly detail?: string;
	readonly dependsOn?: readonly string[];
	readonly files?: readonly string[];
}

/**
 * Payload of a {@link CONTEXT_REWRITE_KIND} (`mcode.context_rewrite`) entry.
 *
 * Replaces raw segments up to `cursorEntryId` with structured `blocks` produced
 * by the companion context-structurer session, while preserving non-contiguous
 * `keptEntryIds` (anchored user messages + selected `must_keep` steps) and every
 * live entry appended after `cursorEntryId`.
 */
export interface ContextRewritePayload {
	readonly mode: ContextRewriteMode;
	readonly topology: ContextRewriteTopology;
	readonly blocks: readonly ContextRewriteBlock[];
	readonly subtasks: readonly ContextRewriteSubtask[];
	/** Entry ids at or before `cursorEntryId` that remain visible in log order. */
	readonly keptEntryIds: readonly string[];
	/** Last entry id covered by this rewrite (`null` = covers all prior entries). */
	readonly cursorEntryId: string | null;
	/** Companion hidden child session id (`purpose: 'context-structurer'`). */
	readonly structurerSessionId: string;
	readonly tokensBefore?: number;
	readonly tokensAfter?: number;
	/** Breakdown of main-session context after rewrite: structured block(s) vs kept anchors vs raw live tail. */
	readonly structuredTokens?: number;
	readonly rawKeptTokens?: number;
	readonly rawTailTokens?: number;
	readonly structurerUsedTokens?: number;
	readonly structurerSystemTokens?: number;
	readonly structurerToolsTokens?: number;
	readonly structurerContextWindowTokens?: number;
	readonly structurerModelId?: string;
	readonly structurerEffort?: string;
	readonly rolloverCount?: number;
	readonly flushCount?: number;
	/** Short coordinator transition guidance (e.g. "Stage 1 complete — advance to Stage 2"). */
	readonly stageGuidance?: string;
	/** Explicit out-of-scope guardrails derived from the user's literal request. */
	readonly outOfScope?: readonly string[];
	/** Active Worker compaction strategy resolved from the universal registry. */
	readonly workerCompactionStrategy?: string;
	/** Active Thinker companion self-compaction strategy resolved from the universal registry. */
	readonly thinkerCompactionStrategy?: string;
	/** Companion tool protocol (`unified_f3` or `legacy`). */
	readonly toolProtocol?: string;
	readonly createdAtMs?: number;
}

const VALID_REWRITE_MODES = new Set<string>(['living', 'shelf', 'tree_fold']);
const VALID_REWRITE_TOPOLOGIES = new Set<string>(['flat_list', 'tree', 'dag', 'nested_graph', 'file_map']);
const VALID_SUBTASK_STATUSES = new Set<string>(['done', 'in_progress', 'todo', 'blocked']);

/** Narrows an unknown entry payload to a {@link ContextRewritePayload}; throws when malformed. */
export function asContextRewritePayload(payload: unknown, entryId: string): ContextRewritePayload {
	if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
		throw new TypeError(`mcode.context_rewrite entry ${entryId}: payload must be an object`);
	}
	const rec = payload as Record<string, unknown>;
	if (typeof rec.mode !== 'string' || !VALID_REWRITE_MODES.has(rec.mode)) {
		throw new TypeError(`mcode.context_rewrite entry ${entryId}: invalid mode`);
	}
	if (typeof rec.topology !== 'string' || !VALID_REWRITE_TOPOLOGIES.has(rec.topology)) {
		throw new TypeError(`mcode.context_rewrite entry ${entryId}: invalid topology`);
	}
	if (!Array.isArray(rec.blocks)) {
		throw new TypeError(`mcode.context_rewrite entry ${entryId}: blocks must be an array`);
	}
	const blocks: ContextRewriteBlock[] = rec.blocks.map((item, idx) => {
		if (typeof item !== 'object' || item === null || Array.isArray(item)) {
			throw new TypeError(`mcode.context_rewrite entry ${entryId}: blocks[${idx}] must be an object`);
		}
		const b = item as Record<string, unknown>;
		if (typeof b.id !== 'string' || b.id.length === 0 || typeof b.content !== 'string') {
			throw new TypeError(`mcode.context_rewrite entry ${entryId}: blocks[${idx}] requires id and content`);
		}
		const stepRange =
			Array.isArray(b.stepRange) &&
			b.stepRange.length === 2 &&
			typeof b.stepRange[0] === 'string' &&
			typeof b.stepRange[1] === 'string'
				? ([b.stepRange[0], b.stepRange[1]] as const)
				: undefined;
		const level =
			typeof b.level === 'number' && Number.isInteger(b.level) && b.level >= 0 ? b.level : undefined;
		return {
			id: b.id,
			...(typeof b.title === 'string' ? { title: b.title } : {}),
			content: b.content,
			...(stepRange ? { stepRange } : {}),
			...(level !== undefined ? { level } : {}),
		};
	});
	if (!Array.isArray(rec.subtasks)) {
		throw new TypeError(`mcode.context_rewrite entry ${entryId}: subtasks must be an array`);
	}
	const subtasks: ContextRewriteSubtask[] = rec.subtasks.map((item, idx) => {
		if (typeof item !== 'object' || item === null || Array.isArray(item)) {
			throw new TypeError(`mcode.context_rewrite entry ${entryId}: subtasks[${idx}] must be an object`);
		}
		const s = item as Record<string, unknown>;
		if (
			typeof s.id !== 'string' ||
			s.id.length === 0 ||
			typeof s.title !== 'string' ||
			typeof s.status !== 'string' ||
			!VALID_SUBTASK_STATUSES.has(s.status)
		) {
			throw new TypeError(`mcode.context_rewrite entry ${entryId}: subtasks[${idx}] invalid shape`);
		}
		const rawPct =
			typeof s.progressPct === 'number' && Number.isFinite(s.progressPct)
				? Math.max(0, Math.min(100, Math.round(s.progressPct / 5) * 5))
				: undefined;
		return {
			id: s.id,
			...(typeof s.parentId === 'string' && s.parentId.length > 0 ? { parentId: s.parentId } : {}),
			title: s.title,
			status: s.status as ContextRewriteSubtaskStatus,
			...(rawPct !== undefined ? { progressPct: rawPct } : {}),
			...(typeof s.done === 'boolean' ? { done: s.done } : {}),
			...(typeof s.isStage === 'boolean' ? { isStage: s.isStage } : {}),
			...(typeof s.detail === 'string' ? { detail: s.detail } : {}),
			...(Array.isArray(s.dependsOn)
				? { dependsOn: s.dependsOn.filter((x): x is string => typeof x === 'string') }
				: {}),
			...(Array.isArray(s.files)
				? { files: s.files.filter((x): x is string => typeof x === 'string') }
				: {}),
		};
	});
	if (!Array.isArray(rec.keptEntryIds) || !rec.keptEntryIds.every((id) => typeof id === 'string' && id.length > 0)) {
		throw new TypeError(`mcode.context_rewrite entry ${entryId}: keptEntryIds must be non-empty strings`);
	}
	if (rec.cursorEntryId !== null && (typeof rec.cursorEntryId !== 'string' || rec.cursorEntryId.length === 0)) {
		throw new TypeError(`mcode.context_rewrite entry ${entryId}: cursorEntryId must be string or null`);
	}
	if (typeof rec.structurerSessionId !== 'string' || rec.structurerSessionId.length === 0) {
		throw new TypeError(`mcode.context_rewrite entry ${entryId}: structurerSessionId must be non-empty string`);
	}
	const optNum = (v: unknown): number | undefined =>
		typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
	const tokensBefore = optNum(rec.tokensBefore);
	const tokensAfter = optNum(rec.tokensAfter);
	const structuredTokens = optNum(rec.structuredTokens);
	const rawKeptTokens = optNum(rec.rawKeptTokens);
	const rawTailTokens = optNum(rec.rawTailTokens);
	const structurerUsedTokens = optNum(rec.structurerUsedTokens);
	const structurerSystemTokens = optNum(rec.structurerSystemTokens);
	const structurerToolsTokens = optNum(rec.structurerToolsTokens);
	const structurerContextWindowTokens = optNum(rec.structurerContextWindowTokens);
	const structurerModelId =
		typeof rec.structurerModelId === 'string' && rec.structurerModelId.trim()
			? rec.structurerModelId.trim()
			: undefined;
	const structurerEffort =
		typeof rec.structurerEffort === 'string' && rec.structurerEffort.trim()
			? rec.structurerEffort.trim()
			: undefined;
	const rolloverCount = optNum(rec.rolloverCount);
	const flushCount = optNum(rec.flushCount);
	const createdAtMs = optNum(rec.createdAtMs);
	const stageGuidance = typeof rec.stageGuidance === 'string' && rec.stageGuidance.trim() ? rec.stageGuidance.trim() : undefined;
	const outOfScope =
		Array.isArray(rec.outOfScope) && rec.outOfScope.every((v) => typeof v === 'string')
			? [...rec.outOfScope]
			: undefined;
	const workerCompactionStrategy =
		typeof rec.workerCompactionStrategy === 'string' && rec.workerCompactionStrategy.trim()
			? rec.workerCompactionStrategy.trim()
			: undefined;
	const thinkerCompactionStrategy =
		typeof rec.thinkerCompactionStrategy === 'string' && rec.thinkerCompactionStrategy.trim()
			? rec.thinkerCompactionStrategy.trim()
			: undefined;
	const toolProtocol =
		typeof rec.toolProtocol === 'string' && rec.toolProtocol.trim()
			? rec.toolProtocol.trim()
			: undefined;
	return {
		mode: rec.mode as ContextRewriteMode,
		topology: rec.topology as ContextRewriteTopology,
		blocks,
		subtasks,
		keptEntryIds: [...rec.keptEntryIds],
		cursorEntryId: rec.cursorEntryId,
		structurerSessionId: rec.structurerSessionId,
		...(tokensBefore !== undefined ? { tokensBefore } : {}),
		...(tokensAfter !== undefined ? { tokensAfter } : {}),
		...(structuredTokens !== undefined ? { structuredTokens } : {}),
		...(rawKeptTokens !== undefined ? { rawKeptTokens } : {}),
		...(rawTailTokens !== undefined ? { rawTailTokens } : {}),
		...(structurerUsedTokens !== undefined ? { structurerUsedTokens } : {}),
		...(structurerSystemTokens !== undefined ? { structurerSystemTokens } : {}),
		...(structurerToolsTokens !== undefined ? { structurerToolsTokens } : {}),
		...(structurerContextWindowTokens !== undefined ? { structurerContextWindowTokens } : {}),
		...(structurerModelId !== undefined ? { structurerModelId } : {}),
		...(structurerEffort !== undefined ? { structurerEffort } : {}),
		...(rolloverCount !== undefined ? { rolloverCount } : {}),
		...(flushCount !== undefined ? { flushCount } : {}),
		...(stageGuidance !== undefined ? { stageGuidance } : {}),
		...(outOfScope !== undefined ? { outOfScope } : {}),
		...(workerCompactionStrategy !== undefined ? { workerCompactionStrategy } : {}),
		...(thinkerCompactionStrategy !== undefined ? { thinkerCompactionStrategy } : {}),
		...(toolProtocol !== undefined ? { toolProtocol } : {}),
		...(createdAtMs !== undefined ? { createdAtMs } : {}),
	};
}

/** Narrows an unknown entry payload to a {@link UsagePayload}; throws when malformed. */
export function asUsagePayload(payload: unknown, entryId: string): UsagePayload {
	if (typeof payload !== 'object' || payload === null) {
		throw new TypeError(`mcode.usage entry ${entryId}: payload must be an object`);
	}
	const record = payload as Record<string, unknown>;
	const { kind, provider, model, usage, note } = record;
	if (typeof kind !== 'string' || kind.length === 0) {
		throw new TypeError(`mcode.usage entry ${entryId}: payload.kind must be a non-empty string`);
	}
	if (typeof provider !== 'string' || provider.length === 0) {
		throw new TypeError(`mcode.usage entry ${entryId}: payload.provider must be a non-empty string`);
	}
	if (typeof model !== 'string' || model.length === 0) {
		throw new TypeError(`mcode.usage entry ${entryId}: payload.model must be a non-empty string`);
	}
	if (typeof usage !== 'object' || usage === null) {
		throw new TypeError(`mcode.usage entry ${entryId}: payload.usage must be an object`);
	}
	const delta = usage as Record<string, unknown>;
	const { cost, cacheWrite1h, reasoning } = delta;
	const required: ReadonlyArray<[string, unknown]> = [
		['input', delta.input],
		['output', delta.output],
		['cacheRead', delta.cacheRead],
		['cacheWrite', delta.cacheWrite],
		['totalTokens', delta.totalTokens],
	];
	for (const [field, value] of required) {
		if (typeof value !== 'number' || !Number.isFinite(value)) {
			throw new TypeError(`mcode.usage entry ${entryId}: payload.usage.${field} must be a finite number`);
		}
	}
	for (const [field, value] of [
		['cacheWrite1h', cacheWrite1h],
		['reasoning', reasoning],
	] as const) {
		if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
			throw new TypeError(`mcode.usage entry ${entryId}: payload.usage.${field} must be a finite number when present`);
		}
	}
	if (typeof cost !== 'object' || cost === null) {
		throw new TypeError(`mcode.usage entry ${entryId}: payload.usage.cost must be an object`);
	}
	const costRecord = cost as Record<string, unknown>;
	for (const field of ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const) {
		const value = costRecord[field];
		if (typeof value !== 'number' || !Number.isFinite(value)) {
			throw new TypeError(`mcode.usage entry ${entryId}: payload.usage.cost.${field} must be a finite number`);
		}
	}
	if (note !== undefined && typeof note !== 'string') {
		throw new TypeError(`mcode.usage entry ${entryId}: payload.note must be a string when present`);
	}
	return {
		kind,
		provider,
		model,
		usage: {
			input: delta.input as number,
			output: delta.output as number,
			cacheRead: delta.cacheRead as number,
			cacheWrite: delta.cacheWrite as number,
			totalTokens: delta.totalTokens as number,
			...(cacheWrite1h !== undefined ? { cacheWrite1h: cacheWrite1h as number } : {}),
			...(reasoning !== undefined ? { reasoning: reasoning as number } : {}),
			cost: {
				input: costRecord.input as number,
				output: costRecord.output as number,
				cacheRead: costRecord.cacheRead as number,
				cacheWrite: costRecord.cacheWrite as number,
				total: costRecord.total as number,
			},
		},
		...(note !== undefined ? { note } : {}),
	};
}
