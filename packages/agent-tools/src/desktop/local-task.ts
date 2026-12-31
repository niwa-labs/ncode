import {
  bindTool,
  markToolRejection,
  type ToolImpl,
  type ToolResult,
} from '@mavis/agent-core/tools';
import {
  FORK_RECURSION_BLOCKED_CODE,
  FORK_RECURSION_BLOCKED_MESSAGE,
  historyContainsForkBoilerplate,
} from '@mavis/shared';
import type { AgentToolUpdateCallback } from '@earendil-works/pi-agent-core';

import { LocalTaskToolDef, type LocalTaskToolInput } from './builtin-defs.js';
import { formatLocalTaskParentReport } from './task-verification.js';
import type {
  LocalPluginSubagentPresentation,
  LocalRuntimeToolContext,
  LocalTaskAdapter,
  LocalTaskBackgroundStartResult,
  LocalTaskForegroundWaitResult,
  LocalTaskRunResult,
} from './types.js';
import { withPluginHookCompatibleToolResponse } from '../plugin-hooks/vendor-tool-response.js';

export interface LocalTaskInputValidationError {
  readonly code: 'INVALID_ARGUMENT';
  readonly message: string;
}

/**
 * Two-layer call-time guard detecting execution inside a forked subagent:
 * 1. Primary (compaction-resistant): `ctx.isForkChild === true` from session metadata.
 * 2. Fallback: exact string check for `<fork-boilerplate>` in canonical user history.
 */
export function isForkChildContext(ctx: LocalRuntimeToolContext): boolean {
  if (ctx.isForkChild === true) return true;
  if (ctx.forkBoilerplateInHistory === true) return true;
  return historyContainsForkBoilerplate(ctx.canonicalHistory);
}

/**
 * Validates `fork` / `agent_name` / `model` / `effort` parameter combinations
 * for the `task` tool.
 */
export function validateLocalTaskInput(
  input: LocalTaskToolInput,
): LocalTaskInputValidationError | undefined {
  const agentName = typeof input.agent_name === 'string' ? input.agent_name.trim() : '';
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  const effort = typeof input.effort === 'string' ? input.effort.trim() : '';

  if (input.fork === true) {
    if (agentName.length > 0) {
      return {
        code: 'INVALID_ARGUMENT',
        message:
          "fork: true cannot be combined with agent_name. Forked subagents clone the parent session's exact system prompt and tools instead of launching a fresh named role. Omit agent_name to fork, or set fork: false for a fresh named agent.",
      };
    }
    if (model.length > 0 || effort.length > 0) {
      return {
        code: 'INVALID_ARGUMENT',
        message:
          'fork: true cannot be combined with model or effort. Forked subagents inherit the parent session exact model and effort to share the warm prompt cache; omit model and effort, or set fork: false for a fresh child with a different model or effort.',
      };
    }
    return undefined;
  }

  if (agentName.length === 0) {
    return {
      code: 'INVALID_ARGUMENT',
      message:
        'agent_name is required when fork is false or omitted. Pass an agent_name for a fresh role-based worker, or set fork: true to fork the current session.',
    };
  }
  return undefined;
}

@bindTool(LocalTaskToolDef)
export class LocalTaskTool implements ToolImpl<
  typeof LocalTaskToolDef.schema,
  LocalRuntimeToolContext
