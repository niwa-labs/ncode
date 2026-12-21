import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LocalTaskRunnerHostWithSessionLookup } from '../../src/api/local-task-host.js';
import {
  closeLocalBackgroundTaskDelivery,
  scheduleLocalBackgroundTaskDelivery,
} from '../../src/background-task/delivery.js';
import { LocalBackgroundTaskService } from '../../src/background-task/service.js';
import { FsLocalTaskOutputStore, SqliteLocalBackgroundTaskStore } from '../../src/background-task/store.js';
import { closeLocalRuntimeDb } from '../../src/persistence/db.js';
import { toolContext } from './background-task-test-helpers.js';

/**
 * Owner-input wake of a bounded task_output wait (owner bug 2026-11-06): the
 * model parked its turn in `task_output wait_ms` while the owner sent a new
 * message ("go go") — the read must release early instead of parking the turn
 * behind the input the runtime already accepted. The probe is the steering
 * composition's accepted-owner-input generation (verdict 09 §1.7): only a
 * trusted owner input bumps it, so the read can never be released by a machine
 * delivery. Without the probe (JSONL) the wait keeps the exact legacy behavior.
 */

const OWNER = 'session-owner';
const NOW_MS = 90_000;

describe('bounded task_output wait releases on accepted owner input', () => {
  let dataDir = '';

  afterEach(async () => {
    if (!dataDir) return;
    closeLocalRuntimeDb(dataDir);
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }).catch(
      () => undefined,
    );
    dataDir = '';
  });

  async function makeService(bindProbe: boolean): Promise<{
    service: LocalBackgroundTaskService;
    bumpGeneration: () => void;
  }> {
    dataDir = await mkdtemp(join(tmpdir(), 'task-output-owner-wake-'));
    const service = new LocalBackgroundTaskService({
      store: new SqliteLocalBackgroundTaskStore(dataDir, () => NOW_MS),
      outputStore: new FsLocalTaskOutputStore(dataDir),
      nowMs: () => NOW_MS,
    });
    const generation = { value: 0 };
    if (bindProbe) {
      service.bindOwnerInputGeneration(() => generation.value);
    }
    return {
      service,
      bumpGeneration: () => {
        generation.value += 1;
      },
    };
  }

  async function seedRunningTask(
    service: LocalBackgroundTaskService,
    taskId = 'bg_wait_1',
  ): Promise<void> {
    await service.create({
      taskId,
      ownerSessionId: OWNER,
      kind: 'subagent',
      status: 'running',
      description: 'Long child',
      createdAt: NOW_MS,
      updatedAt: NOW_MS,
    });
  }

  it('returns early with releasedFromOwnerInput when the generation bumps mid-wait', async () => {
    const { service, bumpGeneration } = await makeService(true);
    await seedRunningTask(service);

    const startedAt = Date.now();
    const pending = service.readOutput(toolContext(OWNER), 'bg_wait_1', { waitMs: 30_000 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    bumpGeneration();
    const read = await pending;
    const elapsedMs = Date.now() - startedAt;

    // Released at the probe slice (~250 ms), never near the 30 s bound.
    expect(elapsedMs).toBeLessThan(10_000);
    expect(read.releasedFromOwnerInput).toBe(true);
    expect(read.timedOut).toBe(false);
    // Output-so-far plus the still-running status: an ordinary toolResult.
    expect(read.status).toBe('running');
    expect(read.task?.status).toBe('running');
  });

  it('without an owner input the wait runs to its full bound as before', async () => {
    const { service } = await makeService(true);
    await seedRunningTask(service, 'bg_wait_2');

    const startedAt = Date.now();
    const read = await service.readOutput(toolContext(OWNER), 'bg_wait_2', { waitMs: 500 });
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeGreaterThanOrEqual(450);
    expect(read.timedOut).toBe(true);
    expect(read.releasedFromOwnerInput).toBeUndefined();
    expect(read.status).toBe('running');
  });

  it('a host without the probe keeps the legacy full-wait behavior', async () => {
    const { service } = await makeService(false);
    await seedRunningTask(service, 'bg_wait_3');

    const startedAt = Date.now();
    const read = await service.readOutput(toolContext(OWNER), 'bg_wait_3', { waitMs: 400 });
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeGreaterThanOrEqual(350);
    expect(read.timedOut).toBe(true);
    expect(read.releasedFromOwnerInput).toBeUndefined();
  });

  it('the early release consumes no delivery and the output wake still fires exactly once', async () => {
    const { service, bumpGeneration } = await makeService(true);
    await seedRunningTask(service, 'bg_wait_4');

    const pending = service.readOutput(toolContext(OWNER), 'bg_wait_4', { waitMs: 30_000 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    bumpGeneration();
    const released = await pending;
    expect(released.releasedFromOwnerInput).toBe(true);

    // The read is a plain tool result: nothing about the task was consumed —
    // no deliveredAt latch, still running, waiter registry intact.
    const afterRelease = await service.get('bg_wait_4');
    expect(afterRelease?.status).toBe('running');
    expect(afterRelease?.deliveredAt).toBeUndefined();

    // A later parked read still wakes from output (the waiter registry was not
    // disturbed by the early release), and the terminal read is honest.
    const parked = service.readOutput(toolContext(OWNER), 'bg_wait_4', { waitMs: 30_000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await service.appendOutput({
      taskId: 'bg_wait_4',
      stream: 'final_result',
      content: 'the late child report',
    });
    const woken = await parked;
    expect(woken.content).toBe('the late child report');
    expect(woken.timedOut).toBe(false);
    expect(woken.releasedFromOwnerInput).toBeUndefined();
  });

  it('tracks activeCountForSession and notifies listeners across create, complete, and stop', async () => {
    const { service } = await makeService(false);
    const events: Array<{ ownerSessionId: string; activeCount: number }> = [];
    const unsubscribe = service.onActiveCountChange((event) => events.push(event));

    await seedRunningTask(service, 'bg_s1_a');
    await seedRunningTask(service, 'bg_s1_b');
    await service.create({
      taskId: 'bg_s2_a',
      ownerSessionId: 'session-other',
      kind: 'subagent',
      status: 'running',
      description: 'Other session task',
      createdAt: NOW_MS,
      updatedAt: NOW_MS,
    });
    expect(service.activeCountForSession(OWNER)).toBe(2);
    expect(service.activeCountForSession('session-other')).toBe(1);

    await service.patch('bg_s1_a', { status: 'succeeded', updatedAt: NOW_MS + 1 });
    expect(service.activeCountForSession(OWNER)).toBe(1);
    expect(service.activeCountForSession('session-other')).toBe(1);

    await service.stop('bg_s1_b', 'cancelled');
    expect(service.activeCountForSession(OWNER)).toBe(0);
    expect(service.activeCountForSession('session-other')).toBe(1);

    expect(events).toEqual([
      { ownerSessionId: OWNER, activeCount: 1 },
      { ownerSessionId: OWNER, activeCount: 2 },
      { ownerSessionId: 'session-other', activeCount: 1 },
      { ownerSessionId: OWNER, activeCount: 1 },
      { ownerSessionId: OWNER, activeCount: 0 },
    ]);

    unsubscribe();
    unsubscribe();
    await service.patch('bg_s2_a', { status: 'failed', updatedAt: NOW_MS + 2 });
    expect(service.activeCountForSession('session-other')).toBe(0);
    expect(events).toHaveLength(5);
  });

  it('waitTasks waits until all owned tasks are terminal and reports not_found for missing/unowned tasks', async () => {
    const { service } = await makeService(false);
    await seedRunningTask(service, 'bg_batch_1');
    await service.create({
      taskId: 'bg_batch_2',
      ownerSessionId: OWNER,
      kind: 'bash',
      status: 'running',
      description: 'shell job',
      createdAt: NOW_MS,
      updatedAt: NOW_MS,
    });
    await service.create({
      taskId: 'bg_batch_other',
      ownerSessionId: 'session-other',
      kind: 'bash',
      status: 'running',
      createdAt: NOW_MS,
      updatedAt: NOW_MS,
    });
    await service.appendOutput({
      taskId: 'bg_batch_2',
      stream: 'stdout',
      content: 'hello world',
      timestamp: NOW_MS + 1,
    });

    const waitPromise = service.waitTasks(
      toolContext(OWNER),
      ['bg_batch_1', 'bg_batch_2', 'bg_batch_other', 'bg_missing'],
      { waitMs: 5_000 },
    );

    setTimeout(() => {
      void service.patch('bg_batch_1', {
        status: 'succeeded',
        updatedAt: NOW_MS + 10,
        endedAt: NOW_MS + 10,
      });
      void service.patch('bg_batch_2', {
        status: 'failed',
        updatedAt: NOW_MS + 20,
        endedAt: NOW_MS + 20,
      });
    }, 30);

    const result = await waitPromise;
    expect(result.allTerminal).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.tasks).toEqual([
      {
        task_id: 'bg_batch_1',
        kind: 'subagent',
        status: 'succeeded',
        description: 'Long child',
        output_bytes: 0,
        ended_at_ms: NOW_MS + 10,
      },
      {
        task_id: 'bg_batch_2',
        kind: 'bash',
        status: 'failed',
        description: 'shell job',
        output_bytes: 11,
        ended_at_ms: NOW_MS + 20,
      },
      {
        task_id: 'bg_batch_other',
        status: 'not_found',
        output_bytes: 0,
      },
      {
        task_id: 'bg_missing',
        status: 'not_found',
        output_bytes: 0,
      },
    ]);
  });

  it('waitTasks times out cleanly when a task remains active', async () => {
    const { service } = await makeService(false);
    await seedRunningTask(service, 'bg_batch_timeout');

    const result = await service.waitTasks(toolContext(OWNER), ['bg_batch_timeout'], {
      waitMs: 80,
    });
    expect(result.allTerminal).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.tasks).toEqual([
      expect.objectContaining({
        task_id: 'bg_batch_timeout',
        status: 'running',
        output_bytes: 0,
      }),
    ]);
  });

  it('waitTasks releases early with releasedFromOwnerInput when owner input generation bumps mid-wait', async () => {
    const { service, bumpGeneration } = await makeService(true);
    await seedRunningTask(service, 'bg_batch_wake');

    const startedAt = Date.now();
    const pending = service.waitTasks(toolContext(OWNER), ['bg_batch_wake'], {
      waitMs: 30_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    bumpGeneration();
    const result = await pending;
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(10_000);
    expect(result.allTerminal).toBe(false);
    expect(result.timedOut).toBe(false);
    expect(result.releasedFromOwnerInput).toBe(true);
    expect(result.tasks).toEqual([
      expect.objectContaining({
        task_id: 'bg_batch_wake',
        status: 'running',
      }),
    ]);
  });

  it('delivers the remaining undelivered task in a coalesced batch when a sibling was already delivered', async () => {
    const t1 = {
      taskId: 'bg_coalesced_1',
      ownerSessionId: OWNER,
      kind: 'bash' as const,
      status: 'succeeded' as const,
      description: 'already read in context',
      createdAt: NOW_MS,
      updatedAt: NOW_MS + 1,
      endedAt: NOW_MS + 1,
      deliveredAt: NOW_MS + 2,
    };
    const t2 = {
      taskId: 'bg_coalesced_2',
      ownerSessionId: OWNER,
      kind: 'bash' as const,
      status: 'succeeded' as const,
      description: 'still undelivered',
      createdAt: NOW_MS,
      updatedAt: NOW_MS + 1,
      endedAt: NOW_MS + 1,
    };
    const map = new Map([
      [t1.taskId, t1],
      [t2.taskId, t2],
    ]);
    let getCallsForT1 = 0;
    const steer = vi.fn(async () => ({ turnId: 'turn-delivery', mode: 'steered' as const }));
    const metrics = vi.fn();
    const host = {
      runtimeConversation: { ingress: { steer } },
      backgroundTaskService: {
        get: async (taskId: string) => {
          if (taskId === t1.taskId) {
            getCallsForT1 += 1;
            // Enqueue sees t1 as undelivered so both t1 and t2 coalesce into one batch;
            // re-read inside deliverBatch sees t1 already deliveredAt.
            return getCallsForT1 === 1 ? { ...t1, deliveredAt: undefined } : t1;
          }
          return map.get(taskId);
        },
        reminderSnapshot: async () => ({ tasks: [], undeliveredTotal: 1, terminalTotal: 2 }),
      },
      metricsClient: { counter: metrics },
      nowMs: () => NOW_MS + 100,
      getSessionById: async () => ({
        sessionId: OWNER,
        sessionType: 'root',
        sessionKind: 'conversation',
        archived: false,
      }),
    } as unknown as LocalTaskRunnerHostWithSessionLookup;

    try {
      scheduleLocalBackgroundTaskDelivery(host, t1.taskId);
      scheduleLocalBackgroundTaskDelivery(host, t2.taskId);
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(steer).toHaveBeenCalledTimes(1);
      const steerArg = steer.mock.calls[0]?.[0] as unknown as {
        message: { origin: { taskIds: string[] } };
      };
      expect(steerArg.message.origin.taskIds).toEqual([t2.taskId]);
      expect(metrics).toHaveBeenCalledWith('background_task_delivery_suppressed_total', 1, {
        reason: 'delivered_in_context',
      });
    } finally {
      closeLocalBackgroundTaskDelivery(host);
    }
  });
});
