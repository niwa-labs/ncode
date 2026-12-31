import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  LocalQuestionnaireService,
  type LocalQuestionnaireServiceDeps,
  type QuestionnaireRequestRecord,
} from "@mavis/local-runtime";
import type { GlobalEventInput } from "@mavis/shared/global-events";
import type { AskUserToolInput } from "@mavis/shared/questionnaire";
import { describe, expect, it, vi } from "vitest";

import { closeLocalRuntimeDb, openLocalRuntimeDb } from "../../../../../local-runtime/src/persistence/db.js";
import { SqliteQuestionnaireRequestStore } from "../../../../../local-runtime/src/questionnaire/sqlite-questionnaire-request-store.js";
import { SqliteThreadGoalStore } from "../../../../../local-runtime/src/thread-goal/store.js";
import {
  ConversationApplication,
  DirectSendDeliveryService,
  type DirectSendDeliveryServiceOptions,
} from "../../../../src/application/conversation/index.js";
import { openV2SessionStream } from "../../../../src/application/conversation/session-stream-delivery.js";
import type {
  SteerSessionInput,
  SteerSessionResult,
  SubmitTurnResult,
  SubmitTurnSubmission,
} from "../../../../src/service/turn-system/index.js";

async function withDataDir(fn: (dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "direct-send-questionnaire-"));
  try {
    await fn(dataDir);
  } finally {
    closeLocalRuntimeDb(dataDir);
    await rm(dataDir, { recursive: true, force: true });
  }
}

function askInput(question = "Which target should we deploy?"): AskUserToolInput {
  return {
    title: "Deploy target",
    steps: [
      {
        id: "target",
        question,
        options: [
          { id: "staging", label: "Staging" },
          { id: "prod", label: "Production" },
        ],
      },
    ],
  };
}

function createFakeStreamReservation() {
  const iterator: AsyncIterableIterator<never> = {
    [Symbol.asyncIterator]() {
      return iterator;
    },
    async next() {
      return { done: true, value: undefined };
    },
    async return() {
      return { done: true, value: undefined };
    },
  };
  return {
    source: iterator,
    bindTurn: vi.fn(),
    complete: vi.fn(),
    close: vi.fn(),
    discardIfEmpty: vi.fn(),
  };
}

