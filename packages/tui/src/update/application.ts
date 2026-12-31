
import { existsSync, statfsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildMcodePackageManagerCommand,
  bindMcodeNpmCommandToRuntime,
  createMcodeNpmRuntimeEnvironment,
  detectMcodeInstallSource,
  isNiwaLabsSourceBuild,
  resolveMcodeNpmDistribution,
  resolveMcodeNpmDistTag,
  resolveMcodeNpmPrefixInstall,
  resolveMcodePackageName,
  resolveMcodePackageRoot,
  resolveInstalledMcodePackageVersion,
  resolveLatestMcodeRegistryVersion,
  runMcodePackageManagerCommand,
  type McodeInstallSource,
  type McodeNpmDistTag,
  type McodeNpmDistribution,
  type McodeNpmPackageName,
  type McodeNpmPrefixInstall,
  type McodePackageManagerCommand,
  type McodePackageManagerInstallSource,
  type McodePackageManagerRunOptions,
} from './install-source.js';
import { stableProcessNodeExecutable } from './homebrew-node-path.js';
import { compareMcodeVersions } from './release.js';
import { reportMcodeUpdatePhase } from './progress.js';
import {
  mcodeGlobalUpdateCorruptedInstallMessage,
  mcodePrefixNonPrefixPlanMessage,
  mcodePrefixNotStagedMessage,
  mcodePrefixOwnershipMissingMessage,
  mcodePrefixPendingActivationMessage,
  mcodePrefixPendingCleanupMessage,
  mcodePrefixVersionedInstalledMessage,
  mcodePrefixStagedVersionMismatchMessage,
  mcodeUpdateInsufficientDiskSpaceMessage,
} from './messages.js';
import {
  countMcodePrefixUpdateBlockers,
  inspectPendingMcodePrefixUpdate,
  readMcodePrefixPackageMetadata,
  removeMcodePrefixUpdateStaging,
  validateMcodePrefixPackage,
  type McodePrefixPackageMetadata,
} from './prefix-update.js';
import {
  acquireMcodeVersionedPrefixUpdateLock,
  activateMcodeVersionedPrefixInstall,
  createMcodeVersionedPrefixStagingPrefix,
  prepareMcodeVersionedPrefixStaging,
  type McodeVersionedPrefixActivation,
} from './versioned-prefix.js';

export const NCODE_UPDATE_MIN_FREE_DISK_BYTES = 200 * 1024 * 1024;

interface McodePackageManagerVersionPlan {
  readonly source: McodePackageManagerInstallSource;
  readonly currentVersion: string;
  readonly latestVersion: string;
  readonly packageTag: McodeNpmDistTag;
}

export type McodeUpdatePlan =
  | { readonly kind: 'source-build' }
  | (McodePackageManagerVersionPlan & { readonly kind: 'current' })
  | (McodePackageManagerVersionPlan & { readonly kind: 'ahead' })
  | {
      readonly kind: 'package-manager';
      readonly source: McodePackageManagerInstallSource;
      readonly currentVersion: string;
      readonly latestVersion: string;
      readonly packageTag: McodeNpmDistTag;
      readonly command: McodePackageManagerCommand;
    }
  | {
      readonly kind: 'manual';
      readonly source: 'unsupported';
      readonly currentVersion: string;
      readonly command: string;
    };

export interface McodeUpdateOutcome {
  readonly applied: boolean;
  readonly message: string;
  readonly restartRequired?: boolean;
}

export type McodeUpdateApplyOptions = McodePackageManagerRunOptions;

export interface McodeUpdateApplicationOptions {
  readonly currentVersion: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly packageTag?: McodeNpmDistTag;
  readonly packageName?: McodeNpmPackageName;
  readonly prefixInstall?: McodeNpmPrefixInstall;
  readonly entryFile?: string;
  readonly runtimeExecutable?: string;
  /** Reinstall the current exact version to rebind launchers and native addons to a new Node. */
  readonly forceReinstallWhenCurrent?: boolean;
}

