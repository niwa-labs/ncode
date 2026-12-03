import {
  createContinuationControl,
  resolveChildBashSteeringContext,
  prepareInitialImmediateSendBatch,
  withGenuineQueryProvenance,
} from './user-input-control.js';
import {
  type LLMModelConfig,
  type ContextWireProjection,
  type PiBeforeLlmCallHook,
  type PiBeforeLlmCallHookInput,
  type PiEventWriter,
  type PiTurnHooks,
  type RunTurnCaller,
  type RunTurnInput,
  type UserMessageInput,
  toPiUserMessage,
} from '@mavis/agent-core/pi-turn-runner';
import { type RuntimeTool, type ToolExecutionContext } from '@mavis/agent-core/tools';
import { prepareBashTurnTools } from '../assembly/local-turn-tool-catalog.js';
import { readPtcChildTools } from '../assembly/local-turn-tool-ptc-catalog.js';
import { restoreSkillPreloadReceiptsFromHistory } from '../assembly/skill-preload-receipts.js';
import { createPluginAgentRoster } from '../assembly/turn-capability-lifecycle.js';
import { buildCompletedTerminalStatusEvent } from '@mavis/agent-core/event-bridge';
import {
  beginLocalPluginHookTurn,
  createLocalPluginHookEventReporter,
  emitLocalPluginHookWarnings,
  localPluginHookCoordinator as pluginHookCoordinator,
} from '../assembly/local-turn-plugin-hooks.js';
import type { HistoryReconcileIntent } from '../history/contracts.js';
import { piCompatibleTurnHistory } from '../history/canonical-history-validation.js';
import type { CanonicalHistoryMessage } from '../history/contracts.js';
import type { TurnWireModelContext } from '../../compaction/context-wire.js';
import { createLogger } from '@mavis/logging';
import type {
  AgentExecutionSnapshot,
  AgentHostUserInput,
  TurnOutputContract,
} from '../preparation/contracts.js';
import type {
  AgentHostSteeringMessage,
  AgentHostTurnOutcome,
  LocalTurnExecutionInput,
  LocalTurnExecutor,
} from '../runner/contracts.js';
import {
  assertLocalOutputFormatCapability,
  buildTurnPayloadTransforms,
} from '../assembly/local-turn-payload-transform.js';
import {
  AgentHostDependencyUnavailableError,
  assertAgentHostCapabilityAvailable,
} from '../empty-dependencies.js';
import {
  createLocalTurnEventWriter,
  type LocalTurnEventWriter,
} from '../events/runtime-event-writer.js';
import { AgentEventAssociationError } from '../local-agent-host.js';
import {
  createTurnPromptSuggestionCapture,
  PromptSuggestionCommitRelay,
  readPromptSuggestionScope,
  withPromptSuggestionHooks,
  type PromptSuggestionScope,
} from '../runner/prompt-suggestion/capture.js';
import { inputReviewRunnerOptions } from '../runner/policy/input-review-runner-options.js';
import { createLocalCuScreenshotPruner } from '../runner/local-cu-screenshot-pruner.js';
import { applyProcessLocalToolResultPolicy } from '../runner/policy/process-local-tool-result-policy.js';
import {
  checkpointBeforeLlmCallHook,
  withCheckpointPolicy,
} from './turn-checkpoint-policy.js';
import type {
  LocalContextUsagePromptRange,
  LocalRuntimeTurnExecutorOptions,
  LocalRuntimeTurnRunnerResult,
  LocalTurnHookMergeOptions,
  LocalTurnPermissionResolution,
  PreparedSteeringUserMessage,
} from './contracts.js';
import {
  joinPrompt,
  joinUserPrompt,
  isLightweightRootSession,
  LIGHTWEIGHT_TOOL_CALL_FALLBACK,
  readPreparedContextUsagePromptRanges,
  readPreparedSystemPrompt,
  readPreparedSystemPromptSections,
  renderAgentRuntimeReminders,
  resolveProviderContextMode,
} from './prompt.js';
import {
  createAgentHostPluginHookTranscript,
  type AgentHostPluginHookTranscript,
} from '../tools/index.js';
import { withPluginAutomaticCompactionLifecycle } from './plugin-hook-compaction-lifecycle.js';
import { createControlledToolHooks } from './plugin-hook-tool-lifecycle.js';
import { createExecutionBudgetReminder } from '../runner/execution-budget-reminder.js';
import { withExecutionObservability } from './execution-observability.js';
import {
  createTurnLlmCallObservation,
  type TurnLlmCallObservation,
} from './llm-logging.js';
import {
  ackCommittedToolResultTailClaims,
  attachCommittedFacts,
  attachWaitingForUser,
  continuationRunMode,
  contentReviewOptions,
  hostOutputTokenCap,
  providerHistory,
  resolveLlmRetryOptions,
} from './turn-execution-policy.js';

export type {
  LocalRuntimeTurnExecutorOptions,
  LocalRuntimeTurnReconcileSignal,
  LocalRuntimeTurnRunnerPort,
  LocalRuntimeTurnRunnerInput,
  LocalRuntimeTurnRunnerResult,
  LocalRuntimeTurnRuntimeOutcome,
  LocalRuntimeTurnToolContext,
  LocalTurnEventWriter,
  LocalTurnExecutionPreparation,
  LocalTurnExecutionPreparationSource,
  LocalTurnFileChangeLifecycle,
  LocalTurnPermissionResolution,
} from './contracts.js';

export type {
  LocalTurnOutputTokenCapResolver,
  LocalTurnToolPolicyGuard,
} from '../runner/contracts.js';

type PiAgentMessage = NonNullable<RunTurnInput['history']>[number];
type LocalPluginHookAdmissionTransaction = Awaited<
  ReturnType<typeof beginLocalPluginHookTurn>
>['transaction'];

/** mcode:turn phase timings (spec §4): debug logs around each turn phase. */
const turnPhaseLog = createLogger('mcode:turn');

function logTurnPhase(sessionId: string, turnId: string, phase: string, startedAtMs: number): void {
  turnPhaseLog.debug('turn phase', {
    sessionId,
    turnId,
    phase,
    durationMs: Math.max(0, performance.now() - startedAtMs),
  });
}
interface LocalPluginSubagentInput {
  readonly childSessionId: string;
  readonly childTurnId: string;
  readonly agentId?: string;
  readonly agentType: string;
  readonly agentTranscriptPath?: string;
  readonly agentCodexTranscriptPath?: string;
}

/**
 * Host-owned orchestration around a neutral runtime port. All work that can
 * fail before runtime invocation stays inside `execute()`, so LocalAgentHost
 * can commit exactly one failed terminal before receipt/release.
 */
export class LocalRuntimeTurnExecutor<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
  TContext extends ToolExecutionContext = ToolExecutionContext,
