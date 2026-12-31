import { and, asc, eq, inArray, sql } from 'drizzle-orm';

import { createLogger } from '@mavis/logging';

import type { AppDb } from '../../../../infra/db/client.js';
import {
  legacyMessages,
  messageRowMigrations,
  messageRows,
} from '../../../../infra/db/schema/messages.js';
import { sessionTurnResources } from '../../../../infra/db/schema/session-resources.js';
import { decodeDisplayMessage, normalizedFromRow } from './codec.js';
import { MessageDataCorruptionError } from './contract.js';
import type { DisplayMessageRecord, NormalizedDisplayMessage } from './contract.js';

/** Structured runtime diagnostics; the namespace is the `mcode:runtime` registry entry. */
const log = createLogger('mcode:runtime');

/**
 * Blobs at or below both bounds keep the historical one-shot backfill: a single
 * transaction parses the blob, inserts every row, writes the completion marker
 * and clears the blob. Anything larger is backfilled in staged portions so that
 * opening a fat legacy session never parses plus re-inserts the whole display
 * history inside one synchronous transaction (R7 staged backfill).
 */
export const DISPLAY_BACKFILL_FAST_PATH_MAX_RECORDS = 512;
export const DISPLAY_BACKFILL_FAST_PATH_MAX_BLOB_CHARS = 4 * 1024 * 1024;
/** Newest records written synchronously before the activation gate opens. */
export const DISPLAY_BACKFILL_TAIL_RECORDS = 256;
/** Older records written per background transaction. */
export const DISPLAY_BACKFILL_CHUNK_RECORDS = 256;

/** Lazy legacy display materialization seam consumed by display readers such as Peek. */
export interface MessageDisplayReadiness {
  ensureDisplayReady(sessionId: string): Promise<void>;
}

export interface LegacyDisplayRowBackfillCallbacks {
  normalizeLegacy(message: DisplayMessageRecord, index: number): NormalizedDisplayMessage;
  writeNormalized(db: AppDb, sessionId: string, message: NormalizedDisplayMessage): void;
  clearExistingRows(db: AppDb, sessionId: string): void;
}

/**
 * Per-transaction display write sink. `rowId` carries the staged backfill's
 * reserved row id; non-staged callers always receive `undefined` and let the
 * table's autoincrement assign the id.
 */
export type LegacyDisplayWriteSink = (
  db: AppDb,
  message: DisplayMessageRecord,
  index: number,
  rowId: number | undefined,
) => void;

interface LegacyBlobProbeRow {
  readonly isValid: number;
  readonly rootType: string | null;
  readonly arrayLength: number;
}

interface LegacyBlobElementRow {
  readonly elemType: string;
  readonly elemJson: string;
}

interface IterableSqliteStatement {
  iterate(...params: unknown[]): IterableIterator<unknown>;
}

const LEGACY_ELEMENTS_SQL = `
  SELECT j.type AS elemType, j.value AS elemJson
  FROM local_runtime_messages AS l, json_each(l.display_messages_json) AS j
  WHERE l.session_id = ?
  ORDER BY j.key ASC
`;

function probeLegacyDisplayBlob(db: AppDb, sessionId: string): 'none' | 'empty' | 'non-empty' {
  const probe = db.get<LegacyBlobProbeRow>(sql`
    SELECT
      json_valid(l.display_messages_json) AS isValid,
      CASE WHEN json_valid(l.display_messages_json) THEN json_type(l.display_messages_json) END AS rootType,
      CASE
        WHEN json_valid(l.display_messages_json) AND json_type(l.display_messages_json) = 'array'
          THEN json_array_length(l.display_messages_json)
        ELSE -1
      END AS arrayLength
    FROM ${legacyMessages} AS l
    WHERE l.session_id = ${sessionId}
  `);
  if (!probe) return 'none';
  if (!probe.isValid || probe.rootType !== 'array') {
    throw new MessageDataCorruptionError(sessionId, 'legacy-display-blob');
  }
  return probe.arrayLength === 0 ? 'empty' : 'non-empty';
}

function isIterableSqliteStatement(value: unknown): value is IterableSqliteStatement {
  return isPlainRecord(value) && typeof value.iterate === 'function';
}

