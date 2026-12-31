import { describe, expect, it, vi } from 'vitest';

import {
  createSessionId,
  isValidReservedSessionId,
  RESERVED_SESSION_ID_PATTERN,
  type SessionRecord,
} from '../../service/session-system/index.js';
import { AppError } from '../errors.js';
import { SessionLifecycleApplication } from './lifecycle-application.js';

function makeLifecycleApp() {
  const createSession = vi.fn(
    async (input: { readonly sessionId?: string; readonly agentName: string; readonly workspaceDir?: string }) =>
      ({
        sessionId: input.sessionId ?? createSessionId(),
        agentName: input.agentName,
        workspaceDir: input.workspaceDir ?? '/workspace',
        runtime: 'pi-agent',
        sessionType: 'root',
        sessionKind: 'conversation',
        archived: false,
        status: 'idle',
        createdAtMs: 1_000,
        updatedAtMs: 1_000,
      }) satisfies SessionRecord,
  );
  const sideFork = {
    create: vi.fn(),
  };
  const app = new SessionLifecycleApplication({
    lifecycle: {
      createSession,
    } as never,
    deletion: {} as never,
    sideFork: sideFork as never,
    resolveAgentWriteTarget: async (name) => name || 'default',
  });
  return { app, createSession, sideFork };
}

describe('Reserved Session ID reservation and validation', () => {
  it('generates valid mvs_<32hex> IDs and validates format strictly', () => {
    const id = createSessionId();
    expect(id).toMatch(RESERVED_SESSION_ID_PATTERN);
    expect(isValidReservedSessionId(id)).toBe(true);
    expect(isValidReservedSessionId('mvs_short')).toBe(false);
    expect(isValidReservedSessionId('mvs_' + 'A'.repeat(32))).toBe(false);
    expect(isValidReservedSessionId('session-1')).toBe(false);
  });

  it('passes a valid reserved sessionId through createSession and createExplicitWorkspaceSession', async () => {
    const { app, createSession } = makeLifecycleApp();
    const reserved = app.newSessionId();
    expect(isValidReservedSessionId(reserved)).toBe(true);

    const created = await app.createExplicitWorkspaceSession(
      {},
      { name: 'default', workspaceDir: '/repo' },
      { sessionId: reserved },
    );
    expect(created.sessionId).toBe(reserved);
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: reserved,
        workspaceDir: '/repo',
        isDefaultWorkspace: false,
      }),
    );
  });

  it('rejects invalid reserved sessionId format with exact AppError', async () => {
    const { app, createSession } = makeLifecycleApp();
    await expect(
      app.createSession({}, { name: 'default' }, { sessionId: 'bad-id' }),
    ).rejects.toMatchObject({
      status: 400,
      key: 'VALIDATION_ERROR',
      message: 'Reserved Session ID has an invalid format',
    } satisfies Partial<AppError>);
    expect(createSession).not.toHaveBeenCalled();
  });

  it('rejects reserved sessionId on BTW side sessions with exact AppError', async () => {
    const { app, createSession, sideFork } = makeLifecycleApp();
    const reserved = app.newSessionId();
    await expect(
      app.createSession(
        {},
        {
          name: 'default',
          parentSessionId: 'mvs_parent',
          purpose: 'peek_btw_session',
          visibility: 'hidden',
        },
        { sessionId: reserved },
      ),
    ).rejects.toMatchObject({
      status: 400,
      key: 'VALIDATION_ERROR',
      message: 'BTW side sessions cannot use a reserved Session ID',
    } satisfies Partial<AppError>);
    expect(createSession).not.toHaveBeenCalled();
    expect(sideFork.create).not.toHaveBeenCalled();
  });

  it('cancels background tasks when archiving a session and skips when unarchiving', async () => {
    const archiveSession = vi.fn(async () => ({ sessionId: 's1' }));
    const stopArchivedSessionBackgroundTasks = vi.fn(async () => undefined);
    const app = new SessionLifecycleApplication({
      lifecycle: { archiveSession } as never,
      deletion: {} as never,
      resolveAgentWriteTarget: async (name) => name || 'default',
      stopArchivedSessionBackgroundTasks,
    });

    await app.archiveSession({}, { id: 's1', archived: true });
    expect(stopArchivedSessionBackgroundTasks).toHaveBeenCalledTimes(1);
    expect(stopArchivedSessionBackgroundTasks).toHaveBeenCalledWith('s1');
    expect(archiveSession).toHaveBeenCalledWith('s1', true);

    await app.archiveSession({}, { id: 's1', archived: false });
    expect(stopArchivedSessionBackgroundTasks).toHaveBeenCalledTimes(1);
    expect(archiveSession).toHaveBeenCalledWith('s1', false);
  });
});
