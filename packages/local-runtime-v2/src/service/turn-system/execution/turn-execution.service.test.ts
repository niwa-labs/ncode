import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { _initFlightRecorderForTests } from '@mavis/logging';
import type { AgentHostTurnOutcome } from '@mavis/harness';
import type { TurnSubmissionPreparation } from '../contracts.js';
import { createSessionOperationGate } from '../lifecycle/session-operation-gate.js';
import { digestTurnInput } from './turn-input-identity.js';
import type { TurnRepository } from '../persistence/contracts.js';
import type { ExecutionCoordinator, TurnController } from './contracts.js';
import { createTurnController } from './turn-controller/turn.controller.js';
import {
  createTurnExecutionService,
  type TurnExecutionServiceOptions,
} from './turn-execution.service.js';

describe('user stop cascade trigger', () => {
  it('cascades an explicit user stop and hands the abort result to the follow-up', async () => {
    const fixture = harness();
    fixture.controller.abort.mockResolvedValue({ status: 'aborted', turnId: 'turn-1' });

    await fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' });

    expect(fixture.cascadeBegin).toHaveBeenCalledWith('session-1');
    expect(fixture.cascadeComplete).toHaveBeenCalledWith({
      status: 'aborted',
      turnId: 'turn-1',
    });
  });

  it('attributes stop.cascade Flight Recorder events to activeTurnId when abort omits turnId', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'turn-stop-flight-'));
    const tracePath = path.join(dir, 'flight.jsonl');
    _initFlightRecorderForTests({ NCODE_FLIGHT_RECORDER: tracePath });
    try {
      const fixture = harness();
      fixture.controller.activeTurnId.mockReturnValue('turn-active-7');
      fixture.controller.abort.mockResolvedValue({ status: 'aborted', turnId: 'turn-active-7' });

      await fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' });

      const events = readFileSync(tracePath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { kind: string; sessionId?: string; turnId?: string; data: Record<string, unknown> });
      expect(events).toEqual([
        expect.objectContaining({
          kind: 'stop.cascade',
          sessionId: 'session-1',
          turnId: 'turn-active-7',
          data: { outcome: 'started' },
        }),
        expect.objectContaining({
          kind: 'stop.cascade',
          sessionId: 'session-1',
          turnId: 'turn-active-7',
          data: { outcome: 'released', reason: 'aborted' },
        }),
      ]);
    } finally {
      _initFlightRecorderForTests({});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('opens the cascade before aborting, so a task driven terminal cannot slip a delivery through', async () => {
    const fixture = harness();
    const order: string[] = [];
    fixture.cascadeBegin.mockImplementation(() => {
      order.push('cascade-begin');
      return {
        accept: vi.fn(async () => undefined),
        markBoundary: vi.fn(),
        complete: vi.fn(() => {
          order.push('cascade-complete');
        }),
        cancel: vi.fn(),
      };
    });
    fixture.controller.abort.mockImplementation(async () => {
      order.push('abort');
      return { status: 'aborted', turnId: 'turn-1' };
    });

    await fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' });

    expect(order).toEqual(['cascade-begin', 'abort', 'cascade-complete']);
  });

  it.each(['session_leave', 'immediate_send', 'lifecycle', 'unknown', 'user'])(
    'does not cascade a %s abort',
    async (reason) => {
      const fixture = harness();
      fixture.controller.abort.mockResolvedValue({ status: 'aborted', turnId: 'turn-1' });

      await fixture.service.abort({ sessionId: 'session-1', reason });

      expect(fixture.cascadeBegin).not.toHaveBeenCalled();
    },
  );

  it('still cascades when the Turn is already gone (not-running)', async () => {
    // The Turn finished but background work can still be running.
    const fixture = harness();
    fixture.controller.abort.mockResolvedValue({ status: 'not-running' });

    await fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' });

    expect(fixture.cascadeComplete).toHaveBeenCalledWith({ status: 'not-running' });
  });

  it('does not open a window or cascade for a stop naming an older Turn', async () => {
    // A phone still showing the previous Turn stops it while a newer Turn runs.
    // The controller rejects that as turn-mismatch (409) before any side effect;
    // cascading would kill the background work of the Turn the user now sees.
    const fixture = harness();
    fixture.controller.activeTurnId.mockReturnValue('turn-new');
    fixture.controller.abort.mockResolvedValue({ status: 'turn-mismatch' });

    await expect(
      fixture.service.abort({ sessionId: 'session-1', turnId: 'turn-old', reason: 'user_stop' }),
    ).resolves.toEqual({ status: 'turn-mismatch' });

    expect(fixture.cascadeBegin).not.toHaveBeenCalled();
    expect(fixture.cascadeAccept).not.toHaveBeenCalled();
    expect(fixture.cascadeComplete).not.toHaveBeenCalled();
    expect(fixture.controller.abort).toHaveBeenCalledWith(
      expect.objectContaining({ turnId: 'turn-old', reason: 'user_stop' }),
    );
    expect(fixture.loggerInfo).toHaveBeenCalledWith(
      {
        event: 'user_stop_cascade_skipped',
        session_id: 'session-1',
        requested_turn_id: 'turn-old',
        active_turn_id: 'turn-new',
        reason: 'stale_turn_id',
      },
      expect.any(String),
    );
  });

  it.each([
    ['no turn id', undefined, 'turn-live'],
    ['the running turn id', 'turn-live', 'turn-live'],
    ['a turn id while nothing runs', 'turn-old', undefined],
  ] as const)('opens the cascade for a stop naming %s', async (_label, turnId, activeTurnId) => {
    const fixture = harness();
    fixture.controller.activeTurnId.mockReturnValue(activeTurnId);
    fixture.controller.abort.mockResolvedValue({ status: 'not-running' });

    await fixture.service.abort({
      sessionId: 'session-1',
      ...(turnId ? { turnId } : {}),
      reason: 'user_stop',
    });

    expect(fixture.cascadeBegin).toHaveBeenCalledWith('session-1');
    expect(fixture.loggerInfo).not.toHaveBeenCalled();
  });

  it('accepts once, after the caller onAccepted, when the controller accepts the stop', async () => {
    const fixture = harness();
    const order: string[] = [];
    const callerOnAccepted = vi.fn(async () => {
      order.push('caller-onAccepted');
    });
    fixture.cascadeAccept.mockImplementation(async () => {
      order.push('cascade-accept');
    });
    fixture.controller.abort.mockImplementation(async (input) => {
      // The controller runs `onAccepted` only after its identity check passed.
      await input.onAccepted?.();
      return { status: 'aborted', turnId: 'turn-1' };
    });

    await fixture.service.abort({
      sessionId: 'session-1',
      reason: 'user_stop',
      onAccepted: callerOnAccepted,
    });

    expect(callerOnAccepted).toHaveBeenCalledTimes(1);
    expect(fixture.cascadeAccept).toHaveBeenCalledTimes(1);
    expect(fixture.cascadeAccept).toHaveBeenCalledWith('controller_accepted');
    expect(order).toEqual(['caller-onAccepted', 'cascade-accept']);
    expect(fixture.cascadeComplete).toHaveBeenCalled();
  });

  it('accepts before cascading when nothing was running', async () => {
    // The controller never runs `onAccepted` for not-running, yet the Goal must be
    // paused before the cascade stops tasks, or it restarts on their wake-ups.
    const fixture = harness();
    const order: string[] = [];
    fixture.cascadeAccept.mockImplementation(async () => {
      order.push('accept');
    });
    fixture.cascadeComplete.mockImplementation(() => {
      order.push('complete');
    });
    fixture.controller.abort.mockResolvedValue({ status: 'not-running' });

    await fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' });

    expect(fixture.cascadeAccept).toHaveBeenCalledWith('not_running');
    expect(order).toEqual(['accept', 'complete']);
  });

  it('releases the window without cascading when a newer Turn wins the race', async () => {
    // Nothing was running at the identity check, so `begin` ran; a new Turn then
    // registered before the abort landed and the controller rejected the stop.
    const fixture = harness();
    fixture.controller.activeTurnId.mockReturnValue(undefined);
    fixture.controller.abort.mockResolvedValue({ status: 'turn-mismatch' });

    await expect(
      fixture.service.abort({ sessionId: 'session-1', turnId: 'turn-old', reason: 'user_stop' }),
    ).resolves.toEqual({ status: 'turn-mismatch' });

    expect(fixture.cascadeBegin).toHaveBeenCalled();
    // A rejected stop must not touch the Goal: nothing may run `accept`.
    expect(fixture.cascadeAccept).not.toHaveBeenCalled();
    expect(fixture.cascadeCancel).toHaveBeenCalledWith('turn_mismatch');
    expect(fixture.cascadeComplete).not.toHaveBeenCalled();
  });

  it('releases the cascade window and rethrows unchanged when the abort itself fails', async () => {
    // `begin` opened the delivery window before the abort. If the abort rejects,
    // `complete` never runs, so without an explicit release the window would pin
    // every later completion notice of this Session as `busy` forever.
    const fixture = harness();
    const failure = new Error('onAccepted blew up');
    fixture.controller.abort.mockRejectedValue(failure);

    await expect(
      fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' }),
    ).rejects.toBe(failure);

    expect(fixture.cascadeCancel).toHaveBeenCalledWith('abort_failed');
    expect(fixture.cascadeComplete).not.toHaveBeenCalled();
  });

  it('still rethrows the original abort error when releasing the cascade throws', async () => {
    const fixture = harness();
    const failure = new Error('abort failed');
    fixture.controller.abort.mockRejectedValue(failure);
    fixture.cascadeCancel.mockImplementation(() => {
      throw new Error('cancel contract violated');
    });

    await expect(
      fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' }),
    ).rejects.toBe(failure);
  });

  it('still aborts when the cascade hook itself fails', async () => {
    const fixture = harness();
    // `begin` is synchronous, so the failure must be a throw, not a rejection.
    fixture.cascadeBegin.mockImplementation(() => {
      throw new Error('cascade unavailable');
    });
    fixture.controller.abort.mockResolvedValue({ status: 'aborted', turnId: 'turn-1' });

    await expect(
      fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' }),
    ).resolves.toEqual({ status: 'aborted', turnId: 'turn-1' });
    expect(fixture.controller.abort).toHaveBeenCalled();
  });
});