export interface McodeUpdateApplicationDependencies {
  readonly detectInstallSource: () => Promise<McodeInstallSource>;
  readonly resolveLatestPackageVersion: (tag: McodeNpmDistTag) => Promise<string>;
  readonly runPackageManager: (
    command: McodePackageManagerCommand,
    options?: McodePackageManagerRunOptions,
  ) => Promise<void>;
  readonly readInstalledPackageVersion: () => string | undefined;
  readonly readAvailableDiskSpaceBytes: (targetPath: string) => number | undefined;
  readonly readPrefixPackageMetadata: (
    prefix: string,
    packageName: McodeNpmPackageName,
  ) => McodePrefixPackageMetadata;
  readonly validatePrefixPackage: (
    prefix: string,
    metadata: McodePrefixPackageMetadata,
    expectedVersion: string,
  ) => Promise<void>;
  readonly countPrefixUpdateBlockers: (activePrefix: string) => number | undefined;
  readonly removePrefixStaging: (stagingPrefix: string) => void;
  readonly createVersionedPrefixStaging: (prefix: string, version: string) => string;
  readonly prepareVersionedPrefixStaging: (stagingPrefix: string) => void;
  readonly activateVersionedPrefix: (activation: McodeVersionedPrefixActivation) => string;
  readonly acquirePrefixUpdateLock: (activePrefix: string) => () => void;
}

export class McodeUpdateApplication {
  private readonly currentVersion: string;
  private readonly packageTag: McodeNpmDistTag;
  private readonly distribution: McodeNpmDistribution;
  private readonly platform: NodeJS.Platform;
  private readonly prefixInstall?: McodeNpmPrefixInstall;
  private readonly entryFile?: string;
  private readonly runtimeExecutable: string;
  private readonly forceReinstallWhenCurrent: boolean;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly dependencies: McodeUpdateApplicationDependencies;

  constructor(
    options: McodeUpdateApplicationOptions,
    dependencies: Partial<McodeUpdateApplicationDependencies> = {},
  ) {
    this.currentVersion = options.currentVersion;
    const environment = options.environment ?? process.env;
    const platform = options.platform ?? process.platform;
    this.platform = platform;
    this.environment = environment;
    this.entryFile = options.entryFile ?? process.argv[1];
    this.forceReinstallWhenCurrent = options.forceReinstallWhenCurrent === true;
    this.prefixInstall =
      options.prefixInstall ?? resolveMcodeNpmPrefixInstall(this.entryFile, platform);
    // Keep updates on the Node executable recorded in the install receipt.
    // process.execPath resolves Homebrew symlinks into a versioned Cellar keg
    // that `brew upgrade` removes, so the fallback maps it to the opt path.
    this.runtimeExecutable =
      options.runtimeExecutable ??
      this.prefixInstall?.nodeExecutable ??
      stableProcessNodeExecutable();
    const packageManagerEnvironment = this.prefixInstall
      ? createMcodeNpmRuntimeEnvironment(environment, this.runtimeExecutable, platform)
      : environment;
    this.packageTag = options.packageTag ?? resolveMcodeNpmDistTag();
    this.distribution = resolveMcodeNpmDistribution(
      options.packageName ??
        this.prefixInstall?.packageName ??
        resolveMcodePackageName(this.entryFile),
      this.prefixInstall?.registry,
    );
    this.dependencies = {
      detectInstallSource:
        dependencies.detectInstallSource ??
        (() =>
          detectMcodeInstallSource({
            installRoot: this.entryFile ?? process.argv[1] ?? '',
            platform,
            packageRoot: () => resolveMcodePackageRoot(this.entryFile),
            prefixInstall: () => this.prefixInstall,
          })),
      resolveLatestPackageVersion:
        dependencies.resolveLatestPackageVersion ??
        ((tag) =>
          resolveLatestMcodeRegistryVersion(tag, {
            platform,
            distribution: this.distribution,
            environment: packageManagerEnvironment,
            ...(this.prefixInstall
              ? {
                  npmExecutable: this.prefixInstall.executable,
                  runtimeExecutable: this.runtimeExecutable,
                }
              : {}),
          })),
      runPackageManager:
        dependencies.runPackageManager ??
        ((command, progress) =>
          runMcodePackageManagerCommand(
            this.prefixInstall
              ? bindMcodeNpmCommandToRuntime(command, this.runtimeExecutable)
              : command,
            packageManagerEnvironment,
            progress,
          )),
      readInstalledPackageVersion:
        dependencies.readInstalledPackageVersion ??
        (() => resolveInstalledMcodePackageVersion(this.entryFile)),
      readAvailableDiskSpaceBytes:
        dependencies.readAvailableDiskSpaceBytes ?? readAvailableDiskSpaceBytes,
      readPrefixPackageMetadata:
        dependencies.readPrefixPackageMetadata ??
        ((prefix, packageName) => readMcodePrefixPackageMetadata(prefix, packageName, platform)),
      validatePrefixPackage:
        dependencies.validatePrefixPackage ??
        ((prefix, metadata, expectedVersion) =>
          validateMcodePrefixPackage(prefix, metadata, this.runtimeExecutable, expectedVersion)),
      countPrefixUpdateBlockers:
        dependencies.countPrefixUpdateBlockers ?? countMcodePrefixUpdateBlockers,
      removePrefixStaging: dependencies.removePrefixStaging ?? removeMcodePrefixUpdateStaging,
      createVersionedPrefixStaging:
        dependencies.createVersionedPrefixStaging ??
        ((prefix, version) => createMcodeVersionedPrefixStagingPrefix(prefix, version, platform)),
      prepareVersionedPrefixStaging:
        dependencies.prepareVersionedPrefixStaging ?? prepareMcodeVersionedPrefixStaging,
      activateVersionedPrefix:
        dependencies.activateVersionedPrefix ??
        ((activation) => activateMcodeVersionedPrefixInstall(activation, platform)),
      acquirePrefixUpdateLock:
        dependencies.acquirePrefixUpdateLock ?? acquireMcodeVersionedPrefixUpdateLock,
    };
  }

