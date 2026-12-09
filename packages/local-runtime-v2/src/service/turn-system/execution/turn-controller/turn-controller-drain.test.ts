import { describe, expect, it } from 'vitest';
import {
  BackgroundTaskAdmissionClosedError,
  DefaultBackgroundTaskManager,
  InMemoryTaskOutputStore,
  InMemoryTaskStore,
} from '@mavis/background-task';

import { createTurnController } from './turn.controller.js';

function createTestBackgroundManager() {
  const manager = new DefaultBackgroundTaskManager({
    store: new InMemoryTaskStore(),
    outputStore: new InMemoryTaskOutputStore(),
    runners: [
      {
        kind: 'bash',
        async start(task) {
          return { taskId: task.taskId };
        },
        async stop() {},
      },
    ],
  });
  return manager;
}

describe('TurnController process drain with active background tasks (P0-8)', () => {
  it('refuses idle drain while a background task is active and closes admission once idle', async () => {
    const manager = createTestBackgroundManager();
    const controller = createTurnController({
      renew: async () => true,
      backgroundTasks: manager,
    });

    const task = await manager.start({
      kind: 'bash',
      ownerSessionId: 'session-1',
      input: { command: 'sleep 10' },
    });
    expect(manager.activeCount()).toBe(1);

    const refused = controller.tryBeginDrainIfIdle();
    expect(refused).toEqual({
      acquired: false,
      activeTurnCount: 0,
      pendingAdmissionCount: 0,
      activeBackgroundTaskCount: 1,
    });

    // Admission must remain open after a refused idle drain check.
    const secondTask = await manager.start({
      kind: 'bash',
      ownerSessionId: 'session-1',
      input: { command: 'echo hi' },
    });
    expect(manager.activeCount()).toBe(2);

    await manager.complete(task.taskId);
    await manager.fail(secondTask.taskId, new Error('boom'));
    expect(manager.activeCount()).toBe(0);

    const acquired = controller.tryBeginDrainIfIdle();
    expect(acquired.acquired).toBe(true);
    if (!acquired.acquired) throw new Error('expected idle drain to be acquired');
    expect(acquired.drain.activeTurnCount).toBe(0);
    expect(acquired.drain.pendingAdmissionCount).toBe(0);
    expect(acquired.drain.activeBackgroundTaskCount).toBe(0);
    await expect(acquired.drain.idle).resolves.toBeUndefined();

    // Once drain is acquired, both new turns and new background tasks are rejected.
    expect(controller.tryEnterAdmission()).toBeUndefined();
    await expect(
      manager.start({
        kind: 'bash',
        ownerSessionId: 'session-1',
        input: { command: 'echo blocked' },
      }),
    ).rejects.toBeInstanceOf(BackgroundTaskAdmissionClosedError);
  });

  it('closes background task admission immediately on explicit beginDrain and reports active count', async () => {
    const manager = createTestBackgroundManager();
    const controller = createTurnController({
      renew: async () => true,
      backgroundTasks: manager,
    });

    const task = await manager.start({
      kind: 'bash',
      ownerSessionId: 'session-2',
      input: { command: 'long-job' },
    });

    const drain = controller.beginDrain();
    expect(drain.activeTurnCount).toBe(0);
    expect(drain.pendingAdmissionCount).toBe(0);
    expect(drain.activeBackgroundTaskCount).toBe(1);

    await expect(
      manager.start({
        kind: 'bash',
        ownerSessionId: 'session-2',
        input: { command: 'rejected-after-drain' },
      }),
    ).rejects.toMatchObject({ code: 'TASK_ADMISSION_CLOSED' });

    await manager.stop(task.taskId, 'shutdown');
    expect(manager.activeCount()).toBe(0);
  });

  it('defaults activeBackgroundTaskCount to 0 when no backgroundTasks port is wired', () => {
    const controller = createTurnController({ renew: async () => true });
    const permit = controller.tryEnterAdmission();
    expect(permit).toBeDefined();

    expect(controller.tryBeginDrainIfIdle()).toEqual({
      acquired: false,
      activeTurnCount: 0,
      pendingAdmissionCount: 1,
      activeBackgroundTaskCount: 0,
    });

    permit?.release();
    const acquired = controller.tryBeginDrainIfIdle();
    expect(acquired.acquired).toBe(true);
    if (acquired.acquired) {
      expect(acquired.drain.activeBackgroundTaskCount).toBe(0);
    }
  });
});
