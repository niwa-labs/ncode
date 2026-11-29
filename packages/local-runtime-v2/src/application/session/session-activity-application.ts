import type { ProcessLocalContext } from '@mavis/conversation-contract';
import { isLocalChildWorkerSession } from '@mavis/local-runtime';
import {
  SessionActivityItemKind,
  SessionActivityState,
  type GetSessionActivityInput,
  type GetSessionActivityResult,
  type SessionActivityItem,
} from '@mavis/protocol/local';

import type { CronService } from '../../service/cron/index.js';
import type {
  CommittedQueueCapability,
  SessionRecord,
  SessionRepository,
} from '../../service/session-system/index.js';
import type { TurnSystemOwner } from '../../service/turn-system/index.js';
import { AppError } from '../errors.js';
import type {
  LocalRuntimeApplication,
  LocalRuntimeBackgroundTaskView,
} from './process-local-application-contract.js';

export const MAX_ACTIVITY_SESSIONS = 64;
export const ACTIVITY_TASK_LIMIT = 100;
export const ACTIVITY_PAGE_FULL_REF_ID = 'page_full';

const ACTIVE_TASK_STATUSES = ['queued', 'running', 'stopping'] as const;
const TERMINAL_TASK_STATUSES = ['succeeded', 'failed', 'canceled', 'lost'] as const;
const SELF_REMINDER_CRON_ID_PATTERN = /^self-[a-f0-9]{32}$/;

const ACTIVE_GOAL_STATUSES: Readonly<Record<string, boolean>> = {
  active: true,
};

type TurnInspection = NonNullable<TurnSystemOwner['inspection']>;
type ActiveTurnView = Awaited<ReturnType<TurnInspection['activeTurn']>>;
type QueueSnapshotView = Awaited<ReturnType<CommittedQueueCapability['snapshot']>>;
type PendingPermissionView = Awaited<
  ReturnType<NonNullable<LocalRuntimeApplication['permissions']>['listPending']>
>[number];
type PendingQuestionnaireView = Awaited<
  ReturnType<NonNullable<LocalRuntimeApplication['questionnaires']>['getPending']>
>;

export interface SessionActivityGoalPort {
  getBySession(sessionId: string): Promise<
    | {
        readonly goalId: string;
        readonly status: string;
      }
    | undefined
  >;
}

export interface SessionActivityApplicationOptions {
  readonly sessions: Pick<SessionRepository, 'get' | 'listChildren'>;
  readonly turns: Pick<TurnInspection, 'activeTurn' | 'latestTurnActivity'>;
  readonly queue: Pick<CommittedQueueCapability, 'snapshot'>;
  readonly backgroundTasks?: NonNullable<LocalRuntimeApplication['backgroundTasks']>;
  readonly questionnaires?: Pick<
    NonNullable<LocalRuntimeApplication['questionnaires']>,
    'getPending'
  >;
  readonly permissions?: Pick<
    NonNullable<LocalRuntimeApplication['permissions']>,
    'listPending'
  >;
  readonly goals?: SessionActivityGoalPort;
  readonly cron?: Pick<CronService, 'listSessionWakes'>;
  readonly nowMs?: () => number;
}

interface SubagentTaskLink {
  readonly childSessionId: string;
  readonly ownerSessionId: string;
  readonly waitingTurnId?: string;
}

interface InspectedSessionActivity {
  readonly items: readonly SessionActivityItem[];
  readonly turnChangedDuringRead: boolean;
  readonly childSessionOfTask: ReadonlyMap<string, SubagentTaskLink>;
  readonly tasksTruncated: boolean;
}

export class SessionActivityApplication {
  private readonly nowMs: () => number;

  constructor(private readonly options: SessionActivityApplicationOptions) {
    this.nowMs = options.nowMs ?? Date.now;
  }

