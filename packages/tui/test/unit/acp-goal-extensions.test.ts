import * as acp from '@agentclientprotocol/sdk';
import type { GlobalThreadGoal } from '@mavis/shared/global-events';
import { describe, expect, it, vi } from 'vitest';

import { createSessionPermissionModeRegistry } from '@mavis/local-runtime-v2';
import {
  SessionActivityItemKind,
  SessionActivityState,
  type GetSessionActivityResp,
} from '@mavis/local-runtime-v2/cli-service';

import { createTuiAcpAgent } from '../../src/acp/agent.js';
import * as promptContent from '../../src/acp/prompt-content.js';
import { TuiAcpPromptContinuation } from '../../src/acp/prompt-continuation.js';
import type { TuiAcpRuntime } from '../../src/acp/runtime.js';
import { settleTuiAcpSession } from '../../src/acp/session-settle.js';
import { TuiFailure } from '../../src/failure.js';
import type { TuiStreamEvent } from '../../src/runtime/stream-events.js';
import type { TuiRuntimeEvent } from '../../src/types/runtime-events.js';

function makeGoal(overrides: Partial<GlobalThreadGoal> = {}): GlobalThreadGoal {
  return {
    goalId: 'goal-1',
    sessionId: 'session-1',
    objective: 'Ship extended Goal ACP',
    status: 'active',
    statusReason: null,
    createdAt: 1000,
    updatedAt: 1000,
    tokensUsed: 0,
    turnsUsed: 0,
    timeUsedSeconds: 0,
    tokenBudget: null,
    turnBudget: null,
    timeBudgetSeconds: null,
    verifyCommand: null,
    verifyTimeoutSeconds: null,
    verificationMode: null,
    hasKickoffAttachments: false,
    executionWait: null,
    ...overrides,
  };
}

