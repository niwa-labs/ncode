import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { and, asc, eq, exists, gt, isNotNull, lte, or, sql } from 'drizzle-orm';

import type { AppDb } from '../../infra/db/client.js';
import { fileHistoryMigrations, legacyPiHistoryRows } from '../../infra/db/schema/legacy-session.js';
import { sessions } from '../../infra/db/schema/sessions.js';
import type {
  StorageRetentionPolicy,
  StorageRetentionRunControls,
} from '../../infra/storage-retention/index.js';
import type { SessionHistoryIoLane } from './messages/history/mutation/session-history-coordination.js';
import {
  inspectHistoryMutationReceipt,
  isHistoryMutationStagingDirName,
} from './messages/history/mutation/session-history-staging.js';
import {
  readSessionManifestIdentity,
  resolveSessionHistoryPathsFromRelativeDir,
} from './messages/history/session-history-paths.js';

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;

const TURN_DIFF_RETENTION_DAYS = 7;
const TURN_DIFF_RETENTION_MS = TURN_DIFF_RETENTION_DAYS * DAY_MS;
const TURN_DIFF_RETENTION_BATCH_SIZE = 250;

const BACKGROUND_TASKS_RETENTION_DAYS = 7;
const BACKGROUND_TASKS_BATCH_SIZE = 100;

const HISTORY_MUTATION_RECEIPTS_RETENTION_HOURS = 24;
const SESSION_TREE_LEVEL_PATTERNS = [/^\d{4}$/u, /^\d{2}$/u, /^\d{2}$/u, /^.+$/u] as const;
const IGNORABLE_FS_ERROR_CODES = new Set([
  'EACCES',
  'EBUSY',
  'ENOENT',
  'ENOTDIR',
  'ENOTEMPTY',
  'EPERM',
]);

const LEGACY_HISTORY_RETENTION_DAYS = 30;
const LEGACY_HISTORY_MAX_ENTRIES = 10_000;
const LEGACY_HISTORY_PAGE_SIZE = 500;
const LEGACY_HISTORY_MIGRATION_THRESHOLD_MS = 60_000;
const LEGACY_HISTORY_FILE_NAMES = new Set(['ledger.jsonl', 'snapshot.json', 'display.jsonl']);
const LEGACY_PI_HISTORY_ROWS_TABLE = 'local_runtime_pi_history_rows';