> {
  constructor(private readonly adapter: LocalTaskAdapter) {}

  async execute(
    ctx: LocalRuntimeToolContext,
    input: LocalTaskToolInput,
    signal?: AbortSignal,
    onUpdate?: AgentToolUpdateCallback<Record<string, unknown>>,
  ): Promise<ToolResult> {
    if (signal?.aborted) throw new Error('Operation aborted');
    if (isForkChildContext(ctx)) {
      const text = `<task_error code="${FORK_RECURSION_BLOCKED_CODE}">${FORK_RECURSION_BLOCKED_MESSAGE}</task_error>`;
      return markToolRejection(
        {
          tool_name: LocalTaskToolDef.name,
          text,
          content: [{ type: 'text', text }],
          details: {
            ...(input.agent_name !== undefined ? { agent_name: input.agent_name } : {}),
            ...(input.fork === true ? { fork: true } : {}),
            status: 'rejected',
            error_code: FORK_RECURSION_BLOCKED_CODE,
            error_message: FORK_RECURSION_BLOCKED_MESSAGE,
          },
          isError: true,
        },
        'business',
      );
    }

    const validationError = validateLocalTaskInput(input);
    if (validationError) {
      const text = `<task_error code="${validationError.code}">${validationError.message}</task_error>`;
      return markToolRejection(
        {
          tool_name: LocalTaskToolDef.name,
          text,
          content: [{ type: 'text', text }],
          details: {
            ...(input.agent_name !== undefined ? { agent_name: input.agent_name } : {}),
            ...(input.fork === true ? { fork: true } : {}),
            status: 'invalid_argument',
            error_code: validationError.code,
            error_message: validationError.message,
          },
          isError: true,
        },
        'validation',
      );
    }

    if (input.run_in_background === true && ctx.canConsumeBackgroundTaskOutput !== true) {
      const text =
        '<task_error>Background task execution requires native task_output. This Turn is missing task_output, so asynchronous task execution cannot be started. Set run_in_background=false to run the task in the foreground.</task_error>';
      return {
        tool_name: LocalTaskToolDef.name,
        text,
        content: [{ type: 'text', text }],
        details: {
          ...(input.agent_name !== undefined ? { agent_name: input.agent_name } : {}),
          ...(input.fork === true ? { fork: true } : {}),
          status: 'background_output_unavailable',
          error_code: 'TASK_BACKGROUND_OUTPUT_UNAVAILABLE',
        },
        isError: true,
      };
    }

    const runInBackground =
      input.run_in_background === undefined
        ? ctx.canConsumeBackgroundTaskOutput === true
        : input.run_in_background;
    if (runInBackground) {
      const started = await this.adapter.startBackground(ctx, input, signal);
      if (started.status !== 'started' || !started.taskId) {
        const errorMessage = started.errorMessage ?? 'Local background task failed to start';
        const text = `<task_error${taskIdAttribute(started.taskId)}${sessionIdAttribute(started.subSessionId)}${errorCodeAttribute(started.errorCode)}>${errorMessage}</task_error>`;
        const failedStart: ToolResult = {
          tool_name: LocalTaskToolDef.name,
          text,
          content: [{ type: 'text', text }],
          details: {
            ...(input.agent_name !== undefined ? { agent_name: input.agent_name } : {}),
            ...(input.fork === true ? { fork: true } : {}),
            ...(started.resolvedAgentName
              ? { resolved_agent_name: started.resolvedAgentName }
              : {}),
            ...(started.agentDisplayName ? { agent_display_name: started.agentDisplayName } : {}),
            ...pluginSubagentDetails(started.pluginSubagent),
            status: started.status,
            ...(started.taskId ? { task_id: started.taskId } : {}),
            ...(started.subSessionId ? { sub_session_id: started.subSessionId } : {}),
            ...(started.subTurnId ? { sub_turn_id: started.subTurnId } : {}),
            ...(started.errorCode ? { error_code: started.errorCode } : {}),
          },
          isError: true,
        };
        return started.errorCode === 'SUBAGENT_CONCURRENCY_LIMIT' ||
          started.errorCode === FORK_RECURSION_BLOCKED_CODE
          ? markToolRejection(failedStart, 'business')
          : failedStart;
      }

      const text = formatExplicitBackgroundNote({
        taskId: started.taskId,
        ...(started.subSessionId !== undefined ? { subSessionId: started.subSessionId } : {}),
        ...(started.concurrency !== undefined ? { concurrency: started.concurrency } : {}),
      });
      const result: ToolResult = {
        tool_name: LocalTaskToolDef.name,
        text,
        content: [{ type: 'text', text }],
        details: {
          ...(input.agent_name !== undefined ? { agent_name: input.agent_name } : {}),
          ...(input.fork === true ? { fork: true } : {}),
          ...(started.resolvedAgentName ? { resolved_agent_name: started.resolvedAgentName } : {}),
          ...(started.agentDisplayName ? { agent_display_name: started.agentDisplayName } : {}),
          ...pluginSubagentDetails(started.pluginSubagent),
          status: 'started',
          task_id: started.taskId,
          execution_mode: 'background',
          reason: 'run_in_background',
          ...(started.subSessionId ? { sub_session_id: started.subSessionId } : {}),
          ...(started.subTurnId ? { sub_turn_id: started.subTurnId } : {}),
          ...(started.concurrency
            ? {
                active_child_tasks: started.concurrency.active,
                child_task_limit: started.concurrency.limit,
              }
            : {}),
        },
      };
      return started.subSessionId
        ? withPluginHookCompatibleToolResponse(result, {
            status: 'async_launched',
            agentId: started.subSessionId,
            description: input.description,
            prompt: input.prompt,
          })
        : result;
    }

    if (this.adapter.runReactiveForeground) {
      const wait = await this.adapter.runReactiveForeground(ctx, input, signal);
      if (wait.kind === 'backgrounded') return this.backgroundedResult(wait, input);
      return this.completedResult(wait.result, input);
    }

    const run = await this.adapter.runForeground(ctx, input, signal, (child) => {
      const label = input.agent_name ?? (input.fork === true ? 'forked worker' : 'worker');
      onUpdate?.({
        content: [{ type: 'text', text: `Started task for ${label}.` }],
        details: {
          ...(input.agent_name !== undefined ? { agent_name: input.agent_name } : {}),
          ...(input.fork === true ? { fork: true } : {}),
          ...(child.resolvedAgentName ? { resolved_agent_name: child.resolvedAgentName } : {}),
          ...(child.agentDisplayName ? { agent_display_name: child.agentDisplayName } : {}),
          ...pluginSubagentDetails(child.pluginSubagent),
          status: 'started',
          sub_session_id: child.subSessionId,
          sub_turn_id: child.subTurnId,
        },
      });
    });
    return this.completedResult(run, input);
  }
  /** The release branch: the single `<task_background>` note of the wait (§2.2). */
  private backgroundedResult(
    wait: Extract<LocalTaskForegroundWaitResult, { kind: 'backgrounded' }>,
    input: LocalTaskToolInput,
  ): ToolResult {
    const text = formatReleasedBackgroundNote(wait);
    const result: ToolResult = {
      tool_name: LocalTaskToolDef.name,
      text,
      content: [{ type: 'text', text }],
      details: {
        ...(input.agent_name !== undefined ? { agent_name: input.agent_name } : {}),
        ...(input.fork === true ? { fork: true } : {}),
        status: 'backgrounded',
        task_id: wait.taskId,
        execution_mode: 'background',
        reason: wait.reason,
        automatic_notification: true,
        task_status: wait.taskStatus,
        ...(wait.subSessionId ? { sub_session_id: wait.subSessionId } : {}),
        ...(wait.subTurnId ? { sub_turn_id: wait.subTurnId } : {}),
      },
    };
    return wait.subSessionId
      ? withPluginHookCompatibleToolResponse(result, {
          status: 'async_launched',
          agentId: wait.subSessionId,
          description: input.description,
          prompt: input.prompt,
        })
      : result;
  }

  private completedResult(run: LocalTaskRunResult, input: LocalTaskToolInput): ToolResult {
    if (run.status !== 'succeeded') {
      const errorMessage = run.errorMessage ?? 'Agent task failed';
      const text = `<task_error${taskIdAttribute(run.taskId)}${sessionIdAttribute(run.subSessionId)}${errorCodeAttribute(run.errorCode)}>\n${formatLocalTaskParentReport(
        {
          ...run,
          errorMessage,
        },
      )}\n</task_error>`;
      const failedRun: ToolResult = {
        tool_name: LocalTaskToolDef.name,
        text,
        content: [{ type: 'text', text }],
        details: {
          ...(input.agent_name !== undefined ? { agent_name: input.agent_name } : {}),
          ...(input.fork === true ? { fork: true } : {}),
          ...(run.agentDisplayName ? { agent_display_name: run.agentDisplayName } : {}),
          ...pluginSubagentDetails(run.pluginSubagent),
          status: run.status,
          ...(run.taskId ? { task_id: run.taskId } : {}),
          ...(run.subSessionId ? { sub_session_id: run.subSessionId } : {}),
          ...(run.subTurnId ? { sub_turn_id: run.subTurnId } : {}),
          ...(run.eventCount !== undefined ? { event_count: run.eventCount } : {}),
          requested_agent_name: run.requestedAgentName,
          ...(run.resolvedAgentName ? { resolved_agent_name: run.resolvedAgentName } : {}),
          ...(run.finalText !== undefined ? { final_text: run.finalText } : {}),
          ...(run.verification ? { verification: run.verification } : {}),
          error_message: errorMessage,
          ...(run.errorCode ? { error_code: run.errorCode } : {}),
          ...savedPtcScriptDetails(run),
        },
        isError: true,
      };
      return run.errorCode === 'SUBAGENT_CONCURRENCY_LIMIT' ||
        run.errorCode === FORK_RECURSION_BLOCKED_CODE
        ? markToolRejection(failedRun, 'business')
        : failedRun;
    }

    const text = `<task_result${taskIdAttribute(run.taskId)}${sessionIdAttribute(run.subSessionId)}>\n${formatLocalTaskParentReport(run)}\n</task_result>`;
    const result: ToolResult = {
      tool_name: LocalTaskToolDef.name,
      text,
      content: [{ type: 'text', text }],
      details: {
        ...(input.agent_name !== undefined ? { agent_name: input.agent_name } : {}),
        ...(input.fork === true ? { fork: true } : {}),
        ...(run.agentDisplayName ? { agent_display_name: run.agentDisplayName } : {}),
        ...pluginSubagentDetails(run.pluginSubagent),
        status: 'succeeded',
        ...(run.taskId ? { task_id: run.taskId } : {}),
        ...(run.subSessionId ? { sub_session_id: run.subSessionId } : {}),
        ...(run.subTurnId ? { sub_turn_id: run.subTurnId } : {}),
        ...(run.eventCount !== undefined ? { event_count: run.eventCount } : {}),
        requested_agent_name: run.requestedAgentName,
        ...(run.resolvedAgentName ? { resolved_agent_name: run.resolvedAgentName } : {}),
        ...(run.finalText !== undefined ? { final_text: run.finalText } : {}),
        ...(run.verification ? { verification: run.verification } : {}),
        ...savedPtcScriptDetails(run),
      },
    };
    return run.subSessionId
      ? withPluginHookCompatibleToolResponse(result, {
          status: 'completed',
          agentId: run.subSessionId,
          content: [{ type: 'text', text: run.finalText ?? '' }],
        })
      : result;
  }
}

