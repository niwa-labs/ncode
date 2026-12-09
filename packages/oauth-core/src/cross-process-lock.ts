import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname } from 'node:path';

import lockfile from 'proper-lockfile';

import { prepareAuthDirectory } from './fs/owned-directory.js';
import { CredentialStorePermissionError } from './credential-store/types.js';
import { toPosixPermissionError } from './fs/permission-error.js';

const DEFAULT_STALE_MS = 90_000;
const DEFAULT_RETRIES = 120;
const MAX_HEARTBEAT_UPDATE_MS = 15_000;
const RETRY_INITIAL_DELAY_MS = 5;
const RETRY_FACTOR = 1.15;
const RETRY_MAX_DELAY_MS = 250;
const RETRY_JITTER_CAP_MS = 5;

const TRANSIENT_LOCK_ERROR_CODES: ReadonlySet<string> = new Set([
  'ELOCKED',
  'EBUSY',
  'EPERM',
  'EACCES',
  'EAGAIN',
  'ENOTEMPTY',
  'ENOENT',
  'EMFILE',
  'ENFILE',
]);

export interface CrossProcessAuthLockOptions {
  root?: string;
  staleMs?: number;
  retries?: number;
}

export interface CrossProcessAuthLockAcquireOptions {
  signal?: AbortSignal;
  /** Monotonic `performance.now()` deadline in milliseconds. */
  deadlineMs?: number;
}

export type TryWithLockResult<T> =
  | { readonly acquired: true; readonly value: T }
  | { readonly acquired: false };

export class AuthLockTimeoutError extends Error {
  readonly code = 'AUTH_LOCK_TIMEOUT';

  constructor(
    message = 'Timed out waiting for the OAuth cross-process lock.',
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'AuthLockTimeoutError';
  }
}

export class AuthLockAbortedError extends Error {
  readonly code = 'AUTH_LOCK_ABORTED';

  constructor(
    message = 'Aborted while waiting for the OAuth cross-process lock.',
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'AuthLockAbortedError';
  }
}

export class CrossProcessAuthLock {
  private readonly root?: string;
  private readonly staleMs: number;
  private readonly retries: number;
  private readonly updateMs: number;

  constructor(
    private readonly lockPath: string,
    options: CrossProcessAuthLockOptions = {},
  ) {
    this.root = options.root;
    this.staleMs = options.staleMs ?? DEFAULT_STALE_MS;
    this.retries = options.retries ?? DEFAULT_RETRIES;
    this.updateMs = Math.max(1, Math.min(MAX_HEARTBEAT_UPDATE_MS, Math.floor(this.staleMs / 2)));
  }

  async withLock<T>(
    operation: () => Promise<T>,
    options: CrossProcessAuthLockAcquireOptions = {},
  ): Promise<T> {
    this.assertNotCancelledOrExpired(options);
    await this.ensureLockFile();
    this.assertNotCancelledOrExpired(options);

    let compromise: Error | undefined;
    const release = await this.acquireReleaseHandle({
      ...options,
      maxAttempts: this.retries + 1,
      onCompromised: (error) => {
        compromise ??= error;
      },
    });
    try {
      return await operation();
    } finally {
      try {
        await release();
      } catch (error) {
        if (!compromise) throw error;
      }
      if (compromise) throw compromise;
    }
  }

  /**
   * Non-blocking lock acquisition: returns `{ acquired: false }` immediately
   * if another caller currently holds the lock, without waiting or retrying.
   */
  async tryWithLock<T>(operation: () => Promise<T>): Promise<TryWithLockResult<T>> {
    await this.ensureLockFile();
    let compromise: Error | undefined;
    let release: () => Promise<void>;
    try {
      release = await lockfile.lock(this.lockPath, {
        realpath: false,
        stale: this.staleMs,
        update: this.updateMs,
        retries: 0,
        onCompromised: (error) => {
          compromise ??= error;
        },
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ELOCKED' || code === 'EBUSY') {
        return { acquired: false };
      }
      throw error;
    }
    try {
      const value = await operation();
      return { acquired: true, value };
    } finally {
      try {
        await release();
      } catch (error) {
        if (!compromise) throw error;
      }
      if (compromise) throw compromise;
    }
  }

  private async ensureLockFile(): Promise<void> {
    // The lock directory is the auth home or a namespace under it. Report a denied
    // mkdir or chmod as a credential permission problem, so Desktop explains it and
    // offers Reset sign-in instead of a generic sign-in error.
    await prepareAuthDirectory(dirname(this.lockPath), { root: this.root, create: true }).catch(
      (error: unknown) => {
        throw toPosixPermissionError(error);
      },
    );
    const flags =
      process.platform === 'win32'
        ? 'a'
        : constants.O_APPEND |
          constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_NOFOLLOW |
          constants.O_NONBLOCK;
    const handle = await open(this.lockPath, flags, 0o600).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
        throw new CredentialStorePermissionError({ cause: error });
      }
      throw toPosixPermissionError(error);
    });
    await handle.close();
  }

  private assertNotCancelledOrExpired(options: CrossProcessAuthLockAcquireOptions): void {
    if (options.signal?.aborted) {
      throw new AuthLockAbortedError(undefined, { cause: options.signal.reason });
    }
    if (options.deadlineMs !== undefined && performance.now() >= options.deadlineMs) {
      throw new AuthLockTimeoutError();
    }
  }

  private async acquireReleaseHandle(options: {
    signal?: AbortSignal;
    deadlineMs?: number;
    maxAttempts: number;
    onCompromised: (error: Error) => void;
  }): Promise<() => Promise<void>> {
    for (let attempt = 0; attempt < options.maxAttempts; attempt += 1) {
      this.assertNotCancelledOrExpired(options);
      try {
        return await lockfile.lock(this.lockPath, {
          realpath: false,
          stale: this.staleMs,
          update: this.updateMs,
          retries: 0,
          onCompromised: options.onCompromised,
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        const retryable = code !== undefined && TRANSIENT_LOCK_ERROR_CODES.has(code);
        const lastAttempt = attempt >= options.maxAttempts - 1;
        if (!retryable || lastAttempt) {
          if (options.deadlineMs !== undefined && performance.now() >= options.deadlineMs) {
            throw new AuthLockTimeoutError(undefined, { cause: error });
          }
          throw error;
        }
        if (code === 'ENOENT') {
          await this.ensureLockFile();
        }
        const baseDelay = Math.min(
          RETRY_MAX_DELAY_MS,
          Math.round(RETRY_INITIAL_DELAY_MS * RETRY_FACTOR ** attempt),
        );
        const jitter = Math.floor(Math.random() * (RETRY_JITTER_CAP_MS + 1));
        let delayMs = baseDelay + jitter;
        if (options.deadlineMs !== undefined) {
          const remaining = options.deadlineMs - performance.now();
          if (remaining <= 0) {
            throw new AuthLockTimeoutError(undefined, { cause: error });
          }
          delayMs = Math.min(delayMs, remaining);
        }
        await waitWithAbort(delayMs, options.signal);
      }
    }
    throw new AuthLockTimeoutError();
  }
}

export { CrossProcessAuthLock as FileLock };

async function waitWithAbort(durationMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new AuthLockAbortedError(undefined, { cause: signal.reason });
  }
  if (durationMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AuthLockAbortedError(undefined, { cause: signal?.reason }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, durationMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
