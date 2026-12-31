import fs from 'node:fs';
import yaml from 'js-yaml';

import {
  prepareConfigFileForRead,
  resolveConfigFromRaw,
  type Config,
  type ConfigIssue,
} from './config.js';
import { inspectPendingConfigFileIssues, readConfigFileForResolve } from './config-file-state.js';
import { isBackgroundNetworkDisabled, readTelemetryConsent } from './telemetry-policy.js';

export type ConfigFileErrorCode =
  'CONFIG_READ_FAILED' | 'CONFIG_PARSE_FAILED' | 'CONFIG_ROOT_INVALID' | 'CONFIG_SECTION_INVALID';

export class ConfigFileError extends Error {
  readonly code: ConfigFileErrorCode;
  readonly configPath: string;

  constructor(
    code: ConfigFileErrorCode,
    configPath: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ConfigFileError';
    this.code = code;
    this.configPath = configPath;
  }
}

export interface LoadConfigFromFileOptions {
  dataDir: string;
  /**
   * What to do with a section that cannot be parsed. `fallback` / `reset` (the default)
   * matches getConfig(): uses the section's default and records it in `configIssues`;
   * `reject` throws `CONFIG_SECTION_INVALID` (e.g. for explicitly chosen `--config` files).
   * An unusable file always throws.
   */
  invalidSections?: 'reset' | 'reject' | 'fallback';
}

export function readConfigDocument(configPath: string): Record<string, unknown> {
  let text: string;
  try {
    text = fs.readFileSync(configPath, 'utf-8');
  } catch (cause) {
    throw new ConfigFileError(
      'CONFIG_READ_FAILED',
      configPath,
      `Cannot read config ${configPath}.`,
      { cause },
    );
  }

  let parsed: unknown;
  try {
    parsed = yaml.load(text);
  } catch (cause) {
    throw new ConfigFileError(
      'CONFIG_PARSE_FAILED',
      configPath,
      `Config is not valid YAML: ${configPath}`,
      { cause },
    );
  }
  if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConfigFileError(
      'CONFIG_ROOT_INVALID',
      configPath,
      `Config root must be an object: ${configPath}`,
    );
  }

  return parsed as Record<string, unknown>;
}

/**
 * Loads a config file by path. Unreadable, malformed or non-mapping files always
 * throw. An invalid section falls back like getConfig() unless the caller asks
 * for `invalidSections: 'reject'`.
 */
export function loadConfigFromFile(configPath: string, options: LoadConfigFromFileOptions): Config {
  if (fs.existsSync(configPath)) prepareConfigFileForRead(configPath);

  const config = resolveConfigFromRaw(readConfigDocument(configPath), options.dataDir);
  if (options.invalidSections === 'reject') {
    const invalid = config.configIssues.filter((issue) => issue.kind === 'invalid_section');
    if (invalid.length > 0) {
      const detail = invalid
        .map((issue) => `${issue.section ?? 'setting'}: ${issue.message}`)
        .join('; ');
      throw new ConfigFileError(
        'CONFIG_SECTION_INVALID',
        configPath,
        `Config has invalid settings: ${configPath} (${detail})`,
      );
    }
  }
  return config;
}

/**
 * Report the problems the runtime would hit reading `configPath`, without
 * caching, writing, or migrating anything. Never throws.
 */
export function inspectConfigIssues(configPath: string, dataDir: string): ConfigIssue[] {
  try {
    const file = readConfigFileForResolve(configPath);
    const stateIssues = inspectPendingConfigFileIssues(configPath, file);
    return [
      ...resolveConfigFromRaw(file.raw, dataDir, {
        fileIssues: [...stateIssues, ...file.issues],
      }).configIssues,
    ];
  } catch {
    return [];
  }
}

export function readExplicitBetaFeatureFromFile(
  configPath: string,
  feature: keyof Config['beta'],
): boolean | undefined {
  const raw = readConfigDocument(configPath);
  if (raw.beta == null || typeof raw.beta !== 'object' || Array.isArray(raw.beta)) {
    return undefined;
  }
  const configured = (raw.beta as Record<string, unknown>)[feature];
  return typeof configured === 'boolean' ? configured : undefined;
}

export interface TuiTelemetryPolicy {
  readonly usageEnabled: boolean;
  readonly diagnosticUploadsEnabled: boolean;
  readonly metricsEnabled: boolean;
  readonly backgroundNetworkEnabled: boolean;
}

/** True when a telemetry, tracking or offline environment switch is set. */
export function isTelemetryOptedOutByEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  return isBackgroundNetworkDisabled(environment);
}

export function isBackgroundTelemetryDisabled(
  config?: { readonly offline?: boolean },
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  return isTelemetryOptedOutByEnvironment(environment) || config?.offline === true;
}

function isOfflineConfiguredInRawDocument(raw: Record<string, unknown>): boolean {
  if (raw.offline === true) return true;
  const { telemetry } = raw;
  return (
    telemetry != null &&
    typeof telemetry === 'object' &&
    !Array.isArray(telemetry) &&
    Object.hasOwn(telemetry, 'offline') &&
    (telemetry as Record<string, unknown>).offline === true
  );
}

/**
 * Resolves usage telemetry, diagnostic uploads, and non-essential background
 * network fetches (startup update checks and background catalog refreshes).
 * Every upload channel is opt-in only; offline mode closes all of them.
 */
export function resolveTuiTelemetryPolicy(
  configPath: string,
  environment: NodeJS.ProcessEnv = process.env,
): TuiTelemetryPolicy {
  const closed = {
    usageEnabled: false,
    diagnosticUploadsEnabled: false,
    metricsEnabled: false,
  };
  if (isTelemetryOptedOutByEnvironment(environment)) {
    return { ...closed, backgroundNetworkEnabled: false };
  }
  try {
    if (isOfflineConfiguredInRawDocument(readConfigDocument(configPath))) {
      return { ...closed, backgroundNetworkEnabled: false };
    }
  } catch {
    // An unreadable config authorizes no upload; background fetches carry no user data.
    return { ...closed, backgroundNetworkEnabled: true };
  }
  const consent = readTelemetryConsent(configPath, environment);
  return {
    usageEnabled: consent.usageEnabled,
    diagnosticUploadsEnabled: consent.diagnosticUploadsEnabled,
    metricsEnabled: consent.metricsEnabled,
    backgroundNetworkEnabled: true,
  };
}
