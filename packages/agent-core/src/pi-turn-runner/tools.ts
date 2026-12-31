import path from 'node:path';
import type {
  AfterToolCallContext,
  AfterToolCallResult,
  Agent,
  AgentTool,
  AgentToolResult,
  BeforeToolCallContext,
} from '@earendil-works/pi-agent-core';
// Port-mode (W01): the pin's coding-agent export map exposes only `.` and
// `./rpc-entry`; the tool factories moved to the package root.
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
} from '@earendil-works/pi-coding-agent';
import { validateToolArguments, type ToolCall } from '@earendil-works/pi-ai';
import { createBashEnvSpawnHook, resolveBashEnvPolicy } from '../bash-subprocess-env.js';
import { isFlightRecorderEnabled, recordFlightEvent } from '@mavis/logging';
import type { TSchema } from '@sinclair/typebox';
import {
  coerceRuntimeToolScalars,
  createToolArgumentValidationError,
  findInvalidRuntimeToolScalars,
  formatToolValidationError,
} from '../tools/input-validation.js';
import {
  isTurnStoppingToolResultDetails,
  isTurnTerminatingToolResultDetails,
  isWaitingForUserToolResultDetails,
} from '../tools/turn-termination.js';
import {
  markToolErrorKind,
  readToolErrorKind,
  readToolRejectionReason,
  toolResultIsError,
  type ToolRejectionReason,
} from '../tools/result-error.js';
import { steerInterruptibleSignal } from '../tools/steer-interruption.js';
import { isAnswersWithoutRunning } from '../tools/define.js';
import { attachHostToolReminders, readHostToolReminders } from '../tools/host-reminders.js';
import type { RuntimeTool, ToolExecutionContext, ToolResult } from '../tools/index.js';
import type { NestedToolEventSink, RuntimeToolSource } from '../tools/types.js';
import type { turnState } from './turn.js';

type SourcedAgentTool = AgentTool<any> & {
  source?: RuntimeToolSource;
  /** RuntimeTool.answersWithoutRunning: readable by Host hooks, inert to Pi. */
  answersWithoutRunning?: true;
};
type ToolCallContextWithSource<TContext extends { toolCall: { name: string } }> = TContext & {
  toolCall: TContext['toolCall'] & { source?: RuntimeToolSource };
};

const afterToolErrorOrigins = new WeakMap<AfterToolCallResult, 'tool' | 'hook'>();
const answersWithoutRunningCallIdsByTurn = new WeakMap<turnState, Set<string>>();
const bypassedRefusalCallIdsByTurn = new WeakMap<turnState, Set<string>>();

/**
 * Registers a dynamically resolved tool call ID (from `resolveMissingTool`) so
 * `beforeToolCall` can bypass permission prompts strictly for that single call
 * when the resolved tool carries the unforgeable host-internal refusal brand.
 */
export function registerResolvedAnswersWithoutRunning(
  turn: turnState,
  toolCallId: string,
  tool: RuntimeTool,
): void {
  if (!isAnswersWithoutRunning(tool)) return;
  let set = answersWithoutRunningCallIdsByTurn.get(turn);
  if (!set) {
    set = new Set<string>();
    answersWithoutRunningCallIdsByTurn.set(turn, set);
  }
  set.add(toolCallId);
}

/**
 * Reads whether `setToolHooks`'s `afterToolCall` set `isError` from the tool's
 * own details (`'tool'`) or from a host after-tool hook (`'hook'`).
 */
export function readAfterToolErrorOrigin(
  patch: AfterToolCallResult | undefined,
): 'tool' | 'hook' | undefined {
  return patch ? afterToolErrorOrigins.get(patch) : undefined;
}