describe('user stop cascade boundary', () => {
  it('fixes the boundary when the stopped Turn releases, while the Goal pause still runs', async () => {
    const fixture = harness();
    const order: string[] = [];
    const acceptStarted = deferred();
    const goalPause = deferred();
    fixture.cascadeAccept.mockImplementation(async () => {
      order.push('accept-started');
      acceptStarted.resolve();
      await goalPause.promise;
      order.push('accept-resolved');
    });
    fixture.cascadeMarkBoundary.mockImplementation((source) => {
      order.push(`mark:${source}`);
    });
    fixture.cascadeComplete.mockImplementation(() => {
      order.push('complete');
    });
    fixture.controller.abort.mockImplementation(async (input) => {
      const accepted = input.onAccepted?.();
      await acceptStarted.promise;
      input.onReleased?.();
      goalPause.resolve();
      await accepted;
      return { status: 'aborted', turnId: 'turn-1' };
    });
    const callerOnReleased = vi.fn(() => {
      order.push('caller-onReleased');
    });

    await fixture.service.abort({
      sessionId: 'session-1',
      reason: 'user_stop',
      onReleased: callerOnReleased,
    });

    expect(fixture.cascadeMarkBoundary).toHaveBeenCalledTimes(1);
    expect(order).toEqual([
      'accept-started',
      'mark:released',
      'caller-onReleased',
      'accept-resolved',
      'complete',
    ]);
  });

  it('fixes the boundary at the not-running report, before pausing the Goal', async () => {
    const fixture = harness();
    const order: string[] = [];
    fixture.cascadeMarkBoundary.mockImplementation((source) => {
      order.push(`mark:${source}`);
    });
    fixture.cascadeAccept.mockImplementation(async () => {
      order.push('accept');
    });
    fixture.cascadeComplete.mockImplementation(() => {
      order.push('complete');
    });
    fixture.controller.abort.mockResolvedValue({ status: 'not-running' });

    await fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' });

    expect(fixture.cascadeMarkBoundary).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['mark:not_running', 'accept', 'complete']);
  });

  it('never fixes a boundary for a stop that was rejected or failed', async () => {
    const rejected = harness();
    rejected.controller.abort.mockResolvedValue({ status: 'turn-mismatch' });
    await rejected.service.abort({
      sessionId: 'session-1',
      turnId: 'turn-old',
      reason: 'user_stop',
    });

    const failed = harness();
    failed.controller.abort.mockRejectedValue(new Error('abort failed'));
    await expect(
      failed.service.abort({ sessionId: 'session-1', reason: 'user_stop' }),
    ).rejects.toThrow('abort failed');

    for (const fixture of [rejected, failed]) {
      expect(fixture.cascadeMarkBoundary).not.toHaveBeenCalled();
      expect(fixture.cascadeComplete).not.toHaveBeenCalled();
    }
  });

  it('logs a failing boundary mark and still completes the stop', async () => {
    const fixture = harness();
    fixture.cascadeMarkBoundary.mockImplementation(() => {
      throw new Error('mark broke');
    });
    fixture.controller.abort.mockResolvedValue({ status: 'not-running' });

    await expect(
      fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' }),
    ).resolves.toEqual({ status: 'not-running' });

    expect(fixture.cascadeAccept).toHaveBeenCalledWith('not_running');
    expect(fixture.cascadeComplete).toHaveBeenCalledWith({ status: 'not-running' });
    expect(fixture.loggerInfo).toHaveBeenCalledWith(
      {
        event: 'user_stop_cascade_mark_boundary_failed',
        session_id: 'session-1',
        boundary_source: 'not_running',
        error: 'mark broke',
      },
      expect.any(String),
    );
  });

  it('adds no release hook to an abort that does not cascade', async () => {
    const fixture = harness();
    fixture.controller.abort.mockResolvedValue({ status: 'aborted', turnId: 'turn-1' });

    await fixture.service.abort({ sessionId: 'session-1', reason: 'session_leave' });

    expect(fixture.controller.abort).toHaveBeenCalledWith(
      expect.not.objectContaining({ onReleased: expect.anything() }),
    );
  });
});

