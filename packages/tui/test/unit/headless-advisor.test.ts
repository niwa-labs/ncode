import { describe, expect, it, vi } from 'vitest';

import { resolveInteractiveLaunchRequest } from '../../src/cli/contract.js';
import {
  ADVISOR_AUTO_ENABLE_NOTICE,
  parseHeadlessAdvisorOverride,
} from '../../src/headless/model-selection.js';
import { runTuiExec, type TuiHeadlessRuntime } from '../../src/headless/runner.js';
import { MINIMAX_CODE_EXEC_EXIT_CODES } from '../../src/headless/exit-policy.js';
import type { TuiStreamEvent } from '../../src/runtime/stream-events.js';

function createStubHeadlessRuntime(
  overrides: Partial<TuiHeadlessRuntime> & {
    readonly streamEvents?: readonly TuiStreamEvent[];
  } = {},
): TuiHeadlessRuntime {
  const session = {
    sessionId: 's-exec-1',
    agentName: 'mavis',
    workspaceDir: '/tmp/ws',
    status: 'idle' as const,
  };
  const events: readonly TuiStreamEvent[] = overrides.streamEvents ?? [
    {
      type: 'message',
      message: {
        id: 'm-1',
        turnId: 'turn-1',
        role: 'assistant',
        content: '',
        toolCalls: [
          {
            id: 'tc-adv-1',
            name: 'advisor',
            status: 'completed',
            advisor: {
              outcome: 'advice',
              providerId: 'openai',
              modelId: 'gpt-5',
              inputTokens: 400,
              outputTokens: 90,
              durationMs: 1_250,
              omittedMessages: 2,
            },
          },
        ],
      },
    },
    {
      type: 'message',
      message: {
        id: 'm-2',
        turnId: 'turn-1',
        role: 'assistant',
        kind: 'final',
        content: 'Done.',
      },
    },
    { type: 'session-status', status: 'finished' },
    { type: 'done' },
  ];
  return {
    createSession: vi.fn(async () => session),
    getSession: vi.fn(async () => ({ ...session, archived: false })),
    listSessionPage: vi.fn(async () => ({ sessions: [], hasMore: false })),
    listMessagePage: vi.fn(async () => ({ messages: [], hasMore: false })),
    sendMessage: vi.fn(async function* () {
      for (const event of events) yield event;
    }) as never,
    abortSession: vi.fn(async () => true),
    getSessionUsage: vi.fn(async () => ({ rows: [] }) as never),
    getPendingQuestionnaire: vi.fn(async () => undefined),
    listPendingPermissions: vi.fn(async () => []),
    setPermissionMode: vi.fn(async (mode) => mode),
    getActiveRun: vi.fn(async () => ({
      schemaVersion: 1 as const,
      sessionId: session.sessionId,
      state: 'running' as const,
      turnId: 'turn-1',
      actions: { steer: true },
    })),
    watchSessionTurn: vi.fn(async function* () {
      yield { type: 'session-status' as const, status: 'finished' as const };
    }),
    steer: vi.fn(async () => ({ queueItemId: 'queue-1' })),
    getAccountStatus: vi.fn(async () => ({
      status: 'ready' as const,
      managedTokenPresent: true,
      warnings: [],
    }) as never),
    listModels: vi.fn(async () => [
      {
        providerId: 'openai',
        modelId: 'gpt-5',
        selected: true,
      },
    ]),
    selectSessionAdvisor: vi.fn(async (selection) => ({
      enabled: selection.enabled,
      providerId: selection.providerId,
      modelId: selection.modelId,
    })),
    getAdvisorEnabled: vi.fn(async () => true),
    setAdvisorEnabled: vi.fn(async (enabled) => enabled),
    ...overrides,
  };
}

