import { describe, expect, it, vi } from 'vitest';

import type { AgentHost } from '@mavis/harness';
import type { TurnFailureProjection, TurnPreparationProjection } from '../contracts.js';
import type { AcceptedAgentTurn, AcceptedCompactionTurn, TurnController } from './contracts.js';
import type { TurnRepository } from '../persistence/contracts.js';
import {
  createExecutionCoordinator,
  type ExecutionCoordinatorOptions,
} from './execution.coordinator.js';

describe('ExecutionCoordinator durable Queue pause terminal policy', () => {
  it('commits a final Foreground Turn failure and QueuePaused through one repository settlement', async () => {
    const harness = fixture();
    harness.host.run.mockRejectedValueOnce(new AggregateError([
      new Error('model failed'), new Error('cleanup failed'),
    ], 'Agent terminal finalization failed'));

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:failure' },
      },
    });
    await expect(started.completion).resolves.toMatchObject({ status: 'failed' });

    expect(harness.repository.settle).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
      leaseId: 'lease-1',
      outcome: 'failed',
      failureReason: 'model failed',
      queuePauseCause: 'turn-final-failure',
    });
  });

  it('pauses both pre-Host and accepted-admission final failures', async () => {
    const harness = fixture();

    const preHost = await harness.coordinator.failTurn({
      turn: agentTurn(),
      error: new Error('pre-host failed'),
    });
    await preHost.completion;
    const failedAdmission = await harness.coordinator.failAdmission({
      admission: admission(),
      error: new Error('controller registration failed'),
    });
    await failedAdmission.completion;

    expect(harness.repository.settle).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ queuePauseCause: 'turn-final-failure', failureReason: 'pre-host failed' }),
    );
    expect(harness.repository.settle).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ queuePauseCause: 'turn-final-failure', failureReason: 'controller registration failed' }),
    );
  });

  // Leaving the conversation still stops the live Turn and must pause like Stop.
  it.each(['user_stop', 'session_leave'])(
    'pauses an aborted product Turn for a normalized %s controller signal',
    async (reason) => {
      const harness = fixture();
      harness.host.run.mockResolvedValueOnce({ status: 'aborted', reason: 'runner stopped' });

      const started = await harness.coordinator.startTurn({
        turn: agentTurn(reason),
        request: {
          input: { text: 'hello' },
          genuineUserQueryText: 'hello',
          provenance: { source: 'api', routingFingerprint: `api:${reason}` },
        },
      });
      await started.completion;

      expect(harness.repository.settle).toHaveBeenCalledWith(
        expect.objectContaining({ queuePauseCause: 'user-stop' }),
      );
    },
  );

  it('does not pause natural completion, non-user abort, or failed compaction', async () => {
    const harness = fixture();

    const completed = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:completed' },
      },
    });
    await completed.completion;

    harness.host.run.mockResolvedValueOnce({ status: 'aborted', reason: 'runner stopped' });
    const aborted = await harness.coordinator.startTurn({
      turn: agentTurn('immediate_send'),
      request: {
        input: { text: 'hello again' },
        genuineUserQueryText: 'hello again',
        provenance: { source: 'api', routingFingerprint: 'api:immediate-send' },
      },
    });
    await aborted.completion;

    harness.host.compact.mockResolvedValueOnce({ status: 'failed', error: new Error('compact') });
    await harness.coordinator.compact({ lease: compactionTurn(), reason: 'manual' });

    expect(harness.repository.settle.mock.calls.map(([input]) => input.queuePauseCause)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  // Wave-0 item 0.6 (canon 05 §2.3): the queue starts after EVERY terminal
  // event of a compaction turn — abort included. The owner's Esc stops the
  // COMPACTION, not their attendance; input that accumulated during the
  // compaction must be delivered, not stranded behind the released lease.
  it('wakes the queue after an aborted compaction settlement', async () => {
    const harness = fixture();
    harness.host.compact.mockResolvedValueOnce({
      status: 'aborted',
      reason: 'owner pressed esc',
    });
    await harness.coordinator.compact({ lease: compactionTurn(), reason: 'manual' });

    expect(harness.repository.settle).toHaveBeenCalledTimes(1);
    expect(harness.released.publish).toHaveBeenCalledWith('session-1');
  });

  it('wakes the queue after a completed compaction settlement', async () => {
    const harness = fixture();
    await harness.coordinator.compact({ lease: compactionTurn(), reason: 'manual' });
    expect(harness.released.publish).toHaveBeenCalledWith('session-1');
  });

  it('releases in-process ownership without waking the Queue when terminal settlement cannot be persisted', async () => {
    const order: string[] = [];
    const logger = {
      warn: vi.fn(),
      error: vi.fn(() => {
        order.push('log');
      }),
    };
    const harness = fixture({ logger });
    const pauseError = new Error('queue pause unavailable');
    harness.host.run.mockResolvedValueOnce({ status: 'failed', error: new Error('model failed') });
    harness.repository.settle.mockRejectedValueOnce(pauseError).mockRejectedValueOnce(pauseError);
    harness.controller.complete.mockImplementationOnce(() => {
      order.push('controller.complete');
    });
    harness.turnSettlement.abandon.mockImplementationOnce(async () => {
      order.push('product-abandon');
    });

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:pause-failure' },
      },
    });

    await expect(started.completion).resolves.toEqual({ status: 'failed', error: pauseError });
    expect(harness.repository.settle).toHaveBeenCalledTimes(2);
    expect(order).toEqual(['controller.complete', 'log', 'product-abandon']);
    expect(harness.turnSettlement.abandon).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
    });
    expect(harness.turnSettlement.settle).not.toHaveBeenCalled();
    expect(harness.released.publish).not.toHaveBeenCalled();
  });

  // I-PUB-1b (W1, W0 F8): the jsonl publication flush completes BEFORE the
  // repository settlement releases the turn lease, and after the last durable
  // write of the Turn (the discarded steering commit).
  it('flushes the jsonl publisher after the steering teardown and before the settlement', async () => {
    const order: string[] = [];
    const harness = fixture({
      steeringTeardown: {
        commitDiscardedBeforeRelease: async () => {
          order.push('steering');
        },
      },
      publishBeforeRelease: async () => {
        order.push('publish');
      },
    });

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:publish-order' },
      },
    });
    await started.completion;

    expect(order).toEqual(['steering', 'publish']);
    expect(harness.repository.settle).toHaveBeenCalledTimes(1);
    expect(harness.controller.complete).toHaveBeenCalledTimes(1);
  });

  it('releases the Turn even when the publication flush fails (non-throwing settlement)', async () => {
    const harness = fixture({
      publishBeforeRelease: async () => {
        throw new Error('jsonl flush failed');
      },
    });

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:publish-failure' },
      },
    });

    // Durable stays the source of truth: the settlement (and the lease
    // release) proceed; the publisher marks the session stale on its side.
    await expect(started.completion).resolves.toMatchObject({ status: 'completed' });
    expect(harness.repository.settle).toHaveBeenCalledTimes(1);
    expect(harness.controller.complete).toHaveBeenCalledTimes(1);
  });
});

