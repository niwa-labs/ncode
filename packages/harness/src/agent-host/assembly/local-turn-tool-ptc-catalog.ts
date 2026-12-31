import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Type } from '@sinclair/typebox';
import {
  PTC_DEFAULT_WALL_CLOCK_MS,
  PTC_MAX_WALL_CLOCK_MS,
  resolvePtcWallClock,
  TURN_TERMINATING_TOOL_RESULT_DETAIL,
  type PtcExecutionDetails,
  type PtcRetainedFact,
  type PtcTaskOutputReadRecord,
  type PtcToolCallRecord,
  type PtcToolExecutionOutcome,
  type PtcToolSource,
  type RuntimeTool,
  type ToolExecutionContext,
  type ToolResult,
  type ToolResultContent,
} from '@mavis/agent-core/tools';
import { isMcpInvokeTool } from '@mavis/agent-tools';
import {
  assertNoSymlinkBelow,
  createLocalBashToolDefinition,
  createSavePtcScriptTool,
  resolveLocalBashShell,
  resolvePtcScriptRoots,
  type PtcScriptDirectoryInput,
  type PtcScriptRoots,
} from '@mavis/agent-tools/desktop';
import type { MultimodalAttachmentCapabilities } from '@mavis/agent-tools/multimodal-attachments';
import {
  isMavisBackedTool,
  mavisExecutorOnlyTools,
  resolveMavisChildCall,
} from '@mavis/agent-tools/namespaced-tools';
import {
  classifyDesktopPtcTruncation,
  projectDesktopPtcToolResult,
  type DesktopPtcTruncationVerdict,
} from '@mavis/agent-tools/ptc';
import {
  createCodemodeRuntimeTool,
  type CodemodeToolOutput,
  type NestedToolInvoker,
} from '@mavis/codemode-host';
import { isFlightRecorderEnabled, recordFlightEvent } from '@mavis/logging';

import type { LocalTurnPtcScriptHost } from './local-turn-tool-ptc/local-turn-tool-ptc-scripts.js';
import {
  isPtcScriptsEnabled,
  isPtcStoreEnabled,
  type CodemodeBetaFlags,
} from '../codemode-gate.js';
import type { LocalRuntimeTurnToolContext } from '../execution/contracts.js';
import {
  readPtcChildTools,
  readPtcToolEvidenceSource,
  readPtcTurnReminder,
  registerPtcChildTools,
  registerPtcTurnReminder,
} from '../execution/ptc/catalog.js';
import { PtcSubcallScheduler } from '../execution/ptc/child/subcall-scheduler.js';
import {
  PTC_LIMITS,
  PTC_RESULT_TOO_LARGE,
  PtcInputsSerializationError,
  serializePtcInputs,
  type PtcExecutionResult,
  type PtcMediaDelivery,
  type PtcStoreCommit,
  type PtcToolExecutionMode,
} from '../execution/ptc/contracts.js';
import { programWallClock } from '../execution/ptc/program-wall-clock.js';
import type { PtcReturnArtifactWriter } from '../execution/ptc/return-spill.js';
import {
  longBodyAdviceParagraph,
  parentDescriptionOf,
  TIMEOUT_MS_EXAMPLE,
  WALL_CLOCK_HINT,
} from '../execution/ptc/run-code-description.js';
import type { PtcSessionStore } from '../execution/ptc/session-store/index.js';
import {
  evaluatePtcChildTargetPolicy,
  isPtcChildTool,
  isPtcDirectTool,
  PTC_MCP_INVOKE_REFUSAL_MESSAGE,
} from '../runner/policy/local-turn-tool-ptc-policy.js';
import {
  extractChildMedia,
  mediaDeliverySummary,
  projectPtcOuterMedia,
} from '../runner/ptc/media-projection.js';
import { lintPtcProgramCode } from '../execution/ptc/preflight/static-lint.js';
import {
  formatPtcSyntaxErrorDetail,
  type PtcSyntaxErrorDetail,
} from '../execution/ptc/preflight/syntax-frame.js';
import { unseenImageHintInRunCode } from './unseen-image-hint.js';
import { buildOuterText, withReturnSpill } from '../runner/ptc/outer-result-text.js';
import {
  createPtcProgramTiming,
  logRunCodeFinished,
  logRunCodeRejected,
  ptcChildCallStatus,
  ptcChildOutputFields,
  ptcRunCodeSource,
  reportPtcProgramFinished,
  writeRunCodeEvent,
  type ChildFailureNote,
} from '../runner/ptc/ptc-observability.js';

export {
  PTC_MCP_INVOKE_REFUSAL_MESSAGE,
  readPtcChildTools,
  readPtcTurnReminder,
  registerPtcChildTools,
  registerPtcTurnReminder,
};

const RUN_CODE_NAME = 'run_code';
/** Keyed by one turn's identity object; an entry dies with that turn. */
const pendingProgramByTurn = new WeakMap<object, object>();
/** Completed child calls listed one by one before collapsing by tool name. */
const MAX_LISTED_COMPLETED_CHILDREN = 30;
/** Product wording next to each completed child of a failed program. */
const COMPLETED_DO_NOT_REDO = '已完成，不要重做';
/** Excerpt length for a quotable child error message in the outer summary. */
const FAILURE_EXCERPT_CHARS = 200;
/**
 * Bounded cleanup grace period before `finalizeResult` freezes any still-running
 * child calls as `outcome_unknown`. Normal abortable siblings (`read`, `grep`,
 * `bash`) settle in a few milliseconds once `scheduler.stop()` fires.
 */
const DEFAULT_FINALIZE_CLEANUP_WAIT_MS = 1_500;

/** Default `@mavis/codemode-host` worker entry beside this compiled module. */
export function defaultPtcWorkerUrl(): URL {
  return new URL('./codemode-worker.js', import.meta.url);
}

/**
 * Host-neutral options for `createPtcRunCodeTool`, powered by
 * `@mavis/codemode-host` (`quickjs-wasi` worker sandbox).
 */
export interface PtcRunCodeToolOptions {
  /** Host-selected Worker entry (`HarnessDependencies.ptc`); see `defaultPtcWorkerUrl`. */
  readonly workerUrl?: URL;
  /** Host calling conventions for the listed children placed in `run_code`'s description. */
  readonly runCodeParagraphs?: (childTools: readonly RuntimeTool[]) => readonly string[];
  /** Saves a return value over 64 KiB as a Session tool-output artifact. */
  readonly writeReturnArtifact?: PtcReturnArtifactWriter;
  /** Host wording of the `PTC_UNAVAILABLE` failure outside an active Turn. */
  readonly unavailableMessage?: string;
  /** Host override of the guest compute budget. */
  readonly maxComputeMs?: number;
  /** Optional override of the per-program admitted child-call budget (defaults to `PTC_LIMITS.maxToolCalls`). */
  readonly maxToolCalls?: number;
  /** Optional override of the bounded cleanup grace period before freezing active children in `finalizeResult`. */
  readonly finalizeCleanupWaitMs?: number;
  /** Directories the program's `import()` may read; absent means no loader. */
  readonly scriptRoots?: PtcScriptRoots;
  /** Session values `store` and `load` work on. */
  readonly sessionStore?: PtcSessionStore;
  /** This Turn's top-level direct-only tool names (refused inside `run_code`). */
  readonly directToolNames?: readonly string[];
  /** Callable tools omitted from `run_code`'s description and reminder (e.g. refusal stubs). */
  readonly hiddenChildTools?: readonly RuntimeTool[];
  /** Optional per-session live tool policy gate checked before each nested call. */
  readonly liveSessionToolPolicy?: (tool: RuntimeTool) => boolean;
}

/**
 * Creates the `@mavis/codemode-host`-backed `run_code` RuntimeTool for a PTC Turn
 * and registers its child catalog in `execution/ptc/catalog.ts`.
 */
