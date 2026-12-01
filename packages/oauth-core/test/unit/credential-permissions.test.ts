import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CrossProcessAuthLock } from '../../src/cross-process-lock.js';
import { FileStore } from '../../src/credential-store/file-store.js';
import {
  CredentialStorePermissionError,
  type StoredCredential,
} from '../../src/credential-store/types.js';
import { prepareAuthDirectory } from '../../src/fs/owned-directory.js';
import { createAuthNamespace, type AuthNamespace } from '../../src/namespace.js';
import { AuthStateStore } from '../../src/state-store.js';
import { createLocalAuthFixture } from '../helpers/local-auth.js';

const KEY = { service: 'com.example.oauth.test', account: 'synthetic-account' };

const REPAIRED_MODES: Array<[number, string]> = [
  [0o644, '0644'],
  [0o640, '0640'],
  [0o755, '0755'],
  [0o711, '0711'],
];

function storedCredential(): StoredCredential {
  return {
    schemaVersion: 1,
    accessToken: 'synthetic-access-token',
    refreshToken: 'synthetic-refresh-token',
    tokenType: 'Bearer',
    clientId: 'mcode-public',
    scopes: ['agent.default'],
    audience: 'agent-backend',
    expiresAtMs: 1_800_000_000_000,
    generation: 1,
  };
}

async function modeOf(path: string): Promise<number> {
  return (await lstat(path)).mode & 0o777;
}

function currentUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('the ownership check exists on POSIX only');
  return uid;
}

/** <dataDir>/auth and every directory below it down to the namespace. */
function chainOf(namespace: AuthNamespace): string[] {
  return [
    namespace.authHome,
    join(namespace.authHome, 'test'),
    join(namespace.authHome, 'test', 'cn'),
    namespace.namespaceHome,
  ];
}

async function temporaryNamespace() {
  const outer = await mkdtemp(join(tmpdir(), 'mcode-auth-permissions-'));
  // mkdtemp is 0700, but a data directory is not private by itself.
  const dataDir = join(outer, 'profile');
  await mkdir(dataDir, { mode: 0o755 });
  const namespace = createAuthNamespace({ dataDir, buildEnv: 'test', region: 'cn' });
  return {
    dataDir,
    namespace,
    cleanup: () => rm(outer, { recursive: true, force: true }),
  };
}

/** The chain exists, 0700 each, and auth.json holds one record. */
async function createStore() {
  const created = await temporaryNamespace();
  const store = new FileStore({
    authHome: created.namespace.namespaceHome,
    root: created.namespace.authHome,
  });
  await store.healthCheck();
  await store.put(KEY, storedCredential());
  return { ...created, store, chain: chainOf(created.namespace) };
}

/** The error a call rejects with, so that its class and cause can be asserted. */
async function rejection(operation: Promise<unknown>): Promise<unknown> {
  return operation.catch((error: unknown) => error);
}

afterEach(() => vi.restoreAllMocks());

