import { describe, expect, it, vi } from 'vitest';

import type {
  TuiActiveRunSnapshot,
  TuiQueuedMessage,
  TuiRuntimeEvent,
} from '../../../../../src/runtime/port.js';
import type { TuiObservability } from '../../../../../src/observability/index.js';
import { TuiRuntimeEventFlow } from '../../../../../src/tui/controller/runtime/runtime-event-flow.js';
import { normalizeTuiRuntimeEvent } from '../../../../../src/runtime/event-normalizer.js';
import { resolveTuiRuntimeFailure } from '../../../../../src/tui/controller/runtime/runtime-error-presentation.js';
import { OUTPUT_LIMIT_EXHAUSTED_SUMMARY } from '../../../../../src/user-facing-failure.js';
import {
  createTuiState,
  TuiRunProjection,
  TuiEffectRunner,
  TuiStateStore,
} from '../../../../../src/tui/state/index.js';
import { TranscriptStore } from '../../../../../src/tui/transcript/store.js';
import { TuiTurnStartLedger } from '../../../../../src/tui/controller/run/turn-start-ledger.js';

function lifecycle(
  type: 'session.start' | 'session.finish' | 'session.error' | 'session.abort',
  turnId: string,
): TuiRuntimeEvent {
  return {
    type,
    timestampMs: 100,
    source: 'runtime',
    sessionId: 'session-1',
    turnId,
    queueItemIds: [],
  };
}

function activeRun(
  state: TuiActiveRunSnapshot['state'],
  turnId?: string,
): TuiActiveRunSnapshot {
  return {
    schemaVersion: 1,
    sessionId: 'session-1',
    state,
    ...(turnId ? { turnId } : {}),
    actions: {
      steer: false,
    },
  };
}

function queued(status: string): TuiQueuedMessage {
  return { itemId: `item-${status}`, sessionId: 'session-1', status };
}

function createObservability(): {
  observability: TuiObservability;
  recordRunLifecycle: ReturnType<typeof vi.fn>;
} {
  const recordRunLifecycle = vi.fn();
  return {
    recordRunLifecycle,
    observability: {
      recordStartup: vi.fn(),
      recordAccess: vi.fn(),
      recordEventStream: vi.fn(),
      recordTerminal: vi.fn(),
      recordProcessStop: vi.fn(),
      observeRender: vi.fn(),
      recordRunLifecycle,
      snapshot: vi.fn(),
      flush: vi.fn(async () => undefined),
    } as unknown as TuiObservability,
  };
}

