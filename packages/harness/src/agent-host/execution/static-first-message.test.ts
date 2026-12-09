import { describe, expect, it, vi } from 'vitest';
import type { AssemblyResult } from '@mavis/agent-runtime';

import type { SessionContext } from '../../contracts/session.js';
import type { AgentExecutionSnapshot } from '../preparation/contracts.js';
import type { AgentHostCloseResult, LocalTurnExecutionInput } from '../runner/contracts.js';
import { LocalTurnInputPreparer } from '../assembly/local-turn-input-preparation.js';
import { NativeLocalTurnExecutionPreparationSource } from '../assembly/local-turn-execution-preparation.js';
import { LocalRuntimeTurnExecutor, type LocalRuntimeTurnRunnerInput } from './executor.js';

function makeExecutionInput(
  overrides: Partial<LocalTurnExecutionInput> = {},
): LocalTurnExecutionInput {
  const session: SessionContext = {
    sessionId: 'session-static-1',
    agentName: 'agent-1',
    workspaceDir: '/workspace',
    sessionType: 'root',
    sessionKind: 'conversation',
    archived: false,
    status: 'idle',
    createdAtMs: 1,
    updatedAtMs: 1,
  };
  const agent: AgentExecutionSnapshot = {
    agentName: 'agent-1',
    systemPrompt: 'base system',
    model: { providerId: 'provider', modelId: 'model' },
  };
  const model = {
    id: 'model',
    name: 'Model',
    api: 'anthropic-messages' as const,
    provider: 'provider',
    baseUrl: 'https://example.invalid',
    reasoning: false,
    input: ['text'] as ('text' | 'image')[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4_096,
  };
  const preparation = {
    agentConfig: {
      system_prompt: 'base system',
      model: { provider: 'provider', model_id: 'model' },
    },
    llm: {
      model,
      streamFn: vi.fn(),
    },
  } as const;
  const assembly: AssemblyResult = {
    systemPromptPrefix: '',
    userPromptPrefix: '',
    tools: [],
    hooks: {},
    reminders: [],
    turnStartHandlers: [],
    turnEndHandlers: [],
    diagnostic: {
      loadedExtensions: [],
      enabledExtensions: [],
      disabledExtensions: [],
      toolCount: 0,
      reminderCount: 0,
    },
  };
  return {
    lease: {
      sessionId: session.sessionId,
      turnId: 'turn-1',
      leaseId: 'lease-1',
      acceptedSequence: 1,
      acceptedAtMs: 100,
      busyReason: 'turn',
      signal: new AbortController().signal,
    },
    request: {
      clientRequestId: 'req-1',
      input: { text: 'hello' },
      genuineUserQueryText: 'hello',
      requiresInputReview: false,
      provenance: { source: 'api', routingFingerprint: 'api:1' },
    },
    session,
    agent,
    preparation,
    assemblyContext: {
      sessionId: session.sessionId,
      turnId: 'turn-1',
      agentName: 'agent-1',
      workspaceDir: '/workspace',
      agentConfig: preparation.agentConfig,
      model: preparation.agentConfig.model,
      history: [],
      userInput: { text: 'hello' },
      sendsUserMessage: true,
    },
    assembly,
    history: {
      revision: 'r1',
      messages: [],
    },
    canonicalUserInput: {
      text: 'hello',
      messages: [{ text: 'hello' }],
    },
    onRuntimeEvent: vi.fn(async () => undefined),
    onHistoryChanged: vi.fn(async () => undefined),
    registerCanonicalUserMessageIds: vi.fn(),
    rearmPrimaryUserMessageIdAfterOutputRecall: vi.fn(),
    resolveTerminalOutcome: () => ({ status: 'completed' }),
    control: {
      sealAbnormalTerminal: vi.fn(async () => undefined),
      openToolResultTail: vi.fn(() => true),
      closeAndClaimToolResultTail: vi.fn(() => []),
      ackToolResultTail: vi.fn(),
      drainSteering: vi.fn(() => []),
      ackSteering: vi.fn(),
      restoreSteering: vi.fn(),
      tryBeginClose: vi.fn((): AgentHostCloseResult => ({ closed: true })),
      cancelClose: vi.fn(() => true),
    },
    ...overrides,
  };
}

function makeExecutor(
  runTurn: (input: LocalRuntimeTurnRunnerInput) => Promise<void>,
  options: { useStaticFirstMessage?: boolean; buildSystem?: ReturnType<typeof vi.fn> } = {},
) {
  const buildSystem =
    options.buildSystem ??
    vi.fn(async (input: { splitStatic?: boolean }) =>
      input.splitStatic
        ? {
            staticContent: '<system-reminder>\n<agent-context>\n  sessionId: session-static-1\n</agent-context>\n</system-reminder>',
            content: '<system-reminder>\n<agent-context>\n  date: 2026-12-09\n</agent-context>\n</system-reminder>',
          }
        : {
            content: '<system-reminder>\n<agent-context>\n  sessionId: session-static-1\n  date: 2026-12-09\n</agent-context>\n</system-reminder>',
          },
    );
  const preparer = new LocalTurnInputPreparer({
    ...(options.useStaticFirstMessage !== undefined
      ? { useStaticFirstMessage: options.useStaticFirstMessage }
      : {}),
    reminders: {
      buildBackground: vi.fn(async () => ({
        tasks: [],
        undeliveredTotal: 0,
        terminalTotal: 0,
      })),
      buildSystem,
      confirmBackgroundTaskReads: vi.fn(async () => []),
    },
  });
  const executor = new LocalRuntimeTurnExecutor({
    runtime: { runTurn },
    executionPreparation: new NativeLocalTurnExecutionPreparationSource(preparer, {
      beforeToolCall: vi.fn(async () => undefined),
      createShellReadinessGuard: vi.fn(() => async () => undefined),
    } as never),
    fileChanges: {
      begin: vi.fn(async () => undefined),
      finalize: vi.fn(async () => undefined),
      markFailed: vi.fn(async () => undefined),
    },
    attemptRecall: {
      recallAssistantAttempt: vi.fn(async () => undefined),
    },
  });
  return { executor, buildSystem };
}

describe('LocalRuntimeTurnExecutor static first message (P1-6) and history GC release (P0-5)', () => {
  it('emits static turn-1 reminder as a leading beforeUserMessage when useStaticFirstMessage is enabled', async () => {
    let captured: LocalRuntimeTurnRunnerInput | undefined;
    const { executor, buildSystem } = makeExecutor(
      async (runInput) => {
        captured = runInput;
      },
      { useStaticFirstMessage: true },
    );

    await executor.execute(makeExecutionInput());

    expect(buildSystem).toHaveBeenCalledOnce();
    expect(buildSystem.mock.calls[0]?.[0]).toMatchObject({ splitStatic: true });
    expect(captured?.beforeUserMessages).toHaveLength(1);
    const firstMsg = captured?.beforeUserMessages?.[0] as {
      role?: string;
      content?: Array<{ type: string; text?: string }>;
    };
    expect(firstMsg?.role).toBe('user');
    expect(firstMsg?.content?.[0]?.text).toContain('sessionId: session-static-1');
    expect(firstMsg?.content?.[0]?.text).not.toContain('date: 2026-12-09');
    expect(captured?.userMessage.text).toContain('date: 2026-12-09');
    expect(captured?.userMessage.text).toContain('hello');
    expect(captured?.userMessage.text).not.toContain('sessionId: session-static-1');
  });

  it('keeps default behavior unchanged when useStaticFirstMessage is omitted or history is non-empty', async () => {
    let capturedDefault: LocalRuntimeTurnRunnerInput | undefined;
    const { executor: defaultExecutor, buildSystem: defaultBuildSystem } = makeExecutor(
      async (runInput) => {
        capturedDefault = runInput;
      },
    );
    await defaultExecutor.execute(makeExecutionInput());
    expect(defaultBuildSystem.mock.calls[0]?.[0]).not.toHaveProperty('splitStatic');
    expect(capturedDefault?.beforeUserMessages).toBeUndefined();

    let capturedTurn2: LocalRuntimeTurnRunnerInput | undefined;
    const { executor: optInExecutor, buildSystem: optInBuildSystem } = makeExecutor(
      async (runInput) => {
        capturedTurn2 = runInput;
      },
      { useStaticFirstMessage: true },
    );
    await optInExecutor.execute(
      makeExecutionInput({
        history: {
          revision: 'r2',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'earlier' }], timestamp: 1 }],
        },
      }),
    );
    expect(optInBuildSystem.mock.calls[0]?.[0]).not.toHaveProperty('splitStatic');
    expect(capturedTurn2?.beforeUserMessages).toBeUndefined();
  });

  it('fires onInitialHistoryConsumed once runTurn starts without mutating caller input history', async () => {
    let consumedBeforeResolve = false;
    let capturedHistoryLength = -1;
    const onInitialHistoryConsumed = vi.fn(() => {
      consumedBeforeResolve = true;
    });
    const historyMessages: LocalTurnExecutionInput['history']['messages'] = [
      { role: 'user', content: [{ type: 'text', text: 'old-1' }], timestamp: 1 },
      { role: 'user', content: [{ type: 'text', text: 'old-2' }], timestamp: 2 },
    ];
    const input = makeExecutionInput({
      history: { revision: 'r-gc', messages: historyMessages },
      runnerHistory: { revision: 'r-gc', messages: historyMessages },
      onInitialHistoryConsumed,
    });

    const { executor } = makeExecutor(async (runInput) => {
      // Yield a microtask so releaseConsumedInitialHistory has already run while turn is active.
      await Promise.resolve();
      expect(consumedBeforeResolve).toBe(true);
      capturedHistoryLength = runInput.history?.length ?? -1;
    });

    await executor.execute(input);

    expect(onInitialHistoryConsumed).toHaveBeenCalledOnce();
    expect(capturedHistoryLength).toBe(2);
    // External caller's object must never be mutated directly by executor.
    expect(input.history.messages).toHaveLength(2);
    expect(input.runnerHistory?.messages).toHaveLength(2);
  });
});
