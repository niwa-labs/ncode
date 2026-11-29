import { chmod, mkdir, open, readdir, readFile, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';
import {
  McpRefreshLockBusyError,
  type McpOAuthServerStore,
  type McpOAuthState,
} from '@mavis/mcp/oauth';
import { replaceFileAtomically } from '../../../infra/file/jsonl.js';

const CREDENTIAL_KEY_PATTERN = /^[0-9a-f]{64}$/u;
const CLIENT_SECRETS_FILE = 'client-secrets.json';
const DEFAULT_REAP_MAX_AGE_MS = 36 * 3_600_000; // 36 hours (129_600_000 ms)

const REFRESH_LOCK_OPTIONS = {
  realpath: false,
  stale: 15_000,
  retries: {
    retries: 300,
    factor: 1,
    minTimeout: 50,
    maxTimeout: 50,
  },
} as const;

export interface StoredMcpOAuthRecord {
  readonly version: 1;
  readonly credentialKey: string;
  readonly updatedAtMs: number;
  readonly lastUsedAtMs: number;
  readonly needsReauth?: boolean;
  readonly reauthReason?: string;
  readonly missingScopes?: readonly string[];
  readonly state: McpOAuthState;
}

interface ClientSecretsDocument {
  secrets: Record<string, string>;
}

export interface McpOAuthFileStoreOptions {
  readonly nowMs?: () => number;
  readonly lockOptions?: Parameters<typeof lockfile.lock>[1];
}

export class McpOAuthFileStore {
  private readonly dirPath: string;
  private readonly nowMs: () => number;
  private readonly lockOptions: Parameters<typeof lockfile.lock>[1];

  constructor(dataDir: string, options: McpOAuthFileStoreOptions = {}) {
    this.dirPath = join(dataDir, 'mcp-oauth');
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.lockOptions = options.lockOptions ?? REFRESH_LOCK_OPTIONS;
  }

  get directoryPath(): string {
    return this.dirPath;
  }

  private assertValidCredentialKey(key: string): void {
    if (!CREDENTIAL_KEY_PATTERN.test(key)) {
      throw new Error(`Invalid MCP OAuth credential key: ${key}`);
    }
  }

  private recordPath(key: string): string {
    this.assertValidCredentialKey(key);
    return join(this.dirPath, `${key}.json`);
  }

  private lockTargetPath(key: string): string {
    this.assertValidCredentialKey(key);
    return join(this.dirPath, `${key}.locktarget`);
  }

  private clientSecretsPath(): string {
    return join(this.dirPath, CLIENT_SECRETS_FILE);
  }

  private async ensureDirectory(): Promise<void> {
    await mkdir(this.dirPath, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      await chmod(this.dirPath, 0o700).catch(() => undefined);
    }
  }

  async readRecord(credentialKey: string): Promise<StoredMcpOAuthRecord | undefined> {
    const filePath = this.recordPath(credentialKey);
    try {
      const raw = await readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
      const record = parsed as Partial<StoredMcpOAuthRecord>;
      if (record.version !== 1 || !record.state || typeof record.state !== 'object') {
        return undefined;
      }
      return record as StoredMcpOAuthRecord;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      return undefined;
    }
  }

  async writeRecord(
    credentialKey: string,
    state: McpOAuthState,
    extra: {
      readonly needsReauth?: boolean;
      readonly reauthReason?: string;
      readonly missingScopes?: readonly string[];
      readonly preserveLastUsed?: boolean;
    } = {},
  ): Promise<StoredMcpOAuthRecord> {
    await this.ensureDirectory();
    const now = this.nowMs();
    const existing = extra.preserveLastUsed ? await this.readRecord(credentialKey) : undefined;
    const record: StoredMcpOAuthRecord = {
      version: 1,
      credentialKey,
      updatedAtMs: now,
      lastUsedAtMs: existing?.lastUsedAtMs ?? now,
      ...(extra.needsReauth ? { needsReauth: true } : {}),
      ...(extra.needsReauth && extra.reauthReason ? { reauthReason: extra.reauthReason } : {}),
      ...(extra.needsReauth && extra.missingScopes && extra.missingScopes.length > 0
        ? { missingScopes: [...extra.missingScopes] }
        : {}),
      state,
    };
    const filePath = this.recordPath(credentialKey);
    await replaceFileAtomically(filePath, `${JSON.stringify(record, null, 2)}\n`);
    if (process.platform !== 'win32') {
      await chmod(filePath, 0o600).catch(() => undefined);
    }
    return record;
  }

  async markNeedsReauth(
    credentialKey: string,
    reason?: string,
    missingScopes?: readonly string[],
  ): Promise<void> {
    const existing = await this.readRecord(credentialKey);
    if (!existing) return;
    await this.writeRecord(credentialKey, existing.state, {
      needsReauth: true,
      reauthReason: reason,
      missingScopes,
      preserveLastUsed: true,
    });
  }

  async touchLastUsed(credentialKey: string): Promise<void> {
    const existing = await this.readRecord(credentialKey);
    if (!existing) return;
    const now = this.nowMs();
    if (now - existing.lastUsedAtMs < 60_000) return;
    await this.writeRecord(credentialKey, existing.state, {
      needsReauth: existing.needsReauth,
      reauthReason: existing.reauthReason,
      missingScopes: existing.missingScopes,
    });
  }

  async deleteRecord(credentialKey: string): Promise<void> {
    const filePath = this.recordPath(credentialKey);
    await unlink(filePath).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
    const lockTarget = this.lockTargetPath(credentialKey);
    await unlink(lockTarget).catch(() => undefined);
  }

  /**
   * Create a `pi-mcp/oauth` `McpOAuthServerStore` scoped to one `credentialKey`.
   */
  forCredentialKey(credentialKey: string): McpOAuthServerStore {
    this.assertValidCredentialKey(credentialKey);
    return {
      load: async (): Promise<McpOAuthState | undefined> => {
        const record = await this.readRecord(credentialKey);
        return record?.state;
      },
      save: async (state: McpOAuthState): Promise<void> => {
        await this.writeRecord(credentialKey, state);
      },
      withRefreshLock: async <T>(fn: () => Promise<T>): Promise<T> => {
        await this.ensureDirectory();
        const lockTarget = this.lockTargetPath(credentialKey);
        // proper-lockfile requires the lock target file to exist.
        const handle = await open(lockTarget, 'a', 0o600);
        await handle.close();
        let release: (() => Promise<void>) | undefined;
        try {
          release = await lockfile.lock(lockTarget, this.lockOptions);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code === 'ELOCKED' || code === 'EEXIST') {
            throw new McpRefreshLockBusyError();
          }
          throw error;
        }
        try {
          return await fn();
        } finally {
          await release().catch(() => undefined);
        }
      },
    };
  }

  private async readClientSecretsDoc(): Promise<ClientSecretsDocument> {
    try {
      const raw = await readFile(this.clientSecretsPath(), 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        'secrets' in parsed &&
        parsed.secrets &&
        typeof parsed.secrets === 'object' &&
        !Array.isArray(parsed.secrets)
      ) {
        const entries = Object.entries(parsed.secrets as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        );
        return { secrets: Object.fromEntries(entries) };
      }
      return { secrets: {} };
    } catch {
      return { secrets: {} };
    }
  }

  private async writeClientSecretsDoc(doc: ClientSecretsDocument): Promise<void> {
    await this.ensureDirectory();
    const filePath = this.clientSecretsPath();
    await replaceFileAtomically(filePath, `${JSON.stringify(doc, null, 2)}\n`);
    if (process.platform !== 'win32') {
      await chmod(filePath, 0o600).catch(() => undefined);
    }
  }

  async getUserClientSecret(serverName: string): Promise<string | undefined> {
    const doc = await this.readClientSecretsDoc();
    return Object.hasOwn(doc.secrets, serverName) ? doc.secrets[serverName] : undefined;
  }

  async hasUserClientSecret(serverName: string): Promise<boolean> {
    return (await this.getUserClientSecret(serverName)) !== undefined;
  }

  async setUserClientSecret(serverName: string, secret: string | null | undefined): Promise<void> {
    const doc = await this.readClientSecretsDoc();
    if (secret === null || secret === undefined || secret === '') {
      if (!Object.hasOwn(doc.secrets, serverName)) return;
      delete doc.secrets[serverName];
    } else {
      doc.secrets[serverName] = secret;
    }
    await this.writeClientSecretsDoc(doc);
  }

  async deleteUserClientSecret(serverName: string): Promise<void> {
    await this.setUserClientSecret(serverName, null);
  }

  /**
   * Reap unused OAuth credential records older than `maxAgeMs` (default 36 hours).
   * Never deletes `client-secrets.json`.
   */
  async reapUnused(maxAgeMs = DEFAULT_REAP_MAX_AGE_MS): Promise<number> {
    let entries: string[];
    try {
      entries = await readdir(this.dirPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw error;
    }
    const cutoff = this.nowMs() - maxAgeMs;
    let reaped = 0;
    for (const entry of entries) {
      if (!entry.endsWith('.json') || entry === CLIENT_SECRETS_FILE) continue;
      const key = entry.slice(0, -'.json'.length);
      if (!CREDENTIAL_KEY_PATTERN.test(key)) continue;
      const filePath = join(this.dirPath, entry);
      try {
        const record = await this.readRecord(key);
        let lastUsed = record?.lastUsedAtMs ?? record?.updatedAtMs;
        if (lastUsed === undefined) {
          const fileStat = await stat(filePath);
          lastUsed = fileStat.mtimeMs;
        }
        if (lastUsed <= cutoff) {
          await this.deleteRecord(key);
          reaped += 1;
        }
      } catch {
        // Best-effort cleanup.
      }
    }
    return reaped;
  }
}
