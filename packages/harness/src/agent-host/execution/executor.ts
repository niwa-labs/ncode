import { CommittedReplyRelay } from './turn-state-layer/committed-reply.js';
import {
  hasSendToUserTool,
  createBunnyReplyOriginTracker,
  createSendToUserReplyGuard,
  withSendToUserReplyGuard,
} from '../runner/output/send-to-user-display-projection.js';
import {
  createContinuationControl,
  resolveChildBashSteeringContext,
  waitsForChildBash,
  prepareInitialImmediateSendBatch,
  preparePlainSteering,
  userSteeringToolContext,
  withGenuineQueryProvenance,
  type SteeringModelSelection,
} from './user-input-control.js';
import { reconcileBackgroundTaskSteering } from './background-task-steering-dedup.js';
import {
  createContextTaskReadsTracker,
  type ContextTaskReadsTracker,
} from './task-output-read.js';
import { createTurnSideEventRouter } from '../events/turn-side-event-router.js';
import { writeTurnFaultLateOutput } from '../events/turn-fault-late-output.js';
import {
  isBunnyMainConversationTurn,
  preemptionRunOption,
  startUserSteeringPreemption,
} from './user-steering-preemption.js';
import {
  type ContextWireProjection,
  type LLMModelConfig,
  type PiAfterLlmCallHook,
  type PiBeforeLlmCallHook,
  type PiEventWriter,
  type PiTurnHooks,
  type RunTurnAgentKind,
  type RunTurnCaller,
  type RunTurnInput,
  type RunTurnWake,
  type UserMessageInput,
  agentKindField,
  toPiUserMessage,
  wakeField,
} from '@mavis/agent-core/pi-turn-runner';
import { createLogger } from '@mavis/logging';
import { type RuntimeTool, type ToolExecutionContext } from '@mavis/agent-core/tools';
import {
  historyContainsForkBoilerplate,
  isForkedTaskFirstTurn,
  isForkedTaskSession,
  textContainsForkBoilerplate,
} from '@mavis/shared';
import {
  readAdvisorToolBinding,
  readTrustedAgentCoordination,
} from '../assembly/local-turn-tool-catalog-source.js';
import { createHostSkillContractsDedupHook } from '../assembly/host-capability/skill-disclosure.js';
import { restoreSkillPreloadReceiptsFromHistory } from '../assembly/skill-preload-receipts.js';
import { buildCompletedTerminalStatusEvent } from '@mavis/agent-core/event-bridge';
import type { SavedPtcScriptSink } from './ptc/saved-script-record.js';
import type { PtcTurnObserver } from '../runner/ptc/ptc-observability.js';
import { isNativeTaskOutputTool, readAuthorizedTurnTools } from './ptc/catalog.js';
import {
  createPtcTurnCompactionReminder,
  observePtcTurnAdmission,
  preparePtcExecution,
} from './ptc/turn-preparation.js';
import { createToolSearchContextHook, createToolSearchResponseHook } from '../tools/tool-search.js';
import {
  createSkillCatalogContextHook,
  createSkillCatalogResponseHook,
} from '../tools/skill-catalog-window.js';
import {
  claimPromptSectionDeltaNotice,
  confirmPromptSectionDeltaNotice,
  getSessionContextEpoch,
  observePromptSectionChange,
  renderPromptSectionDeltaNotice,
} from '../runner/observability/prompt-section-change.js';
import {
  createLocalPluginHookEventReporter,
  LocalPluginHooks,
} from '../assembly/local-turn-plugin-hooks.js';
import { PtcPrefixBaselines } from '../runner/observability/ptc-prefix-fingerprint.js';
import { piCompatibleTurnHistory } from '../history/canonical-history-validation.js';
import type { CanonicalHistoryMessage } from '../history/contracts.js';
import type { TurnWireModelContext } from '../../compaction/context-wire-contracts.js';
import type {
  AgentExecutionSnapshot,
  AgentHostUserInput,
  TurnOutputContract,
} from '../preparation/contracts.js';
import { coordinatorSteeringOptions, resolveTurnPrefix } from './turn-state-layer/turn-state.js';
import { fingerprintTurnPrefix } from './turn-state-layer/active-turn-prefix-registry.js';
import type { SessionContext } from '../../contracts/session.js';
import type {
  AgentHostSavedPtcScript,
  AgentHostSteeringMessage,
  AgentHostTurnOutcome,
  LocalTurnExecutionInput,
  LocalTurnExecutor,
} from '../runner/contracts.js';
import {
  assertLocalOutputFormatCapability,
  buildTurnPayloadTransforms,
  resolveCoordinatorGenuineUserQueryText,
} from '../assembly/payload/local-turn-payload-transform.js';
import { AgentHostDependencyUnavailableError } from '../empty-dependencies.js';
import {
  createLocalTurnEventWriter,
  type LocalTurnEventWriter,
} from '../events/runtime-event-writer.js';
import { inputReviewRunnerOptions } from '../runner/policy/input-review-runner-options.js';
import { isBtwSideSession } from '../runner/policy/tool-call-gate/side-session-approval.js';
import { createLocalCuScreenshotPruner } from '../runner/local-cu-screenshot-pruner.js';
import { applyProcessLocalToolResultPolicy } from '../runner/policy/process-local-tool-result-policy.js';
import { checkpointBeforeLlmCallHook, withCheckpointPolicy } from './turn-checkpoint-policy.js';
import { createTurnLlmCallObservation, type TurnLlmCallObservation } from './llm-logging.js';
import type {
  LocalEvalSessionFields,
  LocalContextUsagePromptRange,
  LocalRuntimeTurnExecutorOptions,
  LocalRuntimeTurnRunnerInput,
  LocalRuntimeTurnRunnerResult,
  LocalTurnBashToolsPreparer,
  LocalTurnHookMergeOptions,
  LocalTurnPermissionResolution,
  PreparedSteeringUserMessage,
} from './contracts.js';
import {
  filterToolsForContextMode,
  joinUserPrompt,
  readPreparedSystemPrompt,
  readPreparedSystemPromptSections,
  renderAgentRuntimeReminders,
  resolveProviderContextMode,
  rootSessionContextMode,
  sentSystemPrompt,
  turnUserPromptPrefix,
} from './prompt.js';
import { type AgentHostPluginHookTranscript } from '../tools/index.js';
import { RESUMED_TASKS_REMINDER_TAG } from '../history/background/resumed-task-reminder.js';
import { withPluginAutomaticCompactionLifecycle } from './model-hooks/plugin-hook-compaction-lifecycle.js';
import { createControlledToolHooks } from './plugin-hook-tool-lifecycle.js';
import { toolSearchContextHooks } from './model-hooks/tool-search-context.js';
import { createRequestOnlyReminderHook } from './model-hooks/request-only-reminders.js';
import { createProductRequestHooks } from './model-hooks/product-request-hooks.js';
import { prepareTurnReminders } from './model-hooks/execution-reminders.js';
import {
  createTurnPromptSuggestionCapture,
  PromptSuggestionCommitRelay,
  readPromptSuggestionScope,
  withPromptSuggestionHooks,
  type PromptSuggestionScope,
} from '../runner/prompt-suggestion/capture.js';
import {
  cleanupPluginHookTranscriptBestEffort,
  pluginHookTranscriptCleanup,
  pluginToolContext,
  resolvePluginHookSessionOwnershipClaim,
} from './model-hooks/plugin-subagent-lifecycle.js';
import { withExecutionObservability } from './model-hooks/execution-observability.js';
import { withProviderRequestDiagnostics } from '../runner/observability/provider-request-diagnostics.js';
import {
  ackCommittedToolResultTailClaims,
  attachCommittedFacts,
  attachWaitingForUser,
  continuationRunMode,
  contentReviewOptions,
  createInitialHookInput,
  describeUnknownError,
  hostOutputTokenCap,
  preparedTurnTiming,
  providerHistory,
  reconcileIntent,
  requestControlledRunOptions,
  turnYieldRunOptions,
  userTypedTurnField,
} from './turn-execution-policy.js';
import {
  validateOptions,
  validateResolvedInput,
  validateRoutedTurnTools,
} from './executor-validation.js';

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
  TurnRequestControl,
  TurnRequestControlResolver,
  TurnUsageRecorderResolver,
} from './contracts.js';

