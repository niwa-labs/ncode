import { digestThreadGoalObjective, type ThreadGoalState } from "@mavis/goal";
import type { RuntimeConversation } from "@mavis/conversation-contract";
import { describe, expect, it, vi } from "vitest";

import type { LocalSessionRecord } from "../../src/sessions/controller.js";
import type { LocalThreadGoalIntegration } from "../../src/thread-goal/host-integration.js";
import { LocalThreadGoalKickoffQueue } from "../../src/thread-goal/kickoff-host.js";
import {
  buildThreadGoalKickoffMessage,
  threadGoalBudgetLimitClientRequestId,
  threadGoalKickoffClientRequestId,
} from "../../src/thread-goal/kickoff.js";

const session = {
  sessionId: "session-a",
  agentName: "mavis",
} as LocalSessionRecord;
const goal = {
  goalId: "tg_1",
  sessionId: session.sessionId,
  objective: "Review the spec",
  status: "active",
  createdAt: 1_000,
  updatedAt: 1_000,
  tokensUsed: 0,
  timeUsedSeconds: 0,
  tokenBudget: null,
  turnBudget: null,
  timeBudgetSeconds: null,
  verifyCommand: null,
  verifyTimeoutSeconds: null,
  verificationMode: null,
  kickoffAttachments: [
    {
      type: "file",
      filePath: "/tmp/spec.md",
      fileName: "spec.md",
      mimeType: "text/markdown",
    },
  ],
  kickoffState: "pending",
} as ThreadGoalState;

function makeQueueHost(
  options: {
    recoverInitialContinuation?: (goal: ThreadGoalState) => Promise<void>;
    pauseActiveGoalsOnRestart?: (options?: {
      readonly publish?: boolean;
    }) => Promise<ThreadGoalState[]>;
    pauseActiveGoalOnRestart?: (
      sessionId: string,
      beforeMs: number,
      options?: { readonly publish?: boolean },
    ) => Promise<ThreadGoalState | undefined>;
    publishRestartPausedGoal?: (goal: ThreadGoalState) => void;
    recoverableGoals?: ThreadGoalState[];
    listRecoverableKickoffs?: () => Promise<ThreadGoalState[]>;
    recoverableContinuations?: ThreadGoalState[];
    recoverableBudgetLimitSummaries?: ThreadGoalState[];
    shouldRecoverActiveContinuation?: (
      goal: ThreadGoalState,
    ) => Promise<boolean>;
    clearStaleVerificationWaits?: () => Promise<number>;
    renderRecoveryContinuationPrompt?: (
      goal: ThreadGoalState,
    ) => Promise<string>;
    renderRecoveryContinuationPromptRead?: (goal: ThreadGoalState) => Promise<{
      readonly content: string;
      readonly promptRead?: never;
    }>;
    conversation?: Pick<RuntimeConversation, "query" | "ingress">;
  } = {},
) {
  const recoverInitialContinuation = vi.fn(
    options.recoverInitialContinuation ?? (async () => undefined),
  );
  const pauseActiveGoalsOnRestart = vi.fn(
    options.pauseActiveGoalsOnRestart ?? (async () => []),
  );
  const pauseActiveGoalOnRestart = vi.fn(
    options.pauseActiveGoalOnRestart ?? (async () => undefined),
  );
  const publishRestartPausedGoal = vi.fn(options.publishRestartPausedGoal ?? (() => undefined));
  const clearStaleVerificationWaits = vi.fn(
    options.clearStaleVerificationWaits ?? (async () => 0),
  );
  const reportFailure = vi.fn();
  const reportRecoveryFailure = vi.fn();
  const rebindInternalPromptRead = vi.fn();
  const discardInternalPromptRead = vi.fn();
  const host = new LocalThreadGoalKickoffQueue({
    ...(options.conversation ? { conversation: options.conversation } : {}),
    getIntegration: () =>
      ({
        store: {
          listRecoverableKickoffs:
            options.listRecoverableKickoffs ??
            (async () => options.recoverableGoals ?? []),
          listRecoverableActiveGoals: async () =>
            options.recoverableContinuations ?? [],
          listRecoverableBudgetLimitSummaries: async () =>
            options.recoverableBudgetLimitSummaries ?? [],
        },
        recoverInitialContinuation,
        pauseActiveGoalsOnRestart,
        pauseActiveGoalOnRestart,
        publishRestartPausedGoal,
        clearStaleVerificationWaits,
        shouldRecoverActiveContinuation:
          options.shouldRecoverActiveContinuation ?? (async () => true),
        preparePrompt: async (
          _recoverableGoal: ThreadGoalState,
          kind: string,
        ) => ({
          content:
            kind === "budget-limit"
              ? "The active thread goal has reached its token budget."
              : kind === "recovery"
                ? "Before taking any other action, call get_goal and recover durable Goal state."
                : "Continue working toward the active thread goal and follow the goal contract from the kickoff context.",
        }),
        prepareRecoveryPrompt: async (recoverableGoal: ThreadGoalState) => ({
          content:
            recoverableGoal.turnsUsed > 0 && recoverableGoal.turnsUsed % 5 === 0
              ? "Call get_goal once for the recovery and scheduled five-Turn checkpoint."
              : "Before taking any other action, call get_goal and recover durable Goal state.",
          kind:
            recoverableGoal.turnsUsed > 0 && recoverableGoal.turnsUsed % 5 === 0
              ? "recovery-terminal-audit"
              : "recovery",
        }),
        recordPromptSubmitted: vi.fn(),
        renderRecoveryContinuationPrompt:
          options.renderRecoveryContinuationPrompt ??
          (async (recoverableGoal) => `Continue: ${recoverableGoal.objective}`),
        renderRecoveryContinuationPromptRead:
          options.renderRecoveryContinuationPromptRead ??
          (async (recoverableGoal) => ({
            content: `Continue: ${recoverableGoal.objective}`,
          })),
        reserveInternalPromptRead: vi.fn(() => undefined),
        rebindInternalPromptRead,
        discardInternalPromptRead,
      }) as unknown as LocalThreadGoalIntegration,
    reportFailure,
    reportRecoveryFailure,
  });
  return {
    host,
    recoverInitialContinuation,
    pauseActiveGoalsOnRestart,
    pauseActiveGoalOnRestart,
    publishRestartPausedGoal,
    clearStaleVerificationWaits,
    reportFailure,
    reportRecoveryFailure,
    rebindInternalPromptRead,
    discardInternalPromptRead,
  };
}

