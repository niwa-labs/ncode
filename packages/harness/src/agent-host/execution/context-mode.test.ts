import { describe, expect, it, vi } from 'vitest';
import type { RuntimeTool, ToolExecutionContext } from '@mavis/agent-core/tools';
import type { AssemblyResult } from '@mavis/agent-runtime';
import {
  CODER_SESSION_PURPOSE,
  LIGHTWEIGHT_SESSION_PURPOSE,
  MCODE_CONTEXT_MODES,
  MINI_SESSION_PURPOSE,
  contextModeFromSessionPurpose,
  sessionPurposeForContextMode,
} from '@mavis/shared/mcode-context-mode';
import {
  RUNTIME_EVENT_SCHEMA,
  RuntimeEventStatus,
  RuntimeEventType,
  type RuntimeEvent,
} from '@mavis/protocol';

import type { SessionContext } from '../../contracts/session.js';
import {
  createSecretFreeModelContextAssemblyContext,
  createSecretFreeTurnAssemblyContext,
} from '../assembly-context.js';
import { LocalTurnInputPreparer } from '../assembly/local-turn-input-preparation.js';
import { buildLocalTurnToolCatalog } from '../assembly/local-turn-tool-catalog.js';
import { createLocalTurnToolCatalogInput } from '../assembly/local-turn-tool-catalog-source.js';
import type { LocalTurnExecutionInput } from '../runner/contracts.js';
import type { LocalRuntimeTurnExecutorOptions, LocalRuntimeTurnRunnerInput } from './contracts.js';
import { LocalRuntimeTurnExecutor } from './executor.js';
import {
  CODER_ALLOWED_TOOL_NAMES,
  CODER_SYSTEM_PROMPT,
  LIGHTWEIGHT_SYSTEM_PROMPT,
  MINI_ALLOWED_TOOL_NAMES,
  MINI_SYSTEM_PROMPT,
  filterToolsForContextMode,
  resolveProviderContextMode,
  rootSessionContextMode,
} from './prompt.js';
import { readPtcChildTools } from './ptc/catalog.js';

const ADVISOR_GUIDANCE = '<advisor>\nCall advisor before substantive work.\n</advisor>';
const SAMPLE_ADVISOR_BINDING = {
  providerId: 'anthropic',
  modelId: 'claude-opus-4-6',
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  mode: 'tool' as const,
};

function makeTool(
  name: string,
  source: RuntimeTool['source'] = 'builtin',
): RuntimeTool {
  return {
    source,
    def: {
      name,
      description: `${name} tool`,
      schema: { type: 'object', properties: {} },
    },
    impl: {
      execute: vi.fn(async () => ({
        tool_name: name,
        text: 'ok',
        content: [{ type: 'text' as const, text: 'ok' }],
      })),
    },
  } as unknown as RuntimeTool;
}

function makeFullToolSuite(): RuntimeTool[] {
  return [
    makeTool('read'),
    makeTool('write'),
    makeTool('edit'),
    makeTool('bash'),
    makeTool('grep'),
    makeTool('glob'),
    makeTool('task'),
    makeTool('task_append'),
    makeTool('task_query'),
    makeTool('task_output'),
    makeTool('task_stop'),
    makeTool('todowrite'),
    makeTool('ask_user'),
    makeTool('EnterPlanMode'),
    makeTool('ExitPlanMode'),
    makeTool('skill'),
    makeTool('tool_search'),
    makeTool('mcp_invoke'),
    makeTool('web_search', 'builtin-matrix'),
    makeTool('web_fetch'),
    makeTool('website_deploy'),
    makeTool('browser_open'),
    makeTool('mavis'),
    makeTool('cron_create'),
    makeTool('create_goal'),
    makeTool('wrap_up'),
    makeTool('memories_search'),
    makeTool('request_feature_enable'),
    makeTool('advisor'),
    makeTool('expand_evidence'),
    makeTool('run_code'),
    makeTool('save_run_code_script'),
    makeTool('mcp__github__list_issues', 'configured'),
    makeTool('read', 'configured'),
  ];
}

function makeSession(overrides: Partial<SessionContext> = {}): SessionContext {
  return {
    sessionId: 'session-ctx',
    agentName: 'mavis',
    workspaceDir: '/repo/project',
    sessionType: 'root',
    sessionKind: 'conversation',
    ...overrides,
  };
}

function terminalCompletedEvent(): RuntimeEvent {
  return {
    schema: RUNTIME_EVENT_SCHEMA,
    event_id: 'terminal-completed',
    session_id: 'session-ctx',
    turn_id: 'turn-1',
    runtime_seq: 2,
    type: RuntimeEventType.SESSION_STATUS,
    payload: {
      status: RuntimeEventStatus.COMPLETED,
      stop_reason: { message: 'done', type: 1 },
    },
  };
}