describe('user stop of a Turn owned by another Runtime', () => {
  it('neither pauses the Goal nor sweeps background work it never reached', async () => {
    const fixture = harness();
    fixture.controller.abort.mockResolvedValue({ status: 'not-running' });
    fixture.repository.findActiveTurn.mockResolvedValue({
      turnId: 'turn-foreign',
      busyReason: 'turn',
      ownedByOtherRuntime: true,
    });

    await expect(
      fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' }),
    ).resolves.toEqual({ status: 'not-running' });

    expect(fixture.cascadeAccept).not.toHaveBeenCalled();
    expect(fixture.cascadeComplete).not.toHaveBeenCalled();
    expect(fixture.cascadeCancel).toHaveBeenCalledWith('owned_by_other_runtime');
  });

  it('keeps stopping leftover work when the active Turn is local or absent', async () => {
    for (const findActiveTurn of [
      async () => undefined,
      async () => ({ turnId: 'turn-local', busyReason: 'turn' as const }),
    ]) {
      const fixture = harness();
      fixture.controller.abort.mockResolvedValue({ status: 'not-running' });
      fixture.repository.findActiveTurn.mockImplementation(findActiveTurn);

      await fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' });

      expect(fixture.cascadeAccept).toHaveBeenCalledWith('not_running');
      expect(fixture.cascadeComplete).toHaveBeenCalledWith({ status: 'not-running' });
      expect(fixture.cascadeCancel).not.toHaveBeenCalled();
    }
  });

  it('fails closed with a retryable ownership lookup error and releases the cascade when findActiveTurn throws', async () => {
    const fixture = harness();
    fixture.controller.abort.mockResolvedValue({ status: 'not-running' });
    const cause = new Error('database busy');
    fixture.repository.findActiveTurn.mockRejectedValue(cause);

    await expect(
      fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' }),
    ).rejects.toMatchObject({
      name: 'TurnOwnershipLookupError',
      code: 'TURN_OWNERSHIP_LOOKUP_FAILED',
      retryable: true,
      status: 503,
      cause,
    });

    expect(fixture.cascadeAccept).not.toHaveBeenCalled();
    expect(fixture.cascadeComplete).not.toHaveBeenCalled();
    expect(fixture.cascadeCancel).toHaveBeenCalledWith('ownership_lookup_failed');
    expect(fixture.loggerInfo).toHaveBeenCalledWith(
      {
        event: 'user_stop_cascade_skipped',
        session_id: 'session-1',
        reason: 'ownership_lookup_failed',
        error: 'database busy',
      },
      expect.any(String),
    );
  });
});

