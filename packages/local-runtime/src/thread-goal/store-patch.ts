import {
  ThreadGoalBudgetLimitExhaustedError,
  ThreadGoalBudgetLimitedError,
  ThreadGoalEpochConflictError,
  ThreadGoalObjectiveConflictError,
  ThreadGoalStatusConflictError,
  ThreadGoalTokenBudgetExhaustedError,
  type ThreadGoalBudgetLimits,
  type ThreadGoalPatchInput,
  type ThreadGoalState,
} from '@mavis/goal';

import type { DatabaseLike } from '../persistence/db.js';
import {
  isKnownThreadGoalStatus,
  positiveOrNull,
  rowToThreadGoalState,
  validateOptionalPositiveInteger,
  validateOptionalVerificationMode,
  validateOptionalVerifyCommand,
  type ThreadGoalDbRow,
} from './store-row.js';

/** Apply a user-authored Goal mutation and advance the admission epoch. */
export function patchThreadGoal(
  db: DatabaseLike,
  nowMs: () => number,
  goalId: string,
  input: ThreadGoalPatchInput,
  defaultLimits?: ThreadGoalBudgetLimits,
): ThreadGoalState {
  const existing = db
    .prepare(`SELECT * FROM local_runtime_thread_goals WHERE goal_id = ?`)
    .get(goalId) as ThreadGoalDbRow | undefined;
  const state = rowToThreadGoalState(existing);
  if (!state) {
    throw new Error(`Thread goal not found: ${goalId}`);
  }
  if (state.status === input.rejectIfCurrentStatus) {
    throw new ThreadGoalStatusConflictError(goalId, state.status);
  }
  if (
    input.rejectIfObjectiveChangedFrom !== undefined &&
    state.objective !== input.rejectIfObjectiveChangedFrom
  ) {
    throw new ThreadGoalObjectiveConflictError(
      goalId,
      input.rejectIfObjectiveChangedFrom,
      state.objective,
    );
  }
  if (
    input.rejectIfUpdatedAtChangedFrom !== undefined &&
    state.updatedAt !== input.rejectIfUpdatedAtChangedFrom
  ) {
    throw new ThreadGoalEpochConflictError(
      goalId,
      input.rejectIfUpdatedAtChangedFrom,
      state.updatedAt,
    );
  }

  const validatedTurnBudget =
    input.turnBudget === undefined
      ? undefined
      : validateOptionalPositiveInteger(input.turnBudget, 'turnBudget');
  const validatedTimeBudgetSeconds =
    input.timeBudgetSeconds === undefined
      ? undefined
      : validateOptionalPositiveInteger(input.timeBudgetSeconds, 'timeBudgetSeconds');
  const validatedVerifyCommand =
    input.verifyCommand === undefined
      ? undefined
      : validateOptionalVerifyCommand(input.verifyCommand);
  const validatedVerifyTimeoutSeconds =
    input.verifyTimeoutSeconds === undefined
      ? undefined
      : validateOptionalPositiveInteger(input.verifyTimeoutSeconds, 'verifyTimeoutSeconds');
  const validatedVerificationMode =
    input.verificationMode === undefined
      ? undefined
      : validateOptionalVerificationMode(input.verificationMode);

  if (typeof input.tokenBudget === 'number' && input.tokenBudget <= state.tokensUsed) {
    throw new ThreadGoalTokenBudgetExhaustedError(goalId, state.tokensUsed, input.tokenBudget);
  }
  if (typeof validatedTurnBudget === 'number' && validatedTurnBudget <= state.turnsUsed) {
    throw new ThreadGoalBudgetLimitExhaustedError(
      goalId,
      'main_turn',
      state.turnsUsed,
      validatedTurnBudget,
    );
  }
  if (
    typeof validatedTimeBudgetSeconds === 'number' &&
    validatedTimeBudgetSeconds <= state.timeUsedSeconds
  ) {
    throw new ThreadGoalBudgetLimitExhaustedError(
      goalId,
      'active_time',
      state.timeUsedSeconds,
      validatedTimeBudgetSeconds,
    );
  }

  // `tokenBudget === undefined` means "don't touch"; an explicit
  // `null` clears the cap; a positive integer sets it.
  const nextTokenBudget =
    input.tokenBudget === undefined ? state.tokenBudget : positiveOrNull(input.tokenBudget);
  const nextTurnBudget =
    validatedTurnBudget === undefined ? state.turnBudget : validatedTurnBudget;
  const nextTimeBudgetSeconds =
    validatedTimeBudgetSeconds === undefined ? state.timeBudgetSeconds : validatedTimeBudgetSeconds;
  const nextVerifyCommand =
    validatedVerifyCommand === undefined ? state.verifyCommand : validatedVerifyCommand;
  const nextVerifyTimeoutSeconds =
    validatedVerifyTimeoutSeconds === undefined
      ? state.verifyTimeoutSeconds
      : validatedVerifyTimeoutSeconds;
  const nextVerificationMode =
    validatedVerificationMode === undefined ? state.verificationMode : validatedVerificationMode;

  const budgetCapEdited =
    input.tokenBudget !== undefined ||
    input.turnBudget !== undefined ||
    input.timeBudgetSeconds !== undefined;
  const effectiveTokenLimit = nextTokenBudget ?? positiveOrNull(defaultLimits?.tokens);
  const effectiveTurnLimit = nextTurnBudget ?? positiveOrNull(defaultLimits?.mainTurns);
  const effectiveTimeLimit =
    nextTimeBudgetSeconds ??
    positiveOrNull(state.activeSecondsLimit) ??
    positiveOrNull(defaultLimits?.activeSeconds);
  const firstExhaustedDimension = firstExhaustedBudgetDimension(
    state.tokensUsed,
    state.turnsUsed,
    state.timeUsedSeconds,
    effectiveTokenLimit,
    effectiveTurnLimit,
    effectiveTimeLimit,
  );
  const allBudgetDimensionsUnexhausted = firstExhaustedDimension === undefined;

  const resolvedExhaustedReason = isBudgetReasonResolved({
    statusReason: state.statusReason,
    tokensUsed: state.tokensUsed,
    turnsUsed: state.turnsUsed,
    timeUsedSeconds: state.timeUsedSeconds,
    effectiveTokenLimit,
    effectiveTurnLimit,
    effectiveTimeLimit,
    editedToken: input.tokenBudget !== undefined,
    editedTurn: input.turnBudget !== undefined,
    editedTime: input.timeBudgetSeconds !== undefined,
  });
  const canRecoverBudgetLimited =
    state.status === 'budget_limited' &&
    budgetCapEdited &&
    resolvedExhaustedReason &&
    allBudgetDimensionsUnexhausted;
  const autoRearmsBudgetLimited = canRecoverBudgetLimited && input.status === undefined;
  const explicitlyResumesBudgetLimited = canRecoverBudgetLimited && input.status === 'active';
  const resumesBudgetLimited = autoRearmsBudgetLimited || explicitlyResumesBudgetLimited;
  const advancesLimitedReason =
    state.status === 'budget_limited' &&
    budgetCapEdited &&
    resolvedExhaustedReason &&
    firstExhaustedDimension !== undefined &&
    input.status === undefined &&
    input.statusReason === undefined;

  if (input.status === 'active' && state.status === 'budget_limited' && !explicitlyResumesBudgetLimited) {
    throw new ThreadGoalBudgetLimitedError(goalId);
  }
  if (input.status === 'active' && !isKnownThreadGoalStatus(existing?.status)) {
    throw new ThreadGoalStatusConflictError(goalId, 'paused');
  }
  if (input.status === 'active' && state.status === 'complete') {
    throw new ThreadGoalStatusConflictError(goalId, state.status);
  }

  // `updated_at_ms` is also the Goal decision epoch. A user-authored
  // mutation must invalidate an in-flight settlement even when both
  // writes happen inside the same wall-clock millisecond.
  const now = Math.max(nowMs(), state.updatedAt + 1);
  const nextStatus = autoRearmsBudgetLimited ? 'active' : (input.status ?? state.status);
  const nextObjective = input.objective ?? state.objective;
  const nextResources = input.objectiveResources ?? state.objectiveResources ?? [];
  const objectiveChanged =
    (input.objective !== undefined && input.objective !== state.objective) ||
    JSON.stringify(nextResources) !== JSON.stringify(state.objectiveResources ?? []);
  const resumed =
    resumesBudgetLimited ||
    (input.status === 'active' &&
      (state.status === 'paused' ||
        state.status === 'blocked' ||
        state.status === 'usage_limited'));
  const nextReplyFingerprint = objectiveChanged || resumed ? null : state.replyFingerprint;
  const nextNoProgressStreak = objectiveChanged || resumed ? 0 : state.noProgressStreak;
  // The no-tool streak is a separate column with its own explicit clear list:
  // advancing the epoch alone must never be read as "the user re-armed this
  // counter", so every user-authored reset writes it by name.
  const nextNoToolStreak = objectiveChanged || resumed ? 0 : state.noToolStreak;
  const nextLastVerification = objectiveChanged ? undefined : state.lastVerification;
  const nextLastWorkerProposal = objectiveChanged ? undefined : state.lastWorkerProposal;
  const nextStatusReason =
    input.statusReason !== undefined
      ? input.statusReason
      : autoRearmsBudgetLimited
        ? null
        : advancesLimitedReason
          ? (`budget_limited(${firstExhaustedDimension})` as const)
          : input.status !== undefined && input.status !== state.status
            ? null
            : state.statusReason;

  const rejectStatus = input.rejectIfCurrentStatus;
  const expectedObjective = input.rejectIfObjectiveChangedFrom;
  const expectedUpdatedAt = input.rejectIfUpdatedAtChangedFrom;
  const result = db
    .prepare(
      `UPDATE local_runtime_thread_goals
       SET status = ?, objective = ?, token_budget = ?, turn_budget = ?,
           time_budget_seconds = ?, verify_command = ?, verify_timeout_seconds = ?,
           verification_mode = ?, reply_fingerprint = ?,
           no_progress_streak = ?, no_tool_streak = ?, last_verification = ?,
           last_worker_proposal = ?,
           status_reason = ?, updated_at_ms = ?, objective_resources_json = ?
       WHERE goal_id = ?${rejectStatus ? ' AND status <> ?' : ''}${
         expectedObjective !== undefined ? ' AND objective = ?' : ''
       }${expectedUpdatedAt !== undefined ? ' AND updated_at_ms = ?' : ''}`,
    )
    .run(
      nextStatus,
      nextObjective,
      nextTokenBudget,
      nextTurnBudget,
      nextTimeBudgetSeconds,
      nextVerifyCommand,
      nextVerifyTimeoutSeconds,
      nextVerificationMode,
      nextReplyFingerprint,
      nextNoProgressStreak,
      nextNoToolStreak,
      nextLastVerification === undefined ? null : JSON.stringify(nextLastVerification),
      nextLastWorkerProposal === undefined ? null : JSON.stringify(nextLastWorkerProposal),
      nextStatusReason,
      now,
      JSON.stringify(nextResources),
      goalId,
      ...(rejectStatus ? [rejectStatus] : []),
      ...(expectedObjective !== undefined ? [expectedObjective] : []),
      ...(expectedUpdatedAt !== undefined ? [expectedUpdatedAt] : []),
    ) as { changes?: number };

  if (
    (rejectStatus || expectedObjective !== undefined || expectedUpdatedAt !== undefined) &&
    (result.changes ?? 0) === 0
  ) {
    const latest = db
      .prepare(`SELECT * FROM local_runtime_thread_goals WHERE goal_id = ?`)
      .get(goalId) as ThreadGoalDbRow | undefined;
    const current = rowToThreadGoalState(latest);
    if (!current) throw new Error(`Thread goal not found: ${goalId}`);
    if (rejectStatus && current.status === rejectStatus) {
      throw new ThreadGoalStatusConflictError(goalId, current.status);
    }
    if (expectedObjective !== undefined && current.objective !== expectedObjective) {
      throw new ThreadGoalObjectiveConflictError(goalId, expectedObjective, current.objective);
    }
    if (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) {
      throw new ThreadGoalEpochConflictError(goalId, expectedUpdatedAt, current.updatedAt);
    }
    throw new Error(`Thread goal guarded patch made no change: ${goalId}`);
  }

  return {
    goalId: state.goalId,
    sessionId: state.sessionId,
    objective: nextObjective,
    objectiveResources: nextResources,
    status: nextStatus,
    createdAt: state.createdAt,
    updatedAt: now,
    // patch never touches accounting — it's status / objective / budget / verify only.
    tokensUsed: state.tokensUsed,
    turnsUsed: state.turnsUsed,
    timeUsedSeconds: state.timeUsedSeconds,
    tokenBudget: nextTokenBudget,
    turnBudget: nextTurnBudget,
    timeBudgetSeconds: nextTimeBudgetSeconds,
    verifyCommand: nextVerifyCommand,
    verifyTimeoutSeconds: nextVerifyTimeoutSeconds,
    verificationMode: nextVerificationMode,
    replyFingerprint: nextReplyFingerprint,
    usageRecoveryAtMs: null,
    noProgressStreak: nextNoProgressStreak,
    noToolStreak: nextNoToolStreak,
    lastVerification: nextLastVerification,
    lastWorkerProposal: nextLastWorkerProposal,
    statusReason: nextStatusReason,
    kickoffAttachments: state.kickoffAttachments,
    kickoffState: state.kickoffState,
    executionWait: null,
  };
}

