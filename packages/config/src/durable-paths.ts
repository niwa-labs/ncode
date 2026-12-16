/**
 * The durable data root and its on-disk layout.
 *
 * Every Ncode profile owns a single self-contained directory under
 * `<NCODE_HOME || ~/.ncode>/profiles/<name|default>`, and its durable/daemon
 * state lives inside `<profileDir>/durable/` (CAS blobs, daemon socket,
 * writer lock, daemon manifest, event log, and checkpoint). Foreign
 * `--data-dir` / `NCODE_DATA_DIR` overrides outside `profiles/` keep their
 * daemon control root under `<NCODE_HOME>/durable/dd-<hash>/`.
 *
 * Keeping each profile's durable state inside its own profile directory lets
 * capability sandboxes (such as `nono`) grant a single directory per profile
 * with complete cross-profile isolation.
 *
 * The legacy `~/.minimax` tree remains strictly write-protected: nothing in
 * the durable runtime may open a path inside `~/.minimax*` for writing
 * ({@link assertNoLegacyWrite}).
 *
 * @module
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readNcodeEnvWithKey, type EnvRecord } from '@mavis/shared/env';
import {
  LEGACY_MINIMAX_DIR_BASENAME,
  NCODE_DURABLE_DIR_BASENAME,
  resolveNcodeHome,
  resolveNcodeProfilesDir,
} from '@mavis/shared/ncode-paths';

import { normalizeProfileSelector } from './auth-profile.js';
import { getPrimaryDataDirPath } from './data-dir.js';

/** Subdirectory name of the durable store inside a profile dir (or under `<NCODE_HOME>` for foreign data dirs). */
export const DURABLE_ROOT_BASENAME = NCODE_DURABLE_DIR_BASENAME;

/** Content-addressed blob store directory inside the durable root. */
export const DURABLE_CAS_DIR_BASENAME = 'cas';

/** Service-table SQLite database inside the durable root (agents, cron, queues, memory). */
export const DURABLE_RUNTIME_DB_BASENAME = 'runtime.db';

/** Unix socket the ncoded daemon listens on, inside the durable root. */
export const DURABLE_SOCKET_BASENAME = 'ncoded.sock';

/** Base name of the canonical session database; the generation is inserted before `.db`. */
export const DURABLE_SESSIONS_DB_BASENAME = 'sessions';

/** Generation of the session database the runtime starts from. */
export const DEFAULT_SESSIONS_GENERATION = 1;

/**
 * Absolute path of the legacy MiniMax data root the durable runtime must never write.
 *
 * The path is captured when this module is first imported. A process that
 * overrides `HOME`/`os.homedir()` afterwards (a test harness, for example)
 * must pass the matching root explicitly rather than rely on this default.
 */
export const LEGACY_ROOT = path.join(os.homedir(), LEGACY_MINIMAX_DIR_BASENAME);

/** Thrown when an operation attempts to write inside the legacy MiniMax data root. */
export class LegacyWriteError extends Error {
  readonly code = 'LEGACY_WRITE_FORBIDDEN';
  readonly targetPath: string;
  readonly legacyRoot: string;

  constructor(targetPath: string, legacyRoot: string) {
    super(
      `Refusing to write "${targetPath}": the path falls inside the legacy data root ` +
        `"${legacyRoot}", which the durable runtime only reads.`,
    );
    this.name = 'LegacyWriteError';
    this.targetPath = targetPath;
    this.legacyRoot = legacyRoot;
  }
}

/**
 * Resolve the durable data root a profile points at, without touching the disk:
 * `<NCODE_HOME || ~/.ncode>/profiles/<profile || default>/durable`.
 *
 * @throws {InvalidProfileNameError} when a non-blank profile is not a valid name.
 */
export function resolveDurableRoot(
  profile?: string | null,
  homeDir?: string,
  env?: EnvRecord,
): string {
  const selected = normalizeProfileSelector(profile);
  return path.join(getPrimaryDataDirPath(homeDir, selected, env), DURABLE_ROOT_BASENAME);
}

/**
 * Resolve the CAS root for a given `dataDir`.
 *
 * Uses `<dataDir>/durable` directly so CAS stays inside the active profile (or
 * sandboxed temp `dataDir`) without leaking into the home directory. When
 * `dataDir` points inside the write-protected legacy `~/.minimax*` tree, CAS
 * is routed into `<NCODE_HOME>/durable/legacy` so legacy data stays read-only.
 */