function getSqliteElementIterator(db: AppDb, sessionId: string): Iterable<LegacyBlobElementRow> {
  const rawClient: unknown = Reflect.get(db, '$client');
  if (isPlainRecord(rawClient) && typeof rawClient.prepare === 'function') {
    const stmt: unknown = rawClient.prepare(LEGACY_ELEMENTS_SQL);
    if (isIterableSqliteStatement(stmt)) {
      return {
        *[Symbol.iterator]() {
          for (const row of stmt.iterate(sessionId)) {
            if (isLegacyElementRow(row)) yield row;
          }
        },
      };
    }
  }
  return db.all<LegacyBlobElementRow>(sql`
    SELECT j.type AS elemType, j.value AS elemJson
    FROM ${legacyMessages} AS l, json_each(l.display_messages_json) AS j
    WHERE l.session_id = ${sessionId}
    ORDER BY j.key ASC
  `);
}

function parseLegacyElement(sessionId: string, elem: LegacyBlobElementRow): DisplayMessageRecord {
  if (elem.elemType !== 'object') {
    throw new MessageDataCorruptionError(sessionId, 'legacy-display-blob');
  }
  const parsed: unknown = JSON.parse(elem.elemJson);
  if (!isObject(parsed)) {
    throw new MessageDataCorruptionError(sessionId, 'legacy-display-blob');
  }
  return parsed;
}

function markBackfilledAndClearDisplayBlob(db: AppDb, sessionId: string, nowMs: number): void {
  db.insert(messageRowMigrations)
    .values({ sessionId, displayRowsBackfilledAtMs: nowMs })
    .onConflictDoNothing()
    .run();
  db.update(legacyMessages)
    .set({ displayMessagesJson: '[]' })
    .where(eq(legacyMessages.sessionId, sessionId))
    .run();
}

function validateCurrentRows(
  currentRows: readonly (typeof messageRows.$inferSelect)[],
): NormalizedDisplayMessage[] {
  return currentRows.map((row) => {
    const decoded = decodeDisplayMessage(row);
    const rawNorm = normalizedFromRow(row);
    return !rawNorm.role && typeof decoded.role === 'string' && decoded.role.length > 0
      ? { ...rawNorm, role: decoded.role }
      : rawNorm;
  });
}

/**
 * Deduplicates legacy entries by `msgId`, keeping the latest occurrence's payload at the first
 * occurrence's slot so streaming drafts never shadow final replies (`F-63ba3b` / `F-97448d`).
 */
function dedupeLegacyLatestWins(
  items: readonly NormalizedDisplayMessage[],
): NormalizedDisplayMessage[] {
  const deduped: NormalizedDisplayMessage[] = [];
  const slotById = new Map<string, number>();
  for (const item of items) {
    const existingSlot = slotById.get(item.msgId);
    if (existingSlot === undefined) {
      slotById.set(item.msgId, deduped.length);
      deduped.push(item);
    } else {
      deduped[existingSlot] = item;
    }
  }
  return deduped;
}

function emitMessage(
  merged: NormalizedDisplayMessage[],
  emittedIds: Set<string>,
  emittedTurns: Set<string>,
  item: NormalizedDisplayMessage,
): void {
  if (emittedIds.has(item.msgId)) return;
  emittedIds.add(item.msgId);
  if (item.turnId) emittedTurns.add(item.turnId);
  merged.push(item);
}

function appendUnanchoredLegacy(
  merged: NormalizedDisplayMessage[],
  state: {
    readonly emittedIds: Set<string>;
    readonly emittedTurns: Set<string>;
    readonly inCurrent: ReadonlySet<string>;
  },
  slice: readonly NormalizedDisplayMessage[],
): void {
  for (const item of slice) {
    if (!state.inCurrent.has(item.msgId)) {
      emitMessage(merged, state.emittedIds, state.emittedTurns, item);
    }
  }
}

function shouldEmitCurrentBeforeLegacy(
  cur: NormalizedDisplayMessage,
  leg: NormalizedDisplayMessage,
  emittedTurns: ReadonlySet<string>,
): boolean {
  const curContinuesTurn = Boolean(cur.turnId && emittedTurns.has(cur.turnId));
  const legContinuesTurn = Boolean(leg.turnId && emittedTurns.has(leg.turnId));
  if (curContinuesTurn !== legContinuesTurn) return curContinuesTurn;
  return cur.createdAtMs <= leg.createdAtMs;
}