interface StorageRetentionLogger {
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface SessionStorageRetentionResult {
  readonly attempted: boolean;
  readonly cutoffMs?: number;
}

export interface SessionStorageRetentionOptions {
  readonly pruneTurnDiffs?: (
    cutoffMs: number,
    batchSize: number,
    protectedSessionIds?: readonly string[],
  ) => Promise<number | { readonly deletedRows?: number } | void>;
  readonly logger?: StorageRetentionLogger;
  readonly nowMs?: () => number;
}

/**
 * Legacy single-pass helper kept for direct callers/tests.
 */
export function createSessionStorageRetention(options: SessionStorageRetentionOptions) {
  return {
    run: async (): Promise<SessionStorageRetentionResult> => {
      if (!options.pruneTurnDiffs) return { attempted: false };
      const cutoffMs = retentionCutoff(options);
      if (cutoffMs === undefined) return { attempted: false };
      try {
        await options.pruneTurnDiffs(cutoffMs, TURN_DIFF_RETENTION_BATCH_SIZE);
      } catch (error) {
        options.logger?.warn({ error }, 'Turn Diff retention failed');
      }
      return { attempted: true, cutoffMs };
    },
  };
}

function retentionCutoff(options: SessionStorageRetentionOptions): number | undefined {
  try {
    const nowMs = (options.nowMs ?? Date.now)();
    if (!Number.isSafeInteger(nowMs) || nowMs < TURN_DIFF_RETENTION_MS) return undefined;
    return nowMs - TURN_DIFF_RETENTION_MS;
  } catch (error) {
    options.logger?.warn({ error }, 'Turn Diff retention clock failed');
    return undefined;
  }
}

/**
 * Policy: `turn_diffs` — prunes expired Turn Diff records in batches of 250,
 * yielding between batches and honoring `protectedSessionIds`.
 */
export function createTurnDiffsRetentionPolicy(options: {
  readonly pruneTurnDiffs: (
    cutoffMs: number,
    batchSize: number,
    protectedSessionIds?: readonly string[],
  ) => Promise<number | { readonly deletedRows?: number } | void>;
}): StorageRetentionPolicy {
  return {
    name: 'turn_diffs',
    retention: {
      kind: 'age',
      setting: 'turnDiffsDays',
      defaultValue: TURN_DIFF_RETENTION_DAYS,
      unitMs: DAY_MS,
    },
    run: async ({ cutoffMs, consumeEntry, yieldToOtherWriters, protectedSessionIds }) => {
      let deletedEntries = 0;
      const protectedIds = [...(protectedSessionIds ?? [])];
      for (;;) {
        if (!consumeEntry()) {
          return { deletedEntries, deletedBytes: 0, truncated: true };
        }
        const raw = await options.pruneTurnDiffs(
          Math.floor(cutoffMs),
          TURN_DIFF_RETENTION_BATCH_SIZE,
          protectedIds,
        );
        const deleted = extractDeletedCount(raw);
        deletedEntries += deleted;
        if (deleted === 0) {
          return { deletedEntries, deletedBytes: 0 };
        }
        await yieldToOtherWriters();
      }
    },
  };
}

function extractDeletedCount(value: number | { readonly deletedRows?: number } | void): number {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : 0;
  if (value && typeof value === 'object' && typeof value.deletedRows === 'number') {
    return Number.isFinite(value.deletedRows) && value.deletedRows > 0 ? value.deletedRows : 0;
  }
  return 0;
}

export interface BackgroundTasksRetentionTasksPort {
  listSettledTaskIds(options: {
    readonly expiredBeforeMs?: number;
    readonly ownerSessionId?: string;
    readonly afterTaskId?: string;
    readonly protectedSessionIds?: Iterable<string>;
    readonly limit?: number;
  }): Promise<string[]>;
  existingTaskIds(taskIds: readonly string[]): Promise<Set<string>>;
  deleteSettled(taskIds: readonly string[]): Promise<number>;
}

export interface BackgroundTasksRetentionOutputsPort {
  listTaskIds(): Promise<string[]>;
  remove(
    taskId: string,
    options?: { readonly unchangedSinceMs?: number },
  ): Promise<{ readonly removed: boolean; readonly bytes: number }>;
}

/**
 * Policy: `background_tasks` — removes output directories before deleting settled
 * background task rows, preserves tasks whose output directory could not be removed
 * for retry, and sweeps orphaned output directories unchanged since `cutoffMs`.
 */
export function createBackgroundTasksRetentionPolicy(options: {
  readonly tasks: BackgroundTasksRetentionTasksPort;
  readonly outputs: BackgroundTasksRetentionOutputsPort;
  readonly logger?: StorageRetentionLogger;
}): StorageRetentionPolicy {
  return {
    name: 'background_tasks',
    retention: {
      kind: 'age',
      setting: 'backgroundTasksDays',
      defaultValue: BACKGROUND_TASKS_RETENTION_DAYS,
      unitMs: DAY_MS,
    },
    async run(controls) {
      const counters = { deletedEntries: 0, deletedBytes: 0, keptEntries: 0 };
      const consume = (): boolean => controls.consumeEntry();
      const truncated =
        (await pruneSettledBackgroundTasks(
          options,
          {
            expiredBeforeMs: controls.cutoffMs,
            protectedSessionIds: controls.protectedSessionIds,
          },
          consume,
          counters,
        )) || (await sweepOrphanBackgroundTaskOutputs(options, controls.cutoffMs, consume, counters));
      if (counters.keptEntries > 0) {
        options.logger?.warn(
          { keptTasks: counters.keptEntries },
          'Background task output directories could not be removed; their tasks are kept for a retry',
        );
      }
      return {
        deletedEntries: counters.deletedEntries,
        deletedBytes: counters.deletedBytes,
        ...(truncated ? { truncated: true } : {}),
      };
    },
  };
}

async function pruneSettledBackgroundTasks(
  options: {
    readonly tasks: BackgroundTasksRetentionTasksPort;
    readonly outputs: BackgroundTasksRetentionOutputsPort;
  },
  filter: {
    readonly expiredBeforeMs?: number;
    readonly ownerSessionId?: string;
    readonly protectedSessionIds?: Iterable<string>;
  },
  consume: () => boolean,
  counters: { deletedEntries: number; deletedBytes: number; keptEntries: number },
): Promise<boolean> {
  let afterTaskId: string | undefined;
  for (;;) {
    const taskIds = await options.tasks.listSettledTaskIds({
      ...filter,
      ...(afterTaskId === undefined ? {} : { afterTaskId }),
      limit: BACKGROUND_TASKS_BATCH_SIZE,
    });
    const removable: string[] = [];
    let truncated = false;
    for (const taskId of taskIds) {
      if (!consume()) {
        truncated = true;
        break;
      }
      const removed = await options.outputs.remove(taskId);
      if (removed.removed) {
        removable.push(taskId);
        counters.deletedBytes += removed.bytes;
      } else {
        counters.keptEntries += 1;
      }
    }
    counters.deletedEntries += await options.tasks.deleteSettled(removable);
    if (truncated) return true;
    if (taskIds.length < BACKGROUND_TASKS_BATCH_SIZE) return false;
    afterTaskId = taskIds.at(-1);
  }
}

async function sweepOrphanBackgroundTaskOutputs(
  options: {
    readonly tasks: BackgroundTasksRetentionTasksPort;
    readonly outputs: BackgroundTasksRetentionOutputsPort;
  },
  cutoffMs: number,
  consume: () => boolean,
  counters: { deletedEntries: number; deletedBytes: number; keptEntries: number },
): Promise<boolean> {
  const dirTaskIds = await options.outputs.listTaskIds();
  for (let index = 0; index < dirTaskIds.length; index += BACKGROUND_TASKS_BATCH_SIZE) {
    const batch = dirTaskIds.slice(index, index + BACKGROUND_TASKS_BATCH_SIZE);
    const existing = await options.tasks.existingTaskIds(batch);
    for (const taskId of batch) {
      if (existing.has(taskId)) continue;
      if (!consume()) return true;
      const removed = await options.outputs.remove(taskId, { unchangedSinceMs: cutoffMs });
      if (removed.removed) {
        counters.deletedEntries += 1;
        counters.deletedBytes += removed.bytes;
      }
    }
  }
  return false;
}

/**
 * Policy: `history_mutation_receipts` — walks `<dataDir>/v2/sessions/YYYY/MM/DD/<session>/`,
 * skips protected sessions, serializes per-session cleanup on `ioLane`, and removes
 * `.history-mutation-*` directories in `published` or `superseded` state older than cutoff.
 */
export function createHistoryMutationReceiptsRetentionPolicy(options: {
  readonly dataDir: string;
  readonly ioLane: SessionHistoryIoLane;
}): StorageRetentionPolicy {
  return {
    name: 'history_mutation_receipts',
    retention: {
      kind: 'age',
      setting: 'historyMutationReceiptsHours',
      defaultValue: HISTORY_MUTATION_RECEIPTS_RETENTION_HOURS,
      unitMs: HOUR_MS,
    },
    run: async (controls) => {
      const state: ReceiptWalkState = {
        ioLane: options.ioLane,
        controls,
        deletedEntries: 0,
        deletedBytes: 0,
        truncated: false,
      };
      const v2Dir = join(options.dataDir, 'v2');
      const sessionsDir = join(v2Dir, 'sessions');
      if ((await isPlainDirectory(v2Dir)) && (await isPlainDirectory(sessionsDir))) {
        await walkSessionDateTree(state, sessionsDir, 0);
      }
      return {
        deletedEntries: state.deletedEntries,
        deletedBytes: state.deletedBytes,
        ...(state.truncated ? { truncated: true } : {}),
      };
    },
  };
}

interface ReceiptWalkState {
  readonly ioLane: SessionHistoryIoLane;
  readonly controls: StorageRetentionRunControls & { readonly cutoffMs: number };
  deletedEntries: number;
  deletedBytes: number;
  truncated: boolean;
}

async function walkSessionDateTree(
  state: ReceiptWalkState,
  directory: string,
  level: number,
): Promise<void> {
  const pattern = SESSION_TREE_LEVEL_PATTERNS[level];
  if (!pattern) {
    await pruneSessionMutationReceipts(state, directory);
    return;
  }
  const names = (await listSubdirectoryNames(state, directory))
    .filter((name) => pattern.test(name))
    .sort()
    .reverse();
  for (const name of names) {
    if (state.truncated) return;
    await walkSessionDateTree(state, join(directory, name), level + 1);
  }
}

async function pruneSessionMutationReceipts(
  state: ReceiptWalkState,
  sessionDir: string,
): Promise<void> {
  const stagingDirs = (await listSubdirectoryNames(state, sessionDir)).filter((name) =>
    isHistoryMutationStagingDirName(name),
  );
  if (stagingDirs.length === 0) return;
  const sessionId = (await readSessionManifestIdentity(join(sessionDir, 'manifest.json')))
    ?.sessionId;
  if (sessionId === undefined || state.controls.protectedSessionIds?.has(sessionId)) return;
  await state.ioLane.run(sessionId, async () => {
    for (const dirName of stagingDirs) {
      if (state.controls.shouldStop()) {
        state.truncated = true;
        return;
      }
      const stagingDir = join(sessionDir, dirName);
      const cutoff = state.controls.manual ? Number.POSITIVE_INFINITY : state.controls.cutoffMs;
      if (!(await isDirectoryOlderThan(stagingDir, cutoff))) continue;
      const receipt = await inspectHistoryMutationReceipt(stagingDir, sessionId);
      if (!receipt?.published && !receipt?.superseded) continue;
      const freedBytes = await removeExpiredReceiptDir(stagingDir, cutoff);
      if (freedBytes !== undefined) {
        state.deletedEntries += 1;
        state.deletedBytes += freedBytes;
      }
    }
  });
}

async function listSubdirectoryNames(
  state: ReceiptWalkState,
  directory: string,
): Promise<string[]> {
  if (!state.controls.consumeEntry()) {
    state.truncated = true;
    return [];
  }
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isIgnorableFsError(error)) return [];
    throw error;
  }
  return entries.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink()).map((e) => e.name);
}

