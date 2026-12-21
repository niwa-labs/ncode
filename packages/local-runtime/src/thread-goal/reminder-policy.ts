import { digestThreadGoalObjective, type ThreadGoalState } from '@mavis/goal';

export const GOAL_TERMINAL_AUDIT_INTERVAL = 5;

export type GoalReminderReason = 'recovery' | 'terminal-audit';
export type GoalReminderPromptKind = 'recovery' | 'terminal-audit' | 'recovery-terminal-audit';
export type GoalReminderPhase = 'full' | 'sparse' | 'exit';

export interface GoalReminderPhaseState {
  readonly goalId: string;
  readonly objectiveKey: string;
  readonly phase: 'active' | 'exited';
  readonly lastTurnKey?: string;
  readonly lastEmittedPhase: GoalReminderPhase;
  readonly contextEpoch?: number;
}

export function selectGoalReminderPromptKind(input: {
  readonly goal: Pick<ThreadGoalState, 'status' | 'turnsUsed'>;
  readonly recoveryPending: boolean;
  readonly auditAlreadyDelivered?: boolean;
}): GoalReminderPromptKind | undefined {
  if (input.goal.status !== 'active') return undefined;
  const auditDue =
    input.auditAlreadyDelivered !== true &&
    input.goal.turnsUsed > 0 &&
    input.goal.turnsUsed % GOAL_TERMINAL_AUDIT_INTERVAL === 0;
  if (input.recoveryPending && auditDue) return 'recovery-terminal-audit';
  if (input.recoveryPending) return 'recovery';
  if (auditDue) return 'terminal-audit';
  return undefined;
}

export function goalReminderReasons(kind: GoalReminderPromptKind): readonly GoalReminderReason[] {
  if (kind === 'recovery-terminal-audit') return ['recovery', 'terminal-audit'];
  return [kind];
}

export function goalObjectiveKey(objective: string): string {
  return digestThreadGoalObjective(objective).slice(0, 16);
}

/**
 * Pure transition rule for Goal reminder phases:
 * - `full` on entry, objective change, re-activation after exit, or `forceFull`
 * - `sparse` on subsequent active turns with the same goal and objective
 * - `exit` once when leaving `active` after previously emitting `full` or `sparse`
 * - `undefined` while inactive with no pending exit notice (no churn)
 * Same `turnKey` replays the prior phase idempotently.
 */
export function selectGoalReminderPhase(input: {
  readonly goal: Pick<ThreadGoalState, 'goalId' | 'status' | 'turnsUsed' | 'objective'>;
  readonly previous?: GoalReminderPhaseState;
  readonly forceFull?: boolean;
  readonly turnKey?: string;
  readonly contextEpoch?: number;
}): {
  readonly phase?: GoalReminderPhase;
  readonly nextState?: GoalReminderPhaseState;
} {
  const { goal, previous, forceFull, turnKey, contextEpoch } = input;
  const resolvedTurnKey = turnKey ?? `turn:${goal.turnsUsed}`;
  if (goal.status === 'active') {
    const objectiveKey = goalObjectiveKey(goal.objective);
    const sameContextEpoch =
      contextEpoch === undefined || previous?.contextEpoch === contextEpoch;
    if (
      !previous ||
      previous.phase === 'exited' ||
      previous.goalId !== goal.goalId ||
      previous.objectiveKey !== objectiveKey ||
      !sameContextEpoch ||
      forceFull === true
    ) {
      return {
        phase: 'full',
        nextState: {
          goalId: goal.goalId,
          objectiveKey,
          phase: 'active',
          lastTurnKey: resolvedTurnKey,
          lastEmittedPhase: 'full',
          ...(contextEpoch !== undefined ? { contextEpoch } : {}),
        },
      };
    }
    if (previous.lastTurnKey === resolvedTurnKey) {
      return { phase: previous.lastEmittedPhase, nextState: previous };
    }
    return {
      phase: 'sparse',
      nextState: {
        goalId: goal.goalId,
        objectiveKey,
        phase: 'active',
        lastTurnKey: resolvedTurnKey,
        lastEmittedPhase: 'sparse',
        ...(contextEpoch !== undefined ? { contextEpoch } : {}),
      },
    };
  }

  if (!previous) return {};
  if (previous.phase === 'active') {
    return {
      phase: 'exit',
      nextState: {
        goalId: previous.goalId,
        objectiveKey: previous.objectiveKey,
        phase: 'exited',
        ...(turnKey !== undefined ? { lastTurnKey: turnKey } : {}),
        lastEmittedPhase: 'exit',
        ...(contextEpoch !== undefined ? { contextEpoch } : {}),
      },
    };
  }
  if (turnKey !== undefined && previous.lastTurnKey === turnKey) {
    return { phase: previous.lastEmittedPhase, nextState: previous };
  }
  return {};
}

export function renderGoalModeExitNotice(
  goal?: Pick<ThreadGoalState, 'goalId' | 'status'>,
): string {
  const status = goal ? ` (status: ${goal.status})` : '';
  return `<system-reminder>\nThe active Goal has ended${status}. Goal continuation rules no longer apply; follow the user's current instructions.\n</system-reminder>`;
}