function mergeRemainingTails(
  merged: NormalizedDisplayMessage[],
  state: {
    readonly emittedIds: Set<string>;
    readonly emittedTurns: Set<string>;
    readonly inCurrent: ReadonlySet<string>;
  },
  legacyTail: readonly NormalizedDisplayMessage[],
  currentTail: readonly NormalizedDisplayMessage[],
): void {
  const unanchoredLegacy = legacyTail.filter(
    (item) => !state.inCurrent.has(item.msgId) && !state.emittedIds.has(item.msgId),
  );
  let legIdx = 0;
  let curIdx = 0;
  while (legIdx < unanchoredLegacy.length && curIdx < currentTail.length) {
    const leg = unanchoredLegacy[legIdx];
    const cur = currentTail[curIdx];
    if (!leg || !cur) break;
    if (shouldEmitCurrentBeforeLegacy(cur, leg, state.emittedTurns)) {
      emitMessage(merged, state.emittedIds, state.emittedTurns, cur);
      curIdx += 1;
    } else {
      emitMessage(merged, state.emittedIds, state.emittedTurns, leg);
      legIdx += 1;
    }
  }
  for (let i = curIdx; i < currentTail.length; i += 1) {
    const item = currentTail[i];
    if (item) emitMessage(merged, state.emittedIds, state.emittedTurns, item);
  }
  for (let i = legIdx; i < unanchoredLegacy.length; i += 1) {
    const item = unanchoredLegacy[i];
    if (item) emitMessage(merged, state.emittedIds, state.emittedTurns, item);
  }
}

/**
 * Merges `rawLegacy` with `currentRows` in O(n) (`F-1833ed`), preserving 100% of `currentRows`
 * relative order and turn/timestamp tail ordering (`F-28db21`) with latest-wins draft dedupe.
 */
function mergeLegacyAndValidatedCurrentRows(
  rawLegacy: readonly NormalizedDisplayMessage[],
  currentRows: readonly (typeof messageRows.$inferSelect)[],
): NormalizedDisplayMessage[] {
  const normalizedLegacy = dedupeLegacyLatestWins(rawLegacy);
  const currentNormalized = dedupeLegacyLatestWins(validateCurrentRows(currentRows));
  const inCurrent = new Set(currentNormalized.map((item) => item.msgId));
  const legacyIndexById = new Map<string, number>();
  let firstSharedLegIdx = -1;
  normalizedLegacy.forEach((item, idx) => {
    legacyIndexById.set(item.msgId, idx);
    if (inCurrent.has(item.msgId) && firstSharedLegIdx < 0) firstSharedLegIdx = idx;
  });

  const merged: NormalizedDisplayMessage[] = [];
  const state = {
    emittedIds: new Set<string>(),
    emittedTurns: new Set<string>(),
    inCurrent,
  };
  if (firstSharedLegIdx < 0) {
    appendUnanchoredLegacy(merged, state, normalizedLegacy);
    for (const cur of currentNormalized) {
      emitMessage(merged, state.emittedIds, state.emittedTurns, cur);
    }
    return merged;
  }

  appendUnanchoredLegacy(merged, state, normalizedLegacy.slice(0, firstSharedLegIdx));
  let legacyCursor = firstSharedLegIdx;
  let lastAnchorCurIdx = -1;
  currentNormalized.forEach((cur, idx) => {
    if (legacyIndexById.has(cur.msgId)) lastAnchorCurIdx = idx;
  });

  for (let curIdx = 0; curIdx <= lastAnchorCurIdx; curIdx += 1) {
    const cur = currentNormalized[curIdx];
    if (!cur) continue;
    const pos = legacyIndexById.get(cur.msgId) ?? -1;
    if (pos >= legacyCursor) {
      appendUnanchoredLegacy(merged, state, normalizedLegacy.slice(legacyCursor, pos));
      legacyCursor = pos + 1;
    }
    emitMessage(merged, state.emittedIds, state.emittedTurns, cur);
  }

  mergeRemainingTails(
    merged,
    state,
    normalizedLegacy.slice(legacyCursor),
    currentNormalized.slice(lastAnchorCurIdx + 1),
  );
  return merged;
}