function makeAssembly(overrides: Partial<AssemblyResult> = {}): AssemblyResult {
  return {
    systemPromptPrefix: 'memory-v2 block\n\nwrap-up guidance',
    userPromptPrefix: '<deferred-tool-catalog>mcp__github__list_issues</deferred-tool-catalog>',
    tools: [],
    hooks: {
      beforeLlmCallHook: [],
      onHistoryChangedHook: [],
    },
    reminders: [
      {
        providerName: 'plan-mode',
        reminder: {
          content: '<system-reminder>plan reminder</system-reminder>',
          priority: 100,
        },
      },
      {
        providerName: 'goal-budget',
        reminder: {
          content: '<system-reminder>request only goal</system-reminder>',
          priority: 50,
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
      toolCount: 0,
      reminderCount: 2,
    },
    ...overrides,
  };
}

function makeExecutionInput(
  overrides: Partial<LocalTurnExecutionInput> = {},
): LocalTurnExecutionInput {
  const { session: sessionOverride, ...restOverrides } = overrides;
  const session = makeSession(sessionOverride);
  return {
    lease: {
      leaseId: 'lease-1',
      sessionId: session.sessionId,
      turnId: 'turn-1',
      signal: new AbortController().signal,
    },
    session,
    agent: {
      agentName: 'mavis',
      displayName: 'Ncode',
      systemPrompt: 'standard base prompt',
      tools: [],
    },
    request: {
      sessionId: session.sessionId,
      turnId: 'turn-1',
      executionMode: 'normal',
      input: { text: 'Fix the bug' },
      genuineUserQueryText: 'Fix the bug',
      provenance: { source: 'api' },
    },
    canonicalUserInput: {
      text: 'Fix the bug',
      messages: [{ text: 'Fix the bug', attachments: [] }],
    },
    preparation: {
      agentConfig: {
        system_prompt: 'standard full system prompt',
      },
      llm: {
        model: {
          provider: 'minimax',
          id: 'MiniMax-M2.5',
          api: 'anthropic-messages',
          contextWindow: 128_000,
          maxTokens: 8_192,
        } as never,
      },
      skillAvailabilityNotice: '<skill-availability-update>new skill</skill-availability-update>',
    },
    history: {
      revision: 'rev-0',
      messages: [],
    },
    assemblyContext: {} as never,
    assembly: makeAssembly(),
    control: {
      hasPendingUserSteering: () => false,
      drainPendingUserSteering: async () => [],
    },
    pluginHookContext: 'plugin hook note',
    onHistoryChanged: vi.fn(async () => undefined),
    onRuntimeEvent: vi.fn(async () => undefined),
    resolveTerminalOutcome: vi.fn(() => ({
      sessionId: session.sessionId,
      turnId: 'turn-1',
      status: 'completed' as const,
      stopReason: 'end_turn',
    })),
    ...restOverrides,
  } as LocalTurnExecutionInput;
}

function makeExecutorOptions(
  runTurn: LocalRuntimeTurnExecutorOptions['runtime']['runTurn'],
  extra: Partial<LocalRuntimeTurnExecutorOptions> = {},
): LocalRuntimeTurnExecutorOptions {
  return {
    runtime: { runTurn },
    executionPreparation: {
      prepare: vi.fn(async ({ execution }) => ({
        userMessage: { text: execution.canonicalUserInput.text },
        promptText: execution.canonicalUserInput.text,
        caller: 'user' as const,
        reminderBlocks: [],
        staticReminderBlock: '<system-reminder><agent-context>bloated</agent-context></system-reminder>',
        loadBackgroundReminder: vi.fn(async () => ({ activeTasks: [], completedTasks: [] })),
        toolResolution: {
          context: {
            sessionId: execution.lease.sessionId,
            turnId: execution.lease.turnId,
            workspaceDir: execution.session.workspaceDir,
          } as ToolExecutionContext,
          permissionGuard: vi.fn(async () => undefined),
        },
      })),
    },
    fileChanges: {
      begin: vi.fn(async () => undefined),
      finalize: vi.fn(async () => undefined),
      markFailed: vi.fn(async () => undefined),
    },
    ...extra,
  };
}

describe('mcode context modes contract', () => {
  it('supports standard, coder, mini, and lightweight with exact immutable purposes', () => {
    expect(MCODE_CONTEXT_MODES).toEqual(['standard', 'coder', 'mini', 'lightweight']);
    expect(sessionPurposeForContextMode('standard')).toBeUndefined();
    expect(sessionPurposeForContextMode('coder')).toBe(CODER_SESSION_PURPOSE);
    expect(sessionPurposeForContextMode('mini')).toBe(MINI_SESSION_PURPOSE);
    expect(sessionPurposeForContextMode('lightweight')).toBe(LIGHTWEIGHT_SESSION_PURPOSE);

    expect(contextModeFromSessionPurpose(undefined)).toBe('standard');
    expect(contextModeFromSessionPurpose(CODER_SESSION_PURPOSE)).toBe('coder');
    expect(contextModeFromSessionPurpose(MINI_SESSION_PURPOSE)).toBe('mini');
    expect(contextModeFromSessionPurpose(LIGHTWEIGHT_SESSION_PURPOSE)).toBe('lightweight');

    for (const mixed of [
      'code-review:context-mode:mini',
      'context-mode:coder:im',
      ' context-mode:mini',
      'context-mode:lightweight:suffix',
    ]) {
      expect(contextModeFromSessionPurpose(mixed)).toBe('standard');
      expect(rootSessionContextMode(makeSession({ purpose: mixed }))).toBe('standard');
    }
  });

  it('does not propagate mini or coder mode to task or branch child Sessions', () => {
    for (const purpose of [MINI_SESSION_PURPOSE, CODER_SESSION_PURPOSE]) {
      expect(
        rootSessionContextMode(
          makeSession({
            purpose,
            sessionType: 'branch',
            sessionKind: 'task',
            parentSessionId: 'parent-1',
          }),
        ),
      ).toBe('standard');
      expect(
        rootSessionContextMode(
          makeSession({
            purpose,
            sessionType: 'branch',
            parentSessionId: 'parent-1',
          }),
        ),
      ).toBe('standard');
    }
  });

  it('keeps compaction on the standard provider context for mini and coder Sessions', () => {
    const context = { systemPrompt: 'compaction system prompt', tools: [makeTool('read')] };
    for (const purpose of [MINI_SESSION_PURPOSE, CODER_SESSION_PURPOSE]) {
      expect(resolveProviderContextMode(makeSession({ purpose }), context, 'compaction')).toBe(
        context,
      );
    }
  });
});

describe('mini and coder tool allowlists', () => {
  it('filters mini strictly to core 6 tools plus active opt-ins and strips MCP/skills/subagents/planning', () => {
    const allTools = makeFullToolSuite();

    const plainMini = filterToolsForContextMode('mini', allTools, {
      advisorActive: false,
      ptcActive: false,
    });
    expect(plainMini.map((t) => t.def.name)).toEqual([
      'read',
      'write',
      'edit',
      'bash',
      'grep',
      'glob',
      'expand_evidence',
    ]);
    // MCP namesake `read` with source: 'configured' must be rejected.
    expect(plainMini.filter((t) => t.def.name === 'read')).toHaveLength(1);
    expect(plainMini.every((t) => t.source !== 'configured')).toBe(true);

    const optInMini = filterToolsForContextMode('mini', allTools, {
      advisorActive: true,
      ptcActive: true,
    });
    expect(optInMini.map((t) => t.def.name)).toEqual([
      'read',
      'write',
      'edit',
      'bash',
      'grep',
      'glob',
      'advisor',
      'expand_evidence',
      'run_code',
    ]);
    expect(MINI_ALLOWED_TOOL_NAMES.has('todowrite')).toBe(false);
    expect(MINI_ALLOWED_TOOL_NAMES.has('EnterPlanMode')).toBe(false);
    expect(MINI_ALLOWED_TOOL_NAMES.has('ExitPlanMode')).toBe(false);
    expect(MINI_ALLOWED_TOOL_NAMES.has('task')).toBe(false);
    expect(MINI_ALLOWED_TOOL_NAMES.has('ask_user')).toBe(false);
    expect(MINI_ALLOWED_TOOL_NAMES.has('save_run_code_script')).toBe(false);
  });

  it('filters coder to core 6 + task_* + todowrite + ask_user + active opt-ins, stripping plan mode, MCP, skills, web, and plugins', () => {
    const allTools = makeFullToolSuite();

    const plainCoder = filterToolsForContextMode('coder', allTools, {
      advisorActive: false,
      ptcActive: false,
    });
    expect(plainCoder.map((t) => t.def.name)).toEqual([
      'read',
      'write',
      'edit',
      'bash',
      'grep',
      'glob',
      'task',
      'task_append',
      'task_query',
      'task_output',
      'task_stop',
      'todowrite',
      'ask_user',
      'expand_evidence',
    ]);

    const optInCoder = filterToolsForContextMode('coder', allTools, {
      advisorActive: true,
      ptcActive: true,
    });
    expect(optInCoder.map((t) => t.def.name)).toEqual([
      'read',
      'write',
      'edit',
      'bash',
      'grep',
      'glob',
      'task',
      'task_append',
      'task_query',
      'task_output',
      'task_stop',
      'todowrite',
      'ask_user',
      'advisor',
      'expand_evidence',
      'run_code',
      'save_run_code_script',
    ]);
    expect(CODER_ALLOWED_TOOL_NAMES.has('EnterPlanMode')).toBe(false);
    expect(CODER_ALLOWED_TOOL_NAMES.has('ExitPlanMode')).toBe(false);
    expect(CODER_ALLOWED_TOOL_NAMES.has('skill')).toBe(false);
    expect(CODER_ALLOWED_TOOL_NAMES.has('web_search')).toBe(false);
    expect(CODER_ALLOWED_TOOL_NAMES.has('web_fetch')).toBe(false);
  });
});

describe('LocalRuntimeTurnExecutor mini and coder context modes', () => {
  it('enforces mini prompt, tool allowlist, canConsumeNativeTaskOutput=false, advisor guidance, --append-system-prompt, and zero bloat reminders', async () => {
    let captured: LocalRuntimeTurnRunnerInput | undefined;
    const memoryPrepare = vi.fn(async () => ({
      beforeUserMessages: [{ role: 'user' as const, content: 'memory summary', timestamp: 1 }],
      hooks: [],
    }));
    const ptcScriptPrepare = vi.fn(async () => ({
      beforeUserMessages: [{ role: 'user' as const, content: 'ptc scripts', timestamp: 1 }],
      hooks: [],
    }));
    const genericReminderHook = vi.fn(async (input) => input);

    const executor = new LocalRuntimeTurnExecutor(
      makeExecutorOptions(
        async (runInput) => {
          captured = runInput;
          await runInput.eventWriter.pushRuntime(terminalCompletedEvent());
        },
        {
          memorySummaryReminder: { prepare: memoryPrepare },
          ptcScriptCatalogReminder: { prepare: ptcScriptPrepare },
          genericExecutionReminderHooks: [genericReminderHook],
        },
      ),
    );

    const tools = [
      makeTool('read'),
      makeTool('write'),
      makeTool('edit'),
      makeTool('bash'),
      makeTool('grep'),
      makeTool('glob'),
      makeTool('task'),
      makeTool('task_output'),
      makeTool('todowrite'),
      makeTool('EnterPlanMode'),
      makeTool('skill'),
      makeTool('ask_user'),
      makeTool('advisor'),
      makeTool('expand_evidence'),
      makeTool('mcp__linear__search', 'configured'),
    ];

    const base = makeExecutionInput({
      session: makeSession({ purpose: MINI_SESSION_PURPOSE, workspaceDir: '/repo/mini-app' }),
      assembly: makeAssembly({
        tools,
        systemPromptPrefix: `memory-v2 block\n\n${ADVISOR_GUIDANCE}\n\nwrap-up guidance`,
      }),
      preparation: {
        agentConfig: {
          system_prompt: 'huge standard prompt',
          advisor: SAMPLE_ADVISOR_BINDING,
          projectInstructions: 'WORKSPACE AGENTS.MD MUST BE OMITTED IN MINI',
          promptOverrideAppendSystemPrompt: 'Offline benchmark rule: do not access network.',
        },
        advisor: SAMPLE_ADVISOR_BINDING,
        llm: {
          model: {
            provider: 'minimax',
            id: 'MiniMax-M2.5',
            api: 'anthropic-messages',
            contextWindow: 128_000,
            maxTokens: 8_192,
          } as never,
        },
        skillAvailabilityNotice: '<skill-availability-update>ignored</skill-availability-update>',
      },
    });

    await executor.execute(base);

    expect(captured).toBeDefined();
    expect(captured!.tools?.map((t) => t.def.name)).toEqual([
      'read',
      'write',
      'edit',
      'bash',
      'grep',
      'glob',
      'advisor',
      'expand_evidence',
    ]);
    // task_output was filtered out, so bash must never advertise background auto-promotion.
    expect(captured!.toolContext).toMatchObject({
      allowBashAutoPromotion: false,
      canConsumeBackgroundBashOutput: false,
      canConsumeBackgroundTaskOutput: false,
    });
    expect(captured!.unexpectedToolCallFallback).toBeUndefined();
    expect(captured!.contextUsagePromptRanges).toBeUndefined();

    // System prompt keeps <advisor>, MINI_SYSTEM_PROMPT, Working directory, and --append-system-prompt,
    // while omitting workspace AGENTS.md, memory-v2, wrap-up, and standard prompt bloat.
    expect(captured!.systemPrompt).toContain(ADVISOR_GUIDANCE);
    expect(captured!.systemPrompt).toContain(MINI_SYSTEM_PROMPT);
    expect(captured!.systemPrompt).toContain('Working directory: /repo/mini-app');
    expect(captured!.systemPrompt).toContain('Offline benchmark rule: do not access network.');
    expect(captured!.systemPrompt).not.toContain('WORKSPACE AGENTS.MD');
    expect(captured!.systemPrompt).not.toContain('memory-v2 block');
    expect(captured!.systemPrompt).not.toContain('wrap-up guidance');
    expect(captured!.systemPrompt).not.toContain('huge standard prompt');

    // User message has zero skill notice, zero deferred-tool catalog, zero plan/goal reminders, zero plugin context.
    expect(captured!.userMessage.text).toBe('Fix the bug');
    expect(captured!.beforeUserMessages ?? []).toEqual([]);
    expect(memoryPrepare).not.toHaveBeenCalled();
    expect(ptcScriptPrepare).not.toHaveBeenCalled();
    expect(captured!.hooks?.beforeLlmCallHook).not.toContain(genericReminderHook);
  });

  it('preserves system_prompt_sections.append fallback and delivers lean mini systemPrompt to onLlmCallPrepared hooks (advisor capture)', async () => {
    let observedPrompt: string | undefined;
    let observedToolNames: string[] = [];
    const onLlmCallPrepared = vi.fn((prepared: { systemPrompt: string; tools: readonly { name: string }[] }) => {
      observedPrompt = prepared.systemPrompt;
      observedToolNames = prepared.tools.map((t) => t.name);
    });
    const executor = new LocalRuntimeTurnExecutor(
      makeExecutorOptions(async (runInput) => {
        for (const hook of runInput.hooks?.onLlmCallPreparedHook ?? []) {
          await hook({
            sessionId: runInput.sessionId,
            turnId: runInput.turnId,
            phase: 'initial',
            scope: 'agent',
            messages: [],
            model: runInput.llm.model,
            systemPrompt: runInput.systemPrompt,
            tools: (runInput.tools ?? []).map((tool) => ({
              name: tool.def.name,
              description: tool.def.description,
              parameters: tool.def.schema,
            })),
          } as never);
        }
        await runInput.eventWriter.pushRuntime(terminalCompletedEvent());
      }),
    );

    await executor.execute(
      makeExecutionInput({
        session: makeSession({ purpose: MINI_SESSION_PURPOSE, workspaceDir: '/repo/bench' }),
        assembly: makeAssembly({
          tools: [makeTool('read'), makeTool('bash'), makeTool('advisor'), makeTool('ask_user')],
          systemPromptPrefix: ADVISOR_GUIDANCE,
          hooks: {
            beforeLlmCallHook: [],
            onHistoryChangedHook: [],
            onLlmCallPreparedHook: [onLlmCallPrepared as never],
          },
        }),
        preparation: {
          agentConfig: {
            system_prompt: 'huge standard prompt',
            system_prompt_sections: {
              identity: 'huge standard prompt',
              append: 'Section-level appended rule.',
            },
            advisor: SAMPLE_ADVISOR_BINDING,
          },
          advisor: SAMPLE_ADVISOR_BINDING,
          llm: {
            model: {
              provider: 'minimax',
              id: 'MiniMax-M2.5',
              api: 'anthropic-messages',
              contextWindow: 128_000,
              maxTokens: 8_192,
            } as never,
          },
        },
      }),
    );

    expect(onLlmCallPrepared).toHaveBeenCalledOnce();
    expect(observedPrompt).toContain(ADVISOR_GUIDANCE);
    expect(observedPrompt).toContain(MINI_SYSTEM_PROMPT);
    expect(observedPrompt).toContain('Working directory: /repo/bench');
    expect(observedPrompt).toContain('Section-level appended rule.');
    expect(observedPrompt).not.toContain('huge standard prompt');
    expect(observedToolNames).toEqual(['read', 'bash', 'advisor']);
  });

  it('drops advisor tool and guidance in mini when advisor is NOT bound, and respects --system-prompt replacement', async () => {
    let captured: LocalRuntimeTurnRunnerInput | undefined;
    const executor = new LocalRuntimeTurnExecutor(
      makeExecutorOptions(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalCompletedEvent());
      }),
    );

    await executor.execute(
      makeExecutionInput({
        session: makeSession({ purpose: MINI_SESSION_PURPOSE, workspaceDir: '/repo/custom' }),
        assembly: makeAssembly({
          tools: [makeTool('read'), makeTool('advisor'), makeTool('run_code')],
          systemPromptPrefix: ADVISOR_GUIDANCE,
        }),
        preparation: {
          agentConfig: {
            system_prompt: 'standard prompt',
            promptOverrideCustomPrompt: 'Custom replacement coding prompt.',
            promptOverrideAppendSystemPrompt: 'Extra append rule.',
          },
          llm: {
            model: {
              provider: 'minimax',
              id: 'MiniMax-M2.5',
              api: 'anthropic-messages',
              contextWindow: 128_000,
              maxTokens: 8_192,
            } as never,
          },
        },
      }),
    );

    expect(captured!.tools?.map((t) => t.def.name)).toEqual(['read']);
    expect(captured!.systemPrompt).toBe(
      [
        'Custom replacement coding prompt.',
        'Working directory: /repo/custom',
        'Extra append rule.',
      ].join('\n\n'),
    );
  });

  it('enforces coder prompt (with workspace AGENTS.md), coder tool allowlist (with todowrite & task_* but without plan mode/MCP/skills), and suppresses memory & skill notices', async () => {
    let captured: LocalRuntimeTurnRunnerInput | undefined;
    const memoryPrepare = vi.fn(async () => ({
      beforeUserMessages: [{ role: 'user' as const, content: 'memory summary', timestamp: 1 }],
      hooks: [],
    }));
    const executor = new LocalRuntimeTurnExecutor(
      makeExecutorOptions(
        async (runInput) => {
          captured = runInput;
          await runInput.eventWriter.pushRuntime(terminalCompletedEvent());
        },
        {
          memorySummaryReminder: { prepare: memoryPrepare },
        },
      ),
    );

    await executor.execute(
      makeExecutionInput({
        session: makeSession({ purpose: CODER_SESSION_PURPOSE, workspaceDir: '/repo/coder-app' }),
        assembly: makeAssembly({
          tools: [
            makeTool('read'),
            makeTool('write'),
            makeTool('edit'),
            makeTool('bash'),
            makeTool('grep'),
            makeTool('glob'),
            makeTool('task'),
            makeTool('task_append'),
            makeTool('task_query'),
            makeTool('task_output'),
            makeTool('task_stop'),
            makeTool('todowrite'),
            makeTool('ask_user'),
            makeTool('EnterPlanMode'),
            makeTool('ExitPlanMode'),
            makeTool('skill'),
            makeTool('web_search', 'builtin-matrix'),
            makeTool('web_fetch'),
            makeTool('advisor'),
            makeTool('expand_evidence'),
            makeTool('mcp__slack__post', 'configured'),
          ],
          systemPromptPrefix: `${ADVISOR_GUIDANCE}\n\nplan-mode guidance`,
        }),
        preparation: {
          agentConfig: {
            system_prompt: 'huge standard prompt',
            advisor: SAMPLE_ADVISOR_BINDING,
            projectInstructions: 'Always run pnpm test before finishing.',
            promptOverrideAppendSystemPrompt: 'Prefer concise diffs.',
          },
          advisor: SAMPLE_ADVISOR_BINDING,
          llm: {
            model: {
              provider: 'minimax',
              id: 'MiniMax-M2.5',
              api: 'anthropic-messages',
              contextWindow: 128_000,
              maxTokens: 8_192,
            } as never,
          },
          skillAvailabilityNotice: '<skill-availability-update>ignored</skill-availability-update>',
        },
      }),
    );

    expect(captured).toBeDefined();
    expect(captured!.tools?.map((t) => t.def.name)).toEqual([
      'read',
      'write',
      'edit',
      'bash',
      'grep',
      'glob',
      'task',
      'task_append',
      'task_query',
      'task_output',
      'task_stop',
      'todowrite',
      'ask_user',
      'advisor',
      'expand_evidence',
    ]);
    // task_output IS present in coder mode, so background bash promotion stays enabled.
    expect(captured!.toolContext).toMatchObject({
      allowBashAutoPromotion: true,
      canConsumeBackgroundBashOutput: true,
      canConsumeBackgroundTaskOutput: true,
    });
    expect(captured!.systemPrompt).toContain(ADVISOR_GUIDANCE);
    expect(captured!.systemPrompt).toContain(CODER_SYSTEM_PROMPT);
    expect(captured!.systemPrompt).toContain('Working directory: /repo/coder-app');
    expect(captured!.systemPrompt).toContain(
      '# Project Instructions\n\nAlways run pnpm test before finishing.',
    );
    expect(captured!.systemPrompt).toContain('Prefer concise diffs.');
    expect(captured!.systemPrompt).not.toContain('plan-mode guidance');
    expect(captured!.systemPrompt).not.toContain('huge standard prompt');
    expect(captured!.userMessage.text).toBe('Fix the bug');
    expect(memoryPrepare).not.toHaveBeenCalled();
  });

  it('keeps lightweight mode 100% backward-compatible', () => {
    const result = resolveProviderContextMode(
      makeSession({ purpose: LIGHTWEIGHT_SESSION_PURPOSE }),
      { systemPrompt: 'full prompt', tools: [makeTool('read')] },
    );
    expect(result).toEqual({
      systemPrompt: LIGHTWEIGHT_SYSTEM_PROMPT,
      tools: [],
    });
  });
});