function isExhausted(usage: number, limit: number | null): boolean {
  return limit !== null && Number.isFinite(limit) && limit > 0 && usage >= limit;
}

function firstExhaustedBudgetDimension(
  tokensUsed: number,
  turnsUsed: number,
  timeUsedSeconds: number,
  effectiveTokenLimit: number | null,
  effectiveTurnLimit: number | null,
  effectiveTimeLimit: number | null,
): 'token' | 'main_turn' | 'active_time' | undefined {
  if (isExhausted(tokensUsed, effectiveTokenLimit)) return 'token';
  if (isExhausted(turnsUsed, effectiveTurnLimit)) return 'main_turn';
  if (isExhausted(timeUsedSeconds, effectiveTimeLimit)) return 'active_time';
  return undefined;
}

function isBudgetReasonResolved(input: {
  readonly statusReason: ThreadGoalState['statusReason'];
  readonly tokensUsed: number;
  readonly turnsUsed: number;
  readonly timeUsedSeconds: number;
  readonly effectiveTokenLimit: number | null;
  readonly effectiveTurnLimit: number | null;
  readonly effectiveTimeLimit: number | null;
  readonly editedToken: boolean;
  readonly editedTurn: boolean;
  readonly editedTime: boolean;
}): boolean {
  switch (input.statusReason) {
    case 'budget_limited(token)':
      return (
        input.editedToken ||
        (input.effectiveTokenLimit !== null && input.tokensUsed < input.effectiveTokenLimit)
      );
    case 'budget_limited(main_turn)':
      return (
        input.editedTurn ||
        (input.effectiveTurnLimit !== null && input.turnsUsed < input.effectiveTurnLimit)
      );
    case 'budget_limited(active_time)':
      return (
        input.editedTime ||
        (input.effectiveTimeLimit !== null && input.timeUsedSeconds < input.effectiveTimeLimit)
      );
    default:
      return input.editedToken || input.editedTurn || input.editedTime;
  }
}