> implements LocalTurnExecutor<TAgent> {
  private readonly promptSuggestions = new PromptSuggestionCommitRelay(
    () => this.options.promptSuggestion,
  );
  private readonly committedTitleReviews = new WeakMap<
    AgentHostTurnOutcome,
    { readonly sessionId: string; readonly turnId: string; readonly replyMessageId?: string }
  >();
  private readonly committedReceiptScopes = new WeakMap<
    AgentHostTurnOutcome,
    { readonly sessionId: string; readonly turnId: string }
  >();
  constructor(private readonly options: LocalRuntimeTurnExecutorOptions<TAgent, TContext>) {
    validateOptions(options);
  }
  async execute(input: LocalTurnExecutionInput<TAgent>): Promise<AgentHostTurnOutcome> {
    let unboundPluginHookTranscriptCleanup: (() => Promise<void>) | undefined;
    try {
      const eventWriter = createLocalTurnEventWriter(input, this.options.projectRuntimeEvent, {
        retainEvents: this.options.runtime.acceptsEventSummary !== true,
      });
      const pluginHookEventReporter = createLocalPluginHookEventReporter({
        writer: eventWriter,
        sessionId: input.lease.sessionId,
        turnId: input.lease.turnId,
        ...(this.options.tuiProductPolicy === true
          ? { terminalSequenceSurface: 'tui' as const }
          : {}),
      });
      const pluginHookProjection = input.pluginHooks?.length
        ? await this.resolvePluginHookProjection(input)
        : { runtimeContext: this.resolvePluginHookRuntimeContext(input) };
      const pluginHookTranscriptWriter = pluginHookProjection.writer;
      unboundPluginHookTranscriptCleanup = pluginHookTranscriptCleanup(pluginHookTranscriptWriter);
      const pluginHookRuntimeContext = pluginHookProjection.runtimeContext;
      const contextualInput = input.pluginHooks?.length
        ? {
            ...input,
            pluginHookRuntimeContext,
            pluginHookEventReporter,
            ...(pluginHookTranscriptWriter ? { pluginHookTranscriptWriter } : {}),
          }
        : { ...input, pluginHookEventReporter };
      const clearPluginHookSessionPermissions = this.options.clearPluginHookSessionPermissions;
      const sessionOwnershipClaim = resolvePluginHookSessionOwnershipClaim(
        this.options.preparePluginHookSessionOwnership,
        input.lease.leaseId,
      );
      if (sessionOwnershipClaim) {
        await this.options.preparePluginHookSessionOwnership?.({
          sessionId: input.lease.sessionId,
          turnId: input.lease.turnId,
          ownershipClaimId: sessionOwnershipClaim,
        });
      }
      const admission = await beginLocalPluginHookTurn(contextualInput, {
        ...pluginHookRuntimeContext,
        ...(pluginHookTranscriptWriter
          ? { transcriptCleanup: () => pluginHookTranscriptWriter.cleanup() }
          : {}),
        ...(clearPluginHookSessionPermissions
          ? {
              sessionEndCleanup: () => clearPluginHookSessionPermissions(input.lease.sessionId),
            }
          : {}),
      });
      unboundPluginHookTranscriptCleanup = undefined;
      await this.commitPluginHookAdmission(input, admission.transaction, sessionOwnershipClaim);
      if (admission.kind !== 'continue') {
        this.options.skillReceipts?.settlePreloadReceipts(
          input.lease.sessionId,
          input.lease.turnId,
          false,
        );
        if (admission.kind === 'deny') throw new Error(admission.reason);
        await eventWriter.pushRuntime(
          buildCompletedTerminalStatusEvent({
            sessionId: input.lease.sessionId,
            turnId: input.lease.turnId,
            statusEventId: `${input.lease.turnId}:plugin-hook-stop`,
          }),
        );
        return input.resolveTerminalOutcome();
      }
      return await this.executeTurn(admission.input, eventWriter);
    } catch (error) {
      this.options.skillReceipts?.settlePreloadReceipts(
        input.lease.sessionId,
        input.lease.turnId,
        false,
      );
      throw error;
    } finally {
      await cleanupPluginHookTranscriptBestEffort(unboundPluginHookTranscriptCleanup);
      pluginHookCoordinator.resumeIdleCountdown(input.lease.sessionId);
    }
  }

  private async commitPluginHookAdmission(
    input: LocalTurnExecutionInput<TAgent>,
    transaction: LocalPluginHookAdmissionTransaction,
    sessionOwnershipClaim: string | undefined,
  ): Promise<void> {
    if (!sessionOwnershipClaim) {
      await transaction.commit();
      return;
    }
    const previousSessionOwnershipClaim = pluginHookCoordinator.bindSessionOwnershipClaim(
      input.lease.sessionId,
      sessionOwnershipClaim,
    );
    try {
      await this.options.activatePluginHookSessionOwnership?.({
        sessionId: input.lease.sessionId,
        turnId: input.lease.turnId,
        ownershipClaimId: sessionOwnershipClaim,
      });
      await transaction.commit();
    } catch (error) {
      pluginHookCoordinator.rollbackSessionOwnershipClaim(
        input.lease.sessionId,
        sessionOwnershipClaim,
        previousSessionOwnershipClaim,
      );
      await transaction.rollback();
      throw error;
    }
  }

  private resolvePluginHookRuntimeContext(
    input: LocalTurnExecutionInput<TAgent>,
  ): NonNullable<LocalTurnExecutionInput['pluginHookRuntimeContext']> {
    const host =
      input.pluginHookRuntimeContext ??
      this.options.resolvePluginHookRuntimeContext?.(input.session) ??
      {};
    return {
      ...host,
      model: input.preparation.llm.model.id,
      promptId: input.lease.turnId,
    };
  }

  private async resolvePluginHookProjection(input: LocalTurnExecutionInput<TAgent>): Promise<{
    readonly runtimeContext: NonNullable<LocalTurnExecutionInput['pluginHookRuntimeContext']>;
    readonly writer?: AgentHostPluginHookTranscript;
  }> {
    const runtimeContext = this.resolvePluginHookRuntimeContext(input);
    if (!runtimeContext.transcriptPath) return { runtimeContext };
    try {
      const writer = await createAgentHostPluginHookTranscript({
        cwd: input.session.workspaceDir,
        sessionId: input.lease.sessionId,
        messages: piCompatibleTurnHistory(
          input.history.messages,
          this.options.piCompatibleHistorySnapshots === true,
        ),
      });
      return {
        writer,
        runtimeContext: {
          ...runtimeContext,
          transcriptPath: writer.path,
          codexTranscriptPath: writer.codexPath,
        },
      };
    } catch {
      return {
        runtimeContext: {
          ...runtimeContext,
          transcriptPath: null,
          codexTranscriptPath: null,
        },
      };
    }
  }

  /**
   * The llm-retry seam resolution (В1, opus-decisions-20261101): the base
   * `resolveLlmRetry` options (observer/policy — the composition's choice)
   * plus, when the composition wired the overflow-recovery factory and the
   * turn runs in wire mode, the В1 `contextOverflowRecovery` — compact →
   * replaceMessages → ONE retried request → omission on the second failure
   * (see `createLlmContextOverflowRecovery`). The retry itself is the pi
   * loop's (`agent.continue()`): only there re-runs `convertToLlm`, so the
   * retried request compiles the CUT window; a transport-level retry inside
   * `withLLMRetry` would re-send the same oversized payload.
   */
  private async resolveLlmRetry(
    input: LocalTurnExecutionInput<TAgent>,
  ): Promise<RunTurnInput['llmRetry']> {
    const base = await resolveLlmRetryOptions(input, this.options);
    const factory = this.options.contextOverflowRecoveryFor;
    const contextOverflowRecovery = factory?.({
      sessionId: input.lease.sessionId,
      ...(input.lease.signal ? { signal: input.lease.signal } : {}),
    });
    if (contextOverflowRecovery === undefined) return base;
    return { ...base, contextOverflowRecovery };
  }

  private async executeTurn(
    input: LocalTurnExecutionInput<TAgent>,
    eventWriter: LocalTurnEventWriter,
  ): Promise<AgentHostTurnOutcome> {
    const prepareStartedAtMs = performance.now();
    const prepared = await this.prepareRunnerInput(input, eventWriter);
    logTurnPhase(input.lease.sessionId, input.lease.turnId, 'prepare', prepareStartedAtMs);
    const outputContract = input.request.outputContract;
    assertLocalOutputFormatCapability(
      input.preparation.llm.model,
      outputContract,
      input.preparation.llm.supportsJsonObjectOutput === true,
    );
    await this.beginFileChanges(input);
    let settled: SettledRuntimeTurn<TContext>;
    try {
      settled = await this.runPreparedTurn(input, prepared, eventWriter, outputContract);
    } catch (error) {
      return this.throwWithFileFailure(input, error);
    }
    return this.settleTurn(input, settled);
  }

  private async runPreparedTurn(
    input: LocalTurnExecutionInput<TAgent>,
    prepared: PreparedRunnerInput<TContext>,
    eventWriter: LocalTurnEventWriter,
    outputContract: TurnOutputContract | undefined,
  ): Promise<SettledRuntimeTurn<TContext>> {
    const runtimeStartedAtMs = performance.now();
    const llmObservation = createTurnLlmCallObservation({
      sessionId: input.lease.sessionId,
      turnId: input.lease.turnId,
    });
    const pendingToolResultTailClaims = new Set<string>();
    const readTaskOutputTaskIds = prepared.readTaskOutputTaskIds;
    const terminalTaskOutputReadIds = prepared.terminalTaskOutputReadIds;
    const continuation = createContinuationControl(
      input,
      prepared.prepareSteering,
      this.options.onSteeringConsumed,
    );
    const toolSafetyGuard = this.options.createTurnToolSafetyGuard?.();
    const payloadTransforms = buildTurnPayloadTransforms(input, outputContract, this.options);
    // Short-lived internal state. When the feature is off nothing is captured
    // and no extra Hook is installed, so the main Turn behaves exactly as before.
    const promptSuggestion = createTurnPromptSuggestionCapture(input, prepared, this.options);
    const childBash = this.options.createChildBashLifecycle?.({
      session: input.session,
      turnId: input.lease.turnId,
      signal: input.lease.signal,
    });
    let runnerResult: LocalRuntimeTurnRunnerResult | void;
    try {
      runnerResult = await this.options.runtime.runTurn({
        sessionId: input.lease.sessionId,
        turnId: input.lease.turnId,
        workspaceDir: input.session.workspaceDir,
        systemPrompt: prepared.systemPrompt,
        systemPromptSections: readPreparedSystemPromptSections(
          input.preparation.agentConfig, input.assembly.systemPromptPrefix, prepared.systemPrompt,
        ),
        promptMetadata: (
          input.preparation.agentConfig as { prompt_metadata?: Readonly<Record<string, unknown>> }
        ).prompt_metadata,
        userMessage: prepared.userMessage,
        ...(prepared.beforeUserMessages.length > 0
          ? { beforeUserMessages: prepared.beforeUserMessages }
          : {}),
        outputRevisionInstruction: input.preparation.outputRevisionInstruction,
        ...continuationRunMode(input),
        ...inputReviewRunnerOptions(input, this.options.onInputReviewResolved),
        ...contentReviewOptions(input, this.options),
        ...(this.options.tuiProductPolicy === true ? { deferInputReviewResolution: true } : {}),
        llm: {
          ...prepared.llm,
          ...hostOutputTokenCap(this.options.outputTokenCap, input),
          ...payloadTransforms,
        },
        eventWriter: llmObservation.wrapEventWriter(eventWriter),
        eventIdGenerator: input.pluginHookEventReporter?.nextEventId,
        runtimeSeqGenerator: input.pluginHookEventReporter?.nextRuntimeSeq,
        history: prepared.history,
        // Ш4: the composition-owned payload projection; absent (default) the
        // runner keeps the legacy conversion untouched.
        ...(prepared.contextWire ? { contextWire: prepared.contextWire } : {}),
        signal: input.lease.signal,
        tools: prepared.tools,
        disableBuiltinToolFallback: prepared.toolResolution.disableBuiltinToolFallback,
        toolContext: prepared.toolContext,
        // §4: per-turn permission-mark sink → pi turn → event bridge, so
        // tool-call statuses carry who decided them.
        ...(prepared.toolResolution.permissionMarks
          ? { permissionMarks: prepared.toolResolution.permissionMarks }
          : {}),
        hooks: withExecutionObservability(
          withPromptSuggestionHooks(
            mergeHooks({
              input,
              toolResolution: prepared.toolResolution,
              pendingToolResultTailClaims,
              hostBeforeLlmCallHooks: prepared.beforeLlmCallHooks,
              ...(this.options.checkpointBarrier
                ? { checkpointBarrier: this.options.checkpointBarrier }
                : {}),
              // Ш4: canonical commits of this turn feed the context-wire window.
              ...(this.options.contextWire ? { contextWire: this.options.contextWire } : {}),
              readTaskOutputTaskIds,
              terminalTaskOutputReadIds,
              toolsDisabled: this.options.disableTools === true,
              toolSafetyGuard,
              toolPolicyGuard: this.options.toolPolicyGuard,
              finalizeToolResultForHistory: this.options.finalizeToolResultForHistory,
              llmObservation,
            }),
            promptSuggestion?.capture,
          ),
          input.request.provenance.sourceContext?.executionDiagnostics === true,
        ),
        caller: prepared.caller,
        ...(prepared.unexpectedToolCallFallback
          ? { unexpectedToolCallFallback: prepared.unexpectedToolCallFallback }
          : {}),
        getSteeringMessages: async (context) => {
          for (;;) {
            // Subscribe before draining so an append racing the wait cannot be missed.
            const steeringSignal = input.control.steeringSignal?.();
            const steeringContext = await resolveChildBashSteeringContext(context, childBash);
            const messages = (await continuation.getSteeringMessages?.(steeringContext)) ?? [];
            const notice = await childBash?.poll({
              wait:
                context?.boundary === 'exit' &&
                context?.workClosed !== true &&
                messages.length === 0 &&
                !continuation.shouldStopAfterSteering?.(),
              readTaskIds: terminalTaskOutputReadIds,
              ...(steeringSignal ? { steeringSignal } : {}),
            });
            if (notice) return [...messages, toPiUserMessage({ text: notice })];
            if (messages.length > 0 || !childBash || !steeringSignal?.aborted) return messages;
          }
        },
        shouldStopAfterSteering: continuation.shouldStopAfterSteering,
        ...(this.options.resolveIsWorkClosed
          ? (() => {
              const isWorkClosed = this.options.resolveIsWorkClosed({
                sessionId: input.lease.sessionId,
                turnId: input.lease.turnId,
              });
              return isWorkClosed ? { isWorkClosed } : {};
            })()
          : {}),
        tryBeginClose: continuation.tryBeginClose,
        // Reactive subagents §1.7 (wave 3): the accepted-owner-input
        // generation probe of the steering composition's native wait binding;
        // absent (jsonl, embeddings) the sequential batch behaves as before.
        ...(this.options.resolveOwnerInputGeneration
          ? {
              ownerInputGeneration: this.options.resolveOwnerInputGeneration({
                sessionId: input.lease.sessionId,
                turnId: input.lease.turnId,
              }),
            }
          : {}),
        llmRetry: await this.resolveLlmRetry(input),
        // Desktop and TUI both consume provider-measured output throughput.
        ...(this.options.cliProductPolicy !== true || this.options.tuiProductPolicy === true
          ? { includeDetailedUsage: true }
          : {}),
        ...(prepared.contextUsagePromptRanges !== undefined
          ? {
              contextUsagePromptRanges: prepared.contextUsagePromptRanges,
              contextUsageRequiresProviderAnchor: prepared.contextUsageRequiresProviderAnchor,
            }
          : {}),
        recallOutputAttemptHistory: async (attempt) => {
          if (!input.recallOutputAttemptHistory) {
            throw new AgentHostDependencyUnavailableError('history-retract-turn');
          }
          await input.recallOutputAttemptHistory(attempt);
          // Ш4: the recall rewound canonical history outside the wire
          // window's view — degrade this turn to the legacy conversion until
          // the next seed rebuilds the pipeline.
          this.options.contextWire?.markStale(input.lease.sessionId);
          input.rearmPrimaryUserMessageIdAfterOutputRecall();
        },
        onOutputRecall: (recall) => {
          this.options.contextWire?.markStale(input.lease.sessionId);
          this.options.attemptRecall.recallAssistantAttempt({
            sessionId: input.lease.sessionId,
            turnId: input.lease.turnId,
            attempt: recall.attempt,
            messageIds: recall.messageIds,
            ...(recall.replacedByRetry ? { replacedByRetry: true } : {}),
          });
        },
        ...(this.options.captureToolTiming?.(input) ? { captureToolTiming: true } : {}),
      });
    } finally {
      await childBash?.close();
      logTurnPhase(input.lease.sessionId, input.lease.turnId, 'runtime', runtimeStartedAtMs);
    }
    return {
      outcome: attachWaitingForUser(
        input.resolveTerminalOutcome(reconcileIntent(runnerResult)),
        runnerResult?.outcome?.waitingForUser === true,
      ),
      prepared,
      readTaskOutputTaskIds,
      runnerResult,
      promptSuggestion: readPromptSuggestionScope(
        input,
        prepared,
        promptSuggestion?.capture,
        runnerResult?.outcome?.messageId,
      ),
    };
  }

  private async settleTurn(
    input: LocalTurnExecutionInput<TAgent>,
    settled: SettledRuntimeTurn<TContext>,
  ): Promise<AgentHostTurnOutcome> {
    const finalizeStartedAtMs = performance.now();
    try {
      const observation = await this.options.fileChanges.finalize({
        sessionId: input.lease.sessionId,
        turnId: input.lease.turnId,
        ...(settled.runnerResult?.outcome?.messageId
          ? { assistantMessageId: settled.runnerResult.outcome.messageId }
          : {}),
      });
      const committed = attachCommittedFacts(
        settled.outcome,
        observation,
        settled.readTaskOutputTaskIds,
      );
      this.promptSuggestions.remember(committed, settled.promptSuggestion);
      if (committed.status === 'completed') {
        this.committedTitleReviews.set(committed, {
          sessionId: input.lease.sessionId,
          turnId: input.lease.turnId,
          ...(settled.runnerResult?.outcome?.messageId
            ? { replyMessageId: settled.runnerResult.outcome.messageId }
            : {}),
        });
      }
      this.committedReceiptScopes.set(committed, {
        sessionId: input.lease.sessionId,
        turnId: input.lease.turnId,
      });
      return committed;
    } catch (error) {
      return this.throwWithFileFailure(input, error);
    } finally {
      logTurnPhase(input.lease.sessionId, input.lease.turnId, 'finalize', finalizeStartedAtMs);
    }
  }

  /** Fires optional post-commit hooks once the Host durably committed the Turn. */
  afterSuccessfulCommit(outcome: AgentHostTurnOutcome): void {
    this.promptSuggestions.committed(outcome);
    const receiptScope = this.committedReceiptScopes.get(outcome);
    if (receiptScope) {
      this.committedReceiptScopes.delete(outcome);
      this.options.skillReceipts?.settlePreloadReceipts(
        receiptScope.sessionId,
        receiptScope.turnId,
        outcome.status !== 'failed',
      );
    }
    const titleReview = this.committedTitleReviews.get(outcome);
    if (titleReview) {
      this.committedTitleReviews.delete(outcome);
      try {
        this.options.onTurnCommitted?.(titleReview);
      } catch {
        // Best-effort post-commit hook cannot fail the committed Turn.
      }
    }
  }

  private async throwWithFileFailure(
    input: LocalTurnExecutionInput<TAgent>,
    error: unknown,
  ): Promise<never> {
    const fileFailure = await this.markFileChangesFailed(input);
    if (fileFailure !== undefined) {
      throw new AggregateError(
        [error, fileFailure],
        'Agent Turn failed and file-change failure projection also failed.',
      );
    }
    throw error;
  }

  private async prepareRunnerInput(
    input: LocalTurnExecutionInput<TAgent>,
    eventWriter: PiEventWriter,
  ): Promise<PreparedRunnerInput<TContext>> {
    const { maxRequestBodyBytes, ...preparedLlm } = input.preparation.llm;
    const llm: LLMModelConfig = {
      ...preparedLlm,
      ...(maxRequestBodyBytes === undefined
        ? {}
        : { maxSerializedInputBytes: maxRequestBodyBytes }),
    };
    const baseSystemPrompt = readPreparedSystemPrompt(input.preparation.agentConfig);
    const lightweightMode = isLightweightRootSession(input.session);
    const preparedExecution = await this.options.executionPreparation.prepare({
      execution: input,
      eventWriter,
    });
    const readTaskOutputTaskIds = new Set<string>();
    const terminalTaskOutputReadIds = new Set<string>();
    const toolResolution = preparedExecution.toolResolution;
    const admittedTools = applyProcessLocalToolResultPolicy(
      validateRoutedTurnTools(input.assembly.tools),
      this.options.cliProductPolicy === true,
    );
    // SE-SW-002: every tool effect of the turn runs under the checkpoint
    // barrier when one is composed — flush before the effect, one execution,
    // interrupted calls recorded as unknown and never re-run implicitly.
    const policyTools = withCheckpointPolicy(admittedTools, {
      ...(this.options.checkpointBarrier ? { barrier: this.options.checkpointBarrier } : {}),
      signal: input.lease.signal,
      ...(this.options.checkpointAllowAfterUnknownOutcome
        ? { allowAfterUnknownOutcome: true }
        : {}),
    });
    const ptcChildTools = readPtcChildTools(input.assembly.tools);
    const canConsumeBackgroundBashOutput = [...admittedTools, ...(ptcChildTools ?? [])].some(
      (tool) =>
        tool.def.name === 'task_output' && (tool.source === undefined || tool.source === 'builtin'),
    );
    const standardTools = prepareBashTurnTools(policyTools, canConsumeBackgroundBashOutput);
    const toolContext = {
      ...toolResolution.context,
      ...(input.pluginHooks?.length
        ? { pluginSubagentLifecycle: createPluginSubagentLifecycle(input) }
        : {}),
      ...(input.desktopCapabilities?.agents?.length
        ? { pluginAgents: createPluginAgentRoster(input.desktopCapabilities.agents) }
        : {}),
      ...(input.control.hasPendingUserSteering
        ? {
            userSteering: {
              pending: () => input.control.hasPendingUserSteering?.() ?? false,
              changed: () => input.control.steeringSignal?.(),
            },
          }
        : {}),
      // Use admitted tools, including frozen selectors and final routing. A
      // configured/MCP namesake cannot read the native background task store.
      allowBashAutoPromotion: canConsumeBackgroundBashOutput,
      canConsumeBackgroundBashOutput,
      canConsumeBackgroundTaskOutput: canConsumeBackgroundBashOutput,
    } as TContext;
    const caller = preparedExecution.caller;
    const standardSystemPrompt = joinPrompt(input.assembly.systemPromptPrefix, baseSystemPrompt);
    const standardContextUsagePromptRanges = readPreparedContextUsagePromptRanges(
      input.preparation.agentConfig,
      input.assembly.systemPromptPrefix,
      baseSystemPrompt,
    );
    const providerContext = resolveProviderContextMode(input.session, {
      systemPrompt: standardSystemPrompt,
      tools: standardTools,
      ...(standardContextUsagePromptRanges === undefined
        ? {}
        : { contextUsagePromptRanges: standardContextUsagePromptRanges }),
    });
    const {
      systemPrompt,
      tools,
      contextUsagePromptRanges,
    } = providerContext;
    input.onContextUsagePromptRangesResolved?.(contextUsagePromptRanges);
    const userPromptPrefix = joinUserPrompt(
      input.assembly.userPromptPrefix,
      renderAgentRuntimeReminders(input.assembly.reminders),
      joinPrompt(
        preparedExecution.reminderBlocks.join('\n\n'),
        input.pluginHookContext
          ? `<plugin-hook-context>\n${input.pluginHookContext}\n</plugin-hook-context>`
          : '',
      ),
      '',
    );
    let userMessage = withGenuineQueryProvenance(
      {
        ...preparedExecution.userMessage,
        text: joinUserPrompt(
          userPromptPrefix,
          '',
          '',
          preparedExecution.promptText ?? input.canonicalUserInput.text,
        ),
      },
      preparedExecution.genuineUserQueryText ?? input.request.genuineUserQueryText,
    );
    const history = piCompatibleTurnHistory(
      providerHistory(input),
      this.options.piCompatibleHistorySnapshots === true,
    );
    if (this.options.skillReceipts) {
      restoreSkillPreloadReceiptsFromHistory(this.options.skillReceipts, {
        sessionId: input.lease.sessionId,
        messages: history,
        logger: this.options.logger,
      });
    }
    // Ш4 context-wire: seed the session's memoized payload-assembly pipeline
    // from the pre-turn canonical runner history (a previous state — stale or
    // not — is replaced, so a mid-turn rewind of the previous turn cannot
    // leak). Every canonical commit of THIS turn then feeds the pipeline from
    // the history hook in `mergeHooks`, and the runner request reads the
    // payload through the projection passed on the runner input below. The
    // projection is resolved AFTER the seed so it closes over the fresh state.
    // W10: the turn's resolved model rides the seed for the unified
    // compaction seam (per-session budgets from the REAL session model).
    this.options.contextWire?.seed({
      sessionId: input.lease.sessionId,
      messages: providerHistory(input) as readonly CanonicalHistoryMessage[],
      ...turnWireModelContext(
        input.preparation.llm.model,
        input.preparation.llm.thinkingLevel,
        input.request.input.model,
      ),
    });
    const contextWireProjection = this.options.contextWire?.projection(input.lease.sessionId);
    const batchMessages = prepareInitialImmediateSendBatch(
      input,
      {
        messages: preparedExecution.initialBatchMessages,
        genuineUserQueryTexts: preparedExecution.initialBatchGenuineUserQueryTexts,
      },
      userMessage,
      userPromptPrefix,
    );
    const beforeBatchMessages = batchMessages.slice(0, -1).map(toPiUserMessage);
    userMessage = batchMessages.at(-1)!;
    const canonicalMessages = [...history, ...beforeBatchMessages, toPiUserMessage(userMessage)];
    const initialHookInput = createInitialHookInput({
      sessionId: input.lease.sessionId,
      turnId: input.lease.turnId,
      signal: input.lease.signal,
      llm,
      canonicalMessages,
      systemPrompt,
      tools,
      eventWriter,
    });
    const backgroundReminder = await this.options.backgroundCadenceReminder?.prepare({
      hookInput: initialHookInput,
      loadFacts: preparedExecution.loadBackgroundReminder,
      hasSuccessfulTaskOutputRead: () => readTaskOutputTaskIds.size > 0,
      readTaskIds: () => terminalTaskOutputReadIds,
    });
    const beforeLlmCallHooks = await this.resolveBeforeLlmCallHooks(
      input,
      afterCompactionReminderHooks(
        createExecutionBudgetReminder(
          input.request.executionDeadlineAtMs,
          this.options.nowMs,
          this.options.canAppendExecutionBudgetReminder,
          this.options.logger,
        ),
        backgroundReminder?.hook,
      ),
    );
    validateResolvedInput({
      input,
      llm,
      systemPrompt,
      userMessage,
      tools: toolResolution,
      toolContext,
      beforeLlmCallHooks,
    });
    return {
      llm,
      systemPrompt,
      userMessage,
      history,
      // Ш4: the per-turn payload projection (undefined without the wire path).
      ...(contextWireProjection ? { contextWire: contextWireProjection } : {}),
      beforeUserMessages: [
        ...(backgroundReminder?.beforeUserMessages ?? []),
        ...beforeBatchMessages,
      ],
      tools,
      toolResolution,
      toolContext,
      beforeLlmCallHooks,
      caller,
      ...(lightweightMode
        ? {
            unexpectedToolCallFallback: LIGHTWEIGHT_TOOL_CALL_FALLBACK,
          }
        : {}),
      ...(contextUsagePromptRanges !== undefined
        ? {
            contextUsagePromptRanges,
            contextUsageRequiresProviderAnchor: input.preparation.llm.managedProvider !== true,
          }
        : {}),
      readTaskOutputTaskIds,
      terminalTaskOutputReadIds,
      prepareSteering: preparedExecution.prepareSteering ?? preparePlainSteering,
    };
  }

  private async resolveBeforeLlmCallHooks(
    input: LocalTurnExecutionInput<TAgent>,
    afterCompactionHooks: readonly PiBeforeLlmCallHook[] = [],
  ): Promise<readonly PiBeforeLlmCallHook[]> {
    return [
      ...((await this.options.resolveBeforeLlmCallHooks?.(input)) ?? []),
      createLocalCuScreenshotPruner(2),
      ...(input.contextCompactionHook
        ? [withPluginAutomaticCompactionLifecycle(input.contextCompactionHook, input)]
        : []),
      ...afterCompactionHooks,
      ...(this.options.afterCompactionBeforeLlmCallHooks ?? []),
    ];
  }

  private async beginFileChanges(input: LocalTurnExecutionInput<TAgent>): Promise<void> {
    try {
      await this.options.fileChanges.begin({
        sessionId: input.lease.sessionId,
        turnId: input.lease.turnId,
        agentName: input.agent.agentName,
        workspaceDir: input.session.workspaceDir,
      });
    } catch (error) {
      this.reportBestEffortFailure(
        input.lease.sessionId,
        `local_turn_diff_begin_failed:${describeUnknownError(error)}`,
      );
    }
  }

  private async markFileChangesFailed(
    input: LocalTurnExecutionInput<TAgent>,
  ): Promise<unknown | undefined> {
    try {
      await this.options.fileChanges.markFailed({
        sessionId: input.lease.sessionId,
        turnId: input.lease.turnId,
      });
      return undefined;
    } catch (error) {
      this.reportBestEffortFailure(
        input.lease.sessionId,
        `local_turn_diff_failed:${describeUnknownError(error)}`,
      );
      return error;
    }
  }

  private reportBestEffortFailure(sessionId: string, message: string): void {
    try {
      this.options.reportFailure?.(sessionId, message);
    } catch {
      // Diagnostic reporting cannot replace the owning Turn failure.
    }
  }
}