async function removeExpiredReceiptDir(
  stagingDir: string,
  cutoffMs: number,
): Promise<number | undefined> {
  try {
    if (!(await isDirectoryOlderThan(stagingDir, cutoffMs))) return undefined;
    const bytes = await measureDirectoryBytes(stagingDir, 4);
    await rm(stagingDir, { recursive: true, force: true, maxRetries: 3 });
    return bytes;
  } catch (error) {
    if (isIgnorableFsError(error)) return undefined;
    throw error;
  }
}

async function isDirectoryOlderThan(path: string, cutoffMs: number): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isDirectory() && !info.isSymbolicLink() && info.mtimeMs < cutoffMs;
  } catch (error) {
    if (isIgnorableFsError(error)) return false;
    throw error;
  }
}

async function measureDirectoryBytes(dir: string, depth: number): Promise<number> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const entryPath = join(dir, entry.name);
    if (entry.isFile()) {
      try {
        total += (await lstat(entryPath)).size;
      } catch {
        // Ignore racing deletions.
      }
    } else if (entry.isDirectory() && depth > 1) {
      total += await measureDirectoryBytes(entryPath, depth - 1);
    }
  }
  return total;
}

function isIgnorableFsError(error: unknown): boolean {
  const code = error && typeof error === 'object' ? Reflect.get(error, 'code') : undefined;
  return typeof code === 'string' && IGNORABLE_FS_ERROR_CODES.has(code);
}