export function createPtcRunCodeTool(
  childTools: readonly RuntimeTool[],
  options: PtcRunCodeToolOptions = {},
  trustedNativeTools: readonly RuntimeTool[] = [],
  onDemandTools: readonly RuntimeTool[] = [],
): RuntimeTool {
  const listedTools = onDemandTools.length > 0 ? [...childTools, ...onDemandTools] : [...childTools];
  const listedNames = new Set(listedTools.map((child) => child.def.name));
  const hiddenChildTools = (options.hiddenChildTools ?? []).filter(
    (tool) => !listedNames.has(tool.def.name),
  );
  const hasMcpInvokeHidden = hiddenChildTools.some((tool) => tool.def.name === 'mcp_invoke');
  const mcpInvokeRefusalStub = hasMcpInvokeHidden ? undefined : createPtcMcpInvokeRefusalTool();
  const hiddenSet = new Set<RuntimeTool>([
    ...hiddenChildTools,
    ...(mcpInvokeRefusalStub ? [mcpInvokeRefusalStub] : []),
  ]);
  const callable: RuntimeTool[] = [
    ...listedTools,
    ...hiddenChildTools,
    ...(mcpInvokeRefusalStub ? [mcpInvokeRefusalStub] : []),
  ];
  const directToolNames = new Set<string>([RUN_CODE_NAME, ...(options.directToolNames ?? [])]);
  const scriptRoots = options.scriptRoots;
  const ptcStore = options.sessionStore;
  const liveSessionToolPolicy = options.liveSessionToolPolicy;
  const extraParagraphs = options.runCodeParagraphs ? options.runCodeParagraphs(childTools) : [];

  const timeoutMsField = Type.Optional(
    Type.Number({
      description: `Wall clock for this program in milliseconds, next to code and description (separate from tools.bash timeout_ms; e.g. ${TIMEOUT_MS_EXAMPLE} = ${TIMEOUT_MS_EXAMPLE / 60_000} minutes). Default ${PTC_DEFAULT_WALL_CLOCK_MS}; at most ${PTC_MAX_WALL_CLOCK_MS}.`,
    }),
  );

  const inputsField = Type.Optional(
    Type.Record(Type.String(), Type.Unknown(), {
      description:
        'JSON object the program reads as the global `inputs`. Put raw multi-line text here instead of escaping it inside code.',
    }),
  );

  const runCodeSchema = scriptRoots
    ? Type.Object(
        {
          code: Type.Optional(
            Type.String({
              description:
                'Raw JavaScript source (not JSON, no code fence). Omit when calling a saved script via path.',
            }),
          ),
          path: Type.Optional(
            Type.String({
              description:
                'Path to a saved run_code script (.mjs or .js) to execute instead of inline code.',
            }),
          ),
          args: Type.Optional(
            Type.Unknown({
              description:
                'JSON-serializable argument passed to the saved script default export when using path.',
            }),
          ),
          description: Type.Optional(
            Type.String({
              description: 'Short description of what this run_code call does.',
            }),
          ),
          inputs: inputsField,
          timeout_ms: timeoutMsField,
        },
        { additionalProperties: false },
      )
    : Type.Object(
        {
          code: Type.String({
            description: 'Raw JavaScript source (not JSON, no code fence).',
          }),
          description: Type.Optional(
            Type.String({
              description: 'Short description of what this run_code call does.',
            }),
          ),
          inputs: inputsField,
          timeout_ms: timeoutMsField,
        },
        { additionalProperties: false },
      );

  const prepareRunCodeArgs = (raw: unknown) => {
    const withDesc = withDefaultRunCodeDescription(withoutEmptyInputs(raw));
    if (!scriptRoots) return withDesc;
    const expanded = expandRunCodeScriptArguments(withDesc);
    if (
      expanded &&
      typeof expanded === 'object' &&
      !Array.isArray(expanded) &&
      typeof (expanded as Record<string, unknown>).code !== 'string'
    ) {
      throw new Error('run_code requires either code or path.');
    }
    return expanded;
  };

  const baseDescription = buildPtcRunCodeDescription(childTools, {
    ptcStore: ptcStore !== undefined,
  });
  const runCodeDescription =
    extraParagraphs.length > 0 ? [baseDescription, ...extraParagraphs].join('\n\n') : baseDescription;

  const runCode: RuntimeTool<typeof runCodeSchema> = {
    def: {
      name: RUN_CODE_NAME,
      description: runCodeDescription,
      schema: runCodeSchema,
      executionMode: 'sequential',
      prepareArguments: prepareRunCodeArgs as (args: unknown) => {
        code: string;
        description?: string;
        inputs?: Record<string, unknown>;
        timeout_ms?: number;
      },
    },
    impl: {
      execute: async (
        ctx: ToolExecutionContext,
        rawInput: {
          code?: string;
          description?: string;
          path?: string;
          args?: unknown;
          inputs?: Record<string, unknown>;
          timeout_ms?: number;
        },
        signal?: AbortSignal,
      ) => {
        const turnCtx = ctx as LocalRuntimeTurnToolContext;
        const preparedInput =
          scriptRoots && rawInput && typeof rawInput === 'object' && 'path' in rawInput
            ? (expandRunCodeScriptArguments(rawInput) as {
                code: string;
                description?: string;
                inputs?: Record<string, unknown>;
                timeout_ms?: number;
              })
            : (rawInput as {
                code: string;
                description?: string;
                inputs?: Record<string, unknown>;
                timeout_ms?: number;
              });
        let programInputs: ReturnType<typeof serializePtcInputs>;
        try {
          programInputs = serializePtcInputs(preparedInput.inputs);
        } catch (error) {
          if (!(error instanceof PtcInputsSerializationError)) throw error;
          return failedRunCode(error.code, error.message);
        }

        const parentToolCallId = turnCtx.toolCallId ?? turnCtx.turnId;
        const executor = turnCtx.ptcExecutor;
        const wallClock = resolvePtcWallClock(preparedInput.timeout_ms);
        // Before any child tool can run: a program that is certain to fail on a line it has not
        // reached yet must not leave the writes of its first lines behind.
        const lintIssue = lintPtcProgramCode(preparedInput.code);
        if (lintIssue) {
          logRunCodeRejected(turnCtx, parentToolCallId, {
            code: 'invalid_code',
            wallClock,
            hasInputs: programInputs.keysCount > 0,
            lintRule: lintIssue.rule,
          });
          return failedRunCode('invalid_code', lintIssue.message);
        }
        const parentDescription = parentDescriptionOf(
          turnCtx,
          parentToolCallId,
          preparedInput.description ?? '',
        );

        let batch = undefined as ReturnType<NonNullable<typeof executor>['getBatch']>;
        let turnIdentity: object | undefined;
        let programToken: object | undefined;
        const startedAtMs = Date.now();
        let wallClockMs = wallClock.ms;
        let readDeadlineAtMs: () => number | undefined;
        let readDeadlinePaused: () => boolean;

        if (executor) {
          if (wallClock.source === 'capped' || wallClock.source === 'invalid') {
            writeRunCodeEvent(turnCtx, parentToolCallId, 'ptc run_code timeout_ms adjusted', {
              timeout_ms: wallClock.ms,
              timeout_ms_source: wallClock.source,
            });
          }
          turnIdentity = turnCtx.ptcFactCollector ?? executor;
          if (pendingProgramByTurn.has(turnIdentity)) {
            logRunCodeRejected(turnCtx, parentToolCallId, {
              code: 'PTC_PREVIOUS_CALL_PENDING',
              wallClock,
            });
            return failedRunCode(
              'PTC_PREVIOUS_CALL_PENDING',
              'An earlier run_code still has unfinished child calls in this turn. No new child operation was admitted.',
            );
          }
          batch = executor.getBatch(parentToolCallId, wallClock.ms);
          wallClockMs = batch ? Math.max(0, batch.deadlineAtMs - startedAtMs) : 0;
          if (wallClockMs === 0) {
            logRunCodeRejected(turnCtx, parentToolCallId, {
              code: 'PTC_BATCH_EXPIRED',
              wallClock,
            });
            return failedRunCode('PTC_BATCH_EXPIRED', 'The run_code batch deadline has expired.');
          }
          readDeadlineAtMs = () => executor.getBatch(parentToolCallId)?.deadlineAtMs;
          readDeadlinePaused = () => executor.getBatch(parentToolCallId)?.paused === true;
          programToken = {};
          pendingProgramByTurn.set(turnIdentity, programToken);
        } else {
          const staticDeadlineAtMs = startedAtMs + wallClockMs;
          readDeadlineAtMs = () => staticDeadlineAtMs;
          readDeadlinePaused = () => false;
        }

        const scheduler = new PtcSubcallScheduler(PTC_LIMITS.maxConcurrentToolCalls);
        const stop = new AbortController();
        const combinedSignal = anyAbortSignal(signal, stop.signal);
        const childRecords: PtcToolCallRecord[] = [];
        const activeChildRecords = new Map<string, PtcToolCallRecord>();
        const activeChildExecutionModes = new Map<string, PtcToolExecutionMode>();
        const retainedFacts: PtcRetainedFact[] = [];
        const finalizeCleanupWaitMs =
          options.finalizeCleanupWaitMs !== undefined &&
          Number.isFinite(options.finalizeCleanupWaitMs) &&
          options.finalizeCleanupWaitMs >= 0
            ? options.finalizeCleanupWaitMs
            : DEFAULT_FINALIZE_CLEANUP_WAIT_MS;
        const taskOutputReads: PtcTaskOutputReadRecord[] = [];
        const capturedMedia: PtcMediaDelivery[] = [];
        const failureByChild = new Map<string, ChildFailureNote>();
        const truncationByChild = new Map<string, DesktopPtcTruncationVerdict>();
        const timing = createPtcProgramTiming();
        const maxToolCalls =
          options.maxToolCalls !== undefined &&
          Number.isInteger(options.maxToolCalls) &&
          options.maxToolCalls >= 0
            ? options.maxToolCalls
            : PTC_LIMITS.maxToolCalls;
        const maxComputeMs =
          options.maxComputeMs !== undefined &&
          Number.isFinite(options.maxComputeMs) &&
          options.maxComputeMs > 0
            ? options.maxComputeMs
            : PTC_LIMITS.maxComputeMs;
        let admittedToolCalls = 0;
        let refusedToolCalls = 0;
        let programFinalized = false;
        let uncappedChildren = 0;
        let nestedIndex = 0;
        let terminateOuter = false;

        const recordPtcCatalogBlock = (toolName: string, reason: string): void => {
          if (!isFlightRecorderEnabled()) return;
          recordFlightEvent(
            'tool.permission',
            {
              route: 'ptc_child',
              toolName,
              parentToolCallId,
              decision: 'blocked',
              reason,
            },
            { sessionId: turnCtx.sessionId, turnId: turnCtx.turnId },
          );
        };

        const refuseOverToolCallLimit = (toolName: string): never => {
          refusedToolCalls += 1;
          turnCtx.ptcObserver?.childCallSettled(toolName, 'limit_exceeded');
          recordPtcCatalogBlock(toolName, 'ptc_tool_call_limit_exceeded');
          throw new Error(
            `PTC_TOOL_CALL_LIMIT_EXCEEDED: PTC refused this call after reaching the ${maxToolCalls}-call limit; it was not executed.`,
          );
        };

        const invoker: NestedToolInvoker = {
          invoke: async (name, args, invokeOptions) => {
            if (programFinalized) {
              throw new Error('PTC program has already finished.');
            }
            if (admittedToolCalls >= maxToolCalls) {
              refuseOverToolCallLimit(name);
            }
            const target = callable.find((tool) => tool.def.name === name);
            if (!target && directToolNames.has(name)) {
              recordPtcCatalogBlock(name, 'direct_only_tool');
              throw new Error(`${name} 只能直接调用，不能在 run_code 里调用`);
            }
            const ptcPolicyDecision = evaluatePtcChildTargetPolicy({
              name,
              args,
              ...(target ? { tool: target } : {}),
            });
            if (ptcPolicyDecision) {
              recordPtcCatalogBlock(name, ptcPolicyDecision.reason);
              throw new Error(ptcPolicyDecision.reason);
            }
            if (!target) throw new Error(`Tool "${name}" is not available to run_code`);
            const isHidden = hiddenSet.has(target);
            if (
              !isHidden &&
              !isMcpInvokeTool(target) &&
              liveSessionToolPolicy &&
              !liveSessionToolPolicy(target)
            ) {
              recordPtcCatalogBlock(name, 'session_tool_policy');
              throw new Error(`Tool "${name}" is not part of this session's tool policy`);
            }

            const callSignal = combineOptionalSignals(combinedSignal, invokeOptions?.signal);
            if (callSignal?.aborted) {
              throw callSignal.reason instanceof Error
                ? callSignal.reason
                : new Error('PTC subcall cancelled.');
            }
            if (admittedToolCalls >= maxToolCalls) {
              refuseOverToolCallLimit(name);
            }
            // Count admission synchronously BEFORE queue insertion so concurrent
            // Promise.all fan-outs cannot admit calls past maxToolCalls.
            admittedToolCalls += 1;

            // Hidden tools (e.g. mcp_invoke refusal stub) stay out of the registered
            // ptcTools catalog and have no side effects to gate.
            if (isHidden) {
              nestedIndex += 1;
              const childToolCallId = `${parentToolCallId}/${nestedIndex}`;
              const { nestedToolEvents: _nested, ...inheritedCtx } = turnCtx;
              const hiddenCtx: ToolExecutionContext = {
                ...inheritedCtx,
                sessionId: turnCtx.sessionId,
                turnId: turnCtx.turnId,
                toolCallId: childToolCallId,
                parentToolCallId,
              };
              const result = await target.impl.execute(hiddenCtx, args as never, callSignal);
              const isError = result.isError === true;
              if (programFinalized) {
                return { toolCallId: childToolCallId, result, isError };
              }
              const record: PtcToolCallRecord = {
                child_tool_call_id: childToolCallId,
                parent_tool_call_id: parentToolCallId,
                tool_name: target.def.name,
                status: isError ? 'failed' : 'completed',
                ...(isError ? { is_error: true } : {}),
              };
              childRecords.push(record);
              if (isError) {
                const errText = extractToolResultText(result) || 'child call failed';
                failureByChild.set(childToolCallId, {
                  tool: target.def.name,
                  code: 'PTC_TOOL_FAILED',
                  message: errText,
                });
                retainedFacts.push({
                  kind: 'child_error',
                  child_tool_call_id: childToolCallId,
                  code: 'PTC_TOOL_FAILED',
                });
              }
              turnCtx.ptcObserver?.childCallSettled(
                target.def.name,
                isError ? 'error' : 'ok',
              );
              return { toolCallId: childToolCallId, result, isError };
            }

            // Production path: route ALL child calls through PiTurnRunner's PtcToolExecutor
            // (`runToolCall` over `preparedPtcTools`) with sequential/parallel scheduling.
            if (executor) {
              const mavis = resolveMavisChildCall(listedTools, name);
              const execToolName = mavis ? mavis.executor.def.name : target.def.name;
              const execArgs = mavis
                ? { command: mavis.command, args: isRecord(args) ? args : {} }
                : isRecord(args)
                  ? args
                  : {};
              const evidenceSource = readPtcToolEvidenceSource(runCode, mavis?.executor ?? target);
              const executionMode =
                executor.getToolExecutionMode(execToolName) ??
                (mavis?.executor ?? target).def.executionMode ??
                'sequential';

              return await scheduler.run(
                executionMode,
                async (slotSignal) => {
                  if (programFinalized) {
                    throw new Error('PTC program has already finished.');
                  }
                  nestedIndex += 1;
                  const childToolCallId = `${parentToolCallId}/${nestedIndex}`;
                  const pendingRecord: PtcToolCallRecord = {
                    child_tool_call_id: childToolCallId,
                    parent_tool_call_id: parentToolCallId,
                    tool_name: execToolName,
                    status: 'unknown',
                    outcome_unknown: true,
                  };
                  activeChildRecords.set(childToolCallId, pendingRecord);
                  activeChildExecutionModes.set(childToolCallId, executionMode);
                  timing.queued(childToolCallId);
                  let outcome: PtcToolExecutionOutcome;
                  try {
                    outcome = await timing.run(childToolCallId, () =>
                      executor.execute({
                        parentToolCallId,
                        ...parentDescription,
                        toolCallId: childToolCallId,
                        toolName: execToolName,
                        args: execArgs,
                        signal: slotSignal,
                        ...(evidenceSource ? { evidenceSource } : {}),
                      }),
                    );
                  } finally {
                    activeChildRecords.delete(childToolCallId);
                    activeChildExecutionModes.delete(childToolCallId);
                  }

                  // Guard late-settling abort-insensitive children from mutating
                  // already-finalized details.ptc state.
                  if (programFinalized) {
                    return {
                      toolCallId: outcome.record.child_tool_call_id,
                      result: outcomeToToolResult(execToolName, outcome),
                      isError: outcome.isError === true,
                    };
                  }

                  childRecords.push(outcome.record);
                  retainedFacts.push(...outcome.retainedFacts);
                  if (outcome.taskOutputReads && outcome.taskOutputReads.length > 0) {
                    taskOutputReads.push(...outcome.taskOutputReads);
                  }
                  if (outcome.terminateAgent) {
                    terminateOuter = true;
                  }
                  if (outcome.programmatic?.uncappedOutput === true) {
                    uncappedChildren += 1;
                  }

                  const truncation = classifyChildTruncation(outcome);
                  truncationByChild.set(outcome.record.child_tool_call_id, truncation);

                  const failed = outcome.isError === true || outcome.record.status !== 'completed';
                  if (failed) {
                    failureByChild.set(outcome.record.child_tool_call_id, {
                      tool: outcome.record.tool_name,
                      code: outcome.error?.code ?? 'PTC_TOOL_FAILED',
                      ...(outcome.error?.quotable === true
                        ? { message: outcome.error.message }
                        : {}),
                    });
                  }

                  if (outcome.result !== undefined) {
                    const mediaRefs = extractOutcomeMediaRefs(outcome, failed);
                    const extracted = extractChildMedia(outcome.result);
                    for (let index = 0; index < extracted.media.length; index += 1) {
                      const block = extracted.media[index]!;
                      const note = extracted.notes[index];
                      capturedMedia.push({
                        childToolCallId: outcome.record.child_tool_call_id,
                        content: block,
                        refs: mediaRefs,
                        ...(note ? { dimensionNote: note } : {}),
                      });
                    }
                  }

                  const observerStatus = ptcChildCallStatus(
                    {
                      isError: failed,
                      ...(outcome.error ? { error: { code: outcome.error.code } } : {}),
                    },
                    combinedSignal.aborted,
                    outcome,
                    evidenceSource?.source,
                  );
                  turnCtx.ptcObserver?.childCallSettled(name, observerStatus);

                  if (mustStopProgram(outcome)) {
                    stop.abort('ptc_control_fact');
                  }

                  return {
                    toolCallId: outcome.record.child_tool_call_id,
                    result: outcomeToToolResult(execToolName, outcome),
                    isError: outcome.isError === true,
                  };
                },
                callSignal,
                { isErrorResult: (res) => res.isError === true },
              );
            }

            // Standalone/unit-test fallback when invoked directly outside PiTurnRunner:
            // still enforces scheduler serialization, nestedToolEvents, media capture,
            // details.ptc records, and child termination propagation.
            const executionMode = target.def.executionMode ?? 'sequential';
            return await scheduler.run(
              executionMode,
              async (slotSignal) => {
                if (programFinalized) {
                  throw new Error('PTC program has already finished.');
                }
                nestedIndex += 1;
                const childToolCallId = `${parentToolCallId}/${nestedIndex}`;
                const pendingRecord: PtcToolCallRecord = {
                  child_tool_call_id: childToolCallId,
                  parent_tool_call_id: parentToolCallId,
                  tool_name: target.def.name,
                  status: 'unknown',
                  outcome_unknown: true,
                };
                activeChildRecords.set(childToolCallId, pendingRecord);
                activeChildExecutionModes.set(childToolCallId, executionMode);
                const { nestedToolEvents: _nestedToolEvents, ...inheritedCtx } = turnCtx;
                const nestedCtx: ToolExecutionContext = {
                  ...inheritedCtx,
                  sessionId: turnCtx.sessionId,
                  turnId: turnCtx.turnId,
                  toolCallId: childToolCallId,
                  parentToolCallId,
                };
                const startedMs = Date.now();
                turnCtx.nestedToolEvents?.start({
                  toolCallId: childToolCallId,
                  parentToolCallId,
                  toolName: target.def.name,
                  ...(args && typeof args === 'object' && !Array.isArray(args)
                    ? { args: args as Record<string, unknown> }
                    : {}),
                });
                let result: ToolResult;
                try {
                  result = await target.impl.execute(nestedCtx, args as never, slotSignal);
                } catch (error) {
                  activeChildRecords.delete(childToolCallId);
                  activeChildExecutionModes.delete(childToolCallId);
                  if (programFinalized) {
                    throw error;
                  }
                  const errMsg = error instanceof Error ? error.message : String(error);
                  const code = slotSignal.aborted ? 'PTC_CANCELLED' : 'PTC_TOOL_EXECUTION_FAILED';
                  childRecords.push({
                    child_tool_call_id: childToolCallId,
                    parent_tool_call_id: parentToolCallId,
                    tool_name: target.def.name,
                    status: 'failed',
                    is_error: true,
                  });
                  retainedFacts.push({
                    kind: 'child_error',
                    child_tool_call_id: childToolCallId,
                    code,
                    ...(slotSignal.aborted ? { cancelled: true } : {}),
                  });
                  failureByChild.set(childToolCallId, {
                    tool: target.def.name,
                    code,
                    message: errMsg,
                  });
                  turnCtx.nestedToolEvents?.end({
                    toolCallId: childToolCallId,
                    parentToolCallId,
                    toolName: target.def.name,
                    error: slotSignal.aborted ? `cancelled: ${errMsg}` : errMsg,
                    durationMs: Date.now() - startedMs,
                  });
                  throw error;
                }
                activeChildRecords.delete(childToolCallId);
                activeChildExecutionModes.delete(childToolCallId);
                const isError = result.isError === true;
                if (programFinalized) {
                  return {
                    toolCallId: childToolCallId,
                    result,
                    isError,
                  };
                }
                childRecords.push({
                  child_tool_call_id: childToolCallId,
                  parent_tool_call_id: parentToolCallId,
                  tool_name: target.def.name,
                  status: isError ? 'failed' : 'completed',
                  ...(isError ? { is_error: true } : {}),
                });
                if (isError) {
                  const errText = extractToolResultText(result) || 'child call failed';
                  retainedFacts.push({
                    kind: 'child_error',
                    child_tool_call_id: childToolCallId,
                    code: 'PTC_TOOL_FAILED',
                  });
                  failureByChild.set(childToolCallId, {
                    tool: target.def.name,
                    code: 'PTC_TOOL_FAILED',
                    message: errText,
                  });
                }
                if (result.terminate === true) {
                  terminateOuter = true;
                  retainedFacts.push({ kind: 'terminate_agent' });
                  stop.abort('ptc_control_fact');
                }
                const extracted = extractChildMedia(result);
                for (let index = 0; index < extracted.media.length; index += 1) {
                  const block = extracted.media[index]!;
                  const note = extracted.notes[index];
                  capturedMedia.push({
                    childToolCallId,
                    content: block,
                    refs: [],
                    ...(note ? { dimensionNote: note } : {}),
                  });
                }
                turnCtx.nestedToolEvents?.end({
                  toolCallId: childToolCallId,
                  parentToolCallId,
                  toolName: target.def.name,
                  ...(result.details !== undefined
                    ? { result: result.details }
                    : {
                        result: {
                          text: extractToolResultText(result),
                        },
                      }),
                  ...(isError
                    ? {
                        error: extractToolResultText(result) || 'child call failed',
                      }
                    : {}),
                  durationMs: Date.now() - startedMs,
                });
                return {
                  toolCallId: childToolCallId,
                  result,
                  isError,
                };
              },
              callSignal,
              { isErrorResult: (res) => res.isError === true },
            );
          },
        };

        const resolvedWorker = resolveCodemodeWorker(options.workerUrl);
        let committedStore: PtcStoreCommit | undefined;

        const codemode = createCodemodeRuntimeTool({
          toolName: RUN_CODE_NAME,
          resolveCallableTools: () =>
            callable.map((tool) => ({
              name: tool.def.name,
              description: tool.def.description,
              inputSchema: tool.def.schema,
              ...(tool.def.outputSchema ? { outputSchema: tool.def.outputSchema } : {}),
              ...(returnsResultObject(tool.def.name) ? { returnsResultObject: true } : {}),
            })),
          invoker,
          sandboxMode: 'worker',
          timeoutMs: wallClockMs,
          maxComputeMs,
          readDeadlineAtMs: () => readDeadlineAtMs(),
          readDeadlinePaused: () => readDeadlinePaused(),
          // Let finalizeResult enforce the exact 64 KiB PTC outer budget with
          // structured return shortening and artifact spill.
          maxOutputTokens: Number.POSITIVE_INFINITY,
          ...(scriptRoots ? { scriptRoots } : {}),
          ...(ptcStore
            ? {
                readStore: (toolCtx) =>
                  isReadOnlyBtwToolContext(toolCtx)
                    ? undefined
                    : ptcStore.snapshot(toolCtx.sessionId),
                onStoreWrites: async (toolCtx, writes) => {
                  if (isReadOnlyBtwToolContext(toolCtx)) return { keys: [], bytes: 0 };
                  const commit = await ptcStore.commitCodemodeWrites(
                    toolCtx.sessionId,
                    toolCtx.turnId,
                    writes,
                    {
                      isStillCommitted: () => !signal?.aborted,
                    },
                  );
                  committedStore = commit;
                  return commit;
                },
              }
            : {
                disableStore: (toolCtx) => isReadOnlyBtwToolContext(toolCtx),
              }),
          ...resolvedWorker,
          finalizeResult: async (toolCtx, _execInput, output, baseResult) => {
            const finalCtx = toolCtx as LocalRuntimeTurnToolContext;
            // Signal abort to any remaining queued/active sibling calls and wait
            // briefly for abortable children to settle cleanly before freezing
            // `details.ptc`. Otherwise sibling calls cancelled by `Promise.all`
            // rejection get prematurely stamped `outcome_unknown`.
            if (!scheduler.isIdle() || activeChildRecords.size > 0) {
              scheduler.stop('ptc_program_finished');
              await awaitBoundedDrain(scheduler, finalizeCleanupWaitMs);
            }
            // Mark finalized BEFORE snapshotting or awaiting artifact spill so
            // late-settling abort-insensitive children cannot mutate details.ptc.
            programFinalized = true;
            for (const pending of activeChildRecords.values()) {
              const mode = activeChildExecutionModes.get(pending.child_tool_call_id);
              if (mode === 'parallel') {
                // Parallel tools are read-only; even if one did not finish draining
                // within the grace window, it cannot leave unknown side effects.
                childRecords.push({
                  child_tool_call_id: pending.child_tool_call_id,
                  parent_tool_call_id: pending.parent_tool_call_id,
                  tool_name: pending.tool_name,
                  status: 'failed',
                  is_error: true,
                });
                retainedFacts.push({
                  kind: 'child_error',
                  child_tool_call_id: pending.child_tool_call_id,
                  code: 'PTC_CANCELLED',
                  cancelled: true,
                });
                failureByChild.set(pending.child_tool_call_id, {
                  tool: pending.tool_name,
                  code: 'PTC_CANCELLED',
                  message: 'Operation cancelled after script ended.',
                });
                continue;
              }
              childRecords.push(pending);
              retainedFacts.push({
                kind: 'outcome_unknown',
                child_tool_call_id: pending.child_tool_call_id,
              });
            }
            activeChildRecords.clear();
            activeChildExecutionModes.clear();

            const snapshotChildCalls = Object.freeze(
              childRecords.map((record) => Object.freeze({ ...record })),
            );
            const snapshotTaskOutputReads = Object.freeze(
              taskOutputReads.map((read) => Object.freeze({ ...read })),
            );
            const snapshotBaseFacts: PtcRetainedFact[] = [
              ...retainedFacts,
              ...(refusedToolCalls > 0
                ? [
                    {
                      kind: 'budget_exceeded' as const,
                      budget: 'tool_calls' as const,
                      refused_calls: refusedToolCalls,
                    },
                  ]
                : []),
            ];
            const snapshotFailures = new Map(failureByChild);
            const snapshotTruncations = new Map(truncationByChild);
            const snapshotMedia: PtcMediaDelivery[] = [
              ...capturedMedia,
              ...output.scriptImages.map((scriptImage) => ({
                childToolCallId: parentToolCallId,
                content: {
                  type: 'image' as const,
                  data: scriptImage.data,
                  mimeType: scriptImage.mimeType,
                },
                refs: [] as const,
              })),
            ];
            const snapshotUncappedChildren = uncappedChildren;
            const snapshotTerminateOuter = terminateOuter;
            const snapshotRefusedToolCalls = refusedToolCalls;

            const finalBatch = executor?.getBatch(parentToolCallId);
            const { allowedMs, admissionWaitMs } = programWallClock(
              { batch, startedAtMs, wallClockMs },
              finalBatch,
            );

            const media = projectPtcOuterMedia(
              snapshotMedia,
              modelCapabilities(finalCtx),
              unseenImageHintInRunCode(childTools),
            );
            const toolNames = new Map<string, string>(
              snapshotChildCalls.map((call) => [call.child_tool_call_id, call.tool_name] as const),
            );
            const forcedPluginFeedback = snapshotBaseFacts.flatMap((fact) =>
              fact.kind === 'plugin_feedback' && fact.text ? [fact.text] : [],
            );
            const hostNotes = [
              ...buildHostStatusSummary(
                output,
                snapshotChildCalls,
                snapshotBaseFacts,
                snapshotFailures,
                toolNames,
                maxToolCalls,
              ),
              ...media.retainedFacts.flatMap((fact) =>
                factSummary(fact, { toolNames, failures: snapshotFailures, maxToolCalls }),
              ),
              ...media.notes,
              ...forcedPluginFeedback,
            ];

            const syntax = compileErrorDetail(output, preparedInput.code);
            const primaryBody =
              output.isError && output.errorKind === 'timeout' && output.errorBudget !== 'compute'
                ? `${output.rawOutput}\nThis program had ${Math.round(allowedMs)} ms. ${WALL_CLOCK_HINT}`
                : (syntax?.text ?? output.rawOutput);
            const headerLine = output.header.replace(/\n$/u, '');
            let outer = buildOuterText(hostNotes, undefined, {
              header: headerLine,
              body: primaryBody,
              truncatable: !output.isError,
            });
            if (outer.returnTruncated && options.writeReturnArtifact) {
              outer = await withReturnSpill(
                outer,
                finalCtx,
                primaryBody,
                options.writeReturnArtifact,
              );
            }

            const allRetainedFacts: readonly PtcRetainedFact[] = Object.freeze(
              [
                ...snapshotBaseFacts,
                ...media.retainedFacts,
                ...(outer.incomplete
                  ? [{ kind: 'delivery_incomplete' as const, reason: 'outer_limit' as const }]
                  : []),
              ].map((fact) => Object.freeze({ ...fact })),
            );
            const ptcDetails: PtcExecutionDetails = Object.freeze({
              version: 1,
              child_calls: snapshotChildCalls,
              retained_facts: allRetainedFacts,
              ...(snapshotTaskOutputReads.length > 0
                ? { task_output_reads: snapshotTaskOutputReads }
                : {}),
              ...(outer.forcedContent ? { host_forced_content: outer.forcedContent } : {}),
              ...(outer.returnTruncated !== undefined ? { return_truncated: true } : {}),
            });
            const shouldTerminate =
              snapshotTerminateOuter ||
              allRetainedFacts.some((fact) => fact.kind === 'terminate_agent');

            if (executor) {
              const executionResult = toPtcExecutionResult(
                output,
                ptcDetails,
                snapshotMedia,
                committedStore,
                snapshotRefusedToolCalls,
                syntax !== undefined,
              );
              logRunCodeFinished(finalCtx, parentToolCallId, executionResult, {
                verdicts: snapshotTruncations,
                failures: snapshotFailures,
                returnTruncated: outer.returnTruncated !== undefined,
                returnTruncation: outer.returnTruncated?.report,
                childOutput: ptcChildOutputFields(
                  executionResult,
                  snapshotUncappedChildren,
                  !!outer.returnTruncated?.spilled,
                ),
                wallClock,
                wallClockMs: allowedMs,
                admissionWaitMs,
                programElapsedMs: Math.max(0, Date.now() - startedAtMs - admissionWaitMs),
                inputsKeysCount: programInputs.keysCount,
                inputsBytes: programInputs.bytes,
                storeBytes: ptcStore ? ptcStore.sessionBytes(finalCtx.sessionId) : 0,
                timing: timing.fields(),
                ...(syntax ? { syntax } : {}),
              });
              reportPtcProgramFinished(
                finalCtx.ptcObserver,
                executionResult,
                Math.max(0, Date.now() - startedAtMs - admissionWaitMs),
                {
                  source: ptcRunCodeSource(rawInput, scriptRoots !== undefined),
                  ...(syntax ? { syntax } : {}),
                },
              );
            }

            return {
              tool_name: RUN_CODE_NAME,
              text: outer.text,
              content: [{ type: 'text', text: outer.text }, ...media.content],
              details: {
                ...(isRecord(baseResult.details) ? baseResult.details : {}),
                ptc: ptcDetails,
                ...(shouldTerminate ? { [TURN_TERMINATING_TOOL_RESULT_DETAIL]: true } : {}),
              },
              ...(output.isError || outer.incomplete ? { isError: true } : {}),
            };
          },
        });

        try {
          return await codemode.impl.execute(
            turnCtx,
            {
              code: bindProgramInputs(preparedInput.code, programInputs.inputsJson),
              ...(preparedInput.timeout_ms !== undefined
                ? { timeout_ms: preparedInput.timeout_ms }
                : {}),
            },
            combinedSignal,
          );
        } finally {
          programFinalized = true;
          scheduler.stop('ptc_program_finished');
          if (turnIdentity && programToken) {
            if (scheduler.isIdle()) {
              if (pendingProgramByTurn.get(turnIdentity) === programToken) {
                pendingProgramByTurn.delete(turnIdentity);
              }
            } else {
              void releaseProgramAfterDrain(scheduler, turnIdentity, programToken);
            }
          }
        }
      },
    },
    source: 'builtin',
  };

  const { executorOnly } = mavisExecutorOnlyTools(childTools, listedTools);
  const mavisBackedChildren = listedTools.filter(isMavisBackedTool);
  return registerPtcChildTools(
    runCode,
    [...listedTools, ...executorOnly],
    [...trustedNativeTools, ...mavisBackedChildren, ...executorOnly],
  );
}

