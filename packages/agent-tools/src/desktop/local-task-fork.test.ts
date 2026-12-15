import { describe, expect, it, vi } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import {
  FORK_BOILERPLATE_OPEN_TAG,
  FORK_RECURSION_BLOCKED_CODE,
  FORK_RECURSION_BLOCKED_MESSAGE,
  buildForkedChildDirectivePrompt,
} from '@mavis/shared';

import {
  LOCAL_TASK_TOOL_DESCRIPTION,
  LocalTaskToolDef,
  type LocalTaskToolInput,
} from './builtin-defs.js';
import { LocalTaskTool, isForkChildContext, validateLocalTaskInput } from './local-task.js';
import { LocalTaskAppendTool } from './local-task-append.js';
import type {
  LocalRuntimeToolContext,
  LocalTaskAdapter,
  LocalTaskAppendAdapter,
} from './types.js';

function makeContext(overrides: Partial<LocalRuntimeToolContext> = {}): LocalRuntimeToolContext {
  return {
    sessionId: 'sess-1',
    turnId: 'turn-1',
    toolCallId: 'call-1',
    canConsumeBackgroundTaskOutput: true,
    ...overrides,
  };
}

function makeTaskAdapter(): {
  adapter: LocalTaskAdapter;
  runForeground: ReturnType<typeof vi.fn>;
  startBackground: ReturnType<typeof vi.fn>;
} {
  const runForeground = vi.fn(async () => ({
    status: 'succeeded' as const,
    requestedAgentName: 'fork',
    resolvedAgentName: 'mavis',
    taskId: 'task-fg-1',
    subSessionId: 'child-fg-1',
    subTurnId: 'subturn-fg-1',
    finalText: 'done foreground',
  }));
  const startBackground = vi.fn(async () => ({
    status: 'started' as const,
    taskId: 'task-bg-1',
    subSessionId: 'child-bg-1',
    subTurnId: 'subturn-bg-1',
  }));
  return {
    adapter: { runForeground, startBackground },
    runForeground,
    startBackground,
  };
}

describe('LocalTaskTool fork: true schema and validation', () => {
  it('documents forked context mode in LOCAL_TASK_TOOL_DESCRIPTION and allows omitting agent_name in schema', () => {
    expect(LOCAL_TASK_TOOL_DESCRIPTION).toContain('## Forked context (fork: true)');
    expect(LOCAL_TASK_TOOL_DESCRIPTION).toContain('warm KV prompt cache');
    expect(
      Value.Check(LocalTaskToolDef.schema, {
        description: 'Inspect parser edge cases',
        prompt: 'Inspect src/parser.ts and report all error handling paths.',
        fork: true,
      }),
    ).toBe(true);
    expect(
      Value.Check(LocalTaskToolDef.schema, {
        description: 'Inspect parser edge cases',
        prompt: 'Inspect src/parser.ts and report all error handling paths.',
        fork: true,
        run_in_background: true,
      }),
    ).toBe(true);
  });

  it('accepts fork: true without agent_name/model/effort in both foreground and background modes', async () => {
    const { adapter, runForeground, startBackground } = makeTaskAdapter();
    const tool = new LocalTaskTool(adapter);

    const fg = await tool.execute(makeContext(), {
      description: 'Forked fg check',
      prompt: 'Check build config',
      fork: true,
      run_in_background: false,
    });
    expect(fg.isError).not.toBe(true);
    expect(runForeground).toHaveBeenCalledOnce();
    expect(fg.details).toMatchObject({ fork: true, status: 'succeeded' });

    const bg = await tool.execute(makeContext(), {
      description: 'Forked bg check',
      prompt: 'Check tests',
      fork: true,
      run_in_background: true,
    });
    expect(bg.isError).not.toBe(true);
    expect(startBackground).toHaveBeenCalledOnce();
    expect(bg.details).toMatchObject({ fork: true, status: 'started', task_id: 'task-bg-1' });
  });

  it('rejects fork: true with explicit model, effort, or non-empty agent_name', async () => {
    const { adapter, runForeground, startBackground } = makeTaskAdapter();
    const tool = new LocalTaskTool(adapter);

    const invalidCases: Array<{ label: string; input: LocalTaskToolInput; expectedText: string }> = [
      {
        label: 'explicit model',
        input: {
          description: 'Fork with model',
          prompt: 'Do work',
          fork: true,
          model: 'minimax/MiniMax-M3',
        },
        expectedText: 'model or effort',
      },
      {
        label: 'explicit effort',
        input: {
          description: 'Fork with effort',
          prompt: 'Do work',
          fork: true,
          effort: 'high',
        },
        expectedText: 'model or effort',
      },
      {
        label: 'non-empty agent_name',
        input: {
          description: 'Fork with agent_name',
          prompt: 'Do work',
          fork: true,
          agent_name: 'explore',
        },
        expectedText: 'cannot be combined with agent_name',
      },
    ];

    for (const testCase of invalidCases) {
      const err = validateLocalTaskInput(testCase.input);
      expect(err, testCase.label).toBeDefined();
      expect(err?.code).toBe('INVALID_ARGUMENT');
      expect(err?.message).toContain(testCase.expectedText);

      const res = await tool.execute(makeContext(), testCase.input);
      expect(res.isError, testCase.label).toBe(true);
      expect(res.text).toContain('INVALID_ARGUMENT');
      expect(res.text).toContain(testCase.expectedText);
    }

    expect(runForeground).not.toHaveBeenCalled();
    expect(startBackground).not.toHaveBeenCalled();
  });

  it('still requires non-empty agent_name when fork is false or omitted', async () => {
    const { adapter, runForeground, startBackground } = makeTaskAdapter();
    const tool = new LocalTaskTool(adapter);

    for (const input of [
      { description: 'Fresh worker', prompt: 'Do work' },
      { description: 'Fresh worker', prompt: 'Do work', fork: false },
      { description: 'Fresh worker', prompt: 'Do work', agent_name: '   ' },
    ] satisfies LocalTaskToolInput[]) {
      const err = validateLocalTaskInput(input);
      expect(err?.code).toBe('INVALID_ARGUMENT');
      expect(err?.message).toContain('agent_name is required');

      const res = await tool.execute(makeContext(), input);
      expect(res.isError).toBe(true);
      expect(res.text).toContain('INVALID_ARGUMENT');
    }

    expect(runForeground).not.toHaveBeenCalled();
    expect(startBackground).not.toHaveBeenCalled();
  });
});