describe("LocalThreadGoalKickoffQueue", () => {
  it("derives a restart-stable budget summary identity from Goal id and epoch", () => {
    expect(
      threadGoalBudgetLimitClientRequestId({
        goalId: "tg_1",
        updatedAt: 1_700_000_000_123,
      }),
    ).toBe("thread-goal-followup:budget-limit:tg_1:1700000000123");
  });

  it("pauses active Goals on restart instead of auto-resuming kickoffs or continuations", async () => {
    const pausedGoal: ThreadGoalState = {
      ...goal,
      status: "paused",
      statusReason: "paused(restarted)",
      updatedAt: goal.updatedAt + 1,
      executionWait: null,
    };
    const cancelQueued = vi.fn(async () => true);
    const submit = vi.fn();
    const listQueued = vi.fn(async () => [
      {
        ...injectedQueueItem("thread-goal"),
        itemId: "queue-kickoff",
        clientRequestId: threadGoalKickoffClientRequestId(goal.goalId),
        message: {
          content: "kickoff",
          attachments: [],
          origin: {
            type: "thread-goal-kickoff",
            goalId: goal.goalId,
            goalUpdatedAt: goal.updatedAt,
            objectiveDigest: digestThreadGoalObjective(goal.objective),
            displayContent: goal.objective,
          },
        },
      },
      {
        ...injectedQueueItem("thread-goal"),
        itemId: "queue-continuation",
        clientRequestId: "thread-goal-followup:turn-1",
        message: {
          content: "continuation",
          attachments: [],
          origin: {
            type: "thread-goal-continuation",
            goalId: goal.goalId,
            goalUpdatedAt: goal.updatedAt,
            objectiveDigest: digestThreadGoalObjective(goal.objective),
            kind: "active",
          },
        },
      },
      {
        ...injectedQueueItem("api"),
        itemId: "queue-user",
        clientRequestId: "user-req-1",
      },
    ]);
    const recovery = makeQueueHost({
      recoverableGoals: [goal],
      recoverableContinuations: [{ ...goal, kickoffState: "consumed" }],
      pauseActiveGoalsOnRestart: async () => [pausedGoal],
      conversation: {
        query: {
          getSession: async () => ({ ...session, status: "idle" }),
          listSessions: async () => [session],
        },
        ingress: {
          findQueuedByClientRequestId: async () => undefined,
          listQueued,
          cancelQueued,
          submit,
          dispatchQueue: vi.fn(),
        },
      } as unknown as Pick<RuntimeConversation, "query" | "ingress">,
    });

    await recovery.host.recover();

    expect(recovery.pauseActiveGoalsOnRestart).toHaveBeenCalledOnce();
    expect(recovery.recoverInitialContinuation).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(cancelQueued).toHaveBeenCalledWith(goal.sessionId, "queue-kickoff");
    expect(cancelQueued).toHaveBeenCalledWith(goal.sessionId, "queue-continuation");
    expect(cancelQueued).not.toHaveBeenCalledWith(goal.sessionId, "queue-user");
    expect(recovery.reportRecoveryFailure).not.toHaveBeenCalled();
  });

  it("reports pauseActiveGoalsOnRestart failures without crashing recovery", async () => {
    const failed = makeQueueHost({
      pauseActiveGoalsOnRestart: async () => {
        throw new Error("goal pause failed");
      },
    });
    await failed.host.recover();
    expect(failed.reportRecoveryFailure).toHaveBeenCalledWith(
      "thread_goal_restart_pause_failed:goal pause failed",
    );
  });

  /**
   * A verification wait cannot survive the process that issued it, so startup
   * must retire it before pausing active Goals.
   */
  it("clears stale verification waits before pausing active Goals on restart", async () => {
    const order: string[] = [];
    const recovery = makeQueueHost({
      clearStaleVerificationWaits: async () => {
        order.push("cleanup");
        return 1;
      },
      pauseActiveGoalsOnRestart: async () => {
        order.push("pause-on-restart");
        return [];
      },
    });

    await recovery.host.recover();

    expect(recovery.clearStaleVerificationWaits).toHaveBeenCalledOnce();
    expect(order).toEqual(["cleanup", "pause-on-restart"]);
  });

  it("still clears stale verification waits when no active Goals exist", async () => {
    const recovery = makeQueueHost({
      recoverableGoals: [],
      recoverableContinuations: [],
      conversation: {
        query: {
          getSession: async () => session,
          listSessions: async () => [session],
        },
        ingress: {
          findQueuedByClientRequestId: async () => undefined,
          submit: vi.fn(),
          dispatchQueue: vi.fn(),
          listQueued: async () => [],
        },
      } as unknown as Pick<RuntimeConversation, "query" | "ingress">,
    });

    await recovery.host.recover();

    expect(recovery.clearStaleVerificationWaits).toHaveBeenCalledOnce();
    expect(recovery.reportRecoveryFailure).not.toHaveBeenCalled();
  });

  it("reports a cleanup failure without stopping restart pause behind it", async () => {
    const recovery = makeQueueHost({
      clearStaleVerificationWaits: async () => {
        throw new Error("cleanup unavailable");
      },
    });

    await recovery.host.recover();

    expect(recovery.reportRecoveryFailure).toHaveBeenCalledWith(
      "thread_goal_stale_verification_wait_cleanup_failed:cleanup unavailable",
    );
    expect(recovery.pauseActiveGoalsOnRestart).toHaveBeenCalledOnce();
  });

  it("materializes kickoffs through the injected queue and does not auto-resume on restart", async () => {
    const submit = vi.fn(async () => acceptedQueueTurn());
    const dispatchQueue = vi.fn(async () => undefined);
    const findQueuedByClientRequestId = vi.fn(async () => undefined);
    const fixture = makeQueueHost({
      recoverableGoals: [goal],
      conversation: {
        query: {
          getSession: async () => session,
          listSessions: async () => [session],
        },
        ingress: {
          findQueuedByClientRequestId,
          submit,
          dispatchQueue,
        },
      } as Pick<RuntimeConversation, "query" | "ingress">,
    });

    await fixture.host.integrationDeps().enqueueInitialContinuationTurn(
      goal,
      buildThreadGoalKickoffMessage(
        goal,
        "hidden continuation",
        goal.kickoffAttachments.map((attachment) => ({ ...attachment })),
      ),
      `thread-goal-kickoff:${goal.goalId}`,
    );

    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: session.sessionId,
        source: "thread-goal",
        allowQueue: true,
        message: expect.objectContaining({
          hideUserMessage: true,
          displayContent: goal.objective,
          origin: {
            type: "thread-goal-kickoff",
            goalId: goal.goalId,
            goalUpdatedAt: goal.updatedAt,
            objectiveDigest: digestThreadGoalObjective(goal.objective),
            displayContent: goal.objective,
          },
          attachments: [expect.objectContaining({ fileName: "spec.md" })],
        }),
        clientRequestId: `thread-goal-kickoff:${goal.goalId}`,
      }),
    );
    expect(dispatchQueue).not.toHaveBeenCalled();

    await fixture.host.recover();
    expect(fixture.pauseActiveGoalsOnRestart).toHaveBeenCalledOnce();
    expect(fixture.recoverInitialContinuation).not.toHaveBeenCalled();
    expect(dispatchQueue).not.toHaveBeenCalled();

    fixture.host.integrationDeps().requestQueueDispatch(session.sessionId);
    expect(dispatchQueue).toHaveBeenCalledWith(session.sessionId);
  });

  it("keeps an initial continuation prompt snapshot with its admitted Turn", async () => {
    const submit = vi.fn(async () => acceptedQueueTurn());
    const fixture = makeQueueHost({
      conversation: {
        query: {
          getSession: async () => session,
          listSessions: async () => [session],
        },
        ingress: {
          findQueuedByClientRequestId: vi.fn(async () => undefined),
          submit,
          dispatchQueue: vi.fn(async () => undefined),
        },
      } as Pick<RuntimeConversation, "query" | "ingress">,
    });
    const internalPromptRead = {
      requestedTurnId: "turn_goal_requested",
      promptRead: {} as never,
    };

    await fixture.host
      .integrationDeps()
      .enqueueInitialContinuationTurn(
        goal,
        buildThreadGoalKickoffMessage(goal, "hidden continuation", []),
        `thread-goal-kickoff:${goal.goalId}`,
        internalPromptRead,
      );

    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        requestedTurnId: internalPromptRead.requestedTurnId,
      }),
    );
    expect(fixture.rebindInternalPromptRead).toHaveBeenCalledWith(
      internalPromptRead,
      "turn-v2",
    );
  });

  it("replays a crashed budget-limit transition once with its stable identity", async () => {
    const limited = {
      ...goal,
      status: "budget_limited" as const,
      kickoffState: "consumed" as const,
      kickoffAttachments: [],
      tokensUsed: 100,
      tokenBudget: 100,
      updatedAt: 2_000,
    };
    let queued: ReturnType<typeof injectedQueueItem> | undefined;
    const submit = vi.fn(async (input: { clientRequestId?: string }) => {
      queued = {
        ...injectedQueueItem("thread-goal"),
        clientRequestId: input.clientRequestId ?? "missing-client-request-id",
      };
      return acceptedQueueTurn();
    });
    const fixture = makeQueueHost({
      recoverableBudgetLimitSummaries: [limited],
      conversation: {
        query: {
          getSession: async () => ({ ...session, status: "idle" }),
          listSessions: async () => [session],
        },
        ingress: {
          findQueuedByClientRequestId: vi.fn(async () => queued),
          submit,
          dispatchQueue: vi.fn(async () => undefined),
        },
      } as Pick<RuntimeConversation, "query" | "ingress">,
    });

    await fixture.host.recover();
    await fixture.host.recover();

    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: limited.sessionId,
        source: "thread-goal",
        allowQueue: true,
        clientRequestId: threadGoalBudgetLimitClientRequestId(limited),
        message: expect.objectContaining({
          hideUserMessage: true,
          content: expect.stringContaining("reached its token budget"),
          origin: expect.objectContaining({
            type: "thread-goal-continuation",
            goalId: limited.goalId,
            goalUpdatedAt: limited.updatedAt,
            kind: "budget-limit",
          }),
        }),
      }),
    );
  });

  it("does not duplicate an active Goal continuation that already survived restart", async () => {
    const consumed = {
      ...goal,
      kickoffState: "consumed" as const,
      kickoffAttachments: [],
    };
    const submit = vi.fn();
    const fixture = makeQueueHost({
      recoverableContinuations: [consumed],
      conversation: {
        query: {
          getSession: async () => ({ ...session, status: "idle" }),
          listSessions: async () => [session],
        },
        ingress: {
          findQueuedByClientRequestId: vi.fn(async () => undefined),
          listQueued: vi.fn(async () => [
            {
              ...injectedQueueItem("thread-goal"),
              message: {
                content: "hidden continuation",
                attachments: [],
                origin: {
                  type: "thread-goal-continuation",
                  goalId: consumed.goalId,
                  goalUpdatedAt: consumed.updatedAt,
                  objectiveDigest: digestThreadGoalObjective(
                    consumed.objective,
                  ),
                  kind: "active",
                },
              },
            },
          ]),
          submit,
          dispatchQueue: vi.fn(async () => undefined),
        },
      } as Pick<RuntimeConversation, "query" | "ingress">,
    });

    await fixture.host.recover();

    expect(submit).not.toHaveBeenCalled();
  });

  it("reports an injected queue wake failure without leaking the rejection", async () => {
    const dispatchQueue = vi.fn(async () => {
      throw new Error("dispatch failed");
    });
    const fixture = makeQueueHost({
      conversation: {
        query: {
          getSession: async () => session,
          listSessions: async () => [session],
        },
        ingress: {
          findQueuedByClientRequestId: vi.fn(async () => undefined),
          submit: vi.fn(async () => acceptedQueueTurn()),
          dispatchQueue,
        },
      } as Pick<RuntimeConversation, "query" | "ingress">,
    });

    fixture.host.integrationDeps().requestQueueDispatch(session.sessionId);

    await vi.waitFor(() =>
      expect(fixture.reportFailure).toHaveBeenCalledWith(
        session.sessionId,
        "thread_goal_queue_dispatch_failed:dispatch failed",
      ),
    );
  });

  it("treats an exact claimed kickoff as already materialized", async () => {
    const submit = vi.fn();
    const claimed = {
      ...injectedQueueItem("thread-goal"),
      status: "claimed" as const,
      claimId: "claim-1",
    };
    const findQueuedByClientRequestId = vi.fn(async () => claimed);
    const fixture = makeQueueHost({
      conversation: {
        query: {
          getSession: async () => session,
          listSessions: async () => [session],
        },
        ingress: {
          findQueuedByClientRequestId,
          submit,
          dispatchQueue: vi.fn(),
        },
      } as Pick<RuntimeConversation, "query" | "ingress">,
    });

    await fixture.host
      .integrationDeps()
      .enqueueInitialContinuationTurn(
        goal,
        buildThreadGoalKickoffMessage(
          goal,
          "hidden continuation",
          goal.kickoffAttachments,
        ),
        `thread-goal-kickoff:${goal.goalId}`,
      );

    expect(findQueuedByClientRequestId).toHaveBeenCalledWith(
      session.sessionId,
      `thread-goal-kickoff:${goal.goalId}`,
    );
    expect(submit).not.toHaveBeenCalled();
  });

  it("recovers only the target session on attach and cancels its stale thread-goal queue items", async () => {
    const pausedTarget: ThreadGoalState = {
      ...goal,
      status: "paused",
      statusReason: "paused(restarted)",
      updatedAt: 5_050,
      executionWait: null,
    };
    const cancelQueued = vi.fn(async () => true);
    const listQueued = vi.fn(async (sessionId: string) => {
      if (sessionId !== goal.sessionId) return [];
      return [
        {
          ...injectedQueueItem("thread-goal"),
          itemId: "queue-kickoff",
          clientRequestId: threadGoalKickoffClientRequestId(goal.goalId),
          message: {
            content: "kickoff",
            attachments: [],
            origin: {
              type: "thread-goal-kickoff",
              goalId: goal.goalId,
              goalUpdatedAt: goal.updatedAt,
              objectiveDigest: digestThreadGoalObjective(goal.objective),
              displayContent: goal.objective,
            },
          },
        },
        {
          ...injectedQueueItem("thread-goal"),
          itemId: "queue-continuation",
          clientRequestId: "thread-goal-followup:turn-1",
          message: {
            content: "continuation",
            attachments: [],
            origin: {
              type: "thread-goal-continuation",
              goalId: goal.goalId,
              goalUpdatedAt: goal.updatedAt,
              objectiveDigest: digestThreadGoalObjective(goal.objective),
              kind: "active",
            },
          },
        },
        {
          ...injectedQueueItem("api"),
          itemId: "queue-user",
          clientRequestId: "user-req-1",
        },
      ];
    });
    const pauseActiveGoalOnRestart = vi.fn(async (sessionId: string, beforeMs: number) =>
      sessionId === goal.sessionId && beforeMs === 5_000 ? pausedTarget : undefined,
    );
    const fixture = makeQueueHost({
      pauseActiveGoalOnRestart,
      conversation: {
        query: {
          getSession: async () => ({ ...session, status: "idle" }),
          listSessions: async () => [session],
        },
        ingress: {
          findQueuedByClientRequestId: async () => undefined,
          listQueued,
          cancelQueued,
          submit: vi.fn(),
          dispatchQueue: vi.fn(),
        },
      } as unknown as Pick<RuntimeConversation, "query" | "ingress">,
    });

    const siblingResult = await fixture.host.recoverSessionOnAttach("session-b", 5_000);
    expect(siblingResult).toBeUndefined();
    expect(listQueued).not.toHaveBeenCalled();
    expect(cancelQueued).not.toHaveBeenCalled();

    const targetResult = await fixture.host.recoverSessionOnAttach(goal.sessionId, 5_000);
    expect(targetResult).toEqual(pausedTarget);
    expect(listQueued).toHaveBeenCalledTimes(1);
    expect(listQueued).toHaveBeenCalledWith(goal.sessionId);
    expect(cancelQueued).toHaveBeenCalledWith(goal.sessionId, "queue-kickoff");
    expect(cancelQueued).toHaveBeenCalledWith(goal.sessionId, "queue-continuation");
    expect(cancelQueued).not.toHaveBeenCalledWith(goal.sessionId, "queue-user");
    expect(fixture.reportFailure).not.toHaveBeenCalled();
  });

  it("publishes paused(restarted) only after stale queue cancellation and skips freshly resumed items", async () => {
    const events: string[] = [];
    const beforeMs = 5_000;
    const pausedTarget: ThreadGoalState = {
      ...goal,
      status: "paused",
      statusReason: "paused(restarted)",
      updatedAt: 5_050,
      executionWait: null,
    };
    const queueItems = [
      {
        ...injectedQueueItem("thread-goal"),
        itemId: "stale-continuation",
        clientRequestId: "thread-goal-followup:stale",
        createdAt: 4_000,
        message: {
          content: "stale continuation",
          attachments: [],
          origin: {
            type: "thread-goal-continuation",
            goalId: goal.goalId,
            goalUpdatedAt: goal.updatedAt,
            objectiveDigest: digestThreadGoalObjective(goal.objective),
            kind: "active",
          },
        },
      },
      {
        ...injectedQueueItem("thread-goal"),
        itemId: "fresh-continuation",
        clientRequestId: "thread-goal-followup:fresh",
        createdAt: 5_100,
        message: {
          content: "fresh continuation",
          attachments: [],
          origin: {
            type: "thread-goal-continuation",
            goalId: goal.goalId,
            goalUpdatedAt: 5_100,
            objectiveDigest: digestThreadGoalObjective(goal.objective),
            kind: "active",
          },
        },
      },
      {
        ...injectedQueueItem("thread-goal"),
        itemId: "stale-kickoff",
        clientRequestId: threadGoalKickoffClientRequestId(goal.goalId),
        createdAt: 4_000,
        message: {
          content: "stale kickoff",
          attachments: [],
          origin: {
            type: "thread-goal-kickoff",
            goalId: goal.goalId,
            goalUpdatedAt: goal.updatedAt,
            objectiveDigest: digestThreadGoalObjective(goal.objective),
            displayContent: goal.objective,
          },
        },
      },
      {
        ...injectedQueueItem("thread-goal"),
        itemId: "fresh-kickoff",
        clientRequestId: threadGoalKickoffClientRequestId(goal.goalId),
        createdAt: 5_100,
        message: {
          content: "fresh kickoff",
          attachments: [],
          origin: {
            type: "thread-goal-kickoff",
            goalId: goal.goalId,
            goalUpdatedAt: 5_100,
            objectiveDigest: digestThreadGoalObjective(goal.objective),
            displayContent: goal.objective,
          },
        },
      },
      {
        ...injectedQueueItem("thread-goal"),
        itemId: "legacy-stale-kickoff",
        clientRequestId: threadGoalKickoffClientRequestId(goal.goalId),
        createdAt: 4_500,
        message: { content: "legacy stale", attachments: [] },
      },
      {
        ...injectedQueueItem("thread-goal"),
        itemId: "legacy-fresh-kickoff",
        clientRequestId: threadGoalKickoffClientRequestId(goal.goalId),
        createdAt: beforeMs,
        message: { content: "legacy fresh", attachments: [] },
      },
      {
        ...injectedQueueItem("thread-goal"),
        itemId: "legacy-post-pause-kickoff",
        clientRequestId: threadGoalKickoffClientRequestId(goal.goalId),
        createdAt: 5_050,
        message: { content: "legacy post-pause", attachments: [] },
      },
    ];
    const cancelQueued = vi.fn(async (_sessionId: string, itemId: string) => {
      events.push(`cancel:${itemId}`);
      return true;
    });
    const makeFixture = () =>
      makeQueueHost({
        pauseActiveGoalsOnRestart: async (options) => {
          events.push(`pause-all:${options?.publish}`);
          return [pausedTarget];
        },
        pauseActiveGoalOnRestart: async (_sessionId, _beforeMs, options) => {
          events.push(`pause-one:${options?.publish}`);
          return pausedTarget;
        },
        publishRestartPausedGoal: (published) => {
          events.push(`publish:${published.goalId}`);
        },
        conversation: {
          query: {
            getSession: async () => ({ ...session, status: "idle" }),
            listSessions: async () => [session],
          },
          ingress: {
            findQueuedByClientRequestId: async () => undefined,
            listQueued: async () => queueItems,
            cancelQueued,
            submit: vi.fn(),
            dispatchQueue: vi.fn(),
          },
        } as unknown as Pick<RuntimeConversation, "query" | "ingress">,
      });

    // Global recover() uses goal.updatedAt (5_050) as legacy cutoff when beforeMs is omitted.
    events.length = 0;
    cancelQueued.mockClear();
    await makeFixture().host.recover();
    expect(events).toEqual([
      "pause-all:false",
      "cancel:stale-continuation",
      "cancel:stale-kickoff",
      "cancel:legacy-stale-kickoff",
      "cancel:legacy-fresh-kickoff",
      `publish:${goal.goalId}`,
    ]);

    // Per-session recoverSessionOnAttach() uses beforeMs (5_000), so createdAt >= beforeMs is kept.
    events.length = 0;
    cancelQueued.mockClear();
    await makeFixture().host.recoverSessionOnAttach(goal.sessionId, beforeMs);
    expect(events).toEqual([
      "pause-one:false",
      "cancel:stale-continuation",
      "cancel:stale-kickoff",
      "cancel:legacy-stale-kickoff",
      `publish:${goal.goalId}`,
    ]);
  });
});

function injectedQueueItem(source: "api" | "thread-goal") {
  return {
    itemId: "queue-v2",
    sessionId: session.sessionId,
    agentName: session.agentName,
    source,
    status: "queued" as const,
    message: { content: goal.objective, attachments: [] },
    createdAt: 1_000,
    clientRequestId: `thread-goal-kickoff:${goal.goalId}`,
  };
}

function acceptedQueueTurn() {
  return {
    turnId: "turn-v2",
    mode: "queued" as const,
    queue: { itemId: "queue-v2", position: 1, ahead: 0 },
    completion: Promise.resolve({
      turnId: "turn-v2",
      status: "completed" as const,
      messages: [],
    }),
  };
}