/**
 * Adapts a legacy Ncode `PtcScriptDirectoryInput` into upstream's host-neutral
 * `LocalTurnPtcScriptHost` port so `buildLocalTurnToolCatalog` supports both.
 */
export function adaptPtcScriptDirectoryHost(
  dirInput: PtcScriptDirectoryInput,
): LocalTurnPtcScriptHost {
  return {
    resolve: () => resolvePtcScriptRoots(dirInput),
    importable: () => resolveSafeImportableScriptRoots(resolvePtcScriptRoots(dirInput), dirInput),
    createSaveTool: (environment) => createSavePtcScriptTool(environment),
    containingDirectory: () => dirInput.dataDir,
    assertNoSymlink: (targetPath, boundary) => assertNoSymlinkBelow(boundary, targetPath),
    refusedImport: findRefusedPtcScriptSpecifier,
  };
}

export interface PtcOnDemandSplit {
  /** Catalog with `mcp_invoke` unconditionally removed. */
  readonly tools: readonly RuntimeTool[];
  /** Deferred tools callable inside `run_code` without appearing in top-level or `run_code`'s SDK. */
  readonly callable: readonly RuntimeTool[];
  readonly droppedDirectTargets: number;
  readonly nameConflicts: number;
}

/**
 * Upstream mcode 0.7.10 `splitPtcOnDemandTools`:
 * In a PTC turn, `mcp_invoke` is removed from top-level unconditionally, and
 * non-direct deferred tools (from `mcp_invoke`'s registry and/or `plan.deferredRegistry`)
 * become callable inside `run_code` under their own names without bloating `run_code`'s
 * description.
 */