function createConversationHarness(
  dataDir: string,
  options: {
    nowMs?: () => number;
    submitBehavior?: (input: SubmitTurnSubmission) => Promise<SubmitTurnResult>;
    steerBehavior?: (input: SteerSessionInput) => Promise<SteerSessionResult>;
    resolveGoal?: LocalQuestionnaireServiceDeps["resolveGoal"];
    supersedeOverride?: (sessionId: string) => Promise<unknown>;
    onSupersedeFailure?: DirectSendDeliveryServiceOptions["onSupersedePendingQuestionnairesFailure"];
    sessionAppMode?: "coding" | "work";
  } = {},
) {
  const now = options.nowMs ?? (() => 1_700_000_000_000);
  const store = new SqliteQuestionnaireRequestStore(dataDir);
  const globalEvents: GlobalEventInput[] = [];
  const sessions = new Map<string, { sessionId: string; agentName: string; status: "idle"; appMode: "coding" | "work" }>([
    [
      "sess-1",
      {
        sessionId: "sess-1",
        agentName: "mavis",
        status: "idle",
        appMode: options.sessionAppMode ?? "coding",
      },
    ],
  ]);
  const db = openLocalRuntimeDb(dataDir);
  for (const session of sessions.values()) {
    db.prepare(
      `INSERT OR REPLACE INTO local_runtime_sessions (session_id, record_json, updated_at_ms)
       VALUES (?, ?, ?)`,
    ).run(session.sessionId, JSON.stringify(session), now());
  }

  const resumeUserInput = vi.fn(async () => ({ mode: "started" as const, turnId: "turn-reply-1" }));
  const questionnaireService = new LocalQuestionnaireService({
    store,
    nowMs: now,
    primaryAgentName: "mavis",
    configGetter: () => ({ dataDir }) as never,
    getSessionById: async (sessionId) => sessions.get(sessionId) as never,
    emitBusEvent: () => undefined,
    publishGlobalEvent: (event) => {
      globalEvents.push(event);
    },
    conversation: {
      ingress: {
        submit: vi.fn(),
        resumeUserInput,
        dispatchQueue: vi.fn(),
        findQueuedByClientRequestId: vi.fn(),
        cancelQueued: vi.fn(),
      } as never,
    },
    ...(options.resolveGoal ? { resolveGoal: options.resolveGoal } : {}),
  });

  const pendingDuringNewTurn: Array<QuestionnaireRequestRecord | null> = [];
  const submit = vi.fn(async (input: SubmitTurnSubmission): Promise<SubmitTurnResult> => {
    if (options.submitBehavior) return options.submitBehavior(input);
    if (input.allowQueue) {
      return {
        accepted: true,
        mode: "queued",
        turnId: "turn-queued-1",
        completion: Promise.resolve({ status: "completed" } as never),
        queue: { itemId: "q-1", position: 1, ahead: 0 },
      };
    }
    const turnId = input.requestedTurnId ?? "turn-direct-1";
    await input.delivery?.onAccepted?.({
      accepted: true,
      turnId,
      completion: Promise.resolve({ status: "completed" } as never),
    });
    await input.delivery?.beforeStart?.();
    pendingDuringNewTurn.push(
      await questionnaireService.getPending({ agentName: "mavis", sessionId: input.sessionId }),
    );
    return {
      accepted: true,
      mode: "started",
      turnId,
      completion: Promise.resolve({ status: "completed" } as never),
    };
  });

  const steer = vi.fn(async (input: SteerSessionInput): Promise<SteerSessionResult> => {
    if (options.steerBehavior) return options.steerBehavior(input);
    const turnId = input.requestedTurnId ?? "turn-steer-activated-1";
    await input.preDelivery?.accept({ mode: "activated", turnId });
    await input.delivery?.beforeStart?.();
    return {
      delivered: true,
      mode: "activated",
      turnId,
      completion: Promise.resolve({ status: "completed" } as never),
    };
  });

  const prepareForUserActivation = vi.fn(async () => undefined);
  const directSend = new DirectSendDeliveryService({
    turns: {
      submit,
      steer,
      deliverSideMessage: async (request) => ({
        status: "delivered" as const,
        result: (await steer(request as never)) as never,
      }),
    },
    queue: {
      snapshot: vi.fn(async () => ({ items: [] }) as never),
      continueQueue: vi.fn(async () => undefined),
    },
    stream: {
      reserve: vi.fn(() => createFakeStreamReservation() as never),
    },
    activation: { prepareForUserActivation },
    supersedePendingQuestionnaires:
      options.supersedeOverride ??
      ((sessionId) => questionnaireService.supersedePendingOrdinaryForSession(sessionId)),
    ...(options.onSupersedeFailure
      ? { onSupersedePendingQuestionnairesFailure: options.onSupersedeFailure }
      : {}),
  });

  const conversation = new ConversationApplication({
    directSend,
    continuation: { open: vi.fn() } as never,
    turn: {
      submit,
      abort: vi.fn(),
      requestCompaction: vi.fn(),
      dispatchSessionQueue: vi.fn(),
      dispatchQueue: vi.fn(),
      inspectContinuation: vi.fn(),
    } as never,
    queue: { clearUserManageable: vi.fn(async () => undefined) },
    stream: { resume: vi.fn() as never },
    sessionReader: {
      find: async (sessionId) => sessions.get(sessionId),
    },
    attachmentRegistration: {
      materialize: vi.fn(async () => ({
        executionAttachments: [],
        displayAttachments: [],
        discardCreated: async () => undefined,
      })),
    } as never,
    threadGoal: { pauseActiveForAbort: vi.fn(async () => undefined) },
    steer: vi.fn(),
    queueSteer: { execute: vi.fn() },
  });

  return {
    store,
    questionnaireService,
    conversation,
    directSend,
    globalEvents,
    pendingDuringNewTurn,
    submit,
    steer,
    prepareForUserActivation,
    resumeUserInput,
  };
}

