import { describe, expect, it, vi } from 'vitest';
import {
  FORK_BOILERPLATE_OPEN_TAG,
  FORK_RECURSION_BLOCKED_CODE,
  createForkTaskPurpose,
} from '@mavis/shared';

import { shouldEnableLocalTaskTool } from '../../src/api/local-task-tool-policy.js';
import {
  runForegroundLocalTask,
  runReactiveForegroundLocalTask,
} from '../../src/api/local-task-runner.js';
import { startBackgroundLocalTask } from '../../src/background-task/runner.js';
import type { LocalTaskRunnerHostWithSessionLookup } from '../../src/api/local-task-host.js';
import type { LocalSessionRecord } from '../../src/sessions/controller.js';

function makeSession(overrides: Partial<LocalSessionRecord> = {}): LocalSessionRecord {
  return {
    sessionId: 'parent-session-1',
    agentName: 'mavis',
    workspaceDir: '/tmp/workspace',
    runtime: 'pi-agent',
    sessionType: 'root',
    sessionKind: 'conversation',
    archived: false,
    status: 'idle',
    createdAtMs: 1000,
    updatedAtMs: 1000,
    ...overrides,
  };
}

function makeRunnerHost(options: {
  readonly forkTaskSession?: LocalTaskRunnerHostWithSessionLookup['forkTaskSession'];
} = {}) {
  const submittedPrompts: Array<{ sessionId: string; text: string }> = [];
  const createSession = vi.fn(async () => {
    throw new Error('createSession should not be called for fork: true');
  });
  const backgroundTasks = new Map<string, Record<string, unknown>>();
  const host = {
    agentResolver: {} as never,
    runtimeConversation: {
      ingress: {
        submit: vi.fn(
          async (input: {
            sessionId: string;
            requestedTurnId?: string;
            message: { content: string };
          }) => {
            submittedPrompts.push({
              sessionId: input.sessionId,
              text: input.message.content,
            });
            return {
              turnId: input.requestedTurnId ?? 'child-turn-1',
              completion: Promise.resolve({
                status: 'completed' as const,
                messages: [{ role: 'assistant' as const, text: 'fork worker result' }],
              }),
            };
          },
        ),
      },
    } as never,
    agentRoutes: {
      createSession,
      listLocalAgents: vi.fn(async () => []),
    },
    backgroundTaskService: {
      create: vi.fn(async (row: { taskId: string }) => {
        backgroundTasks.set(row.taskId, row);
        return row;
      }),
      patch: vi.fn(async (taskId: string, patch: Record<string, unknown>) => {
        const existing = backgroundTasks.get(taskId) ?? {};
        const next = { ...existing, ...patch };
        backgroundTasks.set(taskId, next);
        return next;
      }),
      get: vi.fn(async (taskId: string) => backgroundTasks.get(taskId)),
      appendOutput: vi.fn(async () => undefined),
      scheduleTerminalNotification: vi.fn(async () => undefined),
    } as never,
    ...(options.forkTaskSession ? { forkTaskSession: options.forkTaskSession } : {}),
    configGetter: () => ({ dataDir: '/tmp/ncode-test-data' }) as never,
    nowMs: () => 2000,
    resolveDefaultWorkspaceDir: () => '/tmp/workspace',
    getSessionById: vi.fn(async () => undefined),
  } as unknown as LocalTaskRunnerHostWithSessionLookup;
  return { host, submittedPrompts, createSession };
}