export function splitPtcOnDemandTools(
  tools: readonly RuntimeTool[],
  deferredRegistry?: ReadonlyMap<string, RuntimeTool>,
): PtcOnDemandSplit {
  const gateway = tools.find((tool) => tool.def.name === 'mcp_invoke');
  const remaining = gateway ? tools.filter((tool) => tool !== gateway) : [...tools];
  const listedNames = new Set(remaining.map((tool) => tool.def.name));
  const callable: RuntimeTool[] = [];
  let droppedDirectTargets = 0;
  let nameConflicts = 0;

  if (deferredRegistry) {
    for (const target of deferredRegistry.values()) {
      const name = target.def.name;
      if (isPtcDirectTool(target)) {
        droppedDirectTargets += 1;
        continue;
      }
      if (listedNames.has(name)) {
        nameConflicts += 1;
        continue;
      }
      listedNames.add(name);
      callable.push(target);
    }
  }

  return {
    tools: remaining,
    callable,
    droppedDirectTargets,
    nameConflicts,
  };
}

export interface BuildPtcTurnCatalogInput {
  readonly tools: readonly RuntimeTool[];
  readonly deferredRegistry?: ReadonlyMap<string, RuntimeTool>;
  readonly beta?: CodemodeBetaFlags;
  readonly ptcScripts?: PtcScriptDirectoryInput;
  readonly ptcSessionStore?: PtcSessionStore;
  readonly liveSessionToolPolicy?: (tool: RuntimeTool) => boolean;
  readonly isSaveScriptAllowed?: (saveTool: RuntimeTool) => boolean;
  readonly writeReturnArtifact?: PtcReturnArtifactWriter;
}