export function newTools<TCtx extends ToolExecutionContext>(
  cwd: string,
  bound: readonly RuntimeTool<TSchema, TCtx>[],
  ctx: TCtx,
  options: {
    disableBuiltinFallback?: boolean;
    readAssistantMessageId?: () => string | undefined;
    /** Merged into every per-call context so host tools can report nested children. */
    nestedToolEvents?: NestedToolEventSink;
    onToolRejected?: (toolCallId: string, reason: ToolRejectionReason) => void;
  } = {},
): AgentTool<any>[] {
  const seen = new Set<string>();
  const out: AgentTool<any>[] = [];
  for (const b of bound) {
    if (seen.has(b.def.name)) {
      throw new Error(`PiTurnRunner: duplicate tool name '${b.def.name}'`);
    }
    seen.add(b.def.name);
    out.push(
      newRuntimeTool(
        b,
        ctx,
        options.readAssistantMessageId,
        undefined,
        options.onToolRejected,
        options.nestedToolEvents,
      ),
    );
  }
  if (!options.disableBuiltinFallback) {
    if (!seen.has('read')) out.push(withFallbackExecutionMode(createReadTool(cwd), 'parallel'));
    if (!seen.has('write')) out.push(withFallbackExecutionMode(createWriteTool(cwd), 'sequential'));
    if (!seen.has('edit')) out.push(withFallbackExecutionMode(createEditTool(cwd), 'sequential'));
    if (!seen.has('bash')) {
      // Builtin fallback path must apply the same env sanitizer as
      // LocalBashTool and the background executor — no side door
      // (bash-tool-optimization.md §2.2).
      //
      // This is the ONE spawn site that keeps `resolveBashEnvPolicy()` as a
      // default instead of a caller-supplied policy: it is unreachable in
      // production (the local registry always binds LocalBashTool, and both
      // local-runtime-v2 and cloud-task set disableBuiltinFallback), and
      // agent-core cannot depend on the host's shim-aware policy without
      // breaking the src boundary (no node:fs here). If this fallback ever
      // becomes reachable with a dataDir, thread a policy in explicitly.
      const baseSpawnHook = createBashEnvSpawnHook(resolveBashEnvPolicy());
      out.push(
        withFallbackExecutionMode(
          createBashTool(cwd, {
            spawnHook: (spawnContext) => {
              const next = baseSpawnHook(spawnContext);
              if (isFlightRecorderEnabled()) {
                const rawPath = next.env.PATH ?? next.env.Path ?? '';
                const pathHead = rawPath
                  ? rawPath.split(path.delimiter).filter(Boolean).slice(0, 3)
                  : [];
                recordFlightEvent(
                  'bash.spawn',
                  {
                    background: false,
                    shellFamily: process.platform === 'win32' ? 'powershell' : 'posix',
                    rmShimEnabled: pathHead.some(
                      (entry) => path.basename(entry).toLowerCase() === 'shims',
                    ),
                    pathHead,
                    rewritten: false,
                  },
                  { sessionId: ctx.sessionId, turnId: ctx.turnId },
                );
              }
              return next;
            },
          }),
          'sequential',
        ),
      );
    }
  }
  return out;
}