function createFixture(options?: {
  currentControllerTurnId?: () => string | undefined;
  runtimeActiveRun?: () => Promise<TuiActiveRunSnapshot>;
  queuedMessages?: () => Promise<TuiQueuedMessage[]>;
  interactionContinuesTurn?: (sessionId: string, turnId: string) => boolean;
  observability?: TuiObservability;
  terminalReconciliationTimeoutMs?: number;
  refreshSessionMetadataImpl?: () => Promise<void>;
  resumeQueueAfterTurnTerminal?: () => Promise<boolean>;
  onDaemonReconcileNeeded?: (listener: () => void) => () => void;
  sessionOwnership?: (sessionId: string) =>
    | {
        readonly sessionId: string;
        readonly isMaster: boolean;
        readonly otherWindows: number;
        readonly pendingDecision?: 'permission' | 'questionnaire' | null;
      }
    | undefined;
}) {
  const stateStore = new TuiStateStore(createTuiState());
  stateStore.dispatch({ type: 'session/activate', sessionId: 'session-1' });
  const effectRunner = new TuiEffectRunner(
    async (effect) => ({
      type: 'connection/sessionReconciled',
      sessionId: effect.sessionId,
    }),
    (action) => stateStore.dispatch(action),
  );
  const refreshQueue = vi.fn(async () => []);
  const activeRunFlow = {
    refresh: vi.fn(async () => undefined),
    currentSnapshot: vi.fn(() => activeRun('idle')),
  };
  const stateCoordinator = {
    project: vi.fn(),
  };
  const sessionFlow = {
    reconcileRuntimeEvent: vi.fn(async () => undefined),
  };
  const delegationFlow = {
    handleRuntimeEvent: vi.fn(async () => undefined),
    handleSettledRuntimeEvent: vi.fn(),
    refresh: vi.fn(async () => undefined),
  };
  const interactionFlow = {
    handleRuntimeEvent: vi.fn(async () => false),
    replaceFromActiveSession: vi.fn(),
    hasPending: vi.fn(() => false),
    continuesTurn: vi.fn(options?.interactionContinuesTurn ?? (() => false)),
    recover: vi.fn(async () => undefined),
  };
  const runProjection = new TuiRunProjection();
  const runtime = {
    getActiveRun:
      options?.runtimeActiveRun ?? vi.fn(async () => activeRun('idle')),
    listQueuedMessages: options?.queuedMessages ?? vi.fn(async () => []),
    watchEvents: async function* watchEvents(signal: AbortSignal) {
      const event = await new Promise<TuiRuntimeEvent | undefined>(
        (resolve) => {
          signal.addEventListener('abort', () => resolve(undefined), {
            once: true,
          });
        },
      );
      if (event) yield event;
    },
    watchSessionTurn: async function* watchSessionTurn() {},
  };
  const settleRuntimeTurnProjection = vi.fn();
  const reconcileOwnerHistory = vi.fn(async () => true);
  const resetActiveTurnOutputRate = vi.fn();
  const transcript = new TranscriptStore();
  const onCompactingChanged = vi.fn();
  const turnStarts = new TuiTurnStartLedger();
  const controller = {
    snapshot: vi.fn(() => ({
      session: { sessionId: 'session-1' },
      activeTurnId: options?.currentControllerTurnId?.(),
    })),
    reconcileCompletedForegroundTurn: vi.fn(() => false),
    refreshCurrentSessionHistory: vi.fn(async () => undefined),
    refreshSessionMetadata:
      options?.refreshSessionMetadataImpl ?? vi.fn(async () => undefined),
    beginRuntimeTurn: vi.fn(),
    recordTurnStart: (turnId: string, timestampMs: number) =>
      turnStarts.record(turnId, timestampMs),
    turnStartedAtMs: (turnId: string) => turnStarts.get(turnId),
    applyRuntimeTurnEvent: vi.fn(),
    runtimeTurnSettlement: {
      settle: vi.fn(async () => undefined),
      settleProjection: settleRuntimeTurnProjection,
      enabled: vi.fn(() => false),
      prepare: vi.fn((sessionId: string, turnId: string, status: string) => ({
        sessionId,
        turnId,
        status,
      })),
      publish: vi.fn(async () => undefined),
    },
    latestDurableMessageId: vi.fn(() => 'message-anchor'),
    reconcileOwnerHistory,
    resetActiveTurnOutputRate,
    refreshStatusMetricsNow: vi.fn(),
    refreshSessionUsageNow: vi.fn(),
  };
  const flow = new TuiRuntimeEventFlow({
    runtime: runtime as never,
    controller: controller as never,
    stateStore,
    effectRunner,
    stateCoordinator: stateCoordinator as never,
    sessionFlow: sessionFlow as never,
    delegationFlow: delegationFlow as never,
    activeRunFlow: activeRunFlow as never,
    interactionFlow: interactionFlow as never,
    runProjection,
    releaseQueueItem: vi.fn(async () => undefined),
    transcript,
    refreshQueue,
    projectQueueItem: vi.fn(),
    restoreFailedQueueItem: vi.fn(),
    ...(options?.resumeQueueAfterTurnTerminal
      ? { resumeQueueAfterTurnTerminal: options.resumeQueueAfterTurnTerminal }
      : {}),
    onLlmRetryChanged: vi.fn(),
    onCompactingChanged,
    onRetryAvailabilityChanged: vi.fn(),
    goalFlow: { project: vi.fn(), refresh: vi.fn(async () => undefined) },
    updateFollowUpPanel: vi.fn(),
    onChanged: vi.fn(),
    append: vi.fn(),
    isStopped: () => false,
    queueEnabled: true,
    ...(options?.observability ? { observability: options.observability } : {}),
    staleRunCheckIntervalMs: 0,
    notify: vi.fn(),
    ...(options?.onDaemonReconcileNeeded
      ? { onDaemonReconcileNeeded: options.onDaemonReconcileNeeded }
      : {}),
    ...(options?.sessionOwnership ? { sessionOwnership: options.sessionOwnership } : {}),
    ...(options?.terminalReconciliationTimeoutMs !== undefined
      ? { terminalReconciliationTimeoutMs: options.terminalReconciliationTimeoutMs }
      : {}),
  });

  return {
    flow,
    controller,
    append: (flow as unknown as { options: { append: (content: string, kind?: string) => void } }).options.append,
    runtime,
    runProjection,
    activeRunFlow,
    interactionFlow,
    refreshQueue,
    settleRuntimeTurnProjection,
    reconcileOwnerHistory,
    resetActiveTurnOutputRate,
    transcript,
    onCompactingChanged,
  };
}

async function handle(
  flow: TuiRuntimeEventFlow,
  event: TuiRuntimeEvent,
): Promise<void> {
  await (
    flow as unknown as {
      handle(runtimeEvent: TuiRuntimeEvent): Promise<void>;
    }
  ).handle(event);
}

