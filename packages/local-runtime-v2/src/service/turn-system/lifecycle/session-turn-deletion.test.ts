/**
 * Session deletion, from its begin phase to its rollback.
 *
 * The begin phase fences the Session twice, in memory through the `deleting`
 * mark and the operation gate, and durably through the Session lock row, and
 * then waits for the Turn to become quiescent. A failure in any of these steps
 * used to leave both fences in place until a restart. It now undoes them (the
 * 0.7.8 reference behavior): the ownership the deletion took over is given
 * back, the marks are cleared and the queue is resumed, while the error still
 * reaches the caller. Steps after the begin phase are not undone.
 */
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadSqlite3Constructor, type AppDb } from '../../../infra/db/client.js';
import { runMigrations } from '../../../infra/db/migrate.js';
import { ALL_MIGRATIONS } from '../../../infra/db/migrations.js';
import { runNcodeMigrations } from '../../../infra/db/ncode-migrate.js';
import { NCODE_MIGRATIONS } from '../../../infra/db/ncode-migrations.js';
import { sessionLocks } from '../../../infra/db/schema/turn.js';
import { createQueueTurnAdmissionPriorityFence } from '../../session-system/index.js';
import type { AbortTurnResult } from '../contracts.js';
import type { TurnRepository } from '../persistence/contracts.js';
import { createTurnRepository } from '../persistence/turn.repository.js';
import type { SessionTurnDeletionCapability } from './contracts.js';
import {
  createSessionOperationGate,
  type SessionOperationGate,
} from './session-operation-gate.js';
import { createSessionTurnDeletionService } from './session-turn-deletion.js';

const loggingCalls = vi.hoisted(() => ({
  warnings: [] as Array<{ msg: string; fields: Record<string, unknown> }>,
}));

vi.mock('@mavis/logging', () => ({
  createLogger: () => ({
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: (msg: string, fields?: Record<string, unknown>) => {
      loggingCalls.warnings.push({ msg, fields: fields ?? {} });
    },
    error: () => undefined,
    child: () => {
      throw new Error('child() is not used by Session deletion');
    },
    enabled: () => false,
  }),
  traffic: () => undefined,
}));

const SESSION = 'session-1';
const TURN = 'turn-1';
const DID_NOT_RELEASE = 'Active Turn did not release before Session deletion: session-1/turn-1';
const STILL_ACTIVE = 'Active Turn did not reach deletion quiescence: session-1/turn-1';
const LOCK_LOST = 'Turn deletion lock was lost: session-1';
const REOPENED = 'Could not reopen the Session after its deletion failed before cleanup';
const RESUMED =
  'Could not drain the Queue of a Session reopened after its deletion failed';

/** The steps every deletion starts with, up to the durable fence. */
const BEGAN = ['beginProcessDeletion', 'quiesceSession', 'beginSessionDeletion'];
/** What the rollback does once the durable ownership is back. */
const GIVEN_BACK = ['abandonSessionDeletion', 'completeProcessDeletion', 'resumeSession'];

type SessionDeletionState = Awaited<ReturnType<TurnRepository['readSessionDeletion']>>;
type DeletionGate = Awaited<
  ReturnType<Parameters<typeof createSessionTurnDeletionService>[0]['beginProcessDeletion']>
>['status'];

/** What the scripted steps of one deletion answer. An `Error` answer fails the step. */
interface DeletionScript {
  readonly gate?: DeletionGate;
  readonly beginSessionDeletion?: SessionDeletionState | Error;
  readonly activeTurnId?: () => string | undefined;
  readonly abort?: AbortTurnResult | Error;
  readonly readSessionDeletion?: SessionDeletionState | Error;
  readonly abandonSessionDeletion?: SessionDeletionState | Error;
  /** The function runs when the dispatcher is asked to quiesce the Session. */
  readonly quiesceSession?: Error | (() => void);
  readonly resumeSession?: Error;
  readonly disposeRuntimeSession?: Error;
  readonly deleteSessionData?: Error;
  readonly completeSessionDeletion?: Error;
}

/** A begin phase that passes: no Turn is active any more when the lock is read. */
const QUIESCENT = {
  beginSessionDeletion: { status: 'quiescent' as const },
  activeTurnId: () => undefined,
  abort: { status: 'not-running' as const },
  readSessionDeletion: { status: 'quiescent' as const },
} satisfies DeletionScript;