describe("DirectSendDeliveryService questionnaire superseding", () => {
  it("supersedes a pending ordinary questionnaire when a direct sendMessage starts a new turn", async () => {
    await withDataDir(async (dataDir) => {
      let now = 1_700_000_000_000;
      const harness = createConversationHarness(dataDir, { nowMs: () => now });
      const began = await harness.questionnaireService.begin({
        sessionId: "sess-1",
        agentName: "mavis",
        toolInput: askInput(),
      });
      harness.globalEvents.length = 0;

      now += 2_000;
      const response = await harness.conversation.sendMessage(
        {},
        { id: "sess-1", content: "Never mind, just deploy to staging." },
      );

      expect(response.ok).toBe(true);
      // Pending questionnaire is already cleared before the new turn executes.
      expect(harness.pendingDuringNewTurn).toEqual([null]);
      expect(
        await harness.questionnaireService.getPending({
          agentName: "mavis",
          sessionId: "sess-1",
        }),
      ).toBeNull();
      expect((await harness.store.get(began.requestId))?.status).toBe("superseded");
      expect(harness.globalEvents).toEqual([
        {
          type: "questionnaire.superseded",
          payload: {
            requestId: began.requestId,
            sessionId: "sess-1",
            agentName: "mavis",
            keepRequestId: "",
            supersededAt: now,
          },
        },
      ]);
    });
  });

  it("supersedes pending ordinary questionnaires when composer-steer or paused-queue activates a fresh turn, but not on active-turn steer", async () => {
    await withDataDir(async (dataDir) => {
      let now = 1_700_000_000_000;
      const harness = createConversationHarness(dataDir, { nowMs: () => now });
      const first = await harness.questionnaireService.begin({
        sessionId: "sess-1",
        agentName: "mavis",
        toolInput: askInput("Question 1?"),
      });
      harness.globalEvents.length = 0;

      now += 1_000;
      const composerSteerResp = await harness.conversation.sendMessage(
        {},
        { id: "sess-1", content: "Fresh turn via composer-steer", clientIntent: "composer-steer" },
      );
      expect(composerSteerResp.ok).toBe(true);
      expect((await harness.store.get(first.requestId))?.status).toBe("superseded");
      expect(harness.globalEvents).toHaveLength(1);
      expect(harness.globalEvents[0]).toMatchObject({
        type: "questionnaire.superseded",
        payload: { requestId: first.requestId, sessionId: "sess-1" },
      });

      const second = await harness.questionnaireService.begin({
        sessionId: "sess-1",
        agentName: "mavis",
        toolInput: askInput("Question 2?"),
      });
      harness.globalEvents.length = 0;
      now += 1_000;
      const pausedQueueResp = await harness.conversation.sendMessage(
        {},
        { id: "sess-1", content: "Fresh turn via paused queue", clientIntent: "paused-queue-keep" },
      );
      expect(pausedQueueResp.ok).toBe(true);
      expect((await harness.store.get(second.requestId))?.status).toBe("superseded");

      // Joining an already-active turn (`mode: 'steered'`) does not run beforeStart.
      const third = await harness.questionnaireService.begin({
        sessionId: "sess-1",
        agentName: "mavis",
        toolInput: askInput("Question 3?"),
      });
      harness.globalEvents.length = 0;
      harness.steer.mockImplementationOnce(async () => ({
        delivered: true,
        mode: "steered",
        turnId: "turn-already-running",
      }));
      const steeredResp = await harness.conversation.sendMessage(
        {},
        { id: "sess-1", content: "Steer into active turn", clientIntent: "composer-steer" },
      );
      expect(steeredResp.ok).toBe(true);
      expect((await harness.store.get(third.requestId))?.status).toBe("pending");
      expect(harness.globalEvents).toEqual([]);
    });
  });

  it("does NOT supersede a pending ordinary questionnaire on invalid or rejected sendMessage", async () => {
    await withDataDir(async (dataDir) => {
      const harness = createConversationHarness(dataDir, {
        sessionAppMode: "work",
        submitBehavior: async () => ({ accepted: false, reason: "active-turn" }),
      });
      const began = await harness.questionnaireService.begin({
        sessionId: "sess-1",
        agentName: "mavis",
        toolInput: askInput(),
      });
      harness.globalEvents.length = 0;

      // 1. Empty message (400 validation error)
      const emptyResult = await harness.conversation.sendMessage(
        {},
        { id: "sess-1", content: "   " },
      );
      expect(emptyResult.ok).toBe(false);

      // 2. Reserved internal turn ID (400)
      const reservedResult = await harness.conversation.sendMessage(
        {},
        { id: "sess-1", content: "hello", turnId: "cron_123" },
      );
      expect(reservedResult.ok).toBe(false);

      // 3. Review gate rejection (400 coding mode required)
      const reviewResult = await harness.conversation.sendMessage(
        {},
        {
          id: "sess-1",
          content: "review",
          reviewRequest: { scope: "local_changes" },
        },
      );
      expect(reviewResult.ok).toBe(false);

      // 4. Busy rejection (409 active-turn)
      const busyResult = await harness.conversation.sendMessage(
        {},
        { id: "sess-1", content: "hi while busy" },
      );
      expect(busyResult.ok).toBe(false);

      // 5. Plan admission rejection (policy:plan:questionnaire-active)
      harness.submit.mockResolvedValueOnce({
        accepted: false,
        reason: "policy:plan:questionnaire-active",
      });
      const planResult = await harness.conversation.sendMessage(
        {},
        { id: "sess-1", content: "enter plan", clientIntent: "plan-entry" },
      );
      expect(planResult.ok).toBe(false);

      expect((await harness.store.get(began.requestId))?.status).toBe("pending");
      expect(
        (await harness.questionnaireService.getPending({ agentName: "mavis", sessionId: "sess-1" }))
          ?.requestId,
      ).toBe(began.requestId);
      expect(harness.globalEvents).toEqual([]);
    });
  });

  it("does NOT supersede a pending ordinary questionnaire on enqueueMessage", async () => {
    await withDataDir(async (dataDir) => {
      const harness = createConversationHarness(dataDir);
      const began = await harness.questionnaireService.begin({
        sessionId: "sess-1",
        agentName: "mavis",
        toolInput: askInput(),
      });
      harness.globalEvents.length = 0;

      const enqueued = await harness.conversation.enqueueMessage(
        {},
        { id: "sess-1", content: "Queued follow-up while thinking" },
      );
      expect(enqueued).toEqual({ itemId: "q-1", status: "queued", position: 1 });
      expect((await harness.store.get(began.requestId))?.status).toBe("pending");
      expect(
        (await harness.questionnaireService.getPending({ agentName: "mavis", sessionId: "sess-1" }))
          ?.requestId,
      ).toBe(began.requestId);
      expect(harness.globalEvents).toEqual([]);
    });
  });

  it("does NOT supersede owned (mode: 'plan') or Goal (purpose: 'goal') questionnaires on direct sendMessage", async () => {
    await withDataDir(async (dataDir) => {
      const now = 1_700_000_000_000;
      const goalStore = new SqliteThreadGoalStore(dataDir);
      const goal = await goalStore.create({
        sessionId: "sess-1",
        objective: "Finish migration",
        nowMs: now,
      });

      const harness = createConversationHarness(dataDir, {
        nowMs: () => now,
        resolveGoal: async (sessionId) =>
          sessionId === "sess-1" ? { goalId: goal.goalId, status: "active" } : undefined,
      });

      // Goal questionnaire survives direct sendMessage.
      const goalReq = await harness.questionnaireService.begin({
        sessionId: "sess-1",
        agentName: "mavis",
        toolInput: askInput("Goal decision?"),
      });
      expect(goalReq.record.request.purpose).toBe("goal");
      harness.globalEvents.length = 0;

      const res1 = await harness.conversation.sendMessage(
        {},
        { id: "sess-1", content: "Clarifying note during goal" },
      );
      expect(res1.ok).toBe(true);
      expect((await harness.store.get(goalReq.requestId))?.status).toBe("pending");
      expect(harness.globalEvents).toEqual([]);

      // Clear goal questionnaire and insert an owned Plan questionnaire.
      await harness.store.delete(goalReq.requestId);
      const planReq = await harness.questionnaireService.beginOwned({
        sessionId: "sess-1",
        agentName: "mavis",
        mode: "plan",
        modePayload: { planReview: { markdown: "# Plan", path: "/tmp/plan.md" } },
        toolInput: askInput("Approve plan?"),
      });
      harness.globalEvents.length = 0;

      const res2 = await harness.conversation.sendMessage(
        {},
        { id: "sess-1", content: "Ordinary message" },
      );
      expect(res2.ok).toBe(true);
      expect((await harness.store.get(planReq.requestId))?.status).toBe("pending");
      expect(harness.globalEvents).toEqual([]);
    });
  });

  it("keeps replyQuestionnaire working cleanly without triggering direct-send superseding", async () => {
    await withDataDir(async (dataDir) => {
      const now = 1_700_000_000_000;
      const harness = createConversationHarness(dataDir, { nowMs: () => now });
      const began = await harness.questionnaireService.begin({
        sessionId: "sess-1",
        agentName: "mavis",
        toolInput: askInput(),
      });
      harness.globalEvents.length = 0;

      const result = await harness.questionnaireService.reply({
        agentName: "mavis",
        requestId: began.requestId,
        reply: {
          schemaVersion: 2,
          requestId: began.requestId,
          answers: [{ stepId: "target", selectedOptionIds: ["staging"], selectedOther: false }],
          submittedAt: now + 200,
        },
      });

      expect(result.ok).toBe(true);
      expect(result.injected).toBe(true);
      expect(harness.resumeUserInput).toHaveBeenCalledTimes(1);
      expect((await harness.store.get(began.requestId))?.status).toBe("answered");
      expect(harness.globalEvents).toEqual([
        {
          type: "questionnaire.dismiss",
          payload: {
            requestId: began.requestId,
            sessionId: "sess-1",
            agentName: "mavis",
            status: "answered",
          },
        },
      ]);
    });
  });

  it("reports supersede failures best-effort without failing an accepted direct turn", async () => {
    await withDataDir(async (dataDir) => {
      const failures: Array<{ sessionId: string; error: unknown }> = [];
      const boom = new Error("sqlite temporarily busy");
      const harness = createConversationHarness(dataDir, {
        supersedeOverride: async () => {
          throw boom;
        },
        onSupersedeFailure: (failure) => {
          failures.push(failure);
        },
      });

      const response = await harness.conversation.sendMessage(
        {},
        { id: "sess-1", content: "Still start the turn" },
      );

      expect(response.ok).toBe(true);
      expect(failures).toEqual([{ sessionId: "sess-1", error: boom }]);
    });
  });

  it("preserves attachment size_bytes, asset_id, and desktop_path on flat live SSE frames", async () => {
    async function* frames() {
      yield {
        kind: "message-committed" as const,
        turnId: "turn-img-1",
        cursor: "cursor-1",
        data: {
          msg_id: "msg-user-1",
          turn_id: "turn-img-1",
          role: "user",
          msg_content: "check this",
          attachments: [
            {
              meta: {
                attachmentType: "image",
                fileName: "Screenshot 2026-12-10 at 1.11.59 AM.png",
                mimeType: "image/png",
                sizeBytes: 38_306,
              },
              local: {
                assetId: "asset-1",
                filePath: "/runtime/assets/asset-1-Screenshot 2026-12-10 at 1.11.59 AM.png",
                desktopPath:
                  "/var/folders/demo/T/TemporaryItems/NSIRD_screencaptureui_demo/Screenshot 2026-12-10 at 1.11.59\u202fAM.png",
              },
            },
          ],
        },
      };
    }

    const opened = openV2SessionStream(frames());
    expect(opened.ok).toBe(true);
    const emitted = [];
    if (opened.ok) {
      for await (const frame of opened.source) {
        emitted.push(frame);
      }
    }
    const messageFrame = emitted.find((frame) => frame.dataJson.includes("msg-user-1"));
    expect(messageFrame).toBeDefined();
    const parsed = JSON.parse(messageFrame!.dataJson) as {
      type: number;
      agent_message: { attachments: Array<Record<string, unknown>> };
    };
    expect(parsed.type).toBe(2);
    expect(parsed.agent_message.attachments).toEqual([
      {
        type: "image",
        file_path: "/runtime/assets/asset-1-Screenshot 2026-12-10 at 1.11.59 AM.png",
        file_name: "Screenshot 2026-12-10 at 1.11.59 AM.png",
        mime_type: "image/png",
        size_bytes: 38_306,
        asset_id: "asset-1",
        desktop_path:
          "/var/folders/demo/T/TemporaryItems/NSIRD_screencaptureui_demo/Screenshot 2026-12-10 at 1.11.59\u202fAM.png",
      },
    ]);
  });
});