function restoreSavedTurnResources(
  db: AppDb,
  sessionId: string,
  savedTurnResources: readonly (typeof sessionTurnResources.$inferSelect)[],
): void {
  if (savedTurnResources.length === 0) return;
  const savedMessageIds = [...new Set(savedTurnResources.map((row) => row.messageId))];
  db.delete(sessionTurnResources)
    .where(
      and(
        eq(sessionTurnResources.sessionId, sessionId),
        inArray(sessionTurnResources.messageId, savedMessageIds),
      ),
    )
    .run();
  for (const resourceRow of savedTurnResources) {
    db.insert(sessionTurnResources).values(resourceRow).onConflictDoNothing().run();
  }
}

export function ensureMessageRowsReadyInTransaction(
  db: AppDb,
  sessionId: string,
  nowMs: number,
  callbacks: LegacyDisplayRowBackfillCallbacks,
): boolean {
  const marker = db
    .select({ sessionId: messageRowMigrations.sessionId })
    .from(messageRowMigrations)
    .where(eq(messageRowMigrations.sessionId, sessionId))
    .get();
  if (marker) return false;

  const probe = probeLegacyDisplayBlob(db, sessionId);
  if (probe === 'none') {
    db.insert(messageRowMigrations)
      .values({ sessionId, displayRowsBackfilledAtMs: nowMs })
      .onConflictDoNothing()
      .run();
    return false;
  }
  if (probe === 'empty') {
    markBackfilledAndClearDisplayBlob(db, sessionId, nowMs);
    return false;
  }

  const currentRows = db
    .select()
    .from(messageRows)
    .where(eq(messageRows.sessionId, sessionId))
    .orderBy(asc(messageRows.id))
    .all();

  if (currentRows.length === 0) {
    let index = 0;
    for (const elem of getSqliteElementIterator(db, sessionId)) {
      const parsed = parseLegacyElement(sessionId, elem);
      callbacks.writeNormalized(db, sessionId, callbacks.normalizeLegacy(parsed, index));
      index += 1;
    }
    markBackfilledAndClearDisplayBlob(db, sessionId, nowMs);
    return index > 0;
  }

  const normalizedLegacy: NormalizedDisplayMessage[] = [];
  let index = 0;
  for (const elem of getSqliteElementIterator(db, sessionId)) {
    normalizedLegacy.push(callbacks.normalizeLegacy(parseLegacyElement(sessionId, elem), index));
    index += 1;
  }
  const merged = mergeLegacyAndValidatedCurrentRows(normalizedLegacy, currentRows);
  const savedTurnResources = db
    .select()
    .from(sessionTurnResources)
    .where(eq(sessionTurnResources.sessionId, sessionId))
    .all();
  callbacks.clearExistingRows(db, sessionId);
  for (const item of merged) callbacks.writeNormalized(db, sessionId, item);
  restoreSavedTurnResources(db, sessionId, savedTurnResources);
  markBackfilledAndClearDisplayBlob(db, sessionId, nowMs);
  return merged.length > 0;
}

/**
 * Read/activation path (R7 gate). Small blobs run the exact one-shot backfill;
 * large blobs write only the newest portion ("tail") in one transaction, open
 * the activation gate immediately and leave the remaining older portions to
 * `stepDisplayRowsBackfill` in the background. Reads stay unblocked once the
 * tail is committed; the completion marker only appears after every record is
 * backfilled, so crash recovery restarts the whole staged pass idempotently.
 */