export function setToolHooks(agent: Agent, turn: turnState): void {
  const sourceByToolName = new Map(
    turn.tools
      .map((tool) => [tool.name, readRuntimeToolSource(tool)] as const)
      .filter((entry): entry is readonly [string, RuntimeToolSource] => entry[1] !== undefined),
  );
  for (const tool of [
    ...(turn.input.toolConfig.ptcTools ?? []),
    ...(turn.input.toolConfig.deferredTools ?? []),
  ]) {
    if (tool.source === undefined) continue;
    const existing = sourceByToolName.get(tool.def.name);
    if (existing !== undefined && existing !== tool.source) {
      throw new Error(`PiTurnRunner: conflicting source for hidden tool '${tool.def.name}'`);
    }
    if (existing !== undefined) continue;
    sourceByToolName.set(tool.def.name, tool.source);
  }

  turn.metrics?.enableBeforeToolHookTracking();
  agent.beforeToolCall = async (toolContext, signal) => {
    turn.metrics?.observeToolReachedBeforeHook(toolContext.toolCall.id);
    const parentToolCallId =
      (toolContext as { parentToolCallId?: string }).parentToolCallId ??
      turn.input.toolConfig.context?.parentToolCallId;
    if (
      parentToolCallId === undefined &&
      answersWithoutRunningCallIdsByTurn.get(turn)?.delete(toolContext.toolCall.id) === true
    ) {
      let bypassed = bypassedRefusalCallIdsByTurn.get(turn);
      if (!bypassed) {
        bypassed = new Set<string>();
        bypassedRefusalCallIdsByTurn.set(turn, bypassed);
      }
      bypassed.add(toolContext.toolCall.id);
      return undefined;
    }
    if (turn.hooks.beforeTool.length === 0) return undefined;
    const sourcedContext = attachRuntimeToolSource(toolContext, sourceByToolName);
    for (const hook of turn.hooks.beforeTool) {
      const result = await hook(sourcedContext, signal ?? turn.input.signal);
      if (sourcedContext.args !== toolContext.args) {
        toolContext.args = sourcedContext.args;
      }
      if (result?.block) {
        if (result.terminateAgent === true) {
          turn.metrics?.observeToolBatchTerminatedByHook();
        }
        const rejection = readToolRejectionReason(result);
        if (rejection) {
          turn.metrics?.markToolCallRejected(toolContext.toolCall.id, rejection);
        }
        if (turn.hooks.onStepEnd.length > 0 && result.blockedBy) {
          turn.blockedToolCalls.push({
            toolCallId: toolContext.toolCall.id,
            blockedBy: result.blockedBy,
          });
        }
        return result;
      }
    }
    return undefined;
  };

  if (turn.hooks.onToolExecutionStart.length > 0) {
    agent.onToolExecutionStart = (toolContext) => {
      const sourcedContext = attachRuntimeToolSource(toolContext, sourceByToolName);
      for (const hook of turn.hooks.onToolExecutionStart) hook(sourcedContext);
    };
  }

  agent.afterToolCall = async (toolContext, signal) => {
    if (bypassedRefusalCallIdsByTurn.get(turn)?.delete(toolContext.toolCall.id) === true) {
      return toolResultErrorPatch(toolContext);
    }
    const baseContext = attachRuntimeToolSource(toolContext, sourceByToolName);
    let merged = toolResultErrorPatch(toolContext);
    let errorOrigin: 'tool' | 'hook' | undefined =
      merged?.isError !== undefined ? 'tool' : undefined;
    const mustTerminatePtcOuter = isPtcOuterTermination(turn, toolContext);
    let currentContext = merged ? applyToolResult(baseContext, merged) : baseContext;
    for (const hook of turn.hooks.afterTool) {
      const patch = await hook(currentContext, signal ?? turn.input.signal);
      if (!patch) continue;
      if (patch.isError !== undefined) {
        errorOrigin = 'hook';
      }
      if (patch.terminateAgent === true) {
        turn.metrics?.observeToolBatchTerminatedByHook();
      }
      const rejection = readToolRejectionReason(patch);
      if (rejection) {
        turn.metrics?.markToolCallRejected(toolContext.toolCall.id, rejection);
      }
      merged = mergeToolResult(merged, patch);
      // Apply the CUMULATIVE merge (not the single patch) so the chained view
      // matches exactly what the pin's finalize step will do with the merged
      // override — including the content↔structuredContent drop rule.
      currentContext = applyToolResult(baseContext, merged);
    }
    if (mustTerminatePtcOuter) {
      merged = mergeToolResult(merged, { terminateAgent: true });
    }
    if (merged && errorOrigin !== undefined) {
      afterToolErrorOrigins.set(merged, errorOrigin);
    }
    return merged;
  };
}

function withFallbackExecutionMode(
  tool: AgentTool<any>,
  executionMode: NonNullable<AgentTool['executionMode']>,
): AgentTool<any> {
  return { ...tool, executionMode: tool.executionMode ?? executionMode };
}

export interface RuntimeToolResultObserver {
  onResult(result: ToolResult): void;
  onError(error: unknown): void;
}