describe('local-runtime forked task policy and runners', () => {
  it('keeps task tool enabled on forked task children for tool-prefix cache parity while disabling it on normal task children', () => {
    const parent = makeSession();
    const normalChild = makeSession({
      sessionId: 'child-normal',
      sessionType: 'branch',
      sessionKind: 'task',
      visibility: 'hidden',
      parentSessionId: parent.sessionId,
      purpose: 'local-task:turn-1:call-1',
    });
    const forkedChild = makeSession({
      sessionId: 'child-fork',
      sessionType: 'branch',
      sessionKind: 'task',
      visibility: 'hidden',
      parentSessionId: parent.sessionId,
      purpose: createForkTaskPurpose({ parentTurnId: 'turn-1', identifier: 'call-1' }),
    });

    expect(shouldEnableLocalTaskTool(parent)).toBe(true);
    expect(shouldEnableLocalTaskTool(normalChild)).toBe(false);
    expect(shouldEnableLocalTaskTool(forkedChild)).toBe(true);
  });

  it('launches foreground and background fork: true tasks through forkTaskSession with directive boilerplate', async () => {
    const parent = makeSession();
    const forkTaskSession = vi.fn(async (input: { parentTurnId: string; title: string; purpose?: string }) => ({
      child: makeSession({
        sessionId: `fork-child-${forkTaskSession.mock.calls.length}`,
        sessionType: 'branch',
        sessionKind: 'task',
        visibility: 'hidden',
        parentSessionId: parent.sessionId,
        title: input.title,
        purpose: input.purpose,
      }),
      historyRevision: 'rev-fork-1',
    }));
    const { host, submittedPrompts, createSession } = makeRunnerHost({ forkTaskSession });

    const fgResult = await runForegroundLocalTask({
      host,
      parentSession: parent,
      toolCtx: { sessionId: parent.sessionId, turnId: 'turn-parent-1', toolCallId: 'call-fg-1' },
      taskInput: {
        description: 'Inspect cache parity',
        prompt: 'Inspect cache break logs and summarize root cause.',
        fork: true,
        run_in_background: false,
      },
    });

    expect(fgResult.status).toBe('succeeded');
    expect(fgResult.subSessionId).toBe('fork-child-1');
    expect(createSession).not.toHaveBeenCalled();
    expect(forkTaskSession).toHaveBeenCalledWith(
      expect.objectContaining({
        parentSessionId: parent.sessionId,
        parentTurnId: 'turn-parent-1',
        toolCallId: 'call-fg-1',
        title: 'Inspect cache parity',
      }),
    );
    expect(submittedPrompts[0]?.text).toContain(FORK_BOILERPLATE_OPEN_TAG);
    expect(submittedPrompts[0]?.text).toContain(
      'Your directive: Inspect cache break logs and summarize root cause.',
    );

    const bgResult = await startBackgroundLocalTask({
      host,
      parentSession: parent,
      toolCtx: { sessionId: parent.sessionId, turnId: 'turn-parent-1', toolCallId: 'call-bg-1' },
      taskInput: {
        description: 'Inspect tests in background',
        prompt: 'Run unit tests in packages/harness.',
        fork: true,
        run_in_background: true,
      },
    });

    expect(bgResult.status).toBe('started');
    expect(bgResult.subSessionId).toBe('fork-child-2');
    // Wait a tick for the background turn submission.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(submittedPrompts[1]?.text).toContain(FORK_BOILERPLATE_OPEN_TAG);
    expect(submittedPrompts[1]?.text).toContain(
      'Your directive: Run unit tests in packages/harness.',
    );
  });

  it('fails cleanly when forkTaskSession is unavailable and enforces FORK_RECURSION_BLOCKED on forked children', async () => {
    const parent = makeSession();
    const { host } = makeRunnerHost();

    const missingForkService = await runForegroundLocalTask({
      host,
      parentSession: parent,
      toolCtx: { sessionId: parent.sessionId, turnId: 'turn-1', toolCallId: 'call-1' },
      taskInput: {
        description: 'Fork without service',
        prompt: 'Do work',
        fork: true,
      },
    });
    expect(missingForkService.status).toBe('failed');
    expect(missingForkService.errorMessage).toContain('unavailable');

    const forkedChildSession = makeSession({
      sessionId: 'child-fork',
      sessionType: 'branch',
      sessionKind: 'task',
      parentSessionId: parent.sessionId,
      purpose: createForkTaskPurpose({ parentTurnId: 'turn-1', identifier: 'call-1' }),
    });
    const recursive = await runForegroundLocalTask({
      host,
      parentSession: forkedChildSession,
      toolCtx: { sessionId: forkedChildSession.sessionId, turnId: 'turn-c1', toolCallId: 'call-c1' },
      taskInput: {
        description: 'Recursive attempt',
        prompt: 'Spawn again',
        fork: true,
      },
    });
    expect(recursive.status).toBe('failed');
    expect(recursive.errorCode).toBe(FORK_RECURSION_BLOCKED_CODE);

    const recursiveBg = await startBackgroundLocalTask({
      host,
      parentSession: forkedChildSession,
      toolCtx: { sessionId: forkedChildSession.sessionId, turnId: 'turn-c1', toolCallId: 'call-c2' },
      taskInput: {
        description: 'Recursive background attempt',
        prompt: 'Spawn again in bg',
        fork: true,
        run_in_background: true,
      },
    });
    expect(recursiveBg.status).toBe('failed');
    expect(recursiveBg.errorCode).toBe(FORK_RECURSION_BLOCKED_CODE);

    const reactiveHost = {
      ...host,
      nativeTaskWaits: {
        registerNativeTaskWait: vi.fn(),
      },
    } as unknown as LocalTaskRunnerHostWithSessionLookup;
    const recursiveReactive = await runReactiveForegroundLocalTask({
      host: reactiveHost,
      parentSession: forkedChildSession,
      toolCtx: { sessionId: forkedChildSession.sessionId, turnId: 'turn-c1', toolCallId: 'call-c3' },
      taskInput: {
        description: 'Recursive reactive attempt',
        prompt: 'Spawn again reactively',
        fork: true,
      },
    });
    expect(recursiveReactive.kind).toBe('completed');
    if (recursiveReactive.kind === 'completed') {
      expect(recursiveReactive.result.status).toBe('failed');
      expect(recursiveReactive.result.errorCode).toBe(FORK_RECURSION_BLOCKED_CODE);
    }
  });

  it('creates fresh branch sessions and inherits permission and PTC modes for non-fork tasks', async () => {
    const parent = makeSession();
    const inheritPermission = vi.fn();
    const inheritPtc = vi.fn();
    const createdSession = makeSession({
      sessionId: 'fresh-child-1',
      agentName: 'explore',
      sessionType: 'branch',
      sessionKind: 'task',
      visibility: 'hidden',
      parentSessionId: parent.sessionId,
      purpose: 'local-task:turn-1:call-1',
    });
    const { host } = makeRunnerHost();
    const freshHost = {
      ...host,
      agentResolver: {
        resolveAgentReadScope: vi.fn(async () => ({
          canonicalName: 'explore',
          exactOwnerName: 'explore',
          trustedBuiltin: true,
          source: 'canonical_name',
        })),
        resolveAgentWriteTarget: vi.fn(async () => 'explore'),
        requireExactAgentKey: vi.fn(async () => 'explore'),
        resolveAgentExecutionTarget: vi.fn(async () => 'explore'),
      },
      agentRoutes: {
        ...host.agentRoutes,
        createSession: vi.fn(async () => createdSession),
      },
      sessionPermissionModes: { inherit: inheritPermission },
      sessionPtcModes: { inherit: inheritPtc },
    } as unknown as LocalTaskRunnerHostWithSessionLookup;

    const result = await runForegroundLocalTask({
      host: freshHost,
      parentSession: parent,
      toolCtx: { sessionId: parent.sessionId, turnId: 'turn-1', toolCallId: 'call-1' },
      taskInput: {
        description: 'Fresh explore check',
        prompt: 'Inspect files',
        agent_name: 'explore',
      },
    });

    expect(result.status).toBe('succeeded');
    expect(result.subSessionId).toBe('fresh-child-1');
    expect(freshHost.agentRoutes.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentName: 'explore',
        parentSessionId: parent.sessionId,
        purpose: 'local-task:turn-1:call-1',
      }),
    );
    expect(inheritPermission).toHaveBeenCalledWith('fresh-child-1', parent.sessionId);
    expect(inheritPtc).toHaveBeenCalledWith('fresh-child-1', parent.sessionId);
  });
});