export function ensureMessageRowsReadyStaged(
  db: AppDb,
  sessionId: string,
  nowMs: () => number,
  sink: LegacyDisplayWriteSink,
  oneShot: (tx: AppDb) => void,
): void {
  if (hasMarker(db, sessionId)) return;
  if (stagedState(db, sessionId)) return;
  const source = selectLegacySource(db, sessionId);
  const raw = source?.displayMessagesJson ?? '[]';
  const messages = parseLegacyMessages(raw, sessionId);
  const small =
    messages.length <= DISPLAY_BACKFILL_FAST_PATH_MAX_RECORDS &&
    raw.length <= DISPLAY_BACKFILL_FAST_PATH_MAX_BLOB_CHARS;
  // Rows without a completion marker come from an interrupted staged pass or an
  // older partial migration; the one-shot pass merges them with the blob.
  if (small || hasUnmarkedRows(db, sessionId, source)) {
    db.transaction(oneShot, { behavior: 'immediate' });
    return;
  }
  const tailStart = Math.max(0, messages.length - DISPLAY_BACKFILL_TAIL_RECORDS);
  const state: StagedDisplayBackfillState = {
    messages,
    recordsTotal: messages.length,
    tailStart,
    baseId: 0,
    nextIndex: 0,
    chunks: 0,
    activated: false,
    startedAtMs: performance.now(),
  };
  setStagedState(db, sessionId, state);
  log.child({ sessionId }).debug('legacy display backfill start', {
    recordsTotal: state.recordsTotal,
    blobChars: raw.length,
    activationRecords: state.recordsTotal - tailStart,
  });
  stepDisplayRowsBackfill(db, sessionId, nowMs, sink);
}

/**
 * Write path inside a caller-owned transaction. An active staged backfill is
 * absorbed here with reservation-aligned ids (row order stays identical to the
 * blob order); otherwise this is the plain one-shot backfill. Completing here
 * lets the pending background steps observe the marker and stop.
 */
export function ensureMessageRowsReadyInOpenedTransaction(
  topLevelDb: AppDb,
  tx: AppDb,
  sessionId: string,
  nowMs: number,
  sink: LegacyDisplayWriteSink,
  callbacks: LegacyDisplayRowBackfillCallbacks,
): boolean {
  if (hasMarker(tx, sessionId)) {
    dropStagedState(topLevelDb, sessionId);
    return false;
  }
  const state = stagedState(topLevelDb, sessionId);
  if (!state) {
    return ensureMessageRowsReadyInTransaction(tx, sessionId, nowMs, callbacks);
  }
  const source = selectLegacySource(tx, sessionId);
  if (isLegacySourceGone(source)) {
    // Session data was removed while the staged pass was in flight.
    dropStagedState(topLevelDb, sessionId);
    return false;
  }
  for (let index = 0; index < state.recordsTotal; index += 1) {
    sink(tx, state.messages[index], index, state.baseId + 1 + index);
  }
  insertMarker(tx, sessionId, nowMs);
  clearLegacyBlob(tx, sessionId);
  dropStagedState(topLevelDb, sessionId);
  log.child({ sessionId }).debug('legacy display backfill done', {
    records: state.recordsTotal,
    chunks: state.chunks + 1,
    durationMs: performance.now() - state.startedAtMs,
    via: 'write',
    outcome: 'completed',
  });
  return true;
}

/**
 * Process at most one staged portion: the activation tail on the first call,
 * then one prefix chunk per call, then the completion transaction. The
 * production scheduler chains this through `setTimeout(0)`; tests drive it
 * directly. Returns whether another step is required.
 */
export function stepDisplayRowsBackfill(
  db: AppDb,
  sessionId: string,
  nowMs: () => number,
  sink: LegacyDisplayWriteSink,
): boolean {
  const state = stagedState(db, sessionId);
  if (!state) return false;
  if (!state.activated) return activateStagedBackfill(db, sessionId, nowMs, sink, state);
  return extendStagedBackfill(db, sessionId, nowMs, sink, state);
}

interface StagedDisplayBackfillState {
  readonly messages: readonly DisplayMessageRecord[];
  readonly recordsTotal: number;
  /** Blob index where the activation tail begins; the background prefix ends here. */
  readonly tailStart: number;
  /** Reservation base: blob record `index` becomes row id `baseId + 1 + index`. */
  baseId: number;
  /** Number of prefix records (blob front) already committed. */
  nextIndex: number;
  chunks: number;
  activated: boolean;
  readonly startedAtMs: number;
}

/**
 * In-process checkpoint of staged backfills keyed by connection. The legacy
 * blob and the missing completion marker are the durable record of an
 * unfinished pass: after a crash the next activation merges the partial rows
 * with the blob in one transaction, and every row write is an upsert, so redo is idempotent.
 */
const stagedBackfills = new WeakMap<AppDb, Map<string, StagedDisplayBackfillState>>();

function stagedState(db: AppDb, sessionId: string): StagedDisplayBackfillState | undefined {
  return stagedBackfills.get(db)?.get(sessionId);
}