function createPluginSubagentLifecycle<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
) {
  return {
    start: (child: LocalPluginSubagentInput, signal?: AbortSignal) =>
      startPluginSubagent(input, child, signal),
    cancel: (childSessionId: string) => pluginHookCoordinator.cancelSubagent(childSessionId),
  };
}

async function startPluginSubagent<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  child: LocalPluginSubagentInput,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const decision = await pluginHookCoordinator.startSubagent(
    buildPluginSubagentRegistration(input, child),
    signal,
  );
  await emitLocalPluginHookWarnings({
    reporter: input.pluginHookEventReporter,
    sessionId: input.lease.sessionId,
    turnId: input.lease.turnId,
    event: 'SubagentStart',
    decision,
  });
  if (decision.continue === false) {
    throw new Error(decision.stopReason ?? 'Subagent stopped by Plugin Hook.');
  }
  return decision.additionalContext;
}

function buildPluginSubagentRegistration<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  child: LocalPluginSubagentInput,
) {
  const runtimeContext = input.pluginHookRuntimeContext;
  return {
    handlers: input.pluginHooks ?? [],
    parentSessionId: input.lease.sessionId,
    parentTurnId: input.lease.turnId,
    parentPromptId: runtimeContext?.promptId ?? input.lease.turnId,
    childSessionId: child.childSessionId,
    childTurnId: child.childTurnId,
    cwd: input.session.workspaceDir,
    ...(runtimeContext?.transcriptPath !== undefined
      ? { parentTranscriptPath: runtimeContext.transcriptPath }
      : {}),
    ...(runtimeContext?.codexTranscriptPath !== undefined
      ? { parentCodexTranscriptPath: runtimeContext.codexTranscriptPath }
      : {}),
    ...(runtimeContext?.model ? { model: runtimeContext.model } : {}),
    ...(runtimeContext?.permissionMode ? { permissionMode: runtimeContext.permissionMode } : {}),
    ...(runtimeContext?.effort ? { effort: runtimeContext.effort } : {}),
    agentId: resolvePluginSubagentAgentId(child),
    agentType: child.agentType,
    ...(child.agentTranscriptPath ? { agentTranscriptPath: child.agentTranscriptPath } : {}),
    ...(child.agentCodexTranscriptPath
      ? { agentCodexTranscriptPath: child.agentCodexTranscriptPath }
      : {}),
  };
}