  async getSessionActivity(
    _ctx: ProcessLocalContext,
    req: GetSessionActivityInput,
  ): Promise<GetSessionActivityResult> {
    const id = req.id.trim();
    if (!id) {
      throw new AppError(400, 'INVALID_SESSION_ID', 'Session id is required.');
    }
    const root = await this.options.sessions.get(id);
    if (!root) {
      throw new AppError(404, 'SESSION_NOT_FOUND', `Session not found: ${id}`);
    }

    const checkedAtMs = this.nowMs();
    let pendingPermissions = (await this.options.permissions?.listPending()) ?? [];
    let { sessions, marks, truncated } = await this.collectTree(root);
    let inspected = await Promise.all(
      sessions.map((session) => this.inspectSession(session, marks, pendingPermissions)),
    );

    if (inspected.some((entry) => entry.turnChangedDuringRead)) {
      pendingPermissions = (await this.options.permissions?.listPending()) ?? [];
      ({ sessions, marks, truncated } = await this.collectTree(root));
      inspected = await Promise.all(
        sessions.map((session) => this.inspectSession(session, marks, pendingPermissions)),
      );
    }

    const items = inspected.flatMap((entry) => entry.items);
    truncated ||= inspected.some((entry) => entry.tasksTruncated);
    const childSessionOfTask = new Map(
      inspected.flatMap((entry) => [...entry.childSessionOfTask]),
    );
    const state = inspected.some((entry) => entry.turnChangedDuringRead)
      ? SessionActivityState.Running
      : reduceActivityState(items, childSessionOfTask);

    return {
      state,
      items,
      sessionCount: sessions.length,
      truncated,
      checkedAtMs,
    };
  }

  private async collectTree(root: SessionRecord): Promise<{
    readonly sessions: readonly SessionRecord[];
    readonly marks: ReadonlyMap<string, string>;
    readonly truncated: boolean;
  }> {
    const seen = new Set<string>([root.sessionId]);
    const sessions: SessionRecord[] = [root];
    const marks = new Map<string, string>();
    for (const session of sessions) {
      marks.set(session.sessionId, await this.turnMark(session.sessionId));
      const children = await this.options.sessions.listChildren(session.sessionId);
      for (const child of children) {
        if (seen.has(child.sessionId)) continue;
        if (sessions.length >= MAX_ACTIVITY_SESSIONS) {
          return { sessions, marks, truncated: true };
        }
        seen.add(child.sessionId);
        sessions.push(child);
      }
    }
    return { sessions, marks, truncated: false };
  }

  private async inspectSession(
    session: SessionRecord,
    marks: ReadonlyMap<string, string>,
    pendingPermissions: readonly PendingPermissionView[],
  ): Promise<InspectedSessionActivity> {
    const { sessionId } = session;
    const beforeMark = marks.get(sessionId) ?? (await this.turnMark(sessionId));
    const cronWakes = this.options.cron?.listSessionWakes(sessionId) ?? [];
    const [queue, activeTasks, notifications, goal, questionnaire] = await Promise.all([
      this.options.queue.snapshot(sessionId),
      this.listTasks(sessionId, ACTIVE_TASK_STATUSES, false),
      isChildWorkerSession(session)
        ? Promise.resolve<readonly LocalRuntimeBackgroundTaskView[]>([])
        : this.listTasks(sessionId, TERMINAL_TASK_STATUSES, true),
      this.options.goals?.getBySession(sessionId),
      this.options.questionnaires?.getPending({
        agentName: session.agentName,
        sessionId,
      }),
    ]);
    const activeTurn = await this.options.turns.activeTurn(sessionId);
    const afterMark = await this.turnMark(sessionId);
    const turnChangedDuringRead = beforeMark !== afterMark;

    return {
      items: buildSessionActivityItems(sessionId, {
        turn: activeTurn,
        queue,
        tasks: activeTasks,
        notifications,
        goal,
        cronWakes,
        questionnaire,
        permissions: pendingPermissions.filter((permission) => permission.sessionId === sessionId),
      }),
      turnChangedDuringRead,
      childSessionOfTask: collectSubagentTaskLinks(activeTasks),
      tasksTruncated:
        activeTasks.length >= ACTIVITY_TASK_LIMIT ||
        notifications.length >= ACTIVITY_TASK_LIMIT,
    };
  }

  private async turnMark(sessionId: string): Promise<string> {
    const latest = await this.options.turns.latestTurnActivity?.(sessionId);
    if (latest) return `${latest.turnId}:${latest.completedAtMs ?? 'running'}`;
    const active = await this.options.turns.activeTurn(sessionId);
    return active ? `${active.turnId}:running` : '';
  }

  private async listTasks(
    sessionId: string,
    statuses: readonly LocalRuntimeBackgroundTaskView['status'][],
    terminalNotifications: boolean,
  ): Promise<readonly LocalRuntimeBackgroundTaskView[]> {
    const backgroundTasks = this.options.backgroundTasks;
    if (!backgroundTasks) return [];
    const rows = await backgroundTasks.list({
      ownerSessionId: sessionId,
      statuses,
      limit: ACTIVITY_TASK_LIMIT,
      ...(terminalNotifications
        ? {
            undeliveredOnly: true,
            excludeDeliveryDeferred: true,
            includeNotification: true,
          }
        : {}),
    });
    return terminalNotifications
      ? rows
      : rows.filter(
          (task) => !(task.kind === 'bash' && task.metadata?.executionMode === 'managed_foreground'),
        );
  }
}