/**
 * The deletion service over steps that record their name in `calls`. The
 * operation gate is the real one: it is the in-memory fence whose release or
 * retention the rollback decides. Unless a test scripts otherwise, the Session
 * has a live Turn whose abort times out — the failure the rollback exists for.
 */
function deletionService(
  calls: string[],
  script: DeletionScript = {},
  operations: SessionOperationGate = createSessionOperationGate(),
): {
  readonly service: SessionTurnDeletionCapability;
  readonly operations: SessionOperationGate;
} {
  const service = createSessionTurnDeletionService({
    repository: {
      beginSessionDeletion: recorded(
        calls,
        'beginSessionDeletion',
        script.beginSessionDeletion ?? { status: 'active', turnId: TURN },
      ),
      readSessionDeletion: recorded(
        calls,
        'readSessionDeletion',
        script.readSessionDeletion ?? { status: 'active', turnId: TURN },
      ),
      abandonSessionDeletion: recorded(
        calls,
        'abandonSessionDeletion',
        script.abandonSessionDeletion ?? { status: 'not-started' },
      ),
      deleteSessionData: recorded(
        calls,
        'deleteSessionData',
        script.deleteSessionData ?? undefined,
      ),
      completeSessionDeletion: recorded(
        calls,
        'completeSessionDeletion',
        script.completeSessionDeletion ?? undefined,
      ),
    },
    controller: {
      activeTurnId: script.activeTurnId ?? ((): string => TURN),
      abort: recorded(calls, 'abort', script.abort ?? { status: 'abort-timeout', turnId: TURN }),
    },
    dispatcher: {
      quiesceSession: async () => {
        calls.push('quiesceSession');
        if (script.quiesceSession instanceof Error) throw script.quiesceSession;
        script.quiesceSession?.();
      },
      resumeSession: recorded(calls, 'resumeSession', script.resumeSession ?? undefined),
    },
    operations,
    beginProcessDeletion: recorded(calls, 'beginProcessDeletion', {
      status: script.gate ?? 'started',
    }),
    completeProcessDeletion: () => calls.push('completeProcessDeletion'),
    disposeRuntimeSession: recorded(
      calls,
      'disposeRuntimeSession',
      script.disposeRuntimeSession ?? undefined,
    ),
  });
  return { service, operations };
}

/** A step that records itself and then answers `result`, or fails with it when it is an Error. */
function recorded<T>(calls: string[], name: string, result: T | Error): () => Promise<T> {
  return async () => {
    calls.push(name);
    if (result instanceof Error) throw result;
    return result;
  };
}

function cleanupStep(calls: string[]): () => Promise<void> {
  return recorded(calls, 'cleanup', undefined);
}

/** Lets the fire-and-forget queue resume, and a warning it may raise, run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Collects the rejections that no handler caught from now on. The returned
 * function stops collecting and hands them back.
 */
function watchUnhandledRejections(): () => unknown[] {
  const escaped: unknown[] = [];
  const listener = (reason: unknown) => {
    escaped.push(reason);
  };
  process.on('unhandledRejection', listener);
  return () => {
    process.off('unhandledRejection', listener);
    return escaped;
  };
}

function expectOpen(operations: SessionOperationGate): void {
  const permit = operations.tryEnter(SESSION);
  expect(permit).toBeDefined();
  permit?.release();
}

function expectClosed(operations: SessionOperationGate): void {
  expect(operations.tryEnter(SESSION)).toBeUndefined();
}

beforeEach(() => {
  loggingCalls.warnings.length = 0;
});

describe('Session deletion that succeeds or has nothing to do', () => {
  it('runs the steps in order and reopens nothing', async () => {
    const calls: string[] = [];
    const { service, operations } = deletionService(calls, QUIESCENT);

    await expect(service.run(SESSION, cleanupStep(calls))).resolves.toBeUndefined();

    expect(calls).toEqual([
      ...BEGAN,
      'abort',
      'readSessionDeletion',
      'disposeRuntimeSession',
      'deleteSessionData',
      'cleanup',
      'completeSessionDeletion',
      'completeProcessDeletion',
    ]);
    expectOpen(operations);
  });

  it('only completes a Session that no longer exists', async () => {
    const calls: string[] = [];
    const { service, operations } = deletionService(calls, { gate: 'not-found' });

    await expect(service.run(SESSION, cleanupStep(calls))).resolves.toBeUndefined();

    expect(calls).toEqual(['beginProcessDeletion', 'completeSessionDeletion']);
    expectOpen(operations);
  });
});