export function resolveCasRootForDataDir(
  dataDir?: string | null,
  options: { readonly profile?: string | null; readonly homeDir?: string; readonly env?: EnvRecord } = {},
): string {
  const trimmed = dataDir?.trim();
  if (!trimmed) return resolveDurableRoot(options.profile ?? null, options.homeDir, options.env);
  const resolved = path.resolve(trimmed);
  const legacyRoot = path.join(path.resolve(options.homeDir ?? os.homedir()), LEGACY_MINIMAX_DIR_BASENAME);
  if (isLegacyFamilyPath(resolved, legacyRoot)) {
    return path.join(resolveNcodeHome(options.homeDir, options.env), DURABLE_ROOT_BASENAME, 'legacy');
  }
  return path.join(resolved, DURABLE_ROOT_BASENAME);
}

/**
 * Resolve the canonical session database of one format generation.
 *
 * Generation `N` lives in `sessions.g<N>.db` next to the previous generation,
 * which must stay byte-identical while a verified migration fills the new one.
 *
 * @throws {RangeError} when the generation is not an integer >= 1.
 */
export function resolveSessionsDbPath(
  root: string,
  generation: number = DEFAULT_SESSIONS_GENERATION,
): string {
  if (!Number.isInteger(generation) || generation < 1) {
    throw new RangeError(`Invalid session database generation ${generation}. Use an integer >= 1.`);
  }
  return path.join(root, `${DURABLE_SESSIONS_DB_BASENAME}.g${generation}.db`);
}

/** Resolve the content-addressed blob store directory under a durable root. */
export function resolveCasDirPath(root: string): string {
  return path.join(root, DURABLE_CAS_DIR_BASENAME);
}

/** Resolve the service-table database under a durable root. */
export function resolveRuntimeDbPath(root: string): string {
  return path.join(root, DURABLE_RUNTIME_DB_BASENAME);
}

/** Resolve the daemon socket under a durable root. */
export function resolveMcodedSocketPath(root: string): string {
  const candidate = path.join(root, DURABLE_SOCKET_BASENAME);
  if (Buffer.byteLength(candidate) <= MCODED_SOCKET_PATH_MAX_BYTES) return candidate;
  return resolveFallbackMcodedSocketPath(root);
}

/**
 * Longest socket path the daemon may bind inside the control root.
 *
 * `sun_path` is 104 bytes on macOS and 108 on Linux; a long profile name
 * pushes `<root>/ncoded.sock` past the limit. The fallback keeps the daemon
 * bindable instead of failing at startup.
 */
export const MCODED_SOCKET_PATH_MAX_BYTES = 100;

/**
 * Resolve the out-of-root socket path used when the control-root socket path
 * does not fit into `sun_path`.
 *
 * The fallback directory lives under the temp dir, is named after the uid, and
 * carries the hash of the control root — two profiles of the same user never
 * collide, and a different user cannot guess the name.
 */
export function resolveFallbackMcodedSocketPath(root: string): string {
  const digest = createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 12);
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return path.join(os.tmpdir(), `ncoded-${uid}`, `${digest}.sock`);
}

/**
 * Resolve the directory the daemon's fallback socket lives in.
 *
 * Callers create it with `0700` and verify the owner before binding — the
 * fallback must not weaken the control-root trust boundary.
 */
export function resolveFallbackMcodedSocketDir(root: string): string {
  return path.dirname(resolveFallbackMcodedSocketPath(root));
}

/**
 * The three server modes of the `NCODE_SERVER_MODE` / `MCODE_SERVER_MODE` switch.
 *
 * - `off` — the in-process runtime; the daemon refuses to start.
 * - `auto` — the daemon may be started on demand.
 * - `required` — the daemon must run; the in-process path refuses.
 */
export type ServerMode = 'off' | 'auto' | 'required';

/** Primary environment variable that selects the server mode. */
export const NCODE_SERVER_MODE_ENV = 'NCODE_SERVER_MODE';

/** Legacy environment variable that selects the server mode. */
export const MCODE_SERVER_MODE_ENV = 'MCODE_SERVER_MODE';

/** Thrown when `NCODE_SERVER_MODE` / `MCODE_SERVER_MODE` holds an unknown value. */
export class ServerModeConfigError extends Error {
  readonly code = 'SERVER_MODE_INVALID';
  readonly value: string;

  constructor(value: string, envName: string = NCODE_SERVER_MODE_ENV) {
    super(
      `Invalid ${envName} value ${JSON.stringify(value)}. ` +
        'Expected one of: off, auto, required.',
    );
    this.name = 'ServerModeConfigError';
    this.value = value;
  }
}

/**
 * Resolve the server mode from the environment (`NCODE_SERVER_MODE` falling
 * back to `MCODE_SERVER_MODE`).
 *
 * The default is `auto`: every entry (TUI/exec/ACP) runs as a thin client of
 * the daemon, auto-spawning it on demand. An unknown value fails closed.
 *
 * @throws {ServerModeConfigError} when the variable holds an unknown value.
 */
