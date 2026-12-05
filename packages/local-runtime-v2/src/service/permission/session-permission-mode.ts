/**
 * Per-session ACP permission-mode registry (spec §2.1): one entry per
 * ACP-bound Session, owned by the runtime process (the mcoded daemon or an
 * embedded off-mode host), optionally backed by a per-Session sidecar file
 * store so bound modes and post-turn locks survive daemon restarts. Per spec
 * §2.2, `session/load` and `session/resume` without an explicit mode still
 * rebind to `default` unless the caller re-sends its mode.
 *
 * The lifecycle: `bind` on session/new|load|resume sets the mode and lifts
 * the lock; the first accepted Turn `lock`s the mode for the Session's rest
 * of life; child Sessions (task subagents, background tasks, forks, side
 * forks) `inherit` a locked copy; `release` drops the entry on Session
 * deletion.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const STORE_SCHEMA_VERSION = 1;

export type AcpPermissionMode = 'default' | 'auto' | 'bypassPermissions';
export type SessionPermissionMode = AcpPermissionMode | 'off';

export type SessionPermissionModeOrigin =
  | 'new-explicit'
  | 'new-default'
  | 'load-explicit'
  | 'load-default'
  | 'set-config'
  | 'inherited';

export interface SessionPermissionModeEntry {
  mode: SessionPermissionMode;
  /** True after the first accepted Turn since new/load; `set` then refuses changes. */
  locked: boolean;
  origin: SessionPermissionModeOrigin;
}

/** Optional durable sidecar backing: read/write/remove one Session's mode entry. */
export interface SessionPermissionModeStore {
  read(sessionId: string): SessionPermissionModeEntry | undefined;
  write(sessionId: string, entry: SessionPermissionModeEntry): void;
  remove(sessionId: string): void;
}

export type SetModeError =
  | { code: 'locked'; currentValue: SessionPermissionMode }
  | { code: 'turn_active'; currentValue: SessionPermissionMode };

export type SetModeResult =
  | { ok: true }
  | { ok: false; error: SetModeError };

export interface SessionPermissionModeRegistry {
  get(sessionId: string): SessionPermissionModeEntry | undefined;
  /** new/load: sets the mode and lifts the lock; `turn_active` when a Turn runs and the mode differs. */
  bind(
    sessionId: string,
    mode: SessionPermissionMode,
    origin: SessionPermissionModeEntry['origin'],
  ): SetModeResult;
  /** set_config_option: same mode → no-op ok; another mode while locked → 'locked'. */
  set(sessionId: string, mode: SessionPermissionMode): SetModeResult;
  inherit(childSessionId: string, parentSessionId: string): void;
  /** Idempotent; a missing entry is a no-op. */
  lock(sessionId: string): void;
  release(sessionId: string): void;
}

export interface SessionPermissionModeRegistryOptions {
  /** Optional durable per-Session sidecar store (survives daemon restarts). */
  readonly store?: SessionPermissionModeStore;
  /**
   * Live Turn probe backing `bind`'s `turn_active` refusal: rebinding a
   * Session whose Turn is currently running to a DIFFERENT mode would change
   * the policy under the running Turn. Absent (tests) never refuses.
   */
  readonly isTurnActive?: (sessionId: string) => boolean;
}

