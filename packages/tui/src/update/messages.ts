import { translateRuntimeText } from '@mavis/shared/runtime-i18n';

export const MCODE_SOURCE_UPDATE_MESSAGE = 'For an npm install, run npm install --global @niwa-labs/ncode. For a source build, rebuild a newer Niwa Labs source checkout.';

export function mcodePrefixActivationScheduledMessage(
  _environment: NodeJS.ProcessEnv = process.env,
): string {
  return 'A staged NCode update will activate after this process exits.';
}

export function mcodePrefixJournalScheduleFailedMessage(
  _environment: NodeJS.ProcessEnv = process.env,
): string {
  return 'NCode update was staged, but its activation journal could not be scheduled.';
}

export function mcodePrefixNonPrefixPlanMessage(_environment: NodeJS.ProcessEnv): string {
  return 'NCode npm prefix updater received a non-prefix plan.';
}

export function mcodePrefixOwnershipMissingMessage(_environment: NodeJS.ProcessEnv): string {
  return 'NCode npm prefix ownership metadata is missing.';
}

export function mcodePrefixPendingActivationMessage(
  version: string,
  options: {
    readonly blockingSessionCount?: number;
    readonly environment?: NodeJS.ProcessEnv;
  } = {},
): string {
  if (options.blockingSessionCount === undefined) {
    return `NCode ${version} is already staged. Restarting will resume activation after running NCode sessions exit.`;
  }
  const blockingSessionCount = Math.max(0, Math.trunc(options.blockingSessionCount));
  if (blockingSessionCount > 0) {
    return `NCode ${version} is already staged. Activation will wait for ${String(blockingSessionCount)} other NCode ${blockingSessionCount === 1 ? 'session' : 'sessions'} to exit.`;
  }
  return `NCode ${version} is already staged. It will activate after this process exits.`;
}

export function mcodePrefixPendingCleanupMessage(
  version: string,
  options: {
    readonly blockingSessionCount?: number;
    readonly environment?: NodeJS.ProcessEnv;
  } = {},
): string {
  if (options.blockingSessionCount === undefined) {
    return `NCode ${version} is already active. Restarting will finish update cleanup after running NCode sessions exit.`;
  }
  const blockingSessionCount = Math.max(0, Math.trunc(options.blockingSessionCount));
  if (blockingSessionCount > 0) {
    return `NCode ${version} is already active. Update cleanup will wait for ${String(blockingSessionCount)} other NCode ${blockingSessionCount === 1 ? 'session' : 'sessions'} to exit.`;
  }
  return `NCode ${version} is already active. Restarting will finish update cleanup.`;
}

export function mcodePrefixStagedVersionMismatchMessage(
  actualVersion: string,
  expectedVersion: string,
  _environment: NodeJS.ProcessEnv,
): string {
  return `NCode update staged ${actualVersion}; expected ${expectedVersion}.`;
}

export function mcodePrefixStagedMessage(
  version: string,
  options: {
    readonly blockingSessionCount?: number;
    readonly environment?: NodeJS.ProcessEnv;
  } = {},
): string {
  if (options.blockingSessionCount === undefined) {
    return `NCode ${version} is downloaded and staged safely. Waiting for running NCode sessions to exit before activation.`;
  }
  const blockingSessionCount = Math.max(0, Math.trunc(options.blockingSessionCount));
  if (blockingSessionCount > 0) {
    return `NCode ${version} is downloaded and staged safely. Waiting for ${String(blockingSessionCount)} other NCode ${blockingSessionCount === 1 ? 'session' : 'sessions'} to exit before activation.`;
  }
  return `NCode ${version} is downloaded and staged safely. It will activate after this process exits.`;
}

export function mcodePrefixVersionedInstalledMessage(
  version: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const locale = environment.LC_ALL || environment.LC_MESSAGES || environment.LANG;
  return translateRuntimeText(locale, 'update.versionedInstalled').replace('{version}', version);
}

export function mcodePrefixNotStagedMessage(
  version: string,
  reason: string,
  _environment: NodeJS.ProcessEnv,
): string {
  return `NCode ${version} was not staged; the active installation is unchanged: ${reason}`;
}

export function mcodeUpdateInsufficientDiskSpaceMessage(
  availableBytes: number,
  requiredBytes: number,
  targetPath: string,
): string {
  return (
    'Not enough free disk space to update NCode ' +
    `(${formatDiskSpaceMb(availableBytes)} available at ${targetPath}; ` +
    `at least ${formatDiskSpaceMb(requiredBytes)} required). ` +
    'The existing installation was not modified. Free up disk space and retry.'
  );
}

export function mcodeGlobalUpdateCorruptedInstallMessage(options: {
  readonly packageManager: string;
  readonly reason: string;
  readonly previousVersion: string;
  readonly observedVersion?: string;
  readonly restoreCommand: string;
}): string {
  const stateWarning = options.observedVersion
    ? `Warning: ${options.packageManager} failed mid-install and left NCode in a partially updated state ` +
      `(found ${options.observedVersion} on disk instead of ${options.previousVersion}).`
    : `Warning: ${options.packageManager} failed mid-install and the previous NCode installation is no longer available on disk.`;
  const isDiskFull = /\bENOSPC\b|no space left on device/iu.test(options.reason);
  const recoveryHint = isDiskFull
    ? 'Free up disk space, then reinstall the previous version with:'
    : 'Reinstall the previous version with:';
  return `${options.reason}\n\n${stateWarning}\n${recoveryHint}\n  ${options.restoreCommand}`;
}

function formatDiskSpaceMb(bytes: number): string {
  if (bytes > 0 && bytes < 1024 * 1024) return '<1 MB';
  return `${String(Math.max(0, Math.floor(bytes / (1024 * 1024))))} MB`;
}