describe('Session deletion that fails in its begin phase', () => {
  it('gives the Session back when its Turn does not release', async () => {
    const calls: string[] = [];
    const { service, operations } = deletionService(calls);

    await expect(service.run(SESSION, cleanupStep(calls))).rejects.toThrow(DID_NOT_RELEASE);

    // The ownership is restored, the in-memory mark cleared, the queue resumed,
    // and nothing of the cleanup ran.
    expect(calls).toEqual([...BEGAN, 'abort', ...GIVEN_BACK]);
    expectOpen(operations);
    expect(loggingCalls.warnings).toEqual([]);
  });

  it('gives the Session back when its Turn is still active after the abort', async () => {
    const calls: string[] = [];
    const { service, operations } = deletionService(calls, {
      abort: { status: 'aborted', turnId: TURN },
    });

    await expect(service.run(SESSION, cleanupStep(calls))).rejects.toThrow(STILL_ACTIVE);

    expect(calls).toEqual([...BEGAN, 'abort', 'readSessionDeletion', ...GIVEN_BACK]);
    expectOpen(operations);
  });

  it('gives the Session back when the Turn lock was lost', async () => {
    const calls: string[] = [];
    const { service, operations } = deletionService(calls, {
      abort: { status: 'aborted', turnId: TURN },
      activeTurnId: () => undefined,
      readSessionDeletion: { status: 'not-started' },
    });

    await expect(service.run(SESSION, cleanupStep(calls))).rejects.toThrow(LOCK_LOST);

    expect(calls).toEqual([...BEGAN, 'abort', 'readSessionDeletion', ...GIVEN_BACK]);
    expectOpen(operations);
  });

  it('waits for a running operation to drain before it releases the gate', async () => {
    const calls: string[] = [];
    const operations = createSessionOperationGate();
    // An operation is still running, so the gate's drain stays pending.
    const permit = operations.tryEnter(SESSION);
    expect(permit).toBeDefined();
    const { service } = deletionService(
      calls,
      {
        beginSessionDeletion: new Error('database is locked'),
        // The operation ends after the begin step failed, as a running one would.
        quiesceSession: () => {
          setImmediate(() => {
            calls.push('operation ended');
            permit?.release();
          });
        },
      },
      operations,
    );

    await expect(service.run(SESSION, cleanupStep(calls))).rejects.toThrow('database is locked');

    // The ownership is asked back only once the operation has ended.
    expect(calls).toEqual([...BEGAN, 'operation ended', ...GIVEN_BACK]);
    expectOpen(operations);
  });

  it('lets a failed queue drain neither stop the rollback nor hide the error', async () => {
    const calls: string[] = [];
    const { service, operations } = deletionService(calls, {
      beginSessionDeletion: new Error('Session deletion is owned by another Runtime: session-1'),
      quiesceSession: new Error('queue drain failed'),
    });

    await expect(service.run(SESSION, cleanupStep(calls))).rejects.toThrow(
      'Session deletion is owned by another Runtime: session-1',
    );

    expect(calls).toEqual([...BEGAN, ...GIVEN_BACK]);
    expectOpen(operations);
    expect(loggingCalls.warnings).toEqual([]);
  });

  it('keeps the Session closed while another Runtime owns its deletion', async () => {
    const calls: string[] = [];
    const { service, operations } = deletionService(calls, {
      beginSessionDeletion: new Error('Session deletion is owned by another Runtime: session-1'),
      // The other Runtime's deletion fence stays where it is.
      abandonSessionDeletion: { status: 'quiescent' },
    });

    await expect(service.run(SESSION, cleanupStep(calls))).rejects.toThrow(
      'Session deletion is owned by another Runtime: session-1',
    );

    expect(calls).toEqual([...BEGAN, 'abandonSessionDeletion']);
    expectClosed(operations);
    expect(loggingCalls.warnings).toEqual([]);
  });

  it('keeps the Session closed when its plain deletion fence is all there is', async () => {
    const calls: string[] = [];
    const { service, operations } = deletionService(calls, {
      // A plain deletion fence took no lock over, so there is nothing to give back.
      beginSessionDeletion: { status: 'quiescent' },
      abort: { status: 'not-running' },
      readSessionDeletion: { status: 'quiescent' },
      abandonSessionDeletion: { status: 'quiescent' },
    });

    await expect(service.run(SESSION, cleanupStep(calls))).rejects.toThrow(STILL_ACTIVE);

    expect(calls).toEqual([
      ...BEGAN,
      'abort',
      'readSessionDeletion',
      'abandonSessionDeletion',
    ]);
    expectClosed(operations);
  });

  it('reports a rollback that failed and still hands the caller the original error', async () => {
    const calls: string[] = [];
    const { service, operations } = deletionService(calls, {
      abandonSessionDeletion: new Error('database is locked'),
    });

    await expect(service.run(SESSION, cleanupStep(calls))).rejects.toThrow(DID_NOT_RELEASE);

    expect(loggingCalls.warnings).toEqual([
      { msg: REOPENED, fields: { sessionId: SESSION, error: 'database is locked' } },
    ]);
    // Nothing was released: the rollback could not prove the Session reopened.
    expect(calls).not.toContain('completeProcessDeletion');
    expectClosed(operations);
  });

  it('reports a queue that could not be resumed and still hands back the error', async () => {
    const calls: string[] = [];
    const { service, operations } = deletionService(calls, {
      resumeSession: new Error('Queue dispatcher is shutting down'),
    });
    const stopWatching = watchUnhandledRejections();
    let escaped: unknown[];
    try {
      await expect(service.run(SESSION, cleanupStep(calls))).rejects.toThrow(DID_NOT_RELEASE);
      await settle();

      expect(loggingCalls.warnings).toEqual([
        {
          msg: RESUMED,
          fields: { sessionId: SESSION, error: 'Queue dispatcher is shutting down' },
        },
      ]);
      // The Session is reopened all the same; only its queue stays parked.
      expect(calls).toContain('completeProcessDeletion');
      expectOpen(operations);
    } finally {
      escaped = stopWatching();
    }
    // The resume runs unawaited, so its failure must not escape the caller either.
    expect(escaped).toEqual([]);
  });
});

