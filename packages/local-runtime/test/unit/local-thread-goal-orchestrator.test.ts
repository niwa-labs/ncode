/**
 * Tests for the Thread Goal continuation orchestrator.
 *
 * Mocks the `runOneTurn` callback and the `ThreadGoalStore` to verify:
 *   (a) active goal triggers continuation turns,
 *   (b) terminal status breaks the loop,
 *   (c) paused breaks the loop without marking blocked,
 *   (d) an unclassified legacy turn error pauses the goal as retryable,
 *   (e) safety retraction pauses the goal and short-circuits,
 *   (f) abort signal short-circuits.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  ThreadGoalAlreadyExistsError,
  type ThreadGoalBreakerResult,
  type ThreadGoalCreateInput,
  type ThreadGoalPatchInput,
  type ThreadGoalState,
  type ThreadGoalStore,
} from "@mavis/goal";

import {
  createThreadGoalContinuationOrchestrator,
  type ThreadGoalTurnStatus,
} from "../../src/thread-goal/orchestrator.js";
import { GoalPromptCoordinator } from "../../src/thread-goal/prompt-coordinator.js";
import {
  renderGoalModeExitNotice,
  selectGoalReminderPhase,
} from "../../src/thread-goal/reminder-policy.js";

class InMemoryThreadGoalStore implements ThreadGoalStore {
  private bySession = new Map<string, ThreadGoalState>();
  private byId = new Map<string, ThreadGoalState>();
  private seq = 0;
  public now = 1_700_000_000_000;

  async getBySession(sessionId: string): Promise<ThreadGoalState | undefined> {
    return this.bySession.get(sessionId);
  }
  async getById(goalId: string): Promise<ThreadGoalState | undefined> {
    return this.byId.get(goalId);
  }
  async create(input: ThreadGoalCreateInput): Promise<ThreadGoalState> {
    const existing = this.bySession.get(input.sessionId);
    // codex parity: only a complete goal is replaceable.
    if (existing && existing.status !== "complete") {
      throw new ThreadGoalAlreadyExistsError(existing.goalId);
    }
    if (existing) {
      this.byId.delete(existing.goalId);
    }
    this.seq += 1;
    const goal: ThreadGoalState = {
      goalId: `tg_${this.seq}`,
      sessionId: input.sessionId,
      objective: input.objective,
      status: "active",
      createdAt: this.now,
      updatedAt: this.now,
      tokensUsed: 0,
      turnsUsed: 0,
      timeUsedSeconds: 0,
      tokenBudget: input.tokenBudget ?? null,
      turnBudget: input.turnBudget ?? null,
      timeBudgetSeconds: input.timeBudgetSeconds ?? null,
      verifyCommand: input.verifyCommand ?? null,
      verifyTimeoutSeconds: input.verifyTimeoutSeconds ?? null,
      verificationMode: input.verificationMode ?? null,
      replyFingerprint: null,
      noProgressStreak: 0,
      noToolStreak: 0,
      lastVerification: undefined,
      statusReason: null,
      kickoffAttachments: (input.kickoffAttachments ?? []).map(
        (attachment) => ({
          ...attachment,
        }),
      ),
      kickoffState: input.deferKickoff ? "deferred" : "pending",
      executionWait: null,
    };
    this.bySession.set(input.sessionId, goal);
    this.byId.set(goal.goalId, goal);
    return goal;
  }
  async patch(
    goalId: string,
    input: ThreadGoalPatchInput,
  ): Promise<ThreadGoalState> {
    const existing = this.byId.get(goalId);
    if (!existing) throw new Error(`goal ${goalId} not found`);
    this.now += 1;
    const next: ThreadGoalState = {
      ...existing,
      status: input.status ?? existing.status,
      objective: input.objective ?? existing.objective,
      statusReason:
        input.statusReason === undefined
          ? existing.statusReason
          : input.statusReason,
      updatedAt: this.now,
    };
    this.byId.set(goalId, next);
    this.bySession.set(existing.sessionId, next);
    return next;
  }
  async updateBreaker(): Promise<ThreadGoalBreakerResult> {
    return { action: "stale", staleReason: "missing_goal" };
  }
  async delete(goalId: string): Promise<void> {
    const existing = this.byId.get(goalId);
    if (!existing) return;
    this.byId.delete(goalId);
    this.bySession.delete(existing.sessionId);
  }
}

const SESSION_ID = "sess_orch_a";
let turnSeq = 0;
function nextTurn(): string {
  turnSeq += 1;
  return `turn_${turnSeq}`;
}

describe("ThreadGoalContinuationOrchestrator", () => {
  let store: InMemoryThreadGoalStore;
  beforeEach(() => {
    store = new InMemoryThreadGoalStore();
    turnSeq = 0;
  });

  it("runs exactly one turn when no goal exists", async () => {
    const runOneTurn = vi.fn(async () => "finished" as ThreadGoalTurnStatus);
    const orchestrator = createThreadGoalContinuationOrchestrator(store);
    const outcome = await orchestrator.run({
      sessionId: SESSION_ID,
      initialPromptText: "hello",
      initialTurnId: "turn_0",
      generateTurnId: nextTurn,
      runOneTurn,
    });
    expect(outcome).toEqual({
      outcome: "no-active-goal",
      turnsRun: 1,
      lastStatus: "finished",
    });
    expect(runOneTurn).toHaveBeenCalledTimes(1);
  });

  it("continues turns while the goal is active, then stops on complete", async () => {
    await store.create({ sessionId: SESSION_ID, objective: "x" });

    const runOneTurn = vi.fn(async (input) => {
      // On the SECOND turn the model "calls update_goal complete".
      if (input.turnId === "turn_1") {
        const g = await store.getBySession(SESSION_ID);
        if (g) await store.patch(g.goalId, { status: "complete" });
      }
      return "finished" as ThreadGoalTurnStatus;
    });

    const orchestrator = createThreadGoalContinuationOrchestrator(store);
    const outcome = await orchestrator.run({
      sessionId: SESSION_ID,
      initialPromptText: "kickoff",
      initialTurnId: "turn_0",
      generateTurnId: nextTurn,
      runOneTurn,
    });

    expect(outcome.outcome).toBe("goal-finalized");
    expect(runOneTurn).toHaveBeenCalledTimes(2);
    expect((outcome as { finalGoal: ThreadGoalState }).finalGoal.status).toBe(
      "complete",
    );

    // Turn #2 is a continuation — verify the prompt is the rendered template.
    const secondCall = runOneTurn.mock.calls[1][0];
    expect(secondCall.isContinuation).toBe(true);
    expect(secondCall.promptText).toContain(
      "Continue working toward the active thread goal",
    );
  });

  it("uses the provided renderContinuation override for continuation turns (objective edit pivot)", async () => {
    await store.create({ sessionId: SESSION_ID, objective: "x" });

    const runOneTurn = vi.fn(async (input) => {
      // Stop after the continuation turn so the loop is bounded.
      if (input.isContinuation) {
        const g = await store.getBySession(SESSION_ID);
        if (g) await store.patch(g.goalId, { status: "complete" });
      }
      return "finished" as ThreadGoalTurnStatus;
    });

    const orchestrator = createThreadGoalContinuationOrchestrator(
      store,
      undefined,
      (g) => `OBJECTIVE_UPDATED_PROMPT for ${g.objective}`,
    );
    await orchestrator.run({
      sessionId: SESSION_ID,
      initialPromptText: "kickoff",
      initialTurnId: "turn_0",
      generateTurnId: nextTurn,
      runOneTurn,
    });

    // The continuation turn used the override, not the default template.
    const secondCall = runOneTurn.mock.calls[1][0];
    expect(secondCall.isContinuation).toBe(true);
    expect(secondCall.promptText).toBe("OBJECTIVE_UPDATED_PROMPT for x");
  });

  it("stops when goal status flips to paused mid-loop (user paused)", async () => {
    const goal = await store.create({ sessionId: SESSION_ID, objective: "x" });

    const runOneTurn = vi.fn(async () => {
      // Simulate the user pausing via UI: store flips status, the
      // orchestrator notices on the next iteration.
      await store.patch(goal.goalId, { status: "paused" });
      return "finished" as ThreadGoalTurnStatus;
    });

    const orchestrator = createThreadGoalContinuationOrchestrator(store);
    const outcome = await orchestrator.run({
      sessionId: SESSION_ID,
      initialPromptText: "x",
      initialTurnId: "turn_0",
      generateTurnId: nextTurn,
      runOneTurn,
    });
    expect(outcome.outcome).toBe("goal-finalized");
    expect((outcome as { finalGoal: ThreadGoalState }).finalGoal.status).toBe(
      "paused",
    );
    expect(runOneTurn).toHaveBeenCalledTimes(1);
  });

  it("stops without blocking when the turn is waiting for the user", async () => {
    await store.create({ sessionId: SESSION_ID, objective: "x" });
    const runOneTurn = vi.fn(
      async () => "waiting_for_user" as ThreadGoalTurnStatus,
    );

    const orchestrator = createThreadGoalContinuationOrchestrator(store);
    const outcome = await orchestrator.run({
      sessionId: SESSION_ID,
      initialPromptText: "x",
      initialTurnId: "turn_0",
      generateTurnId: nextTurn,
      runOneTurn,
    });

    expect(outcome).toEqual({ outcome: "waiting-for-user", turnsRun: 1 });
    expect(runOneTurn).toHaveBeenCalledTimes(1);
    expect((await store.getBySession(SESSION_ID))?.status).toBe("active");
  });

  it("pauses and stops after one turn when output safety retracts the turn", async () => {
    const active = await store.create({
      sessionId: SESSION_ID,
      objective: "x",
    });
    const onTurnRetracted = vi.fn(async (sessionId: string) => {
      expect(sessionId).toBe(SESSION_ID);
      return store.patch(active.goalId, { status: "paused" });
    });
    const runOneTurn = vi.fn(async () => "retracted" as ThreadGoalTurnStatus);

    const orchestrator = createThreadGoalContinuationOrchestrator(
      store,
      undefined,
      undefined,
      onTurnRetracted,
    );
    const outcome = await orchestrator.run({
      sessionId: SESSION_ID,
      initialPromptText: "x",
      initialTurnId: "turn_0",
      generateTurnId: nextTurn,
      runOneTurn,
    });

    expect(outcome).toEqual({
      outcome: "turn-retracted",
      turnsRun: 1,
      finalGoal: expect.objectContaining({ status: "paused" }),
    });
    expect(runOneTurn).toHaveBeenCalledTimes(1);
    expect(onTurnRetracted).toHaveBeenCalledTimes(1);
    expect((await store.getBySession(SESSION_ID))?.status).toBe("paused");
  });

  it("pauses the goal as retryable when the legacy loop sees an unclassified error", async () => {
    await store.create({ sessionId: SESSION_ID, objective: "x" });
    const runOneTurn = vi.fn(async () => "error" as ThreadGoalTurnStatus);

    const orchestrator = createThreadGoalContinuationOrchestrator(store);
    const outcome = await orchestrator.run({
      sessionId: SESSION_ID,
      initialPromptText: "x",
      initialTurnId: "turn_0",
      generateTurnId: nextTurn,
      runOneTurn,
    });
    expect(outcome.outcome).toBe("turn-errored");
    const goal = await store.getBySession(SESSION_ID);
    expect(goal).toMatchObject({
      status: "paused",
      statusReason: "paused(infra_retryable)",
    });
  });

  it("does NOT block when the abort signal fires after a clean turn (codex on_turn_abort)", async () => {
    const goal = await store.create({ sessionId: SESSION_ID, objective: "x" });

    const abort = new AbortController();
    const runOneTurn = vi.fn(async () => {
      // Trip the abort signal during the first turn; the orchestrator
      // should detect it before scheduling a continuation.
      abort.abort();
      return "finished" as ThreadGoalTurnStatus;
    });

    const orchestrator = createThreadGoalContinuationOrchestrator(store);
    const outcome = await orchestrator.run({
      sessionId: SESSION_ID,
      initialPromptText: "x",
      initialTurnId: "turn_0",
      generateTurnId: nextTurn,
      runOneTurn,
      signal: abort.signal,
    });
    expect(outcome.outcome).toBe("aborted");
    expect(runOneTurn).toHaveBeenCalledTimes(1);
    const after = await store.getBySession(SESSION_ID);
    // codex parity: an abort accounts progress but never blocks — the goal
    // stays active for the next kick / objective-edit restart.
    expect(after?.status).toBe("active");
    expect(after?.goalId).toBe(goal.goalId);
  });

  it("does NOT block the goal when a turn returns aborted (user cancel or objective-edit restart)", async () => {
    await store.create({ sessionId: SESSION_ID, objective: "x" });
    const runOneTurn = vi.fn(async () => "aborted" as ThreadGoalTurnStatus);

    const orchestrator = createThreadGoalContinuationOrchestrator(store);
    const outcome = await orchestrator.run({
      sessionId: SESSION_ID,
      initialPromptText: "x",
      initialTurnId: "turn_0",
      generateTurnId: nextTurn,
      runOneTurn,
    });
    expect(outcome.outcome).toBe("aborted");
    // Stays active — this is the regression fix: editing an objective aborts
    // the turn to restart, and that must NOT leave the goal stuck on blocked.
    expect((await store.getBySession(SESSION_ID))?.status).toBe("active");
  });

  it("does not loop when goal status is already terminal at turn #1", async () => {
    const goal = await store.create({ sessionId: SESSION_ID, objective: "x" });
    await store.patch(goal.goalId, { status: "complete" });
    const runOneTurn = vi.fn(async () => "finished" as ThreadGoalTurnStatus);

    const orchestrator = createThreadGoalContinuationOrchestrator(store);
    const outcome = await orchestrator.run({
      sessionId: SESSION_ID,
      initialPromptText: "x",
      initialTurnId: "turn_0",
      generateTurnId: nextTurn,
      runOneTurn,
    });
    expect(outcome.outcome).toBe("goal-finalized");
    expect(runOneTurn).toHaveBeenCalledTimes(1);
  });
});

describe("goal reminder phases (full/sparse/exit)", () => {
  const makeGoal = (
    overrides?: Partial<ThreadGoalState>,
  ): ThreadGoalState => ({
    goalId: "goal-1",
    sessionId: "session-1",
    objective: "Ship the feature",
    status: "active",
    epoch: 1,
    turnsUsed: 0,
    noProgressStreak: 0,
    noToolStreak: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
    kickoffState: "consumed",
    ...overrides,
  });

  it("transitions full -> sparse -> full (change/recovery/audit) -> exit -> none without churn", () => {
    const emitRuntimeEvent = vi.fn();
    const coordinator = new GoalPromptCoordinator({
      nowMs: () => 2_000,
      emitRuntimeEvent,
    });

    // Inactive baseline produces no phase (no churn).
    expect(coordinator.selectPhase(makeGoal({ status: "paused" }))).toBeUndefined();
    expect(coordinator.consumeExitPhase("goal-1")).toBeUndefined();

    // First active turn -> full; same turnKey remains full (idempotent).
    const g0 = makeGoal({ turnsUsed: 0 });
    expect(coordinator.selectPhase(g0, { turnKey: "t1" })).toBe("full");
    coordinator.recordSubmitted(g0, "kickoff", { turnKey: "t1" });
    expect(coordinator.selectPhase(g0, { turnKey: "t1" })).toBe("full");

    // Next active turn with same objective -> sparse; same turnKey stays sparse (no churn).
    const g1 = makeGoal({ turnsUsed: 1 });
    expect(coordinator.selectPhase(g1, { turnKey: "t2" })).toBe("sparse");
    coordinator.recordSubmitted(g1, "continuation", { turnKey: "t2" });
    expect(coordinator.selectPhase(g1, { turnKey: "t2" })).toBe("sparse");

    // Objective change -> full.
    const g2 = makeGoal({ turnsUsed: 2, objective: "Ship the updated feature" });
    expect(coordinator.selectPhase(g2, { turnKey: "t3" })).toBe("full");
    coordinator.recordSubmitted(g2, "objective-updated", { turnKey: "t3" });
    expect(coordinator.selectPhase(g2, { turnKey: "t3" })).toBe("full");

    // Next active turn with same updated objective -> sparse.
    const g3 = makeGoal({ turnsUsed: 3, objective: "Ship the updated feature" });
    expect(coordinator.selectPhase(g3, { turnKey: "t4" })).toBe("sparse");

    // Armed recovery -> full.
    coordinator.armRecovery(g3.goalId);
    expect(coordinator.selectPhase(g3, { turnKey: "t4-rec" })).toBe("full");
    coordinator.recordSubmitted(g3, "recovery", { turnKey: "t4-rec" });

    // Scheduled terminal audit (turn 5) -> full.
    const g5 = makeGoal({ turnsUsed: 5, objective: "Ship the updated feature" });
    expect(coordinator.selectPhase(g5, { turnKey: "t5" })).toBe("full");
    coordinator.recordSubmitted(g5, "terminal-audit", { turnKey: "t5" });
    expect(emitRuntimeEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "goal.reminder_injected" }),
    );

    // Goal isolation: goal-2 starts fresh in full.
    expect(coordinator.selectPhase(makeGoal({ goalId: "goal-2", turnsUsed: 3 }))).toBe("full");

    // Exit transition is one-shot per turnKey, then none (no churn).
    expect(coordinator.selectPhase(makeGoal({ status: "complete", turnsUsed: 6 }), { turnKey: "exit-1" })).toBe("exit");
    expect(coordinator.consumeExitPhase("goal-1", "exit-1")).toBe("exit");
    expect(coordinator.consumeExitPhase("goal-1", "exit-1")).toBe("exit");
    expect(coordinator.consumeExitPhase("goal-1", "exit-2")).toBeUndefined();
    expect(coordinator.selectPhase(makeGoal({ status: "complete", turnsUsed: 7 }), { turnKey: "exit-3" })).toBeUndefined();

    // Re-activating after exit -> full again.
    const g7 = makeGoal({ status: "active", turnsUsed: 7 });
    expect(coordinator.selectPhase(g7, { turnKey: "t7" })).toBe("full");

    // Budget-limit transitions active goal to exited and leaves no second exit notice.
    coordinator.recordSubmitted(g7, "continuation", { turnKey: "t7" });
    coordinator.recordSubmitted(g7, "budget-limit", { turnKey: "t-budget" });
    expect(coordinator.getPhaseState("goal-1")?.phase).toBe("exited");
    expect(coordinator.consumeExitPhase("goal-1")).toBeUndefined();

    const gActiveAgain = makeGoal({ turnsUsed: 8 });
    coordinator.recordSubmitted(gActiveAgain, "continuation", { turnKey: "t8" });
    expect(coordinator.consumeExitPhase("goal-1")).toBe("exit");
    expect(coordinator.consumeExitPhase("goal-1")).toBeUndefined();

    // Pure selector + exit notice format.
    const exited = selectGoalReminderPhase({
      goal: makeGoal({ status: "paused", turnsUsed: 2 }),
      previous: {
        goalId: "goal-1",
        objectiveKey: "abc",
        phase: "active",
        lastTurnKey: "t1",
        lastEmittedPhase: "sparse",
      },
    });
    expect(exited.phase).toBe("exit");
    expect(exited.nextState?.phase).toBe("exited");

    const notice = renderGoalModeExitNotice({ goalId: "goal-1", status: "complete" });
    expect(notice.startsWith("<system-reminder>")).toBe(true);
    expect(notice.endsWith("</system-reminder>")).toBe(true);
    expect(notice).toContain("status: complete");
  });
});
