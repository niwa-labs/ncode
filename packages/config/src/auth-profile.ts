/**
 * Named auth profiles.
 *
 * Every profile lives as a disjoint sibling directory under
 * `<NCODE_HOME || ~/.ncode>/profiles/`: the implicit default profile uses
 * `<NCODE_HOME>/profiles/default`, and `--profile work` uses
 * `<NCODE_HOME>/profiles/work`. Every credential, session, durable store, and
 * setting stored under that directory is scoped to that profile, which keeps
 * accounts isolated both inside Ncode and under capability sandboxes (such as
 * `nono` in Niwa).
 *
 * Two entry points select a profile, in priority order:
 *
 *   1. `--profile <name>` on the command line.
 *   2. the `NCODE_PROFILE` environment variable (falling back to `MINIMAX_PROFILE`).
 *
 * The legacy `__MAVIS_RUNTIME_PROFILE` remains a last-resort fallback for
 * internal service processes, but it is only honoured when
 * `__MAVIS_ALLOW_LEGACY_RUNTIME_ENV=1`.
 *
 * Profile names become a path segment (`<NCODE_HOME>/profiles/<name>`), so
 * they are validated against a strict allowlist. This is a security boundary,
 * not a formatting preference: an unvalidated name such as `../../etc` would
 * escape the profiles directory and redirect the credential store.
 *
 * @module
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readNcodeEnvWithKey, type EnvRecord } from '@mavis/shared/env';
import {
  NCODE_DEFAULT_PROFILE_NAME,
  NCODE_PROFILE_ENV_VAR,
  resolveNcodeProfilesDir,
} from '@mavis/shared/ncode-paths';

import { getLegacyDataDirPath, getPrimaryDataDirPath } from './data-dir.js';

/** Display name of the implicit profile used when no profile is selected. */
export const DEFAULT_PROFILE_NAME = NCODE_DEFAULT_PROFILE_NAME;

/** Primary public environment variable that selects a profile for the whole process tree. */
export const PROFILE_ENV_VAR = NCODE_PROFILE_ENV_VAR;

/** Legacy MiniMax profile environment variable kept as a fallback. */
export const LEGACY_MINIMAX_PROFILE_ENV_VAR = 'MINIMAX_PROFILE';

/** Legacy internal environment variable. Honoured only behind the runtime-env gate. */
export const LEGACY_PROFILE_ENV_VAR = '__MAVIS_RUNTIME_PROFILE';

const MAX_PROFILE_NAME_LENGTH = 64;

/**
 * Allowlist for profile names.
 *
 * Deliberately narrower than a generic "no path separators" check: a name must
 * start and end alphanumeric, so `.`, `..`, and dotfiles are impossible, and it
 * may not contain a separator, whitespace, or a leading dash. The trailing
 * restriction also keeps generated flags such as `--profile <name>` unambiguous.
 */
const PROFILE_NAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/;

/** Thrown when a profile name cannot be used safely as a directory segment. */
export class InvalidProfileNameError extends Error {
  readonly code = 'INVALID_PROFILE_NAME';
  readonly profileName: string;

  constructor(profileName: string) {
    super(
      `Invalid profile name "${profileName}". Use 1-${MAX_PROFILE_NAME_LENGTH} letters, numbers, dots, ` +
        'underscores, or hyphens, starting and ending with a letter or number.',
    );
    this.name = 'InvalidProfileNameError';
    this.profileName = profileName;
  }
}

/**
 * Report whether a profile name is safe to use.
 *
 * Prefer {@link assertValidProfileName} at trust boundaries: a boolean is easy
 * to ignore, and silently falling back to the default profile would point a user
 * at the wrong account's credentials.
 */
export function isValidProfileName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_PROFILE_NAME_LENGTH &&
    PROFILE_NAME_PATTERN.test(value)
  );
}

/**
 * Validate a profile name, throwing {@link InvalidProfileNameError} if unusable.
 *
 * @throws {InvalidProfileNameError}
 */
export function assertValidProfileName(value: string): string {
  if (!isValidProfileName(value)) throw new InvalidProfileNameError(value);
  return value;
}

/**
 * Coerce a user-supplied profile selector into the internal representation.
 *
 * An absent, blank, or `default` selector means "default profile", represented
 * as `null` so callers resolve `<NCODE_HOME>/profiles/default`. A non-blank
 * selector is validated rather than sanitised: guessing at the user's intent
 * is worse than refusing a name that looks wrong.
 *
 * `default` is reserved (case-insensitively) so `--profile default` and
 * `--profile Default` always map to the same default profile.
 *
 * @throws {InvalidProfileNameError} when a non-blank value is not a valid name.
 */
export function normalizeProfileSelector(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.toLowerCase() === DEFAULT_PROFILE_NAME) return null;
  return assertValidProfileName(trimmed);
}

/**
 * Read the public profile environment variable (`NCODE_PROFILE`, falling back
 * to `MINIMAX_PROFILE`).
 *
 * An invalid value is reported rather than dropped: `NCODE_PROFILE=../evil`
 * must not quietly fall back to the default profile and send the user to their
 * personal account.
 */
export function readProfileEnv(environment: EnvRecord = process.env): string | null {
  const match = readNcodeEnvWithKey(environment, PROFILE_ENV_VAR, LEGACY_MINIMAX_PROFILE_ENV_VAR);
  if (!match) return null;
  return normalizeProfileSelector(match.value);
}

