import {
  isForkChildContext,
  type LocalRuntimeToolContext,
  type LocalTaskToolInput,
} from '@mavis/agent-tools/desktop';
import {
  FORK_RECURSION_BLOCKED_CODE,
  FORK_RECURSION_BLOCKED_MESSAGE,
  FORK_SYNTHETIC_AGENT_NAME,
  buildForkedChildDirectivePrompt,
  createForkTaskPurpose,
  isForkedTaskSession,
} from '@mavis/shared';

import type { LocalTaskTargetFacts } from '../agent/port.js';
import type { LocalSessionRecord } from '../sessions/controller.js';
import {
  requireTaskConversation,
  type LocalTaskRunnerHostWithSessionLookup,
} from './local-task-host.js';
import { normalizeLocalTaskInput, taskModelSelectionFor } from './local-task-input.js';
import { resolveLocalTaskAgentTarget } from './local-task-subagents.js';

export type PrepareLocalTaskExecutionResult =
  | {
      readonly ok: true;
      readonly taskInput: LocalTaskToolInput;
      readonly conversation: ReturnType<typeof requireTaskConversation>;
      readonly target: LocalTaskTargetFacts;
      readonly taskModelSelection: ReturnType<typeof taskModelSelectionFor>;
    }
  | {
      readonly ok: false;
      readonly requestedAgentName: string;
      readonly errorCode?: string;
      readonly errorMessage: string;
    };

function buildForkedTaskTarget(parentSession: LocalSessionRecord): LocalTaskTargetFacts {
  return {
    requestedName: FORK_SYNTHETIC_AGENT_NAME,
    exactOwnerName: parentSession.agentName,
    resolvedAgentName: parentSession.agentName,
    canonicalViewName: parentSession.agentName,
    trustedBuiltin: true,
    source: 'canonical_name',
  };
}

/**
 * Shared pre-admission guard, input normalization, conversation requirement,
 * and target resolution for foreground, reactive-foreground, and background
 * local task runners.
 */
export async function prepareLocalTaskExecution(input: {
  readonly host: LocalTaskRunnerHostWithSessionLookup;
  readonly parentSession: LocalSessionRecord;
  readonly toolCtx: LocalRuntimeToolContext;
  readonly taskInput: LocalTaskToolInput;
  readonly checkAborted?: () => void;
}): Promise<PrepareLocalTaskExecutionResult> {
  if (isForkChildContext(input.toolCtx) || isForkedTaskSession(input.parentSession)) {
    return {
      ok: false,
      requestedAgentName: input.taskInput.agent_name ?? FORK_SYNTHETIC_AGENT_NAME,
      errorCode: FORK_RECURSION_BLOCKED_CODE,
      errorMessage: FORK_RECURSION_BLOCKED_MESSAGE,
    };
  }
  const taskInput = normalizeLocalTaskInput(input.taskInput);
  const conversation = requireTaskConversation(input.host);
  const target =
    taskInput.fork === true
      ? buildForkedTaskTarget(input.parentSession)
      : await resolveLocalTaskAgentTarget(
          input.host,
          taskInput.agent_name,
          input.toolCtx.pluginAgents,
        );
  input.checkAborted?.();
  if (!target) {
    const requestedName = taskInput.agent_name ?? '';
    return {
      ok: false,
      requestedAgentName: requestedName,
      errorMessage: `Unknown agent: ${requestedName}`,
    };
  }
  return {
    ok: true,
    taskInput,
    conversation,
    target,
    taskModelSelection: taskModelSelectionFor(taskInput),
  };
}

async function createForkedTaskChildSession(input: {
  readonly host: LocalTaskRunnerHostWithSessionLookup;
  readonly parentSession: LocalSessionRecord;
  readonly toolCtx: LocalRuntimeToolContext;
  readonly taskId: string;
  readonly taskInput: LocalTaskToolInput;
}): Promise<LocalSessionRecord> {
  if (!input.host.forkTaskSession) {
    throw new Error(
      'Forked task execution (fork: true) requires the durable local-runtime fork service, which is unavailable on this host.',
    );
  }
  const { child } = await input.host.forkTaskSession({
    operationId: `fork-task:${input.taskId}`,
    parentSessionId: input.parentSession.sessionId,
    parentTurnId: input.toolCtx.turnId,
    ...(input.toolCtx.toolCallId ? { toolCallId: input.toolCtx.toolCallId } : {}),
    title: input.taskInput.description,
    purpose: createForkTaskPurpose({
      parentTurnId: input.toolCtx.turnId,
      identifier: input.toolCtx.toolCallId ?? input.taskId,
    }),
  });
  return child;
}

/**
 * Creates a task child session either by forking the active parent turn
 * (`fork: true`) or by spawning a fresh branch session that inherits parent
 * permission and PTC modes.
 */
export async function createLocalTaskChildSession(input: {
  readonly host: LocalTaskRunnerHostWithSessionLookup;
  readonly parentSession: LocalSessionRecord;
  readonly toolCtx: LocalRuntimeToolContext;
  readonly taskId: string;
  readonly taskInput: LocalTaskToolInput;
  readonly target: LocalTaskTargetFacts;
  readonly taskModelSelection?: ReturnType<typeof taskModelSelectionFor>;
  readonly freshPurpose: string;
}): Promise<LocalSessionRecord> {
  if (input.taskInput.fork === true) {
    return createForkedTaskChildSession({
      host: input.host,
      parentSession: input.parentSession,
      toolCtx: input.toolCtx,
      taskId: input.taskId,
      taskInput: input.taskInput,
    });
  }
  const childSession = await input.host.agentRoutes.createSession({
    // Upstream runs plugin-declared delegates under the builtin `worker`
    // role; the declaration itself rides into the binding capture.
    agentName: input.target.pluginAgent ? 'worker' : input.target.resolvedAgentName,
    ...(input.target.pluginAgent ? { taskPluginAgent: input.target.pluginAgent } : {}),
    workspaceDir: input.parentSession.workspaceDir || input.host.resolveDefaultWorkspaceDir(),
    sessionType: 'branch',
    sessionKind: 'task',
    parentSessionId: input.parentSession.sessionId,
    title: input.taskInput.description,
    visibility: 'hidden',
    purpose: input.freshPurpose,
    runLocation: input.parentSession.runLocation,
    appMode: input.parentSession.appMode,
    isDefaultWorkspace: input.parentSession.isDefaultWorkspace,
    ...(input.taskModelSelection ? { taskModelSelection: input.taskModelSelection } : {}),
  });
  input.host.sessionPermissionModes?.inherit(
    childSession.sessionId,
    input.parentSession.sessionId,
  );
  input.host.sessionPtcModes?.inherit(
    childSession.sessionId,
    input.parentSession.sessionId,
  );
  return childSession;
}

export function buildTaskChildPrompt(
  taskInput: LocalTaskToolInput,
  pluginStartContext: string | undefined,
): string {
  const basePrompt =
    taskInput.fork === true
      ? buildForkedChildDirectivePrompt(taskInput.prompt)
      : taskInput.prompt;
  return pluginStartContext?.trim()
    ? `${basePrompt}\n\n<plugin-hook-context>\n${pluginStartContext.trim()}\n</plugin-hook-context>`
    : basePrompt;
}