describe('TuiRuntimeEventFlow stale-run safety net', () => {
  it('clears an adopted Runtime Turn after two consecutive settled Runtime reads', async () => {
    const { observability, recordRunLifecycle } = createObservability();
    const fixture = createFixture({
      observability,
      runtimeActiveRun: vi.fn(async () => activeRun('terminal')),
      queuedMessages: vi.fn(async () => [queued('queued')]),
    });
    fixture.flow.adoptRuntimeTurn('session-1', 'turn-stale', 100);
    expect(fixture.runProjection.snapshot().latestRuntimeTurnId).toBe(
      'turn-stale',
    );

    await expect(fixture.flow.reconcileStaleRun()).resolves.toBe(false);
    expect(fixture.runProjection.snapshot().latestRuntimeTurnId).toBe(
      'turn-stale',
    );

    await expect(fixture.flow.reconcileStaleRun()).resolves.toBe(true);
    expect(
      fixture.runProjection.snapshot().latestRuntimeTurnId,
    ).toBeUndefined();
    expect(fixture.settleRuntimeTurnProjection).toHaveBeenCalledWith(
      'turn-stale',
      'succeeded',
    );
    expect(fixture.reconcileOwnerHistory).toHaveBeenCalledWith(false);
    expect(fixture.activeRunFlow.refresh).toHaveBeenCalledWith(true);
    expect(recordRunLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'stale-run-reconciled',
        sessionId: 'session-1',
        projectedTurnId: 'turn-stale',
        runtimeState: 'terminal',
        queuedCount: 1,
      }),
    );
    fixture.flow.stop();
  });

  it('keeps the projected run while Runtime still reports running work or a Queue handoff', async () => {
    const reads: Array<{
      run: TuiActiveRunSnapshot;
      queue: TuiQueuedMessage[];
    }> = [
      { run: activeRun('idle'), queue: [] },
      { run: activeRun('running', 'turn-next'), queue: [] },
      { run: activeRun('idle'), queue: [] },
      { run: activeRun('idle'), queue: [queued('accepted')] },
      { run: activeRun('decision-blocked', 'turn-stale'), queue: [] },
    ];
    let read = 0;
    const fixture = createFixture({
      runtimeActiveRun: vi.fn(
        async () => reads[Math.min(read, reads.length - 1)]!.run,
      ),
      queuedMessages: vi.fn(
        async () => reads[Math.min(read++, reads.length - 1)]!.queue,
      ),
    });
    fixture.runProjection.markRecoveredTurn('turn-stale');

    for (let index = 0; index < reads.length; index += 1) {
      await expect(fixture.flow.reconcileStaleRun()).resolves.toBe(false);
    }
    expect(fixture.runProjection.snapshot().latestRuntimeTurnId).toBe(
      'turn-stale',
    );
    expect(fixture.settleRuntimeTurnProjection).not.toHaveBeenCalled();
    fixture.flow.stop();
  });

  it('keeps the projected run while an accepted Queue handoff is not yet Runtime-visible', async () => {
    const fixture = createFixture({
      runtimeActiveRun: vi.fn(async () => activeRun('idle')),
      queuedMessages: vi.fn(async () => []),
    });
    fixture.runProjection.markRecoveredTurn('turn-stale');
    fixture.runProjection.markQueueHandoffPending();

    await expect(fixture.flow.reconcileStaleRun()).resolves.toBe(false);
    await expect(fixture.flow.reconcileStaleRun()).resolves.toBe(false);

    expect(fixture.runProjection.snapshot()).toEqual(
      expect.objectContaining({
        latestRuntimeTurnId: 'turn-stale',
        queueHandoffPending: true,
      }),
    );
    expect(fixture.settleRuntimeTurnProjection).not.toHaveBeenCalled();
    fixture.flow.stop();
  });

  it('rechecks Queue handoff ownership after Runtime reads finish', async () => {
    let resolveActiveRun!: (value: TuiActiveRunSnapshot) => void;
    let resolveQueuedMessages!: (value: TuiQueuedMessage[]) => void;
    const runtimeActiveRun = vi
      .fn<() => Promise<TuiActiveRunSnapshot>>()
      .mockResolvedValueOnce(activeRun('idle'))
      .mockImplementationOnce(
        () =>
          new Promise<TuiActiveRunSnapshot>((resolve) => {
            resolveActiveRun = resolve;
          }),
      );
    const queuedMessages = vi
      .fn<() => Promise<TuiQueuedMessage[]>>()
      .mockResolvedValueOnce([])
      .mockImplementationOnce(
        () =>
          new Promise<TuiQueuedMessage[]>((resolve) => {
            resolveQueuedMessages = resolve;
          }),
      );
    const fixture = createFixture({ runtimeActiveRun, queuedMessages });
    fixture.runProjection.markRecoveredTurn('turn-stale');
    await expect(fixture.flow.reconcileStaleRun()).resolves.toBe(false);

    const pendingCheck = fixture.flow.reconcileStaleRun();
    await vi.waitFor(() => {
      expect(runtimeActiveRun).toHaveBeenCalledTimes(2);
      expect(queuedMessages).toHaveBeenCalledTimes(2);
    });
    fixture.runProjection.markQueueHandoffPending();
    resolveActiveRun(activeRun('idle'));
    resolveQueuedMessages([]);

    await expect(pendingCheck).resolves.toBe(false);
    expect(fixture.runProjection.snapshot()).toEqual(
      expect.objectContaining({
        latestRuntimeTurnId: 'turn-stale',
        queueHandoffPending: true,
      }),
    );
    expect(fixture.settleRuntimeTurnProjection).not.toHaveBeenCalled();
    fixture.flow.stop();
  });

  it('restarts confirmation after a Runtime ownership read fails', async () => {
    const runtimeActiveRun = vi
      .fn<() => Promise<TuiActiveRunSnapshot>>()
      .mockResolvedValueOnce(activeRun('idle'))
      .mockRejectedValueOnce(new Error('ownership probe failed'))
      .mockResolvedValue(activeRun('idle'));
    const fixture = createFixture({ runtimeActiveRun });
    fixture.runProjection.markRecoveredTurn('turn-stale');

    await expect(fixture.flow.reconcileStaleRun()).resolves.toBe(false);
    await expect(fixture.flow.reconcileStaleRun()).rejects.toThrow('ownership probe failed');
    await expect(fixture.flow.reconcileStaleRun()).resolves.toBe(false);

    expect(fixture.runProjection.snapshot().latestRuntimeTurnId).toBe('turn-stale');
    expect(fixture.settleRuntimeTurnProjection).not.toHaveBeenCalled();
    fixture.flow.stop();
  });

  it('restarts confirmation when the Runtime event stream restarts', async () => {
    const fixture = createFixture({
      runtimeActiveRun: vi.fn(async () => activeRun('idle')),
    });
    fixture.runProjection.markRecoveredTurn('turn-stale');

    await expect(fixture.flow.reconcileStaleRun()).resolves.toBe(false);
    vi.spyOn(fixture.flow, 'start').mockImplementation(() => undefined);
    fixture.flow.restart();
    await expect(fixture.flow.reconcileStaleRun()).resolves.toBe(false);

    expect(fixture.runProjection.snapshot().latestRuntimeTurnId).toBe('turn-stale');
    expect(fixture.settleRuntimeTurnProjection).not.toHaveBeenCalled();
    fixture.flow.stop();
  });

  it('discards an in-flight ownership read when the Runtime event stream restarts', async () => {
    let resolveActiveRun!: (value: TuiActiveRunSnapshot) => void;
    let resolveQueuedMessages!: (value: TuiQueuedMessage[]) => void;
    const runtimeActiveRun = vi
      .fn<() => Promise<TuiActiveRunSnapshot>>()
      .mockImplementationOnce(
        () =>
          new Promise<TuiActiveRunSnapshot>((resolve) => {
            resolveActiveRun = resolve;
          }),
      )
      .mockResolvedValue(activeRun('idle'));
    const queuedMessages = vi
      .fn<() => Promise<TuiQueuedMessage[]>>()
      .mockImplementationOnce(
        () =>
          new Promise<TuiQueuedMessage[]>((resolve) => {
            resolveQueuedMessages = resolve;
          }),
      )
      .mockResolvedValue([]);
    const fixture = createFixture({ runtimeActiveRun, queuedMessages });
    fixture.runProjection.markRecoveredTurn('turn-stale');

    const pendingCheck = fixture.flow.reconcileStaleRun();
    await vi.waitFor(() => {
      expect(runtimeActiveRun).toHaveBeenCalledTimes(1);
      expect(queuedMessages).toHaveBeenCalledTimes(1);
    });
    vi.spyOn(fixture.flow, 'start').mockImplementation(() => undefined);
    fixture.flow.restart();
    resolveActiveRun(activeRun('idle'));
    resolveQueuedMessages([]);

    await expect(pendingCheck).resolves.toBe(false);
    await expect(fixture.flow.reconcileStaleRun()).resolves.toBe(false);
    expect(fixture.runProjection.snapshot().latestRuntimeTurnId).toBe('turn-stale');
    expect(fixture.settleRuntimeTurnProjection).not.toHaveBeenCalled();
    fixture.flow.stop();
  });

  it('restarts confirmation when the projected Turn changes between reads', async () => {
    const fixture = createFixture({
      runtimeActiveRun: vi.fn(async () => activeRun('idle')),
    });
    fixture.runProjection.markRecoveredTurn('turn-a');
    await expect(fixture.flow.reconcileStaleRun()).resolves.toBe(false);
    fixture.runProjection.markRecoveredTurn('turn-b');
    await expect(fixture.flow.reconcileStaleRun()).resolves.toBe(false);
    expect(fixture.runProjection.snapshot().latestRuntimeTurnId).toBe('turn-b');
    await expect(fixture.flow.reconcileStaleRun()).resolves.toBe(true);
    expect(
      fixture.runProjection.snapshot().latestRuntimeTurnId,
    ).toBeUndefined();
    fixture.flow.stop();
  });

  it('does not clear a Turn that a pending interaction keeps open', async () => {
    const fixture = createFixture({
      runtimeActiveRun: vi.fn(async () => activeRun('terminal')),
      interactionContinuesTurn: () => true,
    });
    fixture.runProjection.markRecoveredTurn('turn-question');
    await fixture.flow.reconcileStaleRun();
    await fixture.flow.reconcileStaleRun();
    expect(fixture.runProjection.snapshot().latestRuntimeTurnId).toBe(
      'turn-question',
    );
    expect(fixture.runtime.getActiveRun).not.toHaveBeenCalled();
    fixture.flow.stop();
  });

  it('reports but never clears a foreground in-process Turn', async () => {
    const { observability, recordRunLifecycle } = createObservability();
    const fixture = createFixture({
      observability,
      currentControllerTurnId: () => 'turn-local',
      runtimeActiveRun: vi.fn(async () => activeRun('idle')),
    });
    for (let index = 0; index < 4; index += 1) {
      await expect(fixture.flow.reconcileStaleRun()).resolves.toBe(false);
    }
    expect(fixture.settleRuntimeTurnProjection).not.toHaveBeenCalled();
    expect(recordRunLifecycle).toHaveBeenCalledTimes(1);
    expect(recordRunLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'stale-in-process-run',
        inProcessTurnId: 'turn-local',
        runtimeState: 'idle',
      }),
    );
    fixture.flow.stop();
  });

  it('retires an admitted foreground reader after two idle observations and refreshes history', async () => {
    const fixture = createFixture({
      currentControllerTurnId: () => 'turn-local',
    });
    fixture.controller.reconcileCompletedForegroundTurn.mockReturnValue(true);
    await expect(fixture.flow.reconcileStaleRun()).resolves.toBe(false);
    await expect(fixture.flow.reconcileStaleRun()).resolves.toBe(true);
    expect(
      fixture.controller.reconcileCompletedForegroundTurn,
    ).toHaveBeenCalledWith('session-1', 'turn-local');
    expect(fixture.reconcileOwnerHistory).toHaveBeenCalled();
    fixture.flow.stop();
  });

  it('records terminals for other Turns that the local projection does not own', async () => {
    const { observability, recordRunLifecycle } = createObservability();
    let controllerTurnId: string | undefined = 'turn-local';
    const fixture = createFixture({
      observability,
      currentControllerTurnId: () => controllerTurnId,
    });

    await handle(fixture.flow, lifecycle('session.finish', 'turn-delivery'));
    expect(recordRunLifecycle).toHaveBeenCalledWith({
      kind: 'terminal-not-owned',
      sessionId: 'session-1',
      turnId: 'turn-delivery',
      reason: 'in-process-turn',
      inProcessTurnId: 'turn-local',
    });

    controllerTurnId = undefined;
    fixture.runProjection.markRecoveredTurn('turn-held');
    await handle(fixture.flow, lifecycle('session.error', 'turn-other'));
    expect(recordRunLifecycle).toHaveBeenLastCalledWith({
      kind: 'terminal-not-owned',
      sessionId: 'session-1',
      turnId: 'turn-other',
      reason: 'projection-mismatch',
      projectedTurnId: 'turn-held',
    });
    fixture.flow.stop();
  });

  it('records adopted and queue-started Runtime Turns', async () => {
    const { observability, recordRunLifecycle } = createObservability();
    const fixture = createFixture({ observability });

    fixture.flow.adoptRuntimeTurn('session-1', 'turn-activated', 100);
    await handle(fixture.flow, {
      ...lifecycle('session.start', 'turn-queued'),
      runSource: 'queued-drain',
      queueItemIds: ['item-1'],
    } as TuiRuntimeEvent);

    expect(recordRunLifecycle).toHaveBeenCalledWith({
      kind: 'runtime-turn-adopted',
      sessionId: 'session-1',
      turnId: 'turn-activated',
    });
    expect(recordRunLifecycle).toHaveBeenCalledWith({
      kind: 'queue-turn-started',
      sessionId: 'session-1',
      turnId: 'turn-queued',
      queuedCount: 1,
    });
    fixture.flow.stop();
  });
});