describe('Session deletion that fails after its cleanup began', () => {
  it.each([
    [
      'the runtime Session cannot be disposed',
      'runtime session busy',
      { ...QUIESCENT, disposeRuntimeSession: new Error('runtime session busy') },
    ],
    [
      'the Turn data cannot be deleted',
      'database is locked',
      { ...QUIESCENT, deleteSessionData: new Error('database is locked') },
    ],
    [
      'the lock cannot be removed',
      'database is locked',
      { ...QUIESCENT, completeSessionDeletion: new Error('database is locked') },
    ],
  ] as const)('is not undone when %s', async (_case, message, script) => {
    const calls: string[] = [];
    const { service, operations } = deletionService(calls, script);

    await expect(service.run(SESSION, cleanupStep(calls))).rejects.toThrow(message);

    // The reference has no rollback past the begin phase.
    expect(calls).not.toContain('abandonSessionDeletion');
    expect(calls).not.toContain('completeProcessDeletion');
    expect(calls).not.toContain('resumeSession');
    expectClosed(operations);
  });

  it('is not undone when the cleanup callback fails', async () => {
    const calls: string[] = [];
    const { service, operations } = deletionService(calls, QUIESCENT);
    const cleanup = async () => {
      calls.push('cleanup');
      throw new Error('workspace not empty');
    };

    await expect(service.run(SESSION, cleanup)).rejects.toThrow('workspace not empty');

    expect(calls).toContain('cleanup');
    expect(calls).not.toContain('abandonSessionDeletion');
    expectClosed(operations);
  });
});

