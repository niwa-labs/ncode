import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { EnvRecord } from '@mavis/shared/env';
import {
  LEGACY_MAVIS_DIR_BASENAME,
  LEGACY_MINIMAX_DIR_BASENAME,
  NCODE_DATA_DIR_ENV_VAR,
  NCODE_DEFAULT_PROFILE_NAME,
  NCODE_DURABLE_DIR_BASENAME,
  NCODE_HOME_DIR_BASENAME,
  NCODE_HOME_ENV_VAR,
  NCODE_PROFILES_DIR_BASENAME,
  NCODE_PROFILE_ENV_VAR,
  resolveNcodeHome,
  resolveNcodeProfileDataDir,
  resolveNcodeProfileDurableDir,
  resolveNcodeProfilesDir,
} from '@mavis/shared/ncode-paths';

export {
  LEGACY_MAVIS_DIR_BASENAME,
  LEGACY_MINIMAX_DIR_BASENAME,
  NCODE_DATA_DIR_ENV_VAR,
  NCODE_DEFAULT_PROFILE_NAME,
  NCODE_DURABLE_DIR_BASENAME,
  NCODE_HOME_DIR_BASENAME,
  NCODE_HOME_ENV_VAR,
  NCODE_PROFILES_DIR_BASENAME,
  NCODE_PROFILE_ENV_VAR,
  resolveNcodeHome,
  resolveNcodeProfileDataDir,
  resolveNcodeProfileDurableDir,
  resolveNcodeProfilesDir,
};

/** Primary Ncode home directory basename (`~/.ncode`). */
export const NEW_DATA_DIR_BASENAME = NCODE_HOME_DIR_BASENAME;

/** Historical pre-MiniMax basename retained only for path classification helpers. */
export const LEGACY_DATA_DIR_BASENAME = LEGACY_MAVIS_DIR_BASENAME;

export type DataDirMigrationLogger = Pick<Console, 'error' | 'info' | 'warn'>;

export interface ResolveDataDirOptions {
  homeDir?: string;
  profile?: string | null;
  env?: EnvRecord;
  logger?: DataDirMigrationLogger;
  nowMs?: () => number;
}

const noopLogger: DataDirMigrationLogger = {
  error: () => undefined,
  info: () => undefined,
  warn: () => undefined,
};

function resolveHomeDir(homeDir?: string): string {
  return homeDir ?? os.homedir();
}

function basenameForProfile(base: string, profile?: string | null): string {
  return profile ? `${base}-${profile}` : base;
}

/**
 * Resolve the active profile's primary data directory:
 * `<NCODE_HOME || ~/.ncode>/profiles/<profile || default>`.
 */
export function getPrimaryDataDirPath(
  homeDir?: string,
  profile?: string | null,
  env?: EnvRecord,
): string {
  return resolveNcodeProfileDataDir(profile, homeDir, env);
}

/**
 * Resolve the historical pre-MiniMax `.mavis[-<profile>]` path.
 * Never created or migrated by Ncode; kept for read-only classification helpers.
 */
export function getLegacyDataDirPath(homeDir?: string, profile?: string | null): string {
  return path.join(resolveHomeDir(homeDir), basenameForProfile(LEGACY_DATA_DIR_BASENAME, profile));
}

function ensurePrimaryDir(newDir: string, logger: DataDirMigrationLogger): void {
  try {
    const stat = fs.lstatSync(newDir);
    if (stat.isDirectory()) return;
    logger.warn(`Primary data dir path ${newDir} exists but is not a directory; using it as-is`);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      logger.warn(`Primary data dir ${newDir} is inaccessible; not treating it as missing`);
      return;
    }
  }

  try {
    fs.mkdirSync(newDir, { recursive: true });
  } catch (error) {
    logger.warn(`Failed to create primary data dir ${newDir}: ${String(error)}`);
  }
}

/**
 * Ensure and return the profile's data directory under `<NCODE_HOME>/profiles/<name>`.
 *
 * Ncode owns its own `~/.ncode` tree and never migrates or symlinks `~/.mavis*`
 * or `~/.minimax*` directories.
 */
export function resolveDataDir(options: ResolveDataDirOptions = {}): string {
  const newDir = getPrimaryDataDirPath(options.homeDir, options.profile ?? null, options.env);
  ensurePrimaryDir(newDir, options.logger ?? noopLogger);
  return newDir;
}

export function migrateDefaultDataDir(homeDir?: string, logger?: DataDirMigrationLogger): string {
  return resolveDataDir({ homeDir, logger });
}

export function migrateProfileDataDir(
  profile: string,
  homeDir?: string,
  logger?: DataDirMigrationLogger,
): string {
  return resolveDataDir({ homeDir, profile, logger });
}
