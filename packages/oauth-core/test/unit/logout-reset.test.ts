import { chmod, lstat, mkdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { FileStore } from '../../src/credential-store/file-store.js';
import type { AuthNamespace } from '../../src/namespace.js';
import { HttpOAuthClient } from '../../src/oauth-client.js';
import { type AuthState, AuthStateStore } from '../../src/state-store.js';
import { createLocalAuthFixture } from '../helpers/local-auth.js';

/** The clock the fixture's core runs on. */
const NOW = 1_800_000_000_000;

/** A signed-in session over the real core, store and lock, as a CLI login leaves it. */
async function signedInFixture() {
  const fixture = await createLocalAuthFixture();
  const manager = fixture.createManager();
  await manager.login();
  return { ...fixture, manager };
}

async function readState(path: string): Promise<AuthState> {
  return JSON.parse(await readFile(path, 'utf8')) as AuthState;
}

async function expectGone(path: string): Promise<void> {
  await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
}

/** A refresh whose journal is corrupt: the committed record is intact, the fence is not. */
async function corruptRefreshJournal(namespace: AuthNamespace) {
  const journal = join(namespace.namespaceHome, 'refresh');
  await mkdir(journal, { mode: 0o700 });
  await writeFile(join(journal, 'auth.json'), '{ corrupt');
  const refreshing: AuthState = {
    schemaVersion: 2,
    status: 'refreshing',
    storeKind: 'file',
    clientId: 'mcode-public',
    scopes: ['agent.default'],
    audience: 'agent-backend',
    generation: 2,
    refresh: { id: 'interrupted-refresh' },
  };
  await new AuthStateStore(namespace.statePath, namespace.authHome).write(refreshing);
}

afterEach(() => vi.restoreAllMocks());

describe('logout', () => {
  it('revokes a healthy session, drops its record and ends anonymous', async () => {
    const { manager, namespace, cleanup } = await signedInFixture();
    try {
      const revokeToken = vi.spyOn(HttpOAuthClient.prototype, 'revokeToken');

      await expect(manager.logout({ revoke: true })).resolves.toEqual({
        status: 'anonymous',
        generation: 2,
      });
      expect(revokeToken).toHaveBeenCalledTimes(1);
      expect(revokeToken).toHaveBeenCalledWith('test-refresh-1');
      expect(await readState(namespace.statePath)).toMatchObject({
        status: 'anonymous',
        generation: 2,
      });
      expect(JSON.parse(await readFile(namespace.credentialPath, 'utf8'))).toEqual({
        schemaVersion: 1,
        records: {},
      });
    } finally {
      await cleanup();
    }
  });

  it('reports a pending revocation when the server cannot revoke a healthy session', async () => {
    const { manager, namespace, cleanup } = await signedInFixture();
    try {
      vi.spyOn(HttpOAuthClient.prototype, 'revokeToken').mockRejectedValue(new Error('offline'));

      await expect(manager.logout({ revoke: true })).resolves.toEqual({
        status: 'logout_pending',
        generation: 2,
      });
      expect(await readState(namespace.statePath)).toMatchObject({
        status: 'logout_pending',
        generation: 2,
      });
    } finally {
      await cleanup();
    }
  });

  it('writes nothing when nobody is signed in', async () => {
    const fixture = await createLocalAuthFixture();
    try {
      const revokeToken = vi.spyOn(HttpOAuthClient.prototype, 'revokeToken');

      await expect(fixture.createManager().logout({ revoke: true })).resolves.toEqual({
        status: 'anonymous',
        generation: 0,
      });
      expect(revokeToken).not.toHaveBeenCalled();
      await expectGone(fixture.namespace.statePath);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([
    ['corrupt', '{ not a credential record'],
    ['empty', ''],
    ['of another schema', '{"schemaVersion":99,"records":{}}'],
  ])('resets credentials that are %s and ends signed out', async (_kind, content) => {
    const { manager, namespace, calls, cleanup } = await signedInFixture();
    try {
      const revokeToken = vi.spyOn(HttpOAuthClient.prototype, 'revokeToken');
      await writeFile(namespace.credentialPath, content);

      await expect(manager.logout({ revoke: true })).resolves.toEqual({
        status: 'anonymous',
        generation: 2,
      });
      // Nothing could be read, so nothing could be revoked on the server either.
      expect(revokeToken).not.toHaveBeenCalled();
      await expectGone(namespace.credentialPath);
      expect(await readState(namespace.statePath)).toMatchObject({
        status: 'anonymous',
        generation: 2,
      });
      await expect(manager.getStatus()).resolves.toMatchObject({
        status: 'anonymous',
        generation: 2,
      });
      expect(calls.device).toBe(1);
    } finally {
      await cleanup();
    }
  });

  it('lets the user sign in again after a reset', async () => {
    const { manager, namespace, calls, cleanup } = await signedInFixture();
    try {
      await writeFile(namespace.credentialPath, '{ corrupt');
      await manager.logout({ revoke: true });

      await expect(manager.login()).resolves.toEqual({ status: 'authenticated', generation: 3 });
      await expect(manager.getAccessToken({ minValidityMs: 0 })).resolves.toMatchObject({
        accessToken: 'test-access-2',
        generation: 3,
      });
      expect(calls.device).toBe(2);
    } finally {
      await cleanup();
    }
  });

  it('revokes the record it can still read when only the refresh journal is corrupt', async () => {
    const { manager, namespace, cleanup } = await signedInFixture();
    try {
      const revokeToken = vi.spyOn(HttpOAuthClient.prototype, 'revokeToken');
      await corruptRefreshJournal(namespace);

      await expect(manager.logout({ revoke: true })).resolves.toEqual({
        status: 'anonymous',
        generation: 3,
      });
      expect(revokeToken).toHaveBeenCalledTimes(1);
      expect(revokeToken).toHaveBeenCalledWith('test-refresh-1');
      await expectGone(namespace.credentialPath);
      await expectGone(join(namespace.namespaceHome, 'refresh', 'auth.json'));
      expect(await readState(namespace.statePath)).toMatchObject({
        status: 'anonymous',
        generation: 3,
      });
    } finally {
      await cleanup();
    }
  });

  it('still ends signed out when the server cannot revoke the record it could read', async () => {
    const { manager, namespace, cleanup } = await signedInFixture();
    try {
      vi.spyOn(HttpOAuthClient.prototype, 'revokeToken').mockRejectedValue(new Error('offline'));
      await corruptRefreshJournal(namespace);

      await expect(manager.logout({ revoke: true })).resolves.toEqual({
        status: 'anonymous',
        generation: 3,
      });
      await expectGone(namespace.credentialPath);
      expect(await readState(namespace.statePath)).toMatchObject({
        status: 'anonymous',
        generation: 3,
      });
    } finally {
      await cleanup();
    }
  });

  it('does not read the credential when revocation is not asked for', async () => {
    const { manager, namespace, cleanup } = await signedInFixture();
    try {
      await writeFile(namespace.credentialPath, '{ corrupt');
      // The one read is the attempt the stored path fails on; the reset adds none.
      const read = vi.spyOn(FileStore.prototype, 'get');

      await expect(manager.logout({ revoke: false })).resolves.toEqual({
        status: 'anonymous',
        generation: 2,
      });
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      await cleanup();
    }
  });

  // Root reads a mode 0000 file regardless, so it cannot be produced there.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'resets a credential file the owner cannot read',
    async () => {
      const { manager, namespace, cleanup } = await signedInFixture();
      try {
        await chmod(namespace.credentialPath, 0o000);

        await expect(manager.logout({ revoke: true })).resolves.toEqual({
          status: 'anonymous',
          generation: 2,
        });
        await expectGone(namespace.credentialPath);
        expect(await readState(namespace.statePath)).toMatchObject({
          status: 'anonymous',
          generation: 2,
        });
      } finally {
        await cleanup();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'resets a symlink in place of the credential file and leaves its target alone',
    async () => {
      const { dataDir, manager, namespace, cleanup } = await signedInFixture();
      const target = join(dataDir, 'kept-elsewhere.json');
      try {
        const record = await readFile(namespace.credentialPath, 'utf8');
        await writeFile(target, record, { mode: 0o600 });
        await unlink(namespace.credentialPath);
        await symlink(target, namespace.credentialPath);

        await expect(manager.logout({ revoke: true })).resolves.toEqual({
          status: 'anonymous',
          generation: 2,
        });
        await expectGone(namespace.credentialPath);
        expect(await readFile(target, 'utf8')).toBe(record);
      } finally {
        await cleanup();
      }
    },
  );

  it('does not turn a failure that is not about the credentials into a reset', async () => {
    const { manager, namespace, cleanup } = await signedInFixture();
    try {
      const record = await readFile(namespace.credentialPath, 'utf8');
      await writeFile(namespace.statePath, '{ invalid state');

      await expect(manager.logout({ revoke: true })).rejects.toThrow('Invalid OAuth state.');
      expect(await readFile(namespace.credentialPath, 'utf8')).toBe(record);
      expect(await readFile(namespace.statePath, 'utf8')).toBe('{ invalid state');
    } finally {
      await cleanup();
    }
  });

  // Root reads a mode 0000 file regardless, so it cannot be produced there.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'takes the clock for the generation when neither the state nor the record can be read',
    async () => {
      const { manager, namespace, cleanup } = await signedInFixture();
      try {
        await writeFile(namespace.credentialPath, '{ corrupt');
        await chmod(namespace.statePath, 0o000);

        await expect(manager.logout({ revoke: true })).resolves.toEqual({
          status: 'anonymous',
          generation: NOW + 1,
        });
        await expect(manager.getStatus()).resolves.toMatchObject({
          status: 'anonymous',
          generation: NOW + 1,
        });
      } finally {
        await cleanup();
      }
    },
  );
});
