import { describe, expect, it } from 'vitest';

import type { BackgroundTask } from '@mavis/background-task';

import { LocalTaskOutputTool, TASK_POLLING_NO_PROGRESS_CODE } from './local-task-control.js';
import type { LocalRuntimeToolContext, LocalTaskControlAdapter } from './types.js';

/**
 * The task_output receipt of the owner-input early release (owner bug
 * 2026-11-06): a wait released by an accepted owner input is an ordinary
 * toolResult that names the release, the still-running task and the automatic
 * full-output notice — the model answers the owner now instead of re-waiting.
 */

const context: LocalRuntimeToolContext = {
  sessionId: 'owner-session',
  turnId: 'owner-turn-1',
  toolCallId: 'call_out_1',
};

const runningTask: BackgroundTask = {
  taskId: 'bg_wake_1',
  ownerSessionId: 'owner-session',
  kind: 'subagent',
  status: 'running',
  description: 'Long child',
  createdAt: 1_000,
  updatedAt: 1_000,
};

function adapterWith(
  read: Partial<Awaited<ReturnType<LocalTaskControlAdapter['readOutput']>>>,
): LocalTaskControlAdapter {
  return {
    get: async () => runningTask,
    list: async () => ({ items: [] }),
    readOutput: async () => ({
      content: 'output so far',
      nextOffset: 13,
      status: 'running',
      task: runningTask,
      timedOut: false,
      ...read,
    }),
    stop: async () => runningTask,
  };
}

describe('LocalTaskOutputTool owner-input release receipt', () => {
  it('a released wait names the release, the background continuation and the notice', async () => {
    const tool = new LocalTaskOutputTool(
      adapterWith({ releasedFromOwnerInput: true }),
    );
    const result = await tool.execute(context, { task_id: 'bg_wake_1', wait_ms: 30_000 });
    expect(result.text).toContain('<task_output status="running">');
    expect(result.text).toContain(
      'The user sent a new message while this read was waiting, so the wait returned early with the output so far.',
    );
    expect(result.text).toContain(
      'do not re-issue a waiting read — its completion notice will arrive automatically with the full output',
    );
    expect(result.details).toMatchObject({
      task_id: 'bg_wake_1',
      status: 'running',
      released: 'owner_input',
      timed_out: false,
    });
    expect(result.programmatic?.completeness).toEqual({ truncated: false });
  });

  it('a normal wait or timeout carries no release marker', async () => {
    const tool = new LocalTaskOutputTool(adapterWith({ timedOut: true }));
    const result = await tool.execute(context, { task_id: 'bg_wake_1', wait_ms: 30_000 });
    expect(result.text).not.toContain('returned early');
    expect(result.details).not.toHaveProperty('released');
    expect(result.details).toMatchObject({ status: 'running', timed_out: true });
    expect(result.programmatic?.completeness).toEqual({ truncated: false });
  });

  it('reports truncated completeness when task_output read is truncated', async () => {
    const tool = new LocalTaskOutputTool(adapterWith({ truncated: true }));
    const result = await tool.execute(context, { task_id: 'bg_wake_1' });
    expect(result.programmatic?.completeness).toEqual({ truncated: true });
  });

  it('batch wait receipt surfaces releasedFromOwnerInput hint and marker', async () => {
    const adapter: LocalTaskControlAdapter = {
      ...adapterWith({}),
      waitTasks: async (_ctx, ids) => ({
        tasks: ids.map((id) => ({
          task_id: id,
          kind: 'bash' as const,
          status: 'running' as const,
          output_bytes: 4,
        })),
        allTerminal: false,
        timedOut: false,
        releasedFromOwnerInput: true,
      }),
    };
    const tool = new LocalTaskOutputTool(adapter);
    const result = await tool.execute(context, { task_ids: ['bg_batch_1'], wait_ms: 30_000 });
    expect(result.text).toContain('batch wait was in flight');
    expect(result.details).toMatchObject({ released: 'owner_input', timed_out: false });
    expect(result.programmatic?.data).toMatchObject({ released: 'owner_input', timed_out: false });
  });
});