  async inspect(): Promise<McodeUpdatePlan> {
    if (isNiwaLabsSourceBuild(this.entryFile)) return { kind: 'source-build' };
    const source = await this.dependencies.detectInstallSource();
    if (source === 'unsupported' || source === 'managed-installer') {
      return {
        kind: 'manual',
        source: 'unsupported',
        currentVersion: this.currentVersion,
        command: buildMcodePackageManagerCommand(
          'npm-global',
          this.packageTag,
          this.platform,
          this.distribution,
        ).display,
      };
    }
    const pendingUpdate =
      source === 'npm-prefix' ? inspectPendingMcodePrefixUpdate(this.entryFile) : undefined;
    if (pendingUpdate) {
      const latestVersion = pendingUpdate.activation.expectedVersion;
      return {
        kind: 'package-manager',
        source,
        currentVersion: this.currentVersion,
        latestVersion,
        packageTag: this.packageTag,
        command: buildMcodePackageManagerCommand(
          source,
          latestVersion,
          this.platform,
          this.distribution,
          this.prefixInstall,
        ),
      };
    }
    const latestVersion = await this.dependencies.resolveLatestPackageVersion(this.packageTag);
    const comparison = compareMcodeVersions(this.currentVersion, latestVersion);
    const followsRollingTag = this.packageTag !== 'latest';
    if (comparison === 0 && !this.forceReinstallWhenCurrent) {
      return {
        kind: 'current',
        source,
        currentVersion: this.currentVersion,
        latestVersion,
        packageTag: this.packageTag,
      };
    }
    if (comparison > 0 && !followsRollingTag) {
      return {
        kind: 'ahead',
        source,
        currentVersion: this.currentVersion,
        latestVersion,
        packageTag: this.packageTag,
      };
    }
    return {
      kind: 'package-manager',
      source,
      currentVersion: this.currentVersion,
      latestVersion,
      packageTag: this.packageTag,
      command: buildMcodePackageManagerCommand(
        source,
        latestVersion,
        this.platform,
        this.distribution,
        this.prefixInstall,
      ),
    };
  }