function isChildWorkerSession(session: SessionRecord): boolean {
  return isLocalChildWorkerSession({
    sessionType: session.sessionType,
    parentSessionId: session.parentSessionId,
    visibility: session.visibility,
    sessionKind: session.sessionKind === 'unknown' ? undefined : session.sessionKind,
    purpose: session.purpose,
  });
}

function buildSessionActivityItems(
  sessionId: string,
  input: {
    readonly turn: ActiveTurnView;
    readonly queue: QueueSnapshotView;
    readonly tasks: readonly LocalRuntimeBackgroundTaskView[];
    readonly notifications: readonly LocalRuntimeBackgroundTaskView[];
    readonly goal: { readonly goalId: string; readonly status: string } | undefined;
    readonly cronWakes: ReturnType<CronService['listSessionWakes']>;
    readonly questionnaire: PendingQuestionnaireView | undefined;
    readonly permissions: readonly PendingPermissionView[];
  },
): SessionActivityItem[] {
  const items: SessionActivityItem[] = [];
  if (input.turn) {
    items.push({
      kind: SessionActivityItemKind.Turn,
      sessionId,
      refId: input.turn.turnId,
      status: input.turn.busyReason,
    });
  }
  items.push(...buildQueueActivityItems(sessionId, input.queue));
  items.push(...buildTaskActivityItems(sessionId, input.tasks, input.notifications));
  if (input.goal && ACTIVE_GOAL_STATUSES[input.goal.status]) {
    items.push({
      kind: SessionActivityItemKind.ThreadGoal,
      sessionId,
      refId: input.goal.goalId,
      status: input.goal.status,
    });
  }
  items.push(...buildCronActivityItems(sessionId, input.cronWakes));
  if (input.questionnaire) {
    items.push({
      kind: SessionActivityItemKind.Questionnaire,
      sessionId,
      refId: input.questionnaire.id,
      detail: input.questionnaire.mode,
    });
  }
  for (const permission of input.permissions) {
    items.push({
      kind: SessionActivityItemKind.Permission,
      sessionId,
      refId: permission.requestId,
    });
  }
  return items;
}

function collectSubagentTaskLinks(
  tasks: readonly LocalRuntimeBackgroundTaskView[],
): Map<string, SubagentTaskLink> {
  const links = new Map<string, SubagentTaskLink>();
  for (const task of tasks) {
    const childSessionId = task.metadata?.childSessionId;
    if (task.kind !== 'subagent' || typeof childSessionId !== 'string') continue;
    const parentTurnId = task.metadata?.parentTurnId;
    const waitingTurnId =
      task.metadata?.executionMode === 'foreground' && typeof parentTurnId === 'string'
        ? parentTurnId
        : undefined;
    links.set(task.taskId, {
      childSessionId,
      ownerSessionId: task.ownerSessionId,
      ...(waitingTurnId !== undefined ? { waitingTurnId } : {}),
    });
  }
  return links;
}

function buildQueueActivityItems(
  sessionId: string,
  queue: QueueSnapshotView,
): SessionActivityItem[] {
  if (queue.pendingCount <= 0) return [];
  const detail = String(queue.pendingCount);
  if (queue.pause) {
    return [
      {
        kind: SessionActivityItemKind.PausedQueue,
        sessionId,
        refId: queue.pause.triggerTurnId,
        status: queue.pause.cause,
        detail,
      },
    ];
  }
  return [
    {
      kind: SessionActivityItemKind.QueuedMessages,
      sessionId,
      detail,
    },
  ];
}

function buildTaskActivityItems(
  sessionId: string,
  tasks: readonly LocalRuntimeBackgroundTaskView[],
  notifications: readonly LocalRuntimeBackgroundTaskView[],
): SessionActivityItem[] {
  const toItem = (
    task: LocalRuntimeBackgroundTaskView,
    kind: SessionActivityItemKind,
  ): SessionActivityItem => {
    const executionMode = task.metadata?.executionMode;
    return {
      kind,
      sessionId,
      refId: task.taskId,
      status: task.status,
      detail:
        typeof executionMode === 'string' && executionMode
          ? `${task.kind}:${executionMode}`
          : task.kind,
      ...(kind === SessionActivityItemKind.TaskNotification && task.endedAt !== undefined
        ? { atMs: task.endedAt }
        : {}),
    };
  };

  const items: SessionActivityItem[] = [
    ...tasks.map((task) => toItem(task, SessionActivityItemKind.BackgroundTask)),
    ...notifications
      .filter(
        (task) =>
          task.notification?.state === 'pending' ||
          (task.notification === undefined && task.deliveredAt === undefined),
      )
      .map((task) => toItem(task, SessionActivityItemKind.TaskNotification)),
  ];

  if (notifications.length >= ACTIVITY_TASK_LIMIT) {
    items.push({
      kind: SessionActivityItemKind.TaskNotification,
      sessionId,
      refId: ACTIVITY_PAGE_FULL_REF_ID,
      status: 'unknown',
      detail: `undelivered terminal tasks exceed the ${ACTIVITY_TASK_LIMIT}-row read`,
    });
  }
  return items;
}