describe('startAcceptedTurn synchronous preDelivery.accept', () => {
  it('registers synchronously without yielding when preDelivery.accept returns undefined', async () => {
    const fixture = harness();
    const events: string[] = [];
    fixture.controller.register.mockImplementation(() => {
      events.push('register');
      return {
        sessionId: 'session-1',
        turnId: 'turn-1',
        leaseId: 'lease-1',
        acceptedSequence: 1,
        acceptedAtMs: 100,
        busyReason: 'turn' as const,
        signal: new AbortController().signal,
      };
    });

    const result = await fixture.service.submit({
      kind: 'direct',
      sessionId: 'session-1',
      input: { text: 'hello' },
      genuineUserQueryText: 'hello',
      inputDigest: digestTurnInput({
        input: { text: 'hello' },
        provenance: { source: 'api', routingFingerprint: 'sync-pre-delivery' },
      }),
      provenance: { source: 'api', routingFingerprint: 'sync-pre-delivery' },
      preDelivery: {
        accept: () => {
          events.push('preDelivery.accept');
          queueMicrotask(() => events.push('microtask'));
          return undefined;
        },
      },
    });

    expect(result).toMatchObject({ accepted: true, turnId: 'turn-1' });
    expect(events.slice(0, 2)).toEqual(['preDelivery.accept', 'register']);
  });
});

