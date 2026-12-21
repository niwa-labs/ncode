import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import {
  digestThreadGoalObjective,
  type GoalCommandCheck,
  type LastVerificationV1,
  type TranscriptWindowReader,
  type VerificationAttempt,
  type VerifierPort,
} from '@mavis/goal';

import { closeLocalRuntimeDb } from '../../../src/persistence/db.js';
import {
  collapseGoalCommandCarriageReturns,
  createLocalGoalCommandVerifier,
  formatGoalCommandExcerpt,
  GOAL_COMMAND_EXCERPT_MAX_BYTES,
  type GoalCommandVerifier,
} from '../../../src/thread-goal/command-verifier.js';
import { SqliteThreadGoalStore } from '../../../src/thread-goal/store.js';
import { ThreadGoalVerificationSettlement } from '../../../src/thread-goal/verification-settlement.js';
import { goal, makeStore } from './host-integration-testkit.js';
import type { ThreadGoalVerificationSettlementContext } from '../../../src/thread-goal/verification-context.js';

async function withTmpDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'ncode-goal-cmd-verify-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('command-verifier helpers', () => {
  it('collapses carriage-return progress frames without blanking trailing CR lines', () => {
    expect(collapseGoalCommandCarriageReturns('10%\r50%\r100%\ndone\r\n')).toBe('100%\ndone\n');
    expect(collapseGoalCommandCarriageReturns('keep me\r')).toBe('keep me');
  });

  it('keeps short output intact and truncates long output with 1/3 head + 2/3 tail', () => {
    const short = formatGoalCommandExcerpt('hello world');
    expect(short).toEqual({ excerpt: 'hello world', truncated: false });

    const head = 'H'.repeat(3_000);
    const middle = 'M'.repeat(5_000);
    const tail = 'T'.repeat(3_000);
    const result = formatGoalCommandExcerpt(head + middle + tail, 1_200);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.excerpt, 'utf8')).toBeLessThanOrEqual(1_200);
    expect(result.excerpt.startsWith('H')).toBe(true);
    expect(result.excerpt.endsWith('T')).toBe(true);
    expect(result.excerpt).toContain('[truncated]');
  });
});

