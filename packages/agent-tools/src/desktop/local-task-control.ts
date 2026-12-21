import {
  bindTool,
  withProgrammaticResult,
  type ToolImpl,
  type ToolResult,
} from '@mavis/agent-core/tools';
import {
  isActiveTaskStatus,
  isTerminalTaskStatus,
  type BackgroundTask,
  type TaskQuery,
} from '@mavis/background-task';

import {
  LocalTaskOutputToolDef,
  LocalTaskQueryToolDef,
  LocalTaskStopToolDef,
  type LocalTaskOutputToolInput,
  type LocalTaskQueryToolInput,
  type LocalTaskStopToolInput,
} from './builtin-defs.js';
import type {
  LocalRuntimeToolContext,
  LocalTaskBatchWaitItem,
  LocalTaskBatchWaitResult,
  LocalTaskControlAdapter,
  LocalTaskOutputReadResult,
} from './types.js';
import { formatBashExecutionOutcome, readBashExecutionOutcome } from './local-bash-result.js';
import { isPtcChildCall } from './output-limit.js';
import { withDesktopCompletenessReport } from './ptc-result-projection.js';

export const TASK_POLLING_NO_PROGRESS_CODE = 'TASK_POLLING_NO_PROGRESS';

const MAX_TASK_OUTPUT_WAIT_MS = 30_000;

function normalizeTaskOutputWaitMs(
  requestedWaitMs: number | undefined,
  defaultWaitMs: number,
): { readonly effectiveWaitMs: number; readonly waitMsClamped: boolean } {
  const raw = requestedWaitMs ?? defaultWaitMs;
  const finite = Number.isFinite(raw) ? raw : defaultWaitMs;
  const effectiveWaitMs = Math.min(Math.max(0, Math.floor(finite)), MAX_TASK_OUTPUT_WAIT_MS);
  const waitMsClamped = Number.isFinite(raw) && raw > MAX_TASK_OUTPUT_WAIT_MS;
  return { effectiveWaitMs, waitMsClamped };
}
const MAX_TASK_OUTPUT_BATCH_IDS = 32;
const BATCH_FALLBACK_MIN_POLL_INTERVAL_MS = 50;
const BATCH_FALLBACK_MAX_OFFSET_ADVANCES = 8;
const PTC_NO_PROGRESS_READ_LIMIT = 3;
const MAX_TRACKED_TASK_READS = 64;
const MAX_TRACKED_PTC_PROGRAMS = 32;
const MAX_TRACKED_PTC_BATCH_KEYS = 32;

interface LastTaskReadState {
  readonly status: BackgroundTask['status'];
  readonly nextOffset: number;
}

interface PtcTaskReadStreak {
  readonly status: BackgroundTask['status'];
  readonly nextOffset: number;
  readonly noProgressCount: number;
}

interface PtcBatchReadStreak {
  readonly fingerprint: string;
  readonly noProgressCount: number;
}

type NormalizedTaskOutputRequest =
  | { readonly mode: 'batch'; readonly taskIds: readonly string[] }
  | { readonly mode: 'single'; readonly taskId: string }
  | { readonly mode: 'error'; readonly message: string };

@bindTool(LocalTaskQueryToolDef)
export class LocalTaskQueryTool implements ToolImpl<
  typeof LocalTaskQueryToolDef.schema,
  LocalRuntimeToolContext
> {
  constructor(private readonly adapter: LocalTaskControlAdapter) {}

  async execute(ctx: LocalRuntimeToolContext, input: LocalTaskQueryToolInput): Promise<ToolResult> {
    if (input.task_id) {
      const task = await this.adapter.get(ctx, input.task_id);
      if (!task) return notFound(LocalTaskQueryToolDef.name, input.task_id);
      return ok(LocalTaskQueryToolDef.name, renderTask(task), { task: summarizeTask(task) });
    }

    const query: TaskQuery = {
      ownerSessionId: ctx.sessionId,
      ...(input.status ? { statuses: [input.status] } : {}),
    };
    const result = await this.adapter.list(ctx, query);
    const text =
      result.items.length === 0
        ? 'No local background tasks in this session.'
        : result.items.map(renderTask).join('\n');
    return ok(LocalTaskQueryToolDef.name, text, {
      count: result.items.length,
      tasks: result.items.map(summarizeTask),
      ...(result.nextCursor ? { next_cursor: result.nextCursor } : {}),
    });
  }
}