describe('--advisor CLI parsing & headless exec', () => {
  it('parses provider/model and off, rejecting malformed syntax and #variants with exit 2', () => {
    expect(parseHeadlessAdvisorOverride('off')).toEqual({ enabled: false });
    expect(parseHeadlessAdvisorOverride('OFF')).toEqual({ enabled: false });
    expect(parseHeadlessAdvisorOverride('openai/gpt-5')).toEqual({
      enabled: true,
      providerId: 'openai',
      modelId: 'gpt-5',
    });

    expect(() => parseHeadlessAdvisorOverride('gpt-5')).toThrow(
      '--advisor must use provider/model or off.',
    );
    expect(() => parseHeadlessAdvisorOverride('/gpt-5')).toThrow(
      '--advisor must use provider/model or off.',
    );
    expect(() => parseHeadlessAdvisorOverride('openai/')).toThrow(
      '--advisor must use provider/model or off.',
    );
    expect(() => parseHeadlessAdvisorOverride('openai/gpt-5#thinking')).toThrow(
      '--advisor does not take a #variant; use provider/model or off.',
    );
  });

  it('rejects --advisor with interactive --session picker', () => {
    expect(() =>
      resolveInteractiveLaunchRequest(undefined, { advisor: 'openai/gpt-5', session: true }),
    ).toThrow('--advisor requires a Session id with --session; use --session <id> or --continue.');

    expect(
      resolveInteractiveLaunchRequest(undefined, { advisor: 'openai/gpt-5', session: 's-1' }),
    ).toMatchObject({ advisor: 'openai/gpt-5', sessionId: 's-1' });
  });

  it('auto-enables advisor.enabled with notice when selecting a model while globally off, and emits exec.result.advisor', async () => {
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const setAdvisorEnabled = vi.fn(async (enabled: boolean) => enabled);
    const runtime = createStubHeadlessRuntime({
      getAdvisorEnabled: vi.fn(async () => false),
      setAdvisorEnabled,
    });

    const exitCode = await runTuiExec(
      {
        prompt: 'Check code',
        workspaceDir: '/tmp/ws',
        version: '0.1.4',
        format: 'json',
        advisor: 'openai/gpt-5',
      },
      {
        runtime,
        stdout: (chunk) => {
          stdoutChunks.push(chunk);
        },
        stderr: (chunk) => {
          stderrChunks.push(chunk);
        },
        shutdown: async () => undefined,
        createTurnId: () => 'turn-1',
      },
    );

    expect(exitCode, `stderr=${stderrChunks.join('')} stdout=${stdoutChunks.join('')}`).toBe(0);
    expect(setAdvisorEnabled).toHaveBeenCalledWith(true);
    expect(stderrChunks.join('')).toContain(ADVISOR_AUTO_ENABLE_NOTICE);

    const parsed = JSON.parse(stdoutChunks.join('')) as {
      advisor?: {
        stepCount: number;
        toolCallCount: number;
        calls: Array<Record<string, unknown>>;
      };
    };
    expect(parsed.advisor).toEqual({
      stepCount: 2,
      toolCallCount: 1,
      calls: [
        {
          toolCallId: 'tc-adv-1',
          stepNumber: 1,
          toolCallNumber: 1,
          outcome: 'advice',
          providerId: 'openai',
          modelId: 'gpt-5',
          inputTokens: 400,
          outputTokens: 90,
          durationMs: 1_250,
          omittedMessages: 2,
        },
      ],
    });
  });

  it('maps runtime advisor rejection to exit code 3 (config error)', async () => {
    const stderrChunks: string[] = [];
    const runtime = createStubHeadlessRuntime({
      selectSessionAdvisor: vi.fn(async () => {
        throw new Error('The advisor is turned off (beta.advisor: false in config.yaml).');
      }),
    });

    const exitCode = await runTuiExec(
      {
        prompt: 'Check code',
        workspaceDir: '/tmp/ws',
        version: '0.1.4',
        format: 'text',
        advisor: 'openai/gpt-5',
      },
      {
        runtime,
        stdout: () => undefined,
        stderr: (chunk) => {
          stderrChunks.push(chunk);
        },
        shutdown: async () => undefined,
        createTurnId: () => 'turn-1',
      },
    );

    expect(exitCode).toBe(MINIMAX_CODE_EXEC_EXIT_CODES.config);
    expect(stderrChunks.join('')).toContain('beta.advisor: false');
  });

  it('does not mistake advisor usage rows for a main model replacement in execution facts', async () => {
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const runtime = createStubHeadlessRuntime({
      listModels: vi.fn(async () => [
        { providerId: 'minimax', modelId: 'MiniMax-M2.5', selected: true },
        { providerId: 'openai', modelId: 'gpt-5', selected: false },
      ]),
      getSessionUsage: vi.fn(async () => ({
        rows: [
          {
            id: 1,
            turnId: 'turn-1',
            frameworkType: 'pi-agent',
            model: 'minimax/MiniMax-M2.5',
            inputTokens: 120,
            outputTokens: 30,
          },
          {
            id: 2,
            turnId: 'turn-1',
            frameworkType: 'advisor',
            model: 'openai/gpt-5',
            inputTokens: 400,
            outputTokens: 90,
          },
        ],
      })),
    });

    const exitCode = await runTuiExec(
      {
        prompt: 'Check code',
        workspaceDir: '/tmp/ws',
        version: '0.1.4',
        format: 'json',
        model: 'minimax/MiniMax-M2.5',
        advisor: 'openai/gpt-5',
      },
      {
        runtime,
        stdout: (chunk) => {
          stdoutChunks.push(chunk);
        },
        stderr: (chunk) => {
          stderrChunks.push(chunk);
        },
        shutdown: async () => undefined,
        createTurnId: () => 'turn-1',
      },
    );

    expect(exitCode, `stderr=${stderrChunks.join('')}`).toBe(0);
    expect(stderrChunks.join('')).not.toContain('Warning: requested model');
    const parsed = JSON.parse(stdoutChunks.join('')) as {
      model?: { providerId: string; modelId: string };
      modelReplacement?: unknown;
      usage?: { inputTokens?: number; outputTokens?: number };
    };
    expect(parsed.model).toMatchObject({ providerId: 'minimax', modelId: 'MiniMax-M2.5' });
    expect(parsed.modelReplacement).toBeUndefined();
    expect(parsed.usage).toMatchObject({ inputTokens: 120, outputTokens: 30 });
  });

  it('captures advisor summary across streaming delta updates and final assistant message without double-counting', async () => {
    const stdoutChunks: string[] = [];
    const runtime = createStubHeadlessRuntime({
      sendMessage: vi.fn(async function* () {
        // Streaming delta while advisor tool is still running (no `advisor` metadata yet).
        yield {
          type: 'delta' as const,
          role: 'assistant' as const,
          messageId: 'msg-1',
          toolCalls: [{ id: 'tc-adv-1', name: 'advisor', status: 'running' }],
        };
        // Streaming delta when advisor tool finishes with structured metadata.
        yield {
          type: 'delta' as const,
          role: 'assistant' as const,
          messageId: 'msg-1',
          toolCalls: [
            {
              id: 'tc-adv-1',
              name: 'advisor',
              status: 'completed',
              advisor: {
                outcome: 'advice',
                providerId: 'openai',
                modelId: 'gpt-5',
                inputTokens: 250,
                outputTokens: 60,
                durationMs: 800,
              },
            },
          ],
        };
        // Final committed assistant message for the same step.
        yield {
          type: 'message' as const,
          message: {
            id: 'msg-1',
            turnId: 'turn-1',
            role: 'assistant' as const,
            toolCalls: [{ id: 'tc-adv-1', name: 'advisor', status: 'completed' }],
          },
        };
        yield {
          type: 'message' as const,
          message: { id: 'msg-2', turnId: 'turn-1', role: 'assistant' as const, content: 'Done.' },
        };
        yield { type: 'session-status' as const, status: 'finished' as const };
        yield { type: 'done' as const };
      }),
    });

    const exitCode = await runTuiExec(
      {
        prompt: 'Check code',
        workspaceDir: '/tmp/ws',
        version: '0.1.4',
        format: 'json',
        advisor: 'openai/gpt-5',
      },
      {
        runtime,
        stdout: (chunk) => {
          stdoutChunks.push(chunk);
        },
        stderr: () => undefined,
        shutdown: async () => undefined,
        createTurnId: () => 'turn-1',
      },
    );

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdoutChunks.join('')) as {
      advisor?: {
        stepCount: number;
        toolCallCount: number;
        calls: Array<Record<string, unknown>>;
      };
    };
    expect(parsed.advisor).toEqual({
      stepCount: 2,
      toolCallCount: 1,
      calls: [
        {
          toolCallId: 'tc-adv-1',
          stepNumber: 1,
          toolCallNumber: 1,
          outcome: 'advice',
          providerId: 'openai',
          modelId: 'gpt-5',
          inputTokens: 250,
          outputTokens: 60,
          durationMs: 800,
        },
      ],
    });
  });
});
