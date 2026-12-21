import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import {
  digestThreadGoalObjective,
  ThreadGoalBudgetLimitExhaustedError,
  ThreadGoalBudgetLimitedError,
  ThreadGoalTokenBudgetExhaustedError,
} from '@mavis/goal';

import { closeLocalRuntimeDb } from '../../../src/persistence/db.js';
import { ThreadGoalContractError } from '../../../src/thread-goal/contract.js';
import { resolveThreadGoalBudgetLimits } from '../../../src/thread-goal/gate.js';
import { SqliteThreadGoalStore } from '../../../src/thread-goal/store.js';
import { LocalThreadGoalIntegration } from '../../../src/thread-goal/host-integration.js';
import { LocalActiveTurnTimingRegistry } from '../../../src/turns/active-turn-timing.js';

async function withDataDir<T>(fn: (dataDir: string) => Promise<T>): Promise<T> {
  const dataDir = await mkdtemp(join(tmpdir(), 'ncode-goal-ext-store-'));
  try {
    return await fn(dataDir);
  } finally {
    closeLocalRuntimeDb(dataDir);
    await rm(dataDir, { recursive: true, force: true });
  }
}

describe('extended thread-goal store', () => {
  it('round-trips per-goal limits, verify settings, and commandCheck across DB reopen', async () => {
    await withDataDir(async (dataDir) => {
      const store = new SqliteThreadGoalStore(dataDir, () => 1_700_000_000_000);
      const created = await store.create({
        sessionId: 'sess_ext_1',
        objective: 'Ship OAuth',
        tokenBudget: 100_000,
        turnBudget: 25,
        timeBudgetSeconds: 3_600,
        verifyCommand: '  pnpm test:auth  ',
        verifyTimeoutSeconds: 180,
        verificationMode: 'subagent',
        deferKickoff: true,
      });

      expect(created).toMatchObject({
        tokenBudget: 100_000,
        turnBudget: 25,
        timeBudgetSeconds: 3_600,
        verifyCommand: 'pnpm test:auth',
        verifyTimeoutSeconds: 180,
        verificationMode: 'subagent',
        kickoffState: 'deferred',
      });

      const digest = digestThreadGoalObjective(created.objective);
      await store.recordVerification({
        goalId: created.goalId,
        expectedEpoch: created.updatedAt,
        objectiveDigest: digest,
        repeatedNotMetLimit: 5,
        result: {
          v: 1,
          backend: 'command',
          verdict: 'not_met',
          reason: 'Exit 1',
          missing: ['fix auth test'],
          notMetStreak: 1,
          turnId: 'turn_1',
          objectiveDigest: digest,
          at: 1_700_000_000_001,
          commandCheck: {
            command: 'pnpm test:auth',
            exitCode: 1,
            timedOut: false,
            durationMs: 420,
            passed: false,
            outputExcerpt: 'FAIL',
            fullOutputRef: 'cas://sha256/1234',
          },
        },
      });

      closeLocalRuntimeDb(dataDir);
      const reopened = new SqliteThreadGoalStore(dataDir, () => 1_700_000_000_010);
      const loaded = await reopened.getById(created.goalId);
      expect(loaded).toMatchObject({
        turnBudget: 25,
        timeBudgetSeconds: 3_600,
        verifyCommand: 'pnpm test:auth',
        verifyTimeoutSeconds: 180,
        verificationMode: 'subagent',
        kickoffState: 'deferred',
        lastVerification: {
          backend: 'command',
          verdict: 'not_met',
          commandCheck: {
            command: 'pnpm test:auth',
            exitCode: 1,
            timedOut: false,
            durationMs: 420,
            passed: false,
            outputExcerpt: 'FAIL',
            fullOutputRef: 'cas://sha256/1234',
          },
        },
      });
    });
  });

  it('rejects invalid verifyCommand, budgets, timeouts, and verificationMode', async () => {
    await withDataDir(async (dataDir) => {
      const store = new SqliteThreadGoalStore(dataDir, () => 1_700_000_000_000);
      await expect(
        store.create({ sessionId: 's1', objective: 'x', verifyCommand: '   ' }),
      ).rejects.toThrow(ThreadGoalContractError);
      await expect(
        store.create({ sessionId: 's1', objective: 'x', turnBudget: 0 }),
      ).rejects.toThrow(ThreadGoalContractError);
      await expect(
        store.create({ sessionId: 's1', objective: 'x', timeBudgetSeconds: 1.5 }),
      ).rejects.toThrow(ThreadGoalContractError);
      await expect(
        store.create({ sessionId: 's1', objective: 'x', verifyTimeoutSeconds: -1 }),
      ).rejects.toThrow(ThreadGoalContractError);
      await expect(
        store.create({
          sessionId: 's1',
          objective: 'x',
          verificationMode: 'invalid' as never,
        }),
      ).rejects.toThrow(ThreadGoalContractError);

      const goal = await store.create({ sessionId: 's1', objective: 'x' });
      await expect(store.patch(goal.goalId, { verifyCommand: '' })).rejects.toThrow(
        ThreadGoalContractError,
      );
      const cleared = await store.patch(goal.goalId, { verifyCommand: null });
      expect(cleared.verifyCommand).toBeNull();
    });
  });

  it('recovers budget_limited across token, main_turn, and active_time dimensions', async () => {
    await withDataDir(async (dataDir) => {
      let now = 1_700_000_000_000;
      const store = new SqliteThreadGoalStore(dataDir, () => ++now);

      // Turn budget exhaustion + auto-rearm without explicit status: 'active'
      const turnGoal = await store.create({
        sessionId: 's_turn',
        objective: 'turns',
        turnBudget: 1,
      });
      await store.bumpBoundUsage(
        {
          goalId: turnGoal.goalId,
          admittedGoalUpdatedAt: turnGoal.updatedAt,
          objectiveDigest: 'd',
          turnId: 't1',
        },
        { tokens: 10, activeSeconds: 5, mainTurns: 1 },
        { tokens: null, mainTurns: 1, activeSeconds: null },
      );
      await expect(store.patch(turnGoal.goalId, { turnBudget: 1 })).rejects.toThrow(
        ThreadGoalBudgetLimitExhaustedError,
      );
      const autoResumed = await store.patch(turnGoal.goalId, { turnBudget: 3 });
      expect(autoResumed).toMatchObject({ status: 'active', statusReason: null, turnBudget: 3 });

      // Active-time exhaustion + explicit status: 'active' clearing cap
      const timeGoal = await store.create({
        sessionId: 's_time',
        objective: 'time',
        timeBudgetSeconds: 10,
      });
      await store.bumpBoundUsage(
        {
          goalId: timeGoal.goalId,
          admittedGoalUpdatedAt: timeGoal.updatedAt,
          objectiveDigest: 'd',
          turnId: 't1',
        },
        { tokens: 10, activeSeconds: 10, mainTurns: 1 },
        { tokens: null, mainTurns: null, activeSeconds: 10 },
      );
      await expect(store.patch(timeGoal.goalId, { status: 'active' })).rejects.toThrow(
        ThreadGoalBudgetLimitedError,
      );
      const resumedTime = await store.patch(timeGoal.goalId, {
        status: 'active',
        timeBudgetSeconds: null,
      });
      expect(resumedTime).toMatchObject({
        status: 'active',
        statusReason: null,
        timeBudgetSeconds: null,
      });

      // Token budget exhaustion + cap <= usage rejected
      const tokGoal = await store.create({
        sessionId: 's_tok',
        objective: 'tok',
        tokenBudget: 10,
      });
      await store.bumpBoundUsage(
        {
          goalId: tokGoal.goalId,
          admittedGoalUpdatedAt: tokGoal.updatedAt,
          objectiveDigest: 'd',
          turnId: 't1',
        },
        { tokens: 10, activeSeconds: 1, mainTurns: 1 },
        { tokens: 10, mainTurns: null, activeSeconds: null },
      );
      await expect(store.patch(tokGoal.goalId, { tokenBudget: 10 })).rejects.toThrow(
        ThreadGoalTokenBudgetExhaustedError,
      );
      const resumedTok = await store.patch(tokGoal.goalId, { tokenBudget: 50 });
      expect(resumedTok).toMatchObject({ status: 'active', statusReason: null, tokenBudget: 50 });
    });
  });

  it('pauses active Goals on restart and clears stale execution waits', async () => {
    await withDataDir(async (dataDir) => {
      let now = 1_700_000_000_000;
      const store = new SqliteThreadGoalStore(dataDir, () => ++now);
      const active = await store.create({ sessionId: 's_active', objective: 'active' });
      await store.transitionKickoffState(active.goalId, 'pending', 'enqueued');
      await store.setExecutionWaitAtEpoch({
        goalId: active.goalId,
        expectedUpdatedAt: active.updatedAt,
        reason: 'verification',
      });
      const consumedActive = await store.create({
        sessionId: 's_consumed',
        objective: 'consumed active',
      });
      await store.transitionKickoffState(consumedActive.goalId, 'pending', 'consumed');
      const alreadyPaused = await store.create({ sessionId: 's_paused', objective: 'paused' });
      await store.patch(alreadyPaused.goalId, { status: 'paused', statusReason: 'paused(user_requested)' });

      const paused = await store.pauseActiveGoalsOnRestart();
      expect(paused).toHaveLength(2);
      const pausedEnqueued = paused.find((g) => g.goalId === active.goalId);
      const pausedConsumed = paused.find((g) => g.goalId === consumedActive.goalId);
      expect(pausedEnqueued).toMatchObject({
        goalId: active.goalId,
        status: 'paused',
        statusReason: 'paused(restarted)',
        kickoffState: 'pending',
        executionWait: null,
      });
      expect(pausedConsumed).toMatchObject({
        goalId: consumedActive.goalId,
        status: 'paused',
        statusReason: 'paused(restarted)',
        kickoffState: 'consumed',
        executionWait: null,
      });
      const reloadedPaused = await store.getById(alreadyPaused.goalId);
      expect(reloadedPaused?.statusReason).toBe('paused(user_requested)');
    });
  });

  it('pauses only pre-boot active Goals for the target session in pauseActiveGoalOnRestart', async () => {
    await withDataDir(async (dataDir) => {
      let now = 1_700_000_000_000;
      const store = new SqliteThreadGoalStore(dataDir, () => now);

      const target = await store.create({ sessionId: 's_target', objective: 'target' });
      await store.transitionKickoffState(target.goalId, 'pending', 'enqueued');
      await store.setExecutionWaitAtEpoch({
        goalId: target.goalId,
        expectedUpdatedAt: target.updatedAt,
        reason: 'verification',
      });

      const sibling = await store.create({ sessionId: 's_sibling', objective: 'sibling' });

      const pausedNonActive = await store.create({ sessionId: 's_non_active', objective: 'paused' });
      await store.patch(pausedNonActive.goalId, {
        status: 'paused',
        statusReason: 'paused(user_requested)',
      });

      const bootMs = 1_700_000_001_000;
      now = bootMs;
      const postBoot = await store.create({ sessionId: 's_post_boot', objective: 'fresh' });

      // Non-finite beforeMs guard is a no-op.
      expect(await store.pauseActiveGoalOnRestart('s_target', Number.NaN)).toBeUndefined();

      // Post-boot active Goal (updatedAt >= beforeMs) stays active.
      expect(await store.pauseActiveGoalOnRestart('s_post_boot', bootMs)).toBeUndefined();
      expect((await store.getById(postBoot.goalId))?.status).toBe('active');

      // Non-active Goal is untouched.
      expect(await store.pauseActiveGoalOnRestart('s_non_active', bootMs)).toBeUndefined();
      expect((await store.getById(pausedNonActive.goalId))?.statusReason).toBe(
        'paused(user_requested)',
      );

      // Target pre-boot active Goal transitions to paused(restarted), resets enqueued -> pending,
      // and clears executionWait, while sibling remains active.
      now = bootMs + 50;
      const paused = await store.pauseActiveGoalOnRestart('s_target', bootMs);
      expect(paused).toMatchObject({
        goalId: target.goalId,
        sessionId: 's_target',
        status: 'paused',
        statusReason: 'paused(restarted)',
        kickoffState: 'pending',
        executionWait: null,
      });
      expect(paused!.updatedAt).toBeGreaterThanOrEqual(bootMs + 50);
      expect((await store.getById(sibling.goalId))?.status).toBe('active');
    });
  });

  it('supports two-step recovery when multiple budget dimensions are exhausted', async () => {
    await withDataDir(async (dataDir) => {
      let now = 1_700_000_000_000;
      const store = new SqliteThreadGoalStore(dataDir, () => ++now);
      const goal = await store.create({
        sessionId: 's_multi_budget',
        objective: 'multi',
        tokenBudget: 100,
        turnBudget: 2,
      });
      const turn1 = await store.bumpBoundUsage(
        {
          goalId: goal.goalId,
          admittedGoalUpdatedAt: goal.updatedAt,
          objectiveDigest: digestThreadGoalObjective(goal.objective),
          turnId: 't1',
        },
        { tokens: 50, activeSeconds: 2, mainTurns: 1 },
        { tokens: 100, mainTurns: 2, activeSeconds: null },
      );
      const limited = await store.bumpBoundUsage(
        {
          goalId: goal.goalId,
          admittedGoalUpdatedAt: turn1.goal!.updatedAt,
          objectiveDigest: digestThreadGoalObjective(goal.objective),
          turnId: 't2',
        },
        { tokens: 50, activeSeconds: 3, mainTurns: 1 },
        { tokens: 100, mainTurns: 2, activeSeconds: null },
      );
      expect(limited.goal).toMatchObject({
        status: 'budget_limited',
        statusReason: 'budget_limited(token)',
      });

      // Step 1: raise tokenBudget while turnBudget is still exhausted -> stays limited,
      // advancing statusReason to the remaining exhausted dimension.
      const step1 = await store.patch(goal.goalId, { tokenBudget: 200 });
      expect(step1).toMatchObject({
        status: 'budget_limited',
        statusReason: 'budget_limited(main_turn)',
        tokenBudget: 200,
        turnBudget: 2,
      });

      // Step 2: raise turnBudget -> all dimensions unexhausted, auto-rearms to active.
      const step2 = await store.patch(goal.goalId, { turnBudget: 5 });
      expect(step2).toMatchObject({
        status: 'active',
        statusReason: null,
        tokenBudget: 200,
        turnBudget: 5,
      });
    });
  });

  it('prefers per-goal turnBudget and timeBudgetSeconds over config defaults', () => {
    const limits = resolveThreadGoalBudgetLimits(
      { tokenBudget: 100, turnBudget: 12, timeBudgetSeconds: 300 },
      () => ({
        goal: { budget: { defaultTokens: 999, defaultMainTurns: 99, defaultActiveSeconds: 9999 } },
      }),
    );
    expect(limits).toEqual({ tokens: 100, mainTurns: 12, activeSeconds: 300 });
  });

  it('skips kickoff enqueue and binds Turn 1 when createGoal uses deferKickoff=true (real store)', async () => {
    await withDataDir(async (dataDir) => {
      let now = 1_700_000_000_000;
      const enqueueInitialContinuationTurn = vi.fn(async () => undefined);
      const publishGlobalEvent = vi.fn();
      const timing = new LocalActiveTurnTimingRegistry(() => now);
      const integration = new LocalThreadGoalIntegration({
        dataDir,
        nowMs: () => ++now,
        isEnabled: () => true,
        configGetter: () => ({ beta: { threadGoal: true }, goal: { verification: 'none' } }),
        publishGlobalEvent,
        turnTimingReader: timing,
        startContinuationTurn: vi.fn(async () => undefined),
        enqueueInitialContinuationTurn,
        enqueuePostTurnContinuation: vi.fn(async () => undefined),
        hasPendingInitialContinuation: vi.fn(async () => false),
        cancelInitialContinuation: vi.fn(async () => undefined),
        requestQueueDispatch: vi.fn(),
        hasPendingQuestionnaire: vi.fn(async () => false),
        hasPendingPermission: vi.fn(async () => false),
        hasAutomationOwnerConflict: vi.fn(async () => false),
        hasRequiredBackgroundWork: vi.fn(async () => false),
        retireGoalQuestionnaire: vi.fn(async () => undefined),
        reportFailure: vi.fn(),
        formatError: (e) => String(e),
      });

      const created = await integration.createGoal({
        sessionId: 'sess_int',
        objective: 'Deferred',
        turnBudget: 1,
        deferKickoff: true,
      });

      expect(created.kickoffState).toBe('deferred');
      expect(enqueueInitialContinuationTurn).not.toHaveBeenCalled();
      expect(await integration.store.listRecoverableKickoffs()).toEqual([]);
      expect(publishGlobalEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'thread_goal.updated',
          payload: { goal: expect.objectContaining({ goalId: created.goalId }) },
        }),
      );

      // Rollback before commit leaves kickoffState as 'deferred'.
      const rolledBack = await integration.prepareTurnAdmission({
        sessionId: 'sess_int',
        turnId: 'turn_rollback',
        provenance: { source: 'api' },
        hasPendingPlan: async () => false,
        hasPriorityMailboxWork: async () => true,
      });
      expect(rolledBack?.status).toBe('ready');
      if (rolledBack?.status === 'ready') await rolledBack.rollback();
      expect((await integration.store.getById(created.goalId))?.kickoffState).toBe('deferred');

      // Real Turn 1 admission ignores hasPriorityMailboxWork, binds as 'main',
      // and transitions kickoffState 'deferred' -> 'consumed' without bumping updatedAt.
      const prepared = await integration.prepareTurnAdmission({
        sessionId: 'sess_int',
        turnId: 'turn_1',
        provenance: { source: 'api' },
        hasPendingPlan: async () => false,
        hasPriorityMailboxWork: async () => true,
      });
      expect(prepared?.status).toBe('ready');
      if (prepared?.status !== 'ready') return;
      await prepared.commit();
      expect(integration.getTurnBinding('turn_1')).toMatchObject({
        goalId: created.goalId,
        admittedGoalUpdatedAt: created.updatedAt,
        turnId: 'turn_1',
      });
      expect((await integration.store.getById(created.goalId))?.kickoffState).toBe('consumed');
      expect((await integration.store.getById(created.goalId))?.updatedAt).toBe(created.updatedAt);

      // Turn 1 accepts update_goal completion proposal and charges turnsUsed = 1.
      const tools = await integration.runtimeToolsFor(false, 'sess_int');
      const updateTool = tools.find((tool) => tool.def.name === 'update_goal');
      expect(updateTool).toBeDefined();
      const proposalResult = await updateTool!.impl.execute(
        { sessionId: 'sess_int', turnId: 'turn_1', toolCallId: 'call_1' },
        { mode: 'status', status: 'complete', summary: 'Done in Turn 1' },
      );
      expect(proposalResult.isError).not.toBe(true);
      expect(proposalResult.content[0]).toMatchObject({ type: 'text' });

      // With turnBudget: 1, settlement charges turnsUsed = 1 and stops after Turn 1.
      const decision = await integration.settleInjectedTurn({
        sessionId: 'sess_int',
        turnId: 'turn_1',
        status: 'completed',
        tokens: 250,
        retracted: false,
      });
      expect(decision).toMatchObject({ action: 'budget_limited', reason: 'budget_limited(main_turn)' });
      expect(await integration.store.getById(created.goalId)).toMatchObject({
        turnsUsed: 1,
        tokensUsed: 250,
        status: 'budget_limited',
        statusReason: 'budget_limited(main_turn)',
        kickoffState: 'consumed',
      });
    });
  });
});