export function newRuntimeTool<TCtx extends ToolExecutionContext>(
  b: RuntimeTool<TSchema, TCtx>,
  ctx: TCtx,
  readAssistantMessageId?: () => string | undefined,
  observer?: RuntimeToolResultObserver,
  onToolRejected?: (toolCallId: string, reason: ToolRejectionReason) => void,
  nestedToolEvents?: NestedToolEventSink,
): AgentTool<any> {
  const tool: SourcedAgentTool = {
    name: b.def.name,
    label: b.def.label ?? b.def.name,
    description: b.def.description,
    parameters: b.def.schema as AgentTool['parameters'],
    prepareArguments: ((args: unknown) => {
      const prepared = b.def.prepareArguments ? b.def.prepareArguments(args) : args;
      const coerced = coerceRuntimeToolScalars(b.def.schema, prepared);
      const invalidScalars = findInvalidRuntimeToolScalars(b.def.schema, coerced);
      if (invalidScalars.length > 0) {
        const baseMessage =
          `Validation failed for tool "${b.def.name}":\n` +
          `${invalidScalars.map((issue) => `  - ${issue}`).join('\n')}\n\n` +
          `Received arguments:\n${JSON.stringify(coerced, null, 2)}`;
        throw createToolArgumentValidationError(
          formatToolValidationError(b.def.name, b.def.schema, coerced, baseMessage),
        );
      }
      try {
        validateToolArguments(
          {
            name: b.def.name,
            description: b.def.description,
            parameters: b.def.schema as AgentTool['parameters'],
          },
          {
            type: 'toolCall',
            id: '',
            name: b.def.name,
            arguments: coerced as ToolCall['arguments'],
          },
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.startsWith('Validation failed for tool ')) {
          throw createToolArgumentValidationError(
            formatToolValidationError(b.def.name, b.def.schema, coerced, message),
          );
        }
        throw error;
      }
      return coerced;
    }) as AgentTool['prepareArguments'],
    executionMode: b.def.executionMode ?? 'sequential',
    // W04 pin tool contract: expose the programmatic result schema.
    ...(b.def.outputSchema ? { outputSchema: b.def.outputSchema } : {}),
    ...(b.source !== undefined ? { source: b.source } : {}),
    ...(isAnswersWithoutRunning(b) ? { answersWithoutRunning: true as const } : {}),
    async execute(
      toolCallId,
      params,
      signal,
      onUpdate,
    ): Promise<AgentToolResult<Record<string, unknown>>> {
      const input = (
        typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {}
      ) as never;
      const assistantMessageId = readAssistantMessageId?.();
      const callCtx = {
        ...ctx,
        toolCallId,
        ...(assistantMessageId ? { assistantMessageId } : {}),
        ...(nestedToolEvents ? { nestedToolEvents } : {}),
      } as TCtx;
      const steering = b.def.interruptOnSteer ? callCtx.userSteering : undefined;
      const settled = steering ? new AbortController() : undefined;
      const toolSignal =
        steering && settled ? steerInterruptibleSignal(signal, steering, settled.signal) : signal;
      let result: ToolResult;
      try {
        result = await b.impl.execute(callCtx, input, toolSignal, onUpdate);
      } catch (error) {
        const rejection = readToolRejectionReason(error);
        if (rejection) onToolRejected?.(toolCallId, rejection);
        // Pi keeps only the message of a thrown error; PTC may still need the
        // raw protocol error attached to it. The error propagates unchanged.
        observer?.onError(error);
        throw error;
      } finally {
        settled?.abort();
      }
      const rejection = readToolRejectionReason(result);
      if (rejection) onToolRejected?.(toolCallId, rejection);
      observer?.onResult(result);
      const explicitErrorKind = readToolErrorKind(result);
      // `programmatic` is intentionally dropped here: model calls never carry it.
      const agentResult: AgentToolResult<Record<string, unknown>> = {
        content: result.content as AgentToolResult<Record<string, unknown>>['content'],
        details: toolResultDetails(result.details, result.isError),
        ...(result.isError !== undefined ? { isError: result.isError } : {}),
        ...(result.terminate !== undefined ? { terminate: result.terminate } : {}),
        ...(result.structuredContent !== undefined
          ? { structuredContent: result.structuredContent }
          : {}),
        ...(result.usage !== undefined ? { usage: result.usage } : {}),
      };
      const adapted = explicitErrorKind
        ? markToolErrorKind(agentResult, explicitErrorKind)
        : agentResult;
      // A Host tool may attach Host-only reminders under the host symbol;
      // Pi and hook object spreads preserve enumerable symbol properties, so
      // the ingress layer can consume and remove them before history.
      const hostReminders = readHostToolReminders(result);
      return hostReminders.length > 0 ? attachHostToolReminders(adapted, hostReminders) : adapted;
    },
  };
  return tool;
}

