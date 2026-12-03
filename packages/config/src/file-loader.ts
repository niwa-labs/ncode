import fs from 'node:fs';
import yaml from 'js-yaml';

import { prepareConfigFileForRead, resolveConfigFromRaw, type Config } from './config.js';
import { readConfigDocumentLenient, type ConfigIssue } from './config-issues.js';
import { inspectPendingConfigStateIssues } from './config-state.js';
import { readTelemetryConsent } from './telemetry-policy.js';

export type ConfigFileErrorCode =
  | 'CONFIG_READ_FAILED'
  | 'CONFIG_PARSE_FAILED'
  | 'CONFIG_ROOT_INVALID'
  | 'CONFIG_SECTION_INVALID';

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
    const document = readConfigDocumentLenient(configPath);
    const stateIssues = inspectPendingConfigStateIssues(configPath, document);
    return [
      ...resolveConfigFromRaw(document.raw, dataDir, {
        fileIssues: [...stateIssues, ...document.issues],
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

/** The environment opt-out applies to all interactive TUI upload channels; all channels are opt-in only. */
export function resolveTuiTelemetryPolicy(
  configPath: string,
  environment: NodeJS.ProcessEnv = process.env,
): { usageEnabled: boolean; diagnosticUploadsEnabled: boolean } {
  const consent = readTelemetryConsent(configPath, environment);
  return {
    usageEnabled: consent.usageEnabled,
    diagnosticUploadsEnabled: consent.diagnosticUploadsEnabled,
  };
}