function setStagedState(db: AppDb, sessionId: string, state: StagedDisplayBackfillState): void {
  let sessions = stagedBackfills.get(db);
  if (!sessions) {
    sessions = new Map();
    stagedBackfills.set(db, sessions);
  }
  sessions.set(sessionId, state);
}

function dropStagedState(db: AppDb, sessionId: string): void {
  stagedBackfills.get(db)?.delete(sessionId);
}

function activateStagedBackfill(
  db: AppDb,
  sessionId: string,
  nowMs: () => number,
  sink: LegacyDisplayWriteSink,
  state: StagedDisplayBackfillState,
): boolean {
  const sessionLog = log.child({ sessionId });
  const stepStartedAtMs = performance.now();
  let superseded = false;
  let aborted = false;
  try {
    db.transaction(
      (tx) => {
        if (hasMarker(tx, sessionId)) {
          superseded = true;
          return;
        }
        const source = selectLegacySource(tx, sessionId);
        if (isLegacySourceGone(source)) {
          aborted = true;
          return;
        }
        if (hasUnmarkedRows(tx, sessionId, source)) {
          tx.delete(messageRows).where(eq(messageRows.sessionId, sessionId)).run();
        }
        // Reserve one id per blob record above the current global maximum so
        // the tail (written first) keeps higher ids than the older prefix that
        // background chunks insert afterwards: row id order stays identical to
        // blob order for every read, rewind and prefix copy.
        state.baseId = selectMaxMessageRowId(tx);
        for (let index = state.tailStart; index < state.recordsTotal; index += 1) {
          sink(tx, state.messages[index], index, state.baseId + 1 + index);
        }
      },
      { behavior: 'immediate' },
    );
  } catch (error) {
    dropStagedState(db, sessionId);
    sessionLog.warn('legacy display backfill failed', { err: error, phase: 'activation' });
    throw error;
  }
  state.activated = true;
  state.chunks += 1;
  if (superseded || aborted) {
    dropStagedState(db, sessionId);
    sessionLog.debug('legacy display backfill done', {
      records: state.recordsTotal,
      chunks: state.chunks,
      durationMs: performance.now() - state.startedAtMs,
      via: 'activation',
      outcome: superseded ? 'superseded' : 'aborted',
    });
    return false;
  }
  sessionLog.debug('legacy display backfill chunk', {
    phase: 'activation',
    written: state.recordsTotal - state.tailStart,
    cursor: 0,
    recordsTotal: state.recordsTotal,
    durationMs: performance.now() - stepStartedAtMs,
  });
  return scheduleOrFinalize(db, sessionId, nowMs, sink, state);
}

function extendStagedBackfill(
  db: AppDb,
  sessionId: string,
  nowMs: () => number,
  sink: LegacyDisplayWriteSink,
  state: StagedDisplayBackfillState,
): boolean {
  const sessionLog = log.child({ sessionId });
  const from = state.nextIndex;
  const to = Math.min(from + DISPLAY_BACKFILL_CHUNK_RECORDS, state.tailStart);
  const stepStartedAtMs = performance.now();
  let superseded = false;
  let aborted = false;
  try {
    db.transaction(
      (tx) => {
        if (hasMarker(tx, sessionId)) {
          superseded = true;
          return;
        }
        if (isLegacySourceGone(selectLegacySource(tx, sessionId))) {
          aborted = true;
          return;
        }
        for (let index = from; index < to; index += 1) {
          sink(tx, state.messages[index], index, state.baseId + 1 + index);
        }
      },
      { behavior: 'immediate' },
    );
  } catch (error) {
    dropStagedState(db, sessionId);
    // A background failure never surfaces into a read; the next activation
    // restarts the staged pass from the intact legacy blob.
    sessionLog.warn('legacy display backfill failed', {
      err: error,
      phase: 'background',
      cursor: from,
    });
    return false;
  }
  if (superseded || aborted) {
    dropStagedState(db, sessionId);
    sessionLog.debug('legacy display backfill done', {
      records: state.recordsTotal,
      chunks: state.chunks,
      durationMs: performance.now() - state.startedAtMs,
      via: 'background',
      outcome: superseded ? 'superseded' : 'aborted',
    });
    return false;
  }
  state.nextIndex = to;
  state.chunks += 1;
  sessionLog.debug('legacy display backfill chunk', {
    phase: 'background',
    written: to - from,
    cursor: to,
    recordsTotal: state.recordsTotal,
    durationMs: performance.now() - stepStartedAtMs,
  });
  return scheduleOrFinalize(db, sessionId, nowMs, sink, state);
}