export function createSessionPermissionModeRegistry(
  options: SessionPermissionModeRegistryOptions = {},
): SessionPermissionModeRegistry {
  const entries = new Map<string, SessionPermissionModeEntry>();
  const store = options.store;

  const readEntry = (sessionId: string): SessionPermissionModeEntry | undefined => {
    const cached = entries.get(sessionId);
    if (cached) return cached;
    const persisted = store?.read(sessionId);
    if (persisted) {
      entries.set(sessionId, persisted);
      return persisted;
    }
    return undefined;
  };

  const commit = (sessionId: string, entry: SessionPermissionModeEntry): void => {
    entries.set(sessionId, entry);
    store?.write(sessionId, entry);
  };

  return {
    get: (sessionId) => readEntry(sessionId),
    bind: (sessionId, mode, origin) => {
      const current = readEntry(sessionId);
      const turnActive = options.isTurnActive?.(sessionId) === true;
      if (current && current.mode !== mode && turnActive) {
        return {
          ok: false,
          error: { code: 'turn_active', currentValue: current.mode },
        };
      }
      // A rebind under a running Turn (same mode, or a Session without an
      // entry yet) keeps the mode locked: lifting it would let a following
      // set_config_option change the policy under that very Turn. The lock
      // is lifted only when no Turn runs; it re-arms at the next first Turn.
      commit(sessionId, { mode, locked: turnActive, origin });
      return { ok: true };
    },
    set: (sessionId, mode) => {
      const current = readEntry(sessionId);
      if (!current) {
        // An explicit set_config_option for a Session without an entry (e.g.
        // a legacy Session created before sidecar persistence) binds the
        // Session to the client's intent. A silent no-op would leave the
        // Session on the process config — a mode it never negotiated either.
        commit(sessionId, {
          mode,
          locked: options.isTurnActive?.(sessionId) === true,
          origin: 'set-config',
        });
        return { ok: true };
      }
      if (current.locked && current.mode !== mode) {
        return {
          ok: false,
          error: { code: 'locked', currentValue: current.mode },
        };
      }
      if (current.mode === mode) return { ok: true };
      commit(sessionId, { mode, locked: current.locked, origin: 'set-config' });
      return { ok: true };
    },
    inherit: (childSessionId, parentSessionId) => {
      const parent = readEntry(parentSessionId);
      if (!parent) return;
      commit(childSessionId, {
        mode: parent.mode,
        locked: true,
        origin: 'inherited',
      });
    },
    lock: (sessionId) => {
      const current = readEntry(sessionId);
      if (current && !current.locked) {
        commit(sessionId, { ...current, locked: true });
      }
    },
    release: (sessionId) => {
      entries.delete(sessionId);
      store?.remove(sessionId);
    },
  };
}

function isSessionPermissionMode(value: unknown): value is SessionPermissionMode {
  return value === 'default' || value === 'auto' || value === 'bypassPermissions' || value === 'off';
}

function isSessionPermissionModeOrigin(value: unknown): value is SessionPermissionModeOrigin {
  return (
    value === 'new-explicit' ||
    value === 'new-default' ||
    value === 'load-explicit' ||
    value === 'load-default' ||
    value === 'set-config' ||
    value === 'inherited'
  );
}

/**
 * File-backed store: one JSON sidecar per Session under
 * `<dataDir>/v2/session-permission-mode/`. Writes are atomic (tmp + rename).
 */
export function createSessionPermissionModeFileStore(
  dataDir: string,
): SessionPermissionModeStore {
  const directory = join(dataDir, 'v2', 'session-permission-mode');
  const fileOf = (sessionId: string) =>
    join(directory, `${Buffer.from(sessionId, 'utf8').toString('base64url')}.json`);
  return {
    read: (sessionId) => {
      let text: string;
      try {
        text = readFileSync(fileOf(sessionId), 'utf8');
      } catch {
        return undefined;
      }
      try {
        const raw = JSON.parse(text) as {
          schemaVersion?: unknown;
          mode?: unknown;
          locked?: unknown;
          origin?: unknown;
        };
        if (raw.schemaVersion !== STORE_SCHEMA_VERSION) return undefined;
        if (!isSessionPermissionMode(raw.mode)) return undefined;
        if (typeof raw.locked !== 'boolean') return undefined;
        if (!isSessionPermissionModeOrigin(raw.origin)) return undefined;
        return { mode: raw.mode, locked: raw.locked, origin: raw.origin };
      } catch {
        return undefined;
      }
    },
    write: (sessionId, entry) => {
      const file = fileOf(sessionId);
      mkdirSync(directory, { recursive: true });
      const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
      writeFileSync(
        temporary,
        `${JSON.stringify({
          schemaVersion: STORE_SCHEMA_VERSION,
          mode: entry.mode,
          locked: entry.locked,
          origin: entry.origin,
        })}\n`,
        'utf8',
      );
      renameSync(temporary, file);
    },
    remove: (sessionId) => {
      try {
        rmSync(fileOf(sessionId), { force: true });
      } catch {
        // Best-effort cleanup on session deletion.
      }
    },
  };
}