export function resolveServerMode(env: EnvRecord = process.env): ServerMode {
  const match = readNcodeEnvWithKey(env, NCODE_SERVER_MODE_ENV, MCODE_SERVER_MODE_ENV);
  if (!match) return 'auto';
  const value = match.value.trim().toLowerCase();
  if (value === 'off' || value === 'auto' || value === 'required') return value;
  throw new ServerModeConfigError(match.value, match.key);
}

/** Thrown when a daemon entry point is asked to start while the mode is `off`. */
export class ServerModeOffError extends Error {
  readonly code = 'SERVER_MODE_OFF';

  constructor() {
    super(
      `Refusing to start the daemon: ${NCODE_SERVER_MODE_ENV} is 'off'. ` +
        `Set ${NCODE_SERVER_MODE_ENV}=auto or =required, or use the in-process runtime.`,
    );
    this.name = 'ServerModeOffError';
  }
}

/**
 * The start gate of every daemon entry point (`ncode daemon run`, the
 * standalone `ncoded` entry): resolve the mode and refuse `off`.
 *
 * @throws {ServerModeOffError} when the resolved mode is `off`.
 * @throws {ServerModeConfigError} when the variable holds an unknown value.
 */
export function assertDaemonStartAllowed(env: EnvRecord = process.env): ServerMode {
  const mode = resolveServerMode(env);
  if (mode === 'off') throw new ServerModeOffError();
  return mode;
}

/** Basename prefix of the per-data-dir control root under `<NCODE_HOME>/durable/`. */
export const DAEMON_CONTROL_ROOT_DIR_PREFIX = 'dd-';

/** Options of {@link resolveDaemonControlRoot}. */
export interface DaemonControlRootOptions {
  /** Selected profile; `null`/absent means the default profile. */
  readonly profile?: string | null;
  /**
   * Data directory the daemon serves. When it differs from the profile's
   * default data directory, the control root moves into a per-data-dir
   * subdirectory of `<NCODE_HOME>/durable/`.
   */
  readonly dataDir?: string | null;
  /** Home directory used to resolve the Ncode home root (tests override this). */
  readonly homeDir?: string;
  /** Optional environment record (checked for `NCODE_HOME`). */
  readonly env?: EnvRecord;
}

/**
 * Which profile a data directory belongs to, inferred from its path:
 *
 * - `profile` — `<NCODE_HOME>/profiles/<name>` of a valid profile name.
 * - `default` — `<NCODE_HOME>/profiles/default`.
 * - `foreign` — everything else: a genuinely foreign directory the `dd-<hash>`
 *   control-root branch exists for.
 */
export type DataDirProfileInference =
  | { readonly kind: 'profile'; readonly profile: string }
  | { readonly kind: 'default' }
  | { readonly kind: 'foreign' };

/**
 * Infer the profile a data directory belongs to.
 *
 * Both sides of the comparison are realpath'd ({@link resolveRealPath}), so a
 * symlinked spelling of a profile directory resolves to that profile and a
 * not-yet-created profile directory still infers its name through the same
 * fallback rule the daemon pins the data plane with.
 */
export function profileOfDataDir(
  homeDir: string | undefined,
  dataDir: string,
  env?: EnvRecord,
): DataDirProfileInference {
  const resolvedDataDir = resolveRealPath(dataDir);
  if (resolvedDataDir === resolveRealPath(getPrimaryDataDirPath(homeDir, null, env))) {
    return { kind: 'default' };
  }

  const profilesDir = resolveNcodeProfilesDir(homeDir, env);
  const candidates = new Set<string>();
  const base = path.basename(resolvedDataDir);
  if (base) candidates.add(base);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(profilesDir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    candidates.add(entry.name);
  }

  for (const candidate of candidates) {
    let profile: string | null;
    try {
      profile = normalizeProfileSelector(candidate);
    } catch {
      continue;
    }
    if (profile === null) continue;
    if (resolvedDataDir === resolveRealPath(getPrimaryDataDirPath(homeDir, profile, env))) {
      return { kind: 'profile', profile };
    }
  }
  return { kind: 'foreign' };
}

/**
 * Resolve the control root of the daemon: the directory that holds the socket,
 * the writer lock, the daemon manifest, the event log and the handshake token.
 *
 * For a profile's own data directory (`<NCODE_HOME>/profiles/<name|default>`),
 * the control root lives at `<profileDir>/durable`. A foreign data-directory
 * override moves the control root to `<NCODE_HOME>/durable/dd-<hash>/` so two
 * windows with different data directories never share one daemon.
 */
