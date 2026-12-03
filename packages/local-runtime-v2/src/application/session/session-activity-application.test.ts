import { describe, expect, it, vi } from 'vitest';

import {
  backgroundTaskNotificationReceiptId,
  buildBackgroundTaskDeliveryInput,
} from '../../../../local-runtime/src/background-task/conversation-delivery.js';
import { matchesQuery } from '../../../../local-runtime/src/background-task/task-query.js';
import {
  SessionActivityItemKind,
  SessionActivityState,
} from '@mavis/protocol/local';
import type { SessionRecord } from '../../service/session-system/index.js';
import { createCronService } from '../../service/cron/orchestration/cron.service.js';
import type { CronDefinitionRecord } from '../../service/cron/contracts.js';
import { AppError } from '../errors.js';
import type { LocalRuntimeBackgroundTaskView } from './process-local-application-contract.js';
import {
  TASK_PAGE_FULL_REF as ACTIVITY_PAGE_FULL_REF_ID,
  TASK_PAGE_LIMIT as ACTIVITY_TASK_LIMIT,
  SESSION_ACTIVITY_MAX_SESSIONS as MAX_ACTIVITY_SESSIONS,
  SessionActivityApplication,
  type SessionActivityApplicationOptions,
} from './activity-application.js';

function makeSession(
  sessionId: string,
  overrides: Partial<SessionRecord> = {},
): SessionRecord {
  return {
    sessionId,
    agentName: 'default-agent',
    workspaceDir: '/workspace',
    runtime: 'pi-agent',
    sessionType: 'root',
    sessionKind: 'conversation',
    archived: false,
    status: 'idle',
    createdAtMs: 1_000,
    updatedAtMs: 1_000,
    ...overrides,
  };
}