function fixture(overrides: Partial<ExecutionCoordinatorOptions> = {}) {
  const host = {
    run: vi.fn<AgentHost['run']>(async () => ({ status: 'completed' })),
    compact: vi.fn<AgentHost['compact']>(async () => ({
      status: 'unchanged',
      reason: 'nothing-to-compact',
    })),
  };
  const repository = {
    settle: vi.fn<TurnRepository['settle']>(async ({ outcome }) => ({
      status: 'settled' as const,
      completedAtMs: 100,
      outcome,
    })),
  };
  const controller = {
    complete: vi.fn<TurnController['complete']>(),
  };
  const failures = {
    project: vi.fn<TurnFailureProjection['project']>(async () => undefined),
  };
  const preparation = {
    projectStarted: vi.fn<TurnPreparationProjection['projectStarted']>(async () => undefined),
  };
  const released = { publish: vi.fn(async () => undefined) };
  const turnSettlement = {
    settle: vi.fn(async () => undefined),
    abandon: vi.fn(async () => undefined),
  };
  const onBeginSettlement = vi.fn();
  const options: ExecutionCoordinatorOptions = {
    onBeginSettlement,
    host,
    repository,
    controller,
    preparation,
    failures,
    released,
    turnSettlement,
    ...overrides,
  };
  return {
    onBeginSettlement,
    host,
    repository,
    controller,
    failures,
    released,
    turnSettlement,
    coordinator: createExecutionCoordinator(options),
    preparation,
  };
}

function admission() {
  return {
    sessionId: 'session-1',
    turnId: 'turn-1',
    leaseId: 'lease-1',
    acceptedSequence: 1,
    acceptedAtMs: 50,
    busyReason: 'turn' as const,
    foreground: true as const,
  };
}

function agentTurn(abortReason?: string): AcceptedAgentTurn {
  const controller = new AbortController();
  if (abortReason) controller.abort(abortReason);
  return {
    ...admission(),
    signal: controller.signal,
  };
}

function compactionTurn(): AcceptedCompactionTurn {
  const turn = agentTurn();
  return {
    sessionId: turn.sessionId,
    turnId: turn.turnId,
    leaseId: turn.leaseId,
    acceptedSequence: turn.acceptedSequence,
    acceptedAtMs: turn.acceptedAtMs,
    busyReason: 'compaction',
    signal: turn.signal,
  };
}