/**
 * Policy: `legacy_history` — cleans legacy history copies (`ledger.jsonl`,
 * `snapshot.json`, `display.jsonl`) and optional `local_runtime_pi_history_rows`
 * after confirming migrated `messages.jsonl` and `manifest.json` identity.
 */
export function createLegacyHistoryRetentionPolicy(options: {
  readonly db: AppDb;
  readonly dataDir: string;
}): StorageRetentionPolicy {
  return {
    name: 'legacy_history',
    retention: {
      kind: 'age',
      setting: 'legacyHistoryDays',
      defaultValue: LEGACY_HISTORY_RETENTION_DAYS,
      unitMs: DAY_MS,
    },
    maxEntries: LEGACY_HISTORY_MAX_ENTRIES,
    run: (controls) => pruneLegacyHistory(options, controls),
  };
}

interface LegacyHistoryCandidate {
  readonly sessionId: string;
  readonly migratedAtMs: number;
  readonly messageCount: number;
  readonly createdAtMs: number | null;
  readonly historyRelativeDir: string | null;
}

async function pruneLegacyHistory(
  options: { readonly db: AppDb; readonly dataDir: string },
  controls: StorageRetentionRunControls & { readonly cutoffMs: number },
): Promise<{ readonly deletedEntries: number; readonly deletedBytes: number; readonly truncated?: boolean }> {
  const legacyRows = createLegacyPiRowsPort(options.db);
  const hasLegacyTable = legacyRows.tableExists();
  let deletedEntries = 0;
  let deletedBytes = 0;
  let cursor: LegacyHistoryCandidate | undefined;

  for (;;) {
    const candidates = selectLegacyHistoryCandidates(
      options.db,
      controls.cutoffMs,
      hasLegacyTable,
      cursor,
    );
    for (const candidate of candidates) {
      if (!controls.consumeEntry()) {
        return { deletedEntries, deletedBytes, truncated: true };
      }
      if (controls.protectedSessionIds?.has(candidate.sessionId)) continue;
      const cleaned = await pruneLegacyHistorySession(options.dataDir, candidate, legacyRows);
      deletedEntries += cleaned.entries;
      deletedBytes += cleaned.bytes;
    }
    if (candidates.length < LEGACY_HISTORY_PAGE_SIZE) {
      return { deletedEntries, deletedBytes };
    }
    cursor = candidates.at(-1);
  }
}