function makeTask(
  taskId: string,
  overrides: Partial<LocalRuntimeBackgroundTaskView> = {},
): LocalRuntimeBackgroundTaskView {
  return {
    taskId,
    kind: 'bash',
    status: 'running',
    ownerSessionId: 'root',
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function createHarness(
  sessions: readonly SessionRecord[],
  overrides: Partial<SessionActivityApplicationOptions> = {},
) {
  const byId = new Map(sessions.map((session) => [session.sessionId, session]));
  const childrenByParent = new Map<string, SessionRecord[]>();
  for (const session of sessions) {
    if (!session.parentSessionId) continue;
    const list = childrenByParent.get(session.parentSessionId) ?? [];
    list.push(session);
    childrenByParent.set(session.parentSessionId, list);
  }
  const app = new SessionActivityApplication({
    sessions: {
      get: vi.fn(async (id: string) => byId.get(id)),
      listChildren: vi.fn(async (parentId: string) => childrenByParent.get(parentId) ?? []),
    },
    turns: {
      activeTurn: vi.fn(async () => undefined),
      latestTurnActivity: vi.fn(async () => undefined),
    },
    queue: {
      snapshot: vi.fn(async () => ({ pendingCount: 0, items: [] })),
    },
    nowMs: () => 123_456,
    ...overrides,
  });
  return { app };
}

describe('SessionActivityApplication', () => {
  it('validates empty and missing session ids with exact AppError codes', async () => {
    const { app } = createHarness([makeSession('root')]);

    await expect(app.getSessionActivity({}, { id: '   ' })).rejects.toMatchObject({
      status: 400,
      key: 'INVALID_SESSION_ID',
      message: 'Session id is required.',
    } satisfies Partial<AppError>);

    await expect(app.getSessionActivity({}, { id: 'missing-1' })).rejects.toMatchObject({
      status: 404,
      key: 'SESSION_NOT_FOUND',
      message: 'Session not found: missing-1',
    } satisfies Partial<AppError>);
  });

  it('returns Idle for a quiet root session with metadata fields', async () => {
    const { app } = createHarness([makeSession('root')]);
    const result = await app.getSessionActivity({}, { id: 'root' });
    expect(result).toEqual({
      state: SessionActivityState.Idle,
      items: [],
      sessionCount: 1,
      truncated: false,
      checkedAtMs: 123_456,
    });
  });

  it('reports active turns, queued messages, paused queues, active goals, and cron wakes', async () => {
    const selfReminderId = `self-${'a'.repeat(32)}`;
    const { app } = createHarness([makeSession('root')], {
      turns: {
        activeTurn: vi.fn(async () => ({
          turnId: 'turn-1',
          busyReason: 'turn' as const,
          locallyOwned: true,
        })),
        latestTurnActivity: vi.fn(async () => ({
          turnId: 'turn-1',
          acceptedAtMs: 100,
          activityAtMs: 100,
        })),
      },
      queue: {
        snapshot: vi.fn(async () => ({
          pendingCount: 2,
          items: [],
          pause: {
            cause: 'turn-aborted' as const,
            triggerTurnId: 'turn-0',
            pausedAtMs: 90,
          },
        })),
      },
      goals: {
        getBySession: vi.fn(async () => ({ goalId: 'goal-1', status: 'active' })),
      },
      cron: {
        listSessionWakes: vi.fn(() => [
          { cronId: selfReminderId, kind: 'run' as const },
          { cronId: 'cron-regular', kind: 'schedule' as const, nextRunAtMs: 200_000 },
        ]),
      },
    });

    const result = await app.getSessionActivity({}, { id: 'root' });
    expect(result.state).toBe(SessionActivityState.Running);
    expect(result.items).toEqual(
      expect.arrayContaining([
        {
          kind: SessionActivityItemKind.Turn,
          sessionId: 'root',
          refId: 'turn-1',
          status: 'turn',
        },
        {
          kind: SessionActivityItemKind.PausedQueue,
          sessionId: 'root',
          refId: 'turn-0',
          status: 'turn-aborted',
          detail: '2',
        },
        {
          kind: SessionActivityItemKind.ThreadGoal,
          sessionId: 'root',
          refId: 'goal-1',
          status: 'active',
        },
        {
          kind: SessionActivityItemKind.CronRun,
          sessionId: 'root',
          refId: selfReminderId,
          status: 'pending',
          detail: 'self_reminder',
        },
        {
          kind: SessionActivityItemKind.CronSchedule,
          sessionId: 'root',
          refId: 'cron-regular',
          detail: 'cron',
          atMs: 200_000,
        },
      ]),
    );
  });

  it('filters managed_foreground bash tasks, skips child-worker terminal notifications, and marks page_full at 100 rows', async () => {
    const root = makeSession('root');
    const worker = makeSession('child-worker', {
      parentSessionId: 'root',
      sessionType: 'branch',
      sessionKind: 'task',
      visibility: 'hidden',
      purpose: 'local-task:subagent',
    });

    const list = vi.fn(async (query: {
      readonly ownerSessionId: string;
      readonly undeliveredOnly?: boolean;
      readonly excludeDeliveryDeferred?: boolean;
      readonly includeNotification?: boolean;
    }) => {
      if (query.ownerSessionId === 'root' && !query.undeliveredOnly) {
        return [
          makeTask('bash-fg', {
            kind: 'bash',
            metadata: { executionMode: 'managed_foreground' },
          }),
          makeTask('bash-bg', {
            kind: 'bash',
            metadata: { executionMode: 'background' },
          }),
        ];
      }
      if (query.ownerSessionId === 'root' && query.undeliveredOnly) {
        expect(query.excludeDeliveryDeferred).toBe(true);
        expect(query.includeNotification).toBe(true);
        return Array.from({ length: ACTIVITY_TASK_LIMIT }, (_, index) =>
          makeTask(`term-${index}`, {
            status: 'succeeded',
            endedAt: 5_000 + index,
            notification:
              index === 0 ? { state: 'pending' as const } : { state: 'settled' as const },
          }),
        );
      }
      return [];
    });

    const { app } = createHarness([root, worker], { backgroundTasks: { list } });
    const result = await app.getSessionActivity({}, { id: 'root' });

    expect(result.state).toBe(SessionActivityState.Running);
    expect(result.truncated).toBe(true);
    expect(result.items).toEqual([
      {
        kind: SessionActivityItemKind.BackgroundTask,
        sessionId: 'root',
        refId: 'bash-bg',
        status: 'running',
        detail: 'bash:background',
      },
      {
        kind: SessionActivityItemKind.TaskNotification,
        sessionId: 'root',
        refId: 'term-0',
        status: 'succeeded',
        detail: 'bash',
        atMs: 5_000,
      },
      {
        kind: SessionActivityItemKind.TaskNotification,
        sessionId: 'root',
        refId: ACTIVITY_PAGE_FULL_REF_ID,
        status: 'unknown',
        detail: `undelivered terminal tasks exceed the ${ACTIVITY_TASK_LIMIT}-row read`,
      },
    ]);
    // Child worker session must NOT trigger terminal notification reads.
    expect(
      list.mock.calls.filter(
        ([call]) => call.ownerSessionId === 'child-worker' && call.undeliveredOnly === true,
      ),
    ).toHaveLength(0);
  });

  it('propagates WaitingForUser up foreground subagent chains but not background subagents', async () => {
    const root = makeSession('root');
    const fgChild = makeSession('fg-child', {
      parentSessionId: 'root',
      sessionType: 'branch',
      sessionKind: 'task',
    });

    const { app: fgApp } = createHarness([root, fgChild], {
      turns: {
        activeTurn: vi.fn(async (sessionId: string) =>
          sessionId === 'root'
            ? { turnId: 'turn-root', busyReason: 'turn' as const, locallyOwned: true }
            : { turnId: 'turn-child', busyReason: 'turn' as const, locallyOwned: true },
        ),
        latestTurnActivity: vi.fn(async () => undefined),
      },
      backgroundTasks: {
        list: vi.fn(async (query) =>
          query.ownerSessionId === 'root' && !query.undeliveredOnly
            ? [
                makeTask('sub-fg', {
                  kind: 'subagent',
                  status: 'running',
                  ownerSessionId: 'root',
                  metadata: {
                    childSessionId: 'fg-child',
                    executionMode: 'foreground',
                    parentTurnId: 'turn-root',
                  },
                }),
              ]
            : [],
        ),
      },
      permissions: {
        listPending: vi.fn(async () => [
          {
            requestId: 'perm-1',
            sessionId: 'fg-child',
            toolName: 'bash',
            riskLevel: 'high',
            createdAt: 1_000,
          } as never,
        ]),
      },
    });

    const fgResult = await fgApp.getSessionActivity({}, { id: 'root' });
    expect(fgResult.state).toBe(SessionActivityState.WaitingForUser);

    // Background subagent does NOT block root's running turn.
    const { app: bgApp } = createHarness([root, fgChild], {
      turns: {
        activeTurn: vi.fn(async (sessionId: string) =>
          sessionId === 'root'
            ? { turnId: 'turn-root', busyReason: 'turn' as const, locallyOwned: true }
            : undefined,
        ),
        latestTurnActivity: vi.fn(async () => undefined),
      },
      backgroundTasks: {
        list: vi.fn(async (query) =>
          query.ownerSessionId === 'root' && !query.undeliveredOnly
            ? [
                makeTask('sub-bg', {
                  kind: 'subagent',
                  status: 'running',
                  ownerSessionId: 'root',
                  metadata: {
                    childSessionId: 'fg-child',
                    executionMode: 'background',
                  },
                }),
              ]
            : [],
        ),
      },
      permissions: {
        listPending: vi.fn(async () => [
          {
            requestId: 'perm-1',
            sessionId: 'fg-child',
            toolName: 'bash',
            riskLevel: 'high',
            createdAt: 1_000,
          } as never,
        ]),
      },
    });
    const bgResult = await bgApp.getSessionActivity({}, { id: 'root' });
    expect(bgResult.state).toBe(SessionActivityState.Running);
  });

  it('retries once when turn activity changes mid-read and falls back to Running if it changes again', async () => {
    let calls = 0;
    const latestTurnActivity = vi.fn(async () => {
      calls += 1;
      // Pass 1: mark1 = t1:running, mark2 = t1:200 (changed -> retry)
      // Pass 2: mark3 = t1:200, mark4 = t1:200 (stable -> Idle)
      if (calls === 1) {
        return { turnId: 't1', acceptedAtMs: 100, activityAtMs: 100 };
      }
      return { turnId: 't1', acceptedAtMs: 100, completedAtMs: 200, activityAtMs: 200 };
    });

    const { app } = createHarness([makeSession('root')], {
      turns: {
        activeTurn: vi.fn(async () => undefined),
        latestTurnActivity,
      },
    });

    const stableResult = await app.getSessionActivity({}, { id: 'root' });
    expect(stableResult.state).toBe(SessionActivityState.Idle);
    expect(latestTurnActivity).toHaveBeenCalledTimes(4);

    // If every read sees a new turn mark, retry once and report Running.
    let unstableTick = 0;
    const unstableLatest = vi.fn(async () => {
      unstableTick += 1;
      return {
        turnId: `t-${unstableTick}`,
        acceptedAtMs: unstableTick,
        activityAtMs: unstableTick,
      };
    });
    const { app: unstableApp } = createHarness([makeSession('root')], {
      turns: {
        activeTurn: vi.fn(async () => undefined),
        latestTurnActivity: unstableLatest,
      },
    });
    const unstableResult = await unstableApp.getSessionActivity({}, { id: 'root' });
    expect(unstableResult.state).toBe(SessionActivityState.Running);
    expect(unstableLatest).toHaveBeenCalledTimes(4);
  });

  it('caps BFS traversal at MAX_ACTIVITY_SESSIONS and marks truncated=true', async () => {
    const sessions = [
      makeSession('root'),
      ...Array.from({ length: MAX_ACTIVITY_SESSIONS + 5 }, (_, index) =>
        makeSession(`child-${index}`, { parentSessionId: 'root', sessionType: 'branch' }),
      ),
    ];
    const { app } = createHarness(sessions);
    const result = await app.getSessionActivity({}, { id: 'root' });
    expect(result.sessionCount).toBe(MAX_ACTIVITY_SESSIONS);
    expect(result.truncated).toBe(true);
  });

  it('refreshes pendingPermissions on turnChangedDuringRead retry', async () => {
    let latestCalls = 0;
    let permissionCalls = 0;
    const { app } = createHarness([makeSession('root')], {
      turns: {
        activeTurn: vi.fn(async () => undefined),
        latestTurnActivity: vi.fn(async () => {
          latestCalls += 1;
          // Pass 1: collectTree sees turn-1:running, inspectSession sees turn-1:100 -> retry.
          // Pass 2: stable at turn-1:100.
          return latestCalls === 1
            ? { turnId: 'turn-1' }
            : { turnId: 'turn-1', completedAtMs: 100 };
        }),
      },
      permissions: {
        listPending: vi.fn(async () => {
          permissionCalls += 1;
          return permissionCalls === 1
            ? [{ requestId: 'perm-stale', sessionId: 'root' }]
            : [];
        }),
      },
    });

    const result = await app.getSessionActivity({}, { id: 'root' });
    expect(permissionCalls).toBe(2);
    expect(result.state).toBe(SessionActivityState.Idle);
    expect(result.items).toEqual([]);
  });
});

describe('CronService.listSessionWakes', () => {
  it('paginates definitions for a session and returns pending runs and active schedules', () => {
    const defs: CronDefinitionRecord[] = [
      {
        cronId: 'cron-1',
        schedulerId: 'sched-1',
        agentName: 'agent',
        name: 'One',
        prompt: 'ping',
        sessionTarget: { mode: 'sessionId', sessionId: 'sess-1' },
        revision: 1,
        createdAtMs: 200,
        updatedAtMs: 200,
      },
      {
        cronId: 'cron-2',
        schedulerId: 'sched-2',
        agentName: 'agent',
        name: 'Two',
        prompt: 'pong',
        sessionTarget: { mode: 'sessionId', sessionId: 'sess-1' },
        revision: 1,
        createdAtMs: 100,
        updatedAtMs: 100,
      },
    ];
    const service = createCronService({
      lifecycle: {} as never,
      scheduler: {
        inspect: (schedulerId: string) =>
          schedulerId === 'sched-1'
            ? {
                jobId: 'sched-1',
                handlerKey: 'cron.run',
                schedule: { kind: 'once', runAtMs: 5_000 },
                state: 'active',
                nextRunAtMs: 5_000,
                createdAtMs: 200,
                updatedAtMs: 200,
              }
            : {
                jobId: 'sched-2',
                handlerKey: 'cron.run',
                schedule: { kind: 'once', runAtMs: 6_000 },
                state: 'paused',
                createdAtMs: 100,
                updatedAtMs: 100,
              },
      } as never,
      definitions: {
        listPage: vi.fn((query) => {
          expect(query.sessionId).toBe('sess-1');
          return defs;
        }),
      } as never,
      runs: {
        hasPendingForCronId: (cronId: string) => cronId === 'cron-2',
      } as never,
      executor: {} as never,
      sessionCreation: {} as never,
      nowMs: () => 1_000,
      metrics: {} as never,
      modelSelection: {} as never,
    });

    expect(service.listSessionWakes('sess-1')).toEqual([
      { cronId: 'cron-1', kind: 'schedule', nextRunAtMs: 5_000 },
      { cronId: 'cron-2', kind: 'run' },
    ]);
  });
});

describe('Background task query & delivery notification receipts', () => {
  it('excludes deliveryDeferred tasks when excludeDeliveryDeferred is true', () => {
    const deferred = makeTask('t-deferred', {
      status: 'succeeded',
      metadata: { deliveryDeferred: true },
    });
    const normal = makeTask('t-normal', { status: 'succeeded' });

    expect(matchesQuery(deferred, { undeliveredOnly: true, excludeDeliveryDeferred: true })).toBe(
      false,
    );
    expect(matchesQuery(normal, { undeliveredOnly: true, excludeDeliveryDeferred: true })).toBe(
      true,
    );
    expect(matchesQuery(deferred, { undeliveredOnly: true })).toBe(true);
  });

  it('attaches per-task background-task-notification receiptAliases on delivery input', () => {
    const input = buildBackgroundTaskDeliveryInput({
      ownerSessionId: 'root',
      tasks: [
        makeTask('bg_1', { status: 'succeeded' }),
        makeTask('bg_2', { status: 'failed' }),
      ],
      observedTerminalCount: 2,
      requestedTurnId: 'turn-1',
    });
    expect(input.receiptAliases).toEqual([
      backgroundTaskNotificationReceiptId('bg_1'),
      backgroundTaskNotificationReceiptId('bg_2'),
    ]);
    expect(backgroundTaskNotificationReceiptId('bg_1')).toBe('background-task-notification:bg_1');
  });
});
