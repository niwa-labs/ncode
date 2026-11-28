import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

import lockfile from 'proper-lockfile';

import { ensurePrivateDirectory } from './fs/atomic-write.js';
import { dirname } from 'node:path';
import { CredentialStorePermissionError, toStoreError } from './credential-store/types.js';

export interface CrossProcessAuthLockOptions {
  /** Directory the chain down to the lock file is checked from. */
  root: string;
  staleMs?: number;
  retries?: number;
}

export class CrossProcessAuthLock {
  private readonly staleMs: number;
  private readonly retries: number;

  constructor(
    private readonly lockPath: string,
    private readonly options: CrossProcessAuthLockOptions,
  ) {
    this.staleMs = options.staleMs ?? 30_000;
    this.retries = options.retries ?? 120;
  }

  async withLock<T>(operation: () => Promise<T>): Promise<T> {
    try {
      await ensurePrivateDirectory(dirname(this.lockPath), {
        root: this.options.root,
        create: true,
      });
    } catch (error) {
      throw toStoreError(error);
    }
    const flags =
      process.platform === 'win32'
        ? 'a'
        : constants.O_APPEND |
          constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_NOFOLLOW |
          constants.O_NONBLOCK;
    const handle = await open(this.lockPath, flags, 0o600).catch((error: unknown) => {
      throw (error as NodeJS.ErrnoException).code === 'ELOOP'
        ? new CredentialStorePermissionError({ cause: error })
        : toStoreError(error);
    });
    await handle.close();
    let compromise: Error | undefined;
    const release = await lockfile.lock(this.lockPath, {
      realpath: false,
      stale: this.staleMs,
      retries: {
        retries: this.retries,
        factor: 1.15,
        minTimeout: 5,
        maxTimeout: 250,
      },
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
}