export type {
  LocalTurnOutputTokenCapResolver,
  LocalTurnToolPolicyGuard,
} from '../runner/contracts.js';

type PiAgentMessage = NonNullable<RunTurnInput['history']>[number];
type LocalPluginHookAdmissionTransaction = Awaited<
  ReturnType<LocalPluginHooks['beginTurn']>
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

/**
 * Host-owned orchestration around a neutral runtime port. All work that can
 * fail before runtime invocation stays inside `execute()`, so LocalAgentHost
 * can commit exactly one failed terminal before receipt/release.
 */
export class LocalRuntimeTurnExecutor<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
  TContext extends ToolExecutionContext = ToolExecutionContext,
> implements LocalTurnExecutor<TAgent> {
  private readonly committedReplies = new CommittedReplyRelay(() => this.options.onReplyCommitted);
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
  private readonly pluginHooks: LocalPluginHooks;
  private readonly ptcPrefixBaselines: PtcPrefixBaselines;
  private readonly prepareBashTools: LocalTurnBashToolsPreparer;
  constructor(private readonly options: LocalRuntimeTurnExecutorOptions<TAgent, TContext>) {
    validateOptions(options);
    this.pluginHooks = options.pluginHooks ?? new LocalPluginHooks();
    this.ptcPrefixBaselines = options.ptcPrefixBaselines ?? new PtcPrefixBaselines();
    this.prepareBashTools = options.prepareBashTools ?? ((tools) => tools);
  }
  async execute(input: LocalTurnExecutionInput<TAgent>): Promise<AgentHostTurnOutcome> {
    let unboundPluginHookTranscriptCleanup: (() => Promise<void>) | undefined;
    try {
      const eventWriter = createLocalTurnEventWriter(input, this.options.projectRuntimeEvent);
      const pluginHookEventReporter = createLocalPluginHookEventReporter({
        writer: eventWriter,
        sessionId: input.lease.sessionId,
        turnId: input.lease.turnId,
        ...continuationLeaseOf(input),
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
      const admission = await this.pluginHooks.beginTurn(contextualInput, {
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
      this.options.activeTurnPrefixes?.unregister(input.lease.sessionId, input.lease.turnId);
      await cleanupPluginHookTranscriptBestEffort(unboundPluginHookTranscriptCleanup);
      this.pluginHooks.coordinator.resumeIdleCountdown(input.lease.sessionId);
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
    const pluginHookCoordinator = this.pluginHooks.coordinator;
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
      const writer = await this.pluginHooks.createTranscript({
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

  private async resolveControlledRunOptions(
    input: LocalTurnExecutionInput<TAgent>,
  ): Promise<Pick<RunTurnInput, 'llmRetry' | 'shouldStopAfterTurn' | 'isWorkClosed'>> {
    const controlled = await requestControlledRunOptions(input, this.options);
    const contextOverflowRecovery = this.options.contextOverflowRecoveryFor?.({
      sessionId: input.lease.sessionId,
      ...(input.lease.signal ? { signal: input.lease.signal } : {}),
    });
    const fallbackIsWorkClosed =
      controlled.isWorkClosed ??
      this.options.resolveIsWorkClosed?.({
        sessionId: input.lease.sessionId,
        turnId: input.lease.turnId,
      });
    return {
      ...controlled,
      ...(contextOverflowRecovery !== undefined
        ? { llmRetry: { ...controlled.llmRetry, contextOverflowRecovery } }
        : {}),
      ...(fallbackIsWorkClosed ? { isWorkClosed: fallbackIsWorkClosed } : {}),
    };
  }

  private async executeTurn(
    input: LocalTurnExecutionInput<TAgent>,
    eventWriter: LocalTurnEventWriter,
  ): Promise<AgentHostTurnOutcome> {
    const prepareStartedAtMs = performance.now();
    const prepared = await this.prepareRunnerInput(input, eventWriter);
    logTurnPhase(input.lease.sessionId, input.lease.turnId, 'prepare', prepareStartedAtMs);
    // Verification-only (S14#4): an abort here ends the Turn cancelled before any history write.
    const late = await this.options.turnFaults?.holdBeforeHistory(input.lease);
    // Verification-only (Bunny context reset S03): output a Turn writes after it was ended by force.
    if (late) await writeTurnFaultLateOutput(input, late.lateText);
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
    const cacheBreakTelemetry = this.options.isCacheBreakTelemetryEnabled?.(input.lease.sessionId);
    const llmObservation = createTurnLlmCallObservation({
      sessionId: input.lease.sessionId,
      turnId: input.lease.turnId,
      ...(cacheBreakTelemetry !== undefined ? { cacheBreakTelemetry } : {}),
      ...(this.options.onCacheBreakDetected
        ? { onCacheBreakDetected: this.options.onCacheBreakDetected }
        : {}),
    });
    input.control.setComputerUseAvailable?.(
      readAuthorizedTurnTools(prepared.tools).some((tool) => tool.def.name.startsWith('computer_')),
    );
    const pendingToolResultTailClaims = new Set<string>();
    const readTaskOutputTaskIds = prepared.readTaskOutputTaskIds;
    const contextTaskReads = prepared.contextTaskReads;
    const savedPtcScripts = prepared.savedPtcScripts;
    const terminalTaskOutputReadIds = prepared.terminalTaskOutputReadIds;
    const steeringModelChanged =
      input.session.sessionKind === 'conversation'
        ? createSteeringModelChangedDetector(
            input,
            this.options.resolveSessionEffectiveModel,
          )
        : undefined;
    const repliesThroughSendToUser = hasSendToUserTool(prepared.tools);
    const replies = createBunnyReplyOriginTracker(input.request, repliesThroughSendToUser);
    const replyGuard = createSendToUserReplyGuard(
      input,
      repliesThroughSendToUser,
      isBunnyMainConversationTurn(input),
    );
    const continuation = createContinuationControl(
      input,
      prepared.prepareSteering,
      (consumed) => {
        preemption?.recordConsumedSteering(consumed.message);
        replyGuard?.recordConsumedSteering(consumed.message);
        return this.options.onSteeringConsumed?.(consumed);
      },
      {
        coordinator: this.pluginHooks.coordinator,
        replyToSteeringThroughSendToUser: replyGuard !== undefined,
        ...coordinatorSteeringOptions(input, prepared, this.options.turnStateLayer?.()),
        onAcceptedInput: replies?.accept,
        reconcileSteering: (message) =>
          reconcileBackgroundTaskSteering({
            sessionId: input.lease.sessionId,
            turnId: input.lease.turnId,
            message,
            seenTaskIds: contextTaskReads.seenTaskIds(),
          }),
        ...(steeringModelChanged ? { steeringModelChanged } : {}),
      },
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
    // Preemption side events share Pi's runtime sequence, so they must share
    // the attempt's safety writer instead of the Turn writer.
    const sideEventRouter = createTurnSideEventRouter(eventWriter);
    const preemption = startUserSteeringPreemption(input, this.options.logger, sideEventRouter);
    let runnerResult: LocalRuntimeTurnRunnerResult | void;
    const evalSessionFields = this.projectEvalSessionFields(input.session, input.lease.sessionId);
    const initialHistory = prepared.history;
    const controlledRunOptions = await this.resolveControlledRunOptions(input);
    try {
      const runPromise = this.options.runtime.runTurn({
        sessionId: input.lease.sessionId,
        turnId: input.lease.turnId,
        workspaceDir: input.session.workspaceDir,
        ...(evalSessionFields ? { evalSessionFields } : {}),
        systemPrompt: prepared.systemPrompt,
        systemPromptSections: prepared.systemPromptSections,
        promptMetadata: prepared.promptMetadata,
        userMessage: prepared.userMessage,
        replyOrigin: replies?.current,
        ...(prepared.beforeUserMessages.length > 0
          ? { beforeUserMessages: prepared.beforeUserMessages }
          : {}),
        outputRevisionInstruction: input.preparation.outputRevisionInstruction,
        ...continuationRunMode(input),
        ...turnYieldRunOptions(input),
        ...userTypedTurnField(input),
        ...inputReviewRunnerOptions(input, this.options.onInputReviewResolved),
        ...contentReviewOptions(input, this.options),
        ...(this.options.tuiProductPolicy === true ? { deferInputReviewResolution: true } : {}),
        llm: {
          ...prepared.llm,
          ...hostOutputTokenCap(this.options.outputTokenCap, input),
          ...payloadTransforms,
          streamFn: withProviderRequestDiagnostics(prepared.llm.streamFn, {
            sessionId: input.lease.sessionId,
            turnId: input.lease.turnId,
            logger: this.options.logger,
          }),
        },
        eventWriter: llmObservation.wrapEventWriter(eventWriter),
        ...toolCallContentOption(input),
        eventIdGenerator: input.pluginHookEventReporter?.nextEventId,
        runtimeSeqGenerator: input.pluginHookEventReporter?.nextRuntimeSeq,
        sideEventRouter,
        history: initialHistory,
        ...(prepared.contextWire ? { contextWire: prepared.contextWire } : {}),
        signal: input.lease.signal,
        tools: prepared.tools,
        ...(prepared.ptcTools ? { ptcTools: prepared.ptcTools } : {}),
        disableBuiltinToolFallback: prepared.toolResolution.disableBuiltinToolFallback,
        toolContext: prepared.toolContext,
        ...(prepared.toolResolution.permissionMarks
          ? { permissionMarks: prepared.toolResolution.permissionMarks }
          : {}),
        hooks: withExecutionObservability(
          withPromptSuggestionHooks(
            mergeHooks({
              input,
              pluginHookCoordinator: this.pluginHooks.coordinator,
              toolResolution: prepared.toolResolution,
              pendingToolResultTailClaims,
              hostBeforeLlmCallHooks: prepared.beforeLlmCallHooks,
              hostAfterLlmCallHooks: withSendToUserReplyGuard(
                prepared.afterLlmCallHooks,
                replyGuard,
              ),
              productAfterLlmCallHooks: prepared.productResponseHooks,
              ...(this.options.checkpointBarrier
                ? { checkpointBarrier: this.options.checkpointBarrier }
                : {}),
              ...(this.options.contextWire ? { contextWire: this.options.contextWire } : {}),
              llmObservation,
              readTaskOutputTaskIds,
              contextTaskReads,
              savedPtcScripts,
              ptcObserver: prepared.ptcObserver,
              terminalTaskOutputReadIds,
              toolsDisabled: this.options.disableTools === true,
              toolSafetyGuard,
              toolPolicyGuard: this.options.toolPolicyGuard,
              finalizeToolResultForHistory: this.options.finalizeToolResultForHistory,
              ptcFactCollector: prepared.ptcFactCollector,
              reportCommittedHistory: (messages) => {
                contextTaskReads.onHistoryCommitted(messages);
                this.reportUserMessageSubmitted(input, prepared.userMessage, messages);
              },
              toolContentReview: this.options.toolContentReview,
              deferredExecutionReason: this.pluginHooks.deferredExecutionReason,
            }),
            promptSuggestion?.capture,
          ),
          input.request.provenance.sourceContext?.executionDiagnostics === true,
        ),
        caller: prepared.caller,
        ...agentKindField(prepared.agentKind),
        ...wakeField(prepared.wake),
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
              wait: waitsForChildBash(context, messages.length, continuation),
              readTaskIds: terminalTaskOutputReadIds,
              onWaitingChanged: input.control.setBackgroundTaskWaiting,
              ...(steeringSignal ? { steeringSignal } : {}),
            });
            if (notice) return [...messages, toPiUserMessage({ text: notice })];
            if (messages.length > 0 || !childBash || !steeringSignal?.aborted) return messages;
          }
        },
        shouldStopAfterSteering: continuation.shouldStopAfterSteering,
        tryBeginClose: continuation.tryBeginClose,
        ...(this.options.resolveOwnerInputGeneration
          ? {
              ownerInputGeneration: this.options.resolveOwnerInputGeneration({
                sessionId: input.lease.sessionId,
                turnId: input.lease.turnId,
              }),
            }
          : {}),
        ...controlledRunOptions,
        ...preparedTurnTiming(input.turnTiming, this.options.nowMs),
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
          contextTaskReads.reset();
          readTaskOutputTaskIds.clear();
          terminalTaskOutputReadIds.clear();
          this.options.contextWire?.markStale(input.lease.sessionId);
          input.rearmPrimaryUserMessageIdAfterOutputRecall();
        },
        onOutputRecall: (recall) => {
          this.options.contextWire?.markStale(input.lease.sessionId);
          return this.options.attemptRecall.recallAssistantAttempt({
            sessionId: input.lease.sessionId,
            turnId: input.lease.turnId,
            ...recall,
          });
        },
        ...(this.options.captureToolTiming?.(input) ? { captureToolTiming: true } : {}),
        ...preemptionRunOption(preemption),
      });
      releaseConsumedInitialHistory(input, prepared);
      runnerResult = await runPromise;
    } finally {
      preemption?.close();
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
      contextTaskReads,
      savedPtcScripts,
      runnerResult,
      promptSuggestion: readPromptSuggestionScope(
        input,
        prepared,
        promptSuggestion?.capture,
        runnerResult?.outcome,
      ),
    };
  }

  /** Fires optional reply observers once the Host durably committed the Turn. */
  afterSuccessfulCommit(outcome: AgentHostTurnOutcome): void {
    this.promptSuggestions.committed(outcome);
    this.committedReplies.committed(outcome);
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
      const committed = attachCommittedFacts(settled.outcome, observation, {
        backgroundTaskReadCandidates: settled.contextTaskReads.deliveredTaskIds(),
        savedPtcScripts: settled.savedPtcScripts,
        resumedTaskReminderIds: settled.prepared.resumedTaskReminderIds,
      });
      this.promptSuggestions.remember(committed, settled.promptSuggestion);
      this.committedReplies.remember(
        committed,
        input.lease,
        settled.runnerResult?.outcome?.replyMessageId,
      );
      if (committed.status === 'completed') {
        const replyMessageId =
          settled.runnerResult?.outcome?.replyMessageId ?? settled.runnerResult?.outcome?.messageId;
        this.committedTitleReviews.set(committed, {
          sessionId: input.lease.sessionId,
          turnId: input.lease.turnId,
          ...(replyMessageId ? { replyMessageId } : {}),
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
    const btwSideSession = isBtwSideSession(input.session);
    const llm = btwSideSession
      ? { ...toRunnerLlmConfig(input.preparation.llm), cacheRetention: 'none' as const }
      : toRunnerLlmConfig(input.preparation.llm);
    const baseSystemPrompt = readPreparedSystemPrompt(input.preparation.agentConfig);
    const contextMode = rootSessionContextMode(input.session);
    const leanCodingMode =
      contextMode === 'mini' || contextMode === 'core' || contextMode === 'deep';
    const interactiveSurface = input.request.provenance.sourceContext?.surface === 'interactive';
    const advisorToolActive = Boolean(
      readAdvisorToolBinding(input.preparation.advisor ?? input.preparation.agentConfig.advisor),
    );
    const ptcActive =
      input.preparation.agentConfig.ptc_enabled === true || input.session.toolCallMode === 'ptc';
    const toolFilterOptions = { advisorActive: advisorToolActive, ptcActive };
    const preparedExecution = await this.options.executionPreparation.prepare({
      execution: input,
      eventWriter,
      pluginHookCoordinator: this.pluginHooks.coordinator,
    });
    const readTaskOutputTaskIds = new Set<string>();
    const contextTaskReads = createContextTaskReadsTracker();
    const terminalTaskOutputReadIds = new Set<string>();
    const savedPtcScripts: SavedPtcScriptSink = new Map();
    const toolResolution = preparedExecution.toolResolution;
    const rawAdmittedTools = applyProcessLocalToolResultPolicy(
      validateRoutedTurnTools(input.assembly.tools),
      this.options.cliProductPolicy === true,
    );
    const admittedTools = filterToolsForContextMode(
      contextMode,
      rawAdmittedTools,
      toolFilterOptions,
    );
    const ptc = preparePtcExecution(
      admittedTools.some((tool) => tool.def.name === 'run_code') ? input.assembly.tools : [],
      admittedTools,
      this.options,
      input,
    );
    const filteredPtcTools = ptc.ptcTools
      ? filterToolsForContextMode(contextMode, ptc.ptcTools, toolFilterOptions)
      : undefined;
    const canConsumeNativeTaskOutput = (filteredPtcTools ?? admittedTools).some(
      isNativeTaskOutputTool,
    );
    const preparedStandardTools = this.prepareBashTools(
      admittedTools,
      canConsumeNativeTaskOutput,
      this.options.nativeDelete?.() === true,
      input.preparation.agentShell,
    );
    // SE-SW-002: every tool effect of the turn runs under the checkpoint
    // policy — abort signal gate always, plus checkpoint barrier when composed.
    const checkpointPolicyOptions = {
      ...(this.options.checkpointBarrier ? { barrier: this.options.checkpointBarrier } : {}),
      signal: input.lease.signal,
      ...(this.options.checkpointAllowAfterUnknownOutcome
        ? { allowAfterUnknownOutcome: true }
        : {}),
    };
    const standardTools = withCheckpointPolicy(preparedStandardTools, checkpointPolicyOptions);
    const preparedPtcTools = filteredPtcTools
      ? withCheckpointPolicy(
          this.prepareBashTools(
            filteredPtcTools,
            canConsumeNativeTaskOutput,
            this.options.nativeDelete?.() === true,
            input.preparation.agentShell,
          ),
          checkpointPolicyOptions,
        )
      : undefined;
    const isForkChild = isForkedTaskSession(input.session);
    const rawHistory = providerHistory(input);
    const forkBoilerplateInHistory =
      historyContainsForkBoilerplate(rawHistory) ||
      textContainsForkBoilerplate(preparedExecution.promptText ?? input.canonicalUserInput.text);
    const toolContext = {
      ...toolResolution.context,
      ...pluginToolContext(input, this.pluginHooks.coordinator),
      ...userSteeringToolContext(input.control),
      // Use admitted tools, including frozen selectors and final routing. A
      // configured/MCP namesake cannot read the native background task store.
      allowBashAutoPromotion: canConsumeNativeTaskOutput,
      canConsumeBackgroundBashOutput: canConsumeNativeTaskOutput,
      canConsumeBackgroundTaskOutput: canConsumeNativeTaskOutput,
      ...(isForkChild ? { isForkChild: true } : {}),
      ...(btwSideSession ? { isBtwSideSession: true } : {}),
      ...(forkBoilerplateInHistory ? { forkBoilerplateInHistory: true } : {}),
      ...ptc.context,
    } as TContext;
    const caller = preparedExecution.caller;
    const providerContext = resolveProviderContextMode(
      input.session,
      {
        ...sentSystemPrompt(
          input.preparation.agentConfig,
          input.assembly.systemPromptPrefix,
          baseSystemPrompt,
        ),
        tools: standardTools,
      },
      'turn',
      {
        agentConfig: input.preparation.agentConfig,
        systemPromptPrefix: input.assembly.systemPromptPrefix,
        advisorActive: advisorToolActive,
        ptcActive,
        interactiveSurface,
      },
    );
    const genuineUserQueryText = resolveCoordinatorGenuineUserQueryText(
      input,
      preparedExecution.genuineUserQueryText ?? input.request.genuineUserQueryText,
    );
    // A coordinator's main conversation (spec 8, 9): a frozen prefix and a delta block.
    // A forked task child pins its parent's exact rendered prefix from `activeTurnPrefixes`.
    const {
      systemPrompt,
      tools,
      contextUsagePromptRanges,
      deltaBlocks,
      pinnedParentPrefix,
    } = await resolveTurnPrefix(
      input,
      this.options,
      providerContext,
      genuineUserQueryText,
    );
    const systemPromptSections = pinnedParentPrefix
      ? pinnedParentPrefix.systemPromptSections
      : readPreparedSystemPromptSections(
          input.preparation.agentConfig,
          input.assembly.systemPromptPrefix,
          systemPrompt,
        );
    const promptMetadata = pinnedParentPrefix
      ? pinnedParentPrefix.promptMetadata
      : (
          input.preparation.agentConfig as {
            prompt_metadata?: Readonly<Record<string, unknown>>;
          }
        ).prompt_metadata;
    if (!isForkChild && !btwSideSession && this.options.activeTurnPrefixes) {
      const toolDefs = tools.map((tool) => tool.def);
      const agentModel = input.preparation.agentConfig.model as
        | {
            readonly thinking_effort?: string;
            readonly capabilities?: { readonly selected_thinking_effort?: string };
          }
        | undefined;
      const parentThinkingEffort =
        agentModel?.thinking_effort ?? agentModel?.capabilities?.selected_thinking_effort;
      this.options.activeTurnPrefixes.register({
        sessionId: input.lease.sessionId,
        turnId: input.lease.turnId,
        systemPrompt,
        ...(systemPromptSections ? { systemPromptSections } : {}),
        ...(promptMetadata ? { promptMetadata } : {}),
        ...(contextUsagePromptRanges ? { contextUsagePromptRanges } : {}),
        toolDefs,
        llm: {
          provider: llm.model.provider,
          modelId: llm.model.id,
          ...(llm.thinkingLevel ? { thinkingLevel: llm.thinkingLevel } : {}),
          ...(typeof parentThinkingEffort === 'string' && parentThinkingEffort.trim().length > 0
            ? { thinkingEffort: parentThinkingEffort.trim() }
            : {}),
        },
        ...(input.session.toolCallMode ? { toolCallMode: input.session.toolCallMode } : {}),
        fingerprint: fingerprintTurnPrefix(systemPrompt, toolDefs),
      });
    }
    const ptcObservation = { ...this.options, prefixBaselines: this.ptcPrefixBaselines };
    observePtcTurnAdmission(input, { ptcTools: filteredPtcTools }, ptcObservation, {
      systemPrompt,
      tools,
    });
    observePromptSectionChange(
      {
        sessionId: input.lease.sessionId,
        turnId: input.lease.turnId,
        systemPrompt,
        ranges: contextUsagePromptRanges,
      },
      { logger: this.options.logger, metricsClient: this.options.metricsClient },
    );
    input.onContextUsagePromptRangesResolved?.(contextUsagePromptRanges);
    const history = piCompatibleTurnHistory(
      rawHistory,
      this.options.piCompatibleHistorySnapshots === true,
    );
    const isForkedChildFirstTurn = isForkedTaskFirstTurn(
      input.session,
      input.request.executionMode,
      history,
    );
    if (isForkedChildFirstTurn && pinnedParentPrefix) {
      const childFingerprint = fingerprintTurnPrefix(
        systemPrompt,
        tools.map((tool) => tool.def),
      );
      try {
        this.options.logger?.info?.(
          {
            event: 'forked_task_prefix_parity',
            session_id: input.lease.sessionId,
            turn_id: input.lease.turnId,
            parent_session_id: pinnedParentPrefix.sessionId,
            parent_turn_id: pinnedParentPrefix.turnId,
            parent_system_prompt_sha: pinnedParentPrefix.fingerprint.systemPrompt,
            child_system_prompt_sha: childFingerprint.systemPrompt,
            parent_tools_sha: pinnedParentPrefix.fingerprint.tools,
            child_tools_sha: childFingerprint.tools,
            system_prompt_match:
              childFingerprint.systemPrompt === pinnedParentPrefix.fingerprint.systemPrompt,
            tools_match: childFingerprint.tools === pinnedParentPrefix.fingerprint.tools,
            model_match:
              llm.model.provider === pinnedParentPrefix.llm.provider &&
              llm.model.id === pinnedParentPrefix.llm.modelId,
            thinking_level_match:
              (llm.thinkingLevel ?? undefined) === (pinnedParentPrefix.llm.thinkingLevel ?? undefined),
          },
          '[local-runtime-v2] forked task Turn 1 prefix parity',
        );
      } catch {
        // Diagnostics must not affect the Turn.
      }
    }
    const emitStaticFirstMessage =
      !isForkedChildFirstTurn &&
      !leanCodingMode &&
      Boolean(preparedExecution.staticReminderBlock) &&
      this.options.useStaticFirstMessage !== false &&
      history.length === 0 &&
      input.request.executionMode !== 'continuation';
    const staticFirstMessages =
      emitStaticFirstMessage && preparedExecution.staticReminderBlock
        ? [toPiUserMessage({ text: preparedExecution.staticReminderBlock })]
        : [];
    const canDeliverPromptNotice =
      !isForkedChildFirstTurn && input.request.executionMode !== 'continuation';
    const promptSectionChange =
      canDeliverPromptNotice &&
      contextMode === 'full' &&
      this.options.isPromptSectionDeltaNoticeEnabled?.(input.lease.sessionId) === true
        ? claimPromptSectionDeltaNotice({
            sessionId: input.lease.sessionId,
            turnId: input.lease.turnId,
            systemPrompt,
            ranges: contextUsagePromptRanges,
          })
        : undefined;
    const promptSectionDeltaNotice = promptSectionChange
      ? renderPromptSectionDeltaNotice(promptSectionChange)
      : undefined;
    const baseReminderBlocks = leanCodingMode
      ? preparedExecution.reminderBlocks
      : !emitStaticFirstMessage && preparedExecution.staticReminderBlock
        ? [preparedExecution.staticReminderBlock, ...preparedExecution.reminderBlocks]
        : preparedExecution.reminderBlocks;
    const isGoalBudgetSummaryTurn = isAuthoritativeGoalBudgetSummaryTurn(input);
    const staleGoalOrigin = canDeliverPromptNotice ? readStaleSparseGoalOrigin(input) : undefined;
    const currentEpoch = staleGoalOrigin
      ? getSessionContextEpoch(input.lease.sessionId)
      : undefined;
    const staleGoalContractNotice =
      staleGoalOrigin &&
      currentEpoch !== undefined &&
      currentEpoch !== staleGoalOrigin.expectedEpoch
        ? await this.options.resolveStaleGoalContract?.({
            sessionId: input.lease.sessionId,
            goalId: staleGoalOrigin.goalId,
            turnId: input.lease.turnId,
            expectedEpoch: staleGoalOrigin.expectedEpoch,
            currentEpoch,
          })
        : undefined;
    const goalExitNotice =
      canDeliverPromptNotice && !isGoalBudgetSummaryTurn
        ? this.options.claimGoalExitNotice
          ? this.options.claimGoalExitNotice(input.lease.sessionId, input.lease.turnId)
          : this.options.consumeGoalExitNotice?.(input.lease.sessionId)
        : undefined;
    const effectiveReminderBlocks =
      promptSectionDeltaNotice || goalExitNotice || staleGoalContractNotice
        ? [
            ...baseReminderBlocks,
            ...(staleGoalContractNotice ? [staleGoalContractNotice] : []),
            ...(promptSectionDeltaNotice ? [promptSectionDeltaNotice] : []),
            ...(goalExitNotice ? [goalExitNotice] : []),
          ]
        : baseReminderBlocks;
    const userPromptPrefix = isForkedChildFirstTurn
      ? ''
      : turnUserPromptPrefix(input, effectiveReminderBlocks, { finalTools: tools });
    // A round may only be marked announced once its block really reached this
    // Turn's user message, so an unplaced block yields no confirmation candidates.
    const resumedTaskReminderIds = userPromptPrefix.includes(RESUMED_TASKS_REMINDER_TAG)
      ? (preparedExecution.resumedTaskReminderIds ?? [])
      : [];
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
      genuineUserQueryText,
    );
    if (this.options.skillReceipts) {
      restoreSkillPreloadReceiptsFromHistory(this.options.skillReceipts, {
        sessionId: input.lease.sessionId,
        messages: history,
        logger: this.options.logger,
      });
    }
    this.options.contextWire?.seed({
      sessionId: input.lease.sessionId,
      messages: rawHistory as readonly CanonicalHistoryMessage[],
      interactiveSurface: input.request.provenance.sourceContext?.surface === 'interactive',
      ...turnWireModelContext(
        input.preparation.llm.model,
        input.preparation.llm.thinkingLevel,
        input.request.input.model,
        llm.cacheRetention,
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
    const canonicalMessages = [
      ...history,
      ...staticFirstMessages,
      ...beforeBatchMessages,
      toPiUserMessage(userMessage),
    ];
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
    const suppressExecutionReminders =
      isForkedChildFirstTurn ||
      contextMode === 'mini' ||
      this.options.suppressExecutionReminders?.(input.session, input.preparation.agentConfig) ===
        true;
    const reminders = isForkedChildFirstTurn
      ? { beforeUserMessages: [], hooks: [] }
      : await prepareTurnReminders({
          options: this.options,
          background: {
            hookInput: initialHookInput,
            loadFacts: preparedExecution.loadBackgroundReminder,
            hasSuccessfulTaskOutputRead: () => readTaskOutputTaskIds.size > 0,
            readTaskIds: () => terminalTaskOutputReadIds,
          },
          contextMode,
          suppressed: suppressExecutionReminders,
          executionDeadlineAtMs: input.request.executionDeadlineAtMs,
        });
    // Request-only; its initial-phase hook runs after every placing reminder (see
    // ToolSearchContextHooks); the shared-prefix checkpoint repeats it
    // (`projectTurnRequestContext`). Non-standard modes emit no MCP/deferred catalog.
    const toolSearchContext = isForkedChildFirstTurn
      ? undefined
      : toolSearchContextHooks(
          createToolSearchContextHook({
            tools: contextMode === 'full' ? input.assembly.tools : [],
            sessionId: input.lease.sessionId,
            logger: this.options.logger,
            canAppend: this.options.canAppendExecutionBudgetReminder,
          }),
        );
    const { beforeLlmCallHooks, productResponseHooks } = await this.resolveBeforeLlmCallHooks(
      input,
      // Tool Search's iteration hook only rewrites the request and goes first.
      isForkedChildFirstTurn
        ? []
        : [
            toolSearchContext!.iteration,
            ...(contextMode === 'full'
              ? [createSkillCatalogContextHook({ sessionId: input.lease.sessionId })]
              : []),
            ...reminders.hooks,
          ],
      suppressExecutionReminders,
      toolSearchContext?.initial,
      isForkedChildFirstTurn || leanCodingMode,
      tools,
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
      ...(systemPromptSections ? { systemPromptSections } : {}),
      ...(promptMetadata ? { promptMetadata } : {}),
      userMessage,
      history,
      ...(contextWireProjection ? { contextWire: contextWireProjection } : {}),
      beforeUserMessages: [
        ...staticFirstMessages,
        ...reminders.beforeUserMessages,
        // Right before the Turn's first user or event message (spec 9.1).
        ...deltaBlocks,
        ...beforeBatchMessages,
      ],
      tools,
      ...(preparedPtcTools ? { ptcTools: preparedPtcTools } : {}),
      toolResolution,
      toolContext,
      beforeLlmCallHooks,
      // The windows and notices the Turn planned take effect once a request is answered.
      afterLlmCallHooks:
        contextMode === 'full'
          ? [
              createToolSearchResponseHook({ sessionId: input.lease.sessionId }),
              createSkillCatalogResponseHook({ sessionId: input.lease.sessionId }),
            ]
          : [],
      productResponseHooks,
      caller,
      ...agentKindField(preparedExecution.agentKind),
      ...wakeField(preparedExecution.wake),
      ...(contextUsagePromptRanges !== undefined
        ? {
            contextUsagePromptRanges,
            contextUsageRequiresProviderAnchor: input.preparation.llm.managedProvider !== true,
          }
        : {}),
      readTaskOutputTaskIds,
      contextTaskReads,
      terminalTaskOutputReadIds,
      savedPtcScripts,
      resumedTaskReminderIds,
      ptcObserver: ptc.context.ptcObserver,
      ptcFactCollector: ptc.ptcFactCollector,
      prepareSteering: preparedExecution.prepareSteering ?? preparePlainSteering,
      stateLayerApplied: deltaBlocks.length > 0,
    };
  }

  /**
   * Once history holds the Turn's user message it also holds whatever the
   * assembly rendered into its prefix, so a Skill preload may keep the receipts
   * it wrote. A Turn stopped or failed before this commit never carried the
   * bodies. A continuation resumes the loop without a message and settles
   * nothing, because it never preloaded anything either.
   */
  private reportUserMessageSubmitted(
    input: LocalTurnExecutionInput<TAgent>,
    userMessage: UserMessageInput,
    committedMessages: readonly PiAgentMessage[],
  ): void {
    if (input.request.executionMode === 'continuation') return;
    if (!committedMessages.some((message) => isTurnUserMessage(message, userMessage))) return;
    confirmPromptSectionDeltaNotice(input.lease.sessionId, input.lease.turnId);
    this.options.confirmGoalExitNotice?.(input.lease.sessionId, input.lease.turnId);
    this.options.onUserMessageSubmitted?.(input.lease);
  }

  private async resolveBeforeLlmCallHooks(
    input: LocalTurnExecutionInput<TAgent>,
    afterCompactionHooks: readonly PiBeforeLlmCallHook[],
    suppressExecutionReminders: boolean,
    lastHook: PiBeforeLlmCallHook | undefined,
    suppressRequestOnlyReminders = false,
    activeTools: readonly RuntimeTool[] = input.assembly.tools,
  ): Promise<{
    readonly beforeLlmCallHooks: readonly PiBeforeLlmCallHook[];
    readonly productResponseHooks: readonly PiAfterLlmCallHook[];
  }> {
    const isWorkClosed = this.options.resolveTurnRequestControl?.({
      sessionId: input.lease.sessionId,
      turnId: input.lease.turnId,
    })?.isWorkClosed;
    // One set per Turn, so the product's request and response hooks share the Turn.
    const product = createProductRequestHooks(
      this.options,
      productRequestTurn(input, isWorkClosed),
    );
    const ptcCompactionReminder = activeTools.some((tool) => tool.def.name === 'run_code')
      ? createPtcTurnCompactionReminder(input, this.options)
      : undefined;
    const hasCuScreenshotTool = activeTools.some(
      (tool) =>
        tool.def.name === 'desktop_screenshot' ||
        tool.def.name === 'desktop_screenshot_region' ||
        tool.def.name === 'desktop_zoom',
    );
    const beforeLlmCallHooks = [
      ...(ptcCompactionReminder ? [ptcCompactionReminder.beforeCompaction] : []),
      ...((await this.options.resolveBeforeLlmCallHooks?.(input)) ?? []),
      ...(hasCuScreenshotTool ? [createLocalCuScreenshotPruner(2)] : []),
      ...(input.contextCompactionHook
        ? [
            withPluginAutomaticCompactionLifecycle(
              input.contextCompactionHook,
              input,
              this.pluginHooks.coordinator,
            ),
          ]
        : []),
      ...afterCompactionHooks,
      ...(this.options.afterCompactionBeforeLlmCallHooks ?? []),
      ...(suppressExecutionReminders ? [] : (this.options.genericExecutionReminderHooks ?? [])),
      ...(ptcCompactionReminder ? [ptcCompactionReminder.afterCompaction] : []),
      ...product.beforeLlmCall,
      ...(!suppressRequestOnlyReminders &&
      input.assembly.reminders.some(({ reminder }) => reminder.requestOnly)
        ? [
            createRequestOnlyReminderHook(
              renderAgentRuntimeReminders(
                input.assembly.reminders.filter(({ reminder }) => reminder.requestOnly),
              ),
            ),
          ]
        : []),
      ...(lastHook ? [lastHook] : []),
    ];
    return { beforeLlmCallHooks, productResponseHooks: product.afterLlmCall };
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

  private projectEvalSessionFields(
    session: SessionContext,
    sessionId: string,
  ): LocalEvalSessionFields | undefined {
    try {
      return {
        agentName: session.agentName === 'main' ? 'mavis' : session.agentName,
        sessionKind: session.sessionKind,
        sessionType: session.sessionType,
        parentSessionId: session.parentSessionId,
        sessionOrigin: session.sessionOrigin,
        sessionCreatedAtMs: session.createdAtMs,
        isDefaultWorkspace: session.isDefaultWorkspace,
        sessionPurpose: session.purpose,
      };
    } catch (error) {
      this.reportBestEffortFailure(
        sessionId,
        `local_eval_session_fields_failed:${error instanceof Error ? error.name : typeof error}`,
      );
      return undefined;
    }
  }
}

interface PreparedRunnerInput<TContext extends ToolExecutionContext> {
  readonly llm: LLMModelConfig;
  readonly systemPrompt: string;
  readonly systemPromptSections?: Readonly<Record<string, string>>;
  readonly promptMetadata?: Readonly<Record<string, unknown>>;
  readonly userMessage: UserMessageInput;
  readonly history: PiAgentMessage[];
  /** Context-wire projection of this turn; absent keeps the legacy conversion. */
  readonly contextWire?: ContextWireProjection;
  readonly beforeUserMessages: NonNullable<RunTurnInput['beforeUserMessages']>;
  readonly tools: readonly RuntimeTool[];
  readonly ptcTools?: readonly RuntimeTool[];
  readonly toolResolution: LocalTurnPermissionResolution<TContext>;
  readonly toolContext: TContext;
  readonly beforeLlmCallHooks: readonly PiBeforeLlmCallHook[];
  readonly afterLlmCallHooks: readonly PiAfterLlmCallHook[];
  /** Run after every other after-LLM hook; see `mergeLlmCallHooks`. */
  readonly productResponseHooks: readonly PiAfterLlmCallHook[];
  readonly caller: RunTurnCaller;
  readonly agentKind?: RunTurnAgentKind;
  readonly wake?: RunTurnWake;
  readonly unexpectedToolCallFallback?: string;
  readonly contextUsagePromptRanges?: readonly LocalContextUsagePromptRange[];
  readonly contextUsageRequiresProviderAnchor?: boolean;
  readonly readTaskOutputTaskIds: Set<string>;
  readonly contextTaskReads: ContextTaskReadsTracker;
  readonly terminalTaskOutputReadIds: Set<string>;
  readonly savedPtcScripts: SavedPtcScriptSink;
  /** Rounds whose resumed-task reminder block reached this Turn's user message. */
  readonly resumedTaskReminderIds: readonly string[];
  /** Present only on PTC Turns; the after-tool hook reports save metrics to it. */
  readonly ptcObserver?: PtcTurnObserver;
  readonly ptcFactCollector: import('@mavis/agent-core/tools').PtcToolFactCollector;
  readonly prepareSteering: (
    input: AgentHostSteeringMessage,
  ) => Promise<PreparedSteeringUserMessage>;
  /** The Turn runs in Bunny's main conversation and got a delta block. */
  readonly stateLayerApplied: boolean;
}

interface SettledRuntimeTurn<TContext extends ToolExecutionContext> {
  readonly outcome: AgentHostTurnOutcome;
  readonly prepared: PreparedRunnerInput<TContext>;
  readonly readTaskOutputTaskIds: ReadonlySet<string>;
  readonly contextTaskReads: ContextTaskReadsTracker;
  readonly savedPtcScripts: ReadonlyMap<string, AgentHostSavedPtcScript>;
  readonly runnerResult: LocalRuntimeTurnRunnerResult | void;
  readonly promptSuggestion?: PromptSuggestionScope;
}

/** The Turn facts a product request hook gets (`ProductRequestTurn` without the admission). */
function productRequestTurn<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  isWorkClosed: (() => Promise<boolean>) | undefined,
) {
  return {
    sessionId: input.lease.sessionId,
    turnId: input.lease.turnId,
    ...(input.preparation.advisor ? { advisor: input.preparation.advisor } : {}),
    ...userSteeringToolContext(input.control),
    ...(isWorkClosed ? { isWorkClosed } : {}),
  };
}

/**
 * Assembly plus host LLM-call hooks, kept in their own function so `mergeHooks`
 * stays under the complexity limit. Both arrays keep the order they had inline.
 */
function mergeLlmCallHooks(
  assemblyHooks: PiTurnHooks,
  hostBeforeLlmCallHooks: readonly PiBeforeLlmCallHook[],
  hostAfterLlmCallHooks: readonly PiAfterLlmCallHook[],
  productAfterLlmCallHooks: readonly PiAfterLlmCallHook[],
  checkpointBarrier: LocalTurnHookMergeOptions<AgentExecutionSnapshot, ToolExecutionContext>['checkpointBarrier'],
  llmObservation: TurnLlmCallObservation | undefined,
): Pick<PiTurnHooks, 'beforeLlmCallHook' | 'afterLlmCallHook'> {
  return {
    beforeLlmCallHook: [
      ...(checkpointBarrier ? [checkpointBeforeLlmCallHook(checkpointBarrier)] : []),
      ...(assemblyHooks.beforeLlmCallHook ?? []),
      ...hostBeforeLlmCallHooks,
    ],
    // Host observers first: a later hook that rejects the response cannot hide that it arrived.
    // Product response hooks last: they may consult a model before the Turn goes on (the
    // proactive advisor's review before delivery), so they run only on a response every other
    // hook kept. A retry ends the chain before them.
    afterLlmCallHook: [
      ...(llmObservation ? [llmObservation.afterLlmCall] : []),
      ...hostAfterLlmCallHooks,
      ...(assemblyHooks.afterLlmCallHook ?? []),
      ...productAfterLlmCallHooks,
    ],
  };
}

function mergeHooks<TAgent extends AgentExecutionSnapshot, TContext extends ToolExecutionContext>(
  options: LocalTurnHookMergeOptions<TAgent, TContext>,
): PiTurnHooks {
  const {
    input,
    toolResolution,
    pendingToolResultTailClaims,
    hostBeforeLlmCallHooks,
    hostAfterLlmCallHooks,
    productAfterLlmCallHooks,
    checkpointBarrier,
    contextWire,
    llmObservation,
    readTaskOutputTaskIds,
    contextTaskReads,
    savedPtcScripts,
    ptcObserver,
    terminalTaskOutputReadIds,
    toolsDisabled,
    toolSafetyGuard,
    toolPolicyGuard,
    finalizeToolResultForHistory,
    ptcFactCollector,
    reportCommittedHistory,
  } = options;
  // The same trusted declaration the tool context carries, so a coordinator's
  // legacy mavis call reads one refusal everywhere.
  const coordination = readTrustedAgentCoordination(input.preparation.agentConfig);
  const toolHooks = createControlledToolHooks({
    input,
    pluginHookCoordinator: options.pluginHookCoordinator,
    permissionGuard: toolResolution.permissionGuard,
    ...(coordination ? { coordination } : {}),
    pendingToolResultTailClaims,
    readTaskOutputTaskIds,
    contextTaskReads,
    savedPtcScripts,
    ptcObserver,
    terminalTaskOutputReadIds,
    toolsDisabled,
    toolSafetyGuard,
    toolPolicyGuard,
    finalizeToolResultForHistory,
    deferredExecutionReason: options.deferredExecutionReason,
    ...(ptcFactCollector ? { ptcFactCollector } : {}),
    toolContentReview: options.toolContentReview,
  });
  const hostSkillContractsHook = createHostSkillContractsDedupHook(input.assembly.tools);
  const onLlmCallPreparedHooks = [
    ...(llmObservation ? [llmObservation.onLlmCallPrepared] : []),
    ...(hostSkillContractsHook ? [hostSkillContractsHook] : []),
    ...(input.assembly.hooks.onLlmCallPreparedHook ?? []),
    ...(input.mainRequestObserver ? [input.mainRequestObserver] : []),
  ];
  return {
    ...input.assembly.hooks,
    ...toolHooks,
    ...mergeLlmCallHooks(
      input.assembly.hooks,
      hostBeforeLlmCallHooks,
      hostAfterLlmCallHooks,
      productAfterLlmCallHooks,
      checkpointBarrier,
      llmObservation,
    ),
    onHistoryChangedHook: [
      async (change) => {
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
        reportCommittedHistory(change.messages);
        await input.pluginHookTranscriptWriter?.apply(change);
        await ackCommittedToolResultTailClaims(change.messages, pendingToolResultTailClaims, input);
      },
      ...(input.assembly.hooks.onHistoryChangedHook ?? []),
    ],
    onStepEndHook: input.assembly.hooks.onStepEndHook ?? [],
    ...(onLlmCallPreparedHooks.length > 0
      ? { onLlmCallPreparedHook: onLlmCallPreparedHooks }
      : {}),
    ...(input.turnFailureHook
      ? {
          turnFailureHook: [...(input.assembly.hooks.turnFailureHook ?? []), input.turnFailureHook],
        }
      : {}),
  };
}

/**
 * Releases pre-turn history references from executor-owned copies once the
 * runner has received its initial history array, and notifies the host so
 * preflight closures can drop large pre-turn arrays for GC mid-turn.
 * Never mutates the original caller's input object or the array passed to runTurn.
 */
function releaseConsumedInitialHistory<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
>(input: LocalTurnExecutionInput<TAgent>, prepared: PreparedRunnerInput<TContext>): void {
  (prepared as { history: PiAgentMessage[] }).history = [];
  (input as { history: LocalTurnExecutionInput<TAgent>['history'] }).history = {
    revision: input.history.revision,
    messages: [],
  };
  delete (input as { runnerHistory?: LocalTurnExecutionInput<TAgent>['runnerHistory'] })
    .runnerHistory;
  try {
    input.onInitialHistoryConsumed?.();
  } catch {
    // Best-effort GC release cannot fail an active Turn.
  }
}

function isTurnUserMessage(message: PiAgentMessage, userMessage: UserMessageInput): boolean {
  if (message.role !== 'user') return false;
  const [first] = Array.isArray(message.content) ? message.content : [];
  return first?.type === 'text' && first.text === userMessage.text;
}

function toRunnerLlmConfig(
  prepared: LocalTurnExecutionInput<AgentExecutionSnapshot>['preparation']['llm'],
): LLMModelConfig {
  const { maxRequestBodyBytes, ...preparedLlm } = prepared;
  return {
    ...preparedLlm,
    ...(maxRequestBodyBytes === undefined ? {} : { maxSerializedInputBytes: maxRequestBodyBytes }),
  };
}

/** The Turn registry the event bridge fills for post-commit observers; absent in older callers. */
function toolCallContentOption(
  input: LocalTurnExecutionInput,
): Pick<LocalRuntimeTurnRunnerInput, 'toolCallContent'> {
  return input.toolCallContent ? { toolCallContent: input.toolCallContent } : {};
}

/**
 * A continuation run's event ids carry its lease, so they never repeat an
 * earlier run of the turn. Only a run that can yield needs it: its Host (cloud)
 * runs one turn over several runs under the same turn id. `isYieldStopped` is
 * wired only for such a run (yield armed, assistant ids aligned). Desktop runs
 * never yield and continue a turn in a turn of its own, whose id already keeps
 * the event ids apart, so they stay as they were.
 */
function continuationLeaseOf(input: LocalTurnExecutionInput): { continuationLeaseId?: string } {
  return input.request.executionMode === 'continuation' && input.isYieldStopped
    ? { continuationLeaseId: input.lease.leaseId }
    : {};
}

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

function turnWireModelContext(
  model: LLMModelConfig['model'],
  thinkingLevel: string | undefined,
  requestSelection: AgentHostUserInput['model'],
  cacheRetention?: LLMModelConfig['cacheRetention'],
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
      ...(thinkingLevel !== undefined && thinkingLevel !== 'off' ? { thinkingLevel } : {}),
      ...(cacheRetention !== undefined ? { cacheRetention } : {}),
      ...(selection === undefined ? {} : { selection }),
    },
  };
}

function readStaleSparseGoalOrigin<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
): { readonly goalId: string; readonly expectedEpoch: number } | undefined {
  if (input.request.provenance.source !== 'thread-goal') return undefined;
  const origin = input.request.provenance.sourceContext?.origin;
  if (!origin || typeof origin !== 'object' || Array.isArray(origin)) return undefined;
  const record = origin as Readonly<Record<string, unknown>>;
  if (
    record.type !== 'thread-goal-continuation' ||
    record.kind !== 'active' ||
    record.reminderPhase !== 'sparse' ||
    typeof record.goalId !== 'string' ||
    record.goalId.length === 0 ||
    typeof record.reminderContextEpoch !== 'number' ||
    !Number.isSafeInteger(record.reminderContextEpoch) ||
    record.reminderContextEpoch < 0
  ) {
    return undefined;
  }
  return { goalId: record.goalId, expectedEpoch: record.reminderContextEpoch };
}

function isAuthoritativeGoalBudgetSummaryTurn<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
): boolean {
  if (input.assemblyContext.turnIntent?.kind === 'goal-budget-summary') return true;
  if (input.request.provenance.source !== 'thread-goal') return false;
  const origin = input.request.provenance.sourceContext?.origin;
  if (!origin || typeof origin !== 'object' || Array.isArray(origin)) return false;
  const record = origin as Readonly<Record<string, unknown>>;
  return record.type === 'thread-goal-continuation' && record.kind === 'budget-limit';
}

function createSteeringModelChangedDetector<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  resolveEffectiveModel:
    | ((sessionId: string) => Promise<string | null | undefined>)
    | undefined,
): (selection?: SteeringModelSelection) => Promise<boolean> {
  const agentModel = input.preparation.agentConfig.model as
    | {
        readonly provider_id?: string;
        readonly providerId?: string;
        readonly provider?: string;
        readonly model_id?: string;
        readonly modelId?: string;
        readonly id?: string;
      }
    | undefined;
  const llmModel = input.preparation.llm.model;
  const turnProvider = String(
    agentModel?.provider_id ??
      agentModel?.providerId ??
      agentModel?.provider ??
      llmModel.provider ??
      '',
  ).trim();
  const turnModelId = String(
    agentModel?.model_id ?? agentModel?.modelId ?? agentModel?.id ?? llmModel.id ?? '',
  ).trim();
  const turnModelRef = `${turnProvider}/${turnModelId}`;
  return async (selection?: SteeringModelSelection): Promise<boolean> => {
    const providerId = selection?.providerId?.trim() ?? '';
    const modelId = selection?.modelId?.trim() ?? '';
    if (providerId || modelId) {
      return providerId !== turnProvider || modelId !== turnModelId;
    }
    if (!resolveEffectiveModel) return false;
    const latestEffectiveModel = await resolveEffectiveModel(input.session.sessionId);
    return Boolean(
      latestEffectiveModel &&
        latestEffectiveModel !== input.session.effectiveModel &&
        latestEffectiveModel !== turnModelRef,
    );
  };
}
