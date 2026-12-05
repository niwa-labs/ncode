import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const PTC_STORE_SCHEMA_VERSION = 1;

/**
 * The one `run_code` fact for a Turn (K2). The tool catalog appends the tool
 * and the V2 prompts render the "Tool calls in this turn" section from THIS
 * decision, so a turn never sees the tool without its prompt or the reverse.
 *
 * The resolved `beta` is the whole gate: `beta.runCode: true` enables,
 * `false` disables. The MCODE_CODEMODE=1 dev/probe hatch lives at config
 * parse time (configuredBetaValue in @mavis/config), where "absent" is still
 * distinguishable from an owner's explicit `false`.
 */
export interface CodemodeBetaFlags {
  readonly ptc?: boolean;
  readonly runCode?: boolean;
  readonly ptcScripts?: boolean;
  readonly ptcStore?: boolean;
}

/** Optional durable sidecar backing: read/write/remove one Session's PTC override. */
export interface SessionPtcModeStore {
  read(sessionId: string): boolean | undefined;
  write(sessionId: string, enabled: boolean): void;
  remove(sessionId: string): void;
}

/**
 * Per-session PTC override registry owned by the runtime process, optionally
 * backed by a per-Session sidecar file store so overrides survive daemon
 * restarts. Sessions without an entry inherit the process/config `beta` flags
 * so `--ptc` and `/ptc` on one daemon client never leak `run_code` to sibling
 * sessions.
 */
export interface SessionPtcModeRegistry {
  get(sessionId: string): boolean | undefined;
  set(sessionId: string, enabled: boolean | undefined): void;
  inherit(childSessionId: string, parentSessionId: string): void;
  release(sessionId: string): void;
}

export function createSessionPtcModeRegistry(
  options: { readonly store?: SessionPtcModeStore } = {},
): SessionPtcModeRegistry {
  const entries = new Map<string, boolean>();
  const store = options.store;

  const readEntry = (sessionId: string): boolean | undefined => {
    if (entries.has(sessionId)) return entries.get(sessionId);
    const persisted = store?.read(sessionId);
    if (persisted !== undefined) {
      entries.set(sessionId, persisted);
      return persisted;
    }
    return undefined;
  };

  return {
    get: (sessionId) => readEntry(sessionId),
    set: (sessionId, enabled) => {
      if (enabled === undefined) {
        entries.delete(sessionId);
        store?.remove(sessionId);
        return;
      }
      entries.set(sessionId, enabled);
      store?.write(sessionId, enabled);
    },
    inherit: (childSessionId, parentSessionId) => {
      const parent = readEntry(parentSessionId);
      if (parent === undefined) return;
      entries.set(childSessionId, parent);
      store?.write(childSessionId, parent);
    },
    release: (sessionId) => {
      entries.delete(sessionId);
      store?.remove(sessionId);
    },
  };
}

/**
 * File-backed store: one JSON sidecar per Session under
 * `<dataDir>/v2/session-ptc-mode/`. Writes are atomic (tmp + rename).
 */
export function createSessionPtcModeFileStore(dataDir: string): SessionPtcModeStore {
  const directory = join(dataDir, 'v2', 'session-ptc-mode');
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
        const raw = JSON.parse(text) as { schemaVersion?: unknown; enabled?: unknown };
        if (raw.schemaVersion !== PTC_STORE_SCHEMA_VERSION) return undefined;
        return typeof raw.enabled === 'boolean' ? raw.enabled : undefined;
      } catch {
        return undefined;
      }
    },
    write: (sessionId, enabled) => {
      const file = fileOf(sessionId);
      mkdirSync(directory, { recursive: true });
      const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
      writeFileSync(
        temporary,
        `${JSON.stringify({ schemaVersion: PTC_STORE_SCHEMA_VERSION, enabled })}\n`,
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

export function resolveSessionCodemodeBeta(
  beta: CodemodeBetaFlags | undefined,
  override: boolean | undefined,
): CodemodeBetaFlags | undefined {
  if (override === undefined) return beta;
  return {
    ...beta,
    ptc: override,
    runCode: override,
  };
}

export function isRunCodeEnabled(beta: CodemodeBetaFlags | undefined): boolean {
  return beta?.runCode === true;
}

export function isPtcScriptsEnabled(beta: CodemodeBetaFlags | undefined): boolean {
  return isRunCodeEnabled(beta) && beta?.ptcScripts === true;
}

export function isPtcStoreEnabled(beta: CodemodeBetaFlags | undefined): boolean {
  return isRunCodeEnabled(beta) && beta?.ptcStore === true;
}
