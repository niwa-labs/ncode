import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GlobalEventInput } from "@mavis/shared/global-events";
import { QUESTIONNAIRE_TTL_MS, type AskUserToolInput } from "@mavis/shared/questionnaire";
import { describe, expect, it, vi } from "vitest";

import { closeLocalRuntimeDb, openLocalRuntimeDb } from "../../src/persistence/db.js";
import {
  LocalQuestionnaireService,
  type LocalQuestionnaireServiceDeps,
} from "../../src/questionnaire/service.js";
import { SqliteQuestionnaireRequestStore } from "../../src/questionnaire/sqlite-questionnaire-request-store.js";
import type { QuestionnaireRequestRecord } from "../../src/questionnaire/store.js";
import { SqliteThreadGoalStore } from "../../src/thread-goal/store.js";

async function withDataDir(fn: (dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "local-questionnaire-service-"));
  try {
    await fn(dataDir);
  } finally {
    closeLocalRuntimeDb(dataDir);
    await rm(dataDir, { recursive: true, force: true });
  }
}

function seedSessionRow(dataDir: string, sessionId: string, agentName = "mavis"): void {
  const db = openLocalRuntimeDb(dataDir);
  db.prepare(
    `INSERT OR REPLACE INTO local_runtime_sessions (session_id, record_json, updated_at_ms)
     VALUES (?, ?, ?)`,
  ).run(sessionId, JSON.stringify({ sessionId, agentName }), 1_700_000_000_000);
}

function ordinaryAskInput(question = "Proceed with deployment?"): AskUserToolInput {
  return {
    title: "Confirm",
    steps: [
      {
        id: "step_1",
        question,
        options: [
          { id: "yes", label: "Yes" },
          { id: "no", label: "No" },
        ],
      },
    ],
  };
}

function createHarness(
  dataDir: string,
  options: {
    nowMs?: () => number;
    sessions?: Map<string, { sessionId: string; agentName: string }>;
    resolveGoal?: LocalQuestionnaireServiceDeps["resolveGoal"];
    autoReplyScheduler?: LocalQuestionnaireServiceDeps["autoReplyScheduler"];
    conversation?: LocalQuestionnaireServiceDeps["conversation"];
  } = {},
) {
  const store = new SqliteQuestionnaireRequestStore(dataDir);
  const globalEvents: GlobalEventInput[] = [];
  const busEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const sessions =
    options.sessions ??
    new Map<string, { sessionId: string; agentName: string }>([
      ["sess-1", { sessionId: "sess-1", agentName: "mavis" }],
      ["sess-2", { sessionId: "sess-2", agentName: "mavis" }],
    ]);
  for (const session of sessions.values()) {
    seedSessionRow(dataDir, session.sessionId, session.agentName);
  }
  const now = options.nowMs ?? (() => 1_700_000_000_000);
  const deps: LocalQuestionnaireServiceDeps = {
    store,
    nowMs: now,
    primaryAgentName: "mavis",
    configGetter: () => ({ dataDir }) as never,
    getSessionById: async (sessionId) => sessions.get(sessionId) as never,
    emitBusEvent: (type, payload) => {
      busEvents.push({ type, payload });
    },
    publishGlobalEvent: (event) => {
      globalEvents.push(event);
    },
    ...(options.resolveGoal ? { resolveGoal: options.resolveGoal } : {}),
    ...(options.autoReplyScheduler ? { autoReplyScheduler: options.autoReplyScheduler } : {}),
    ...(options.conversation ? { conversation: options.conversation } : {}),
  };
  return {
    store,
    deps,
    service: new LocalQuestionnaireService(deps),
    globalEvents,
    busEvents,
    sessions,
  };
}

