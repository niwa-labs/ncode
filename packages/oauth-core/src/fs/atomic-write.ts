import { constants, type Stats } from 'node:fs';
import { chmod, lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CredentialStorePermissionError, toStoreError } from '../credential-store/types.js';
import { recordAuthWriteRetry } from '../diagnostics.js';

const PRIVATE_DIRECTORY_MODE = 0o700;

export interface EnsurePrivateDirectoryOptions {
  /** Directory the chain is walked from; `directory` must be it or lie below it. */
  root: string;
  /** Create the directories of the chain that do not exist yet. */
  create?: boolean;
}

/**
 * Checks every directory from `root` down to `directory`. A mode other than
 * 0700 is repaired in place; only what cannot be repaired safely is refused.
 * Returns false when a directory of the chain is missing and `create` is unset.
 */
export async function ensurePrivateDirectory(
  directory: string,
  { root, create = false }: EnsurePrivateDirectoryOptions,
): Promise<boolean> {
  let current = resolve(root);
  const nested = relative(current, resolve(directory));
  if (nested === '..' || nested.startsWith(`..${sep}`) || isAbsolute(nested)) {
    throw new CredentialStorePermissionError();
  }
  for (const segment of ['', ...(nested ? nested.split(sep) : [])]) {
    current = join(current, segment);
    let stats = await lstatOrNull(current);
    if (!stats) {
      if (!create) return false;
      try {
        await mkdir(current, { recursive: segment === '', mode: PRIVATE_DIRECTORY_MODE });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      stats = await lstat(current);
    }
    if (!stats.isDirectory()) throw new CredentialStorePermissionError();
    if (process.platform === 'win32') continue;
    if (stats.uid !== process.getuid?.()) throw new CredentialStorePermissionError();
    if ((stats.mode & 0o777) !== PRIVATE_DIRECTORY_MODE) await repairDirectoryMode(current, stats);
  }
  return true;
}

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw toStoreError(error);
  }
}

async function repairDirectoryMode(path: string, stats: Stats): Promise<void> {
  try {
    if ((stats.mode & 0o400) === 0) {
      // Unreadable, so it cannot be opened to be identified: chmod by path.
      await chmod(path, PRIVATE_DIRECTORY_MODE);
    } else {
      const handle = await open(
        path,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        const opened = await handle.stat();
        if (opened.uid !== stats.uid || opened.dev !== stats.dev || opened.ino !== stats.ino) {
          throw new CredentialStorePermissionError();
        }
        await handle.chmod(PRIVATE_DIRECTORY_MODE);
      } finally {
        await handle.close();
      }
    }
    // The same directory, and nothing looser than intended, has to be left behind.
    const repaired = await lstat(path);
    if (
      !repaired.isDirectory() ||
      repaired.dev !== stats.dev ||
      repaired.ino !== stats.ino ||
      (repaired.mode & 0o777) !== PRIVATE_DIRECTORY_MODE ||
      repaired.uid !== stats.uid
    ) {
      throw new CredentialStorePermissionError();
    }
  } catch (error) {
    throw error instanceof CredentialStorePermissionError
      ? error
      : new CredentialStorePermissionError({ cause: error });
  }
}

export async function atomicWritePrivateFile(
  path: string,
  content: string,
  root: string,
): Promise<void> {
  await ensurePrivateDirectory(dirname(path), { root, create: true });
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(temporaryPath, 'wx', 0o600);

  try {
    try {
      await handle.writeFile(content, { encoding: 'utf8' });
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (process.platform !== 'win32') await chmod(temporaryPath, 0o600);
    // Windows readers/security scanners may temporarily deny replacement. Retry
    // the same closed, synced file; never unlink/truncate the committed target.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temporaryPath, path);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt >= 3 || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) throw error;
        recordAuthWriteRetry(error, attempt + 1);
        await delay(40 * 2 ** attempt);
      }
    }
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}
