import { createLogger } from '@mavis/logging';
import { KeyedOperationLane } from '@mavis/shared/keyed-operation-lane';

import type { TurnController } from '../execution/contracts.js';
import type { TurnRepository } from '../persistence/contracts.js';
import type { QueueDispatcher } from '../queue.dispatcher.js';
import type { SessionTurnDeletionCapability } from './contracts.js';
import { type SessionOperationGate } from './session-operation-gate.js';

const log = createLogger('mcode:turn');

export interface SessionTurnDeletionServiceOptions {
  readonly repository: Pick<
    TurnRepository,
    | 'beginSessionDeletion'
    | 'readSessionDeletion'
    | 'abandonSessionDeletion'
    | 'deleteSessionData'
    | 'completeSessionDeletion'
  >;
  readonly controller: Pick<TurnController, 'abort' | 'activeTurnId'>;
  readonly dispatcher: Pick<QueueDispatcher, 'quiesceSession' | 'resumeSession'>;
  readonly operations: SessionOperationGate;
  readonly beginProcessDeletion: (
    sessionId: string,
  ) => Promise<{ readonly status: 'started' | 'already-deleting' | 'not-found' }>;
  readonly completeProcessDeletion: (sessionId: string) => void;
  readonly disposeRuntimeSession: (sessionId: string) => Promise<void>;
}

export function createSessionTurnDeletionService(
  options: SessionTurnDeletionServiceOptions,
): SessionTurnDeletionCapability {
  const lane = new KeyedOperationLane<string>();

  return {
    run: (sessionId, cleanup) =>
      lane.run(sessionId, async () => {
        const gate = await options.beginProcessDeletion(sessionId);
        if (gate.status === 'not-found') {
          await options.repository.completeSessionDeletion(sessionId);
          options.operations.release(sessionId);
          return;
        }
        // Only the begin phase is undone when it fails. From the first step
        // after it the Session's data is being removed and there is no way back.
        await beginDeletion(options, sessionId);
        await options.disposeRuntimeSession(sessionId);
        await options.repository.deleteSessionData(sessionId);
        await cleanup();
        await options.repository.completeSessionDeletion(sessionId);
        options.completeProcessDeletion(sessionId);
        options.operations.release(sessionId);
      }),
  };
}

/**
 * Fences the Session for deletion and waits until its Turn is quiescent.
 *
 * A failure in any of these steps is undone before it reaches the caller, so
 * that a Session whose deletion did not start is not left closed as deleting.
 */
async function beginDeletion(
  options: SessionTurnDeletionServiceOptions,
  sessionId: string,
): Promise<void> {
  const operationDrain = options.operations.block(sessionId);
  const dispatchDrain = options.dispatcher.quiesceSession(sessionId);
  try {
    await options.repository.beginSessionDeletion(sessionId);
    await Promise.all([operationDrain, dispatchDrain]);
    await requireQuiescentTurn(options, sessionId);
  } catch (error) {
    try {
      await reopenSession(options, sessionId, [operationDrain, dispatchDrain]);
    } catch (rollbackError) {
      log.warn('Could not reopen the Session after its deletion failed before cleanup', {
        sessionId,
        error: errorMessage(rollbackError),
      });
    }
    throw error;
  }
}

/**
 * Undoes the begin phase. The drains are awaited whatever they ended with. The
 * in-memory marks are cleared and the queue resumed only once the durable
 * ownership is back to a Session that is not deleting: a deletion fence that
 * stays in place keeps the Session closed, as before this rollback existed.
 */
async function reopenSession(
  options: SessionTurnDeletionServiceOptions,
  sessionId: string,
  drains: readonly Promise<void>[],
): Promise<void> {
  await Promise.allSettled(drains);
  const state = await options.repository.abandonSessionDeletion(sessionId);
  if (state.status !== 'not-started') return;
  options.completeProcessDeletion(sessionId);
  options.operations.release(sessionId);
  void resumeQueue(options, sessionId);
}

async function resumeQueue(
  options: SessionTurnDeletionServiceOptions,
  sessionId: string,
): Promise<void> {
  try {
    await options.dispatcher.resumeSession(sessionId);
  } catch (error) {
    log.warn('Could not drain the Queue of a Session reopened after its deletion failed', {
      sessionId,
      error: errorMessage(error),
    });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function requireQuiescentTurn(
  options: SessionTurnDeletionServiceOptions,
  sessionId: string,
): Promise<void> {
  const activeTurnId = options.controller.activeTurnId(sessionId);
  const abort = await options.controller.abort({
    sessionId,
    ...(activeTurnId ? { turnId: activeTurnId } : {}),
    reason: 'session-delete',
  });
  if (abort.status === 'abort-timeout') {
    throw new Error(
      `Active Turn did not release before Session deletion: ${sessionId}/${abort.turnId}`,
    );
  }
  const durable = await options.repository.readSessionDeletion(sessionId);
  const remainingTurnId = options.controller.activeTurnId(sessionId);
  if (durable.status === 'active' || remainingTurnId) {
    throw new Error(
      `Active Turn did not reach deletion quiescence: ${sessionId}/${
        durable.status === 'active' ? durable.turnId : remainingTurnId
      }`,
    );
  }
  if (durable.status !== 'quiescent') {
    throw new Error(`Turn deletion lock was lost: ${sessionId}`);
  }
}