export interface DataDirProfilePaths {
  /** Absolute data directory for this profile (`<NCODE_HOME>/profiles/<name|default>`). */
  readonly dataDir: string;
  /** Historical pre-MiniMax path retained only for interface compatibility. */
  readonly legacyDataDir: string;
}

/**
 * Resolve the data directory a profile points at, without touching the disk.
 */
export function resolveProfileDataDirPaths(
  profile: string | null,
  homeDir?: string,
  env?: EnvRecord,
): DataDirProfilePaths {
  const effectiveHome = homeDir === undefined ? os.homedir() : path.resolve(homeDir);
  return {
    dataDir: getPrimaryDataDirPath(homeDir, profile, env),
    legacyDataDir: getLegacyDataDirPath(effectiveHome, profile),
  };
}

export interface DiscoveredProfile {
  /** Profile name, or {@link DEFAULT_PROFILE_NAME} for the default profile directory. */
  readonly name: string;
  /** Absolute data directory backing this profile. */
  readonly dataDir: string;
  /** True when the directory currently exists on disk. */
  readonly exists: boolean;
  /** True when a stored OAuth credential record is present for this profile. */
  readonly authenticated: boolean;
  /** True when `auth-state.json` reports an in-progress authorization. */
  readonly pendingAuthorization: boolean;
}

const SIGNED_OUT_AUTH_STATUSES = new Set<unknown>([
  'anonymous',
  'logging_out',
  'logout_pending',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function readNamespaceAuthStatus(statePath: string): unknown {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return isPlainRecord(parsed) ? parsed.status : undefined;
  } catch {
    return undefined;
  }
}

function hasStoredCredential(authPath: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(authPath, 'utf8'));
  } catch {
    return false;
  }
  if (!isPlainRecord(parsed) || parsed.schemaVersion !== 1 || !isPlainRecord(parsed.records)) {
    return false;
  }
  return Object.values(parsed.records).some(
    (record) =>
      isPlainRecord(record) &&
      (isNonEmptyString(record.accessToken) || isNonEmptyString(record.refreshToken)),
  );
}

function readAuthState(
  dataDir: string,
): { authenticated: boolean; pendingAuthorization: boolean } {
  const authHome = path.join(dataDir, 'auth');
  let authenticated = false;
  let pendingAuthorization = false;

  // The namespace layout is `auth/<buildEnv>/<region>/<clientId>/`, and the
  // client id is a build-time constant that may change. Walk to a bounded depth
  // and key off the file names rather than a fixed number of path segments, so
  // a layout change cannot silently report every profile as signed out.
  const walk = (directory: string, depth: number): void => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    let authPath: string | null = null;
    let statePath: string | null = null;
    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        // Never treat the `refresh/auth.json` staging journal as active auth.
        if (entry.name !== 'refresh') walk(entryPath, depth + 1);
        continue;
      }
      if (entry.name === 'auth.json') authPath = entryPath;
      else if (entry.name === 'auth-state.json') statePath = entryPath;
    }
    const status = statePath ? readNamespaceAuthStatus(statePath) : undefined;
    if (status === 'authorizing' || status === 'refreshing') pendingAuthorization = true;
    if (
      !authenticated &&
      authPath !== null &&
      !SIGNED_OUT_AUTH_STATUSES.has(status) &&
      hasStoredCredential(authPath)
    ) {
      authenticated = true;
    }
  };

  walk(authHome, 0);
  return { authenticated, pendingAuthorization };
}

function directoryExists(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/**
 * List the profiles present under `<NCODE_HOME>/profiles/`.
 *
 * Profiles are discovered by listing `<NCODE_HOME>/profiles/` rather than by
 * keeping a registry file, so a profile that holds credentials can never become
 * invisible to the user. {@link DEFAULT_PROFILE_NAME} is always reported first
 * and always exists as the fallback even when absent from disk.
 *
 * Names are deduplicated case-insensitively so macOS/Windows case-insensitive
 * filesystems never imply two accounts where there is one.
 */
export function listProfiles(homeDir?: string, env?: EnvRecord): DiscoveredProfile[] {
  const profilesDir = resolveNcodeProfilesDir(homeDir, env);
  const names = new Map<string, string>([[DEFAULT_PROFILE_NAME, DEFAULT_PROFILE_NAME]]);

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(profilesDir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    const candidate = entry.name;
    if (!isValidProfileName(candidate)) continue;
    const key = candidate.toLowerCase();
    if (!names.has(key) && directoryExists(path.join(profilesDir, candidate))) {
      names.set(key, candidate);
    }
  }

  return [...names.values()]
    .sort((left, right) => {
      if (left === DEFAULT_PROFILE_NAME) return -1;
      if (right === DEFAULT_PROFILE_NAME) return 1;
      return left.localeCompare(right);
    })
    .map((name) => {
      const { dataDir } = resolveProfileDataDirPaths(
        name === DEFAULT_PROFILE_NAME ? null : name,
        homeDir,
        env,
      );
      const exists = directoryExists(dataDir);
      const { authenticated, pendingAuthorization } = exists
        ? readAuthState(dataDir)
        : { authenticated: false, pendingAuthorization: false };
      return { name, dataDir, exists, authenticated, pendingAuthorization };
    });
}