export interface PtcTurnCatalogResult {
  /** Top-level model tools: `[run_code, ...directTools]` ONLY. */
  readonly tools: readonly RuntimeTool[];
  /** Inline working tools callable ONLY inside `run_code`. */
  readonly childTools: readonly RuntimeTool[];
  /** Deferred tools callable inside `run_code` (not listed in `run_code`'s SDK). */
  readonly onDemandCallable: readonly RuntimeTool[];
  /** Upstream PTC turn reminder stored on `run_code`. */
  readonly reminder: string;
}

/**
 * Builds the pure upstream mcode 0.7.10 PTC turn catalog:
 * - Removes `mcp_invoke` from top-level and unpacks deferred MCP tools into `run_code`'s callable set.
 * - Moves all ordinary working tools (`isPtcChildTool`) into `run_code` and removes them from top-level.
 * - Keeps ONLY `[run_code, ...directTools]` in top-level model tools.
 * - Enforces mutual exclusion: direct-only tools are blocked inside `run_code`.
 */
export function buildPtcTurnCatalog(input: BuildPtcTurnCatalogInput): PtcTurnCatalogResult {
  const onDemand = splitPtcOnDemandTools(input.tools, input.deferredRegistry);
  const directTools = onDemand.tools.filter(isPtcDirectTool);
  const rawChildTools = onDemand.tools.filter(isPtcChildTool);
  const canConsumeBackgroundBashOutput = rawChildTools.some(
    (tool) =>
      tool.def.name === 'task_output' && (tool.source === undefined || tool.source === 'builtin'),
  );
  const childTools: RuntimeTool[] = prepareBashChildTools(
    rawChildTools,
    canConsumeBackgroundBashOutput,
  );

  const rawScriptRoots =
    isPtcScriptsEnabled(input.beta) && input.ptcScripts
      ? resolvePtcScriptRoots(input.ptcScripts)
      : undefined;
  const scriptRoots =
    rawScriptRoots && input.ptcScripts
      ? resolveSafeImportableScriptRoots(rawScriptRoots, input.ptcScripts)
      : undefined;
  const ptcStore =
    isPtcStoreEnabled(input.beta) && input.ptcSessionStore
      ? input.ptcSessionStore
      : undefined;

  if (rawScriptRoots && input.ptcScripts) {
    const saveTool = createSavePtcScriptTool({
      ...(rawScriptRoots.project
        ? { project: { directory: rawScriptRoots.project, boundary: rawScriptRoots.workspaceDir } }
        : {}),
      user: { directory: rawScriptRoots.user, boundary: input.ptcScripts.dataDir },
      assertNoSymlink: (targetPath, boundary) => assertNoSymlinkBelow(boundary, targetPath),
      refusedImport: findRefusedPtcScriptSpecifier,
    });
    const saveAllowed = input.isSaveScriptAllowed ? input.isSaveScriptAllowed(saveTool) : true;
    if (saveAllowed && !childTools.some((tool) => tool.def.name === saveTool.def.name)) {
      childTools.push(saveTool);
    }
  }

  const trustedNativeTools = childTools.filter(
    (tool) => tool.source === undefined || tool.source === 'builtin',
  );
  const runCode = createPtcRunCodeTool(
    childTools,
    {
      ...(scriptRoots ? { scriptRoots } : {}),
      ...(ptcStore ? { sessionStore: ptcStore } : {}),
      ...(input.liveSessionToolPolicy
        ? { liveSessionToolPolicy: input.liveSessionToolPolicy }
        : {}),
      ...(input.writeReturnArtifact ? { writeReturnArtifact: input.writeReturnArtifact } : {}),
      directToolNames: directTools.map((tool) => tool.def.name),
    },
    trustedNativeTools,
    onDemand.callable,
  );

  const hiddenOnlyToolNames = childTools
    .filter((tool) => !isPtcDirectTool(tool))
    .map((tool) => tool.def.name);
  const reminder = [
    'PTC is enabled for this turn. Use run_code with await tools.<name>(args) for eligible ordinary tools and explicitly return a JSON result. Keep the visible control tools as direct calls. Do not call run_code from inside run_code.',
    ...(hiddenOnlyToolNames.length > 0
      ? [
          `These tools are only callable inside run_code in this turn: ${hiddenOnlyToolNames.join(', ')}.`,
        ]
      : []),
  ].join(' ');

  registerPtcTurnReminder(runCode, reminder);

  return {
    tools: [runCode, ...directTools],
    childTools,
    onDemandCallable: onDemand.callable,
    reminder,
  };
}

export function resolveCodemodeWorker(
  explicitWorkerUrl: URL | undefined,
  options: {
    readonly argv1?: string | undefined;
    readonly exists?: (filePath: string) => boolean;
    readonly pathApi?: Pick<typeof path, 'dirname' | 'join'>;
    readonly urlToPath?: (url: URL) => string;
  } = {},
): {
  readonly workerUrl?: URL;
  readonly wasmPath?: string;
} {
  const fileExists = options.exists ?? existsSync;
  const pathApi = options.pathApi ?? path;
  const urlToPath = options.urlToPath ?? fileURLToPath;

  if (explicitWorkerUrl) {
    let explicitWasmPath: string | undefined;
    if (explicitWorkerUrl.protocol === 'file:') {
      try {
        explicitWasmPath = pathApi.join(
          pathApi.dirname(urlToPath(explicitWorkerUrl)),
          'quickjs.wasm',
        );
      } catch {
        explicitWasmPath = undefined;
      }
    }
    return {
      workerUrl: explicitWorkerUrl,
      ...(explicitWasmPath && fileExists(explicitWasmPath) ? { wasmPath: explicitWasmPath } : {}),
    };
  }

  const entryPath = options.argv1 ?? process.argv[1] ?? '';
  if (!entryPath) return {};
  const entryDirectory = pathApi.dirname(entryPath);
  const bundledWorkerPath = pathApi.join(entryDirectory, 'codemode-worker.js');
  const bundledWasmPath = pathApi.join(entryDirectory, 'quickjs.wasm');
  if (fileExists(bundledWorkerPath) && fileExists(bundledWasmPath)) {
    return { workerUrl: pathToFileURL(bundledWorkerPath), wasmPath: bundledWasmPath };
  }
  return {};
}

function modelCapabilities(
  context: LocalRuntimeTurnToolContext,
): MultimodalAttachmentCapabilities | undefined {
  if (!context.parentAgentConfig) {
    return { support_image: true };
  }
  const model = context.parentAgentConfig.model as { readonly capabilities?: unknown } | undefined;
  const capabilities = model?.capabilities;
  return capabilities && typeof capabilities === 'object' && !Array.isArray(capabilities)
    ? (capabilities as MultimodalAttachmentCapabilities)
    : undefined;
}

function mustStopProgram(outcome: PtcToolExecutionOutcome): boolean {
  return (
    outcome.terminateAgent === true ||
    outcome.error?.code === 'PTC_CANCELLED' ||
    outcome.error?.code === 'PTC_ABORTED' ||
    outcome.retainedFacts.some(
      (fact) => fact.kind === 'plugin_feedback' && fact.phase === 'post_tool_feedback',
    )
  );
}

function classifyChildTruncation(outcome: PtcToolExecutionOutcome): DesktopPtcTruncationVerdict {
  const source = outcome.evidenceSource ?? outcome.source;
  return classifyDesktopPtcTruncation({
    toolName: outcome.record.tool_name,
    ...(source ? { source } : {}),
    result: outcome.result,
    status: outcome.record.status,
    ...(outcome.programmatic ? { programmatic: outcome.programmatic } : {}),
  });
}