describe('abandoning a Session deletion in the repository', () => {
  const opened: Array<{ close(): void }> = [];

  function createDb(): AppDb {
    const sqlite = new (loadSqlite3Constructor())(':memory:');
    runMigrations(sqlite as never, ALL_MIGRATIONS);
    runNcodeMigrations(sqlite as never, NCODE_MIGRATIONS);
    opened.push(sqlite);
    return drizzle({ client: sqlite as never });
  }

  function createTurns(db: AppDb): TurnRepository {
    return createTurnRepository({
      db,
      priorityFence: createQueueTurnAdmissionPriorityFence(),
      sessionAdmission: { rejectionInTransaction: () => undefined },
    });
  }

  function insertLock(
    db: AppDb,
    row: { sessionId: string; ownerId: string; ownerKind: string },
  ): void {
    db.insert(sessionLocks)
      .values({ ...row, acquiredAtMs: 1, expiresAtMs: Number.MAX_SAFE_INTEGER })
      .run();
  }

  function lockRow(db: AppDb, sessionId: string) {
    return db.select().from(sessionLocks).where(eq(sessionLocks.sessionId, sessionId)).get();
  }

  afterEach(() => {
    for (const sqlite of opened.splice(0)) sqlite.close();
  });

  it.each([
    ['turn-deleting', 'turn'],
    ['compaction-deleting', 'compaction'],
    ['maintenance-deleting', 'maintenance'],
  ])('gives a %s lock back its kind', async (ownerKind, previous) => {
    const db = createDb();
    insertLock(db, { sessionId: 'session-1', ownerId: 'turn-lease:1', ownerKind });
    insertLock(db, {
      sessionId: 'session-2',
      ownerId: 'turn-lease:2',
      ownerKind: 'turn-deleting',
    });

    await expect(createTurns(db).abandonSessionDeletion('session-1')).resolves.toEqual({
      status: 'not-started',
    });

    expect(lockRow(db, 'session-1')).toMatchObject({
      ownerId: 'turn-lease:1',
      ownerKind: previous,
    });
    // Another Session's deletion is not this one's to give back.
    expect(lockRow(db, 'session-2')).toMatchObject({ ownerKind: 'turn-deleting' });
  });

  it('leaves a plain deletion fence in place and reports it', async () => {
    const db = createDb();
    insertLock(db, {
      sessionId: 'session-1',
      ownerId: 'session-delete:1',
      ownerKind: 'session-deletion',
    });

    await expect(createTurns(db).abandonSessionDeletion('session-1')).resolves.toEqual({
      status: 'quiescent',
    });
    expect(lockRow(db, 'session-1')).toMatchObject({
      ownerId: 'session-delete:1',
      ownerKind: 'session-deletion',
    });
  });

  it('reports a Session without a deletion as not started', async () => {
    await expect(createTurns(createDb()).abandonSessionDeletion('session-1')).resolves.toEqual({
      status: 'not-started',
    });
  });

  it('is asked for by the deletion service, over the real lock row', async () => {
    const db = createDb();
    // A Session under maintenance cannot be deleted: the begin phase refuses it.
    insertLock(db, { sessionId: SESSION, ownerId: 'turn-lease:1', ownerKind: 'maintenance' });
    const calls: string[] = [];
    const operations = createSessionOperationGate();
    const service = createSessionTurnDeletionService({
      repository: createTurns(db),
      controller: {
        activeTurnId: () => undefined,
        abort: recorded(calls, 'abort', { status: 'not-running' }),
      },
      dispatcher: {
        quiesceSession: recorded(calls, 'quiesceSession', undefined),
        resumeSession: recorded(calls, 'resumeSession', undefined),
      },
      operations,
      beginProcessDeletion: recorded(calls, 'beginProcessDeletion', { status: 'started' }),
      completeProcessDeletion: () => calls.push('completeProcessDeletion'),
      disposeRuntimeSession: async () => undefined,
    });

    await expect(service.run(SESSION, cleanupStep(calls))).rejects.toThrow(LOCK_LOST);

    expect(lockRow(db, SESSION)).toMatchObject({
      ownerId: 'turn-lease:1',
      ownerKind: 'maintenance',
    });
    // The repository's own steps are the real ones and are not recorded here;
    // the lock row above is what shows that the ownership was given back.
    expect(calls).toEqual([
      'beginProcessDeletion',
      'quiesceSession',
      'abort',
      'completeProcessDeletion',
      'resumeSession',
    ]);
    expectOpen(operations);
  });
});