describe('TuiRuntimeEventFlow Turn start ledger', () => {
  it('keeps the first observed Turn start when a projection switch re-adopts the Turn', async () => {
    const fixture = createFixture();

    // Submitted while the main Session was visible, then hidden behind a side view.
    fixture.controller.recordTurnStart('turn-main', 100);
    // Switching back re-adopts the still-running Turn at the switch time.
    fixture.flow.adoptRuntimeTurn('session-1', 'turn-main', 5_000);

    await vi.waitFor(() =>
      expect(fixture.controller.beginRuntimeTurn).toHaveBeenCalledWith('turn-main', 100),
    );
    expect(fixture.controller.turnStartedAtMs('turn-main')).toBe(100);
  });

  it('records Turn starts observed for a hidden Session', async () => {
    const fixture = createFixture();

    await handle(fixture.flow, {
      ...lifecycle('session.start', 'turn-hidden'),
      sessionId: 'session-hidden',
      timestampMs: 40,
    });

    expect(fixture.controller.turnStartedAtMs('turn-hidden')).toBe(40);
    expect(fixture.controller.beginRuntimeTurn).not.toHaveBeenCalledWith(
      'turn-hidden',
      expect.anything(),
    );
  });
});

describe('terminal reconciliation after a user stop (session.abort)', () => {
  const neverSettles = (): Promise<void> => new Promise(() => {});

  it('a stopped turn never surfaces the reopen-the-session error when the refresh is slow', async () => {
    // The owner's live bug: Esc → "Interrupted" → "× Error Runtime state
    // refresh timed out ... Reopen the Session" — for a plain user stop the
    // server is still abort-reconciling; the refresh racing it is expected.
    const fixture = createFixture({
      terminalReconciliationTimeoutMs: 10, // user-stop budget: 80 ms
      refreshSessionMetadataImpl: neverSettles,
    });
    await handle(fixture.flow, lifecycle('session.abort', 'turn-abort-1'));
    const calls = (fixture.append as unknown as ReturnType<typeof vi.fn>).mock.calls as Array<
      [string, string?]
    >;
    expect(calls.some(([content, kind]) => kind === 'error')).toBe(false);
    expect(calls.some(([content]) => /Reopen the Session/.test(content))).toBe(false);
    expect(
      calls.some(([content, kind]) => kind === 'warning' && /still settling/.test(content)),
    ).toBe(true);
  });

  it('a stopped turn whose refresh settles within the extended budget appends nothing', async () => {
    const fixture = createFixture({
      terminalReconciliationTimeoutMs: 10, // extended budget: 80 ms
      refreshSessionMetadataImpl: () =>
        new Promise((resolve) => setTimeout(resolve, 30)),
    });
    await handle(fixture.flow, lifecycle('session.abort', 'turn-abort-2'));
    const calls = (fixture.append as unknown as ReturnType<typeof vi.fn>).mock.calls as Array<
      [string, string?]
    >;
    expect(calls.length).toBe(0);
  });

  it('a FINISHED turn keeps the short budget and the honest reopen error (regression guard)', async () => {
    const fixture = createFixture({
      terminalReconciliationTimeoutMs: 10,
      refreshSessionMetadataImpl: neverSettles,
    });
    await handle(fixture.flow, lifecycle('session.finish', 'turn-done-1'));
    const calls = (fixture.append as unknown as ReturnType<typeof vi.fn>).mock.calls as Array<
      [string, string?]
    >;
    expect(
      calls.some(
        ([content, kind]) =>
          kind === 'error' && /Runtime state refresh timed out/.test(content),
      ),
    ).toBe(true);
  });
});