function selectLegacyHistoryCandidates(
  db: AppDb,
  cutoffMs: number,
  hasLegacyTable: boolean,
  cursor: LegacyHistoryCandidate | undefined,
): LegacyHistoryCandidate[] {
  const migratedAt = fileHistoryMigrations.migratedAtMs;
  const sessionId = fileHistoryMigrations.sessionId;
  return db
    .select({
      sessionId: sessions.sessionId,
      migratedAtMs: migratedAt,
      messageCount: fileHistoryMigrations.messageCount,
      createdAtMs: sessions.createdAtMs,
      historyRelativeDir: sessions.historyRelativeDir,
    })
    .from(fileHistoryMigrations)
    .innerJoin(sessions, eq(sessions.sessionId, sessionId))
    .where(
      and(
        lte(migratedAt, cutoffMs),
        isNotNull(sessions.historyRelativeDir),
        or(
          gt(migratedAt, sql`${sessions.createdAtMs} + ${LEGACY_HISTORY_MIGRATION_THRESHOLD_MS}`),
          hasLegacyTable
            ? exists(
                db
                  .select({ id: legacyPiHistoryRows.id })
                  .from(legacyPiHistoryRows)
                  .where(eq(legacyPiHistoryRows.sessionId, sessionId)),
              )
            : undefined,
        ),
        cursor
          ? or(
              gt(migratedAt, cursor.migratedAtMs),
              and(eq(migratedAt, cursor.migratedAtMs), gt(sessionId, cursor.sessionId)),
            )
          : undefined,
      ),
    )
    .orderBy(asc(migratedAt), asc(sessionId))
    .limit(LEGACY_HISTORY_PAGE_SIZE)
    .all();
}