@bindTool(LocalTaskOutputToolDef)
export class LocalTaskOutputTool implements ToolImpl<
  typeof LocalTaskOutputToolDef.schema,
  LocalRuntimeToolContext
> {
  // Keyed per (sessionId, turnId, taskId) so alternating reads of parallel tasks keep independent state.
  private readonly lastReads = new Map<string, LastTaskReadState>();
  // Bounded per-(sessionId, turnId, parentToolCallId) streaks to break no-progress while loops inside run_code.
  private readonly ptcProgramReads = new Map<string, Map<string, PtcTaskReadStreak>>();
  // Bounded per-(sessionId, turnId, parentToolCallId) batch streaks (32 programs × 32 batch keys LRU).
  private readonly ptcProgramBatchReads = new Map<string, Map<string, PtcBatchReadStreak>>();

  constructor(private readonly adapter: LocalTaskControlAdapter) {}

  async execute(
    ctx: LocalRuntimeToolContext,
    input: LocalTaskOutputToolInput,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const normalized = normalizeTaskOutputRequest(input);
    if (normalized.mode === 'error') {
      return invalidArgumentError(LocalTaskOutputToolDef.name, normalized.message);
    }
    if (normalized.mode === 'batch') {
      return this.executeBatchWait(ctx, normalized.taskIds, input.wait_ms, signal);
    }
    return this.executeSingleRead(ctx, normalized.taskId, input, signal);
  }

  private async executeBatchWait(
    ctx: LocalRuntimeToolContext,
    taskIds: readonly string[],
    requestedWaitMs: number | undefined,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const { effectiveWaitMs, waitMsClamped } = normalizeTaskOutputWaitMs(
      requestedWaitMs,
      MAX_TASK_OUTPUT_WAIT_MS,
    );
    const ptcChild = isPtcChildCall(ctx);
    const batchKey = JSON.stringify([...taskIds].sort());
    const priorStreak = ptcChild ? this.getPtcBatchStreak(ctx, batchKey) : undefined;

    let probeResult: (LocalTaskBatchWaitResult & { readonly progressIndeterminate?: boolean }) | undefined;
    if (
      priorStreak &&
      priorStreak.noProgressCount >= PTC_NO_PROGRESS_READ_LIMIT - 1 &&
      !signal?.aborted
    ) {
      const probe = await this.waitTasksWithFallback(ctx, taskIds, { waitMs: 0, signal });
      const probeFingerprint = batchProgressFingerprint(probe.tasks);
      if (
        !probe.allTerminal &&
        probe.progressIndeterminate !== true &&
        probeFingerprint === priorStreak.fingerprint
      ) {
        const nextCount = priorStreak.noProgressCount + 1;
        this.setPtcBatchStreak(ctx, batchKey, {
          fingerprint: probeFingerprint,
          noProgressCount: nextCount,
        });
        return batchPollingNoProgressError(
          LocalTaskOutputToolDef.name,
          taskIds,
          probe.tasks,
          nextCount,
          {
            effective_wait_ms: 0,
            wait_ms_clamped: waitMsClamped,
          },
        );
      }
      probeResult = probe;
    }

    const waitResult =
      probeResult && (probeResult.allTerminal || effectiveWaitMs === 0)
        ? probeResult
        : await this.waitTasksWithFallback(ctx, taskIds, { waitMs: effectiveWaitMs, signal });

    let noProgressHint = '';
    if (!signal?.aborted && ptcChild) {
      const fingerprint = batchProgressFingerprint(waitResult.tasks);
      if (waitResult.allTerminal) {
        this.clearPtcBatchStreak(ctx, batchKey);
      } else if (waitResult.progressIndeterminate === true) {
        this.setPtcBatchStreak(ctx, batchKey, { fingerprint, noProgressCount: 1 });
      } else if (priorStreak && priorStreak.fingerprint === fingerprint) {
        const nextCount = priorStreak.noProgressCount + 1;
        this.setPtcBatchStreak(ctx, batchKey, { fingerprint, noProgressCount: nextCount });
        if (nextCount === PTC_NO_PROGRESS_READ_LIMIT - 1) {
          noProgressHint =
            '<task_output_hint>None of the requested tasks changed status or output since the previous batch wait. ' +
            'Background tasks automatically notify and resume this conversation when they finish — avoid repeated polling loops.</task_output_hint>\n';
        }
      } else {
        this.setPtcBatchStreak(ctx, batchKey, { fingerprint, noProgressCount: 1 });
      }
    }

    const waitLimitHint =
      signal?.aborted || !waitMsClamped || !waitResult.timedOut
        ? ''
        : '<task_output_hint>Your requested wait_ms exceeded 30000 ms and was capped at 30000 ms (30 seconds). This batch wait reached its wait limit; no background task was stopped. Use wait_ms=30000 or less for future waits.</task_output_hint>\n';
    const releasedHint =
      waitResult.releasedFromOwnerInput !== true
        ? ''
        : '<task_output_hint>The user sent a new message while this batch wait was in flight, so the wait returned early with the current task statuses. The tasks keep running in the background; do not re-issue a waiting read — completion notices will arrive automatically. Respond to the user\'s latest message now.</task_output_hint>\n';

    const lines = waitResult.tasks.map((item) => JSON.stringify(item));
    const text = [
      `<task_output_batch all_terminal="${waitResult.allTerminal}" timed_out="${waitResult.timedOut}">`,
      ...(waitLimitHint ? [waitLimitHint.trimEnd()] : []),
      ...(releasedHint ? [releasedHint.trimEnd()] : []),
      ...(noProgressHint ? [noProgressHint.trimEnd()] : []),
      ...lines,
      'Call task_output({ task_id }) to read the output body of a finished task when needed.',
      '</task_output_batch>',
    ].join('\n');

    const data: Record<string, unknown> = {
      task_ids: [...taskIds],
      tasks: [...waitResult.tasks],
      all_terminal: waitResult.allTerminal,
      timed_out: waitResult.timedOut,
      effective_wait_ms: effectiveWaitMs,
      wait_ms_clamped: waitMsClamped,
      ...(waitResult.releasedFromOwnerInput === true ? { released: 'owner_input' } : {}),
    };

    return withProgrammaticResult(
      ok(LocalTaskOutputToolDef.name, text, data),
      { data },
    );
  }

  private async waitTasksWithFallback(
    ctx: LocalRuntimeToolContext,
    taskIds: readonly string[],
    options: { readonly waitMs: number; readonly signal?: AbortSignal },
  ): Promise<LocalTaskBatchWaitResult & { readonly progressIndeterminate?: boolean }> {
    if (typeof this.adapter.waitTasks === 'function') {
      return this.adapter.waitTasks(ctx, taskIds, {
        waitMs: options.waitMs,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    }
    return fallbackWaitTasks(this.adapter, ctx, taskIds, options);
  }

  private async executeSingleRead(
    ctx: LocalRuntimeToolContext,
    taskId: string,
    input: LocalTaskOutputToolInput,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const { effectiveWaitMs, waitMsClamped } = normalizeTaskOutputWaitMs(input.wait_ms, 0);
    const task = await this.adapter.get(ctx, taskId);
    if (!task) {
      this.lastReads.delete(taskReadKey(ctx, taskId));
      this.clearPtcTaskStreak(ctx, taskId);
      return notFound(LocalTaskOutputToolDef.name, taskId, {
        effective_wait_ms: effectiveWaitMs,
        wait_ms_clamped: waitMsClamped,
      });
    }

    const ptcChild = isPtcChildCall(ctx);
    const priorPtcStreak = ptcChild ? this.getPtcTaskStreak(ctx, taskId) : undefined;
    let preRead: LocalTaskOutputReadResult | undefined;
    if (
      priorPtcStreak &&
      priorPtcStreak.noProgressCount >= PTC_NO_PROGRESS_READ_LIMIT - 1 &&
      !signal?.aborted &&
      isActiveTaskStatus(task.status)
    ) {
      const probe = await this.adapter.readOutput(ctx, taskId, {
        offset: priorPtcStreak.nextOffset,
        waitMs: 0,
        ...(signal ? { signal } : {}),
      });
      const probeStatus = probe.status ?? task.status;
      const hasNewOutput =
        (probe.nextOffset !== undefined && probe.nextOffset > priorPtcStreak.nextOffset) ||
        (probe.nextOffset === undefined && Boolean(probe.content));
      if (
        isActiveTaskStatus(probeStatus) &&
        probeStatus === priorPtcStreak.status &&
        !hasNewOutput
      ) {
        const nextCount = priorPtcStreak.noProgressCount + 1;
        this.setPtcTaskStreak(ctx, taskId, {
          status: probeStatus,
          nextOffset: priorPtcStreak.nextOffset,
          noProgressCount: nextCount,
        });
        return pollingNoProgressError(
          LocalTaskOutputToolDef.name,
          taskId,
          probeStatus,
          priorPtcStreak.nextOffset,
          nextCount,
          {
            effective_wait_ms: 0,
            wait_ms_clamped: waitMsClamped,
          },
        );
      }
      if (input.offset === priorPtcStreak.nextOffset) {
        preRead = probe;
      }
    }

    const read =
      preRead ??
      (await this.adapter.readOutput(ctx, taskId, {
        ...(input.offset === undefined ? {} : { offset: input.offset }),
        waitMs: effectiveWaitMs,
        ...(signal ? { signal } : {}),
      }));
    const status = read.status ?? task.status;
    if (!signal?.aborted && ptcChild) {
      this.recordPtcTaskRead(ctx, taskId, status, read.nextOffset);
    }
    const snapshot = read.task ?? task;
    const execution = readBashExecutionOutcome(snapshot.metadata?.bashDetails);
    const output = (snapshot.metadata?.bashDetails as Record<string, unknown> | undefined)?.output;
    const persistenceHint =
      (output as { persistence?: string } | undefined)?.persistence === 'incomplete'
        ? '<task_output_hint>Output persistence is incomplete; this log may be missing command output.</task_output_hint>\n'
        : '';
    const body = read.content || '(no output yet)';
    const cursor = [
      ...(read.nextOffset === undefined ? [] : [`next_offset="${read.nextOffset}"`]),
      ...(read.truncated === undefined ? [] : [`truncated="${read.truncated}"`]),
      ...(read.timedOut === undefined ? [] : [`timed_out="${read.timedOut}"`]),
    ];
    const receipt = cursor.length === 0 ? '' : `<task_output_cursor ${cursor.join(' ')} />\n`;
    const waitLimitHint =
      signal?.aborted || !waitMsClamped || read.timedOut !== true
        ? ''
        : '<task_output_hint>Your requested wait_ms exceeded 30000 ms and was capped at 30000 ms (30 seconds). This output read reached its wait limit; the background task was not stopped. Use wait_ms=30000 or less for future reads.</task_output_hint>\n';
    const releasedHint =
      read.releasedFromOwnerInput !== true
        ? ''
        : '<task_output_hint>The user sent a new message while this read was waiting, so the wait returned early with the output so far. The task keeps running in the background; do not re-issue a waiting read — its completion notice will arrive automatically with the full output. Respond to the user\'s latest message now.</task_output_hint>\n';
    const hint = signal?.aborted ? '' : this.pollingHint(ctx, taskId, { ...read, status });
    const outcome = execution
      ? `<bash_status>${formatBashExecutionOutcome(execution)}</bash_status>\n`
      : '';
    const text = `<task_output status="${status}">\n${receipt}${waitLimitHint}${releasedHint}${persistenceHint}${hint}${outcome}${body}\n</task_output>`;
    const result = ok(LocalTaskOutputToolDef.name, text, {
      task_id: taskId,
      status,
      ...(execution ? { execution } : {}),
      ...(output ? { output } : {}),
      timing:
        (snapshot.metadata?.bashDetails as Record<string, unknown> | undefined)?.timing ??
        snapshot.metadata?.timing,
      effective_wait_ms: effectiveWaitMs,
      wait_ms_clamped: waitMsClamped,
      ...(read.releasedFromOwnerInput === true ? { released: 'owner_input' } : {}),
      ...(read.timedOut === undefined ? {} : { timed_out: read.timedOut }),
      ...(read.nextOffset === undefined ? {} : { next_offset: read.nextOffset }),
      ...(read.truncated === undefined ? {} : { truncated: read.truncated }),
      ...(read.summary ? { summary: read.summary } : {}),
    });
    return result;
  }

  private pollingHint(
    ctx: LocalRuntimeToolContext,
    taskId: string,
    read: LocalTaskOutputReadResult & { status: BackgroundTask['status'] },
  ): string {
    const key = taskReadKey(ctx, taskId);
    const previous = this.lastReads.get(key);
    if (
      !isActiveTaskStatus(read.status) ||
      read.nextOffset === undefined ||
      !Number.isSafeInteger(read.nextOffset) ||
      read.nextOffset < 0
    ) {
      this.lastReads.delete(key);
      return '';
    }
    setBoundedMap(
      this.lastReads,
      key,
      { status: read.status, nextOffset: read.nextOffset },
      MAX_TRACKED_TASK_READS,
    );
    if (
      !previous ||
      previous.status !== read.status ||
      previous.nextOffset !== read.nextOffset ||
      (read.timedOut === true && Boolean(read.content))
    ) {
      return '';
    }
    const nextRead = JSON.stringify({ task_id: taskId, offset: read.nextOffset, wait_ms: 30_000 });
    return (
      '<task_output_hint>Task status and next_offset are unchanged since the previous read. ' +
      `To wait for new output, use task_output(${nextRead}). ` +
      'offset=0 replays existing output and can return immediately even with wait_ms. ' +
      'Avoid repeated immediate checks; continue independent work and wait for the completion notification when available.</task_output_hint>\n'
    );
  }

  private getPtcTaskStreak(
    ctx: LocalRuntimeToolContext,
    taskId: string,
  ): PtcTaskReadStreak | undefined {
    const key = ptcProgramKey(ctx);
    return key ? this.ptcProgramReads.get(key)?.get(taskId) : undefined;
  }

  private setPtcTaskStreak(
    ctx: LocalRuntimeToolContext,
    taskId: string,
    streak: PtcTaskReadStreak,
  ): void {
    const key = ptcProgramKey(ctx);
    if (!key) return;
    let map = this.ptcProgramReads.get(key);
    if (!map) {
      map = new Map<string, PtcTaskReadStreak>();
    }
    map.set(taskId, streak);
    setBoundedMap(this.ptcProgramReads, key, map, MAX_TRACKED_PTC_PROGRAMS);
  }

  private clearPtcTaskStreak(ctx: LocalRuntimeToolContext, taskId: string): void {
    const key = ptcProgramKey(ctx);
    if (!key) return;
    this.ptcProgramReads.get(key)?.delete(taskId);
  }

  private getPtcBatchStreak(
    ctx: LocalRuntimeToolContext,
    batchKey: string,
  ): PtcBatchReadStreak | undefined {
    const programKey = ptcProgramKey(ctx);
    if (!programKey) return undefined;
    const batchMap = this.ptcProgramBatchReads.get(programKey);
    if (!batchMap) return undefined;
    const streak = batchMap.get(batchKey);
    if (!streak) return undefined;
    setBoundedMap(batchMap, batchKey, streak, MAX_TRACKED_PTC_BATCH_KEYS);
    setBoundedMap(this.ptcProgramBatchReads, programKey, batchMap, MAX_TRACKED_PTC_PROGRAMS);
    return streak;
  }

  private setPtcBatchStreak(
    ctx: LocalRuntimeToolContext,
    batchKey: string,
    streak: PtcBatchReadStreak,
  ): void {
    const programKey = ptcProgramKey(ctx);
    if (!programKey) return;
    let batchMap = this.ptcProgramBatchReads.get(programKey);
    if (!batchMap) {
      batchMap = new Map<string, PtcBatchReadStreak>();
    }
    setBoundedMap(batchMap, batchKey, streak, MAX_TRACKED_PTC_BATCH_KEYS);
    setBoundedMap(this.ptcProgramBatchReads, programKey, batchMap, MAX_TRACKED_PTC_PROGRAMS);
  }

  private clearPtcBatchStreak(ctx: LocalRuntimeToolContext, batchKey: string): void {
    const programKey = ptcProgramKey(ctx);
    if (!programKey) return;
    this.ptcProgramBatchReads.get(programKey)?.delete(batchKey);
  }

  private recordPtcTaskRead(
    ctx: LocalRuntimeToolContext,
    taskId: string,
    status: BackgroundTask['status'],
    nextOffset: number | undefined,
  ): void {
    if (
      !isActiveTaskStatus(status) ||
      nextOffset === undefined ||
      !Number.isSafeInteger(nextOffset) ||
      nextOffset < 0
    ) {
      this.clearPtcTaskStreak(ctx, taskId);
      return;
    }
    const prior = this.getPtcTaskStreak(ctx, taskId);
    if (!prior || prior.status !== status || nextOffset > prior.nextOffset) {
      this.setPtcTaskStreak(ctx, taskId, { status, nextOffset, noProgressCount: 1 });
      return;
    }
    this.setPtcTaskStreak(ctx, taskId, {
      status,
      nextOffset,
      noProgressCount: prior.noProgressCount + 1,
    });
  }
}

@bindTool(LocalTaskStopToolDef)
export class LocalTaskStopTool implements ToolImpl<
  typeof LocalTaskStopToolDef.schema,
  LocalRuntimeToolContext
> {
  constructor(private readonly adapter: LocalTaskControlAdapter) {}

  async execute(ctx: LocalRuntimeToolContext, input: LocalTaskStopToolInput): Promise<ToolResult> {
    const task = await this.adapter.stop(ctx, input.task_id, input.reason);
    if (!task) return notFound(LocalTaskStopToolDef.name, input.task_id);
    const stopError =
      task.metadata?.stopError ??
      (task.lastError?.code === 'TASK_STOP_FAILED' ? task.lastError : undefined);
    const message = stopError
      ? `Stop failed for ${input.task_id}: ${(stopError as { message: string }).message}. Process cleanup could not be confirmed.`
      : `Task ${input.task_id} is ${task.status}.`;
    const text = `<task_stop status="${task.status}">\n${message}\n</task_stop>`;
    return {
      ...ok(LocalTaskStopToolDef.name, text, {
        task_id: input.task_id,
        status: task.status,
        ...(stopError ? { stopError } : {}),
      }),
      ...(stopError ? { isError: true } : {}),
    };
  }
}

function renderTask(task: BackgroundTask): string {
  const description = task.description ? ` ${task.description}` : '';
  const sessionId = childSessionId(task);
  const mode = executionMode(task);
  const lineage = [
    ...(sessionId ? [`session_id=${sessionId}`] : []),
    ...(task.parentTaskId ? [`parent_task_id=${task.parentTaskId}`] : []),
    ...(mode ? [`execution_mode=${mode}`] : []),
  ];
  const lineageText = lineage.length === 0 ? '' : ` (${lineage.join(' ')})`;
  const execution = readBashExecutionOutcome(task.metadata?.bashDetails);
  const outcome = execution ? ` — ${formatBashExecutionOutcome(execution)}` : '';
  const output = (task.metadata?.bashDetails as { output?: { persistence?: string } } | undefined)
    ?.output;
  const persistence = output?.persistence === 'incomplete' ? ' — output log incomplete' : '';
  return `- ${task.taskId} [${task.kind}/${task.status}]${description}${lineageText}${outcome}${persistence}`;
}

function summarizeTask(task: BackgroundTask): Record<string, unknown> {
  const sessionId = childSessionId(task);
  const mode = executionMode(task);
  const execution = readBashExecutionOutcome(task.metadata?.bashDetails);
  return {
    task_id: task.taskId,
    kind: task.kind,
    status: task.status,
    ...(execution ? { execution } : {}),
    output: (task.metadata?.bashDetails as Record<string, unknown> | undefined)?.output,
    timing:
      (task.metadata?.bashDetails as Record<string, unknown> | undefined)?.timing ??
      task.metadata?.timing,
    ...(task.metadata?.stopError ? { stopError: task.metadata.stopError } : {}),
    // Handle recovery after the first receipt scrolled out of context. Only a
    // subagent task that really owns a child Session gets a session handle.
    ...(sessionId ? { session_id: sessionId } : {}),
    parent_task_id: task.parentTaskId ?? null,
    ...(mode ? { execution_mode: mode } : {}),
    ...(task.description ? { description: task.description } : {}),
    ...(task.createdAt ? { created_at: task.createdAt } : {}),
    ...(task.endedAt ? { ended_at: task.endedAt } : {}),
    ...(task.lastError ? { last_error: task.lastError.message } : {}),
  };
}

function childSessionId(task: BackgroundTask): string | undefined {
  if (task.kind !== 'subagent') return undefined;
  const sessionId = task.metadata?.childSessionId;
  return typeof sessionId === 'string' && sessionId ? sessionId : undefined;
}

function executionMode(task: BackgroundTask): string | undefined {
  const mode = task.metadata?.executionMode;
  return typeof mode === 'string' && mode ? mode : undefined;
}

/** Successful task-control results also state their completeness for PTC (side channel only). */
function ok(toolName: string, text: string, details: Record<string, unknown>): ToolResult {
  return withDesktopCompletenessReport(toolName, {
    tool_name: toolName,
    text,
    content: [{ type: 'text', text }],
    details,
  });
}

function taskReadKey(ctx: LocalRuntimeToolContext, taskId: string): string {
  return JSON.stringify([ctx.sessionId, ctx.turnId, taskId]);
}

function ptcProgramKey(ctx: LocalRuntimeToolContext): string | undefined {
  return typeof ctx.parentToolCallId === 'string' && ctx.parentToolCallId.length > 0
    ? JSON.stringify([ctx.sessionId, ctx.turnId, ctx.parentToolCallId])
    : undefined;
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function pollingNoProgressError(
  toolName: string,
  taskId: string,
  status: BackgroundTask['status'],
  nextOffset: number,
  readCount: number,
  extraDetails: Record<string, unknown> = {},
): ToolResult {
  const text =
    `Task ${taskId} is still ${status} with no new output after ${readCount} consecutive reads in this run_code call. ` +
    'Background tasks automatically notify and resume this conversation when they finish — do not poll in a loop. ' +
    'Return from run_code now and end your turn to wait for the completion notification.';
  const data = {
    task_id: taskId,
    status,
    next_offset: nextOffset,
  };
  return withProgrammaticResult(
    {
      tool_name: toolName,
      text,
      content: [{ type: 'text', text }],
      isError: true,
      details: {
        ok: false,
        error_code: TASK_POLLING_NO_PROGRESS_CODE,
        errorCode: TASK_POLLING_NO_PROGRESS_CODE,
        ...data,
        ...extraDetails,
      },
    },
    {
      errorCode: TASK_POLLING_NO_PROGRESS_CODE,
      data,
    },
  );
}

function notFound(
  toolName: string,
  taskId: string,
  extraDetails: Record<string, unknown> = {},
): ToolResult {
  const text = `<task_error>Local background task not found: ${taskId}</task_error>`;
  return {
    tool_name: toolName,
    text,
    content: [{ type: 'text', text }],
    details: { task_id: taskId, status: 'not_found', ...extraDetails },
    isError: true,
  };
}

function invalidArgumentError(toolName: string, message: string): ToolResult {
  const text = `<task_error>${message}</task_error>`;
  return withProgrammaticResult(
    {
      tool_name: toolName,
      text,
      content: [{ type: 'text', text }],
      details: { ok: false, errorCode: 'INVALID_ARGUMENT' },
      isError: true,
    },
    { errorCode: 'INVALID_ARGUMENT' },
  );
}

function normalizeTaskOutputRequest(input: LocalTaskOutputToolInput): NormalizedTaskOutputRequest {
  const rawTaskId = typeof input.task_id === 'string' ? input.task_id.trim() : '';
  const hasTaskIds = Array.isArray(input.task_ids) && input.task_ids.length > 0;
  if (hasTaskIds) {
    const merged = rawTaskId ? [rawTaskId, ...input.task_ids!] : [...input.task_ids!];
    const seen = new Set<string>();
    const deduped: string[] = [];
    for (const candidate of merged) {
      if (typeof candidate !== 'string') continue;
      const trimmed = candidate.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      deduped.push(trimmed);
    }
    if (deduped.length === 0) {
      return {
        mode: 'error',
        message: 'Provide task_id to read one task output, or task_ids to wait on multiple tasks.',
      };
    }
    if (deduped.length > MAX_TASK_OUTPUT_BATCH_IDS) {
      return {
        mode: 'error',
        message: `task_ids supports at most ${MAX_TASK_OUTPUT_BATCH_IDS} unique task ids (received ${deduped.length}).`,
      };
    }
    return { mode: 'batch', taskIds: deduped };
  }
  if (rawTaskId) {
    return { mode: 'single', taskId: rawTaskId };
  }
  return {
    mode: 'error',
    message: 'Provide task_id to read one task output, or task_ids to wait on multiple tasks.',
  };
}

function batchProgressFingerprint(tasks: readonly LocalTaskBatchWaitItem[]): string {
  const sorted = [...tasks].sort((a, b) => a.task_id.localeCompare(b.task_id));
  return JSON.stringify(
    sorted.map((item) => [
      item.task_id,
      item.status,
      item.output_bytes ?? 0,
      item.output_truncated === true,
      item.ended_at_ms ?? null,
    ]),
  );
}

function batchPollingNoProgressError(
  toolName: string,
  taskIds: readonly string[],
  tasks: readonly LocalTaskBatchWaitItem[],
  readCount: number,
  extraDetails: Record<string, unknown> = {},
): ToolResult {
  const text =
    `None of the requested tasks (${taskIds.join(', ')}) changed status or output after ${readCount} consecutive batch waits in this run_code call. ` +
    'Background tasks automatically notify and resume this conversation when they finish — do not poll in a loop. ' +
    'Return from run_code now and end your turn to wait for the completion notification.';
  const data = {
    task_ids: [...taskIds],
    tasks: [...tasks],
    all_terminal: false,
    timed_out: false,
    ...extraDetails,
  };
  return withProgrammaticResult(
    {
      tool_name: toolName,
      text,
      content: [{ type: 'text', text }],
      isError: true,
      details: {
        ok: false,
        error_code: TASK_POLLING_NO_PROGRESS_CODE,
        errorCode: TASK_POLLING_NO_PROGRESS_CODE,
        ...data,
      },
    },
    {
      errorCode: TASK_POLLING_NO_PROGRESS_CODE,
      data,
    },
  );
}

async function fallbackWaitTasks(
  adapter: LocalTaskControlAdapter,
  ctx: LocalRuntimeToolContext,
  taskIds: readonly string[],
  options: { readonly waitMs: number; readonly signal?: AbortSignal },
): Promise<LocalTaskBatchWaitResult & { readonly progressIndeterminate?: boolean }> {
  const deadline = Date.now() + options.waitMs;
  const offsets = new Map<string, number>();
  let progressIndeterminate = false;
  let lastItems: LocalTaskBatchWaitItem[] = [];

  const measureTask = async (taskId: string): Promise<{ item: LocalTaskBatchWaitItem; terminal: boolean }> => {
    const task = await adapter.get(ctx, taskId);
    if (!task) {
      return { item: { task_id: taskId, status: 'not_found', output_bytes: 0 }, terminal: true };
    }
    let offset = Math.max(offsets.get(taskId) ?? 0, task.outputRef?.offset ?? 0);
    let truncated = false;
    for (let step = 0; step < BATCH_FALLBACK_MAX_OFFSET_ADVANCES; step += 1) {
      const read = await adapter.readOutput(ctx, taskId, {
        offset,
        waitMs: 0,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (read.nextOffset === undefined) {
        progressIndeterminate = true;
        break;
      }
      const advanced = read.nextOffset > offset;
      offset = Math.max(offset, read.nextOffset);
      truncated = read.truncated === true;
      if (!read.truncated || !advanced) break;
      if (step === BATCH_FALLBACK_MAX_OFFSET_ADVANCES - 1 && read.truncated) {
        progressIndeterminate = true;
      }
    }
    offsets.set(taskId, offset);
    const snapshot = task;
    return {
      terminal: isTerminalTaskStatus(snapshot.status),
      item: {
        task_id: snapshot.taskId,
        kind: snapshot.kind,
        status: snapshot.status,
        ...(snapshot.description ? { description: snapshot.description } : {}),
        ...(truncated ? { output_truncated: true } : { output_bytes: offset }),
        ...(snapshot.endedAt !== undefined ? { ended_at_ms: snapshot.endedAt } : {}),
      },
    };
  };

  for (;;) {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error('Operation aborted');
    }
    progressIndeterminate = false;
    const measured = await Promise.all(taskIds.map((taskId) => measureTask(taskId)));
    lastItems = measured.map((m) => m.item);
    const allTerminal = measured.every((m) => m.terminal);
    if (allTerminal || options.waitMs === 0) {
      return { tasks: lastItems, allTerminal, timedOut: false, progressIndeterminate };
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return { tasks: lastItems, allTerminal: false, timedOut: true, progressIndeterminate };
    }
    await sleepAbortable(Math.min(BATCH_FALLBACK_MIN_POLL_INTERVAL_MS, remainingMs), options.signal);
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Operation aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Operation aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