describe('queue wake after ANY owned Turn terminal (input wave 2)', () => {
  const resume = vi.fn(async () => true);

  it.each(['session.finish', 'session.error', 'session.abort'] as const)(
    'kicks the queue resume on %s of an owned Turn',
    async (type) => {
      const wake = vi.fn(async () => true);
      const fixture = createFixture({ resumeQueueAfterTurnTerminal: wake });
      await handle(fixture.flow, lifecycle(type, 'turn-terminal-1'));
      await vi.waitFor(() => expect(wake).toHaveBeenCalledOnce());
    },
  );

  it('never wakes when the Turn continues through an interaction', async () => {
    const wake = vi.fn(async () => true);
    const fixture = createFixture({
      resumeQueueAfterTurnTerminal: wake,
      interactionContinuesTurn: () => true,
    });
    await handle(fixture.flow, lifecycle('session.finish', 'turn-continuation-1'));
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(wake).not.toHaveBeenCalled();
  });

  it('never wakes for a terminal of a Turn the in-process run owns', async () => {
    const wake = vi.fn(async () => true);
    const fixture = createFixture({
      resumeQueueAfterTurnTerminal: wake,
      currentControllerTurnId: () => 'turn-in-process',
    });
    await handle(fixture.flow, lifecycle('session.abort', 'turn-runtime-1'));
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(wake).not.toHaveBeenCalled();
  });

  it('terminal handling survives a missing or rejected resume hook', async () => {
    const noHook = createFixture();
    await handle(noHook.flow, lifecycle('session.abort', 'turn-no-hook'));

    const rejecting = createFixture({ resumeQueueAfterTurnTerminal: resume });
    (rejecting.flow as unknown as {
      options: { resumeQueueAfterTurnTerminal: () => Promise<boolean> };
    }).options.resumeQueueAfterTurnTerminal = vi.fn(async () => {
      throw new Error('resume refused');
    });
    await handle(rejecting.flow, lifecycle('session.abort', 'turn-rejected'));
  });
});