describe('LocalTaskOutputTool batch wait & PTC no-progress batch guard', () => {
  it('returns INVALID_ARGUMENT when neither task_id nor task_ids is provided', async () => {
    const tool = new LocalTaskOutputTool(adapterWith({}));
    const result = await tool.execute(context, {});
    expect(result.isError).toBe(true);
    expect(result.text).toBe(
      '<task_error>Provide task_id to read one task output, or task_ids to wait on multiple tasks.</task_error>',
    );
    expect(result.details).toMatchObject({ is_error: true, errorCode: 'INVALID_ARGUMENT' });
  });

  it('merges task_id with task_ids, trims and deduplicates preserving order, and rejects >32 ids', async () => {
    const calls: Array<{ ids: readonly string[]; waitMs?: number }> = [];
    const adapter: LocalTaskControlAdapter = {
      ...adapterWith({}),
      waitTasks: async (_ctx, ids, opts) => {
        calls.push({ ids, waitMs: opts?.waitMs });
        return {
          tasks: ids.map((id) => ({
            task_id: id,
            kind: 'bash' as const,
            status: 'succeeded' as const,
            output_bytes: 12,
            ended_at_ms: 2_000,
          })),
          allTerminal: true,
          timedOut: false,
        };
      },
    };
    const tool = new LocalTaskOutputTool(adapter);
    const result = await tool.execute(context, {
      task_id: '  t1 ',
      task_ids: ['t2', 't1', ' ', 't3', 't2'],
    });
    expect(result.isError).not.toBe(true);
    expect(calls).toEqual([{ ids: ['t1', 't2', 't3'], waitMs: 30_000 }]);
    expect(result.text).toContain('<task_output_batch all_terminal="true" timed_out="false">');
    expect(result.text).toContain(
      'Call task_output({ task_id }) to read the output body of a finished task when needed.',
    );
    expect(result.details).toMatchObject({
      task_ids: ['t1', 't2', 't3'],
      all_terminal: true,
      timed_out: false,
      effective_wait_ms: 30_000,
      wait_ms_clamped: false,
    });
    expect(result.programmatic?.data).toMatchObject({
      task_ids: ['t1', 't2', 't3'],
      all_terminal: true,
      timed_out: false,
      effective_wait_ms: 30_000,
      wait_ms_clamped: false,
    });

    const tooMany = Array.from({ length: 33 }, (_, i) => `task-${i}`);
    const rejected = await tool.execute(context, { task_ids: tooMany });
    expect(rejected.isError).toBe(true);
    expect(rejected.details).toMatchObject({ is_error: true, errorCode: 'INVALID_ARGUMENT' });
  });

  it('clamps wait_ms > 30000 and emits a clamp hint on batch timeout', async () => {
    const adapter: LocalTaskControlAdapter = {
      ...adapterWith({}),
      waitTasks: async (_ctx, ids, opts) => {
        expect(opts?.waitMs).toBe(30_000);
        return {
          tasks: ids.map((id) => ({
            task_id: id,
            kind: 'bash' as const,
            status: 'running' as const,
            output_bytes: 5,
          })),
          allTerminal: false,
          timedOut: true,
        };
      },
    };
    const tool = new LocalTaskOutputTool(adapter);
    const result = await tool.execute(context, { task_ids: ['t1'], wait_ms: 99_999 });
    expect(result.details).toMatchObject({
      effective_wait_ms: 30_000,
      wait_ms_clamped: true,
      timed_out: true,
    });
    expect(result.text).toContain('<task_output_hint>');
    expect(result.text).toContain('30000 ms');
  });

  it('falls back to readOutput polling when backend lacks waitTasks', async () => {
    let polls = 0;
    const adapter: LocalTaskControlAdapter = {
      get: async (_ctx, id) => ({
        ...runningTask,
        taskId: id,
        kind: 'bash',
        status: polls >= 1 ? 'succeeded' : 'running',
        ...(polls >= 1 ? { endedAt: 3_000 } : {}),
      }),
      list: async () => ({ items: [] }),
      readOutput: async (_ctx, _id, opts) => {
        polls += 1;
        return {
          content: 'abc',
          nextOffset: (opts?.offset ?? 0) + 3,
          truncated: false,
          status: polls >= 2 ? 'succeeded' : 'running',
        };
      },
      stop: async () => runningTask,
    };
    const tool = new LocalTaskOutputTool(adapter);
    const result = await tool.execute(context, { task_ids: ['t1'], wait_ms: 200 });
    expect(result.details).toMatchObject({
      all_terminal: true,
      timed_out: false,
      tasks: [
        expect.objectContaining({
          task_id: 't1',
          status: 'succeeded',
        }),
      ],
    });
  });

  it('guards PTC batch waits: hints on 2nd unchanged call and fails immediately on 3rd without sleeping', async () => {
    const waitMsSeen: number[] = [];
    const adapter: LocalTaskControlAdapter = {
      ...adapterWith({}),
      waitTasks: async (_ctx, ids, opts) => {
        waitMsSeen.push(opts?.waitMs ?? -1);
        return {
          tasks: ids.map((id) => ({
            task_id: id,
            kind: 'bash' as const,
            status: 'running' as const,
            output_bytes: 10,
          })),
          allTerminal: false,
          timedOut: opts?.waitMs !== 0,
        };
      },
    };
    const tool = new LocalTaskOutputTool(adapter);
    const ptcCtx: LocalRuntimeToolContext = {
      ...context,
      parentToolCallId: 'run-code-1',
    };

    const first = await tool.execute(ptcCtx, { task_ids: ['b', 'a'], wait_ms: 10_000 });
    expect(first.isError).not.toBe(true);
    expect(first.text).not.toContain('Batch task statuses are unchanged');

    const second = await tool.execute(ptcCtx, { task_ids: ['a', 'b'], wait_ms: 10_000 });
    expect(second.isError).not.toBe(true);
    expect(second.text).toContain('Batch task statuses are unchanged since the previous check');

    const third = await tool.execute(ptcCtx, { task_ids: ['a', 'b'], wait_ms: 10_000 });
    expect(third.isError).toBe(true);
    expect(third.details).toMatchObject({
      ok: false,
      errorCode: TASK_POLLING_NO_PROGRESS_CODE,
      effective_wait_ms: 0,
    });
    expect(third.programmatic?.errorCode).toBe(TASK_POLLING_NO_PROGRESS_CODE);
    expect(waitMsSeen).toEqual([10_000, 10_000, 0]);
  });

  it('normalizes negative, fractional, non-finite, and oversized wait_ms values to non-negative integers', async () => {
    const singleWaitMs: number[] = [];
    const batchWaitMs: number[] = [];
    const adapter: LocalTaskControlAdapter = {
      ...adapterWith({}),
      readOutput: async (_ctx, _taskId, opts) => {
        singleWaitMs.push(opts?.waitMs ?? -1);
        return { content: 'ok', status: 'succeeded', nextOffset: 2 };
      },
      waitTasks: async (_ctx, ids, opts) => {
        batchWaitMs.push(opts?.waitMs ?? -1);
        return {
          tasks: ids.map((id) => ({
            task_id: id,
            kind: 'bash' as const,
            status: 'succeeded' as const,
            output_bytes: 2,
          })),
          allTerminal: true,
          timedOut: false,
        };
      },
    };
    const tool = new LocalTaskOutputTool(adapter);

    const neg = await tool.execute(context, { task_id: 'task-1', wait_ms: -50 });
    expect(neg.details).toMatchObject({ effective_wait_ms: 0, wait_ms_clamped: false });

    const frac = await tool.execute(context, { task_id: 'task-1', wait_ms: 125.9 });
    expect(frac.details).toMatchObject({ effective_wait_ms: 125, wait_ms_clamped: false });

    const over = await tool.execute(context, { task_id: 'task-1', wait_ms: 45_000.5 });
    expect(over.details).toMatchObject({ effective_wait_ms: 30_000, wait_ms_clamped: true });

    const nanSingle = await tool.execute(context, { task_id: 'task-1', wait_ms: Number.NaN });
    expect(nanSingle.details).toMatchObject({ effective_wait_ms: 0, wait_ms_clamped: false });

    const infSingle = await tool.execute(context, {
      task_id: 'task-1',
      wait_ms: Number.POSITIVE_INFINITY,
    });
    expect(infSingle.details).toMatchObject({ effective_wait_ms: 0, wait_ms_clamped: false });

    const negBatch = await tool.execute(context, { task_ids: ['task-1'], wait_ms: -10 });
    expect(negBatch.details).toMatchObject({ effective_wait_ms: 0, wait_ms_clamped: false });

    const fracBatch = await tool.execute(context, { task_ids: ['task-1'], wait_ms: 99.8 });
    expect(fracBatch.details).toMatchObject({ effective_wait_ms: 99, wait_ms_clamped: false });

    const overBatch = await tool.execute(context, { task_ids: ['task-1'], wait_ms: 60_000 });
    expect(overBatch.details).toMatchObject({ effective_wait_ms: 30_000, wait_ms_clamped: true });

    const infBatch = await tool.execute(context, {
      task_ids: ['task-1'],
      wait_ms: Number.POSITIVE_INFINITY,
    });
    expect(infBatch.details).toMatchObject({ effective_wait_ms: 30_000, wait_ms_clamped: false });

    expect(singleWaitMs).toEqual([0, 125, 30_000, 0, 0]);
    expect(batchWaitMs).toEqual([0, 99, 30_000, 30_000]);
  });
});