const newTool = newRuntimeTool;

/**
 * Whether Pi will treat this tool result as failed. Mirrors
 * `toolResultErrorPatch` on the details this adapter produces, so the PTC
 * executor can tell the tool's own error state from one a hook changed.
 */
export function runtimeToolResultIsError(result: ToolResult): boolean {
  return toolResultIsError(result);
}
function readRuntimeToolSource(tool: AgentTool): RuntimeToolSource | undefined {
  const source = (tool as { source?: unknown }).source;
  return source === 'builtin' || source === 'builtin-matrix' || source === 'configured'
    ? source
    : undefined;
}

function attachRuntimeToolSource<TContext extends BeforeToolCallContext | AfterToolCallContext>(
  toolContext: TContext,
  sourceByToolName: ReadonlyMap<string, RuntimeToolSource>,
): TContext {
  const source = sourceByToolName.get(toolContext.toolCall.name);
  if (!source) return toolContext;
  const sourced: ToolCallContextWithSource<TContext> = {
    ...toolContext,
    toolCall: {
      ...toolContext.toolCall,
      source,
    },
  };
  return sourced;
}

function mergeToolResult(
  base: AfterToolCallResult | undefined,
  patch: AfterToolCallResult,
): AfterToolCallResult {
  return {
    ...(base ?? {}),
    ...(patch.content !== undefined ? { content: patch.content } : {}),
    ...(patch.details !== undefined ? { details: patch.details } : {}),
    ...(patch.isError !== undefined ? { isError: patch.isError } : {}),
    ...(patch.terminate !== undefined ? { terminate: patch.terminate } : {}),
    ...(patch.terminateAgent !== undefined ? { terminateAgent: patch.terminateAgent } : {}),
    ...(patch.usage !== undefined ? { usage: patch.usage } : {}),
    ...(patch.structuredContent !== undefined
      ? { structuredContent: patch.structuredContent }
      : {}),
  };
}

function applyToolResult(
  context: AfterToolCallContext,
  patch: AfterToolCallResult,
): AfterToolCallContext {
  const nextResult: AgentToolResult<unknown> = {
    ...context.result,
    ...(patch.content !== undefined ? { content: patch.content } : {}),
    ...(patch.details !== undefined ? { details: patch.details } : {}),
    ...(patch.terminate !== undefined ? { terminate: patch.terminate } : {}),
    ...(patch.usage !== undefined ? { usage: patch.usage } : {}),
  };
  // Pin override semantics: content replaced without structuredContent drops the
  // structured content — it may no longer match the new content.
  if (patch.structuredContent !== undefined) {
    nextResult.structuredContent = patch.structuredContent;
  } else if (patch.content !== undefined) {
    delete nextResult.structuredContent;
  }
  return {
    ...context,
    result: nextResult,
    isError: patch.isError ?? context.isError,
  };
}

function toolResultErrorPatch(context: AfterToolCallContext): AfterToolCallResult | undefined {
  if (context.isError || !isRecord(context.result?.details)) {
    return undefined;
  }
  // Pi reported no error: the details decide, by the rule every host shares.
  return toolResultIsError({ details: context.result.details }) ? { isError: true } : undefined;
}

function isPtcOuterTermination(turn: turnState, context: AfterToolCallContext): boolean {
  const details = context.result.details;
  const stopsForUser =
    isTurnStoppingToolResultDetails(details) && isWaitingForUserToolResultDetails(details);
  if (
    context.toolCall.name !== 'run_code' ||
    turn.input.toolConfig.ptcTools === undefined ||
    (!isTurnTerminatingToolResultDetails(details) && !stopsForUser)
  ) {
    return false;
  }
  return (
    turn.input.toolConfig.tools?.some(
      (tool) => tool.def.name === 'run_code' && tool.source === 'builtin',
    ) === true
  );
}

function toolResultDetails(
  details: Record<string, unknown> | undefined,
  isError: boolean | undefined,
): Record<string, unknown> {
  if (isError === undefined) {
    return details ?? {};
  }
  return {
    ...(details ?? {}),
    is_error: isError,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
