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
  DEFAULT_GOAL_CONTINUATION_TEMPLATE,
  ThreadGoalAlreadyExistsError,
  type ThreadGoalBreakerResult,
  type ThreadGoalCreateInput,
  type ThreadGoalPatchInput,
  type ThreadGoalState,
  type ThreadGoalStore,
} from "@mavis/goal";

import { GoalContinuation } from "../../src/thread-goal/continuation.js";
import { GoalDependencyGates } from "../../src/thread-goal/dependency-gates.js";
import { GoalTimeAccounting } from "../../src/thread-goal/time-accounting.js";
import { GoalTurnContextRegistry } from "../../src/thread-goal/turn-context.js";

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

  it("emits real GoalContinuation runtime prompts through kickoff(full) -> sparse -> changed objective(full) -> audit/recovery(full) -> one-shot exit -> inactive(none) with promptSnapshots", async () => {
    const store = new InMemoryThreadGoalStore();
    const enqueuedKickoffs: string[] = [];
    const enqueuedContinuations: string[] = [];
    const startedContinuations: string[] = [];
    const emitRuntimeEvent = vi.fn();
    const pendingKickoffs = new Set<string>();
    const testPatch = async (goalId: string, input: Partial<ThreadGoalState>) => {
      const current = await store.getById(goalId);
      if (!current) throw new Error(`goal ${goalId} not found`);
      const next: ThreadGoalState = { ...current, ...input, updatedAt: current.updatedAt + 1 };
      (store as unknown as { byId: Map<string, ThreadGoalState> }).byId.set(goalId, next);
      (store as unknown as { bySession: Map<string, ThreadGoalState> }).bySession.set(
        current.sessionId,
        next,
      );
      return next;
    };
    const promptSnapshots = {
      capture: async () => ({}),
      read: async (_snapshot: unknown, key: string) =>
        key === "workflow/goal/continuation.md"
          ? { kind: "found" as const, content: DEFAULT_GOAL_CONTINUATION_TEMPLATE }
          : { kind: "missing" as const },
    };

    const continuation = new GoalContinuation({
      store: () =>
        Object.assign(store, {
          transitionKickoffState: async (
            goalId: string,
            expected: ThreadGoalState["kickoffState"],
            next: ThreadGoalState["kickoffState"],
          ) => {
            const current = await store.getById(goalId);
            if (!current || current.kickoffState !== expected) return undefined;
            return testPatch(goalId, { kickoffState: next });
          },
        }),
      timeAccounting: new GoalTimeAccounting(() => 1_000),
      turnContext: new GoalTurnContextRegistry(),
      gates: new GoalDependencyGates(
        {
          isSessionBusy: () => false,
          hasPendingQuestionnaire: async () => false,
          hasPendingPermission: async () => false,
          hasAutomationOwnerConflict: async () => false,
          hasRequiredBackgroundWork: async () => false,
        },
        { report: vi.fn(), format: String },
      ),
      turnTimingReader: {
        getBySession: () => undefined,
        onFinished: () => () => undefined,
      } as never,
      promptSnapshots: () => promptSnapshots as never,
      internalTurnPromptReads: () => undefined,
      runtime: {
        isEnabled: () => true,
        nowMs: () => 2_000,
        publishGlobalEvent: vi.fn(),
        emitRuntimeEvent,
        abortVerification: vi.fn(),
      },
      external: {
        startContinuationTurn: vi.fn(async (_sessionId, msg) => {
          startedContinuations.push(msg.content);
          return "started" as const;
        }),
        enqueuePostTurnContinuation: vi.fn(async ({ message }) => {
          enqueuedContinuations.push(message.content);
        }),
        enqueueInitialContinuationTurn: vi.fn(async (_goal, msg, clientRequestId) => {
          pendingKickoffs.add(clientRequestId);
          enqueuedKickoffs.push(msg.content);
        }),
        hasPendingInitialContinuation: vi.fn(async (_sid, id) => pendingKickoffs.has(id)),
        cancelInitialContinuation: vi.fn(async (_sid, id) => {
          pendingKickoffs.delete(id);
        }),
        requestQueueDispatch: vi.fn(),
        retireGoalQuestionnaire: vi.fn(async () => undefined),
        pauseActiveGoalForRetraction: vi.fn(async () => undefined),
        reportFailure: vi.fn(),
        formatError: String,
      },
    });

    // Inactive session has no exit notice (no churn).
    expect(continuation.consumeExitNotice("sess-lifecycle")).toBeUndefined();

    const created = await store.create({
      sessionId: "sess-lifecycle",
      objective: "Build phase wiring",
    });

    // 1. First turn: kickoff emits FULL contract even when promptSnapshots supplies continuation.md.
    expect(await continuation.reconcileInitial(created, true)).toBe("enqueued");
    expect(enqueuedKickoffs).toHaveLength(1);
    expect(enqueuedKickoffs[0]).toContain("<objective>\nBuild phase wiring\n</objective>");
    expect(enqueuedKickoffs[0]).toContain("Completion audit:");

    // Mark kickoff consumed and advance turn counter.
    pendingKickoffs.clear();
    await testPatch(created.goalId, { kickoffState: "consumed", turnsUsed: 1 });

    // 2. Subsequent active turn: SPARSE compact hint (NO full kickoff contract repeat!).
    await continuation.enqueueActive({ sessionId: "sess-lifecycle", turnId: "t1" });
    expect(enqueuedContinuations).toHaveLength(1);
    expect(enqueuedContinuations[0]).toContain("Continue working toward the active thread goal");
    expect(enqueuedContinuations[0]).not.toContain("<objective>");
    expect(enqueuedContinuations[0]).not.toContain("Completion audit:");
    expect(enqueuedContinuations[0]!.length).toBeLessThan(enqueuedKickoffs[0]!.length / 4);

    // 3. Another active turn with same objective: still SPARSE (no churn).
    await testPatch(created.goalId, { turnsUsed: 2 });
    await continuation.enqueueActive({ sessionId: "sess-lifecycle", turnId: "t2" });
    expect(enqueuedContinuations[1]).toBe(enqueuedContinuations[0]);

    // 4. Changed objective: FULL contract emitted again with new objective.
    await testPatch(created.goalId, { turnsUsed: 3, objective: "Build revised phase wiring" });
    await continuation.enqueueActive({ sessionId: "sess-lifecycle", turnId: "t3" });
    expect(enqueuedContinuations[2]).toContain("<objective>\nBuild revised phase wiring\n</objective>");
    expect(enqueuedContinuations[2]).toContain("Completion audit:");

    // 5. Turn 4 with same revised objective: back to SPARSE.
    await testPatch(created.goalId, { turnsUsed: 4 });
    await continuation.enqueueActive({ sessionId: "sess-lifecycle", turnId: "t4" });
    expect(enqueuedContinuations[3]).not.toContain("<objective>");

    // 6. Scheduled terminal audit (turn 5): FULL contract preserving audit instructions.
    await testPatch(created.goalId, { turnsUsed: 5 });
    await continuation.enqueueActive({ sessionId: "sess-lifecycle", turnId: "t5" });
    expect(enqueuedContinuations[4]).toContain("Goal status audit:");
    expect(enqueuedContinuations[4]).toContain("Completion audit:");
    expect(emitRuntimeEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "goal.reminder_injected" }),
    );

    // 7. Terminal transition (`complete`): does NOT spawn any extra model turn; arms one-shot exit notice.
    const completed = await testPatch(created.goalId, { status: "complete", turnsUsed: 6 });
    continuation.handleChanged({ type: "updated", goal: completed });
    expect(startedContinuations).toHaveLength(0);
    expect(enqueuedContinuations).toHaveLength(5);
    const exitNotice = continuation.consumeExitNotice("sess-lifecycle");
    expect(exitNotice).toContain("<system-reminder>");
    expect(exitNotice).toContain("The active Goal has ended (status: complete).");
    // Second consumption returns undefined (no churn).
    expect(continuation.consumeExitNotice("sess-lifecycle")).toBeUndefined();

    // 8. Repeated inactive event never re-arms exit notice.
    continuation.handleChanged({ type: "updated", goal: completed });
    expect(continuation.consumeExitNotice("sess-lifecycle")).toBeUndefined();

    // 9. Re-activating before exit notice is consumed clears the stale exit notice.
    const reactivated = await testPatch(created.goalId, { status: "active", turnsUsed: 7 });
    continuation.handleChanged({ type: "updated", goal: reactivated });
    await vi.waitFor(() => expect(startedContinuations).toHaveLength(1));
    expect(startedContinuations[0]).toContain("<objective>\nBuild revised phase wiring\n</objective>");
    const paused = await testPatch(created.goalId, { status: "paused", turnsUsed: 8 });
    continuation.handleChanged({ type: "updated", goal: paused });
    continuation.handleChanged({ type: "updated", goal: reactivated });
    expect(continuation.consumeExitNotice("sess-lifecycle")).toBeUndefined();
  });

  it("handles combined objectiveChanged + pause PATCH, compaction epoch re-anchor, two-phase exit claim/confirm, and full-phase replay", async () => {
    let contextEpoch = 1;
    const store = new InMemoryThreadGoalStore();
    const emitRuntimeEvent = vi.fn();
    const enqueuedContinuations: string[] = [];
    const testPatch = async (goalId: string, input: Partial<ThreadGoalState>) => {
      const current = await store.getById(goalId);
      if (!current) throw new Error(`goal ${goalId} not found`);
      const next: ThreadGoalState = { ...current, ...input, updatedAt: current.updatedAt + 1 };
      (store as unknown as { byId: Map<string, ThreadGoalState> }).byId.set(goalId, next);
      (store as unknown as { bySession: Map<string, ThreadGoalState> }).bySession.set(
        current.sessionId,
        next,
      );
      return next;
    };
    const continuation = new GoalContinuation({
      store: () =>
        Object.assign(store, {
          transitionKickoffState: async (
            goalId: string,
            expected: ThreadGoalState["kickoffState"],
            next: ThreadGoalState["kickoffState"],
          ) => {
            const current = await store.getById(goalId);
            if (!current || current.kickoffState !== expected) return undefined;
            return testPatch(goalId, { kickoffState: next });
          },
        }),
      timeAccounting: new GoalTimeAccounting(() => 1_000),
      turnContext: new GoalTurnContextRegistry(),
      gates: new GoalDependencyGates(
        {
          isSessionBusy: () => false,
          hasPendingQuestionnaire: async () => false,
          hasPendingPermission: async () => false,
          hasAutomationOwnerConflict: async () => false,
          hasRequiredBackgroundWork: async () => false,
        },
        { report: vi.fn(), format: String },
      ),
      turnTimingReader: {
        getBySession: () => undefined,
        onFinished: () => () => undefined,
      } as never,
      promptSnapshots: () => undefined,
      internalTurnPromptReads: () => undefined,
      getContextEpoch: () => contextEpoch,
      runtime: {
        isEnabled: () => true,
        nowMs: () => 2_000,
        publishGlobalEvent: vi.fn(),
        emitRuntimeEvent,
        abortVerification: vi.fn(),
      },
      external: {
        startContinuationTurn: vi.fn(async () => "started" as const),
        enqueuePostTurnContinuation: vi.fn(async ({ message }) => {
          enqueuedContinuations.push(message.content);
        }),
        enqueueInitialContinuationTurn: vi.fn(async () => undefined),
        hasPendingInitialContinuation: vi.fn(async () => false),
        cancelInitialContinuation: vi.fn(async () => undefined),
        requestQueueDispatch: vi.fn(),
        retireGoalQuestionnaire: vi.fn(async () => undefined),
        pauseActiveGoalForRetraction: vi.fn(async () => undefined),
        reportFailure: vi.fn(),
        formatError: String,
      },
    });

    const g0 = await store.create({ sessionId: "sess-edge", objective: "Initial goal" });
    await testPatch(g0.goalId, { kickoffState: "consumed", turnsUsed: 1 });
    const g1 = (await store.getById(g0.goalId))!;

    // Replay of first continuation keeps full instead of overwriting with sparse.
    const first = await continuation.selectPrompt(g1, { turnKey: "t-first" });
    expect(first.phase).toBe("full");
    continuation.recordPromptSubmitted(g1, "continuation", { turnKey: "t-first" });
    const replay = await continuation.selectPrompt(g1, { turnKey: "t-first" });
    expect(replay.phase).toBe("full");

    // Next turn transitions to sparse.
    await testPatch(g0.goalId, { turnsUsed: 2 });
    const g2 = (await store.getById(g0.goalId))!;
    const sparse = await continuation.selectPrompt(g2, { turnKey: "t-second" });
    expect(sparse.phase).toBe("sparse");
    continuation.recordPromptSubmitted(g2, sparse.kind, { turnKey: "t-second", phase: sparse.phase });

    // Compaction epoch bump re-anchors full even when turnsUsed moves forward.
    contextEpoch = 2;
    await testPatch(g0.goalId, { turnsUsed: 3 });
    const g3 = (await store.getById(g0.goalId))!;
    const afterCompact = await continuation.selectPrompt(g3, { turnKey: "t-after-compact" });
    expect(afterCompact.phase).toBe("full");
    expect(afterCompact.content).toContain("<objective>\nInitial goal\n</objective>");
    continuation.recordPromptSubmitted(g3, afterCompact.kind, {
      turnKey: "t-after-compact",
      phase: afterCompact.phase,
    });

    // Combined objectiveChanged + paused PATCH still arms exit notice.
    const editedAndPaused = await testPatch(g0.goalId, {
      status: "paused",
      objective: "Edited while pausing",
      turnsUsed: 4,
    });
    continuation.handleChanged({
      type: "updated",
      goal: editedAndPaused,
      userPatch: true,
      objectiveChanged: true,
    });

    // Two-phase claim/confirm survives retries until confirmed.
    expect(continuation.claimExitNotice("sess-edge", "u-1")).toContain("status: paused");
    expect(continuation.claimExitNotice("sess-edge", "u-1")).toContain("status: paused");
    expect(continuation.claimExitNotice("sess-edge", "u-2")).toContain("status: paused");
    continuation.confirmExitNotice("sess-edge", "u-1"); // wrong turnId ignored
    expect(continuation.claimExitNotice("sess-edge", "u-2")).toContain("status: paused");
    continuation.confirmExitNotice("sess-edge", "u-2");
    expect(continuation.claimExitNotice("sess-edge", "u-3")).toBeUndefined();
    expect(enqueuedContinuations).toHaveLength(0);
  });

  it("preserves rendered contextEpoch across enqueue races so the next prompt emits full and resolveStaleGoalContract re-anchors stale queued sparse turns", async () => {
    let contextEpoch = 1;
    const store = new InMemoryThreadGoalStore();
    const enqueued: Array<{ content: string; origin?: Record<string, unknown> }> = [];
    const testPatch = async (goalId: string, input: Partial<ThreadGoalState>) => {
      const current = await store.getById(goalId);
      if (!current) throw new Error(`goal ${goalId} not found`);
      const next: ThreadGoalState = { ...current, ...input, updatedAt: current.updatedAt + 1 };
      (store as unknown as { byId: Map<string, ThreadGoalState> }).byId.set(goalId, next);
      (store as unknown as { bySession: Map<string, ThreadGoalState> }).bySession.set(
        current.sessionId,
        next,
      );
      return next;
    };
    const continuation = new GoalContinuation({
      store: () =>
        Object.assign(store, {
          transitionKickoffState: async (
            goalId: string,
            expected: ThreadGoalState["kickoffState"],
            next: ThreadGoalState["kickoffState"],
          ) => {
            const current = await store.getById(goalId);
            if (!current || current.kickoffState !== expected) return undefined;
            return testPatch(goalId, { kickoffState: next });
          },
        }),
      timeAccounting: new GoalTimeAccounting(() => 1_000),
      turnContext: new GoalTurnContextRegistry(),
      gates: new GoalDependencyGates(
        {
          isSessionBusy: () => false,
          hasPendingQuestionnaire: async () => false,
          hasPendingPermission: async () => false,
          hasAutomationOwnerConflict: async () => false,
          hasRequiredBackgroundWork: async () => false,
        },
        { report: vi.fn(), format: String },
      ),
      turnTimingReader: {
        getBySession: () => undefined,
        onFinished: () => () => undefined,
      } as never,
      promptSnapshots: () => undefined,
      internalTurnPromptReads: () => undefined,
      getContextEpoch: () => contextEpoch,
      runtime: {
        isEnabled: () => true,
        nowMs: () => 2_000,
        publishGlobalEvent: vi.fn(),
        emitRuntimeEvent: vi.fn(),
        abortVerification: vi.fn(),
      },
      external: {
        startContinuationTurn: vi.fn(async () => "started" as const),
        enqueuePostTurnContinuation: vi.fn(async ({ message }) => {
          enqueued.push({
            content: message.content,
            origin: message.origin as Record<string, unknown> | undefined,
          });
          // Simulate a compaction epoch advance racing inside async enqueue after sparse render.
          if (enqueued.length === 2) {
            contextEpoch = 2;
          }
        }),
        enqueueInitialContinuationTurn: vi.fn(async () => undefined),
        hasPendingInitialContinuation: vi.fn(async () => false),
        cancelInitialContinuation: vi.fn(async () => undefined),
        requestQueueDispatch: vi.fn(),
        retireGoalQuestionnaire: vi.fn(async () => undefined),
        pauseActiveGoalForRetraction: vi.fn(async () => undefined),
        reportFailure: vi.fn(),
        formatError: String,
      },
    });

    const g0 = await store.create({ sessionId: "sess-race", objective: "Keep anchor" });
    await testPatch(g0.goalId, { kickoffState: "consumed", turnsUsed: 1 });
    await continuation.enqueueActive({ sessionId: "sess-race", turnId: "t1" });
    expect(enqueued[0]?.origin?.reminderPhase).toBe("full");
    expect(enqueued[0]?.origin?.reminderContextEpoch).toBe(1);

    // Sparse render happens at epoch 1; epoch bumps to 2 inside enqueue callback.
    await testPatch(g0.goalId, { turnsUsed: 2 });
    await continuation.enqueueActive({ sessionId: "sess-race", turnId: "t2" });
    expect(enqueued[1]?.origin?.reminderPhase).toBe("sparse");
    expect(enqueued[1]?.origin?.reminderContextEpoch).toBe(1);

    // Next select with a new turn key MUST see epoch 1 -> 2 and return full!
    await testPatch(g0.goalId, { turnsUsed: 3 });
    const afterRace = await continuation.selectPrompt((await store.getById(g0.goalId))!, {
      turnKey: "t3",
    });
    expect(afterRace.phase).toBe("full");
    expect(afterRace.contextEpoch).toBe(2);

    // And resolveStaleGoalContract re-renders full contract and records epoch 2.
    const refreshed = await continuation.resolveStaleGoalContract({
      sessionId: "sess-race",
      goalId: g0.goalId,
      turnId: "t2-start",
      expectedEpoch: 1,
      currentEpoch: 2,
    });
    expect(refreshed).toContain("<objective>\nKeep anchor\n</objective>");
    // Settlement immediately enqueues the successor with the SAME `t2-start` turnId:
    // it MUST advance to sparse instead of replaying full.
    await continuation.enqueueActive({ sessionId: "sess-race", turnId: "t2-start" });
    expect(enqueued[2]?.origin?.reminderPhase).toBe("sparse");
    expect(enqueued[2]?.origin?.reminderContextEpoch).toBe(2);
    expect(enqueued[2]?.content).not.toContain("<objective>");

    // With promptSnapshots and a capacity-1 internalTurnPromptReads registry installed,
    // resolveStaleGoalContract must NOT reserve an orphaned prompt-read slot.
    let reservedSlots = 0;
    const boundedRegistry = {
      reserve: vi.fn(() => {
        if (reservedSlots >= 1) return false;
        reservedSlots += 1;
        return true;
      }),
      remember: vi.fn(),
      take: vi.fn(() => undefined),
      rebind: vi.fn(),
      discard: vi.fn(() => {
        reservedSlots = Math.max(0, reservedSlots - 1);
      }),
    };
    const snapshotSource = {
      capture: vi.fn(async () => ({ id: "snap-1" })),
      captureBuiltin: vi.fn(async () => ({ id: "builtin-1" })),
      read: vi.fn(async (_snapshot: unknown, key: string) =>
        key === "workflow/goal/continuation.md"
          ? { kind: "found" as const, content: DEFAULT_GOAL_CONTINUATION_TEMPLATE }
          : { kind: "missing" as const },
      ),
    };
    const continuationWithSnapshots = new GoalContinuation({
      store: () =>
        Object.assign(store, {
          transitionKickoffState: async (
            goalId: string,
            expected: ThreadGoalState["kickoffState"],
            next: ThreadGoalState["kickoffState"],
          ) => {
            const current = await store.getById(goalId);
            if (!current || current.kickoffState !== expected) return undefined;
            return testPatch(goalId, { kickoffState: next });
          },
        }),
      timeAccounting: new GoalTimeAccounting(() => 1_000),
      turnContext: new GoalTurnContextRegistry(),
      gates: new GoalDependencyGates(
        {
          isSessionBusy: () => false,
          hasPendingQuestionnaire: async () => false,
          hasPendingPermission: async () => false,
          hasAutomationOwnerConflict: async () => false,
          hasRequiredBackgroundWork: async () => false,
        },
        { report: vi.fn(), format: String },
      ),
      turnTimingReader: {
        getBySession: () => undefined,
        onFinished: () => () => undefined,
      } as never,
      promptSnapshots: () => snapshotSource as never,
      internalTurnPromptReads: () => boundedRegistry as never,
      getContextEpoch: () => contextEpoch,
      runtime: {
        isEnabled: () => true,
        nowMs: () => 2_000,
        publishGlobalEvent: vi.fn(),
        emitRuntimeEvent: vi.fn(),
        abortVerification: vi.fn(),
      },
      external: {
        startContinuationTurn: vi.fn(async () => "started" as const),
        enqueuePostTurnContinuation: vi.fn(async () => undefined),
        enqueueInitialContinuationTurn: vi.fn(async () => undefined),
        hasPendingInitialContinuation: vi.fn(async () => false),
        cancelInitialContinuation: vi.fn(async () => undefined),
        requestQueueDispatch: vi.fn(),
        retireGoalQuestionnaire: vi.fn(async () => undefined),
        pauseActiveGoalForRetraction: vi.fn(async () => undefined),
        reportFailure: vi.fn(),
        formatError: String,
      },
    });
    const repairedWithSnapshots = await continuationWithSnapshots.resolveStaleGoalContract({
      sessionId: "sess-race",
      goalId: g0.goalId,
      turnId: "t2-repair-snap",
      expectedEpoch: 1,
      currentEpoch: 2,
    });
    expect(repairedWithSnapshots).toContain("<objective>\nKeep anchor\n</objective>");
    expect(boundedRegistry.reserve).not.toHaveBeenCalled();
    expect(boundedRegistry.remember).not.toHaveBeenCalled();
    expect(reservedSlots).toBe(0);
    // Capacity-1 registry still reserves cleanly for a real subsequent kickoff.
    expect(boundedRegistry.reserve()).toBe(true);
  });
});