function resolvePluginHookSessionOwnershipClaim(
  prepareOwnership: LocalRuntimeTurnExecutorOptions<
    AgentExecutionSnapshot,
    ToolExecutionContext
  >['preparePluginHookSessionOwnership'],
  leaseId: string,
): string | undefined {
  return prepareOwnership ? leaseId : undefined;
}

function resolvePluginSubagentAgentId(child: LocalPluginSubagentInput): string {
  return child.agentId ?? child.childSessionId;
}

async function cleanupPluginHookTranscriptBestEffort(
  cleanup: (() => Promise<void>) | undefined,
): Promise<void> {
  if (!cleanup) return;
  try {
    await cleanup();
  } catch {
    // Ownership preparation failed before the transcript could be attached.
  }
}

function pluginHookTranscriptCleanup(
  writer: AgentHostPluginHookTranscript | undefined,
): (() => Promise<void>) | undefined {
  return writer ? () => writer.cleanup() : undefined;
}

/**
 * Combine durable hidden reminder hooks that run after compaction hooks.
 * `runBeforeLLM` supports multiple `appendMessage` hooks in sequence, so both
 * the execution budget reminder and background cadence reminder can append on
 * the same request without shadowing each other.
 */
function afterCompactionReminderHooks(
  budgetReminder: PiBeforeLlmCallHook | undefined,
  backgroundReminder: PiBeforeLlmCallHook | undefined,
): readonly PiBeforeLlmCallHook[] {
  return [
    ...(budgetReminder ? [budgetReminder] : []),
    ...(backgroundReminder ? [backgroundReminder] : []),
  ];
}