  async apply(
    plan: McodeUpdatePlan,
    options: McodeUpdateApplyOptions = {},
  ): Promise<McodeUpdateOutcome> {
    if (
      isNiwaLabsSourceBuild(this.entryFile) ||
      plan.kind === 'source-build' ||
      plan.kind === 'manual' ||
      plan.kind === 'current' ||
      plan.kind === 'ahead'
    ) {
      throw new Error(`NCode update plan ${plan.kind} cannot be applied automatically.`);
    }

    if (plan.source === 'npm-prefix') {
      return this.applyNpmPrefixUpdate(plan, options);
    }

    this.assertSufficientDiskSpace(plan);
    const versionBeforeUpdate = this.safeReadInstalledPackageVersion();
    reportMcodeUpdatePhase(options, 'installing', false);
    try {
      await this.dependencies.runPackageManager(plan.command, options);
    } catch (error) {
      throw this.enrichGlobalPackageManagerFailure(plan, versionBeforeUpdate, error);
    }
    const installedVersion = this.dependencies.readInstalledPackageVersion();
    if (installedVersion !== plan.latestVersion) {
      throw new Error(
        `NCode update installed ${installedVersion || '<unknown>'}; expected ${plan.latestVersion}.`,
      );
    }
    reportMcodeUpdatePhase(options, 'completed', false);
    return {
      applied: true,
      message:
        `NCode ${plan.latestVersion} was installed through ${packageManagerName(plan.source)}. ` +
        'Restart NCode to use the installed version.',
    };
  }

  private async applyNpmPrefixUpdate(
    plan: Extract<McodeUpdatePlan, { kind: 'package-manager' }>,
    options: McodeUpdateApplyOptions,
  ): Promise<McodeUpdateOutcome> {
    if (plan.source !== 'npm-prefix') {
      throw new Error(mcodePrefixNonPrefixPlanMessage(this.environment));
    }
    const prefixInstall = this.prefixInstall;
    if (!prefixInstall) {
      throw new Error(mcodePrefixOwnershipMissingMessage(this.environment));
    }
    const pendingUpdate = inspectPendingMcodePrefixUpdate(this.entryFile);
    if (pendingUpdate) {
      const blockingSessionCount = this.dependencies.countPrefixUpdateBlockers(
        pendingUpdate.activation.activePrefix,
      );
      return {
        applied: false,
        restartRequired: true,
        message:
          pendingUpdate.state === 'activated'
            ? mcodePrefixPendingCleanupMessage(pendingUpdate.activation.expectedVersion, {
                blockingSessionCount,
                environment: this.environment,
              })
            : mcodePrefixPendingActivationMessage(pendingUpdate.activation.expectedVersion, {
                blockingSessionCount,
                environment: this.environment,
              }),
      };
    }
    this.assertSufficientDiskSpace(plan);
    const releaseLock = this.dependencies.acquirePrefixUpdateLock(prefixInstall.prefix);
    let stagingPrefix: string | undefined;
    try {
      stagingPrefix = this.dependencies.createVersionedPrefixStaging(
        prefixInstall.prefix,
        plan.latestVersion,
      );
      const stagedCommand = buildMcodePackageManagerCommand(
        'npm-prefix',
        plan.latestVersion,
        this.platform,
        this.distribution,
        { ...prefixInstall, prefix: stagingPrefix },
      );
      reportMcodeUpdatePhase(options, 'staging', true);
      this.dependencies.prepareVersionedPrefixStaging(stagingPrefix);
      reportMcodeUpdatePhase(options, 'installing', false);
      await this.dependencies.runPackageManager(stagedCommand, options);
      reportMcodeUpdatePhase(options, 'validating', false);
      const stagedPackage = this.dependencies.readPrefixPackageMetadata(
        stagingPrefix,
        prefixInstall.packageName,
      );
      if (stagedPackage.version !== plan.latestVersion) {
        throw new Error(
          mcodePrefixStagedVersionMismatchMessage(
            stagedPackage.version,
            plan.latestVersion,
            this.environment,
          ),
        );
      }
      await this.dependencies.validatePrefixPackage(
        stagingPrefix,
        stagedPackage,
        plan.latestVersion,
      );
      reportMcodeUpdatePhase(options, 'activating', false);
      this.dependencies.activateVersionedPrefix({
        stagingPrefix,
        activePrefix: prefixInstall.prefix,
        packageName: prefixInstall.packageName,
        expectedVersion: plan.latestVersion,
        runtimeExecutable: this.runtimeExecutable,
        npmExecutable: prefixInstall.executable,
        registry: prefixInstall.registry,
      });
      reportMcodeUpdatePhase(options, 'completed', false);
      return {
        applied: true,
        restartRequired: false,
        message: mcodePrefixVersionedInstalledMessage(plan.latestVersion, this.environment),
      };
    } catch (error) {
      if (stagingPrefix) this.dependencies.removePrefixStaging(stagingPrefix);
      throw new Error(
        mcodePrefixNotStagedMessage(plan.latestVersion, errorMessage(error), this.environment),
        { cause: error },
      );
    } finally {
      releaseLock();
    }
  }

