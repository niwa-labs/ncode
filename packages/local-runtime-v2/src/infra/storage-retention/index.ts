import { constants as fsConstants } from 'node:fs';
import type { Dirent, Stats } from 'node:fs';
import { lstat, open, readdir, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { StorageRetentionPolicy } from './registry.js';

export * from './registry.js';

const DAY_MS = 24 * 60 * 60 * 1_000;
const LOG_RETENTION_DAYS = 7;
const LOG_RETENTION_MS = LOG_RETENTION_DAYS * DAY_MS;
const DEFAULT_ENTRY_BUDGET = 2_000;

export interface TransientStorageRetentionResult {
  readonly logFilesDeleted: number;
  readonly logBytesDeleted: number;
  readonly retiredContextDebugDeleted: boolean;
  readonly truncated: boolean;
}

const EMPTY_RESULT: TransientStorageRetentionResult = {
  logFilesDeleted: 0,
  logBytesDeleted: 0,
  retiredContextDebugDeleted: false,
  truncated: false,
};

/**
 * Creates the `logs` storage retention policy covering `<dataDir>/logs`,
 * `<dataDir>/v2/observability/logs`, and retired `<dataDir>/debug`.
 * Manual mode truncates non-empty regular log files in place without following symlinks.
 */
export function createLogsRetentionPolicy(dataDir: string): StorageRetentionPolicy {
  return {
    name: 'logs',
    retention: {
      kind: 'age',
      setting: 'logsDays',
      defaultValue: LOG_RETENTION_DAYS,
      unitMs: DAY_MS,
    },
    run: async ({ cutoffMs, consumeEntry, manual }) => {
      const result = await pruneTransientStorageWithControls({
        dataDir,
        cutoffMs,
        consumeEntry,
        truncateFiles: manual === true,
      });
      return {
        deletedEntries: result.logFilesDeleted + (result.retiredContextDebugDeleted ? 1 : 0),
        deletedBytes: result.logBytesDeleted,
        ...(result.truncated ? { truncated: true } : {}),
      };
    },
  };
}

/**
 * Post-ready retention for fixed diagnostic log roots and retired context debug.
 * Business temporary directories and workspaces are never discovered or traversed.
 */
export async function pruneTransientStorage(options: {
  readonly dataDir: string;
  readonly nowMs?: () => number;
  readonly maxEntries?: number;
}): Promise<TransientStorageRetentionResult> {
  const nowMs = (options.nowMs ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return EMPTY_RESULT;
  const limit = options.maxEntries ?? DEFAULT_ENTRY_BUDGET;
  if (!Number.isSafeInteger(limit) || limit <= 0) return EMPTY_RESULT;
  let remaining = limit;
  return pruneTransientStorageWithControls({
    dataDir: options.dataDir,
    cutoffMs: Math.max(0, nowMs - LOG_RETENTION_MS),
    consumeEntry: () => {
      if (remaining <= 0) return false;
      remaining -= 1;
      return true;
    },
    truncateFiles: false,
  });
}

async function pruneTransientStorageWithControls(options: {
  readonly dataDir: string;
  readonly cutoffMs: number;
  readonly consumeEntry: () => boolean;
  readonly truncateFiles: boolean;
}): Promise<TransientStorageRetentionResult> {
  if (!(await isPlainDirectory(options.dataDir))) return EMPTY_RESULT;
  if (!Number.isSafeInteger(options.cutoffMs) || options.cutoffMs < 0) return EMPTY_RESULT;
  const budget = createTrackedBudget(options.consumeEntry);
  const retiredContextDebugDeleted = await removeRetiredContextDebug(options.dataDir);
  const state: LogPruneState = {
    cutoffMs: options.cutoffMs,
    budget,
    files: 0,
    bytes: 0,
    truncateFiles: options.truncateFiles,
  };
  for (const root of await resolveManagedLogRoots(options.dataDir)) {
    await pruneLogDirectory(root, state);
  }
  return {
    logFilesDeleted: state.files,
    logBytesDeleted: state.bytes,
    retiredContextDebugDeleted,
    truncated: budget.exhausted,
  };
}

interface LogPruneState {
  readonly cutoffMs: number;
  readonly budget: TrackedBudget;
  files: number;
  bytes: number;
  readonly truncateFiles: boolean;
}

interface TrackedBudget {
  exhausted: boolean;
  consume(): boolean;
}

function createTrackedBudget(consumeEntry: () => boolean): TrackedBudget {
  const tracked: TrackedBudget = {
    exhausted: false,
    consume: () => {
      if (consumeEntry()) return true;
      tracked.exhausted = true;
      return false;
    },
  };
  return tracked;
}

async function removeRetiredContextDebug(dataDir: string): Promise<boolean> {
  const target = join(dataDir, 'debug');
  if (!(await isPlainDirectory(target))) return false;
  try {
    await rm(target, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

async function resolveManagedLogRoots(dataDir: string): Promise<string[]> {
  const chains = [
    [dataDir, join(dataDir, 'logs')],
    [
      dataDir,
      join(dataDir, 'v2'),
      join(dataDir, 'v2', 'observability'),
      join(dataDir, 'v2', 'observability', 'logs'),
    ],
  ];
  const valid = await Promise.all(
    chains.map(async (chain) => (await Promise.all(chain.map(isPlainDirectory))).every(Boolean)),
  );
  return chains.flatMap((chain, index) => {
    const root = chain.at(-1);
    return valid[index] && root ? [root] : [];
  });
}

async function pruneLogDirectory(root: string, state: LogPruneState): Promise<void> {
  if (!(await isPlainDirectory(root))) return;
  await pruneLogChildren(root, state);
}

async function pruneLogChildren(directory: string, state: LogPruneState): Promise<void> {
  if (!(await isPlainDirectory(directory))) return;
  const entries = await safeDirectoryEntries(directory);
  if (entries === undefined) return;
  for (const entry of entries) {
    if (!state.budget.consume()) break;
    await pruneLogEntry(directory, entry, state);
  }
}

async function pruneLogEntry(
  directory: string,
  entry: Dirent,
  state: LogPruneState,
): Promise<void> {
  if (entry.isSymbolicLink()) return;
  const path = join(directory, entry.name);
  if (entry.isDirectory()) {
    await pruneLogSubdirectory(path, state);
    return;
  }
  if (entry.isFile()) {
    await pruneLogFile(path, state);
  }
}

async function pruneLogSubdirectory(path: string, state: LogPruneState): Promise<void> {
  await pruneLogChildren(path, state);
  try {
    await rmdir(path);
  } catch {
    // Non-empty/current directories stay in place.
  }
}

async function pruneLogFile(path: string, state: LogPruneState): Promise<void> {
  try {
    const info = await lstat(path);
    if (state.truncateFiles) {
      if (!(await truncatePlainLogFile(path, info))) return;
    } else {
      if (!info.isFile() || info.isSymbolicLink() || info.mtimeMs >= state.cutoffMs) return;
      await rm(path, { force: true });
    }
    state.files += 1;
    state.bytes += info.size;
  } catch {
    // Best-effort log cleanup never fails a retention pass.
  }
}

async function truncatePlainLogFile(path: string, info: Stats): Promise<boolean> {
  if (!info.isFile() || info.isSymbolicLink() || info.size === 0) return false;
  const flags = fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await open(path, flags);
  try {
    const fdInfo = await handle.stat();
    if (!fdInfo.isFile() || fdInfo.ino !== info.ino || fdInfo.dev !== info.dev) {
      return false;
    }
    await handle.truncate(0);
    return true;
  } finally {
    await handle.close();
  }
}

async function isPlainDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

async function safeDirectoryEntries(path: string): Promise<Dirent[] | undefined> {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch {
    return undefined;
  }
}
