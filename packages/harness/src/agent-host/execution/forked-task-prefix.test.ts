import { describe, expect, it, vi } from 'vitest';
import { Type } from '@sinclair/typebox';
import type { AssemblyResult } from '@mavis/agent-runtime';
import type { RuntimeTool } from '@mavis/agent-core/tools';
import {
  FORK_RECURSION_BLOCKED_CODE,
  FORK_RECURSION_BLOCKED_MESSAGE,
  buildForkedChildDirectivePrompt,
  createForkTaskPurpose,
} from '@mavis/shared';

import type { SessionContext } from '../../contracts/session.js';
import type { AgentExecutionSnapshot } from '../preparation/contracts.js';
import type { AgentHostCloseResult, LocalTurnExecutionInput } from '../runner/contracts.js';
import { resolveAgentPromptSurface } from '../preparation/agent-prompt-surface.js';
import { isAgentAuthorityToolAllowed } from '../assembly/local-turn-tool-authority.js';
import { LocalTurnInputPreparer } from '../assembly/local-turn-input-preparation.js';
import { NativeLocalTurnExecutionPreparationSource } from '../assembly/local-turn-execution-preparation.js';
import {
  ActiveTurnPrefixRegistry,
  ForkedTaskPrefixUnavailableError,
  MAX_PINNED_CHILDREN,
  fingerprintTurnPrefix,
  type ActiveTurnPrefixSnapshot,
} from './turn-state-layer/active-turn-prefix-registry.js';
import { LocalRuntimeTurnExecutor, type LocalRuntimeTurnRunnerInput } from './executor.js';

function makeTool(name: string, description: string): RuntimeTool {
  return {
    def: {
      name,
      description,
      schema: Type.Object({ input: Type.String() }),
    },
    impl: {
      execute: vi.fn(async () => ({
        tool_name: name,
        text: `executed:${name}`,
        content: [{ type: 'text' as const, text: `executed:${name}` }],
      })),
    },
  };
}

