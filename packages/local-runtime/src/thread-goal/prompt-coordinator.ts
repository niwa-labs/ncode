import type { ThreadGoalState } from '@mavis/goal';

import type { ThreadGoalRuntimeEventSink } from './events.js';
import type { GoalPromptKind } from './prompt.js';
import {
  goalObjectiveKey,
  goalReminderReasons,
  renderGoalModeExitNotice,
  selectGoalReminderPhase,
  selectGoalReminderPromptKind,
  type GoalReminderPhase,
  type GoalReminderPhaseState,
  type GoalReminderPromptKind,
} from './reminder-policy.js';

const MAX_TRACKED_GOAL_PHASES = 512;

interface GoalPromptCoordinatorDeps {
  readonly nowMs: () => number;
  readonly emitRuntimeEvent: ThreadGoalRuntimeEventSink;
}

interface PendingSessionExit {
  readonly notice: string;
  readonly claimedByTurnId?: string;
}

/** Owns transient prompt markers and their reminder observation lifecycle. */
export class GoalPromptCoordinator {
  private readonly pendingObjectiveUpdates = new Set<string>();
  private readonly pendingRecoveryGoals = new Set<string>();
  private readonly deliveredAuditTurns = new Map<string, number>();
  private readonly phaseStates = new Map<string, GoalReminderPhaseState>();
  private readonly pendingSessionExits = new Map<string, PendingSessionExit>();

  constructor(private readonly deps: GoalPromptCoordinatorDeps) {}

  armObjectiveUpdate(goalId: string): void {
    this.pendingObjectiveUpdates.add(goalId);
  }

  clearObjectiveUpdate(goalId: string): void {
    this.pendingObjectiveUpdates.delete(goalId);
  }

  armRecovery(goalId: string): void {
    this.pendingRecoveryGoals.add(goalId);
  }

  clearRecovery(goalId: string): void {
    this.pendingRecoveryGoals.delete(goalId);
  }

  clear(goalId: string): void {
    this.pendingObjectiveUpdates.delete(goalId);
    this.pendingRecoveryGoals.delete(goalId);
    this.deliveredAuditTurns.delete(goalId);
    this.phaseStates.delete(goalId);
  }

  getPhaseState(goalId: string): GoalReminderPhaseState | undefined {
    return this.phaseStates.get(goalId);
  }

  selectPhase(
    goal: Pick<ThreadGoalState, 'goalId' | 'status' | 'turnsUsed' | 'objective'>,
    options?: { readonly turnKey?: string; readonly contextEpoch?: number },
  ): GoalReminderPhase | undefined {
    const forceFull =
      this.pendingObjectiveUpdates.has(goal.goalId) ||
      selectGoalReminderPromptKind({
        goal,
        recoveryPending: this.pendingRecoveryGoals.has(goal.goalId),
        auditAlreadyDelivered: this.deliveredAuditTurns.get(goal.goalId) === goal.turnsUsed,
      }) !== undefined;
    return selectGoalReminderPhase({
      goal,
      previous: this.phaseStates.get(goal.goalId),
      forceFull,
      ...(options?.turnKey !== undefined ? { turnKey: options.turnKey } : {}),
      ...(options?.contextEpoch !== undefined ? { contextEpoch: options.contextEpoch } : {}),
    }).phase;
  }

  /** Transitions an active goal to `exited` and returns `'exit'` once (or idempotently for the same `turnKey`). */
  consumeExitPhase(goalId: string, turnKey?: string): GoalReminderPhase | undefined {
    const previous = this.phaseStates.get(goalId);
    if (!previous) return undefined;
    if (previous.phase === 'active') {
      const next: GoalReminderPhaseState = {
        goalId: previous.goalId,
        objectiveKey: previous.objectiveKey,
        phase: 'exited',
        ...(turnKey !== undefined ? { lastTurnKey: turnKey } : {}),
        lastEmittedPhase: 'exit',
      };
      this.rememberPhaseState(goalId, next);
      return 'exit';
    }
    if (turnKey !== undefined && previous.lastTurnKey === turnKey) {
      this.rememberPhaseState(goalId, previous);
      return 'exit';
    }
    this.phaseStates.delete(goalId);
    return undefined;
  }

  /**
   * Arms one-shot exit notice delivery for the session's next non-goal turn
   * when `goalId` actually transitions out of `active`. Never spawns a turn.
   */
  armSessionExit(
    sessionId: string,
    goalId: string,
    goal?: Pick<ThreadGoalState, 'goalId' | 'status'>,
  ): boolean {
    if (this.consumeExitPhase(goalId) !== 'exit') return false;
    this.rememberSessionExit(sessionId, renderGoalModeExitNotice(goal));
    return true;
  }

  /**
   * Idempotently claims the session's pending Goal exit notice for `turnId`.
   * The entry remains pending until `confirmSessionExitNotice` is called after
   * the turn's user message is committed, so pre-run failures never drop it.
   */
  claimSessionExitNotice(sessionId: string, turnId: string): string | undefined {
    const entry = this.pendingSessionExits.get(sessionId);
    if (!entry) return undefined;
    if (entry.claimedByTurnId !== turnId) {
      this.rememberSessionExit(sessionId, { notice: entry.notice, claimedByTurnId: turnId });
    }
    return entry.notice;
  }

