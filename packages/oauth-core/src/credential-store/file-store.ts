import { constants, type Stats } from 'node:fs';
import { open, readFile, type FileHandle, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { atomicWritePrivateFile, ensurePrivateDirectory } from '../fs/atomic-write.js';
import {
  type CredentialKey,
  CredentialRecordCorruptError,
  type CredentialStore,
  CredentialStorePermissionError,
  parseStoredCredential,
  type StoredCredential,
  toStoreError,
} from './types.js';

const FILE_SCHEMA_VERSION = 1;
const PRIVATE_FILE_MODE = 0o600;
const OWNER_READ_MODE = 0o400;
const FORBIDDEN_FILE_WRITE_MODE = 0o022;
const PRIVATE_FILE_OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

interface CredentialFilePayload {
  schemaVersion: 1;
  records: Record<string, StoredCredential>;
}

export interface FileStoreOptions {
  authHome: string;
  /** Directory the chain down to `authHome` is checked from. */
  root: string;
}

function recordKey(key: CredentialKey): string {
  return `${key.service}\0${key.account}`;
}

function parsePayload(value: unknown): CredentialFilePayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CredentialRecordCorruptError();
  }
  const payload = value as Record<string, unknown>;
  if (
    payload.schemaVersion !== FILE_SCHEMA_VERSION ||
    typeof payload.records !== 'object' ||
    payload.records === null ||
    Array.isArray(payload.records)
  ) {
    throw new CredentialRecordCorruptError();
  }
  const records = Object.fromEntries(
    Object.entries(payload.records).map(([key, credential]) => [
      key,
      parseStoredCredential(credential),
    ]),
  );
  return { schemaVersion: FILE_SCHEMA_VERSION, records };
}

function isPrivate(mode: number, required: number): boolean {
  return (mode & 0o077) === 0 && (mode & required) === required;
}

async function repairFileMode(
  stats: Stats,
  handle: FileHandle,
  modes: { required: number; repaired: number },
): Promise<void> {
  if (isPrivate(stats.mode, modes.required)) return;
  try {
    await handle.chmod(modes.repaired);
  } catch (error) {
    throw new CredentialStorePermissionError({ cause: error });
  }
  if (!isPrivate((await handle.stat()).mode, modes.required)) {
    throw new CredentialStorePermissionError();
  }
}

export class FileStore implements CredentialStore {
  readonly kind = 'file' as const;

  private readonly authHome: string;
  private readonly path: string;
  private readonly root: string;

  constructor(options: FileStoreOptions) {
    this.authHome = options.authHome;
    this.path = join(options.authHome, 'auth.json');
    this.root = options.root;
  }

  async get(key: CredentialKey): Promise<StoredCredential | null> {
    const payload = await this.readPayload();
    return payload.records[recordKey(key)] ?? null;
  }

  async put(key: CredentialKey, credential: StoredCredential): Promise<void> {
    const payload = await this.readPayload();
    payload.records[recordKey(key)] = parseStoredCredential(credential);
    await this.writePayload(payload);
  }

  async delete(key: CredentialKey): Promise<void> {
    const payload = await this.readPayload();
    delete payload.records[recordKey(key)];
    await this.writePayload(payload);
  }

  async clear(): Promise<void> {
    if (!(await ensurePrivateDirectory(this.authHome, { root: this.root }))) return;
    try {
      await unlink(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw toStoreError(error);
    }
  }

  async healthCheck(): Promise<void> {
    await ensurePrivateDirectory(this.authHome, { root: this.root, create: true });
    if (process.platform !== 'win32') {
      await (await this.openPrivateFile())?.close();
    }
  }

  private async readPayload(): Promise<CredentialFilePayload> {
    let raw: string | null;
    try {
      raw = await this.readPrivateFile();
    } catch (error) {
      throw toStoreError(error);
    }
    if (raw === null) return { schemaVersion: FILE_SCHEMA_VERSION, records: {} };

    try {
      return parsePayload(JSON.parse(raw));
    } catch (error) {
      if (error instanceof CredentialRecordCorruptError) throw error;
      throw new CredentialRecordCorruptError();
    }
  }

  private async readPrivateFile(): Promise<string | null> {
    if (!(await ensurePrivateDirectory(this.authHome, { root: this.root }))) return null;
    if (process.platform === 'win32') {
      try {
        return await readFile(this.path, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    }
    const handle = await this.openPrivateFile();
    if (!handle) return null;
    try {
      return await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  }

  /**
   * Opens auth.json without following a link, refuses what must not be read
   * (another owner, a non-regular file, group or other write access) and
   * repairs a looser mode than 0600 on the open handle.
   */
  private async openPrivateFile(): Promise<FileHandle | null> {
    let handle: FileHandle;
    try {
      handle = await open(this.path, PRIVATE_FILE_OPEN_FLAGS);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      throw code === 'ELOOP'
        ? new CredentialStorePermissionError({ cause: error })
        : toStoreError(error);
    }
    try {
      const stats = await handle.stat();
      if (
        !stats.isFile() ||
        stats.uid !== process.getuid?.() ||
        (stats.mode & FORBIDDEN_FILE_WRITE_MODE) !== 0
      ) {
        throw new CredentialStorePermissionError();
      }
      // A file with other names cannot be repaired for all of them.
      if (stats.nlink > 1 && !isPrivate(stats.mode, OWNER_READ_MODE)) {
        throw new CredentialStorePermissionError();
      }
      await repairFileMode(stats, handle, {
        required: OWNER_READ_MODE,
        repaired: PRIVATE_FILE_MODE,
      });
      return handle;
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw toStoreError(error);
    }
  }

  private async writePayload(payload: CredentialFilePayload): Promise<void> {
    const validated = parsePayload(payload);
    await atomicWritePrivateFile(this.path, `${JSON.stringify(validated, null, 2)}\n`, this.root);
  }
}