/**
 * The scripts the child saved, for the parent Turn's save metric. A failed or
 * aborted run carries them too: the files are already on disk.
 */
function pluginSubagentDetails(pluginSubagent: LocalPluginSubagentPresentation | undefined): {
  readonly plugin_name?: string;
  readonly plugin_icon_url?: string;
  readonly plugin_dark_icon_url?: string;
} {
  if (!pluginSubagent) return {};
  return {
    plugin_name: pluginSubagent.pluginName,
    ...(pluginSubagent.iconUrl ? { plugin_icon_url: pluginSubagent.iconUrl } : {}),
    ...(pluginSubagent.darkIconUrl ? { plugin_dark_icon_url: pluginSubagent.darkIconUrl } : {}),
  };
}

function savedPtcScriptDetails(run: LocalTaskRunResult): {
  readonly saved_ptc_scripts?: readonly { readonly path: string; readonly scope: string }[];
} {
  return run.savedPtcScripts?.length
    ? {
        saved_ptc_scripts: run.savedPtcScripts.map((script) => ({
          path: script.path,
          scope: script.scope,
        })),
      }
    : {};
}

/**
 * The first receipt carries both handles: `task_id` drives task_query /
 * task_output / task_stop, `session_id` drives session send.
 */
function taskIdAttribute(taskId: string | undefined): string {
  return taskId ? ` task_id="${escapeXmlAttribute(taskId)}"` : '';
}

