import { randomBytes } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { prepareAuthDirectory } from './owned-directory.js';
import { recordAuthWriteRetry } from '../diagnostics.js';

export const ATOMIC_RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400, 800, 1_100] as const;
const TRANSIENT_RENAME_ERROR_CODES: ReadonlySet<string> = new Set(['EPERM', 'EACCES', 'EBUSY']);

export interface AtomicWriteDeps {
  openImpl?: typeof open;
  renameImpl?: typeof rename;
  unlinkImpl?: typeof unlink;
  delayImpl?: (ms: number) => Promise<void>;
}

export async function atomicWritePrivateFile(
  path: string,
  content: string,
  root?: string,
  deps: AtomicWriteDeps = {},
): Promise<void> {
  const openFn = deps.openImpl ?? open;
  const renameFn = deps.renameImpl ?? rename;
  const unlinkFn = deps.unlinkImpl ?? unlink;
  const delayFn = deps.delayImpl ?? ((ms: number) => delay(ms));

  const dir = dirname(path);
  await prepareAuthDirectory(dir, { root, create: true });

  const makeTempPath = () => `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  let temporaryPath = makeTempPath();
  let handle;
  try {
    handle = await openFn(temporaryPath, 'wx', 0o600);
  } catch (error) {
    // A concurrent cleanup may remove the parent directory between
    // prepareAuthDirectory and open(); recreate once on ENOENT.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      await prepareAuthDirectory(dir, { root, create: true });
      temporaryPath = makeTempPath();
      handle = await openFn(temporaryPath, 'wx', 0o600);
    } else {
      throw error;
    }
  }

  try {
    try {
      await handle.writeFile(content, { encoding: 'utf8' });
      if (process.platform !== 'win32') await handle.chmod(0o600);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Windows readers/security scanners may temporarily deny replacement. Retry
    // the same closed, synced file with bounded backoff; never unlink/truncate
    // the committed target.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await renameFn(temporaryPath, path);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' && attempt === 0) {
          await prepareAuthDirectory(dir, { root, create: true });
          recordAuthWriteRetry(error, attempt + 1);
          continue;
        }
        const retryDelayMs = ATOMIC_RENAME_RETRY_DELAYS_MS[attempt];
        if (
          retryDelayMs === undefined ||
          code === undefined ||
          !TRANSIENT_RENAME_ERROR_CODES.has(code)
        ) {
          throw error;
        }
        recordAuthWriteRetry(error, attempt + 1);
        await delayFn(retryDelayMs);
      }
    }
  } catch (error) {
    await unlinkFn(temporaryPath).catch(() => undefined);
    throw error;
  }
}