function scheduleOrFinalize(
  db: AppDb,
  sessionId: string,
  nowMs: () => number,
  sink: LegacyDisplayWriteSink,
  state: StagedDisplayBackfillState,
): boolean {
  if (state.nextIndex < state.tailStart) {
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      stepDisplayRowsBackfill(db, sessionId, nowMs, sink);
    }, 0);
    // Never hold the process open for a background backfill.
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    return true;
  }
  finalizeStagedBackfill(db, sessionId, nowMs, state);
  return false;
}

function finalizeStagedBackfill(
  db: AppDb,
  sessionId: string,
  nowMs: () => number,
  state: StagedDisplayBackfillState,
): void {
  const sessionLog = log.child({ sessionId });
  let superseded = false;
  try {
    db.transaction(
      (tx) => {
        superseded = hasMarker(tx, sessionId);
        if (!superseded) insertMarker(tx, sessionId, nowMs());
        const source = selectLegacySource(tx, sessionId);
        if (source && source.displayMessagesJson !== '[]') clearLegacyBlob(tx, sessionId);
      },
      { behavior: 'immediate' },
    );
  } catch (error) {
    dropStagedState(db, sessionId);
    sessionLog.warn('legacy display backfill failed', { err: error, phase: 'finalize' });
    return;
  }
  dropStagedState(db, sessionId);
  sessionLog.debug('legacy display backfill done', {
    records: state.recordsTotal,
    chunks: state.chunks,
    durationMs: performance.now() - state.startedAtMs,
    via: 'background',
    outcome: superseded ? 'superseded' : 'completed',
  });
}

function hasMarker(db: AppDb, sessionId: string): boolean {
  return (
    db
      .select({ sessionId: messageRowMigrations.sessionId })
      .from(messageRowMigrations)
      .where(eq(messageRowMigrations.sessionId, sessionId))
      .get() !== undefined
  );
}

function selectLegacySource(db: AppDb, sessionId: string) {
  return db.select().from(legacyMessages).where(eq(legacyMessages.sessionId, sessionId)).get();
}

function isLegacySourceGone(source: typeof legacyMessages.$inferSelect | undefined): boolean {
  return source === undefined || source.displayMessagesJson === '[]';
}

function hasUnmarkedRows(
  db: AppDb,
  sessionId: string,
  source: typeof legacyMessages.$inferSelect | undefined,
): boolean {
  if (isLegacySourceGone(source)) return false;
  return (
    db
      .select({ id: messageRows.id })
      .from(messageRows)
      .where(eq(messageRows.sessionId, sessionId))
      .limit(1)
      .get() !== undefined
  );
}

function selectMaxMessageRowId(db: AppDb): number {
  return (
    db
      .select({ value: sql<number>`coalesce(max(${messageRows.id}), 0)` })
      .from(messageRows)
      .get()?.value ?? 0
  );
}

function insertMarker(db: AppDb, sessionId: string, nowMs: number): void {
  db.insert(messageRowMigrations)
    .values({ sessionId, displayRowsBackfilledAtMs: nowMs })
    .onConflictDoNothing()
    .run();
}

function clearLegacyBlob(db: AppDb, sessionId: string): void {
  db.update(legacyMessages)
    .set({ displayMessagesJson: '[]' })
    .where(eq(legacyMessages.sessionId, sessionId))
    .run();
}

function parseLegacyMessages(raw: string, sessionId: string): DisplayMessageRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new MessageDataCorruptionError(sessionId, 'legacy-display-blob');
  }
  if (!Array.isArray(parsed) || !parsed.every(isObject)) {
    throw new MessageDataCorruptionError(sessionId, 'legacy-display-blob');
  }
  return parsed;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isObject(value: unknown): value is DisplayMessageRecord {
  return isPlainRecord(value);
}

function isLegacyElementRow(value: unknown): value is LegacyBlobElementRow {
  return (
    isPlainRecord(value) && typeof value.elemType === 'string' && typeof value.elemJson === 'string'
  );
}