function sessionIdAttribute(sessionId: string | undefined): string {
  return sessionId ? ` session_id="${escapeXmlAttribute(sessionId)}"` : '';
}

const ACTIVE_STATUSES: ReadonlySet<string> = new Set(['queued', 'running', 'stopping']);

function taskStatusAttribute(status: string): string {
  return ` status="${escapeXmlAttribute(status)}"`;
}

function concurrencyAttributes(concurrency: LocalTaskBackgroundStartResult['concurrency']): string {
  return concurrency
    ? ` active_child_tasks="${String(concurrency.active)}" child_task_limit="${String(concurrency.limit)}"`
    : '';
}

function errorCodeAttribute(errorCode: string | undefined): string {
  return errorCode ? ` code="${escapeXmlAttribute(errorCode)}"` : '';
}

/**
 * The explicit `run_in_background=true` receipt (§2.2): same reason family as
 * a release but a different trigger, so it never mentions a user message.
 */
export function formatExplicitBackgroundNote(started: {
  taskId: string;
  subSessionId?: string;
  concurrency?: LocalTaskBackgroundStartResult['concurrency'];
}): string {
  return `<task_background task_id="${escapeXmlAttribute(started.taskId)}" execution_mode="background" reason="run_in_background" automatic_notification="true"${sessionIdAttribute(started.subSessionId)}${concurrencyAttributes(started.concurrency)}>\nStarted background task ${started.taskId}. The owning conversation will automatically resume when it finishes unless the user explicitly stops it; the completion notice will carry the full output, so do not call task_output with waiting unless the user explicitly asked you to wait for this task's completion in this turn. Use task_query/task_output to inspect it early and task_stop to cancel it.\n</task_background>`;
}