interface PreparedRunnerInput<TContext extends ToolExecutionContext> {
  readonly llm: LLMModelConfig;
  readonly systemPrompt: string;
  readonly userMessage: UserMessageInput;
  readonly history: PiAgentMessage[];
  /** Ш4 context-wire projection of this turn; absent keeps the legacy conversion. */
  readonly contextWire?: ContextWireProjection;
  readonly beforeUserMessages: NonNullable<RunTurnInput['beforeUserMessages']>;
  readonly tools: readonly RuntimeTool[];
  readonly toolResolution: LocalTurnPermissionResolution<TContext>;
  readonly toolContext: TContext;
  readonly beforeLlmCallHooks: readonly PiBeforeLlmCallHook[];
  readonly caller: RunTurnCaller;
  readonly unexpectedToolCallFallback?: string;
  readonly contextUsagePromptRanges?: readonly LocalContextUsagePromptRange[];
  readonly contextUsageRequiresProviderAnchor?: boolean;
  readonly readTaskOutputTaskIds: Set<string>;
  readonly terminalTaskOutputReadIds: Set<string>;
  readonly prepareSteering: (
    input: AgentHostSteeringMessage,
  ) => Promise<PreparedSteeringUserMessage>;
}

interface SettledRuntimeTurn<TContext extends ToolExecutionContext> {
  readonly outcome: AgentHostTurnOutcome;
  readonly prepared: PreparedRunnerInput<TContext>;
  readonly readTaskOutputTaskIds: ReadonlySet<string>;
  readonly runnerResult: LocalRuntimeTurnRunnerResult | void;
  readonly promptSuggestion?: PromptSuggestionScope;
}