it('shows compaction start and replacement locally without reconciling owner history', async () => {
  const fixture = createFixture();
  for (const [index, stage] of (['preparing', 'installed'] as const).entries()) {
    await handle(fixture.flow, { type: 'session.compaction.progress', timestampMs: index + 1,
      source: 'runtime', sessionId: 'session-1', progressId: `p-${index}`, stage });
  }
  expect(fixture.append).toHaveBeenNthCalledWith(1, 'Context compaction started. Preparing a summary.', undefined);
  expect(fixture.append).toHaveBeenNthCalledWith(2, 'Context replaced with the summary and recent messages.', undefined);
  expect(fixture.onCompactingChanged).toHaveBeenNthCalledWith(1, true);
  expect(fixture.onCompactingChanged).toHaveBeenNthCalledWith(2, false);
  expect(fixture.reconcileOwnerHistory).not.toHaveBeenCalled();
  fixture.flow.stop();
});

it('projects automatic compaction indicator and live transcript cell while a turn is active', async () => {
  const fixture = createFixture({ currentControllerTurnId: () => 'turn-live' });
  fixture.reconcileOwnerHistory.mockResolvedValue(false);

  await handle(fixture.flow, {
    type: 'session.compaction.started',
    timestampMs: 100,
    source: 'runtime',
    sessionId: 'session-1',
    compactionId: 'cmp-auto-1',
  });
  expect(fixture.onCompactingChanged).toHaveBeenCalledWith(true);
  expect(fixture.transcript.get('compaction:live:cmp-auto-1')).toMatchObject({
    kind: 'compaction',
    status: 'running',
    title: 'Compacting context',
    turnId: 'turn-live',
  });

  await handle(fixture.flow, {
    type: 'session.compaction.completed',
    timestampMs: 250,
    source: 'runtime',
    sessionId: 'session-1',
    compactionId: 'cmp-auto-1',
    messagesBefore: 48,
    messagesAfter: 12,
    stepsBefore: 22,
    stepsAfter: 4,
    tokensBefore: 312_000,
    tokensAfter: 48_000,
    summaryTokens: 4_500,
    durationMs: 42_000,
  });
  expect(fixture.onCompactingChanged).toHaveBeenLastCalledWith(false);
  expect(fixture.transcript.get('compaction:live:cmp-auto-1')).toMatchObject({
    kind: 'compaction',
    status: 'succeeded',
    title: 'Context compacted',
    tokensBefore: 312_000,
    tokensAfter: 48_000,
    summaryTokens: 4_500,
    durationMs: 42_000,
    messagesBefore: 48,
    messagesAfter: 12,
    stepsBefore: 22,
    stepsAfter: 4,
    turnId: 'turn-live',
  });
  fixture.flow.stop();
});