describe('createLocalGoalCommandVerifier', () => {
  it('runs a passing command in the session cwd', async () => {
    await withTmpDir(async (cwd) => {
      const verifier = createLocalGoalCommandVerifier({
        dataDir: cwd,
        resolveSessionCwd: () => cwd,
      });
      const outcome = await verifier.run({
        sessionId: 'sess_1',
        goalId: 'tg_1',
        turnId: 'turn_1',
        command: 'echo ok-from-verify',
        timeoutSeconds: 10,
        signal: new AbortController().signal,
      });
      expect(outcome.kind).toBe('passed');
      expect(outcome.kind === 'passed' && outcome.commandCheck).toMatchObject({
        command: 'echo ok-from-verify',
        exitCode: 0,
        timedOut: false,
        passed: true,
      });
      expect(outcome.kind === 'passed' && outcome.commandCheck.outputExcerpt).toContain(
        'ok-from-verify',
      );
    });
  });

  it('captures excerpt and spills full output when failing command output exceeds 4 KB', async () => {
    await withTmpDir(async (cwd) => {
      const spilled: string[] = [];
      const verifier = createLocalGoalCommandVerifier({
        dataDir: cwd,
        resolveSessionCwd: () => cwd,
        spillOutput: async (payload) => {
          spilled.push(payload);
          return 'cas://sha256/deadbeef';
        },
      });
      const outcome = await verifier.run({
        sessionId: 'sess_1',
        goalId: 'tg_1',
        turnId: 'turn_1',
        command: `node -e "console.log('X'.repeat(6000)); process.exit(1)"`,
        timeoutSeconds: 10,
        signal: new AbortController().signal,
      });
      expect(outcome.kind).toBe('failed');
      if (outcome.kind !== 'failed') return;
      expect(outcome.commandCheck.exitCode).toBe(1);
      expect(outcome.commandCheck.passed).toBe(false);
      expect(outcome.commandCheck.fullOutputRef).toBe('cas://sha256/deadbeef');
      expect(Buffer.byteLength(outcome.commandCheck.outputExcerpt ?? '', 'utf8')).toBeLessThanOrEqual(
        GOAL_COMMAND_EXCERPT_MAX_BYTES,
      );
      expect(spilled[0]?.length).toBeGreaterThanOrEqual(6_000);
    });
  });

  it('classifies exit 127 as runtime_error', async () => {
    await withTmpDir(async (cwd) => {
      const verifier = createLocalGoalCommandVerifier({
        dataDir: cwd,
        resolveSessionCwd: () => cwd,
      });
      const outcome = await verifier.run({
        sessionId: 'sess_1',
        goalId: 'tg_1',
        turnId: 'turn_1',
        command: 'exit 127',
        timeoutSeconds: 10,
        signal: new AbortController().signal,
      });
      expect(outcome.kind).toBe('runtime_error');
      if (outcome.kind !== 'runtime_error') return;
      expect(outcome.commandCheck.exitCode).toBe(127);
      expect(outcome.commandCheck.passed).toBe(false);
    });
  });

  it('terminates timed-out commands and reports timedOut=true', async () => {
    await withTmpDir(async (cwd) => {
      const verifier = createLocalGoalCommandVerifier({
        dataDir: cwd,
        resolveSessionCwd: () => cwd,
      });
      const outcome = await verifier.run({
        sessionId: 'sess_1',
        goalId: 'tg_1',
        turnId: 'turn_1',
        command: 'sleep 10',
        timeoutSeconds: 1,
        signal: new AbortController().signal,
      });
      expect(outcome.kind).toBe('timeout');
      if (outcome.kind !== 'timeout') return;
      expect(outcome.commandCheck.timedOut).toBe(true);
      expect(outcome.commandCheck.exitCode).toBeNull();
      expect(outcome.commandCheck.passed).toBe(false);
    });
  });

  it('uses sandboxOperationsFactory when provided', async () => {
    const exec = vi.fn(async (_cmd: string, _cwd: string, options: { onData: (d: Buffer) => void }) => {
      options.onData(Buffer.from('sandboxed ok'));
      return { exitCode: 0 };
    });
    const create = vi.fn(() => ({ exec }));
    const verifier = createLocalGoalCommandVerifier({
      dataDir: '/tmp/unused',
      resolveSessionCwd: () => '/tmp/workspace',
      sandboxOperationsFactory: { create },
    });
    const outcome = await verifier.run({
      sessionId: 'sess_sbx',
      goalId: 'tg_sbx',
      turnId: 'turn_sbx',
      command: 'pnpm test',
      timeoutSeconds: 30,
      signal: new AbortController().signal,
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceRoot: '/tmp/workspace',
        identity: expect.objectContaining({ sessionId: 'sess_sbx', turnId: 'turn_sbx' }),
      }),
    );
    expect(exec).toHaveBeenCalledOnce();
    expect(outcome.kind).toBe('passed');
  });

  it('classifies sandboxed onProcessEvent timeout + ShellTimeoutError as timeout before local timer fires', async () => {
    const exec = vi.fn(
      async (
        _cmd: string,
        _cwd: string,
        options: {
          onData: (d: Buffer) => void;
          onProcessEvent?: (event: { type: string; processRole: string }) => void;
        },
      ) => {
        options.onProcessEvent?.({ type: 'timeout', processRole: 'shell' });
        const err = new Error('timeout:60');
        err.name = 'ShellTimeoutError';
        throw err;
      },
    );
    const verifier = createLocalGoalCommandVerifier({
      dataDir: '/tmp/unused',
      resolveSessionCwd: () => '/tmp/workspace',
      sandboxOperationsFactory: { create: () => ({ exec }) },
    });
    const outcome = await verifier.run({
      sessionId: 'sess_sbx_timeout',
      goalId: 'tg_sbx_timeout',
      turnId: 'turn_sbx_timeout',
      command: 'sleep 120',
      timeoutSeconds: 60,
      signal: new AbortController().signal,
    });
    expect(outcome.kind).toBe('timeout');
    if (outcome.kind !== 'timeout') return;
    expect(outcome.commandCheck.timedOut).toBe(true);
    expect(outcome.commandCheck.exitCode).toBeNull();
    expect(outcome.commandCheck.passed).toBe(false);
  });

  it('returns aborted when caller signal is aborted', async () => {
    await withTmpDir(async (cwd) => {
      const controller = new AbortController();
      const verifier = createLocalGoalCommandVerifier({
        dataDir: cwd,
        resolveSessionCwd: () => cwd,
      });
      const promise = verifier.run({
        sessionId: 'sess_1',
        goalId: 'tg_1',
        turnId: 'turn_1',
        command: 'sleep 10',
        timeoutSeconds: 30,
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(new Error('user cancelled')), 100);
      const outcome = await promise;
      expect(outcome.kind).toBe('aborted');
    });
  });
});