async function pruneLegacyHistorySession(
  dataDir: string,
  candidate: LegacyHistoryCandidate,
  legacyRows: ReturnType<typeof createLegacyPiRowsPort>,
): Promise<{ readonly entries: number; readonly bytes: number }> {
  const paths = resolveCandidateHistoryPaths(dataDir, candidate);
  if (!paths || !(await isPlainDirectory(paths.sessionDir))) {
    return { entries: 0, bytes: 0 };
  }
  const legacyFiles = await listLegacyHistoryFiles(paths.sessionDir);
  const hasDbRows = legacyRows.has(candidate.sessionId);
  if (
    (legacyFiles.length === 0 && !hasDbRows) ||
    !(await hasValidMigratedMessages(paths.messages, candidate.messageCount)) ||
    !(await hasMatchingSessionManifest(paths.manifest, candidate))
  ) {
    return { entries: 0, bytes: 0 };
  }
  let entries = 0;
  let bytes = 0;
  for (const fileName of legacyFiles) {
    const removed = await removeRegularFile(join(paths.sessionDir, fileName));
    entries += removed.entries;
    bytes += removed.bytes;
  }
  if (hasDbRows) {
    const removed = legacyRows.delete(candidate.sessionId);
    entries += removed.entries;
    bytes += removed.bytes;
  }
  return { entries, bytes };
}

function resolveCandidateHistoryPaths(dataDir: string, candidate: LegacyHistoryCandidate) {
  if (candidate.historyRelativeDir === null || candidate.createdAtMs === null) return undefined;
  try {
    return resolveSessionHistoryPathsFromRelativeDir(dataDir, candidate.historyRelativeDir);
  } catch {
    return undefined;
  }
}

async function listLegacyHistoryFiles(sessionDir: string): Promise<string[]> {
  try {
    const entries = await readdir(sessionDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && LEGACY_HISTORY_FILE_NAMES.has(entry.name))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

async function hasMatchingSessionManifest(
  manifestPath: string,
  candidate: LegacyHistoryCandidate,
): Promise<boolean> {
  const identity = await readSessionManifestIdentity(manifestPath);
  return (
    identity !== undefined &&
    identity.sessionId === candidate.sessionId &&
    identity.createdAtMs === candidate.createdAtMs
  );
}

async function hasValidMigratedMessages(
  messagesPath: string,
  expectedMessageCount: number,
): Promise<boolean> {
  try {
    const info = await lstat(messagesPath);
    return info.isFile() && !info.isSymbolicLink() && (expectedMessageCount === 0 || info.size > 0);
  } catch {
    return false;
  }
}

async function removeRegularFile(
  path: string,
): Promise<{ readonly entries: number; readonly bytes: number }> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) return { entries: 0, bytes: 0 };
    await rm(path, { force: true, maxRetries: 3 });
    return { entries: 1, bytes: info.size };
  } catch {
    return { entries: 0, bytes: 0 };
  }
}

function createLegacyPiRowsPort(db: AppDb) {
  return {
    tableExists(): boolean {
      try {
        db.select({ id: legacyPiHistoryRows.id }).from(legacyPiHistoryRows).limit(1).get();
        return true;
      } catch (error) {
        if (isMissingLegacyRowsTable(error)) return false;
        throw error;
      }
    },
    has(sessionId: string): boolean {
      try {
        return (
          db
            .select({ id: legacyPiHistoryRows.id })
            .from(legacyPiHistoryRows)
            .where(eq(legacyPiHistoryRows.sessionId, sessionId))
            .limit(1)
            .get() !== undefined
        );
      } catch (error) {
        if (isMissingLegacyRowsTable(error)) return false;
        throw error;
      }
    },
    delete(sessionId: string): { readonly entries: number; readonly bytes: number } {
      return db.transaction((tx) => {
        const stats = tx
          .select({
            rows: sql<number>`count(*)`,
            bytes: sql<number>`coalesce(sum(length(cast(${legacyPiHistoryRows.dataJson} as blob))), 0)`,
          })
          .from(legacyPiHistoryRows)
          .where(eq(legacyPiHistoryRows.sessionId, sessionId))
          .get();
        tx.delete(legacyPiHistoryRows).where(eq(legacyPiHistoryRows.sessionId, sessionId)).run();
        return {
          entries: Number(stats?.rows ?? 0),
          bytes: Number(stats?.bytes ?? 0),
        };
      });
    },
  };
}

function isMissingLegacyRowsTable(error: unknown): boolean {
  return error instanceof Error && error.message === `no such table: ${LEGACY_PI_HISTORY_ROWS_TABLE}`;
}

async function isPlainDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}