  private assertSufficientDiskSpace(
    plan: Extract<McodeUpdatePlan, { kind: 'package-manager' }>,
  ): void {
    const targetPath =
      plan.source === 'npm-prefix'
        ? this.prefixInstall?.prefix
        : (resolveMcodePackageRoot(this.entryFile) ??
            (this.entryFile ? path.dirname(this.entryFile) : undefined));
    const checkPath = targetPath ?? os.tmpdir();
    let availableBytes: number | undefined;
    try {
      availableBytes = this.dependencies.readAvailableDiskSpaceBytes(checkPath);
    } catch {
      return;
    }
    if (
      availableBytes !== undefined &&
      Number.isFinite(availableBytes) &&
      availableBytes < NCODE_UPDATE_MIN_FREE_DISK_BYTES
    ) {
      throw new Error(
        mcodeUpdateInsufficientDiskSpaceMessage(
          availableBytes,
          NCODE_UPDATE_MIN_FREE_DISK_BYTES,
          checkPath,
        ),
      );
    }
  }

  private safeReadInstalledPackageVersion(): string | undefined {
    try {
      return this.dependencies.readInstalledPackageVersion();
    } catch {
      return undefined;
    }
  }

  private enrichGlobalPackageManagerFailure(
    plan: Extract<McodeUpdatePlan, { kind: 'package-manager' }>,
    versionBeforeUpdate: string | undefined,
    error: unknown,
  ): unknown {
    if (!versionBeforeUpdate) return error;
    const versionAfterFailure = this.safeReadInstalledPackageVersion();
    if (versionAfterFailure === versionBeforeUpdate) return error;
    let restoreCommand: string;
    try {
      restoreCommand = buildMcodePackageManagerCommand(
        plan.source,
        versionBeforeUpdate,
        this.platform,
        this.distribution,
      ).display;
    } catch {
      restoreCommand = buildMcodePackageManagerCommand(
        plan.source,
        plan.packageTag,
        this.platform,
        this.distribution,
      ).display;
    }
    return new Error(
      mcodeGlobalUpdateCorruptedInstallMessage({
        packageManager: packageManagerName(plan.source),
        reason: errorMessage(error),
        previousVersion: versionBeforeUpdate,
        ...(versionAfterFailure ? { observedVersion: versionAfterFailure } : {}),
        restoreCommand,
      }),
      { cause: error },
    );
  }
}

function readAvailableDiskSpaceBytes(targetPath: string): number | undefined {
  const existingPath = findExistingAncestorPath(targetPath);
  if (!existingPath) return undefined;
  try {
    const stats = statfsSync(existingPath);
    if (
      !Number.isFinite(stats.bavail) ||
      !Number.isFinite(stats.bsize) ||
      stats.bavail < 0 ||
      stats.bsize <= 0
    ) {
      return undefined;
    }
    return stats.bavail * stats.bsize;
  } catch {
    return undefined;
  }
}

function findExistingAncestorPath(targetPath: string): string | undefined {
  if (!targetPath) return undefined;
  let current = targetPath;
  for (;;) {
    if (existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current || (parent === '.' && current !== '.')) return undefined;
    current = parent;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function packageManagerName(source: McodePackageManagerInstallSource): string {
  if (source === 'npm-prefix') return 'npm';
  return source.replace('-global', '');
}