/**
 * Maps the neutral runner's optional reconcile signal onto a host reconcile
 * intent. The concrete detection lives in the v2 native runner adapter; the
 * host only normalizes the approved partial content to a string.
 */
function reconcileIntent(
  result: LocalRuntimeTurnRunnerResult | void,
): HistoryReconcileIntent | undefined {
  const signal = result?.reconcile;
  if (!signal) return undefined;
  switch (signal.kind) {
    case 'output-recall':
      return { kind: 'output-recall', source: signal.source, variant: signal.variant };
    case 'network-reconcile':
      return { kind: 'network-reconcile', approvedContent: signal.approvedContent ?? '' };
    case 'abort-reconcile':
      return { kind: 'abort-reconcile', approvedContent: signal.approvedContent ?? '' };
    default:
      return undefined;
  }
}

function mergeHooks<TAgent extends AgentExecutionSnapshot, TContext extends ToolExecutionContext>(
  options: LocalTurnHookMergeOptions<TAgent, TContext>,
): PiTurnHooks {
  const {
    input,
    toolResolution,
    pendingToolResultTailClaims,
    hostBeforeLlmCallHooks,
    checkpointBarrier,
    contextWire,
    readTaskOutputTaskIds,
    terminalTaskOutputReadIds,
    toolsDisabled,
    toolSafetyGuard,
    toolPolicyGuard,
    finalizeToolResultForHistory,
    llmObservation,
  } = options;
  const toolHooks = createControlledToolHooks({
    input,
    permissionGuard: toolResolution.permissionGuard,
    pendingToolResultTailClaims,
    readTaskOutputTaskIds,
    terminalTaskOutputReadIds,
    toolsDisabled,
    toolSafetyGuard,
    toolPolicyGuard,
    finalizeToolResultForHistory,
  });
  return {
    ...input.assembly.hooks,
    ...toolHooks,
    // mcode:llm observers: first position on both LLM hook lists so the call
    // view/outcome is recorded before any assembly hook can retry or fail it,
    // and the assembly's own prepared observers (the session-report evidence
    // capture) stay last — they record at the FINAL prepared boundary. Both
    // hooks return `undefined` and cannot change a decision.
    ...(llmObservation
      ? {
          onLlmCallPreparedHook: [
            llmObservation.onLlmCallPrepared,
            ...(input.assembly.hooks.onLlmCallPreparedHook ?? []),
          ],
          afterLlmCallHook: [
            llmObservation.afterLlmCall,
            ...(input.assembly.hooks.afterLlmCallHook ?? []),
          ],
        }
      : {}),
    // SE-SW-002: first position, so durability is confirmed before any other
    // before-LLM decision and the provider request is never issued on a
    // barrier failure.
    beforeLlmCallHook: [
      ...(checkpointBarrier ? [checkpointBeforeLlmCallHook(checkpointBarrier)] : []),
      ...(input.assembly.hooks.beforeLlmCallHook ?? []),
      ...hostBeforeLlmCallHooks,
    ],
    onHistoryChangedHook: [
      async (change) => {
        // Ш4: the wire window folds the same canonical commit the session
        // history store is about to receive — synchronously, before the
        // runner's next provider request can project it. A wire fault is
        // absorbed by the handle (fail-safe: the projection degrades to the
        // legacy conversion) and must never fail history delivery, so the
        // feed runs first and never throws.
        if (contextWire) {
          try {
            contextWire.observeCommit({
              sessionId: input.lease.sessionId,
              reason: change.reason,
              messages: change.messages as readonly CanonicalHistoryMessage[],
            });
          } catch {
            // Unreachable (observeCommit is fail-safe); kept so a future
            // refactor cannot make wire faults fail history delivery.
          }
        }
        await input.onHistoryChanged(change);
        await input.pluginHookTranscriptWriter?.apply(change);
        ackCommittedToolResultTailClaims(change.messages, pendingToolResultTailClaims, input);
      },
      ...(input.assembly.hooks.onHistoryChangedHook ?? []),
    ],
    onStepEndHook: input.assembly.hooks.onStepEndHook ?? [],
  };
}

