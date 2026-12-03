import type { StorageRetentionConfig } from '@mavis/config';
import type { GlobalEvent } from '@mavis/shared/global-events';

import type { AppDb } from './infra/db/client.js';
import {
  createSqliteBackupPreviewer,
  createSqliteBackupsRetentionPolicy,
  type DatabaseBackupPreviewResult,
} from './infra/db/backup.js';
import { EventBus, type EventBusClient } from './infra/event-bus/index.js';
import { createForkWorktreeAdapter } from './infra/git/fork-worktree-adapter.js';
import {
  createProcessLocalRuntimeOwnerIdentity,
  createRuntimeOwnerIdentity,
  type RuntimeOwnerIdentity,
} from './infra/runtime-owner/index.js';
import { Scheduler, type SchedulerClient, type SchedulerOptions } from './infra/scheduler/index.js';
import {
  createLogRetentionPolicy,
  createStorageRetentionRunner,
  type StorageRetentionPolicy,
  type StorageRetentionPolicyReport,
  type StorageRetentionRunner,
  type StorageRetentionRunnerOptions,
} from './infra/storage-retention/index.js';

interface BackgroundRuntimeClients {
  /** Scheduler is an Electron-owned capability; embedded CLI keeps only the event bus. */
  readonly scheduler?: SchedulerClient;
  readonly eventBus: EventBusClient<GlobalEvent>;
  readonly runtimeOwnerIdentity: RuntimeOwnerIdentity;
  readonly forkWorktree: ReturnType<typeof createForkWorktreeAdapter>;
}

export interface StorageSmartCleanupPort {
  preview(): Promise<DatabaseBackupPreviewResult>;
  run(
    signal?: AbortSignal,
    protectedSessionIds?: readonly string[],
  ): Promise<readonly StorageRetentionPolicyReport[]>;
}

export interface CreateBackgroundRuntimeOptions {
  readonly db: AppDb;
  /** Production hosts persist an exact cross-process Runtime instance lease here. */
  readonly dataDir?: string;
  readonly logger?: {
    info(fields: Record<string, unknown>, message: string): void;
    warn(fields: Record<string, unknown>, message: string): void;
  };
  readonly metrics?: SchedulerOptions['metrics'];
  readonly nowMs?: () => number;
  readonly restorePersistedJobExecution?: boolean;
  /** Disable Electron-only scheduled work for embedded command-line owners. */
  readonly enableScheduler?: boolean;
  /** Returns false when `smartCleanup.enabled === false` to skip automatic startup retention. */
  readonly isStorageCleanupEnabled?: () => boolean;
  /** Live reader for `storageRetention` per-policy age overrides. */
  readonly readStorageRetentionSettings?: () => StorageRetentionConfig | undefined;
  /** Post-pass SQLite incremental free-page reclaim hook. */
  readonly reclaimDatabaseSpace?: StorageRetentionRunnerOptions['reclaimSpace'];
  /** Backup filename created in this startup run that must not be expired immediately. */
  readonly backupToKeep?: string;
}

export interface BackgroundRuntime {
  /** Lifecycle-free capabilities borrowed by business services. */
  readonly clients: BackgroundRuntimeClients;
  /** Starts all shared background infrastructure after services register handlers. */
  start(): Promise<void>;
  /** Registers a bounded best-effort task before post-ready maintenance starts. */
  registerMaintenance(name: string, task: () => Promise<unknown>): void;
  /** Registers a storage retention policy before post-ready maintenance starts. */
  registerRetentionPolicy(policy: StorageRetentionPolicy): void;
  /** Starts registered retention only after the product Runtime is ready. */
  startMaintenance(): void;
  /** Manual storage cleanup surface (preview + on-demand run), present when `dataDir` is set. */
  readonly storageSmartCleanup?: StorageSmartCleanupPort;
  /** Stops new background triggers before business services drain their accepted work. */
  stop(): Promise<void>;
  /** Releases every owned infrastructure resource after business services drain. */
  close(): Promise<void>;
}