function harness() {
  const commit = vi.fn(async () => undefined);
  const rollback = vi.fn(async () => undefined);
  const compensate = vi.fn(async () => undefined);
  const preparation = {
    commit,
    rollback,
    compensate,
    prepare: vi.fn<TurnSubmissionPreparation['prepare']>(async () => ({
      status: 'ready',
      commit,
      rollback,
      compensate,
    })),
  };
  const repository = {
    tryAcquireSessionMaintenance: vi.fn<TurnRepository['tryAcquireSessionMaintenance']>(
      async () => undefined,
    ),
    renewSessionMaintenance: vi.fn<TurnRepository['renewSessionMaintenance']>(async () => true),
    releaseSessionMaintenance: vi.fn<TurnRepository['releaseSessionMaintenance']>(
      async () => undefined,
    ),
    admit: vi.fn<TurnRepository['admit']>(async () => ({
      status: 'accepted',
      leaseId: 'lease-1',
      acceptedSequence: 1,
      acceptedAtMs: 100,
    })),
    renew: vi.fn<TurnRepository['renew']>(async () => true),
    settle: vi.fn<TurnRepository['settle']>(async ({ outcome }) => ({
      status: 'settled',
      completedAtMs: 100,
      outcome,
    })),
    recoverExpired: vi.fn<TurnRepository['recoverExpired']>(async () => ({
      released: false,
      terminalFacts: [],
    })),
    recoverProcessRestart: vi.fn<TurnRepository['recoverProcessRestart']>(async () => ({
      recovered: [],
      terminalFacts: [],
    })),
    findActiveTurn: vi.fn<TurnRepository['findActiveTurn']>(async () => undefined),
    findLatestTurnActivity: vi.fn<TurnRepository['findLatestTurnActivity']>(async () => undefined),
    preparePluginHookSessionOwnership: vi.fn<TurnRepository['preparePluginHookSessionOwnership']>(
      async () => undefined,
    ),
    activatePluginHookSessionOwnership: vi.fn<TurnRepository['activatePluginHookSessionOwnership']>(
      async () => undefined,
    ),
    findLatestPluginHookSessionOwnership: vi.fn<
      TurnRepository['findLatestPluginHookSessionOwnership']
    >(async () => undefined),
    tryClaimPluginHookSessionEnd: vi.fn<TurnRepository['tryClaimPluginHookSessionEnd']>(
      async () => ({ status: 'claimed' }),
    ),
    completePluginHookSessionEnd: vi.fn<TurnRepository['completePluginHookSessionEnd']>(
      async () => true,
    ),
    findReceipt: vi.fn<TurnRepository['findReceipt']>(async () => undefined),
    findSteeringReceipt: vi.fn<TurnRepository['findSteeringReceipt']>(async () => undefined),
    reserveSteeringReceipt: vi.fn<TurnRepository['reserveSteeringReceipt']>(async () => ({
      status: 'not-accepted',
    })),
    releaseSteeringReceipt: vi.fn<TurnRepository['releaseSteeringReceipt']>(async () => undefined),
    findClientRequestBindings: vi.fn<TurnRepository['findClientRequestBindings']>(async () => []),
    revokeAdmission: vi.fn<TurnRepository['revokeAdmission']>(async () => true),
    beginSessionDeletion: vi.fn<TurnRepository['beginSessionDeletion']>(async () => ({
      status: 'quiescent',
    })),
    readSessionDeletion: vi.fn<TurnRepository['readSessionDeletion']>(async () => ({
      status: 'not-started',
    })),
    isSessionDeleting: vi.fn<TurnRepository['isSessionDeleting']>(async () => false),
    deleteSessionData: vi.fn<TurnRepository['deleteSessionData']>(async () => undefined),
    completeSessionDeletion: vi.fn<TurnRepository['completeSessionDeletion']>(
      async () => undefined,
    ),
    isAcceptedInTransaction: vi.fn<TurnRepository['isAcceptedInTransaction']>(() => true),
    markAcknowledgedInTransaction: vi.fn<TurnRepository['markAcknowledgedInTransaction']>(),
  };
  const lease = {
    sessionId: 'session-1',
    turnId: 'turn-1',
    leaseId: 'lease-1',
    acceptedSequence: 1,
    acceptedAtMs: 100,
    busyReason: 'turn' as const,
    signal: new AbortController().signal,
  };
  const controller = {
    register: vi.fn(() => lease),
    tryEnterAdmission: vi.fn<TurnController['tryEnterAdmission']>(() => ({
      release: () => undefined,
    })),
    abort: vi.fn<TurnController['abort']>(async () => ({ status: 'not-running' })),
    steerActiveTurn: vi.fn<TurnController['steerActiveTurn']>(async () => ({
      status: 'not-running',
    })),
    steerToolResultTail: vi.fn<TurnController['steerToolResultTail']>(async () => ({
      status: 'not-running',
    })),
    beginClose: vi.fn<TurnController['beginClose']>(() => ({ closed: true })),
    complete: vi.fn<TurnController['complete']>(),
    activeTurnId: vi.fn<TurnController['activeTurnId']>(() => undefined),
    close: vi.fn<TurnController['close']>(async () => undefined),
  };
  const completion: Promise<AgentHostTurnOutcome> = Promise.resolve({ status: 'completed' });
  const coordinator = {
    startTurn: vi.fn<ExecutionCoordinator['startTurn']>(async () => ({ completion })),
    failTurn: vi.fn<ExecutionCoordinator['failTurn']>(async ({ error }) => ({
      completion: Promise.resolve({ status: 'failed', error }),
    })),
    failAdmission: vi.fn<ExecutionCoordinator['failAdmission']>(async ({ error }) => ({
      completion: Promise.resolve({ status: 'failed', error }),
    })),
    compact: vi.fn<ExecutionCoordinator['compact']>(async () => ({
      status: 'unchanged',
      reason: 'nothing-to-compact',
    })),
  };
  const sessionPreparation = { projectStarted: vi.fn(async () => undefined) };
  const failures = { project: vi.fn(async () => undefined) };
  const operations = createSessionOperationGate();
  const onInterruptSendReleased = vi.fn(async () => undefined);
  const cascadeComplete = vi.fn();
  const cascadeCancel = vi.fn();
  const cascadeAccept = vi.fn(async () => undefined);
  const loggerInfo = vi.fn();
  // `begin` is synchronous by contract: the delivery window must be open before
  // the abort, so the service never awaits the handle it returns.
  const cascadeMarkBoundary = vi.fn();
  const cascadeBegin = vi.fn(() => ({
    accept: cascadeAccept,
    markBoundary: cascadeMarkBoundary,
    complete: cascadeComplete,
    cancel: cascadeCancel,
  }));
  const options = {
    repository,
    controller: controller as unknown as TurnController,
    coordinator,
    operations,
    onInterruptSendReleased,
    sessions: { has: vi.fn(async () => true) },
    submissionPreparation: preparation,
    preparation: sessionPreparation,
    failures,
    nowMs: () => 1,
    makeTurnId: () => 'turn-1',
    userStop: { begin: cascadeBegin },
    logger: { info: loggerInfo },
  } satisfies TurnExecutionServiceOptions;
  return {
    repository,
    controller,
    coordinator,
    operations,
    preparation,
    sessionPreparation,
    failures,
    onInterruptSendReleased,
    cascadeBegin,
    cascadeComplete,
    cascadeCancel,
    cascadeAccept,
    cascadeMarkBoundary,
    loggerInfo,
    service: createTurnExecutionService(options),
  };
}