function extractOutcomeMediaRefs(
  outcome: PtcToolExecutionOutcome,
  failed: boolean,
): readonly { readonly uri: string; readonly mimeType?: string }[] {
  if (outcome.result === undefined) return [];
  const projected = projectDesktopPtcToolResult(
    outcome.result,
    outcome.record.tool_name,
    outcome.evidenceSource ?? outcome.source,
    {
      ...(outcome.programmatic ? { programmatic: outcome.programmatic } : {}),
      status: !failed ? 'completed' : outcome.record.status === 'unknown' ? 'unknown' : 'failed',
      ...(outcome.resultRewritten ? { rewritten: true } : {}),
      ...(outcome.imageEncoding ? { imageEncoding: outcome.imageEncoding } : {}),
    },
  );
  return projected.refs ?? [];
}

function outcomeToToolResult(toolName: string, outcome: PtcToolExecutionOutcome): ToolResult {
  const rawResult = isRecord(outcome.result) ? outcome.result : undefined;
  if (rawResult === undefined) {
    const text = outcome.error?.message ?? 'Tool execution failed.';
    return {
      tool_name: toolName,
      text,
      content: [{ type: 'text', text }],
      isError: true,
      ...(outcome.terminateAgent ? { terminate: true } : {}),
    };
  }
  const rawContent = Array.isArray(rawResult.content)
    ? (rawResult.content as ToolResultContent[])
    : [];
  const extractedText = rawContent
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
  const text = extractedText || (outcome.isError ? (outcome.error?.message ?? '') : '');
  const content: ToolResultContent[] =
    rawContent.length > 0 ? rawContent : text ? [{ type: 'text', text }] : [];
  const includeStructuredContent =
    outcome.isError !== true &&
    rawResult.isError !== true &&
    outcome.resultRewritten !== true &&
    rawResult.structuredContent !== undefined;
  return {
    tool_name: toolName,
    text,
    content,
    ...(isRecord(rawResult.details) ? { details: rawResult.details } : {}),
    ...(includeStructuredContent
      ? { structuredContent: rawResult.structuredContent as ToolResult['structuredContent'] }
      : {}),
    ...(outcome.programmatic && outcome.resultRewritten !== true
      ? { programmatic: outcome.programmatic }
      : {}),
    ...(outcome.isError ? { isError: true } : {}),
    ...(outcome.terminateAgent ? { terminate: true } : {}),
  };
}