it('resets the active turn output rate only when compaction completes', async () => {
  const fixture = createFixture({ currentControllerTurnId: () => 'turn-live' });
  fixture.reconcileOwnerHistory.mockResolvedValue(false);

  await handle(fixture.flow, {
    type: 'session.compaction.started',
    timestampMs: 100,
    source: 'runtime',
    sessionId: 'session-1',
    compactionId: 'cmp-rate-1',
  });
  expect(fixture.resetActiveTurnOutputRate).not.toHaveBeenCalled();

  await handle(fixture.flow, {
    type: 'session.compaction.completed',
    timestampMs: 250,
    source: 'runtime',
    sessionId: 'session-1',
    compactionId: 'cmp-rate-1',
  });
  expect(fixture.resetActiveTurnOutputRate).toHaveBeenCalledTimes(1);
  expect(fixture.reconcileOwnerHistory).toHaveBeenCalledWith(false);
  fixture.flow.stop();
});

it('keeps hidden (display: false) compactions silent and clears indicator on turn abort', async () => {
  const fixture = createFixture({ currentControllerTurnId: () => 'turn-live' });
  fixture.reconcileOwnerHistory.mockResolvedValue(false);

  await handle(fixture.flow, {
    type: 'session.compaction.started',
    timestampMs: 100,
    source: 'runtime',
    sessionId: 'session-1',
    compactionId: 'cmp-hidden',
    display: false,
  });
  expect(fixture.onCompactingChanged).not.toHaveBeenCalled();
  expect(fixture.transcript.get('compaction:live:cmp-hidden')).toBeUndefined();

  await handle(fixture.flow, {
    type: 'session.compaction.started',
    timestampMs: 200,
    source: 'runtime',
    sessionId: 'session-1',
    compactionId: 'cmp-interrupted',
  });
  expect(fixture.onCompactingChanged).toHaveBeenLastCalledWith(true);
  await handle(fixture.flow, lifecycle('session.abort', 'turn-live'));
  expect(fixture.onCompactingChanged).toHaveBeenLastCalledWith(false);
  fixture.flow.stop();
});

it('warns once while subscription quota is unavailable and clears the warning on recovery', async () => {
  const fixture = createFixture();
  const event = { type: 'session.llm_retry' as const, timestampMs: 1, source: 'runtime', sessionId: 'session-1',
    turnId: 'turn', callId: 'quota-call', scope: 'agent' as const, retryAttempt: 1, maxRetries: 100, requestAttempt: 2 };
  const waiting = { ...event, status: 'waiting' as const, nextRetryAtMs: 100_000, error: { reason: 'usage_limit' as const, code: 42212 } };
  await handle(fixture.flow, waiting);
  await handle(fixture.flow, waiting);
  expect(fixture.append).toHaveBeenCalledTimes(1);
  expect(fixture.append).toHaveBeenLastCalledWith(expect.stringContaining('Subscription usage limit reached. Waiting'), 'warning');
  await handle(fixture.flow, { ...event, status: 'recovered' });
  expect(fixture.append).toHaveBeenLastCalledWith('Subscription access restored. Resuming the current turn.');
  fixture.flow.stop();
});

