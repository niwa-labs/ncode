import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { ForkService } from '../../../../src/application/session/conversation-fork-service.js';
import {
  createSessionPermissionModeFileStore,
  createSessionPermissionModeRegistry,
  type AcpPermissionMode,
  type SessionPermissionMode,
} from '../../../../src/service/permission/session-permission-mode.js';

function registryWithActiveSessions(active: readonly string[]) {
  return createSessionPermissionModeRegistry({
    isTurnActive: (sessionId) => active.includes(sessionId),
  });
}

describe('session permission-mode registry (§2.1)', () => {
  it('lock-after-first-turn: bind lifts the lock, lock fixes the mode, set obeys it', () => {
    const registry = createSessionPermissionModeRegistry();
    expect(registry.bind('s1', 'default', 'new-explicit')).toEqual({ ok: true });
    expect(registry.get('s1')).toEqual({ mode: 'default', locked: false, origin: 'new-explicit' });

    // Before the first accepted Turn the option may change freely.
    expect(registry.set('s1', 'auto')).toEqual({ ok: true });
    expect(registry.get('s1')).toEqual({ mode: 'auto', locked: false, origin: 'set-config' });

    registry.lock('s1');
    expect(registry.get('s1')?.locked).toBe(true);
    // Same value stays ok (no-op)…
    expect(registry.set('s1', 'auto')).toEqual({ ok: true });
    // …another value is refused with the current one.
    expect(registry.set('s1', 'default')).toEqual({
      ok: false,
      error: { code: 'locked', currentValue: 'auto' },
    });

    // Re-binding (load/resume) lifts the lock again.
    expect(registry.bind('s1', 'bypassPermissions', 'load-explicit')).toEqual({ ok: true });
    expect(registry.get('s1')).toEqual({
      mode: 'bypassPermissions',
      locked: false,
      origin: 'load-explicit',
    });
    expect(registry.set('s1', 'auto')).toEqual({ ok: true });
  });

  it('lock is idempotent and a missing entry is a no-op', () => {
    const registry = createSessionPermissionModeRegistry();
    expect(() => registry.lock('missing')).not.toThrow();
    registry.bind('s1', 'auto', 'new-default');
    registry.lock('s1');
    registry.lock('s1');
    expect(registry.get('s1')).toEqual({ mode: 'auto', locked: true, origin: 'new-default' });
  });

  it('load-during-active-turn-conflict: a different mode under a running Turn is refused', () => {
    const registry = registryWithActiveSessions(['s1']);
    expect(registry.bind('s1', 'default', 'new-explicit')).toEqual({ ok: true });
    // Same mode under an active Turn is fine (idempotent re-attach).
    expect(registry.bind('s1', 'default', 'load-explicit')).toEqual({ ok: true });
    // A different mode would change the policy under the running Turn.
    expect(registry.bind('s1', 'bypassPermissions', 'load-explicit')).toEqual({
      ok: false,
      error: { code: 'turn_active', currentValue: 'default' },
    });
    // The refused bind changed nothing; the accepted same-mode rebind under
    // the running Turn kept the lock, so set cannot move the mode either.
    expect(registry.get('s1')).toEqual({ mode: 'default', locked: true, origin: 'load-explicit' });
    expect(registry.set('s1', 'bypassPermissions')).toEqual({
      ok: false,
      error: { code: 'locked', currentValue: 'default' },
    });
  });

  it('a bind with no Turn running lifts the lock; under a running Turn it never does', () => {
    const active = new Set<string>();
    const registry = createSessionPermissionModeRegistry({
      isTurnActive: (sessionId) => active.has(sessionId),
    });
    registry.bind('s1', 'auto', 'new-explicit');
    registry.lock('s1');
    active.add('s1');
    expect(registry.bind('s1', 'auto', 'load-default')).toEqual({ ok: true });
    expect(registry.get('s1')?.locked).toBe(true);
    active.delete('s1');
    expect(registry.bind('s1', 'auto', 'load-default')).toEqual({ ok: true });
    expect(registry.get('s1')?.locked).toBe(false);
    // A Session without an entry bound under a running Turn starts locked.
    active.add('s2');
    expect(registry.bind('s2', 'default', 'load-default')).toEqual({ ok: true });
    expect(registry.get('s2')?.locked).toBe(true);
  });

  it('child-and-side-sessions-inherit: children copy the parent mode, locked; no parent entry is a no-op', () => {
    const registry = createSessionPermissionModeRegistry();
    registry.bind('parent', 'bypassPermissions', 'new-explicit');
    registry.lock('parent');
    registry.inherit('task-child', 'parent');
    registry.inherit('background-child', 'parent');
    registry.inherit('side-fork', 'parent');
    for (const child of ['task-child', 'background-child', 'side-fork']) {
      expect(registry.get(child)).toEqual({
        mode: 'bypassPermissions',
        locked: true,
        origin: 'inherited',
      });
    }

    // A TUI parent without an entry produces no child entry: the child keeps
    // following the process mode exactly as before (§2.5).
    registry.inherit('tui-child', 'tui-parent');
    expect(registry.get('tui-child')).toBeUndefined();
  });

  it('two-sessions-different-modes keep independent entries', () => {
    const registry = createSessionPermissionModeRegistry();
    registry.bind('a', 'default', 'new-explicit');
    registry.bind('b', 'bypassPermissions', 'new-explicit');
    registry.lock('a');
    expect(registry.get('a')).toEqual({ mode: 'default', locked: true, origin: 'new-explicit' });
    expect(registry.get('b')).toEqual({
      mode: 'bypassPermissions',
      locked: false,
      origin: 'new-explicit',
    });
    // Locking one Session never locks another.
    expect(registry.set('b', 'auto')).toEqual({ ok: true });
    expect(registry.set('a', 'auto')).toEqual({
      ok: false,
      error: { code: 'locked', currentValue: 'default' },
    });
  });

  it('release drops the entry; set on an unknown Session binds the client intent', () => {
    const registry = createSessionPermissionModeRegistry();
    registry.bind('s1', 'auto' as AcpPermissionMode, 'new-default');
    registry.release('s1');
    expect(registry.get('s1')).toBeUndefined();
    // An explicit set_config_option must not silently fall back to the
    // process config (opus §2 review, risk 1): it records the intent and
    // locks it if a Turn is already running.
    expect(registry.set('s1', 'default')).toEqual({ ok: true });
    expect(registry.get('s1')).toEqual({
      mode: 'default',
      locked: false,
      origin: 'set-config',
    });
  });

  it('supports off as a non-ACP SessionPermissionMode with lock and inheritance', () => {
    const registry = createSessionPermissionModeRegistry();
    const offMode: SessionPermissionMode = 'off';
    expect(registry.bind('exec-s1', offMode, 'new-explicit')).toEqual({ ok: true });
    expect(registry.get('exec-s1')).toEqual({
      mode: 'off',
      locked: false,
      origin: 'new-explicit',
    });
    registry.lock('exec-s1');
    expect(registry.set('exec-s1', 'auto')).toEqual({
      ok: false,
      error: { code: 'locked', currentValue: 'off' },
    });
    registry.inherit('exec-child', 'exec-s1');
    expect(registry.get('exec-child')).toEqual({
      mode: 'off',
      locked: true,
      origin: 'inherited',
    });
    expect(registry.set('exec-s2', 'off')).toEqual({ ok: true });
    expect(registry.get('exec-s2')?.mode).toBe('off');
  });

  it('persists mode, origin, and lock across restarts via file store and cleans up on release', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'session-perm-mode-'));
    try {
      const first = createSessionPermissionModeRegistry({
        store: createSessionPermissionModeFileStore(dataDir),
      });
      expect(first.bind('s1', 'bypassPermissions', 'new-explicit')).toEqual({ ok: true });
      first.lock('s1');

      const second = createSessionPermissionModeRegistry({
        store: createSessionPermissionModeFileStore(dataDir),
      });
      expect(second.get('s1')).toEqual({
        mode: 'bypassPermissions',
        locked: true,
        origin: 'new-explicit',
      });
      expect(second.set('s1', 'default')).toEqual({
        ok: false,
        error: { code: 'locked', currentValue: 'bypassPermissions' },
      });

      // Child inherits from the persisted parent across restart without prior in-memory access.
      const third = createSessionPermissionModeRegistry({
        store: createSessionPermissionModeFileStore(dataDir),
      });
      third.inherit('s1-fork', 's1');
      expect(
        createSessionPermissionModeRegistry({
          store: createSessionPermissionModeFileStore(dataDir),
        }).get('s1-fork'),
      ).toEqual({
        mode: 'bypassPermissions',
        locked: true,
        origin: 'inherited',
      });

      // Spec §2.2 fail-safe: load-default still rebinds and lifts the lock when idle.
      expect(third.bind('s1', 'default', 'load-default')).toEqual({ ok: true });
      expect(
        createSessionPermissionModeRegistry({
          store: createSessionPermissionModeFileStore(dataDir),
        }).get('s1'),
      ).toEqual({
        mode: 'default',
        locked: false,
        origin: 'load-default',
      });

      // Release removes the sidecar so a fresh registry sees no entry.
      third.release('s1');
      const sidecar = join(
        dataDir,
        'v2',
        'session-permission-mode',
        `${Buffer.from('s1', 'utf8').toString('base64url')}.json`,
      );
      expect(existsSync(sidecar)).toBe(false);
      expect(
        createSessionPermissionModeRegistry({
          store: createSessionPermissionModeFileStore(dataDir),
        }).get('s1'),
      ).toBeUndefined();

      // Corrupt or wrong-version sidecars degrade to absent.
      mkdirSync(join(dataDir, 'v2', 'session-permission-mode'), { recursive: true });
      writeFileSync(sidecar, '{not-json', 'utf8');
      expect(
        createSessionPermissionModeRegistry({
          store: createSessionPermissionModeFileStore(dataDir),
        }).get('s1'),
      ).toBeUndefined();
      writeFileSync(
        sidecar,
        JSON.stringify({ schemaVersion: 99, mode: 'auto', locked: true, origin: 'new-explicit' }),
        'utf8',
      );
      expect(
        createSessionPermissionModeRegistry({
          store: createSessionPermissionModeFileStore(dataDir),
        }).get('s1'),
      ).toBeUndefined();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('ForkService.fork and forkSideSession inherit permission mode, tool policy, and PTC mode', async () => {
    const sessionPermissionModes = createSessionPermissionModeRegistry();
    sessionPermissionModes.bind('parent-1', 'bypassPermissions', 'new-explicit');
    sessionPermissionModes.lock('parent-1');
    const inheritToolPolicy = vi.fn();
    const inheritPtc = vi.fn();

    const makeService = (childId: string) =>
      new ForkService({
        boundary: {} as never,
        sessions: {} as never,
        display: {} as never,
        history: {} as never,
        operations: {
          get: async () => ({
            status: 'created',
            child: { sessionId: childId } as never,
          }),
          put: async () => undefined,
        },
        sessionPermissionModes,
        sessionToolPolicy: { inherit: inheritToolPolicy },
        sessionPtcModes: { inherit: inheritPtc },
        sessionDataVersion: 1,
      });

    await makeService('fork-child').fork({
      operationId: 'op-fork',
      sourceSessionId: 'parent-1',
    });
    expect(sessionPermissionModes.get('fork-child')).toEqual({
      mode: 'bypassPermissions',
      locked: true,
      origin: 'inherited',
    });
    expect(inheritToolPolicy).toHaveBeenCalledWith('fork-child', 'parent-1');
    expect(inheritPtc).toHaveBeenCalledWith('fork-child', 'parent-1');

    await makeService('side-child').forkSideSession({
      operationId: 'op-side',
      parentSessionId: 'parent-1',
      purpose: 'btw',
    });
    expect(sessionPermissionModes.get('side-child')).toEqual({
      mode: 'bypassPermissions',
      locked: true,
      origin: 'inherited',
    });
    expect(inheritToolPolicy).toHaveBeenCalledWith('side-child', 'parent-1');
    expect(inheritPtc).toHaveBeenCalledWith('side-child', 'parent-1');
  });
});