describe("LocalQuestionnaireService", () => {
  it("supersedes a pending ordinary questionnaire and emits questionnaire.superseded", async () => {
    await withDataDir(async (dataDir) => {
      let now = 1_700_000_000_000;
      const harness = createHarness(dataDir, { nowMs: () => now });

      const began = await harness.service.begin({
        sessionId: "sess-1",
        agentName: "mavis",
        toolInput: ordinaryAskInput(),
      });
      // Another session's pending ordinary questionnaire must remain untouched.
      const otherSession = await harness.service.begin({
        sessionId: "sess-2",
        agentName: "mavis",
        toolInput: ordinaryAskInput("Other session question?"),
      });
      harness.globalEvents.length = 0;

      now += 5_000;
      const superseded = await harness.service.supersedePendingOrdinaryForSession("sess-1");

      expect(superseded).toBe(true);
      expect(
        await harness.service.getPending({ agentName: "mavis", sessionId: "sess-1" }),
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

      // Calling a second time is a no-op and emits nothing.
      harness.globalEvents.length = 0;
      expect(await harness.service.supersedePendingOrdinaryForSession("sess-1")).toBe(false);
      expect(harness.globalEvents).toEqual([]);

      // Other session still has its pending questionnaire.
      expect(
        (await harness.service.getPending({ agentName: "mavis", sessionId: "sess-2" }))
          ?.requestId,
      ).toBe(otherSession.requestId);
    });
  });

  it("supersedes multiple pending ordinary records regardless of agentName mismatch", async () => {
    await withDataDir(async (dataDir) => {
      let now = 1_700_000_000_000;
      const harness = createHarness(dataDir, { nowMs: () => now });

      const first: QuestionnaireRequestRecord = {
        requestId: "ask_legacy_1",
        sessionId: "sess-1",
        agentName: "other-agent",
        request: {
          schemaVersion: 2,
          id: "ask_legacy_1",
          mode: "questionnaire",
          presentation: {
            replaceComposer: true,
            showProgress: true,
            allowBackNavigation: true,
          },
          steps: [],
          createdAt: now - 10_000,
        },
        status: "pending",
        createdAt: now - 10_000,
      };
      const second: QuestionnaireRequestRecord = {
        ...first,
        requestId: "ask_legacy_2",
        agentName: "mavis",
        request: { ...first.request, id: "ask_legacy_2", createdAt: now - 5_000 },
        createdAt: now - 5_000,
      };
      await harness.store.upsert(first);
      await harness.store.upsert(second);

      now += 1_000;
      expect(await harness.service.supersedePendingOrdinaryForSession("sess-1")).toBe(true);
      expect((await harness.store.get("ask_legacy_1"))?.status).toBe("superseded");
      expect((await harness.store.get("ask_legacy_2"))?.status).toBe("superseded");
      expect(harness.globalEvents).toEqual([
        {
          type: "questionnaire.superseded",
          payload: {
            requestId: "ask_legacy_1",
            sessionId: "sess-1",
            agentName: "other-agent",
            keepRequestId: "",
            supersededAt: now,
          },
        },
        {
          type: "questionnaire.superseded",
          payload: {
            requestId: "ask_legacy_2",
            sessionId: "sess-1",
            agentName: "mavis",
            keepRequestId: "",
            supersededAt: now,
          },
        },
      ]);
    });
  });

  it("never supersedes owned (plan / plugin-preparation / legacy plan) or goal questionnaires", async () => {
    await withDataDir(async (dataDir) => {
      const now = 1_700_000_000_000;
      const goalStore = new SqliteThreadGoalStore(dataDir);
      const goal = await goalStore.create({
        sessionId: "sess-goal",
        objective: "Ship release",
        nowMs: now,
      });

      const sessions = new Map([
        ["sess-plan", { sessionId: "sess-plan", agentName: "mavis" }],
        ["sess-plugin", { sessionId: "sess-plugin", agentName: "mavis" }],
        ["sess-legacy-plan", { sessionId: "sess-legacy-plan", agentName: "mavis" }],
        ["sess-goal", { sessionId: "sess-goal", agentName: "mavis" }],
      ]);
      const harness = createHarness(dataDir, {
        nowMs: () => now,
        sessions,
        resolveGoal: async (sessionId) =>
          sessionId === "sess-goal" ? { goalId: goal.goalId, status: "active" } : undefined,
      });

      const planReq = await harness.service.beginOwned({
        sessionId: "sess-plan",
        agentName: "mavis",
        mode: "plan",
        modePayload: {
          planReview: { markdown: "# Plan", path: "/tmp/plan.md" },
        },
        toolInput: ordinaryAskInput("Approve plan?"),
      });
      const pluginReq = await harness.service.beginOwned({
        sessionId: "sess-plugin",
        agentName: "mavis",
        mode: "plugin-preparation",
        modePayload: {
          pluginPreparation: { pluginName: "demo", reason: "Needs install" },
        },
        toolInput: ordinaryAskInput("Install plugin?"),
      });
      // Legacy pre-mode row normalized on read as mode='plan'.
      const db = openLocalRuntimeDb(dataDir);
      db.prepare(
        `INSERT INTO questionnaire_requests (
          request_id, session_id, agent_name, request_json, status, created_at
        ) VALUES (?, ?, ?, ?, 'pending', ?)`,
      ).run(
        "ask_legacy_plan",
        "sess-legacy-plan",
        "mavis",
        JSON.stringify({
          schemaVersion: 2,
          id: "ask_legacy_plan",
          purpose: "plan_exit_review",
          planReview: { markdown: "# Legacy Plan", path: "/tmp/legacy.md" },
          presentation: {
            replaceComposer: true,
            showProgress: true,
            allowBackNavigation: true,
          },
          steps: [],
          createdAt: now,
        }),
        now,
      );
      const goalReq = await harness.service.begin({
        sessionId: "sess-goal",
        agentName: "mavis",
        toolInput: ordinaryAskInput("Pick strategy?"),
      });
      expect(goalReq.record.request.purpose).toBe("goal");
      harness.globalEvents.length = 0;

      expect(await harness.service.supersedePendingOrdinaryForSession("sess-plan")).toBe(false);
      expect(await harness.service.supersedePendingOrdinaryForSession("sess-plugin")).toBe(false);
      expect(await harness.service.supersedePendingOrdinaryForSession("sess-legacy-plan")).toBe(
        false,
      );
      expect(await harness.service.supersedePendingOrdinaryForSession("sess-goal")).toBe(false);

      expect((await harness.store.get(planReq.requestId))?.status).toBe("pending");
      expect((await harness.store.get(pluginReq.requestId))?.status).toBe("pending");
      expect((await harness.store.get("ask_legacy_plan"))?.status).toBe("pending");
      expect((await harness.store.get(goalReq.requestId))?.status).toBe("pending");
      expect(harness.globalEvents).toEqual([]);
    });
  });

  it("enforces pending-only CAS so a concurrent answer is never overwritten as superseded", async () => {
    await withDataDir(async (dataDir) => {
      const now = 1_700_000_000_000;
      const harness = createHarness(dataDir, { nowMs: () => now });
      const began = await harness.service.begin({
        sessionId: "sess-1",
        agentName: "mavis",
        toolInput: ordinaryAskInput(),
      });
      harness.globalEvents.length = 0;

      // Simulate a concurrent reply transitioning pending -> answered (uninjected)
      // between reading pending rows and running markSuperseded.
      const originalFindPending = harness.store.findPendingBySession.bind(harness.store);
      vi.spyOn(harness.store, "findPendingBySession").mockImplementationOnce(async (sessionId) => {
        const rows = await originalFindPending(sessionId);
        await harness.store.markAnswered(began.requestId, now + 10, {
          schemaVersion: 2,
          requestId: began.requestId,
          answers: [{ stepId: "step_1", selectedOptionIds: ["yes"], selectedOther: false }],
          submittedAt: now + 10,
        });
        return rows;
      });

      const superseded = await harness.service.supersedePendingOrdinaryForSession("sess-1");
      expect(superseded).toBe(false);
      expect((await harness.store.get(began.requestId))?.status).toBe("answered");
      expect(harness.globalEvents).toEqual([]);
    });
  });

  it("reply continues to work cleanly for pending ordinary questionnaires", async () => {
    await withDataDir(async (dataDir) => {
      const now = 1_700_000_000_000;
      const resumeUserInput = vi.fn(async () => ({ mode: "started" as const, turnId: "turn-reply" }));
      const harness = createHarness(dataDir, {
        nowMs: () => now,
        conversation: {
          ingress: {
            submit: vi.fn(),
            resumeUserInput,
            dispatchQueue: vi.fn(),
            findQueuedByClientRequestId: vi.fn(),
            cancelQueued: vi.fn(),
          } as never,
        },
      });
      const began = await harness.service.begin({
        sessionId: "sess-1",
        agentName: "mavis",
        toolInput: ordinaryAskInput(),
      });
      harness.globalEvents.length = 0;

      const replyResult = await harness.service.reply({
        agentName: "mavis",
        requestId: began.requestId,
        reply: {
          schemaVersion: 2,
          requestId: began.requestId,
          answers: [{ stepId: "step_1", selectedOptionIds: ["yes"], selectedOther: false }],
          submittedAt: now + 500,
        },
      });

      expect(replyResult).toMatchObject({
        ok: true,
        requestId: began.requestId,
        sessionId: "sess-1",
        injected: true,
      });
      expect(resumeUserInput).toHaveBeenCalledTimes(1);
      expect((await harness.store.get(began.requestId))?.status).toBe("answered");
      expect(
        await harness.service.getPending({ agentName: "mavis", sessionId: "sess-1" }),
      ).toBeNull();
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

  it("emits questionnaire.dismiss once when dismiss() expires a pending request past TTL", async () => {
    await withDataDir(async (dataDir) => {
      let now = 1_700_000_000_000;
      const harness = createHarness(dataDir, { nowMs: () => now });
      const began = await harness.service.begin({
        sessionId: "sess-1",
        agentName: "mavis",
        toolInput: ordinaryAskInput(),
      });
      harness.globalEvents.length = 0;

      now += QUESTIONNAIRE_TTL_MS + 1;
      await expect(
        harness.service.dismiss({ agentName: "mavis", requestId: began.requestId }),
      ).rejects.toMatchObject({ status: 410, code: "QUESTIONNAIRE_NOT_PENDING" });

      expect((await harness.store.get(began.requestId))?.status).toBe("expired");
      expect(harness.globalEvents).toEqual([
        {
          type: "questionnaire.dismiss",
          payload: {
            requestId: began.requestId,
            sessionId: "sess-1",
            agentName: "mavis",
            status: "dismissed",
          },
        },
      ]);

      // Repeating dismiss on the already-expired row must not re-emit cleanup events.
      harness.globalEvents.length = 0;
      await expect(
        harness.service.dismiss({ agentName: "mavis", requestId: began.requestId }),
      ).rejects.toMatchObject({ status: 410, code: "QUESTIONNAIRE_NOT_PENDING" });
      expect(harness.globalEvents).toEqual([]);
    });
  });

  it("emits questionnaire.dismiss for each pending non-goal request expired during recoverOnStartup", async () => {
    await withDataDir(async (dataDir) => {
      let now = 1_700_000_000_000;
      const harness = createHarness(dataDir, { nowMs: () => now });
      const stale = await harness.service.begin({
        sessionId: "sess-1",
        agentName: "mavis",
        toolInput: ordinaryAskInput("Stale question?"),
      });

      now += QUESTIONNAIRE_TTL_MS + 10;
      const fresh = await harness.service.begin({
        sessionId: "sess-2",
        agentName: "mavis",
        toolInput: ordinaryAskInput("Fresh question?"),
      });
      harness.globalEvents.length = 0;

      const stats = await harness.service.recoverOnStartup();
      expect(stats).toEqual({ expired: 1, reinjected: 0, reemitted: 1 });
      expect((await harness.store.get(stale.requestId))?.status).toBe("expired");
      expect((await harness.store.get(fresh.requestId))?.status).toBe("pending");
      expect(harness.globalEvents).toEqual([
        {
          type: "questionnaire.dismiss",
          payload: {
            requestId: stale.requestId,
            sessionId: "sess-1",
            agentName: "mavis",
            status: "dismissed",
          },
        },
        {
          type: "questionnaire.ask",
          payload: {
            requestId: fresh.requestId,
            sessionId: "sess-2",
            agentName: "mavis",
            request: fresh.record.request,
          },
        },
      ]);
    });
  });

  it("emits questionnaire.dismiss when reply() deletes a pending record for a missing session", async () => {
    await withDataDir(async (dataDir) => {
      const now = 1_700_000_000_000;
      const harness = createHarness(dataDir, { nowMs: () => now });
      const began = await harness.service.begin({
        sessionId: "sess-1",
        agentName: "mavis",
        toolInput: ordinaryAskInput(),
      });
      harness.sessions.delete("sess-1");
      harness.globalEvents.length = 0;

      await expect(
        harness.service.reply({
          agentName: "mavis",
          requestId: began.requestId,
          reply: {
            schemaVersion: 2,
            requestId: began.requestId,
            answers: [{ stepId: "step_1", selectedOptionIds: ["yes"], selectedOther: false }],
            submittedAt: now + 100,
          },
        }),
      ).rejects.toMatchObject({ status: 404, code: "SESSION_NOT_FOUND" });

      expect(await harness.store.get(began.requestId)).toBeNull();
      expect(harness.globalEvents).toEqual([
        {
          type: "questionnaire.dismiss",
          payload: {
            requestId: began.requestId,
            sessionId: "sess-1",
            agentName: "mavis",
            status: "dismissed",
          },
        },
      ]);
    });
  });
});