function extractToolResultText(result: ToolResult): string {
  return (result.content ?? [])
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

function buildHostStatusSummary(
  output: CodemodeToolOutput,
  childRecords: readonly PtcToolCallRecord[],
  retainedFacts: readonly PtcRetainedFact[],
  failures: ReadonlyMap<string, ChildFailureNote>,
  toolNames: ReadonlyMap<string, string>,
  maxToolCalls: number = PTC_LIMITS.maxToolCalls,
): readonly string[] {
  const summaries: string[] = [];
  if (output.isError) {
    const completed = childRecords.filter(
      (call) => call.status === 'completed' && !failures.has(call.child_tool_call_id),
    );
    for (const call of completed.slice(0, MAX_LISTED_COMPLETED_CHILDREN)) {
      summaries.push(
        `PTC child ${call.tool_name} (${call.child_tool_call_id}) completed before run_code failed: ${COMPLETED_DO_NOT_REDO} (do not run it again).`,
      );
    }
    const rest = completed.slice(MAX_LISTED_COMPLETED_CHILDREN);
    if (rest.length > 0) {
      const counts = new Map<string, number>();
      for (const call of rest) counts.set(call.tool_name, (counts.get(call.tool_name) ?? 0) + 1);
      const perTool = [...counts].map(([name, count]) => `${name} x${count}`).join(', ');
      summaries.push(
        `PTC also completed ${rest.length} more child calls before run_code failed: ${perTool}. ${COMPLETED_DO_NOT_REDO} (do not run them again).`,
      );
    }
  }
  for (const call of childRecords) {
    if (call.status !== 'completed') {
      summaries.push(
        call.status === 'unknown'
          ? `PTC child ${call.tool_name} (${call.child_tool_call_id}) ended with status unknown; do not replay it automatically.`
          : `PTC child ${call.tool_name} (${call.child_tool_call_id}) ended with status failed.`,
      );
    }
  }
  for (const fact of retainedFacts) {
    summaries.push(...factSummary(fact, { toolNames, failures, maxToolCalls }));
  }
  return summaries;
}

function factSummary(
  fact: PtcRetainedFact,
  context: {
    readonly toolNames?: ReadonlyMap<string, string>;
    readonly failures?: ReadonlyMap<string, ChildFailureNote>;
    readonly maxToolCalls?: number;
  } = {},
): readonly string[] {
  const toolNames = context.toolNames ?? new Map<string, string>();
  switch (fact.kind) {
    case 'truncation': {
      if (fact.truncated !== 'true') return [];
      const fullPath =
        fact.continuation && typeof fact.continuation.full_output_path === 'string'
          ? fact.continuation.full_output_path
          : undefined;
      const ref = fullPath ? ` Full output: ${fullPath}.` : '';
      return [
        `PTC child ${toolNames.get(fact.child_tool_call_id) ?? 'unknown-tool'} (${fact.child_tool_call_id}) output was truncated.${ref}`,
      ];
    }
    case 'background_task':
      return [
        `PTC started background task ${fact.task_id}; run_code completion does not mean that task has finished.`,
      ];
    case 'bash_exit':
      return [
        `PTC Bash child ${fact.child_tool_call_id} completed with exit code ${String(fact.exit_code)}.`,
      ];
    case 'approval':
      return [
        `PTC child ${fact.child_tool_call_id} approval was ${fact.status}; that call did not run and the program continued.`,
      ];
    case 'outcome_unknown':
      return [
        `PTC child ${fact.child_tool_call_id} has an unknown outcome; do not replay it automatically.`,
      ];
    case 'child_error': {
      if (fact.code === 'PTC_RESULT_DELIVERY_FAILED') {
        return [
          `PTC child ${fact.child_tool_call_id} result delivery failed; its completed side-effect record remains authoritative.`,
        ];
      }
      if (fact.code === PTC_RESULT_TOO_LARGE) {
        return [
          `PTC child ${toolNames.get(fact.child_tool_call_id) ?? 'unknown-tool'} (${fact.child_tool_call_id}) ran, but its result exceeded a bridge size limit and was not delivered (${PTC_RESULT_TOO_LARGE}); the program continued.`,
        ];
      }
      const message = context.failures?.get(fact.child_tool_call_id)?.message;
      const child = `PTC child ${toolNames.get(fact.child_tool_call_id) ?? 'unknown-tool'} (${fact.child_tool_call_id}) failed with ${fact.code}`;
      if (message === undefined) return [`${child}.`];
      const excerpt = Array.from(message).slice(0, FAILURE_EXCERPT_CHARS).join('');
      return [`${child}; tool message: ${JSON.stringify(excerpt)}.`];
    }
    case 'plugin_feedback':
      return fact.text ? [] : [`PTC child ${fact.child_tool_call_id} returned mandatory plugin feedback.`];
    case 'terminate_agent':
      return ['PTC requested that the Agent terminate.'];
    case 'delivery_incomplete':
      return [
        fact.reason === 'outer_limit'
          ? 'PTC outer result exceeded the delivery budget; not all feedback or output was delivered.'
          : 'PTC output delivery was incomplete.',
      ];
    case 'media_delivery':
      return mediaDeliverySummary(fact, toolNames.get(fact.child_tool_call_id));
    case 'budget_exceeded':
      return [
        fact.budget === 'tool_calls' && fact.refused_calls !== undefined
          ? `PTC refused ${fact.refused_calls} child calls after reaching the ${context.maxToolCalls ?? PTC_LIMITS.maxToolCalls}-call limit.`
          : `PTC ${fact.budget} budget was exceeded; the program stopped before additional work could run.`,
      ];
    default:
      return [];
  }
}

function toPtcExecutionResult(
  output: CodemodeToolOutput,
  details: PtcExecutionDetails,
  media: readonly PtcMediaDelivery[],
  storeWrites: PtcStoreCommit | undefined,
  refusedToolCalls = 0,
  syntaxError = false,
): PtcExecutionResult {
  const base = {
    childCalls: [] as const,
    details,
    media,
    incomplete: details.child_calls.some((call) => call.status === 'unknown'),
    ...(storeWrites ? { storeWrites } : {}),
    ...(refusedToolCalls > 0 ? { refusedToolCalls } : {}),
  };
  if (!output.isError) {
    return {
      status: 'completed',
      value: output.rawOutput,
      valueJson: output.rawOutput,
      ...base,
    };
  }
  const status =
    output.errorKind === 'timeout'
      ? 'timed_out'
      : output.errorKind === 'aborted'
        ? 'cancelled'
        : 'failed';
  const code =
    output.errorKind === 'timeout'
      ? output.errorBudget === 'compute'
        ? 'compute_budget_exceeded'
        : 'wall_clock_exceeded'
      : output.errorKind === 'aborted'
        ? 'cancelled'
        : output.errorKind === 'sandbox'
          ? 'worker_error'
          : 'guest_error';
  return {
    status,
    error: {
      code,
      message: output.errorMessage ?? 'PTC script execution failed.',
      ...(syntaxError ? { syntaxError: true } : {}),
    },
    ...base,
  };
}

function failedRunCode(code: string, message: string): ToolResult {
  const text = `<ptc_error code="${code}">${message}</ptc_error>`;
  return {
    tool_name: RUN_CODE_NAME,
    text,
    content: [{ type: 'text', text }],
    details: { ptc: { version: 1, child_calls: [], retained_facts: [] } },
    isError: true,
  };
}

function anyAbortSignal(first: AbortSignal | undefined, second: AbortSignal): AbortSignal {
  return first ? AbortSignal.any([first, second]) : second;
}

function combineOptionalSignals(
  first: AbortSignal | undefined,
  second: AbortSignal | undefined,
): AbortSignal | undefined {
  if (first && second) return AbortSignal.any([first, second]);
  return first ?? second;
}

async function awaitBoundedDrain(
  scheduler: PtcSubcallScheduler,
  waitMs: number,
): Promise<void> {
  if (scheduler.isIdle() || waitMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      scheduler.drain(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function releaseProgramAfterDrain(
  scheduler: PtcSubcallScheduler,
  turnIdentity: object,
  program: object,
): Promise<void> {
  try {
    await scheduler.drain();
    if (pendingProgramByTurn.get(turnIdentity) === program) {
      pendingProgramByTurn.delete(turnIdentity);
    }
  } catch {
    // Keep turn blocked if drainage fails to settle.
  }
}

export function buildPtcRunCodeDescription(
  childTools: readonly RuntimeTool[],
  options: { readonly ptcStore?: boolean } = {},
): string {
  const parts: string[] = [
    ...hiddenToolsParagraph(childTools),
    'Execute a JavaScript async function body, not TypeScript. Use `await tools.<name>(args)` (or `await tools["<name>"](args)` when a tool name contains characters such as `-`) for the eligible tools below, await every foreground call, and return a JSON-serializable result. Put independent calls in one `Promise.all`: file reads, file searches, and web page fetches run concurrently, while shell commands, edits, writes, and MCP tools run sequentially. Do not call `run_code` or top-level control tools from inside `run_code`.',
    'Each tool call resolves to the tool output text (a string) and throws on failure — including non-zero `tools.bash` exit codes (such as `grep`/`rg` returning 1 with no matches). Inside `Promise.all`, one rejection aborts the script and cancels sibling calls; use `Promise.allSettled`, `try`/`catch`, or `|| true` when a call may fail. Only the script return value and console output reach the model.',
    options.ptcStore
      ? 'No Node, file system, network, or timers. Variables do not persist between run_code calls; store(key, value, desc) keeps a JSON-serializable value for later run_code calls in this session, with an optional one-line desc of what it is for, and load(key) returns a copy, or undefined if missing. Values stored in a call are saved when it finishes, including when it throws; if it is stopped or times out they are discarded. Stored values last until the app restarts.'
      : 'No Node, file system, network, timers, or persistent state between launches.',
    ...(childTools.some((tool) => tool.def.name === 'bash') ? [WALL_CLOCK_HINT] : []),
    ...longBodyAdviceParagraph(childTools),
  ];
  if (childTools.length > 0) {
    parts.push(renderPtcChildToolSdk(childTools));
  }
  return parts.join('\n\n');
}

/**
 * Tools whose own instructions (the Browser Skill, the `mavis_*` description) document a result
 * object instead of the output text: `r.isError`, `r.output` and structured `r.data`. A failed
 * call returns that object too, so the program can read `r.data` before it decides.
 */
function returnsResultObject(toolName: string): boolean {
  return toolName === 'browser' || toolName === 'mcp_browser' || toolName.startsWith('mavis_');
}

function hiddenToolsParagraph(childTools: readonly RuntimeTool[]): readonly string[] {
  const names = childTools.filter((tool) => !isPtcDirectTool(tool)).map((tool) => tool.def.name);
  if (names.length === 0) return [];
  const one = names.length === 1;
  return [
    `In this turn ${names.join(', ')} ${one ? 'is not a top-level tool' : 'are not top-level tools'}; calling ${one ? 'it' : 'them'} directly is rejected. Call ${one ? 'it' : 'them'} only inside run_code as await tools.<name>(args).`,
  ];
}

/**
 * Compact TypeScript SDK listing ONLY the inline `childTools` of this PTC turn
 * (matching upstream `renderPtcToolSdk`). Deferred MCP tools from `tool_search`
 * are deliberately excluded so `run_code`'s description stays compact.
 */
export function renderPtcChildToolSdk(tools: readonly RuntimeTool[]): string {
  return [
    'declare const tools: {',
    ...tools.flatMap((tool) => [
      ...tool.def.description.split('\n').map((line) => `  // ${line}`),
      ...toolSignature(tool.def.name, tool.def.schema),
    ]),
    '};',
    "// Arguments are validated against each tool's schema when called; an invalid argument throws.",
  ].join('\n');
}

function toolSignature(name: string, schema: unknown): readonly string[] {
  const result = returnsResultObject(name)
    ? '{ isError: boolean; output: string; data?: any }'
    : 'string';
  const members = topLevelMembers(schema);
  if (!members) {
    return [`  ${JSON.stringify(name)}: (args: ${schemaType(schema)}) => Promise<${result}>;`];
  }
  return [
    `  ${JSON.stringify(name)}: (args: {`,
    ...members.map(
      ({ text, description }) => `    ${text}${description ? ` // ${description}` : ''}`,
    ),
    `  }) => Promise<${result}>;`,
  ];
}

interface ObjectMember {
  readonly text: string;
  readonly description?: string;
}

function topLevelMembers(schema: unknown): readonly ObjectMember[] | undefined {
  if (!isRecord(schema) || '$ref' in schema || 'const' in schema || schema.type !== 'object') {
    return undefined;
  }
  if (compositeSchemaType(schema, 0) !== undefined) return undefined;
  const members = objectMembers(schema, 0);
  return members.length > 0 ? members : undefined;
}

function schemaDescription(schema: unknown): string | undefined {
  if (!isRecord(schema) || typeof schema.description !== 'string') return undefined;
  return schema.description.trim().replace(/\r\n?|[\n\u2028\u2029]/gu, ' ') || undefined;
}

function schemaType(value: unknown, depth = 0): string {
  if (value === false) return 'never';
  if (!isRecord(value) || depth > 12 || '$ref' in value) return 'unknown';
  if ('const' in value) return literalType(value.const);
  return compositeSchemaType(value, depth) ?? typedSchemaType(value, depth);
}

function compositeSchemaType(value: Record<string, unknown>, depth: number): string | undefined {
  if (Array.isArray(value.enum)) return value.enum.map(literalType).join(' | ') || 'never';
  const union = value.anyOf ?? value.oneOf;
  if (Array.isArray(union)) {
    return union.map((entry) => `(${schemaType(entry, depth + 1)})`).join(' | ') || 'never';
  }
  if (Array.isArray(value.allOf)) {
    return value.allOf.map((entry) => `(${schemaType(entry, depth + 1)})`).join(' & ') || 'unknown';
  }
  if (Array.isArray(value.type)) {
    return value.type.map((type) => schemaType({ ...value, type }, depth + 1)).join(' | ');
  }
  return undefined;
}

function typedSchemaType(value: Record<string, unknown>, depth: number): string {
  switch (value.type) {
    case 'null':
      return 'null';
    case 'boolean':
    case 'string':
      return value.type;
    case 'number':
    case 'integer':
      return 'number';
    case 'array':
      return `Array<${schemaType(value.items, depth + 1)}>`;
    case 'object':
      return objectSchemaType(value, depth);
    default:
      return 'unknown';
  }
}

function objectMembers(value: Record<string, unknown>, depth: number): ObjectMember[] {
  const properties = isRecord(value.properties) ? value.properties : {};
  const required = new Set(Array.isArray(value.required) ? value.required : []);
  const members: ObjectMember[] = Object.entries(properties).map(([key, schema]) => ({
    text: `${JSON.stringify(key)}${required.has(key) ? '' : '?'}: ${schemaType(schema, depth + 1)};`,
    description: schemaDescription(schema),
  }));
  if (members.length > 0 && value.additionalProperties !== false) {
    members.push({ text: '[key: string]: unknown;' });
  }
  return members;
}

function objectSchemaType(value: Record<string, unknown>, depth: number): string {
  const members = objectMembers(value, depth);
  if (members.length === 0) {
    return value.additionalProperties === false ? '{}' : 'Record<string, unknown>';
  }
  return `{ ${members.map((member) => member.text).join(' ')} }`;
}

function literalType(value: unknown): string {
  return JSON.stringify(value) ?? 'unknown';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function prepareBashChildTools(
  childTools: readonly RuntimeTool[],
  background: boolean,
): RuntimeTool[] {
  const hasNativeBash = childTools.some(
    (tool) => tool.def.name === 'bash' && (tool.source === undefined || tool.source === 'builtin'),
  );
  if (!hasNativeBash) return [...childTools];
  const definition = createLocalBashToolDefinition({
    background,
    shell: resolveLocalBashShell(),
  });
  return childTools.map((tool) => {
    if (tool.def.name !== 'bash' || (tool.source !== undefined && tool.source !== 'builtin')) {
      return tool;
    }
    return {
      ...tool,
      def: { ...tool.def, schema: definition.schema, description: definition.description },
    };
  });
}

function createPtcMcpInvokeRefusalTool(): RuntimeTool {
  return {
    def: {
      name: 'mcp_invoke',
      description: PTC_MCP_INVOKE_REFUSAL_MESSAGE,
      schema: Type.Record(Type.String(), Type.Unknown()),
    },
    impl: {
      execute: async () => ({
        tool_name: 'mcp_invoke',
        text: PTC_MCP_INVOKE_REFUSAL_MESSAGE,
        content: [{ type: 'text', text: PTC_MCP_INVOKE_REFUSAL_MESSAGE }],
        isError: true,
        details: { ok: false, errorCode: 'INVALID_ARGUMENT' },
      }),
    },
  };
}

function resolveSafeImportableScriptRoots(
  rawRoots: PtcScriptRoots,
  input: PtcScriptDirectoryInput,
): PtcScriptRoots {
  let project = rawRoots.project;
  if (project) {
    try {
      assertNoSymlinkBelow(rawRoots.workspaceDir, project);
    } catch {
      project = undefined;
    }
  }
  const userOwnedSkillRoots = new Set(
    (input.skillRoots ?? [])
      .filter((root) => root.workspaceBoundary === undefined)
      .map((root) => path.resolve(root.rootPath)),
  );
  const droppedSkills = new Set(
    (input.skillRoots ?? []).flatMap((root) => {
      if (root.workspaceBoundary === undefined) return [];
      const resolved = path.resolve(root.rootPath);
      if (userOwnedSkillRoots.has(resolved)) return [];
      try {
        assertNoSymlinkBelow(root.workspaceBoundary, root.rootPath);
        return [];
      } catch {
        return [resolved];
      }
    }),
  );
  const skills =
    droppedSkills.size === 0
      ? rawRoots.skills
      : rawRoots.skills.filter((skill) => !droppedSkills.has(skill));
  return {
    ...(project !== undefined ? { project } : {}),
    user: rawRoots.user,
    skills,
    homeDir: rawRoots.homeDir,
    workspaceDir: rawRoots.workspaceDir,
  };
}

export const RUN_CODE_DESCRIPTION_DEFAULTS = {
  missing: 'run_code call without a description',
  blank: 'run_code call with a blank description',
  non_string: 'run_code call with a non-string description',
} as const;

export type RunCodeDescriptionDefaultReason = keyof typeof RUN_CODE_DESCRIPTION_DEFAULTS;

export function runCodeDescriptionDefaultReason(
  description: unknown,
): RunCodeDescriptionDefaultReason | undefined {
  if (description === undefined) return 'missing';
  if (typeof description !== 'string') return 'non_string';
  return description.trim() ? undefined : 'blank';
}

export function withDefaultRunCodeDescription<T>(input: T): T {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const record = input as Record<string, unknown>;
  const reason = runCodeDescriptionDefaultReason(record.description);
  if (!reason) return input;
  return { ...record, description: RUN_CODE_DESCRIPTION_DEFAULTS[reason] } as T;
}

/** `inputs: null` is how a model writes "no inputs"; the schema would refuse the null. */
function withoutEmptyInputs(input: unknown): unknown {
  if (!isRecord(input) || !('inputs' in input)) return input;
  const { inputs, ...rest } = input;
  return inputs === null || inputs === undefined ? rest : input;
}

/**
 * Binds `inputs` for the program. It is a global, so a program that declares its own `inputs`
 * still compiles, and it shares the program's first line, so line numbers in errors stay right.
 */
function bindProgramInputs(code: string, inputsJson: string | undefined): string {
  if (inputsJson === undefined && !/\binputs\b/u.test(code)) return code;
  return `globalThis.inputs = Object.freeze(JSON.parse(${JSON.stringify(inputsJson ?? '{}')})); ${code}`;
}

/** What QuickJS prints for a program it could not compile: no function name in the frame. */
const COMPILE_ERROR = /SyntaxError: [^\n]*\n\s+at codemode\.js:(\d+)(?::\d+)?(?=\n|$)/u;

/**
 * The failed program's text with the source lines around a compile error and at most one hint;
 * undefined for every other result. The first line shares the engine's line with the wrapper and
 * the `inputs` binding, so its column would point at the wrong character and is left out.
 */
function compileErrorDetail(
  output: CodemodeToolOutput,
  code: string,
): PtcSyntaxErrorDetail | undefined {
  if (!output.isError) return undefined;
  const match = COMPILE_ERROR.exec(output.rawOutput);
  if (!match) return undefined;
  const engine = match[1] === '1' ? match[0].replace(/:1:\d+$/u, ':1') : match[0];
  const detail = formatPtcSyntaxErrorDetail(engine, code);
  return { ...detail, text: output.rawOutput.replace(match[0], () => detail.text) };
}

export function buildRunCodeScriptProgram(scriptPath: string, argsJson: string): string {
  const quotedPath = JSON.stringify(scriptPath);
  return [
    `const __m = await import(${quotedPath});`,
    `if (typeof __m.default !== "function") throw new TypeError("run_code script needs a default export function: " + ${quotedPath});`,
    `return await __m.default(JSON.parse(${JSON.stringify(argsJson)}));`,
  ].join('\n');
}

function serializeScriptArgs(args: unknown): string {
  if (args === undefined) return 'null';
  try {
    const json = JSON.stringify(args);
    if (json === undefined) {
      throw new Error('run_code args must be JSON-serializable.');
    }
    return json;
  } catch (error) {
    if (error instanceof Error && error.message === 'run_code args must be JSON-serializable.') {
      throw error;
    }
    throw new Error('run_code args must be JSON-serializable.');
  }
}

function hasInlineCode(value: unknown): boolean {
  return typeof value === 'string' ? value.trim().length > 0 : value !== undefined && value !== null;
}

export function expandRunCodeScriptArguments(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const record = input as Record<string, unknown>;
  if (record.path === undefined || record.path === null) return input;
  if (typeof record.path !== 'string') {
    throw new Error('run_code path must be a non-empty string.');
  }
  const trimmedPath = record.path.trim();
  if (!trimmedPath) {
    const { path: _ignoredPath, args: _ignoredArgs, ...rest } = record;
    return rest;
  }
  if (hasInlineCode(record.code)) {
    throw new Error('run_code takes either code or path, not both.');
  }
  const argsJson = serializeScriptArgs(record.args);
  const { path: _path, args: _args, ...rest } = record;
  return {
    ...rest,
    code: buildRunCodeScriptProgram(trimmedPath, argsJson),
  };
}

const WIN_DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const URL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const JS_MODULE_EXT = /\.(?:mjs|js)$/i;

function isSpecifierRefusedForSave(specifier: string): boolean {
  const trimmed = specifier.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) return true;
  if (WIN_DRIVE_PATH.test(trimmed)) return false;
  if (URL_SCHEME.test(trimmed)) return true;
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return false;
  if (path.isAbsolute(trimmed)) return false;
  if (!/[\\/]/.test(trimmed) && !JS_MODULE_EXT.test(trimmed)) return true;
  return false;
}

/**
 * Scan ES module source for static (`import ... from "..."`, `import "..."`,
 * `export ... from "..."`) and dynamic (`import("...")`) string-literal
 * specifiers while skipping comments, strings, and template literals.
 */
export function extractPtcScriptImports(source: string): readonly string[] {
  const specifiers: string[] = [];
  const len = source.length;
  let i = 0;

  const isIdentStart = (code: number) =>
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36;
  const isIdentPart = (code: number) => isIdentStart(code) || (code >= 48 && code <= 57);

  const skipWsAndComments = () => {
    while (i < len) {
      const ch = source.charCodeAt(i);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 11 || ch === 0xfeff) {
        i += 1;
        continue;
      }
      if (ch === 47 && i + 1 < len) {
        const next = source.charCodeAt(i + 1);
        if (next === 47) {
          i += 2;
          while (i < len && source.charCodeAt(i) !== 10) i += 1;
          continue;
        }
        if (next === 42) {
          i += 2;
          while (i + 1 < len && !(source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47)) {
            i += 1;
          }
          i = Math.min(len, i + 2);
          continue;
        }
      }
      break;
    }
  };

  const readStringLiteral = (): string | undefined => {
    const quote = source.charCodeAt(i);
    if (quote !== 34 && quote !== 39) return undefined;
    i += 1;
    let out = '';
    while (i < len) {
      const ch = source.charCodeAt(i);
      if (ch === quote) {
        i += 1;
        return out;
      }
      if (ch === 92 && i + 1 < len) {
        const esc = source[i + 1]!;
        if (esc === 'n') out += '\n';
        else if (esc === 'r') out += '\r';
        else if (esc === 't') out += '\t';
        else out += esc;
        i += 2;
        continue;
      }
      if (ch === 10 || ch === 13) return undefined;
      out += source[i]!;
      i += 1;
    }
    return undefined;
  };

  const readSimpleTemplateLiteral = (): string | undefined => {
    if (source.charCodeAt(i) !== 96) return undefined;
    i += 1;
    let out = '';
    let hasInterpolation = false;
    while (i < len) {
      const ch = source.charCodeAt(i);
      if (ch === 96) {
        i += 1;
        return hasInterpolation ? undefined : out;
      }
      if (ch === 92 && i + 1 < len) {
        out += source[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === 36 && i + 1 < len && source.charCodeAt(i + 1) === 123) {
        hasInterpolation = true;
        i += 2;
        let depth = 1;
        while (i < len && depth > 0) {
          const inner = source.charCodeAt(i);
          if (inner === 123) depth += 1;
          else if (inner === 125) depth -= 1;
          else if (inner === 34 || inner === 39) {
            readStringLiteral();
            continue;
          } else if (inner === 96) {
            readSimpleTemplateLiteral();
            continue;
          }
          i += 1;
        }
        continue;
      }
      out += source[i]!;
      i += 1;
    }
    return undefined;
  };

  let prevNonWsChar = '';

  while (i < len) {
    skipWsAndComments();
    if (i >= len) break;

    const ch = source.charCodeAt(i);
    if (ch === 34 || ch === 39) {
      readStringLiteral();
      prevNonWsChar = '"';
      continue;
    }
    if (ch === 96) {
      readSimpleTemplateLiteral();
      prevNonWsChar = '`';
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(source.charCodeAt(i))) i += 1;
      const word = source.slice(start, i);

      if (prevNonWsChar !== '.' && word === 'import') {
        skipWsAndComments();
        const nextChar = source[i];
        if (nextChar === '(') {
          i += 1;
          skipWsAndComments();
          const spec =
            source[i] === '"' || source[i] === "'"
              ? readStringLiteral()
              : source[i] === '`'
                ? readSimpleTemplateLiteral()
                : undefined;
          if (spec !== undefined) specifiers.push(spec);
          prevNonWsChar = '(';
          continue;
        }
        if (nextChar === '"' || nextChar === "'") {
          const spec = readStringLiteral();
          if (spec !== undefined) specifiers.push(spec);
          prevNonWsChar = '"';
          continue;
        }
        if (nextChar === '.') {
          prevNonWsChar = 'w';
          continue;
        }
        let braceDepth = 0;
        while (i < len) {
          skipWsAndComments();
          if (i >= len) break;
          const c = source[i]!;
          if (c === ';') break;
          if (c === '{') {
            braceDepth += 1;
            i += 1;
            continue;
          }
          if (c === '}') {
            braceDepth = Math.max(0, braceDepth - 1);
            i += 1;
            continue;
          }
          if (braceDepth === 0 && isIdentStart(source.charCodeAt(i))) {
            const wStart = i;
            i += 1;
            while (i < len && isIdentPart(source.charCodeAt(i))) i += 1;
            if (source.slice(wStart, i) === 'from') {
              skipWsAndComments();
              const spec = readStringLiteral();
              if (spec !== undefined) specifiers.push(spec);
              break;
            }
            continue;
          }
          i += 1;
        }
        prevNonWsChar = 'w';
        continue;
      }

      if (prevNonWsChar !== '.' && word === 'export') {
        const saved = i;
        skipWsAndComments();
        if (source[i] === '*' || source[i] === '{') {
          let braceDepth = 0;
          let foundFrom = false;
          while (i < len) {
            skipWsAndComments();
            if (i >= len) break;
            const c = source[i]!;
            if (c === ';') break;
            if (c === '{') {
              braceDepth += 1;
              i += 1;
              continue;
            }
            if (c === '}') {
              braceDepth = Math.max(0, braceDepth - 1);
              i += 1;
              continue;
            }
            if (braceDepth === 0 && isIdentStart(source.charCodeAt(i))) {
              const wStart = i;
              i += 1;
              while (i < len && isIdentPart(source.charCodeAt(i))) i += 1;
              if (source.slice(wStart, i) === 'from') {
                skipWsAndComments();
                const spec = readStringLiteral();
                if (spec !== undefined) {
                  specifiers.push(spec);
                  foundFrom = true;
                }
                break;
              }
              continue;
            }
            if (braceDepth === 0 && c === '\n') break;
            i += 1;
          }
          if (!foundFrom) i = saved;
        } else {
          i = saved;
        }
        prevNonWsChar = 'w';
        continue;
      }

      prevNonWsChar = 'w';
      continue;
    }

    prevNonWsChar = source[i]!;
    i += 1;
  }

  return specifiers;
}

function findRefusedPtcScriptSpecifier(source: string): string | undefined {
  for (const specifier of extractPtcScriptImports(source)) {
    if (isSpecifierRefusedForSave(specifier)) {
      return specifier.trim() || '""';
    }
  }
  return undefined;
}

export function findRefusedPtcScriptImport(source: string): string | undefined {
  const display = findRefusedPtcScriptSpecifier(source);
  if (display === undefined) return undefined;
  return (
    `Saved scripts run inside run_code, not Node.js, so they cannot import ${display}. ` +
    'Use tools.read, tools.write or tools.bash in the script instead, then save again.'
  );
}

function isReadOnlyBtwToolContext(toolCtx: unknown): boolean {
  return (
    typeof toolCtx === 'object' &&
    toolCtx !== null &&
    (toolCtx as { readonly isBtwSideSession?: unknown }).isBtwSideSession === true
  );
}
