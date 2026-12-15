import type { ContextRewriteSubtask } from '@mavis/context-projection';

import type { BeliefLedger } from './schemas.js';

export const WORK_STATE_DELTA_CUSTOM_TYPE = 'context_work_state_delta';
export const WORK_STATE_DELTA_TAG = 'work-state-delta';

/** Compact ~400-800 token budget (~2800 chars) for append-only Worker tail deltas. */
const DEFAULT_MAX_TAIL_DELTA_CHARS = 2_800;
const MAX_ITEM_CHARS = 220;

export interface TailStageSnapshot {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly progressPct?: number;
  readonly steps: readonly {
    readonly id: string;
    readonly title: string;
    readonly done: boolean;
  }[];
}

export interface TailBeliefHypothesisSnapshot {
  readonly id: string;
  readonly statement: string;
  readonly state: string;
  readonly basis: string;
  readonly evidenceSteps: readonly string[];
}

export interface TailBeliefLedgerSnapshot {
  readonly leading: string | null;
  readonly hypotheses: readonly TailBeliefHypothesisSnapshot[];
}

/**
 * Deterministic canonical snapshot of Thinker working state across all 8 tracked
 * structural surfaces, used for RFC-7386-style append-only diffing in `--context-mode tail`.
 */
export interface StructuredTailSnapshot {
  readonly stages: readonly TailStageSnapshot[];
  readonly verified_facts: readonly string[];
  readonly files_touched: readonly string[];
  readonly edits_applied: readonly string[];
  readonly decisions_and_constraints: readonly string[];
  readonly open_next: readonly string[];
  readonly do_not_repeat: readonly string[];
  readonly belief_ledger: TailBeliefLedgerSnapshot | null;
}

export interface StructuredTailSnapshotSource {
  readonly subtasks: readonly ContextRewriteSubtask[];
  readonly verifiedFacts?: readonly string[];
  readonly filesTouched?: readonly string[];
  readonly editsApplied?: readonly string[];
  readonly decisionsAndConstraints?: readonly string[];
  readonly openNext?: readonly string[];
  readonly openQuestions?: readonly string[];
  readonly doNotRepeat?: readonly string[];
  readonly beliefLedger?: BeliefLedger;
  readonly turnBlocks?: readonly {
    readonly verifiedFacts: readonly string[];
    readonly filesTouched: readonly string[];
    readonly editsApplied: readonly string[];
    readonly decisionsAndConstraints: readonly string[];
    readonly doNotRepeat: readonly string[];
    readonly openNext: readonly string[];
  }[];
}

export interface StructuredTailDiffResult {
  readonly version: number;
  readonly supersedes: number;
  readonly changedFields: readonly string[];
  readonly patch: Readonly<Record<string, unknown>>;
  readonly rendered: string;
}

