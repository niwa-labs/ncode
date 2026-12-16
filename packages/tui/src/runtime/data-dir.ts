import fs from 'node:fs';
import path from 'node:path';
import {
  getPrimaryDataDirPath,
  getProfile,
  resolveDaemonControlRoot,
  type MavisRegion,
} from '@mavis/config';
import { readNcodeEnvWithKey, readTrimmedNcodeEnv, type EnvRecord } from '@mavis/shared/env';
import { resolveMcodeDataEnvironment, type McodeDataEnvironment } from '../auth/environment.js';
import {
  configureTuiRuntimeEnvironment,
  getTuiManagedProcessDataDir,
  isInheritedParentRuntimeManaged,
  isTuiManagedProcessDataDir,
} from '../cli/environment.js';
import {
  DEFAULT_TUI_PROFILE_NAME,
  normalizeTuiProfile,
  parseTuiProfileName,
  peekCliProfileFromArgv,
} from './profile.js';

export type TuiDefaultDataDirResolver = () => string;

export interface TuiDataDirEnvironment {
  NCODE_HOME?: string;
  NCODE_DATA_DIR?: string;
  NCODE_PROFILE?: string;
  MINIMAX_DATA_DIR?: string;
  MAVIS_DATA_DIR?: string;
  MINIMAX_PROFILE?: string;
  __MAVIS_RUNTIME_MANAGED?: string;
}

export interface PrepareTuiDataDirOptions {
  environment?: TuiDataDirEnvironment;
  /**
   * Explicit `--profile` selector. When set — including the string 'default' —
   * it alone picks the default data directory and the NCODE_PROFILE /
   * MINIMAX_PROFILE environment is not read (flag beats env). Absent keeps the
   * env behavior.
   */
  profile?: string | null;
  homeDir?: string;
  getBuildEnv?: () => McodeDataEnvironment;
  getDefaultDataDir?: TuiDefaultDataDirResolver;
  configureRuntimeEnvironment?: typeof configureTuiRuntimeEnvironment;
}

let selectedCliProfile: string | undefined;

export function setSelectedTuiCliProfile(profile: string | undefined): void {
  selectedCliProfile =
    profile !== undefined ? parseTuiProfileName(profile, '--profile') : undefined;
}

export function readEnvironmentProfile(
  environment: TuiDataDirEnvironment = process.env,
): string | undefined {
  const match = readNcodeEnvWithKey(
    environment as EnvRecord,
    'NCODE_PROFILE',
    'MINIMAX_PROFILE',
  );
  if (match) {
    return parseTuiProfileName(match.value, match.key);
  }
  return undefined;
}

function readDataDirOverride(
  environment: TuiDataDirEnvironment,
  hasExplicitCliProfile = false,
): string | undefined {
  if (isTuiManagedProcessDataDir(environment)) return undefined;
  // A child CLI spawned inside a parent Ncode Runtime's Bash inherits __MAVIS_RUNTIME_MANAGED=1
  // at process startup alongside the parent's data-dir env; an explicit --profile on that child wins.
  if (hasExplicitCliProfile && isInheritedParentRuntimeManaged(environment)) return undefined;
  return readTrimmedNcodeEnv(
    environment as EnvRecord,
    'NCODE_DATA_DIR',
    'MINIMAX_DATA_DIR',
    'MAVIS_DATA_DIR',
  );
}

export function resolveActiveTuiProfile(
  explicitProfile?: string,
  environment: TuiDataDirEnvironment = process.env,
): string | undefined {
  const effectiveCli = explicitProfile !== undefined ? explicitProfile : selectedCliProfile;
  const validatedCli =
    effectiveCli !== undefined ? parseTuiProfileName(effectiveCli, '--profile') : undefined;
  const validatedEnv = validatedCli === undefined ? readEnvironmentProfile(environment) : undefined;
  if (readDataDirOverride(environment, validatedCli !== undefined)) return undefined;
  return validatedCli ?? validatedEnv;
}

export function resolveDefaultTuiDataDir(
  _buildEnv: McodeDataEnvironment,
  getPrimaryDataDir: typeof getPrimaryDataDirPath = getPrimaryDataDirPath,
  getCurrentProfile: typeof getProfile = getProfile,
  homeDir?: string,
  environment?: TuiDataDirEnvironment,
): string {
  const currentProfile = getCurrentProfile();
  return getPrimaryDataDir(
    homeDir,
    currentProfile === DEFAULT_TUI_PROFILE_NAME ? null : currentProfile,
    environment as EnvRecord | undefined,
  );
}

function defaultTuiDataDir(): string {
  return resolveDefaultTuiDataDir(resolveMcodeDataEnvironment());
}