function makeExecutionInput(
  overrides: Partial<LocalTurnExecutionInput> = {},
): LocalTurnExecutionInput {
  const session: SessionContext = overrides.session ?? {
    sessionId: 'parent-session-1',
    agentName: 'mavis',
    workspaceDir: '/workspace',
    sessionType: 'root',
    sessionKind: 'conversation',
    archived: false,
    status: 'idle',
    createdAtMs: 1,
    updatedAtMs: 1,
  };
  const agent: AgentExecutionSnapshot = overrides.agent ?? {
    agentName: 'mavis',
    systemPrompt: 'EXACT PARENT SYSTEM PROMPT',
    model: { providerId: 'provider', modelId: 'model-v1' },
  };
  const model = {
    id: 'model-v1',
    name: 'Model V1',
    api: 'anthropic-messages' as const,
    provider: 'provider',
    baseUrl: 'https://example.invalid',
    reasoning: false,
    input: ['text'] as ('text' | 'image')[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4_096,
  };
  const preparation =
    overrides.preparation ??
    ({
      agentConfig: {
        system_prompt: agent.systemPrompt,
        model: { provider: 'provider', model_id: 'model-v1' },
      },
      llm: {
        model,
        thinkingLevel: 'medium',
        streamFn: vi.fn(),
      },
    } as const);
  const assembly: AssemblyResult = overrides.assembly ?? {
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
      turnId: 'turn-parent-1',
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
      turnId: 'turn-parent-1',
      agentName: agent.agentName,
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
  options: {
    activeTurnPrefixes?: ActiveTurnPrefixRegistry;
    logger?: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };
    buildSystem?: ReturnType<typeof vi.fn>;
  } = {},
) {
  const buildSystem =
    options.buildSystem ??
    vi.fn(async () => ({
      content: '<system-reminder>\n<agent-context>\n  date: 2026-12-13\n</agent-context>\n</system-reminder>',
    }));
  const preparer = new LocalTurnInputPreparer({
    useStaticFirstMessage: true,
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
    activeTurnPrefixes: options.activeTurnPrefixes,
    logger: options.logger,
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

describe('Warm-cache forked task prefix pinning & Turn 1 zero-drift', () => {
  it('keeps parent prompt surface and task delegation tool authority for forked task sessions', () => {
    const forkedSession = {
      sessionType: 'branch',
      sessionKind: 'task',
      parentSessionId: 'parent-1',
      visibility: 'hidden',
      purpose: createForkTaskPurpose({ parentTurnId: 'turn-1', identifier: 'call-1' }),
    };
    expect(resolveAgentPromptSurface(forkedSession, 'cli')).toBe('cli');
    expect(resolveAgentPromptSurface(forkedSession, 'electron')).toBe('interactive');
    expect(
      isAgentAuthorityToolAllowed(
        { surface: 'task-child', trustedBuiltin: true, canonicalRole: 'mavis', isForkedTask: true },
        'task',
        'builtin',
      ),
    ).toBe(true);
    expect(
      isAgentAuthorityToolAllowed(
        { surface: 'task-child', trustedBuiltin: true, canonicalRole: 'mavis' },
        'task',
        'builtin',
      ),
    ).toBe(false);
  });

  it('captures parent rendered prefix in-flight, cleans up on parent end, and pins exact parent systemPrompt + tools (with task retained!) on forked child Turn 1', async () => {
    const activeTurnPrefixes = new ActiveTurnPrefixRegistry();
    const logger = { info: vi.fn(), warn: vi.fn() };
    const parentRead = makeTool('read', 'Parent read description');
    const parentBash = makeTool('bash', 'Parent bash description');
    const parentTask = makeTool('task', 'Parent task description with fork docs');

    let parentCaptured: LocalRuntimeTurnRunnerInput | undefined;
    let childCaptured: LocalRuntimeTurnRunnerInput | undefined;
    const childSessionId = 'fork-child-session-1';

    const { executor, buildSystem } = makeExecutor(
      async (runInput) => {
        if (runInput.sessionId === 'parent-session-1') {
          parentCaptured = runInput;
          const liveSnapshot = activeTurnPrefixes.get('parent-session-1', 'turn-parent-1');
          expect(liveSnapshot).toBeDefined();
          expect(liveSnapshot?.systemPrompt).toBe('EXACT PARENT SYSTEM PROMPT');
          expect(liveSnapshot?.toolDefs.map((d) => d.name)).toEqual(['read', 'bash', 'task']);
          // Pin for background/foreground forked child while parent turn is active.
          activeTurnPrefixes.pinForChild(childSessionId, liveSnapshot!);
        } else {
          childCaptured = runInput;
        }
      },
      { activeTurnPrefixes, logger },
    );

    // 1. Run parent turn.
    await executor.execute(
      makeExecutionInput({
        assembly: {
          systemPromptPrefix: '',
          userPromptPrefix: '',
          tools: [parentRead, parentBash, parentTask],
          hooks: {},
          reminders: [],
          turnStartHandlers: [],
          turnEndHandlers: [],
          diagnostic: {
            loadedExtensions: [],
            enabledExtensions: [],
            disabledExtensions: [],
            toolCount: 3,
            reminderCount: 0,
          },
        },
      }),
    );

    // Parent active entry must be cleaned up in `finally` on turn end.
    expect(activeTurnPrefixes.get('parent-session-1', 'turn-parent-1')).toBeUndefined();
    // Pinned child snapshot survives parent turn end (supports run_in_background: true!).
    expect(activeTurnPrefixes.getForChild(childSessionId, 'parent-session-1', 'turn-parent-1')).toBeDefined();

    // 2. Run forked child Turn 1 with deliberately DIFFERENT live prompt, DIFFERENT live tool
    // descriptions, missing `task` tool, and per-turn reminders that MUST be suppressed on Turn 1.
    buildSystem.mockClear();
    const childDirective = buildForkedChildDirectivePrompt('Audit cache keys in executor.ts');
    const childReadDifferent = makeTool('read', 'DIFFERENT CHILD READ DESCRIPTION');
    const childBashDifferent = makeTool('bash', 'DIFFERENT CHILD BASH DESCRIPTION');
    const forkedChildSession: SessionContext = {
      sessionId: childSessionId,
      agentName: 'mavis',
      workspaceDir: '/workspace',
      sessionType: 'branch',
      sessionKind: 'task',
      parentSessionId: 'parent-session-1',
      visibility: 'hidden',
      purpose: createForkTaskPurpose({ parentTurnId: 'turn-parent-1', identifier: 'call-1' }),
      archived: false,
      status: 'idle',
      createdAtMs: 2,
      updatedAtMs: 2,
    };

    await executor.execute(
      makeExecutionInput({
        session: forkedChildSession,
        lease: {
          sessionId: childSessionId,
          turnId: 'turn-child-1',
          leaseId: 'lease-child-1',
          acceptedSequence: 1,
          acceptedAtMs: 200,
          busyReason: 'turn',
          signal: new AbortController().signal,
        },
        agent: {
          agentName: 'mavis',
          systemPrompt: 'DIFFERENT RE-RENDERED TASK-CHILD SYSTEM PROMPT',
          model: { providerId: 'provider', modelId: 'model-v1' },
        },
        assembly: {
          systemPromptPrefix: 'EXTRA CHILD PREFIX',
          userPromptPrefix: '<system-reminder>should be suppressed on fork turn 1</system-reminder>',
          tools: [childReadDifferent, childBashDifferent],
          hooks: {},
          reminders: [
            {
              providerName: 'test-reminder',
              reminder: {
                content: '<system-reminder>request-only should be suppressed</system-reminder>',
                requestOnly: true,
              },
            },
          ],
          turnStartHandlers: [],
          turnEndHandlers: [],
          diagnostic: {
            loadedExtensions: [],
            enabledExtensions: [],
            disabledExtensions: [],
            toolCount: 2,
            reminderCount: 1,
          },
        },
        history: {
          revision: 'rev-fork',
          messages: [
            { role: 'user', content: [{ type: 'text', text: 'parent question' }], timestamp: 10 },
          ],
        },
        canonicalUserInput: {
          text: childDirective,
          messages: [{ text: childDirective }],
        },
      }),
    );

    expect(parentCaptured).toBeDefined();
    expect(childCaptured).toBeDefined();

    // Byte-identical systemPrompt and ordered tool definitions (including `task` retained!).
    expect(childCaptured!.systemPrompt).toBe(parentCaptured!.systemPrompt);
    expect(childCaptured!.tools?.map((t) => t.def)).toEqual(
      parentCaptured!.tools?.map((t) => t.def),
    );
    const parentFp = fingerprintTurnPrefix(
      parentCaptured!.systemPrompt,
      parentCaptured!.tools!.map((t) => t.def),
    );
    const childFp = fingerprintTurnPrefix(
      childCaptured!.systemPrompt,
      childCaptured!.tools!.map((t) => t.def),
    );
    expect(childFp).toEqual(parentFp);

    // Live child tools still execute their live impl; missing `task` tool is a safe FORK_RECURSION_BLOCKED stub!
    const pinnedTaskTool = childCaptured!.tools!.find((t) => t.def.name === 'task');
    expect(pinnedTaskTool).toBeDefined();
    const blockedResult = await pinnedTaskTool!.impl.execute(
      childCaptured!.toolContext!,
      { description: 'recurse', prompt: 'recurse', fork: true },
    );
    expect(blockedResult.isError).toBe(true);
    expect(blockedResult.text).toContain(FORK_RECURSION_BLOCKED_CODE);
    expect(blockedResult.text).toContain(FORK_RECURSION_BLOCKED_MESSAGE);

    // Turn 1 reminders & userPromptPrefix suppressed: zero prefix drift!
    expect(buildSystem).not.toHaveBeenCalled();
    expect(childCaptured!.beforeUserMessages).toBeUndefined();
    expect(childCaptured!.userMessage.text).toBe(childDirective);

    // Compaction-resistant metadata flag and boilerplate flag stamped on toolContext.
    expect(childCaptured!.toolContext?.isForkChild).toBe(true);
    expect(childCaptured!.toolContext?.forkBoilerplateInHistory).toBe(true);

    // Concise prefix parity diagnostic logged on Turn 1.
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'forked_task_prefix_parity',
        session_id: childSessionId,
        parent_session_id: 'parent-session-1',
        parent_turn_id: 'turn-parent-1',
        system_prompt_match: true,
        tools_match: true,
        model_match: true,
        thinking_level_match: true,
      }),
      expect.any(String),
    );
  });

  it('fails cleanly with ForkedTaskPrefixUnavailableError when parent prefix snapshot is missing', async () => {
    const activeTurnPrefixes = new ActiveTurnPrefixRegistry();
    const { executor } = makeExecutor(async () => undefined, { activeTurnPrefixes });
    const orphanedChild: SessionContext = {
      sessionId: 'fork-orphan-1',
      agentName: 'mavis',
      workspaceDir: '/workspace',
      sessionType: 'branch',
      sessionKind: 'task',
      parentSessionId: 'parent-gone',
      visibility: 'hidden',
      purpose: createForkTaskPurpose({ parentTurnId: 'turn-old', identifier: 'call-1' }),
      archived: false,
      status: 'idle',
      createdAtMs: 2,
      updatedAtMs: 2,
    };

    await expect(
      executor.execute(
        makeExecutionInput({
          session: orphanedChild,
          lease: {
            sessionId: orphanedChild.sessionId,
            turnId: 'turn-child-1',
            leaseId: 'lease-orphan',
            acceptedSequence: 1,
            acceptedAtMs: 200,
            busyReason: 'turn',
            signal: new AbortController().signal,
          },
        }),
      ),
    ).rejects.toBeInstanceOf(ForkedTaskPrefixUnavailableError);
  });

  it('caps pinnedChildren with LRU eviction (touch on getForChild, evict oldest on pinForChild)', () => {
    const registry = new ActiveTurnPrefixRegistry();
    const makeSnapshot = (id: string): ActiveTurnPrefixSnapshot => ({
      sessionId: `parent-${id}`,
      turnId: `turn-${id}`,
      systemPrompt: `prompt-${id}`,
      toolDefs: [],
      llm: { provider: 'provider', modelId: 'model-v1' },
      fingerprint: fingerprintTurnPrefix(`prompt-${id}`, []),
    });

    for (let i = 0; i < MAX_PINNED_CHILDREN; i += 1) {
      registry.pinForChild(`child-${i}`, makeSnapshot(String(i)));
    }

    // Touch child-0 so child-1 becomes the least recently used entry.
    expect(registry.getForChild('child-0')?.systemPrompt).toBe('prompt-0');

    // Pinning one more child evicts child-1 (LRU) while keeping child-0 (recently touched).
    registry.pinForChild('child-overflow-1', makeSnapshot('overflow-1'));
    expect(registry.getForChild('child-1')).toBeUndefined();
    expect(registry.getForChild('child-0')?.systemPrompt).toBe('prompt-0');
    expect(registry.getForChild('child-overflow-1')?.systemPrompt).toBe('prompt-overflow-1');

    // Re-pinning an existing key refreshes its recency without evicting another entry.
    registry.pinForChild('child-2', makeSnapshot('2-updated'));
    registry.pinForChild('child-overflow-2', makeSnapshot('overflow-2'));
    expect(registry.getForChild('child-2')?.systemPrompt).toBe('prompt-2-updated');
    expect(registry.getForChild('child-3')).toBeUndefined();
    expect(registry.getForChild('child-overflow-2')?.systemPrompt).toBe('prompt-overflow-2');
  });
});