function createHarness(
  options: {
    readonly goalEnabled?: boolean;
    readonly initialGoal?: GlobalThreadGoal;
    readonly getSessionActivity?: (sessionId: string) => Promise<GetSessionActivityResp>;
    readonly sendMessage?: (
      req: {
        id: string;
        turnId?: string;
        content: string;
      },
      signal?: AbortSignal,
    ) => AsyncGenerator<TuiStreamEvent>;
    readonly watchSessionTurn?: (
      sessionId: string,
      turnId: string,
      signal: AbortSignal,
    ) => AsyncGenerator<TuiStreamEvent>;
  } = {},
) {
  let currentGoal: GlobalThreadGoal | undefined = options.initialGoal;
  const registry = createSessionPermissionModeRegistry();
  const abortSession = vi.fn(async () => true);
  const createGoal = vi.fn(async (input: Parameters<TuiAcpRuntime['createGoal']>[0]) => {
    currentGoal = makeGoal({
      sessionId: input.sessionId,
      objective: input.objective,
      tokenBudget: input.tokenBudget ?? null,
      turnBudget: input.turnBudget ?? null,
      timeBudgetSeconds: input.timeBudgetSeconds ?? null,
      verifyCommand: input.verifyCommand ?? null,
      verifyTimeoutSeconds: input.verifyTimeoutSeconds ?? null,
      verificationMode: input.verificationMode ?? null,
    });
    return currentGoal;
  });
  const getGoal = vi.fn(async () => currentGoal);
  const patchGoal = vi.fn(
    async (_sessionId: string, patch: Parameters<TuiAcpRuntime['patchGoal']>[1]) => {
      if (!currentGoal) throw new Error('Goal not found');
      currentGoal = {
        ...currentGoal,
        ...patch,
        ...(patch.status === 'paused' ? { statusReason: 'paused(user_requested)' as const } : {}),
        updatedAt: currentGoal.updatedAt + 1,
      };
      return currentGoal;
    },
  );
  const clearGoal = vi.fn(async () => {
    const had = currentGoal !== undefined;
    currentGoal = undefined;
    return had;
  });
  const recoverGoalOnSessionAttach = vi.fn(async (_sessionId: string) => undefined);
  const sendMessage = vi.fn(
    options.sendMessage ??
      (async function* (req: { id: string; turnId?: string }) {
        registry.lock(req.id);
        yield { type: 'delta', content: 'turn 1 reply' } as const;
        yield { type: 'session-status', status: 'finished', turnId: req.turnId } as const;
        yield { type: 'done' } as const;
      }),
  );
  const watchSessionTurn = vi.fn(
    options.watchSessionTurn ??
      (async function* () {
        yield { type: 'session-status', status: 'finished' } as const;
        yield { type: 'done' } as const;
      }),
  );

  const runtime = {
    newSessionId: vi.fn(() => 'session-1'),
    createSession: vi.fn(
      async ({ workspaceDir, sessionId }: { workspaceDir: string; sessionId?: string }) => ({
        sessionId: sessionId ?? 'session-1',
        workspaceDir,
      }),
    ),
    getSession: vi.fn(async (sessionId: string) => ({
      sessionId,
      workspaceDir: '/workspace',
    })),
    deleteSession: vi.fn(async () => undefined),
    listSessionPage: vi.fn(async () => ({ sessions: [], hasMore: false })),
    listMessagePage: vi.fn(async () => ({ messages: [], hasMore: false })),
    configureSessionMcpServers: vi.fn(async () => undefined),
    clearSessionMcpServers: vi.fn(async () => undefined),
    getAccountStatus: vi.fn(async () => ({ status: 'ready' as const, warnings: [] })),
    getPermissionMode: vi.fn(async () => 'default' as const),
    setPermissionMode: vi.fn(async (mode: 'default' | 'auto' | 'bypassPermissions') => mode),
    bindSessionPermissionMode: vi.fn(
      async (
        sessionId: string,
        mode: 'default' | 'auto' | 'bypassPermissions',
        origin:
          | 'new-explicit'
          | 'new-default'
          | 'load-explicit'
          | 'load-default'
          | 'set-config'
          | 'inherited',
      ) => registry.bind(sessionId, mode, origin),
    ),
    setSessionPermissionMode: vi.fn(
      async (sessionId: string, mode: 'default' | 'auto' | 'bypassPermissions') =>
        registry.set(sessionId, mode),
    ),
    getSessionPermissionMode: vi.fn(async (sessionId: string) => registry.get(sessionId)?.mode),
    listModels: vi.fn(async () => []),
    selectModel: vi.fn(async () => true),
    selectSessionModel: vi.fn(async () => true),
    listSkills: vi.fn(async () => ({})),
    listMcpServers: vi.fn(async () => []),
    getSessionUsage: vi.fn(async () => ({})),
    getContextSnapshot: vi.fn(async () => ({ status: 'empty' as const })),
    requestCompaction: vi.fn(async () => ({ success: true })),
    getPlanModeCapabilities: vi.fn(async () => ({ entryEnabled: true })),
    getPendingQuestionnaire: vi.fn(async () => undefined),
    getLatestPlanReview: vi.fn(async () => undefined),
    listPendingPermissions: vi.fn(async () => []),
    replyPermission: vi.fn(async () => true),
    replyQuestionnaire: vi.fn(async () => true),
    dismissQuestionnaire: vi.fn(async () => true),
    listQueuedMessages: vi.fn(async () => []),
    enqueueMessage: vi.fn(async () => ({ queued: true })),
    updateQueuedMessageContent: vi.fn(async () => undefined),
    deleteQueuedMessage: vi.fn(async () => undefined),
    steerQueuedMessage: vi.fn(async () => undefined),
    steer: vi.fn(async () => ({ turnId: 'turn-1', mode: 'steered' as const })),
    isGoalEnabled: vi.fn(() => options.goalEnabled ?? true),
    getGoal,
    createGoal,
    patchGoal,
    clearGoal,
    recoverGoalOnSessionAttach,
    getDelegationSnapshot: vi.fn(async () => ({
      schemaVersion: 1 as const,
      rootSessionId: 'session-1',
      members: [],
    })),
    stopDelegation: vi.fn(async () => undefined),
    getSessionForkOptions: vi.fn(async () => ({
      canFork: false,
      worktreeVisible: false,
      worktreeEligible: false,
    })),
    forkSession: vi.fn(async () => ({
      session: { sessionId: 'session-fork', workspaceDir: '/workspace' },
    })),
    sendMessage,
    abortSession,
    watchEvents: vi.fn((signal: AbortSignal) =>
      // eslint-disable-next-line require-yield
      (async function* (): AsyncGenerator<TuiRuntimeEvent> {
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
      })(),
    ),
    watchSessionTurn,
    ...(options.getSessionActivity
      ? { getSessionActivity: vi.fn(options.getSessionActivity) }
      : {}),
  };

  return {
    runtime: runtime as unknown as TuiAcpRuntime,
    createGoal,
    getGoal,
    patchGoal,
    clearGoal,
    recoverGoalOnSessionAttach,
    sendMessage,
    abortSession,
    currentGoal: () => currentGoal,
  };
}