function validateRoutedTurnTools(tools: readonly RuntimeTool[]): readonly RuntimeTool[] {
  return tools.reduce<RuntimeTool[]>((catalog, tool) => {
    if (catalog.some((candidate) => candidate.def.name === tool.def.name)) {
      throw new Error(`Duplicate tool name '${tool.def.name}' after v2 tool routing.`);
    }
    return [...catalog, tool];
  }, []);
}

function validateOptions<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
>(options: LocalRuntimeTurnExecutorOptions<TAgent, TContext>): void {
  assertAgentHostCapabilityAvailable(
    'local-runtime-turn-runner',
    typeof options.runtime?.runTurn === 'function',
  );
  assertAgentHostCapabilityAvailable(
    'turn-execution-preparation',
    typeof options.executionPreparation?.prepare === 'function',
  );
  assertAgentHostCapabilityAvailable(
    'turn-file-change-lifecycle',
    [
      options.fileChanges?.begin,
      options.fileChanges?.finalize,
      options.fileChanges?.markFailed,
    ].every((operation) => typeof operation === 'function'),
  );
  if (
    Boolean(options.preparePluginHookSessionOwnership) !==
    Boolean(options.activatePluginHookSessionOwnership)
  ) {
    throw new TypeError('Plugin Hook Session ownership preparation and activation must be paired.');
  }
}