describe('two-stage verification settlement', () => {
  function makeSettlementHarness(input: {
    goalOverrides?: Parameters<typeof goal>[0];
    commandVerifier: GoalCommandVerifier;
    llmVerifier?: VerifierPort;
    configVerification?: 'none' | 'evaluator' | 'subagent';
    repeatedNotMetLimit?: number;
  }) {
    let current = goal({
      verifyCommand: 'pnpm test',
      ...input.goalOverrides,
    });
    const recorded: Array<{ result: LastVerificationV1; decision?: unknown }> = [];
    const store = makeStore({
      getById: async (id) => (id === current.goalId ? current : undefined),
      recordVerification: async (rec) => {
        recorded.push({ result: rec.result, decision: rec.decision });
        const notMetStreak =
          rec.result.verdict === 'not_met' ? (current.lastVerification?.notMetStreak ?? 0) + 1 : 0;
        const limit = rec.repeatedNotMetLimit;
        const tripped = rec.result.verdict === 'not_met' && notMetStreak >= limit;
        const decision = tripped
          ? { status: 'paused' as const, statusReason: 'paused(no_progress)' as const }
          : rec.decision;
        current = {
          ...current,
          status: decision?.status ?? current.status,
          statusReason: decision?.statusReason ?? current.statusReason,
          lastVerification: { ...rec.result, notMetStreak },
          updatedAt: current.updatedAt + 1,
        };
        return { status: 'settled' as const, goal: current, decisionEpoch: current.updatedAt };
      },
    });
    const settlement = new ThreadGoalVerificationSettlement({
      store,
      nowMs: () => 1_700_000_000_500,
      configGetter: () => ({
        goal: {
          ...(input.configVerification ? { verification: input.configVerification } : {}),
          ...(input.repeatedNotMetLimit
            ? { verifier: { repeatedNotMetLimit: input.repeatedNotMetLimit } }
            : {}),
        },
      }),
      publishGlobalEvent: vi.fn(),
      reportFailure: vi.fn(),
      formatError: (e) => String(e),
      emitRuntimeEvent: vi.fn(),
      emitStateTransition: vi.fn(),
      enqueueBudgetLimitSummary: async () => false,
    });
    const transcriptReader: TranscriptWindowReader = {
      capture: async () => ({ messages: [], truncated: false }),
    };
    if (input.llmVerifier) settlement.bind(input.llmVerifier, transcriptReader);
    settlement.bindCommandVerifier(input.commandVerifier);

    const objectiveDigest = digestThreadGoalObjective(current.objective);
    const context: ThreadGoalVerificationSettlementContext = {
      input: {
        sessionId: current.sessionId,
        turnId: 'turn_1',
        status: 'completed',
        tokens: 100,
        retracted: false,
        workerModelKey: 'minimax/minimax-m2.5',
      },
      accounting: {
        boundTurn: {
          kind: 'main',
          binding: {
            goalId: current.goalId,
            admittedGoalUpdatedAt: current.updatedAt,
            objectiveDigest,
            turnId: 'turn_1',
          },
        },
      },
      signal: { type: 'completion_proposed', goalId: current.goalId, objectiveDigest },
      goal: current,
    };

    return { settlement, context, recorded, getGoal: () => current };
  }

  it('fast-fails Stage 2 when Stage 1 exits non-zero', async () => {
    const llmDispatch = vi.fn<VerifierPort['dispatch']>();
    const commandCheck: GoalCommandCheck = {
      command: 'pnpm test',
      exitCode: 1,
      timedOut: false,
      durationMs: 250,
      passed: false,
      outputExcerpt: 'FAIL suite',
      fullOutputRef: 'cas://sha256/abc',
    };
    const harness = makeSettlementHarness({
      goalOverrides: { verificationMode: 'subagent' },
      commandVerifier: { run: vi.fn(async () => ({ kind: 'failed' as const, commandCheck })) },
      llmVerifier: { dispatch: llmDispatch },
    });

    await harness.settlement.applyPolicy(harness.context);
    const decision = await harness.settlement.accountAndRecord(harness.context);

    expect(llmDispatch).not.toHaveBeenCalled();
    expect(decision).toBeUndefined();
    expect(harness.getGoal().status).toBe('active');
    expect(harness.getGoal().lastVerification).toMatchObject({
      backend: 'command',
      verdict: 'not_met',
      notMetStreak: 1,
      commandCheck,
    });
  });

  it('settles complete(verifier_met) with backend=command when Stage 1 passes and mode is none', async () => {
    const llmDispatch = vi.fn<VerifierPort['dispatch']>();
    const commandCheck: GoalCommandCheck = {
      command: 'pnpm test',
      exitCode: 0,
      timedOut: false,
      durationMs: 120,
      passed: true,
    };
    const harness = makeSettlementHarness({
      goalOverrides: { verificationMode: 'none' },
      configVerification: 'subagent',
      commandVerifier: { run: vi.fn(async () => ({ kind: 'passed' as const, commandCheck })) },
      llmVerifier: { dispatch: llmDispatch },
    });

    await harness.settlement.applyPolicy(harness.context);
    const decision = await harness.settlement.accountAndRecord(harness.context);

    expect(llmDispatch).not.toHaveBeenCalled();
    expect(decision).toMatchObject({ stage: 7, action: 'settled', reason: 'complete(verifier_met)' });
    expect(harness.getGoal().lastVerification).toMatchObject({
      backend: 'command',
      verdict: 'met',
      commandCheck,
    });
  });

  it('runs Stage 2 with commandCheck evidence when Stage 1 passes and LLM verifier is enabled', async () => {
    let seenAttempt: VerificationAttempt | undefined;
    const commandCheck: GoalCommandCheck = {
      command: 'pnpm test',
      exitCode: 0,
      timedOut: false,
      durationMs: 300,
      passed: true,
    };
    const harness = makeSettlementHarness({
      goalOverrides: { verificationMode: null },
      configVerification: 'evaluator',
      commandVerifier: { run: vi.fn(async () => ({ kind: 'passed' as const, commandCheck })) },
      llmVerifier: {
        dispatch: vi.fn(async (attempt) => {
          seenAttempt = attempt;
          return {
            backend: 'evaluator',
            verdict: { verdict: 'met', reason: 'Looks good.' },
            usage: { tokens: 10, activeSeconds: 1, incomplete: false },
          };
        }),
      },
    });

    await harness.settlement.applyPolicy(harness.context);
    const decision = await harness.settlement.accountAndRecord(harness.context);

    expect(seenAttempt?.commandCheck).toEqual(commandCheck);
    expect(decision).toMatchObject({ stage: 7, action: 'settled', reason: 'complete(verifier_met)' });
    expect(harness.getGoal().lastVerification).toMatchObject({
      backend: 'evaluator',
      verdict: 'met',
      commandCheck,
    });
  });

  it('pauses with paused(verifier_timeout) and paused(verifier_runtime)', async () => {
    const timeoutHarness = makeSettlementHarness({
      goalOverrides: { verificationMode: 'none' },
      commandVerifier: {
        run: vi.fn(async () => ({
          kind: 'timeout' as const,
          commandCheck: { command: 'pnpm test', exitCode: null, timedOut: true, durationMs: 1_000, passed: false },
        })),
      },
    });
    await timeoutHarness.settlement.applyPolicy(timeoutHarness.context);
    const timeoutDecision = await timeoutHarness.settlement.accountAndRecord(timeoutHarness.context);
    expect(timeoutDecision).toMatchObject({ reason: 'paused(verifier_timeout)' });
    expect(timeoutHarness.getGoal().status).toBe('paused');

    const runtimeHarness = makeSettlementHarness({
      goalOverrides: { verificationMode: 'none' },
      commandVerifier: {
        run: vi.fn(async () => ({
          kind: 'runtime_error' as const,
          reason: 'Verification command was not found (exit code 127).',
          commandCheck: { command: 'pnpm test', exitCode: 127, timedOut: false, durationMs: 5, passed: false },
        })),
      },
    });
    await runtimeHarness.settlement.applyPolicy(runtimeHarness.context);
    const runtimeDecision = await runtimeHarness.settlement.accountAndRecord(runtimeHarness.context);
    expect(runtimeDecision).toMatchObject({ reason: 'paused(verifier_runtime)' });
    expect(runtimeHarness.getGoal().status).toBe('paused');
  });

  it('increments notMetStreak to paused(no_progress) across Stage 1 failures with distinct fullOutputRef hashes', async () => {
    await withTmpDir(async (dataDir) => {
      try {
        let now = 1_700_000_000_000;
        const store = new SqliteThreadGoalStore(dataDir, () => ++now);
        const created = await store.create({
          sessionId: 'sess_streak',
          objective: 'Pass tests',
          verifyCommand: 'pnpm test',
          verificationMode: 'none',
        });
        const refs = ['cas://sha256/aaa111', 'cas://sha256/bbb222', 'cas://sha256/ccc333'];
        let current = created;
        const objectiveDigest = digestThreadGoalObjective(current.objective);
        for (let i = 0; i < refs.length; i += 1) {
          const settlement = new ThreadGoalVerificationSettlement({
            store,
            nowMs: () => ++now,
            configGetter: () => ({ goal: { verifier: { repeatedNotMetLimit: 3 } } }),
            publishGlobalEvent: vi.fn(),
            reportFailure: vi.fn(),
            formatError: (e) => String(e),
            emitRuntimeEvent: vi.fn(),
            emitStateTransition: vi.fn(),
            enqueueBudgetLimitSummary: async () => false,
          });
          settlement.bindCommandVerifier({
            run: vi.fn(async () => ({
              kind: 'failed' as const,
              commandCheck: {
                command: 'pnpm test',
                exitCode: 1,
                timedOut: false,
                durationMs: 100 + i,
                passed: false,
                outputExcerpt: `FAIL run ${i + 1}`,
                fullOutputRef: refs[i]!,
              },
            })),
          });
          const context: ThreadGoalVerificationSettlementContext = {
            input: {
              sessionId: current.sessionId,
              turnId: `turn_${i + 1}`,
              status: 'completed',
              tokens: 50,
              retracted: false,
            },
            accounting: {
              boundTurn: {
                kind: 'main',
                binding: {
                  goalId: current.goalId,
                  admittedGoalUpdatedAt: current.updatedAt,
                  objectiveDigest,
                  turnId: `turn_${i + 1}`,
                },
              },
            },
            signal: { type: 'completion_proposed', goalId: current.goalId, objectiveDigest },
            goal: current,
          };
          await settlement.applyPolicy(context);
          await settlement.accountAndRecord(context);
          current = (await store.getById(created.goalId))!;
          expect(current.lastVerification?.notMetStreak).toBe(i + 1);
          if (i < 2) {
            expect(current.status).toBe('active');
          } else {
            expect(current.status).toBe('paused');
            expect(current.statusReason).toBe('paused(no_progress)');
          }
        }
      } finally {
        closeLocalRuntimeDb(dataDir);
      }
    });
  });
});