function cronActivityDetail(cronId: string): 'self_reminder' | 'cron' {
  return SELF_REMINDER_CRON_ID_PATTERN.test(cronId) ? 'self_reminder' : 'cron';
}

function buildCronActivityItems(
  sessionId: string,
  wakes: ReturnType<CronService['listSessionWakes']>,
): SessionActivityItem[] {
  return wakes.map((wake) => {
    const detail = cronActivityDetail(wake.cronId);
    if (wake.kind === 'run') {
      return {
        kind: SessionActivityItemKind.CronRun,
        sessionId,
        refId: wake.cronId,
        status: 'pending',
        detail,
      };
    }
    return {
      kind: SessionActivityItemKind.CronSchedule,
      sessionId,
      refId: wake.cronId,
      detail,
      ...(wake.nextRunAtMs !== undefined ? { atMs: wake.nextRunAtMs } : {}),
    };
  });
}

const DEFAULT_STATE_BY_KIND: Readonly<Record<SessionActivityItemKind, SessionActivityState>> = {
  [SessionActivityItemKind.Turn]: SessionActivityState.Running,
  [SessionActivityItemKind.QueuedMessages]: SessionActivityState.Running,
  [SessionActivityItemKind.BackgroundTask]: SessionActivityState.Running,
  [SessionActivityItemKind.TaskNotification]: SessionActivityState.Running,
  [SessionActivityItemKind.ThreadGoal]: SessionActivityState.Running,
  [SessionActivityItemKind.TeamPlan]: SessionActivityState.Running,
  [SessionActivityItemKind.CronRun]: SessionActivityState.Running,
  [SessionActivityItemKind.Questionnaire]: SessionActivityState.WaitingForUser,
  [SessionActivityItemKind.Permission]: SessionActivityState.WaitingForUser,
  [SessionActivityItemKind.PausedQueue]: SessionActivityState.WaitingForUser,
  [SessionActivityItemKind.CronSchedule]: SessionActivityState.Scheduled,
};

function reduceActivityState(
  items: readonly SessionActivityItem[],
  childSessionOfTask: ReadonlyMap<string, SubagentTaskLink>,
): SessionActivityState {
  const blockedSessions = new Set(
    items
      .filter(
        (item) =>
          item.kind === SessionActivityItemKind.Questionnaire ||
          item.kind === SessionActivityItemKind.Permission,
      )
      .map((item) => item.sessionId),
  );
  const foregroundSubagents = [...childSessionOfTask.values()].filter(
    (link) => link.waitingTurnId !== undefined,
  );
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const link of foregroundSubagents) {
      if (blockedSessions.has(link.childSessionId) && !blockedSessions.has(link.ownerSessionId)) {
        blockedSessions.add(link.ownerSessionId);
        expanded = true;
      }
    }
  }

  const isWaitingBecauseBlocked = (item: SessionActivityItem): boolean => {
    if (
      blockedSessions.has(item.sessionId) &&
      (item.kind === SessionActivityItemKind.Turn ||
        item.kind === SessionActivityItemKind.ThreadGoal ||
        item.kind === SessionActivityItemKind.QueuedMessages)
    ) {
      return true;
    }
    if (item.kind === SessionActivityItemKind.BackgroundTask && item.refId !== undefined) {
      const link = childSessionOfTask.get(item.refId);
      return link !== undefined && blockedSessions.has(link.childSessionId);
    }
    return false;
  };

  const effectiveStates = items.map((item) =>
    isWaitingBecauseBlocked(item)
      ? SessionActivityState.WaitingForUser
      : DEFAULT_STATE_BY_KIND[item.kind],
  );
  for (const candidate of [
    SessionActivityState.Running,
    SessionActivityState.WaitingForUser,
    SessionActivityState.Scheduled,
  ]) {
    if (effectiveStates.includes(candidate)) return candidate;
  }
  return SessionActivityState.Idle;
}
