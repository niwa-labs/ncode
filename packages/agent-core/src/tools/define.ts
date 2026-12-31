import type { Static, TSchema } from '@sinclair/typebox';

import type {
  RuntimeTool,
  RuntimeToolSource,
  ToolDefinition,
  ToolExecutionContext,
  ToolImpl,
  ToolResult,
  ToolUserSteeringPort,
} from './types.js';

export type RuntimeToolDeclaration<
  S extends TSchema,
  TCtx extends ToolExecutionContext = ToolExecutionContext,
> = ToolDefinition<S> & {
  source?: RuntimeToolSource;
  execute: ToolImpl<S, TCtx>['execute'];
};

/**
 * Declare a platform-owned runtime tool as one object while preserving the
 * protocol-level split between LLM-facing `def` and side-effecting `impl`.
 */
export function defineRuntimeTool<
  S extends TSchema,
  TCtx extends ToolExecutionContext = ToolExecutionContext,
>(tool: RuntimeToolDeclaration<S, TCtx>): RuntimeTool<S, TCtx> {
  const {
    name,
    label,
    description,
    schema,
    loading,
    namespace,
    discoverySkills,
    promptGuidelines,
    prepareArguments,
    executionMode,
    interruptOnSteer,
    operationClassifier,
    source,
    execute,
  } = tool;

  const def: ToolDefinition<S> = {
    name,
    ...(label !== undefined ? { label } : {}),
    description,
    schema,
    ...(loading !== undefined ? { loading } : {}),
    ...(namespace !== undefined ? { namespace } : {}),
    ...(discoverySkills !== undefined ? { discoverySkills } : {}),
    ...(promptGuidelines !== undefined ? { promptGuidelines } : {}),
    ...(prepareArguments !== undefined
      ? { prepareArguments: prepareArguments as (args: unknown) => Static<S> }
      : {}),
    ...(executionMode !== undefined ? { executionMode } : {}),
    ...(interruptOnSteer !== undefined ? { interruptOnSteer } : {}),
    ...(operationClassifier !== undefined ? { operationClassifier } : {}),
  };

  return {
    def,
    impl: { execute },
    ...(source !== undefined ? { source } : {}),
  };
}

export const TOOL_STEER_INTERRUPTION_ERROR_NAME = 'ToolSteerInterruption';

export function createToolSteerInterruptionError(): Error {
  const error = new Error('The user sent a new message.');
  error.name = TOOL_STEER_INTERRUPTION_ERROR_NAME;
  return error;
}

export function isToolSteerInterruptionSignal(signal: AbortSignal | undefined): boolean {
  const reason = signal?.aborted === true ? signal.reason : undefined;
  return reason instanceof Error && reason.name === TOOL_STEER_INTERRUPTION_ERROR_NAME;
}

export function createSteerInterruptibleSignal(
  baseSignal: AbortSignal | undefined,
  userSteering: ToolUserSteeringPort,
  cleanupSignal: AbortSignal,
): AbortSignal {
  const controller = new AbortController();
  const check = (): void => {
    if (cleanupSignal.aborted || controller.signal.aborted) return;
    const changed = userSteering.changed();
    if (userSteering.pending()) {
      controller.abort(createToolSteerInterruptionError());
      return;
    }
    changed?.addEventListener('abort', check, { once: true, signal: cleanupSignal });
  };
  check();
  return baseSignal ? AbortSignal.any([baseSignal, controller.signal]) : controller.signal;
}

/**
 * Unforgeable host-internal brand for synthetic refusal tools that answer
 * immediately without executing any effect or prompting for permissions.
 * Stored in a module-private WeakSet so arbitrary tool objects carrying a
 * plain `answersWithoutRunning: true` property can never spoof a bypass.
 */
const ANSWERS_WITHOUT_RUNNING = new WeakSet<object>();

export function markAnswersWithoutRunning<T extends object>(tool: T): T {
  ANSWERS_WITHOUT_RUNNING.add(tool);
  return tool;
}

export function isAnswersWithoutRunning(tool: unknown): boolean {
  return typeof tool === 'object' && tool !== null && ANSWERS_WITHOUT_RUNNING.has(tool);
}
