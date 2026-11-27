/**
 * write-guard.ts — keeps `write` from overwriting a file the session never
 * read, or one that changed after the session last read it.
 *
 * The read tool records a snapshot of each file it reads, keyed by the
 * file's realpath. Before `write` replaces an existing file, the snapshot is
 * compared with the file as it is now. A partial read (offset/limit) counts
 * as a read. New files and `edit` are not affected.
 */

import { realpath as fsRealpath, stat as fsStat } from 'node:fs/promises';

import type { ToolResult } from '@mavis/agent-core/tools';

/** Sessions kept; the least recently used one is dropped first. */
export const WRITE_GUARD_MAX_SESSIONS = 200;
/** Files remembered per session; the least recently used one is dropped first. */
export const WRITE_GUARD_MAX_FILES_PER_SESSION = 1000;

export interface FileVersion {
  readonly mtimeMs: number;
  readonly size: number;
  readonly ino: number;
  readonly ctimeMs: number;
}

export type WriteGuardErrorCode = 'WRITE_NOT_READ' | 'WRITE_STALE_READ';

export class WriteGuardRejectedError extends Error {
  readonly code: WriteGuardErrorCode;
  readonly recorded: FileVersion | undefined;
  readonly current: FileVersion | undefined;

  constructor(code: WriteGuardErrorCode, recorded?: FileVersion, current?: FileVersion) {
    super(code);
    this.name = 'WriteGuardRejectedError';
    this.code = code;
    this.recorded = recorded;
    this.current = current;
  }
}

function sameVersion(a: FileVersion, b: FileVersion): boolean {
  return (
    a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino && a.ctimeMs === b.ctimeMs
  );
}

export interface FileSnapshot {
  readonly key: string;
  readonly version: FileVersion;
}

/** Realpath plus identity of a regular file, or undefined when there is none. */
async function snapshotFile(path: string): Promise<FileSnapshot | undefined> {
  try {
    const stats = await fsStat(path);
    if (!stats.isFile()) return undefined;
    return {
      key: await fsRealpath(path),
      version: {
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        ino: stats.ino,
        ctimeMs: stats.ctimeMs,
      },
    };
  } catch {
    return undefined;
  }
}

/** Re-insert a key so it becomes the most recently used one. */
function touch<K, V>(map: Map<K, V>, key: K): V | undefined {
  const value = map.get(key);
  if (value === undefined) return undefined;
  map.delete(key);
  map.set(key, value);
  return value;
}

function evictOldest<K, V>(map: Map<K, V>, limit: number): void {
  while (map.size > limit) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
}

export class FileReadRegistry {
  private readonly sessions = new Map<string, Map<string, FileVersion>>();

  /**
   * Snapshot a file before reading it. If the file changes while it is being
   * read, the older snapshot makes the next write ask for a fresh read.
   */
  capture(path: string): Promise<FileSnapshot | undefined> {
    return snapshotFile(path);
  }

  /** Remember a snapshot as what the session knows of that file. */
  remember(sessionId: string, snapshot: FileSnapshot | undefined): void {
    if (!snapshot) return;
    let files = touch(this.sessions, sessionId);
    if (!files) {
      files = new Map();
      this.sessions.set(sessionId, files);
      evictOldest(this.sessions, WRITE_GUARD_MAX_SESSIONS);
    }
    files.delete(snapshot.key);
    files.set(snapshot.key, snapshot.version);
    evictOldest(files, WRITE_GUARD_MAX_FILES_PER_SESSION);
  }

  /** Snapshot a file now and remember it. */
  async record(sessionId: string, path: string): Promise<void> {
    this.remember(sessionId, await snapshotFile(path));
  }

  /** Whether the session read the file and it has not changed since. */
  async isCurrent(sessionId: string, path: string): Promise<boolean> {
    const snapshot = await snapshotFile(path);
    if (!snapshot) return false;
    const recorded = this.sessions.get(sessionId)?.get(snapshot.key);
    return recorded !== undefined && sameVersion(recorded, snapshot.version);
  }

  /**
   * Throw when overwriting `path` would discard changes the session has not
   * seen. A missing path (a new file) and anything that is not a regular
   * file pass; the write itself reports problems with those.
   */
  async assertWritable(sessionId: string, path: string): Promise<'new_file' | 'allowed'> {
    const current = await snapshotFile(path);
    if (!current) return 'new_file';
    const files = touch(this.sessions, sessionId);
    const recorded = files ? touch(files, current.key) : undefined;
    if (!recorded) throw new WriteGuardRejectedError('WRITE_NOT_READ');
    if (!sameVersion(recorded, current.version)) {
      throw new WriteGuardRejectedError('WRITE_STALE_READ', recorded, current.version);
    }
    return 'allowed';
  }
}

/** Shared by the read, write and edit tools of one process. */
export const sharedFileReadRegistry = new FileReadRegistry();

const NOT_READ_REMINDER =
  '<system-reminder>Read the file with the read tool first (a partial read with offset/limit is enough), then call write again. Do not switch to shell commands to write this file.</system-reminder>';
const STALE_READ_REMINDER =
  '<system-reminder>The file changed after your last read. Read it again, keep changes you did not make, then call write again. Do not switch to shell commands to overwrite it.</system-reminder>';

/** The tool error the model sees when the guard refuses an overwrite. */
export function writeGuardRejectedResult(
  toolName: string,
  inputPath: string,
  code: WriteGuardErrorCode,
): ToolResult {
  const text =
    code === 'WRITE_NOT_READ'
      ? `Refusing to overwrite ${inputPath}: this session has not read the file. Nothing was written. Read the file first, then retry; use edit for partial changes.\n\n${NOT_READ_REMINDER}`
      : `Refusing to overwrite ${inputPath}: the file changed after this session last read it (another session, a command, or an editor may have modified it). Nothing was written. Read it again and check what changed before retrying; do not discard changes you did not make.\n\n${STALE_READ_REMINDER}`;
  return {
    tool_name: toolName,
    text,
    content: [{ type: 'text', text }],
    isError: true,
    details: { status: 'write_guard_rejected', error_code: code, path: inputPath },
  };
}