interface ResolvedInputValidation<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
> {
  readonly input: LocalTurnExecutionInput<TAgent>;
  readonly llm: LLMModelConfig;
  readonly systemPrompt: string;
  readonly userMessage: UserMessageInput;
  readonly tools: LocalTurnPermissionResolution<TContext>;
  readonly toolContext: TContext;
  readonly beforeLlmCallHooks: readonly PiBeforeLlmCallHook[];
}

function validateResolvedInput<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
>(resolved: ResolvedInputValidation<TAgent, TContext>): void {
  validateResolvedPrompt(resolved);
  validateResolvedTools(resolved);
  validateResolvedBeforeLlmCallHooks(resolved);
}

function validateResolvedBeforeLlmCallHooks<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
>(resolved: ResolvedInputValidation<TAgent, TContext>): void {
  if (
    !Array.isArray(resolved.beforeLlmCallHooks) ||
    resolved.beforeLlmCallHooks.some((hook) => typeof hook !== 'function')
  ) {
    throw new TypeError('Resolved host beforeLlmCall hooks are invalid.');
  }
}

function validateResolvedPrompt<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
>(resolved: ResolvedInputValidation<TAgent, TContext>): void {
  if (!resolved.llm?.model) throw new TypeError('Resolved LLMModelConfig.model is required.');
  if (typeof resolved.systemPrompt !== 'string') {
    throw new TypeError('Resolved system prompt is invalid.');
  }
  if (typeof resolved.userMessage?.text !== 'string') {
    throw new TypeError('Prepared user message is invalid.');
  }
  if (
    resolved.userMessage.attachments !== undefined &&
    !Array.isArray(resolved.userMessage.attachments)
  ) {
    throw new TypeError('Prepared user message attachments are invalid.');
  }
}

function validateResolvedTools<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
>(resolved: ResolvedInputValidation<TAgent, TContext>): void {
  if (!resolved.tools?.context || typeof resolved.tools.permissionGuard !== 'function') {
    throw new TypeError('Resolved host tool and permission context is invalid.');
  }
  if (resolved.toolContext.sessionId !== resolved.input.lease.sessionId) {
    throw new AgentEventAssociationError(
      'sessionId',
      resolved.input.lease.sessionId,
      resolved.toolContext.sessionId,
    );
  }
  if (resolved.toolContext.turnId !== resolved.input.lease.turnId) {
    throw new AgentEventAssociationError(
      'turnId',
      resolved.input.lease.turnId,
      resolved.toolContext.turnId,
    );
  }
}

function preparePlainSteering(
  input: AgentHostSteeringMessage,
): Promise<PreparedSteeringUserMessage> {
  return Promise.resolve({
    userMessage: { text: input.message.text },
    genuineUserQueryText: input.genuineUserQueryText,
  });
}

function createInitialHookInput(input: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly signal: AbortSignal;
  readonly llm: LLMModelConfig;
  readonly canonicalMessages: PiAgentMessage[];
  readonly systemPrompt: string;
  readonly tools: readonly RuntimeTool[];
  readonly eventWriter: PiEventWriter;
}): PiBeforeLlmCallHookInput {
  const { llm } = input;
  return {
    sessionId: input.sessionId,
    turnId: input.turnId,
    phase: 'initial',
    messages: input.canonicalMessages,
    canonicalMessages: input.canonicalMessages,
    model: llm.model,
    ...(llm.apiKey === undefined ? {} : { apiKey: llm.apiKey }),
    ...(llm.headers === undefined ? {} : { headers: llm.headers }),
    ...(llm.maxTokens === undefined ? {} : { maxTokens: llm.maxTokens }),
    ...(llm.maxSerializedInputBytes === undefined
      ? {}
      : { maxSerializedInputBytes: llm.maxSerializedInputBytes }),
    systemPrompt: input.systemPrompt,
    tools: input.tools.map((tool) => ({
      name: tool.def.name,
      description: tool.def.description,
      parameters: tool.def.schema,
    })),
    thinkingLevel: llm.thinkingLevel ?? 'off',
    signal: input.signal,
    eventWriter: input.eventWriter,
  };
}

function describeUnknownError(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return 'unknown error';
  }
}

/**
 * The model selection a turn's request carried, whenever the request carried
 * one. `resolveTurnModelSelection` treats any non-undefined `input.requested`
 * as taking precedence over the session's persisted model (falling back to the
 * configured default when neither providerId nor modelId is set), so the wire
 * seed must carry the same selection (including `{ contextLimit }` or `{}` for
 * effort-only requests) to keep the cold summary on the same model as the turn.
 */
function requestedModelSelection(
  selection: AgentHostUserInput['model'],
): TurnWireModelContext['selection'] {
  if (selection === undefined) return undefined;
  return {
    ...(selection.providerId !== undefined ? { providerId: selection.providerId } : {}),
    ...(selection.modelId !== undefined ? { modelId: selection.modelId } : {}),
    ...(selection.contextLimit !== undefined ? { contextLimit: selection.contextLimit } : {}),
  };
}

/**
 * W10: the resolved model facts a turn's context-wire seed carries for the
 * unified compaction seam. A model without a context window yields no model
 * context — that session's pipeline keeps the wire guard alone (never a
 * silently wrong budget). A model selection the request carried for the turn
 * rides along so the cold summary request resolves through the same rule as the
 * turn itself.
 */
function turnWireModelContext(
  model: LLMModelConfig['model'],
  thinkingLevel: string | undefined,
  requestSelection: AgentHostUserInput['model'],
): { readonly model?: TurnWireModelContext } {
  const selection = requestedModelSelection(requestSelection);
  const contextWindowTokens = model.contextWindow;
  if (
    typeof contextWindowTokens !== 'number' ||
    !Number.isFinite(contextWindowTokens) ||
    contextWindowTokens <= 0
  ) {
    return {};
  }
  return {
    model: {
      provider: model.provider,
      modelId: model.id,
      contextWindowTokens,
      ...(typeof model.maxTokens === 'number' && model.maxTokens > 0
        ? { maxOutputTokens: model.maxTokens }
        : {}),
      ...(thinkingLevel !== undefined && thinkingLevel !== 'off'
        ? { thinkingLevel }
        : {}),
      ...(selection === undefined ? {} : { selection }),
    },
  };
}