describe('ACP extended Session Goal capabilities & RPCs', () => {
  it('advertises minimax-code/goalCapabilities when Goal is enabled and omits it when disabled', async () => {
    const enabledHarness = createHarness({ goalEnabled: true });
    const enabledAgent = createTuiAcpAgent({ runtime: enabledHarness.runtime, version: '1.0.0' });
    await acp.client({ name: 'test' }).connectWith(enabledAgent, async (connection) => {
      const init = await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      expect(init._meta?.['minimax-code/goalCapabilities']).toEqual({
        version: 1,
        perGoalLimits: ['tokenBudget', 'turnBudget', 'timeBudgetSeconds'],
        verifyCommand: true,
        verificationModes: ['none', 'evaluator', 'subagent'],
        promptMetaKeys: ['minimax-code/goal', 'ncode/goal'],
        deferKickoff: true,
        pauseOnRestart: true,
        cancelPausesGoal: true,
      });
    });

    const disabledHarness = createHarness({ goalEnabled: false });
    const disabledAgent = createTuiAcpAgent({ runtime: disabledHarness.runtime, version: '1.0.0' });
    await acp.client({ name: 'test' }).connectWith(disabledAgent, async (connection) => {
      const init = await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      expect(init._meta).not.toHaveProperty('minimax-code/goalCapabilities');
    });
  });

  it('validates extended create/patch params with -32602 and forwards all fields including deferKickoff', async () => {
    const harness = createHarness();
    const agent = createTuiAcpAgent({ runtime: harness.runtime, version: '1.0.0' });

    await acp.client({ name: 'test' }).connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      const sessionId = created.sessionId;

      const expectInvalid = async (method: string, params: Record<string, unknown>) => {
        await expect(connection.request(method, params)).rejects.toMatchObject({ code: -32602 });
      };

      await expectInvalid('mcode/session/goal/create', {
        sessionId,
        objective: 'bad tokenBudget',
        tokenBudget: 1.5,
      });
      await expectInvalid('mcode/session/goal/create', {
        sessionId,
        objective: 'bad turnBudget',
        turnBudget: 0,
      });
      await expectInvalid('mcode/session/goal/create', {
        sessionId,
        objective: 'bad timeBudgetSeconds',
        timeBudgetSeconds: -5,
      });
      await expectInvalid('mcode/session/goal/create', {
        sessionId,
        objective: 'bad verifyTimeoutSeconds',
        verifyTimeoutSeconds: 2.2,
      });
      await expectInvalid('mcode/session/goal/create', {
        sessionId,
        objective: 'empty verifyCommand',
        verifyCommand: '   ',
      });
      await expectInvalid('mcode/session/goal/create', {
        sessionId,
        objective: 'bad verificationMode',
        verificationMode: 'magic',
      });
      await expectInvalid('mcode/session/goal/create', {
        sessionId,
        objective: 'unsafe int tokenBudget',
        tokenBudget: 1e20,
      });
      await expectInvalid('mcode/session/goal/create', {
        sessionId,
        objective: 'bad deferKickoff',
        deferKickoff: 'yes',
      });
      await expectInvalid('mcode/session/goal/patch', { sessionId });

      const result = await connection.request<{ goal: GlobalThreadGoal }, Record<string, unknown>>(
        'mcode/session/goal/create',
        {
          sessionId,
          objective: '  Ship billing idempotency  ',
          tokenBudget: 500_000,
          turnBudget: 50,
          timeBudgetSeconds: 7200,
          verifyCommand: '  pnpm test:billing  ',
          verifyTimeoutSeconds: 180,
          verificationMode: 'subagent',
          deferKickoff: true,
        },
      );

      expect(harness.createGoal).toHaveBeenCalledWith({
        sessionId,
        objective: 'Ship billing idempotency',
        tokenBudget: 500_000,
        turnBudget: 50,
        timeBudgetSeconds: 7200,
        verifyCommand: 'pnpm test:billing',
        verifyTimeoutSeconds: 180,
        verificationMode: 'subagent',
        deferKickoff: true,
      });
      expect(result.goal).toMatchObject({
        turnBudget: 50,
        timeBudgetSeconds: 7200,
        verifyCommand: 'pnpm test:billing',
        verifyTimeoutSeconds: 180,
        verificationMode: 'subagent',
      });

      await connection.request('mcode/session/goal/patch', {
        sessionId,
        turnBudget: 100,
        timeBudgetSeconds: null,
        verifyCommand: null,
        verifyTimeoutSeconds: null,
        verificationMode: 'none',
      });
      expect(harness.patchGoal).toHaveBeenCalledWith(sessionId, {
        turnBudget: 100,
        timeBudgetSeconds: null,
        verifyCommand: null,
        verifyTimeoutSeconds: null,
        verificationMode: 'none',
      });

      await connection.request('mcode/session/goal/patch', {
        sessionId,
        status: 'usage_limited',
      });
      expect(harness.patchGoal).toHaveBeenLastCalledWith(sessionId, {
        status: 'usage_limited',
      });

      harness.patchGoal.mockRejectedValueOnce(
        Object.assign(new Error('Goal budget must exceed usage.'), {
          status: 409,
          code: 'GOAL_BUDGET_EXHAUSTED',
        }),
      );
      await expect(
        connection.request('mcode/session/goal/patch', { sessionId, turnBudget: 1 }),
      ).rejects.toMatchObject({
        message: expect.stringContaining('Goal budget must exceed usage.'),
        data: { code: 'GOAL_BUDGET_EXHAUSTED', status: 409 },
      });
    });
  });

  it('launches one-shot Goals via session/prompt _meta and validates alias conflicts and existing Goals', async () => {
    const harness = createHarness();
    const agent = createTuiAcpAgent({
      runtime: harness.runtime,
      version: '1.0.0',
      createTurnId: () => 'turn-1',
    });

    await acp.client({ name: 'test' }).connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      const sessionId = created.sessionId;

      // Conflicting alias keys -> -32602 without creating a goal or starting a turn.
      await expect(
        connection.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: 'text', text: 'do work' }],
          _meta: {
            'minimax-code/goal': { turnBudget: 10 },
            'ncode/goal': { turnBudget: 20 },
          },
        }),
      ).rejects.toMatchObject({ code: -32602 });
      expect(harness.createGoal).not.toHaveBeenCalled();
      expect(harness.sendMessage).not.toHaveBeenCalled();

      // Empty prompt text with omitted objective -> -32602.
      await expect(
        connection.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: 'text', text: '   ' }],
          _meta: { 'minimax-code/goal': { turnBudget: 10 } },
        }),
      ).rejects.toMatchObject({ code: -32602 });

      // Matching alias + primary succeeds and defaults objective from prompt text with deferKickoff: true.
      const response = await connection.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: 'Audit all HTTP clients for timeouts.' }],
        _meta: {
          'minimax-code/goal': {
            turnBudget: 50,
            timeBudgetSeconds: 7200,
            verifyCommand: 'pnpm test:integration',
            verifyTimeoutSeconds: 300,
            verificationMode: 'subagent',
          },
          'ncode/goal': {
            turnBudget: 50,
            timeBudgetSeconds: 7200,
            verifyCommand: 'pnpm test:integration',
            verifyTimeoutSeconds: 300,
            verificationMode: 'subagent',
          },
        },
      });
      expect(response.stopReason).toBe('end_turn');
      expect(harness.createGoal).toHaveBeenCalledWith({
        sessionId,
        objective: 'Audit all HTTP clients for timeouts.',
        turnBudget: 50,
        timeBudgetSeconds: 7200,
        verifyCommand: 'pnpm test:integration',
        verifyTimeoutSeconds: 300,
        verificationMode: 'subagent',
        deferKickoff: true,
      });
      expect(harness.sendMessage).toHaveBeenCalledTimes(1);

      // Refuses cleanly when an unfinished Goal already exists without starting a turn.
      harness.createGoal.mockRejectedValueOnce(
        Object.assign(new Error('Unfinished thread goal already exists (goalId=goal-1).'), {
          status: 409,
          code: 'GOAL_ALREADY_EXISTS',
        }),
      );
      await expect(
        connection.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: 'text', text: 'overwrite goal' }],
          _meta: { 'ncode/goal': { turnBudget: 10 } },
        }),
      ).rejects.toMatchObject({
        message: expect.stringContaining('Unfinished thread goal already exists'),
        data: { code: 'GOAL_ALREADY_EXISTS', status: 409 },
      });
      expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    });
  });

  it('rejects session/prompt Goal metadata when Goal support is disabled', async () => {
    const harness = createHarness({ goalEnabled: false });
    const agent = createTuiAcpAgent({ runtime: harness.runtime, version: '1.0.0' });

    await acp.client({ name: 'test' }).connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      await expect(
        connection.request(acp.methods.agent.session.prompt, {
          sessionId: created.sessionId,
          prompt: [{ type: 'text', text: 'goal when disabled' }],
          _meta: { 'minimax-code/goal': { turnBudget: 5 } },
        }),
      ).rejects.toMatchObject({ code: -32602 });
      expect(harness.createGoal).not.toHaveBeenCalled();
      expect(harness.sendMessage).not.toHaveBeenCalled();
    });
  });

  it('does not expire settleTuiAcpSession past 10 minutes while ThreadGoal is active, and ends once it leaves', async () => {
    let clock = 0;
    let poll = 0;
    const continuation = new TuiAcpPromptContinuation('session-1', 'turn-1');
    const getSessionActivity = vi.fn(async (): Promise<GetSessionActivityResp> => {
      poll += 1;
      if (poll <= 3) {
        // Jump far beyond the 10-minute default settle deadline.
        clock = poll * 600_000;
        return {
          state: SessionActivityState.Running,
          items: [
            {
              kind: SessionActivityItemKind.ThreadGoal,
              sessionId: 'session-1',
              refId: 'goal-1',
              status: 'active',
            },
          ],
        };
      }
      return { state: SessionActivityState.Idle, items: [] };
    });

    const outcome = await settleTuiAcpSession({
      runtime: {
        getSessionActivity,
        watchSessionTurn: vi.fn(async function* () {
          yield { type: 'done' } as const;
        }),
        abortSession: vi.fn(async () => ({ success: true })),
      },
      sessionId: 'session-1',
      followedTurnIds: ['turn-1'],
      continuation,
      signal: new AbortController().signal,
      settle: { maxWaitMs: 600_000, pollMs: 1 },
      now: () => clock,
      onSessionEvent: () => undefined,
      onFollowTurn: () => undefined,
    });

    expect(outcome).toBe('end_turn');
    expect(poll).toBe(4);
    expect(clock).toBe(1_800_000);
  });

  it('still expires settleTuiAcpSession at maxWaitMs for non-goal background waits', async () => {
    let clock = 0;
    const continuation = new TuiAcpPromptContinuation('session-1', 'turn-1');
    const getSessionActivity = vi.fn(async (): Promise<GetSessionActivityResp> => {
      clock += 600_001;
      return {
        state: SessionActivityState.Running,
        items: [
          {
            kind: SessionActivityItemKind.BackgroundTask,
            sessionId: 'session-1',
            refId: 'bg-1',
            status: 'running',
          },
        ],
      };
    });

    const outcome = await settleTuiAcpSession({
      runtime: {
        getSessionActivity,
        watchSessionTurn: vi.fn(async function* () {
          yield { type: 'done' } as const;
        }),
        abortSession: vi.fn(async () => ({ success: true })),
      },
      sessionId: 'session-1',
      followedTurnIds: ['turn-1'],
      continuation,
      signal: new AbortController().signal,
      settle: { maxWaitMs: 600_000, pollMs: 1 },
      now: () => clock,
      onSessionEvent: () => undefined,
      onFollowTurn: () => undefined,
    });

    expect(outcome).toBe('end_turn');
    expect(getSessionActivity).toHaveBeenCalledTimes(1);
  });

  it('pauses an active Goal on session/cancel both mid-turn and during verification settle', async () => {
    // 1. Mid-turn cancel
    let turnStarted!: () => void;
    const midTurnStarted = new Promise<void>((resolve) => {
      turnStarted = resolve;
    });
    const midTurnHarness = createHarness({
      initialGoal: makeGoal(),
      async *sendMessage(req, signal) {
        turnStarted();
        yield { type: 'session-status', status: 'running', turnId: req.turnId } as const;
        await new Promise<void>((resolve) => {
          if (!signal || signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        yield { type: 'session-status', status: 'aborted', turnId: req.turnId } as const;
      },
    });
    const midTurnAgent = createTuiAcpAgent({
      runtime: midTurnHarness.runtime,
      version: '1.0.0',
      createTurnId: () => 'turn-1',
    });
    await acp.client({ name: 'test' }).connectWith(midTurnAgent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      const promptPromise = connection.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'cancel mid turn' }],
      });
      await midTurnStarted;
      await connection.notify(acp.methods.agent.session.cancel, {
        sessionId: created.sessionId,
      });
      const response = await promptPromise;
      expect(response.stopReason).toBe('cancelled');
      expect(midTurnHarness.patchGoal).toHaveBeenCalledWith(created.sessionId, {
        status: 'paused',
      });
      expect(midTurnHarness.currentGoal()?.status).toBe('paused');
    });

    // 2. Mid-verification settle cancel (Turn 1 already finished, no turn active)
    let verifyStarted!: () => void;
    const verifySettling = new Promise<void>((resolve) => {
      verifyStarted = resolve;
    });
    const verifyHarness = createHarness({
      initialGoal: makeGoal({
        executionWait: { reason: 'verification', sinceMs: 1000 },
      }),
      getSessionActivity: async () => {
        verifyStarted();
        return {
          state: SessionActivityState.Running,
          items: [
            {
              kind: SessionActivityItemKind.ThreadGoal,
              sessionId: 'session-1',
              refId: 'goal-1',
              status: 'active',
            },
          ],
        };
      },
    });
    const verifyAgent = createTuiAcpAgent({
      runtime: verifyHarness.runtime,
      version: '1.0.0',
      createTurnId: () => 'turn-2',
      settle: { maxWaitMs: 60_000, pollMs: 25 },
    });
    await acp.client({ name: 'test' }).connectWith(verifyAgent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      const promptPromise = connection.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'cancel during verification' }],
      });
      await verifySettling;
      await connection.notify(acp.methods.agent.session.cancel, {
        sessionId: created.sessionId,
      });
      const response = await promptPromise;
      expect(response.stopReason).toBe('cancelled');
      expect(verifyHarness.patchGoal).toHaveBeenCalledWith(created.sessionId, {
        status: 'paused',
      });
      expect(verifyHarness.currentGoal()?.status).toBe('paused');
    });
  });

  it('pauses a detached active Goal on session/cancel with no open session/prompt', async () => {
    const harness = createHarness({ initialGoal: makeGoal() });
    const agent = createTuiAcpAgent({ runtime: harness.runtime, version: '1.0.0' });
    await acp.client({ name: 'test' }).connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      // Materialize runtime session so active.pending is cleared.
      await connection.request('mcode/session/goal/patch', {
        sessionId: created.sessionId,
        status: 'active',
      });
      harness.patchGoal.mockClear();

      await connection.notify(acp.methods.agent.session.cancel, {
        sessionId: created.sessionId,
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(harness.patchGoal).toHaveBeenCalledWith(created.sessionId, {
        status: 'paused',
      });
      expect(harness.currentGoal()?.status).toBe('paused');
    });
  });

  it('returns { cleared: false } on mcode/session/goal/clear when runtime throws GOAL_NOT_FOUND', async () => {
    const harness = createHarness();
    const agent = createTuiAcpAgent({ runtime: harness.runtime, version: '1.0.0' });
    await acp.client({ name: 'test' }).connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      await connection.request('mcode/session/goal/create', {
        sessionId: created.sessionId,
        objective: 'Create session first',
      });
      harness.clearGoal.mockRejectedValueOnce(
        Object.assign(new Error('Goal not found'), {
          status: 404,
          code: 'GOAL_NOT_FOUND',
        }),
      );
      const res = await connection.request<{ cleared: boolean }, Record<string, unknown>>(
        'mcode/session/goal/clear',
        { sessionId: created.sessionId },
      );
      expect(res).toEqual({ cleared: false });
    });
  });

  it('validates turnId before creating one-shot Goal and rolls back on attachment or busy failure', async () => {
    // 1. Invalid turnId never calls createGoal.
    const invalidTurnHarness = createHarness();
    const invalidTurnAgent = createTuiAcpAgent({
      runtime: invalidTurnHarness.runtime,
      version: '1.0.0',
    });
    await acp.client({ name: 'test' }).connectWith(invalidTurnAgent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      await expect(
        connection.request(acp.methods.agent.session.prompt, {
          sessionId: created.sessionId,
          prompt: [{ type: 'text', text: 'bad turn id' }],
          _meta: {
            'minimax-code/turnId': 'not-a-uuid',
            'minimax-code/goal': { turnBudget: 3 },
          },
        }),
      ).rejects.toMatchObject({ code: -32602 });
      expect(invalidTurnHarness.createGoal).not.toHaveBeenCalled();
    });

    // 2. Attachment write failure rolls back created Goal.
    const writeSpy = vi
      .spyOn(promptContent, 'writeTuiAcpPromptAttachments')
      .mockRejectedValueOnce(new Error('ENOSPC: disk full'));
    const attachHarness = createHarness();
    const attachAgent = createTuiAcpAgent({
      runtime: attachHarness.runtime,
      version: '1.0.0',
    });
    try {
      await acp.client({ name: 'test' }).connectWith(attachAgent, async (connection) => {
        await connection.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        const created = await connection.request(acp.methods.agent.session.new, {
          cwd: '/workspace',
          mcpServers: [],
        });
        await expect(
          connection.request(acp.methods.agent.session.prompt, {
            sessionId: created.sessionId,
            prompt: [{ type: 'text', text: 'with failing attachment write' }],
            _meta: { 'minimax-code/goal': { turnBudget: 3 } },
          }),
        ).rejects.toBeDefined();
        expect(attachHarness.createGoal).toHaveBeenCalledTimes(1);
        expect(attachHarness.clearGoal).toHaveBeenCalledWith(created.sessionId);
      });
    } finally {
      writeSpy.mockRestore();
    }

    // 3. Turn 1 admission failure (local_session_busy) rolls back created Goal.
    const busyHarness = createHarness({
      async *sendMessage() {
        yield* [];
        throw new TuiFailure('runtime', 'Session already has an active Turn.', {
          code: 'local_session_busy',
          retryable: false,
        });
      },
    });
    const busyAgent = createTuiAcpAgent({
      runtime: busyHarness.runtime,
      version: '1.0.0',
      promptAdmission: { maxWaitMs: 10, pollIntervalMs: 5, maxPollIntervalMs: 5 },
    });
    await acp.client({ name: 'test' }).connectWith(busyAgent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      await expect(
        connection.request(acp.methods.agent.session.prompt, {
          sessionId: created.sessionId,
          prompt: [{ type: 'text', text: 'busy turn 1' }],
          _meta: { 'minimax-code/goal': { turnBudget: 3 } },
        }),
      ).rejects.toBeDefined();
      expect(busyHarness.createGoal).toHaveBeenCalledTimes(1);
      expect(busyHarness.clearGoal).toHaveBeenCalledWith(created.sessionId);
    });
  });

  it('calls recoverGoalOnSessionAttach on session/load and session/resume only when Goal is enabled', async () => {
    const enabledHarness = createHarness({ goalEnabled: true });
    const enabledAgent = createTuiAcpAgent({ runtime: enabledHarness.runtime, version: '1.0.0' });
    await acp.client({ name: 'test' }).connectWith(enabledAgent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      await connection.request(acp.methods.agent.session.load, {
        sessionId: 'session-load-1',
        cwd: '/workspace',
        mcpServers: [],
      });
      await connection.request(acp.methods.agent.session.resume, {
        sessionId: 'session-resume-1',
        cwd: '/workspace',
        mcpServers: [],
      });
    });
    expect(enabledHarness.recoverGoalOnSessionAttach).toHaveBeenNthCalledWith(1, 'session-load-1');
    expect(enabledHarness.recoverGoalOnSessionAttach).toHaveBeenNthCalledWith(
      2,
      'session-resume-1',
    );

    const disabledHarness = createHarness({ goalEnabled: false });
    const disabledAgent = createTuiAcpAgent({ runtime: disabledHarness.runtime, version: '1.0.0' });
    await acp.client({ name: 'test' }).connectWith(disabledAgent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      await connection.request(acp.methods.agent.session.load, {
        sessionId: 'session-load-disabled',
        cwd: '/workspace',
        mcpServers: [],
      });
      await connection.request(acp.methods.agent.session.resume, {
        sessionId: 'session-resume-disabled',
        cwd: '/workspace',
        mcpServers: [],
      });
    });
    expect(disabledHarness.recoverGoalOnSessionAttach).not.toHaveBeenCalled();
  });
});