function dedupeStrings(sources: readonly (readonly string[] | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of sources) {
    if (!list) continue;
    for (const raw of list) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function normalizeStages(subtasks: readonly ContextRewriteSubtask[]): TailStageSnapshot[] {
  const topLevel = subtasks.filter((s) => s.isStage || !s.parentId);
  const childrenByParent = new Map<string, ContextRewriteSubtask[]>();
  for (const item of subtasks) {
    if (!item.parentId || item.isStage) continue;
    const list = childrenByParent.get(item.parentId);
    if (list) list.push(item);
    else childrenByParent.set(item.parentId, [item]);
  }
  return topLevel.map((stage) => {
    const children = childrenByParent.get(stage.id) ?? [];
    return {
      id: stage.id,
      title: stage.title,
      status: stage.status,
      ...(stage.progressPct !== undefined ? { progressPct: stage.progressPct } : {}),
      steps: children.map((child) => ({
        id: child.id,
        title: child.title,
        done: child.done === true || child.status === 'done',
      })),
    };
  });
}

function normalizeBeliefLedger(ledger: BeliefLedger | undefined): TailBeliefLedgerSnapshot | null {
  if (!ledger || ledger.hypotheses.length === 0) return null;
  const hypotheses = [...ledger.hypotheses]
    .map((h) => ({
      id: h.id,
      statement: h.statement.trim(),
      state: h.state,
      basis: h.basis,
      evidenceSteps: dedupeStrings([h.evidence.map((e) => e.step)]),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return {
    leading: ledger.leading ?? null,
    hypotheses,
  };
}

export function buildStructuredTailSnapshot(
  source: StructuredTailSnapshotSource,
): StructuredTailSnapshot {
  const blocks = source.turnBlocks ?? [];
  return {
    stages: normalizeStages(source.subtasks),
    verified_facts: dedupeStrings([
      source.verifiedFacts,
      ...blocks.map((b) => b.verifiedFacts),
    ]),
    files_touched: dedupeStrings([
      source.filesTouched,
      ...blocks.map((b) => b.filesTouched),
    ]),
    edits_applied: dedupeStrings([
      source.editsApplied,
      ...blocks.map((b) => b.editsApplied),
    ]),
    decisions_and_constraints: dedupeStrings([
      source.decisionsAndConstraints,
      ...blocks.map((b) => b.decisionsAndConstraints),
    ]),
    open_next: dedupeStrings([
      source.openNext,
      source.openQuestions,
      ...blocks.map((b) => b.openNext),
    ]),
    do_not_repeat: dedupeStrings([
      source.doNotRepeat,
      ...blocks.map((b) => b.doNotRepeat),
    ]),
    belief_ledger: normalizeBeliefLedger(source.beliefLedger),
  };
}

export function isStructuredTailSnapshotEmpty(snapshot: StructuredTailSnapshot): boolean {
  return (
    snapshot.stages.length === 0 &&
    snapshot.verified_facts.length === 0 &&
    snapshot.files_touched.length === 0 &&
    snapshot.edits_applied.length === 0 &&
    snapshot.decisions_and_constraints.length === 0 &&
    snapshot.open_next.length === 0 &&
    snapshot.do_not_repeat.length === 0 &&
    snapshot.belief_ledger === null
  );
}

/**
 * Pure structural detector for typed stage status transitions or belief-ledger state/leading
 * transitions (zero regexes / keyword matching).
 */
export function hasStageOrBeliefTransition(
  prev: StructuredTailSnapshot | undefined,
  next: StructuredTailSnapshot,
): boolean {
  if (!prev) {
    return next.stages.length > 0 || next.belief_ledger !== null;
  }
  const prevStages = new Map(prev.stages.map((s) => [s.id, s]));
  if (prev.stages.length !== next.stages.length) return true;
  for (const stage of next.stages) {
    const old = prevStages.get(stage.id);
    if (!old || old.status !== stage.status) return true;
  }
  const prevLedger = prev.belief_ledger;
  const nextLedger = next.belief_ledger;
  if (prevLedger === null && nextLedger === null) return false;
  if (prevLedger === null || nextLedger === null) return true;
  if (prevLedger.leading !== nextLedger.leading) return true;
  const prevHyp = new Map(prevLedger.hypotheses.map((h) => [h.id, h]));
  if (prevHyp.size !== nextLedger.hypotheses.length) return true;
  for (const h of nextLedger.hypotheses) {
    const old = prevHyp.get(h.id);
    if (!old || old.state !== h.state || old.basis !== h.basis) return true;
  }
  return false;
}

function listAddedItems(prev: readonly string[], next: readonly string[]): string[] {
  const prevSet = new Set(prev);
  return next.filter((item) => !prevSet.has(item));
}

function listsDiffer(prev: readonly string[], next: readonly string[]): boolean {
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i] !== next[i]) return true;
  }
  return false;
}

function canonicalStageKey(stage: TailStageSnapshot): string {
  return JSON.stringify(stage);
}

function diffStages(
  prev: readonly TailStageSnapshot[],
  next: readonly TailStageSnapshot[],
): TailStageSnapshot[] | undefined {
  const prevById = new Map(prev.map((s) => [s.id, s]));
  const changed: TailStageSnapshot[] = [];
  for (const stage of next) {
    const old = prevById.get(stage.id);
    if (!old || canonicalStageKey(old) !== canonicalStageKey(stage)) {
      changed.push(stage);
    }
  }
  if (changed.length > 0) return changed;
  if (prev.length !== next.length) return [...next];
  return undefined;
}

function diffBeliefLedger(
  prev: TailBeliefLedgerSnapshot | null,
  next: TailBeliefLedgerSnapshot | null,
): TailBeliefLedgerSnapshot | null | undefined {
  if (JSON.stringify(prev) === JSON.stringify(next)) return undefined;
  return next;
}

function clipText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

function clipStringList(items: readonly string[], maxItems: number, maxItemChars: number): string[] {
  return items.slice(0, maxItems).map((item) => clipText(item, maxItemChars));
}

function compactPatchForBudget(
  patch: Record<string, unknown>,
  maxChars: number,
): Record<string, unknown> {
  const renderLen = (candidate: Record<string, unknown>): number =>
    JSON.stringify(candidate, null, 2).length;
  if (renderLen(patch) <= maxChars) return patch;

  const working: Record<string, unknown> = { ...patch };
  // Step 1: bound individual string lengths and array lengths deterministically by priority.
  const listCaps: readonly (readonly [string, number, number])[] = [
    ['already_explored_or_ruled_out', 6, 140],
    ['decisions_and_constraints', 6, 150],
    ['files_touched', 12, 120],
    ['verified_facts', 8, 160],
    ['open_next', 6, 160],
    ['edits_applied', 8, 160],
  ];
  for (const [key, maxItems, itemChars] of listCaps) {
    const val = working[key];
    if (Array.isArray(val)) {
      working[key] = clipStringList(
        val.filter((item): item is string => typeof item === 'string'),
        maxItems,
        itemChars,
      );
      if (renderLen(working) <= maxChars) return working;
    }
  }

  // Step 2: tighten progressively if still over budget.
  const tightCaps: readonly (readonly [string, number, number])[] = [
    ['already_explored_or_ruled_out', 3, 100],
    ['decisions_and_constraints', 3, 100],
    ['files_touched', 6, 90],
    ['verified_facts', 4, 110],
    ['open_next', 4, 110],
    ['edits_applied', 4, 110],
  ];
  for (const [key, maxItems, itemChars] of tightCaps) {
    const val = working[key];
    if (Array.isArray(val)) {
      working[key] = clipStringList(
        val.filter((item): item is string => typeof item === 'string'),
        maxItems,
        itemChars,
      );
      if (renderLen(working) <= maxChars) return working;
    }
  }

  // Step 3: compact stages to top-level status summaries if needed.
  if (Array.isArray(working.stages)) {
    working.stages = (working.stages as readonly TailStageSnapshot[]).map((s) => ({
      id: s.id,
      title: clipText(s.title, 80),
      status: s.status,
      ...(s.progressPct !== undefined ? { progressPct: s.progressPct } : {}),
    }));
  }

  return working;
}

/**
 * Computes a deterministic RFC-7386-style structural delta between the last emitted Worker
 * tail snapshot and the current Thinker snapshot.
 *
 * Returns `undefined` (demand-driven silence: 0 tokens emitted) when nothing material changed.
 * Uses strictly positive observed-state framing with no negative prohibitions.
 */
export function computeStructuredTailDiff(input: {
  readonly previous: StructuredTailSnapshot | undefined;
  readonly current: StructuredTailSnapshot;
  readonly nextVersion: number;
  readonly maxChars?: number;
}): StructuredTailDiffResult | undefined {
  const { previous, current, nextVersion } = input;
  const maxChars = input.maxChars ?? DEFAULT_MAX_TAIL_DELTA_CHARS;
  const prev: StructuredTailSnapshot = previous ?? {
    stages: [],
    verified_facts: [],
    files_touched: [],
    edits_applied: [],
    decisions_and_constraints: [],
    open_next: [],
    do_not_repeat: [],
    belief_ledger: null,
  };

  const patch: Record<string, unknown> = {};
  const changedFields: string[] = [];

  const stagesDelta = diffStages(prev.stages, current.stages);
  if (stagesDelta && stagesDelta.length > 0) {
    patch.stages = stagesDelta.map((s) => ({
      id: s.id,
      title: clipText(s.title, MAX_ITEM_CHARS),
      status: s.status,
      ...(s.progressPct !== undefined ? { progressPct: s.progressPct } : {}),
      ...(s.steps.length > 0
        ? {
            steps_done: s.steps.filter((st) => st.done).length,
            steps_total: s.steps.length,
          }
        : {}),
    }));
    changedFields.push('stages');
  }

  const addedFacts = listAddedItems(prev.verified_facts, current.verified_facts);
  if (addedFacts.length > 0) {
    patch.verified_facts = clipStringList(addedFacts, 10, MAX_ITEM_CHARS);
    changedFields.push('verified_facts');
  }

  const addedFiles = listAddedItems(prev.files_touched, current.files_touched);
  if (addedFiles.length > 0) {
    patch.files_touched = clipStringList(addedFiles, 16, MAX_ITEM_CHARS);
    changedFields.push('files_touched');
  }

  const addedEdits = listAddedItems(prev.edits_applied, current.edits_applied);
  if (addedEdits.length > 0) {
    patch.edits_applied = clipStringList(addedEdits, 10, MAX_ITEM_CHARS);
    changedFields.push('edits_applied');
  }

  const addedDecisions = listAddedItems(
    prev.decisions_and_constraints,
    current.decisions_and_constraints,
  );
  if (addedDecisions.length > 0) {
    patch.decisions_and_constraints = clipStringList(addedDecisions, 10, MAX_ITEM_CHARS);
    changedFields.push('decisions_and_constraints');
  }

  if (listsDiffer(prev.open_next, current.open_next)) {
    patch.open_next = clipStringList(current.open_next, 10, MAX_ITEM_CHARS);
    changedFields.push('open_next');
  }

  const addedRuledOut = listAddedItems(prev.do_not_repeat, current.do_not_repeat);
  if (addedRuledOut.length > 0) {
    // Positive observed-state framing (no negative prohibition phrasing on the Worker wire).
    patch.already_explored_or_ruled_out = clipStringList(addedRuledOut, 8, MAX_ITEM_CHARS);
    changedFields.push('do_not_repeat');
  }

  const ledgerDelta = diffBeliefLedger(prev.belief_ledger, current.belief_ledger);
  if (ledgerDelta !== undefined) {
    patch.belief_ledger = ledgerDelta;
    changedFields.push('belief_ledger');
  }

  if (changedFields.length === 0) {
    return undefined;
  }

  const version = Math.max(1, Math.trunc(nextVersion));
  const supersedes = Math.max(0, version - 1);
  const boundedPatch = compactPatchForBudget(patch, maxChars);
  const rendered = [
    `<${WORK_STATE_DELTA_TAG} version="v${version}" supersedes="v${supersedes}">`,
    'Observed working-state update (append-only state delta; prior history remains unchanged).',
    '```json',
    JSON.stringify(boundedPatch, null, 2),
    '```',
    `</${WORK_STATE_DELTA_TAG}>`,
  ].join('\n');

  return {
    version,
    supersedes,
    changedFields,
    patch: boundedPatch,
    rendered,
  };
}