export function resolveDaemonControlRoot(options: DaemonControlRootOptions = {}): string {
  const homeDir = options.homeDir;
  const env = options.env;
  const profile = options.profile ?? null;
  const defaultDurableRoot = resolveDurableRoot(profile, homeDir, env);
  const dataDir = options.dataDir?.trim();
  if (!dataDir) return defaultDurableRoot;

  const resolvedDataDir = resolveRealPath(dataDir);
  const profileDataDir = resolveRealPath(getPrimaryDataDirPath(homeDir, profile, env));
  if (resolvedDataDir === profileDataDir) return defaultDurableRoot;

  if (profile === null) {
    const inference = profileOfDataDir(homeDir, resolvedDataDir, env);
    if (inference.kind === 'profile') return resolveDurableRoot(inference.profile, homeDir, env);
    if (inference.kind === 'default') return resolveDurableRoot(null, homeDir, env);
  }

  const digest = createHash('sha256').update(resolvedDataDir).digest('hex').slice(0, 16);
  return path.join(
    resolveNcodeHome(homeDir, env),
    DURABLE_ROOT_BASENAME,
    `${DAEMON_CONTROL_ROOT_DIR_PREFIX}${digest}`,
  );
}

/**
 * Resolve the real path of a directory, falling back to the resolved path when
 * the directory does not exist yet.
 */
export function resolveRealPath(target: string): string {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** Thrown when the control root is writable by other users or has a foreign owner. */
export class ControlRootInsecureError extends Error {
  readonly code = 'CONTROL_ROOT_INSECURE';
  readonly controlRoot: string;

  constructor(controlRoot: string, reason: string) {
    super(`Refusing to use control root "${controlRoot}": ${reason}`);
    this.name = 'ControlRootInsecureError';
    this.controlRoot = controlRoot;
  }
}

/**
 * Verify that only the owning user may use the control root.
 *
 * The socket file's own permissions are the second layer; the directory is the
 * real barrier (macOS historically ignores socket file modes on `connect`).
 */
export function assertSecureControlRoot(root: string): string {
  let stats: fs.Stats;
  try {
    stats = fs.statSync(root);
  } catch {
    throw new ControlRootInsecureError(root, 'the directory does not exist');
  }
  if (!stats.isDirectory()) {
    throw new ControlRootInsecureError(root, 'the path is not a directory');
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid !== undefined && stats.uid !== uid) {
    throw new ControlRootInsecureError(root, `it is owned by uid ${stats.uid}, not by ${uid}`);
  }
  if ((stats.mode & 0o022) !== 0) {
    throw new ControlRootInsecureError(
      root,
      `it is writable by group or other (mode ${(stats.mode & 0o777).toString(8)})`,
    );
  }
  return root;
}

/**
 * Create the control root and the fallback socket directory, then verify both.
 */
export function ensureControlRootLayout(root: string): string {
  assertNoLegacyWrite(root);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const fallbackDir = resolveFallbackMcodedSocketDir(root);
  if (fallbackDir !== root) {
    fs.mkdirSync(fallbackDir, { recursive: true, mode: 0o700 });
    assertSecureControlRoot(fallbackDir);
  }
  assertSecureControlRoot(root);
  return root;
}

// Same normalization `data-dir.ts` uses to compare paths: resolve, and fold
// case only on Windows, where the file system is case-insensitive.
function normalizePathForCompare(targetPath: string): string {
  let normalized = path.resolve(targetPath);
  if (process.platform === 'win32') {
    normalized = normalized.replace(/^\\\\\?\\/, '');
    return normalized.toLowerCase();
  }
  return normalized;
}

/**
 * Report whether `target` falls inside the write-protected legacy MiniMax family
 * (`~/.minimax`, `~/.minimax-work`, ...).
 */
function isLegacyFamilyPath(target: string, legacyRoot: string): boolean {
  const resolvedRoot = normalizePathForCompare(legacyRoot);
  const legacyHome = path.dirname(resolvedRoot);

  const relative = path.relative(legacyHome, normalizePathForCompare(target));
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return false;
  }
  const [first] = relative.split(path.sep);
  const legacyBasename = path.basename(resolvedRoot);
  return first !== undefined && (first === legacyBasename || first.startsWith(`${legacyBasename}-`));
}

/**
 * Assert that a path may be written under the durable architecture.
 *
 * The legacy MiniMax tree (`~/.minimax*`) is read-only: the durable runtime
 * streams data out of it but never opens anything inside it for writing.
 *
 * @returns The validated path, unchanged.
 * @throws {LegacyWriteError} when `target` is inside the legacy family.
 */
export function assertNoLegacyWrite(target: string, legacyRoot: string = LEGACY_ROOT): string {
  if (isLegacyFamilyPath(target, legacyRoot)) throw new LegacyWriteError(target, legacyRoot);
  return target;
}

/**
 * Create the durable directory layout under `root`.
 *
 * @throws {LegacyWriteError} when `root` is inside the legacy family.
 */
export function ensureDurableLayout(root: string): void {
  assertNoLegacyWrite(root);
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(resolveCasDirPath(root), { recursive: true });
}