function resolveEffectiveTuiDataDir(options: {
  readonly environment: TuiDataDirEnvironment;
  readonly explicitProfile: string | null | undefined;
  readonly homeDir?: string;
  readonly allowManagedStartupDir: boolean;
  readonly fallbackDataDir: () => string;
}): string {
  const { environment, explicitProfile, homeDir, allowManagedStartupDir, fallbackDataDir } =
    options;
  const envRecord = environment as EnvRecord;
  const override = readDataDirOverride(environment, explicitProfile !== undefined);
  if (override) return override;
  if (explicitProfile !== undefined) {
    return getPrimaryDataDirPath(
      homeDir,
      normalizeTuiProfile(explicitProfile, '--profile'),
      envRecord,
    );
  }
  const envProfileMatch = readNcodeEnvWithKey(envRecord, 'NCODE_PROFILE', 'MINIMAX_PROFILE');
  if (envProfileMatch !== undefined) {
    return getPrimaryDataDirPath(
      homeDir,
      normalizeTuiProfile(envProfileMatch.value, envProfileMatch.key),
      envRecord,
    );
  }
  if (allowManagedStartupDir) {
    const managed = getTuiManagedProcessDataDir(environment);
    if (managed) return managed;
  }
  return fallbackDataDir();
}

export function getTuiDataDirPath(
  environment: TuiDataDirEnvironment = process.env,
  getDefaultDataDir: () => string = defaultTuiDataDir,
  argv?: readonly string[],
): string {
  const cliProfile =
    selectedCliProfile ??
    (argv !== undefined
      ? peekCliProfileFromArgv(argv)
      : environment === process.env
        ? peekCliProfileFromArgv(process.argv.slice(2))
        : undefined);
  return resolveEffectiveTuiDataDir({
    environment,
    explicitProfile: cliProfile,
    allowManagedStartupDir: getDefaultDataDir === defaultTuiDataDir,
    fallbackDataDir:
      getDefaultDataDir === defaultTuiDataDir
        ? () =>
            resolveDefaultTuiDataDir(
              resolveMcodeDataEnvironment(),
              getPrimaryDataDirPath,
              getProfile,
              undefined,
              environment,
            )
        : getDefaultDataDir,
  });
}

export function resolveTuiDataDir(
  getDefaultDataDir: TuiDefaultDataDirResolver = defaultTuiDataDir,
  environment: TuiDataDirEnvironment = process.env,
): string {
  return getTuiDataDirPath(environment, getDefaultDataDir);
}

export async function prepareTuiDataDir(options: PrepareTuiDataDirOptions = {}): Promise<string> {
  const environment = options.environment ?? process.env;
  const effectiveExplicit = options.profile !== undefined ? options.profile : selectedCliProfile;
  const buildEnv = (options.getBuildEnv ?? resolveMcodeDataEnvironment)();
  const dataDir = resolveEffectiveTuiDataDir({
    environment,
    explicitProfile: effectiveExplicit,
    homeDir: options.homeDir,
    allowManagedStartupDir: options.homeDir === undefined,
    fallbackDataDir:
      options.getDefaultDataDir ??
      (() =>
        resolveDefaultTuiDataDir(
          buildEnv,
          getPrimaryDataDirPath,
          getProfile,
          options.homeDir,
          environment,
        )),
  });
  (options.configureRuntimeEnvironment ?? configureTuiRuntimeEnvironment)({
    dataDir,
  });
  return dataDir;
}

/**
 * Lightweight pre-check for region-switch cleanup (`ncode login`, `/login`,
 * ACP `authenticate`): inspects `<controlRoot>/daemon.json` without importing
 * `@mavis/mcoded` or `@mavis/local-runtime-v2` when no mismatched live daemon
 * exists.
 */
export function hasLiveMismatchedDaemonManifest(options: {
  readonly targetRegion: MavisRegion;
  readonly profile?: string;
  readonly dataDir?: string;
  readonly homeDir?: string;
  readonly environment?: NodeJS.ProcessEnv;
}): boolean {
  const env = options.environment ?? process.env;
  const homeDir = options.homeDir ?? env['HOME'];
  const normalizedProfile =
    options.profile !== undefined
      ? parseTuiProfileName(options.profile, '--profile') === DEFAULT_TUI_PROFILE_NAME
        ? null
        : parseTuiProfileName(options.profile, '--profile')
      : null;
  let controlRoot: string;
  try {
    controlRoot = resolveDaemonControlRoot({
      profile: normalizedProfile,
      ...(options.dataDir ? { dataDir: options.dataDir } : {}),
      homeDir,
      env,
    });
  } catch {
    return false;
  }
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(controlRoot, 'daemon.json'), 'utf8');
  } catch {
    return false;
  }
  let parsed: { pid?: unknown; region?: unknown; state?: unknown };
  try {
    parsed = JSON.parse(raw) as { pid?: unknown; region?: unknown; state?: unknown };
  } catch {
    return false;
  }
  if (parsed.state === 'stopped') return false;
  if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
    return false;
  }
  if (typeof parsed.region !== 'string' || parsed.region === options.targetRegion) {
    return false;
  }
  try {
    process.kill(parsed.pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}