describe('FORK_RECURSION_BLOCKED call-time guard', () => {
  it('blocks task and task_append via primary compaction-resistant isForkChild metadata flag even with empty history', async () => {
    const { adapter, runForeground, startBackground } = makeTaskAdapter();
    const taskTool = new LocalTaskTool(adapter);
    const appendAdapter: LocalTaskAppendAdapter = {
      append: vi.fn(async () => ({ taskId: 'task-1', mode: 'steered' as const })),
    };
    const appendTool = new LocalTaskAppendTool(appendAdapter);

    // Simulates post-compaction state where `<fork-boilerplate>` is no longer in history,
    // yet session metadata flag `isForkChild` persists.
    const compactedForkCtx = makeContext({
      isForkChild: true,
      forkBoilerplateInHistory: false,
      canonicalHistory: [],
    });

    const taskRes = await taskTool.execute(compactedForkCtx, {
      description: 'Nested fork attempt',
      prompt: 'Try delegating again',
      fork: true,
    });
    expect(taskRes.isError).toBe(true);
    expect(taskRes.details).toMatchObject({ error_code: FORK_RECURSION_BLOCKED_CODE });
    expect(taskRes.text).toContain(FORK_RECURSION_BLOCKED_CODE);
    expect(taskRes.text).toContain(FORK_RECURSION_BLOCKED_MESSAGE);
    expect(runForeground).not.toHaveBeenCalled();
    expect(startBackground).not.toHaveBeenCalled();

    const appendRes = await appendTool.execute(compactedForkCtx, {
      task_id: 'task-1',
      content: 'more instructions',
    });
    expect(appendRes.isError).toBe(true);
    expect(appendRes.details).toMatchObject({ code: FORK_RECURSION_BLOCKED_CODE });
    expect(appendRes.text).toContain(FORK_RECURSION_BLOCKED_CODE);
    expect(appendAdapter.append).not.toHaveBeenCalled();
  });

  it('blocks task via fallback exact <fork-boilerplate> check in canonical user history', async () => {
    const { adapter, runForeground, startBackground } = makeTaskAdapter();
    const taskTool = new LocalTaskTool(adapter);

    const historyFallbackCtx = makeContext({
      isForkChild: false,
      canonicalHistory: [
        {
          message_id: 'm1',
          turn_id: 't1',
          message: {
            role: 'user',
            content: [{ type: 'text', text: buildForkedChildDirectivePrompt('Analyze logs') }],
          },
        },
      ],
    });
    expect(isForkChildContext(historyFallbackCtx)).toBe(true);

    const res = await taskTool.execute(historyFallbackCtx, {
      description: 'Nested delegation',
      prompt: 'Delegate to explore',
      agent_name: 'explore',
    });
    expect(res.isError).toBe(true);
    expect(res.details).toMatchObject({ error_code: FORK_RECURSION_BLOCKED_CODE });
    expect(res.text).toContain(FORK_RECURSION_BLOCKED_MESSAGE);
    expect(runForeground).not.toHaveBeenCalled();
    expect(startBackground).not.toHaveBeenCalled();
  });

  it('blocks task when forkBoilerplateInHistory precomputed flag is true', async () => {
    const { adapter } = makeTaskAdapter();
    const taskTool = new LocalTaskTool(adapter);
    const res = await taskTool.execute(
      makeContext({ forkBoilerplateInHistory: true }),
      {
        description: 'Nested delegation',
        prompt: 'Delegate',
        agent_name: 'worker',
      },
    );
    expect(res.isError).toBe(true);
    expect(res.details).toMatchObject({ error_code: FORK_RECURSION_BLOCKED_CODE });
  });

  it('does NOT false-positive when <fork-boilerplate> appears only in toolResult or assistant messages', () => {
    const parentReadingSourceCtx = makeContext({
      canonicalHistory: [
        {
          message_id: 'm-tool',
          turn_id: 't1',
          message: {
            role: 'toolResult',
            toolCallId: 'call-read-1',
            toolName: 'read',
            content: [
              {
                type: 'text',
                text: `export const FORK_BOILERPLATE_OPEN_TAG = '${FORK_BOILERPLATE_OPEN_TAG}';`,
              },
            ],
            isError: false,
          },
        },
        {
          message_id: 'm-asst',
          turn_id: 't1',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: `I saw ${FORK_BOILERPLATE_OPEN_TAG} in fork-task.ts.` }],
          },
        },
      ],
    });

    expect(isForkChildContext(parentReadingSourceCtx)).toBe(false);
  });
});