describe('TuiRuntimeEventFlow daemon reconcile hook', () => {
  it('reconciles the active session and recovers pending interactions on daemon reconnect/replay_gap', async () => {
    const listeners: Array<() => void> = [];
    const unsubscribe = vi.fn(() => {
      listeners.length = 0;
    });
    const fixture = createFixture({
      onDaemonReconcileNeeded: (listener) => {
        listeners.push(listener);
        return unsubscribe;
      },
      sessionOwnership: (sessionId) => ({
        sessionId,
        isMaster: true,
        otherWindows: 0,
      }),
    });

    fixture.flow.start();
    await vi.waitFor(() => expect(listeners).toHaveLength(1));

    // Clear calls from the initial event-stream reconciliation.
    fixture.activeRunFlow.refresh.mockClear();
    fixture.controller.refreshSessionMetadata.mockClear();
    fixture.refreshQueue.mockClear();
    fixture.interactionFlow.recover.mockClear();

    listeners[0]!();

    await vi.waitFor(() => {
      expect(fixture.activeRunFlow.refresh).toHaveBeenCalledWith(true);
      expect(fixture.controller.refreshSessionMetadata).toHaveBeenCalledWith('session-1');
      expect(fixture.refreshQueue).toHaveBeenCalledWith('session-1');
      expect(fixture.interactionFlow.recover).toHaveBeenCalledWith('session-1');
    });

    fixture.flow.stop();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(listeners).toHaveLength(0);
  });

  it('reconciles session state but skips interaction recovery for non-master windows', async () => {
    const listeners: Array<() => void> = [];
    const fixture = createFixture({
      onDaemonReconcileNeeded: (listener) => {
        listeners.push(listener);
        return () => {
          listeners.length = 0;
        };
      },
      sessionOwnership: (sessionId) => ({
        sessionId,
        isMaster: false,
        otherWindows: 1,
        pendingDecision: 'questionnaire',
      }),
    });

    fixture.flow.start();
    await vi.waitFor(() => expect(listeners).toHaveLength(1));

    fixture.activeRunFlow.refresh.mockClear();
    fixture.controller.refreshSessionMetadata.mockClear();
    fixture.interactionFlow.recover.mockClear();

    listeners[0]!();

    await vi.waitFor(() => {
      expect(fixture.activeRunFlow.refresh).toHaveBeenCalledWith(true);
      expect(fixture.controller.refreshSessionMetadata).toHaveBeenCalledWith('session-1');
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(fixture.interactionFlow.recover).not.toHaveBeenCalled();

    fixture.flow.stop();
  });

  it('formats reply content-review withdrawal and passes withdrawnTurnId on message.rewind', async () => {
    const fixture = createFixture();
    const normalized = normalizeTuiRuntimeEvent({
      type: 'content.retry.exceeded',
      timestamp: 100,
      source: 'runtime',
      payload: {
        sessionId: 'session-1',
        turnId: 'turn-withdrawn',
        variant: 'reply',
      },
    });
    expect(normalized).toMatchObject({
      type: 'content.retry.exceeded',
      turnId: 'turn-withdrawn',
      variant: 'reply',
    });

    await handle(fixture.flow, normalized);
    expect(fixture.append).toHaveBeenCalledWith(
      "This reply may involve content we can't help with. Try a different topic.",
      'warning',
    );

    await handle(
      fixture.flow,
      normalizeTuiRuntimeEvent({
        type: 'message.rewind',
        timestamp: 101,
        source: 'runtime',
        payload: { sessionId: 'session-1', contextReset: true },
      }),
    );
    expect(fixture.controller.reconcileOwnerHistory).toHaveBeenCalledWith(true, 'turn-withdrawn');
    fixture.flow.stop();
  });

  it('presents output_limit_exhausted with OUTPUT_LIMIT_EXHAUSTED_SUMMARY', () => {
    const retryable = resolveTuiRuntimeFailure('output_limit_exhausted', 500, { retryable: true });
    expect(retryable.content).toContain(OUTPUT_LIMIT_EXHAUSTED_SUMMARY);
    expect(retryable.content).toContain('/retry');
    expect(retryable.retryable).toBe(true);

    const terminal = resolveTuiRuntimeFailure('output_limit_exhausted', undefined, {
      retryable: false,
    });
    expect(terminal.content).toContain(OUTPUT_LIMIT_EXHAUSTED_SUMMARY);
    expect(terminal.content).not.toContain('/retry');
    expect(terminal.retryable).toBe(false);
  });
});