describe('queue-deferred manual compaction (wave-0 item 0.6, FIFO)', () => {
  function compactionInput() {
    return { sessionId: 'session-1', reason: 'ui_request' } as Parameters<
      TurnExecutionService['requestCompaction']
    >[0];
  }

  it('a /compact blocked by the queue fence stands at the back of the queue (queue-deferred, not a 409 refusal)', async () => {
    const fixture = harness();
    fixture.repository.admit.mockResolvedValueOnce({
      status: 'rejected',
      reason: 'priority-blocked',
    });
    const result = await fixture.service.requestCompaction(compactionInput());
    expect(result).toEqual({ accepted: false, reason: 'queue-deferred' });
    expect(fixture.coordinator.compact).not.toHaveBeenCalled();
  });

  it('a /compact blocked by a live compaction lease is deferred the same way', async () => {
    const fixture = harness();
    fixture.repository.admit.mockResolvedValueOnce({
      status: 'rejected',
      reason: 'compaction-active',
    });
    const result = await fixture.service.requestCompaction(compactionInput());
    expect(result).toEqual({ accepted: false, reason: 'queue-deferred' });
  });

  it('the release re-run admits and executes the deferred compaction once', async () => {
    const fixture = harness();
    fixture.repository.admit.mockResolvedValueOnce({
      status: 'rejected',
      reason: 'priority-blocked',
    });
    await fixture.service.requestCompaction(compactionInput());
    expect(fixture.repository.admit).toHaveBeenCalledTimes(1);

    // The fence clears: the released-signal retry re-admits and the
    // compaction RUNS (fire-and-forget; the outcome lands in the log).
    await fixture.service.runDeferredCompactions('session-1');
    expect(fixture.repository.admit).toHaveBeenCalledTimes(2);
    expect(fixture.coordinator.compact).toHaveBeenCalledTimes(1);
    await fixture.service.runDeferredCompactions('session-1');
    expect(fixture.repository.admit).toHaveBeenCalledTimes(2); // consumed exactly once
    expect(fixture.loggerInfo).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'context_compaction_deferred_completed' }),
      'A queue-deferred manual compaction completed.',
    );
  });

  it('a retry while the fence still blocks keeps the compaction pending', async () => {
    const fixture = harness();
    fixture.repository.admit.mockResolvedValueOnce({
      status: 'rejected',
      reason: 'priority-blocked',
    });
    await fixture.service.requestCompaction(compactionInput());

    fixture.repository.admit.mockResolvedValueOnce({
      status: 'rejected',
      reason: 'priority-blocked',
    });
    await fixture.service.runDeferredCompactions('session-1');
    expect(fixture.coordinator.compact).not.toHaveBeenCalled();

    // The next release retries again.
    await fixture.service.runDeferredCompactions('session-1');
    expect(fixture.coordinator.compact).toHaveBeenCalledTimes(1);
  });

  it('an admitted /compact clears any pending deferred compaction (the fresh request wins)', async () => {
    const fixture = harness();
    fixture.repository.admit.mockResolvedValueOnce({
      status: 'rejected',
      reason: 'priority-blocked',
    });
    await fixture.service.requestCompaction(compactionInput());

    await fixture.service.requestCompaction(compactionInput());
    expect(fixture.coordinator.compact).toHaveBeenCalledTimes(1);
    await fixture.service.runDeferredCompactions('session-1');
    expect(fixture.repository.admit).toHaveBeenCalledTimes(2); // no extra run
  });
});