  /** Removes a claimed Goal exit notice once `turnId` actually commits its user message. */
  confirmSessionExitNotice(sessionId: string, turnId: string): void {
    const entry = this.pendingSessionExits.get(sessionId);
    if (!entry || entry.claimedByTurnId !== turnId) return;
    this.pendingSessionExits.delete(sessionId);
  }

  /** Returns and clears the session's pending one-shot Goal exit notice. */
  consumeSessionExitNotice(sessionId: string): string | undefined {
    const entry = this.pendingSessionExits.get(sessionId);
    if (!entry) return undefined;
    this.pendingSessionExits.delete(sessionId);
    return entry.notice;
  }

  /** Drops any pending exit notice (for example when a Goal becomes active again). */
  clearSessionExit(sessionId: string): void {
    this.pendingSessionExits.delete(sessionId);
  }

  selectOverride(goal: ThreadGoalState): GoalPromptKind | undefined {
    if (this.pendingObjectiveUpdates.has(goal.goalId)) return 'objective-updated';
    return selectGoalReminderPromptKind({
      goal,
      recoveryPending: this.pendingRecoveryGoals.has(goal.goalId),
      auditAlreadyDelivered: this.deliveredAuditTurns.get(goal.goalId) === goal.turnsUsed,
    });
  }

  recordSubmitted(
    goal: ThreadGoalState,
    kind: GoalPromptKind,
    options?: {
      readonly turnKey?: string;
      readonly phase?: GoalReminderPhase;
      readonly contextEpoch?: number;
    },
  ): void {
    const turnKey = options?.turnKey ?? `turn:${goal.turnsUsed}`;
    const contextEpoch = options?.contextEpoch;
    const previous = this.phaseStates.get(goal.goalId);
    const objectiveKey = goalObjectiveKey(goal.objective);
    if (kind === 'objective-updated') this.clearObjectiveUpdate(goal.goalId);
    if (kind === 'recovery' || kind === 'recovery-terminal-audit') {
      this.clearRecovery(goal.goalId);
    }
    if (kind === 'budget-limit') {
      if (previous?.phase === 'active') {
        this.rememberPhaseState(goal.goalId, {
          goalId: previous.goalId,
          objectiveKey: previous.objectiveKey,
          phase: 'exited',
          lastTurnKey: turnKey,
          lastEmittedPhase: 'exit',
          ...(contextEpoch !== undefined ? { contextEpoch } : {}),
        });
      }
    } else {
      const sameContextEpoch =
        contextEpoch === undefined || previous?.contextEpoch === contextEpoch;
      const emittedPhase: GoalReminderPhase =
        options?.phase ??
        (kind === 'continuation' || kind === 'nudge'
          ? !previous ||
            previous.phase === 'exited' ||
            previous.goalId !== goal.goalId ||
            previous.objectiveKey !== objectiveKey ||
            !sameContextEpoch
            ? 'full'
            : previous.lastTurnKey === turnKey
              ? previous.lastEmittedPhase
              : 'sparse'
          : 'full');
      this.rememberPhaseState(goal.goalId, {
        goalId: goal.goalId,
        objectiveKey,
        phase: 'active',
        lastTurnKey: turnKey,
        lastEmittedPhase: emittedPhase,
        ...(contextEpoch !== undefined ? { contextEpoch } : {}),
      });
    }
    if (!isGoalReminderPromptKind(kind)) return;

    const reasons = goalReminderReasons(kind);
    if (reasons.includes('terminal-audit')) {
      this.deliveredAuditTurns.set(goal.goalId, goal.turnsUsed);
    }
    this.deps.emitRuntimeEvent({
      type: 'goal.reminder_injected',
      at: this.deps.nowMs(),
      payload: {
        goalId: goal.goalId,
        sessionId: goal.sessionId,
        turnsUsed: goal.turnsUsed,
        reasons: [...reasons],
      },
    });
  }

  private rememberPhaseState(goalId: string, state: GoalReminderPhaseState): void {
    this.phaseStates.delete(goalId);
    this.phaseStates.set(goalId, state);
    while (this.phaseStates.size > MAX_TRACKED_GOAL_PHASES) {
      const oldest = this.phaseStates.keys().next();
      if (oldest.done) return;
      this.phaseStates.delete(oldest.value);
    }
  }

  private rememberSessionExit(sessionId: string, entry: string | PendingSessionExit): void {
    this.pendingSessionExits.delete(sessionId);
    this.pendingSessionExits.set(
      sessionId,
      typeof entry === 'string' ? { notice: entry } : entry,
    );
    while (this.pendingSessionExits.size > MAX_TRACKED_GOAL_PHASES) {
      const oldest = this.pendingSessionExits.keys().next();
      if (oldest.done) return;
      this.pendingSessionExits.delete(oldest.value);
    }
  }
}

function isGoalReminderPromptKind(kind: GoalPromptKind): kind is GoalReminderPromptKind {
  return kind === 'recovery' || kind === 'terminal-audit' || kind === 'recovery-terminal-audit';
}
