import os from 'node:os';
import path from 'node:path';

import type { EnvRecord } from './env.js';

/** Primary environment variable overriding the Ncode root directory (default: `~/.ncode`). */
export const NCODE_HOME_ENV_VAR = 'NCODE_HOME';

/** Primary environment variable overriding the exact active profile data directory. */
export const NCODE_DATA_DIR_ENV_VAR = 'NCODE_DATA_DIR';

/** Primary environment variable selecting a named profile under `<NCODE_HOME>/profiles/<name>`. */
export const NCODE_PROFILE_ENV_VAR = 'NCODE_PROFILE';

/** Directory name of the Ncode root under the user's home directory. */
export const NCODE_HOME_DIR_BASENAME = '.ncode';

/** Subdirectory under `<NCODE_HOME>` holding every profile directory as a sibling. */
export const NCODE_PROFILES_DIR_BASENAME = 'profiles';

/** Directory name of the implicit default profile under `<NCODE_HOME>/profiles/`. */
export const NCODE_DEFAULT_PROFILE_NAME = 'default';

/** Subdirectory holding durable/daemon/CAS state inside each profile (or `<NCODE_HOME>/durable` for foreign data dirs). */
export const NCODE_DURABLE_DIR_BASENAME = 'durable';

/** Legacy MiniMax root basename kept read-only and guarded against accidental durable writes. */
export const LEGACY_MINIMAX_DIR_BASENAME = '.minimax';

/** Pre-MiniMax legacy basename kept only for historical path classification. */
export const LEGACY_MAVIS_DIR_BASENAME = '.mavis';

/**
 * Resolve the Ncode root directory (`NCODE_HOME` or `<homeDir>/.ncode`).
 *
 * Precedence:
 * 1. Explicit `env.NCODE_HOME` (when `env` is supplied and non-empty).
 * 2. Explicit `homeDir` -> `<homeDir>/.ncode` (shields callers passing a custom
 *    `homeDir` from an ambient `process.env.NCODE_HOME`).
 * 3. Ambient `process.env.NCODE_HOME` (when neither `env` nor `homeDir` was supplied).
 * 4. `<os.homedir()>/.ncode`.
 */
export function resolveNcodeHome(homeDir?: string, env?: EnvRecord): string {
  const fromExplicitEnv = env?.[NCODE_HOME_ENV_VAR]?.trim();
  if (fromExplicitEnv) return path.resolve(fromExplicitEnv);
  if (homeDir !== undefined) return path.join(path.resolve(homeDir), NCODE_HOME_DIR_BASENAME);
  if (env === undefined) {
    const fromProcessEnv = process.env[NCODE_HOME_ENV_VAR]?.trim();
    if (fromProcessEnv) return path.resolve(fromProcessEnv);
  }
  return path.join(os.homedir(), NCODE_HOME_DIR_BASENAME);
}

/** Resolve `<NCODE_HOME>/profiles`. */
export function resolveNcodeProfilesDir(homeDir?: string, env?: EnvRecord): string {
  return path.join(resolveNcodeHome(homeDir, env), NCODE_PROFILES_DIR_BASENAME);
}

/**
 * Resolve a profile's data directory: `<NCODE_HOME>/profiles/<profile|default>`.
 *
 * Untrusted profile names must be validated via `@mavis/config`'s
 * `normalizeProfileSelector` before calling this helper.
 */
export function resolveNcodeProfileDataDir(
  profile?: string | null,
  homeDir?: string,
  env?: EnvRecord,
): string {
  const trimmed = profile?.trim();
  const segment =
    !trimmed || trimmed.toLowerCase() === NCODE_DEFAULT_PROFILE_NAME
      ? NCODE_DEFAULT_PROFILE_NAME
      : trimmed;
  return path.join(resolveNcodeProfilesDir(homeDir, env), segment);
}

/** Resolve `<NCODE_HOME>/profiles/<profile|default>/durable`. */
export function resolveNcodeProfileDurableDir(
  profile?: string | null,
  homeDir?: string,
  env?: EnvRecord,
): string {
  return path.join(resolveNcodeProfileDataDir(profile, homeDir, env), NCODE_DURABLE_DIR_BASENAME);
}