export async function createBackgroundRuntime(
  options: CreateBackgroundRuntimeOptions,
): Promise<BackgroundRuntime> {
  const runtimeOwnerIdentity = options.dataDir
    ? await createRuntimeOwnerIdentity({ dataDir: options.dataDir })
    : createProcessLocalRuntimeOwnerIdentity();
  let scheduler: Scheduler | undefined;
  let eventBus: EventBus<GlobalEvent>;
  let forkWorktree: ReturnType<typeof createForkWorktreeAdapter>;
  try {
    scheduler =
      options.enableScheduler === false
        ? undefined
        : new Scheduler({
            db: options.db,
            ...(options.metrics ? { metrics: options.metrics } : {}),
            ...(options.nowMs ? { nowMs: options.nowMs } : {}),
          });
    eventBus = new EventBus<GlobalEvent>();
    forkWorktree = createForkWorktreeAdapter({});
  } catch (error) {
    await runtimeOwnerIdentity.close();
    throw error;
  }
  let startPromise: Promise<void> | undefined;
  let maintenancePromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;
  const maintenanceTasks: Array<{ readonly name: string; readonly run: () => Promise<unknown> }> =
    [];
  const storageRetention = createStorageRetentionRegistry(options);
  const maintenanceAbort = new AbortController();

  const close = (): Promise<void> => {
    closePromise ??= closeBackgroundInfrastructure();
    return closePromise;
  };
  const stop = (): Promise<void> => {
    stopPromise ??= stopBackgroundInfrastructure();
    return stopPromise;
  };
  const start = (): Promise<void> => {
    startPromise ??= startInfrastructure();
    return startPromise;
  };
  const registerMaintenance = (name: string, task: () => Promise<unknown>): void => {
    if (maintenancePromise) throw new Error('Background maintenance already started');
    maintenanceTasks.push({ name, run: task });
  };
  const registerRetentionPolicy = (policy: StorageRetentionPolicy): void => {
    if (maintenancePromise) throw new Error('Background maintenance already started');
    storageRetention.register(policy);
  };
  const startMaintenance = (): void => {
    maintenancePromise ??= runDeferredMaintenance();
  };

  async function runDeferredMaintenance(): Promise<void> {
    await deferMaintenance();
    await runMaintenanceTasks();
  }

  async function runMaintenanceTasks(): Promise<void> {
    const cleanupDisabled = options.isStorageCleanupEnabled?.() === false;
    const tasks = [...maintenanceTasks];
    if (cleanupDisabled) {
      options.logger?.info(
        { maintenance: ['storage-retention'] },
        'local-runtime-v2 storage retention skipped: smart cleanup is off',
      );
    } else {
      tasks.push({
        name: 'storage-retention',
        run: () => storageRetention.run(maintenanceAbort.signal),
      });
    }
    await Promise.all(
      tasks.map(async ({ name, run }) => {
        try {
          await run();
        } catch (error) {
          options.logger?.warn(
            { error, maintenance: name },
            'local-runtime-v2 background maintenance failed',
          );
        }
      }),
    );
  }

  async function stopBackgroundInfrastructure(): Promise<void> {
    maintenanceAbort.abort();
    try {
      if (scheduler) scheduler.stop();
    } finally {
      eventBus.close();
      await maintenancePromise;
      await storageRetention.drain();
    }
  }

  async function closeBackgroundInfrastructure(): Promise<void> {
    let firstError: unknown;
    try {
      await stop();
    } catch (error) {
      firstError = error;
    }
    try {
      await maintenancePromise;
    } catch (error) {
      firstError ??= error;
    }
    try {
      await runtimeOwnerIdentity.close();
    } catch (error) {
      firstError ??= error;
    }
    if (firstError !== undefined) throw firstError;
  }

  async function startInfrastructure(): Promise<void> {
    try {
      if (scheduler) {
        scheduler.start({
          restorePersistedJobExecution: options.restorePersistedJobExecution !== false,
        });
      }
    } catch (error) {
      try {
        await close();
      } catch {
        // Startup cleanup is best effort; the Scheduler failure remains primary.
      }
      throw error;
    }
  }

  const storageSmartCleanup = createStorageSmartCleanupPort(
    options,
    storageRetention,
    maintenanceAbort.signal,
  );

  return {
    clients: {
      ...(scheduler ? { scheduler } : {}),
      eventBus,
      runtimeOwnerIdentity,
      forkWorktree,
    },
    start,
    registerMaintenance,
    registerRetentionPolicy,
    startMaintenance,
    ...(storageSmartCleanup ? { storageSmartCleanup } : {}),
    stop,
    close,
  };
}

function createStorageRetentionRegistry(options: CreateBackgroundRuntimeOptions) {
  const registry = createStorageRetentionRunner({
    ...(options.readStorageRetentionSettings
      ? { readSettings: options.readStorageRetentionSettings }
      : {}),
    ...(options.reclaimDatabaseSpace ? { reclaimSpace: options.reclaimDatabaseSpace } : {}),
    ...(options.metrics ? { metrics: options.metrics } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
  });
  if (options.dataDir) {
    registry.register(createLogRetentionPolicy(options.dataDir));
    registry.register(
      createSqliteBackupsRetentionPolicy({
        dataDir: options.dataDir,
        ...(options.backupToKeep ? { backupToKeep: options.backupToKeep } : {}),
        ...(options.logger ? { logger: options.logger } : {}),
      }),
    );
  }
  return registry;
}

function createStorageSmartCleanupPort(
  options: CreateBackgroundRuntimeOptions,
  registry: StorageRetentionRunner,
  shutdownSignal: AbortSignal,
): StorageSmartCleanupPort | undefined {
  if (!options.dataDir) return undefined;
  const previewer = createSqliteBackupPreviewer({
    dataDir: options.dataDir,
    ...(options.backupToKeep ? { backupToKeep: options.backupToKeep } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
  });
  return {
    preview: () => previewer.preview(),
    run: (signal, protectedSessionIds) =>
      registry.run(
        signal ? AbortSignal.any([shutdownSignal, signal]) : shutdownSignal,
        'manual',
        protectedSessionIds,
      ),
  };
}

function deferMaintenance(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