describe('assembly context, tool catalog, and input preparation in mini and coder modes', () => {
  it('sets commitWindow=false, rootContextMode, and nextStepSessionEligible=false for mini, coder, and lightweight', () => {
    for (const [purpose, expectedMode] of [
      [MINI_SESSION_PURPOSE, 'mini'],
      [CODER_SESSION_PURPOSE, 'coder'],
      [LIGHTWEIGHT_SESSION_PURPOSE, 'lightweight'],
    ] as const) {
      const session = makeSession({ purpose });
      const preparation = {
        agentConfig: { system_prompt: 'base' },
        llm: {
          model: {
            provider: 'minimax',
            id: 'MiniMax-M2.5',
            api: 'anthropic-messages',
            contextWindow: 128_000,
            maxTokens: 8_192,
          } as never,
        },
      };
      const modelCtx = createSecretFreeModelContextAssemblyContext({
        sessionId: session.sessionId,
        turnId: 'turn-1',
        session,
        agent: { agentName: 'mavis', systemPrompt: 'base', tools: [] },
        preparation,
        history: [],
      });
      expect(modelCtx.agentConfig.rootContextMode).toBe(expectedMode);

      const catalogInput = createLocalTurnToolCatalogInput(modelCtx);
      expect(catalogInput.commitWindow).toBe(false);
      expect(catalogInput.rootContextMode).toBe(expectedMode);

      const turnCtx = createSecretFreeTurnAssemblyContext({
        input: {
          lease: {
            leaseId: 'lease-1',
            sessionId: session.sessionId,
            turnId: 'turn-1',
            signal: new AbortController().signal,
          },
          request: {
            sessionId: session.sessionId,
            turnId: 'turn-1',
            executionMode: 'normal',
            input: { text: 'hello' },
            provenance: { source: 'api' },
          },
        } as never,
        session,
        agent: { agentName: 'mavis', systemPrompt: 'base', tools: [] },
        preparation,
        history: [],
        canonicalUserInput: { text: 'hello', messages: [{ text: 'hello', attachments: [] }] },
      });
      expect(turnCtx.nextStepSessionEligible).toBe(false);
    }
  });

  it('strips MCP, skills, planning, and non-coding tools inside buildLocalTurnToolCatalog (including inside run_code when PTC is enabled)', () => {
    const mcpTool = makeTool('mcp__github__list_issues', 'configured');
    const nativeTools = [
      makeTool('read'),
      makeTool('write'),
      makeTool('edit'),
      makeTool('bash'),
      makeTool('grep'),
      makeTool('glob'),
      makeTool('task'),
      makeTool('task_output'),
      makeTool('todowrite'),
      makeTool('ask_user'),
      makeTool('EnterPlanMode'),
      makeTool('ExitPlanMode'),
      makeTool('skill'),
      makeTool('web_fetch'),
      makeTool('advisor'),
      makeTool('expand_evidence'),
    ];

    const miniDirect = buildLocalTurnToolCatalog({
      sessionId: 'sess-mini-direct',
      rootContextMode: 'mini',
      llmModel: { provider: 'minimax', id: 'MiniMax-M2.5', contextWindow: 128_000 },
      sources: {
        nativeTools,
        mcpEntries: [{ serverName: 'github', tool: mcpTool }],
        threadGoalTools: [makeTool('create_goal')],
        cuRuntimeAvailable: false,
      },
      advisorBound: true,
    });
    expect(miniDirect.tools.map((t) => t.def.name)).toEqual([
      'read',
      'write',
      'edit',
      'bash',
      'grep',
      'glob',
      'advisor',
      'expand_evidence',
    ]);
    expect(miniDirect.userPromptPrefix).toBe('');

    const miniPtc = buildLocalTurnToolCatalog({
      sessionId: 'sess-mini-ptc',
      rootContextMode: 'mini',
      ptcEnabled: true,
      llmModel: { provider: 'minimax', id: 'MiniMax-M2.5', contextWindow: 128_000 },
      sources: {
        nativeTools,
        mcpEntries: [{ serverName: 'github', tool: mcpTool }],
        threadGoalTools: [makeTool('create_goal')],
        cuRuntimeAvailable: false,
      },
      advisorBound: true,
    });
    expect(miniPtc.tools.map((t) => t.def.name)).toEqual(['run_code', 'advisor', 'expand_evidence']);
    expect(readPtcChildTools(miniPtc.tools)?.map((t) => t.def.name)).toEqual([
      'read',
      'write',
      'edit',
      'bash',
      'grep',
      'glob',
    ]);

    const coderDirect = buildLocalTurnToolCatalog({
      sessionId: 'sess-coder-direct',
      rootContextMode: 'coder',
      llmModel: { provider: 'minimax', id: 'MiniMax-M2.5', contextWindow: 128_000 },
      sources: {
        nativeTools,
        mcpEntries: [{ serverName: 'github', tool: mcpTool }],
        threadGoalTools: [makeTool('create_goal')],
        cuRuntimeAvailable: false,
        catalog: { delegationAuthority: true },
      },
      advisorBound: false,
    });
    expect(coderDirect.tools.map((t) => t.def.name)).toEqual([
      'read',
      'write',
      'edit',
      'bash',
      'grep',
      'glob',
      'task',
      'task_output',
      'todowrite',
      'ask_user',
      'expand_evidence',
    ]);
    expect(coderDirect.userPromptPrefix).toBe('');

    const coderPtc = buildLocalTurnToolCatalog({
      sessionId: 'sess-coder-ptc',
      rootContextMode: 'coder',
      ptcEnabled: true,
      llmModel: { provider: 'minimax', id: 'MiniMax-M2.5', contextWindow: 128_000 },
      sources: {
        nativeTools,
        mcpEntries: [{ serverName: 'github', tool: mcpTool }],
        threadGoalTools: [makeTool('create_goal')],
        cuRuntimeAvailable: false,
        catalog: { delegationAuthority: true },
      },
      advisorBound: true,
    });
    expect(coderPtc.tools.map((t) => t.def.name)).toEqual([
      'run_code',
      'task',
      'ask_user',
      'advisor',
      'expand_evidence',
    ]);
    expect(readPtcChildTools(coderPtc.tools)?.map((t) => t.def.name)).toEqual([
      'read',
      'write',
      'edit',
      'bash',
      'grep',
      'glob',
      'task_output',
      'todowrite',
    ]);
  });

  it('omits <agent-context> system reminders in mini and coder during input preparation', async () => {
    const buildSystem = vi.fn(async () => ({
      content: '<agent-context>bloated</agent-context>',
      staticContent: '<agent-context>static bloated</agent-context>',
    }));
    const buildResumedTasks = vi.fn(async () => [
      {
        taskId: 'bg-1',
        resumedFromTaskId: 'bg-0',
        childSessionId: 'child-1',
        status: 'running' as const,
      },
    ]);
    const preparer = new LocalTurnInputPreparer({
      reminders: {
        buildSystem,
        buildBackground: vi.fn(async () => ({ activeTasks: [], completedTasks: [] })),
        confirmBackgroundTaskReads: vi.fn(async () => undefined),
        buildResumedTasks,
      },
      useStaticFirstMessage: true,
    });

    const baseRequest = {
      lease: {
        leaseId: 'lease-1',
        sessionId: 'session-ctx',
        turnId: 'turn-1',
        signal: new AbortController().signal,
      },
      agent: { agentName: 'mavis', systemPrompt: 'base', tools: [] },
      canonicalUserInput: { text: 'fix it', messages: [{ text: 'fix it', attachments: [] }] },
      preparation: {
        agentConfig: { system_prompt: 'base' },
        llm: {
          model: {
            provider: 'minimax',
            id: 'MiniMax-M2.5',
            api: 'anthropic-messages',
            contextWindow: 128_000,
            maxTokens: 8_192,
          } as never,
        },
      },
      provenance: { source: 'api' as const },
      executionMode: 'normal' as const,
      history: [],
    };

    const miniPrepared = await preparer.prepare({
      ...baseRequest,
      session: makeSession({ purpose: MINI_SESSION_PURPOSE }),
    });
    expect(buildSystem).not.toHaveBeenCalled();
    expect(buildResumedTasks).not.toHaveBeenCalled();
    expect(miniPrepared.staticReminderBlock).toBeUndefined();
    expect(miniPrepared.reminderBlocks).toEqual([]);

    const coderPrepared = await preparer.prepare({
      ...baseRequest,
      session: makeSession({ purpose: CODER_SESSION_PURPOSE }),
    });
    expect(buildSystem).not.toHaveBeenCalled();
    expect(buildResumedTasks).toHaveBeenCalledOnce();
    expect(coderPrepared.staticReminderBlock).toBeUndefined();
    expect(coderPrepared.reminderBlocks.join('\n')).toContain('<background-task-resumed>');
  });
});
