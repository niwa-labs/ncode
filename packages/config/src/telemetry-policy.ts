import { getConfig, type TelemetryConfig } from './config.js';
import { readConfigDocument } from './file-loader.js';

export type TelemetryChannel = keyof TelemetryConfig;

export interface TelemetryConsent {
  readonly usageEnabled: boolean;
  readonly metricsEnabled: boolean;
  readonly diagnosticsEnabled: boolean;
  readonly diagnosticUploadsEnabled: boolean;
}

const TELEMETRY_OPT_OUT_ENV = [
  'NCODE_DISABLE_TELEMETRY',
  'MCODE_DISABLE_TELEMETRY',
  'DO_NOT_TRACK',
] as const;
const BACKGROUND_NETWORK_OPT_OUT_ENV = [
  'NCODE_OFFLINE',
  'MCODE_OFFLINE',
  ...TELEMETRY_OPT_OUT_ENV,
] as const;

function isTruthyEnvFlag(value: string | undefined): boolean {
  return /^(?:1|true|yes|on)$/iu.test(value?.trim() ?? '');
}

/**
 * True when automatic background network checks (such as startup update notices
 * or background model-catalog refreshes) are disabled by offline/privacy env flags.
 */
export function isBackgroundNetworkDisabled(
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  return BACKGROUND_NETWORK_OPT_OUT_ENV.some((key) => isTruthyEnvFlag(environment[key]));
}

const DISABLED_TELEMETRY_CONSENT: TelemetryConsent = Object.freeze({
  usageEnabled: false,
  metricsEnabled: false,
  diagnosticsEnabled: false,
  diagnosticUploadsEnabled: false,
});

function hasTelemetryOptOutEnv(env: NodeJS.ProcessEnv): boolean {
  return TELEMETRY_OPT_OUT_ENV.some((key) => isTruthyEnvFlag(env[key]));
}

/**
 * True only when the channel is explicitly opted in and no global opt-out is set.
 * An unreadable config never authorizes an upload.
 */
export function isTelemetryChannelEnabled(
  channel: TelemetryChannel,
  readConfigured: () => boolean | undefined = () => getConfig().telemetry[channel],
): boolean {
  if (hasTelemetryOptOutEnv(process.env)) return false;
  try {
    return readConfigured() === true;
  } catch {
    return false;
  }
}

/**
 * Strictly read telemetry consent directly from `configPath` without using cached
 * lenient config state. Missing, unreadable, or malformed config files fail closed
 * with all channels disabled. All channels require explicit boolean `true` opt-in.
 */
export function readTelemetryConsent(
  configPath: string,
  env: NodeJS.ProcessEnv = process.env,
): TelemetryConsent {
  if (hasTelemetryOptOutEnv(env)) return DISABLED_TELEMETRY_CONSENT;
  let raw: Record<string, unknown>;
  try {
    raw = readConfigDocument(configPath);
  } catch {
    return DISABLED_TELEMETRY_CONSENT;
  }
  const telemetry = raw.telemetry;
  if (telemetry == null || typeof telemetry !== 'object' || Array.isArray(telemetry)) {
    return DISABLED_TELEMETRY_CONSENT;
  }
  const record = telemetry as Record<string, unknown>;
  const usageEnabled = Object.hasOwn(record, 'enabled') && record.enabled === true;
  const metricsEnabled = Object.hasOwn(record, 'metrics') && record.metrics === true;
  const diagnosticsEnabled = Object.hasOwn(record, 'diagnostics') && record.diagnostics === true;
  return {
    usageEnabled,
    metricsEnabled,
    diagnosticsEnabled,
    diagnosticUploadsEnabled: diagnosticsEnabled,
  };
}