// A cancelled `/compact` names the kind of entry it may stop (`busyReason`),
// so that it can never hit a Turn that took the session after the compaction
// ended.
describe('a stop that names the kind of entry it stops', () => {
  function stop() {
    return {
      sessionId: 'session-1',
      reason: 'compaction_cancel',
      busyReason: 'compaction' as const,
    };
  }

  it('goes to the controller alone: no pending submission is stopped and the stop cascade does not open', async () => {
    const fixture = harness();
    fixture.controller.activeTurnId.mockReturnValue('compact-1');

    const result = await fixture.service.abort({ ...stop(), reason: 'user_stop' });

    expect(result).toEqual({ status: 'not-running' }); // the stub controller's answer
    expect(fixture.controller.abort).toHaveBeenCalledWith({
      sessionId: 'session-1',
      reason: 'user_stop',
      busyReason: 'compaction',
    });
    expect(fixture.cascadeBegin, 'a kinded stop never cascades').not.toHaveBeenCalled();
  });

  it('the controller leaves an entry of another kind alone and answers a mismatch', async () => {
    const controller = createTurnController({ renew: async () => true, renewalIntervalMs: 60_000 });
    const turn = controller.register({
      sessionId: 'session-1',
      turnId: 'turn-1',
      leaseId: 'lease-1',
      acceptedSequence: 1,
      acceptedAtMs: 1,
      busyReason: 'turn',
    });

    expect(await controller.abort(stop())).toEqual({ status: 'turn-mismatch' });
    expect(turn.signal.aborted, 'the Turn keeps running').toBe(false);
    controller.complete(turn);

    const compact = controller.register({
      sessionId: 'session-1',
      turnId: 'compact-1',
      leaseId: 'lease-2',
      acceptedSequence: 2,
      acceptedAtMs: 2,
      busyReason: 'compaction',
    });
    const stopping = controller.abort(stop());
    expect(compact.signal.aborted, 'the compaction lease is stopped').toBe(true);
    expect(compact.signal.reason).toBe('compaction_cancel');
    controller.complete(compact);
    expect(await stopping).toEqual({ status: 'aborted', turnId: 'compact-1' });
    await controller.close();
  });
});

function deferred() {
  let resolvePromise: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: () => resolvePromise?.() };
}

function deferredValue<T>(value: T) {
  let resolvePromise: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: () => resolvePromise?.(value) };
}