describe.skipIf(process.platform === 'win32')('credential file permissions', () => {
  it.each(REPAIRED_MODES)(
    'repairs a credential file with mode %s in place and keeps the record',
    async (mode) => {
      const { namespace, store, cleanup } = await createStore();
      try {
        await chmod(namespace.credentialPath, mode);

        await expect(store.get(KEY)).resolves.toEqual(storedCredential());
        expect(await modeOf(namespace.credentialPath)).toBe(0o600);
      } finally {
        await cleanup();
      }
    },
  );

  it('repairs the file on the health check as well, before anything is read', async () => {
    const { namespace, store, cleanup } = await createStore();
    try {
      await chmod(namespace.credentialPath, 0o644);

      await store.healthCheck();
      expect(await modeOf(namespace.credentialPath)).toBe(0o600);
    } finally {
      await cleanup();
    }
  });

  it.each([
    [0o400, '0400'],
    [0o700, '0700'],
  ])('leaves a credential file with mode %s alone because it is private', async (mode) => {
    const { namespace, store, cleanup } = await createStore();
    try {
      await chmod(namespace.credentialPath, mode);

      await expect(store.get(KEY)).resolves.toEqual(storedCredential());
      expect(await modeOf(namespace.credentialPath)).toBe(mode);
    } finally {
      await cleanup();
    }
  });

  it('repairs a loose mode on every directory of the chain', async () => {
    const { store, chain, cleanup } = await createStore();
    try {
      const loose = [0o755, 0o777, 0o711, 0o750];
      for (const [index, directory] of chain.entries()) await chmod(directory, loose[index]);

      await expect(store.get(KEY)).resolves.toEqual(storedCredential());
      for (const directory of chain) expect(await modeOf(directory)).toBe(0o700);
    } finally {
      await cleanup();
    }
  });

  it('refuses a symlink in place of the credential file and leaves its target alone', async () => {
    const { dataDir, namespace, store, cleanup } = await createStore();
    try {
      const target = join(dataDir, 'kept-elsewhere.json');
      await writeFile(target, await readFile(namespace.credentialPath, 'utf8'), { mode: 0o600 });
      await rm(namespace.credentialPath);
      await symlink(target, namespace.credentialPath);

      // One read at a time: a refusal that starts before it is awaited is rejected
      // with no handler attached, which Node reports as an unhandled rejection.
      for (const read of [() => store.get(KEY), () => store.healthCheck()]) {
        const error = await rejection(read());
        expect(error).toBeInstanceOf(CredentialStorePermissionError);
        expect((error as CredentialStorePermissionError).cause).toMatchObject({ code: 'ELOOP' });
      }
      expect((await lstat(namespace.credentialPath)).isSymbolicLink()).toBe(true);
      expect(await modeOf(target)).toBe(0o600);
    } finally {
      await cleanup();
    }
  });

  it('refuses group or other write access on the credential file and repairs nothing', async () => {
    const { namespace, store, cleanup } = await createStore();
    try {
      await chmod(namespace.credentialPath, 0o666);

      await expect(store.get(KEY)).rejects.toBeInstanceOf(CredentialStorePermissionError);
      expect(await modeOf(namespace.credentialPath)).toBe(0o666);
    } finally {
      await cleanup();
    }
  });

  // Root reads a mode 0000 file regardless, so it cannot be produced there.
  it.skipIf(process.getuid?.() === 0)(
    'refuses a credential file the owner cannot read and names the cause',
    async () => {
      const { namespace, store, cleanup } = await createStore();
      try {
        await chmod(namespace.credentialPath, 0o000);

        const error = await rejection(store.get(KEY));
        expect(error).toBeInstanceOf(CredentialStorePermissionError);
        expect((error as CredentialStorePermissionError).cause).toMatchObject({ code: 'EACCES' });
        expect(await modeOf(namespace.credentialPath)).toBe(0o000);
      } finally {
        await cleanup();
      }
    },
  );

  it('refuses a directory in place of the credential file', async () => {
    const { namespace, store, cleanup } = await createStore();
    try {
      await rm(namespace.credentialPath);
      await mkdir(namespace.credentialPath);

      await expect(store.get(KEY)).rejects.toBeInstanceOf(CredentialStorePermissionError);
    } finally {
      await cleanup();
    }
  });

  it('refuses a credential file with other names unless it is already private', async () => {
    const { dataDir, namespace, store, cleanup } = await createStore();
    const alias = join(dataDir, 'alias.json');
    try {
      await link(namespace.credentialPath, alias);
      await expect(store.get(KEY)).resolves.toEqual(storedCredential());

      await chmod(namespace.credentialPath, 0o644);
      await expect(store.get(KEY)).rejects.toBeInstanceOf(CredentialStorePermissionError);
      expect(await modeOf(namespace.credentialPath)).toBe(0o644);
    } finally {
      await cleanup();
    }
  });

  it('reports a repair the file system refuses, with its cause, and reads nothing', async () => {
    const { namespace, store, cleanup } = await createStore();
    try {
      await chmod(namespace.credentialPath, 0o644);
      const handle = await open(namespace.credentialPath, 'r');
      vi.spyOn(Object.getPrototypeOf(handle), 'chmod').mockRejectedValue(
        Object.assign(new Error('operation not permitted, fchmod'), { code: 'EPERM' }),
      );
      await handle.close();

      const error = await rejection(store.get(KEY));
      expect(error).toBeInstanceOf(CredentialStorePermissionError);
      expect((error as CredentialStorePermissionError).cause).toMatchObject({ code: 'EPERM' });
      expect(await modeOf(namespace.credentialPath)).toBe(0o644);
    } finally {
      await cleanup();
    }
  });

  it("refuses another owner's directory and leaves its mode alone", async () => {
    const { namespace, store, cleanup } = await createStore();
    try {
      vi.spyOn(process, 'getuid').mockReturnValue(currentUid() + 1);
      await chmod(namespace.authHome, 0o777);

      await expect(store.healthCheck()).rejects.toBeInstanceOf(CredentialStorePermissionError);
      expect(await modeOf(namespace.authHome)).toBe(0o777);
    } finally {
      await cleanup();
    }
  });

  it("refuses another owner's credential file", async () => {
    const { store, cleanup } = await createStore();
    try {
      // The chain has four directories, and the file is checked after them.
      const uid = currentUid();
      const getuid = vi
        .spyOn(process, 'getuid')
        .mockReturnValueOnce(uid)
        .mockReturnValueOnce(uid)
        .mockReturnValueOnce(uid)
        .mockReturnValueOnce(uid)
        .mockReturnValue(uid + 1);

      await expect(store.get(KEY)).rejects.toBeInstanceOf(CredentialStorePermissionError);
      expect(getuid).toHaveBeenCalledTimes(5);
    } finally {
      await cleanup();
    }
  });

  it('refuses a symlink in the directory chain and does not chmod its target', async () => {
    const { dataDir, store, chain, cleanup } = await createStore();
    try {
      const target = join(dataDir, 'elsewhere');
      await mkdir(target);
      await chmod(target, 0o777);
      const [authHome, , region] = chain;
      await rm(region, { recursive: true });
      await symlink(target, region);

      await expect(store.healthCheck()).rejects.toBeInstanceOf(CredentialStorePermissionError);
      expect(await modeOf(authHome)).toBe(0o700);
      expect(await modeOf(target)).toBe(0o777);
    } finally {
      await cleanup();
    }
  });

  it('refuses a directory outside the trust root', async () => {
    const { dataDir, namespace, cleanup } = await createStore();
    try {
      const outside = join(dataDir, 'outside');
      await mkdir(outside);

      const ensured = prepareAuthDirectory(outside, { root: namespace.authHome });
      await expect(ensured).rejects.toBeInstanceOf(CredentialStorePermissionError);
      expect(await modeOf(outside)).toBe(0o755);
    } finally {
      await cleanup();
    }
  });

  it('answers false for a missing directory instead of creating it', async () => {
    const { dataDir, namespace, cleanup } = await temporaryNamespace();
    try {
      const { namespaceHome, authHome } = namespace;
      await expect(prepareAuthDirectory(namespaceHome, { root: authHome })).resolves.toBe(false);
      await expect(lstat(authHome)).rejects.toMatchObject({ code: 'ENOENT' });

      await expect(
        prepareAuthDirectory(namespaceHome, { root: authHome, create: true }),
      ).resolves.toBe(true);
      for (const directory of chainOf(namespace)) {
        expect(await modeOf(directory)).toBe(0o700);
      }
      // The walk starts at <dataDir>/auth; the data directory itself is not touched.
      expect(await modeOf(dataDir)).toBe(0o755);
    } finally {
      await cleanup();
    }
  });

  it('checks the chain before reading the state', async () => {
    const { namespace, cleanup } = await createStore();
    try {
      await chmod(namespace.authHome, 0o777);
      const state = new AuthStateStore(namespace.statePath, namespace.authHome);

      await expect(state.read()).resolves.toBeNull();
      expect(await modeOf(namespace.authHome)).toBe(0o700);
    } finally {
      await cleanup();
    }
  });

  it('refuses a symlink in place of the lock file', async () => {
    const { dataDir, namespace, cleanup } = await createStore();
    try {
      const target = join(dataDir, 'lock-target');
      await writeFile(target, '');
      await symlink(target, namespace.lockPath);
      const lock = new CrossProcessAuthLock(namespace.lockPath, { root: namespace.authHome });

      const error = await rejection(lock.withLock(async () => undefined));
      expect(error).toBeInstanceOf(CredentialStorePermissionError);
      expect((error as CredentialStorePermissionError).cause).toMatchObject({ code: 'ELOOP' });
    } finally {
      await cleanup();
    }
  });

  it('keeps a signed-in session usable after its permissions loosened', async () => {
    const fixture = await createLocalAuthFixture();
    try {
      const manager = fixture.createManager();
      await manager.login();
      const lease = await manager.getAccessToken({ minValidityMs: 30_000 });
      await chmod(fixture.namespace.credentialPath, 0o644);
      await chmod(fixture.namespace.authHome, 0o755);
      await chmod(fixture.namespace.namespaceHome, 0o755);

      // Another process of the same user, such as the CLI after the desktop app.
      const restarted = fixture.createManager();
      await expect(restarted.getStatus()).resolves.toMatchObject({
        status: 'authenticated',
        generation: lease.generation,
      });
      await expect(restarted.getAccessToken({ minValidityMs: 30_000 })).resolves.toEqual(lease);
      expect(fixture.calls).toEqual({ device: 1, refresh: 0, revoke: 0 });
      expect(await modeOf(fixture.namespace.credentialPath)).toBe(0o600);
      expect(await modeOf(fixture.namespace.authHome)).toBe(0o700);
      expect(await modeOf(fixture.namespace.namespaceHome)).toBe(0o700);
    } finally {
      await fixture.cleanup();
    }
  });
});