/**
 * The single `<task_background>` note of a released foreground wait (§2.2,
 * verbatim body): the task tool-call result IS the launch/release
 * acknowledgment, not the child's final answer.
 */
export function formatReleasedBackgroundNote(
  wait: Extract<LocalTaskForegroundWaitResult, { kind: 'backgrounded' }>,
): string {
  const stillActive = ACTIVE_STATUSES.has(wait.taskStatus);
  const lines: string[] = [];
  if (wait.reason === 'owner_input') {
    lines.push('The user sent a new message, so this task was moved to the background.');
  }
  if (stillActive) {
    lines.push(
      `Task ${wait.taskId} is still queued or running; it has not been canceled or completed.`,
    );
  } else {
    lines.push(
      `Task ${wait.taskId} already reached a terminal status (${wait.taskStatus}) before the move; its completion notice is pending and will be delivered automatically.`,
    );
  }
  if (wait.reason === 'owner_input') {
    lines.push(
      "Respond to the user's latest message now. The task's terminal status will be delivered automatically to this conversation, starting a new turn if needed.",
    );
  } else {
    lines.push(
      'The task continues to run. Its terminal status will be delivered automatically to this conversation, starting a new turn if needed.',
    );
  }
  lines.push(
    'Do not wait, sleep, or repeatedly poll for this task. Use task_query/task_output only when the user asks for its current state or when a completion notice arrives. Use task_stop to cancel this task, or task_append to send it additional instructions.',
  );
  lines.push(
    'Do not repeat this task merely because it moved to the background. Avoid conflicting changes while it is still running.',
  );
  return `<task_background task_id="${escapeXmlAttribute(wait.taskId)}" execution_mode="background" reason="${escapeXmlAttribute(wait.reason)}" automatic_notification="true"${taskStatusAttribute(wait.taskStatus)}${sessionIdAttribute(wait.subSessionId)}>\n${lines.join('\n')}\n</task_background>`;
}

function escapeXmlAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}
