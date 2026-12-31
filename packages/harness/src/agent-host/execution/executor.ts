import { CommittedReplyRelay } from './turn-state-layer/committed-reply.js';
import { createContextTaskReads } from './task-output-read.js';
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
} from './user-input-control.js';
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
  type PiOnHistoryChangedHook,
  type PiOnLlmCallPreparedHook,
  type PiEventWriter,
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
import { readAdvisorToolBinding } from '../assembly/local-turn-tool-catalog-source.js';
import { restoreSkillPreloadReceiptsFromHistory } from '../assembly/skill-preload-receipts.js';
import { buildCompletedTerminalStatusEvent } from '@mavis/agent-core/event-bridge';
import type { SavedPtcScriptSink } from './ptc/saved-script-record.js';
import type { PtcTurnObserver } from '../runner/ptc/ptc-observability.js';
import { readAuthorizedTurnTools } from './ptc/catalog.js';
import {
  createPtcTurnCompactionReminder,
  observePtcTurnAdmission,
  preparePtcExecution,
} from './ptc/turn-preparation.js';
import { createToolSearchResponseHook } from '../tools/tool-search.js';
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
import {
  createLocalTurnEventWriter,
  type LocalTurnEventWriter,
} from '../events/runtime-event-writer.js';
import { inputReviewRunnerOptions } from '../runner/policy/input-review-runner-options.js';
import { isBtwSideSession } from '../runner/policy/tool-call-gate/side-session-approval.js';
import { createLocalCuScreenshotPruner } from '../runner/local-cu-screenshot-pruner.js';
import { withCheckpointPolicy } from './turn-checkpoint-policy.js';
import { createTurnLlmCallObservation } from './llm-logging.js';
import type {
  LocalEvalSessionFields,
  LocalContextUsagePromptRange,
  LocalRuntimeTurnExecutorOptions,
  LocalRuntimeTurnRunnerResult,
  LocalTurnBashToolsPreparer,
  LocalTurnPermissionResolution,
  PreparedSteeringUserMessage,
} from './contracts.js';
import {
  joinUserPrompt,
  prepareRequestProviderContext,
  readPreparedSystemPromptSections,
  renderAgentRuntimeReminders,
  resolveTurnUserPrefixFacts,
  rootSessionContextMode,
} from './prompt.js';
import { type AgentHostPluginHookTranscript } from '../tools/index.js';
import { withPluginAutomaticCompactionLifecycle } from './model-hooks/plugin-hook-compaction-lifecycle.js';
import {
  buildRequestPrefixHooks,
  inheritStaticFirstMessageHooks,
} from './model-hooks/static-first-user-message.js';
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
  attachCommittedFacts,
  attachWaitingForUser,
  continuationLeaseOf,
  continuationRunMode,
  contentReviewOptions,
  createInitialHookInput,
  describeUnknownError,
  hostOutputTokenCap,
  isTurnUserMessage,
  mergeTurnHooks,
  outputAttemptRecallOption,
  preparedContextUsageRunnerOptions,
  preparedMessageRunnerOptions,
  preparedTurnTiming,
  productRequestTurn,
  providerHistory,
  reconcileIntent,
  reconcileSteeringOption,
  requestControlledRunOptions,
  toolCallContentOption,
  toRunnerLlmConfig,
  turnYieldRunOptions,
  userTypedTurnField,
  withoutInitialHistoryMessages,
} from './turn-execution-policy.js';
import { validateOptions, validateResolvedInput } from './executor-validation.js';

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
  execute(rawInput: LocalTurnExecutionInput<TAgent>): Promise<AgentHostTurnOutcome> {
    const holder: { input?: LocalTurnExecutionInput<TAgent> } = { input: rawInput };
    return this.executeWithConsumableInput(holder, rawInput.lease);
  }

  private async executeWithConsumableInput(
    holder: { input?: LocalTurnExecutionInput<TAgent> },
    { sessionId, turnId }: Pick<LocalTurnExecutionInput['lease'], 'sessionId' | 'turnId'>,
  ): Promise<AgentHostTurnOutcome> {
    const cleanupHolder: { cleanup?: () => Promise<void> } = {};
    try {
      const admitted = await this.admitAndPrepareTurn(holder, cleanupHolder);
      if ('outcome' in admitted) return admitted.outcome;
      return await this.executePreparedTurn(admitted);
    } catch (error) {
      this.options.skillReceipts?.settlePreloadReceipts(sessionId, turnId, false);
      throw error;
    } finally {
      delete holder.input;
      this.options.activeTurnPrefixes?.unregister(sessionId, turnId);
      await cleanupPluginHookTranscriptBestEffort(cleanupHolder.cleanup);
      this.pluginHooks.coordinator.resumeIdleCountdown(sessionId);
    }
  }

  private async admitAndPrepareTurn(
    holder: { input?: LocalTurnExecutionInput<TAgent> },
    cleanupHolder: { cleanup?: () => Promise<void> },
  ): Promise<
    | { readonly outcome: AgentHostTurnOutcome }
    | {
        readonly input: LocalTurnExecutionInput<TAgent>;
        readonly prepared: PreparedRunnerInput<TContext>;
        readonly runMode: ReturnType<typeof continuationRunMode>;
        readonly eventWriter: LocalTurnEventWriter;
      }
  > {
    const input = holder.input!;
    delete holder.input;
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
    cleanupHolder.cleanup = pluginHookTranscriptCleanup(pluginHookTranscriptWriter);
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
    cleanupHolder.cleanup = undefined;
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
      return { outcome: input.resolveTerminalOutcome() };
    }
    const prepareStartedAtMs = performance.now();
    const prepared = await this.prepareRunnerInput(admission.input, eventWriter);
    logTurnPhase(input.lease.sessionId, input.lease.turnId, 'prepare', prepareStartedAtMs);
    const runMode = continuationRunMode(admission.input);
    return {
      input: withoutInitialHistoryMessages(admission.input),
      prepared,
      runMode,
      eventWriter,
    };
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

  private async executePreparedTurn(admitted: {
    readonly input: LocalTurnExecutionInput<TAgent>;
    readonly prepared: PreparedRunnerInput<TContext>;
    readonly runMode: ReturnType<typeof continuationRunMode>;
    readonly eventWriter: LocalTurnEventWriter;
  }): Promise<AgentHostTurnOutcome> {
    const { input } = admitted;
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
      settled = await this.runPreparedTurn(admitted, outputContract);
    } catch (error) {
      return this.throwWithFileFailure(input, error);
    }
    return this.settleTurn(input, settled);
  }

  private async runPreparedTurn(
    admitted: {
      readonly input: LocalTurnExecutionInput<TAgent>;
      readonly prepared: PreparedRunnerInput<TContext>;
      readonly runMode: ReturnType<typeof continuationRunMode>;
      readonly eventWriter: LocalTurnEventWriter;
    },
    outputContract: TurnOutputContract | undefined,
  ): Promise<SettledRuntimeTurn<TContext>> {
    const { input, prepared, runMode, eventWriter } = admitted;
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
    const savedPtcScripts = prepared.savedPtcScripts;
    const contextTaskReads = createContextTaskReads();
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
        ...reconcileSteeringOption(this.options.reconcileSteering, input.lease, contextTaskReads),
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
    const controlledRunOptions = await this.resolveControlledRunOptions(input);
    try {
      runnerResult = await this.options.runtime.runTurn({
        sessionId: input.lease.sessionId,
        turnId: input.lease.turnId,
        workspaceDir: input.session.workspaceDir,
        ...(evalSessionFields ? { evalSessionFields } : {}),
        systemPrompt: prepared.systemPrompt,
        systemPromptSections: prepared.systemPromptSections,
        promptMetadata: prepared.promptMetadata,
        userMessage: prepared.userMessage,
        replyOrigin: replies?.current,
        ...preparedMessageRunnerOptions(prepared),
        outputRevisionInstruction: input.preparation.outputRevisionInstruction,
        ...runMode,
        ...turnYieldRunOptions(input),
        ...userTypedTurnField(input),
        ...inputReviewRunnerOptions(input, this.options.onInputReviewResolved),
        ...contentReviewOptions(input, this.options),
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
        history: consumePreparedHistory(prepared),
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
            mergeTurnHooks({
              input,
              effectiveTurnTools: prepared.tools,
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
              productOnHistoryChangedHooks: prepared.productHistoryHooks,
              productOnLlmCallPreparedHooks: [
                ...prepared.productPreparedHooks,
              ],
              readTaskOutputTaskIds,
              contextTaskReads,
              savedPtcScripts,
              ptcObserver: prepared.ptcObserver,
              toolsDisabled: this.options.disableTools === true,
              toolSafetyGuard,
              toolPolicyGuard: this.options.toolPolicyGuard,
              finalizeToolResultForHistory: this.options.finalizeToolResultForHistory,
              ptcFactCollector: prepared.ptcFactCollector,
              reportCommittedHistory: (messages) =>
                this.reportUserMessageSubmitted(input, prepared.userMessage, messages),
              toolContentReview: this.options.toolContentReview,
              deferredExecutionReason: this.pluginHooks.deferredExecutionReason,
              logger: this.options.logger,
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
              readTaskIds: contextTaskReads.seenTaskIds(),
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
        ...preparedContextUsageRunnerOptions(prepared),
        ...outputAttemptRecallOption(input, contextTaskReads, readTaskOutputTaskIds, () =>
          this.options.contextWire?.markStale(input.lease.sessionId),
        ),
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
    } finally {
      prepared.closeProductHooks?.();
      preemption?.close();
      await childBash?.close();
      logTurnPhase(input.lease.sessionId, input.lease.turnId, 'runtime', runtimeStartedAtMs);
    }
    return {
      outcome: attachWaitingForUser(
        input.resolveTerminalOutcome(reconcileIntent(runnerResult), runnerResult?.safetyWithdrawal),
        runnerResult?.outcome?.waitingForUser === true,
      ),
      prepared,
      deliveredTaskOutputTaskIds: contextTaskReads.deliveredTaskIds(),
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
        backgroundTaskReadCandidates: settled.deliveredTaskOutputTaskIds,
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
    const contextMode = rootSessionContextMode(input.session);
    const lightweightMode =
      contextMode === 'mini' || contextMode === 'core' || contextMode === 'deep';
    const interactiveSurface = input.request.provenance.sourceContext?.surface === 'interactive';
    const advisorToolActive = Boolean(
      readAdvisorToolBinding(input.preparation.advisor ?? input.preparation.agentConfig.advisor),
    );
    const ptcActive =
      input.preparation.agentConfig.ptc_enabled === true || input.session.toolCallMode === 'ptc';
    const preparedExecution = await this.options.executionPreparation.prepare({
      execution: input,
      eventWriter,
      pluginHookCoordinator: this.pluginHooks.coordinator,
    });
    const readTaskOutputTaskIds = new Set<string>();
    const savedPtcScripts: SavedPtcScriptSink = new Map();
    const strippedInput = withoutInitialHistoryMessages(input);
    const toolResolution = preparedExecution.toolResolution;
    const request = prepareRequestProviderContext({
      session: input.session,
      preparation: strippedInput.preparation,
      assembly: strippedInput.assembly,
      policy: {
        cliProductPolicy: this.options.cliProductPolicy,
        nativeDelete: this.options.nativeDelete,
        prepareBashTools: this.prepareBashTools,
      },
      contextMode: { advisorActive: advisorToolActive, ptcActive, interactiveSurface },
    });
    const { canConsumeNativeTaskOutput } = request;
    // SE-SW-002: every tool effect of the turn runs under the checkpoint
    // policy — abort signal gate always, plus checkpoint barrier when composed.
    const checkpointPolicyOptions = {
      ...(this.options.checkpointBarrier ? { barrier: this.options.checkpointBarrier } : {}),
      signal: input.lease.signal,
      ...(this.options.checkpointAllowAfterUnknownOutcome
        ? { allowAfterUnknownOutcome: true }
        : {}),
    };
    const providerContext = {
      ...request.providerContext,
      tools: withCheckpointPolicy(request.providerContext.tools, checkpointPolicyOptions),
    };
    const ptc = preparePtcExecution(
      request.ptcTools
        ? withCheckpointPolicy(request.ptcTools, checkpointPolicyOptions)
        : undefined,
      this.options,
      strippedInput,
    );
    const isForkChild = isForkedTaskSession(input.session);
    const rawHistory = providerHistory(input);
    const forkBoilerplateInHistory =
      historyContainsForkBoilerplate(rawHistory) ||
      textContainsForkBoilerplate(preparedExecution.promptText ?? input.canonicalUserInput.text);
    const toolContext = {
      ...toolResolution.context,
      ...pluginToolContext(strippedInput, this.pluginHooks.coordinator),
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
      stateLayerApplied,
    } = await resolveTurnPrefix(input, this.options, providerContext, genuineUserQueryText);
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
    observePtcTurnAdmission(input, ptc, ptcObservation, { systemPrompt, tools });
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
              (llm.thinkingLevel ?? undefined) ===
              (pinnedParentPrefix.llm.thinkingLevel ?? undefined),
          },
          '[local-runtime-v2] forked task Turn 1 prefix parity',
        );
      } catch {
        // Diagnostics must not affect the Turn.
      }
    }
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
    // A forked child's first Turn repeats its parent's request: no reminders of its own.
    const prefixFacts = isForkedChildFirstTurn
      ? {
          staticReminderBlocks: [],
          staticPtcReminder: undefined,
          userPromptPrefix: '',
          resumedTaskReminderIds: [],
          pluginAgentsRoster: undefined,
        }
      : resolveTurnUserPrefixFacts(
          input,
          {
            ...preparedExecution,
            reminderBlocks: [
              ...preparedExecution.reminderBlocks,
              ...(staleGoalContractNotice ? [staleGoalContractNotice] : []),
              ...(promptSectionDeltaNotice ? [promptSectionDeltaNotice] : []),
              ...(goalExitNotice ? [goalExitNotice] : []),
            ],
          },
          lightweightMode,
          tools,
        );
    const { staticReminderBlocks, staticPtcReminder, userPromptPrefix, resumedTaskReminderIds } =
      prefixFacts;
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
          },
          contextMode,
          pluginAgentsRoster: prefixFacts.pluginAgentsRoster,
          suppressed: suppressExecutionReminders,
          executionDeadlineAtMs: input.request.executionDeadlineAtMs,
        });
    // Request-only; its initial-phase hook runs after every placing reminder (see
    // ToolSearchContextHooks); the shared-prefix checkpoint repeats it
    // (`projectTurnRequestContext`). Non-full modes: no MCP catalog, no static message.
    // A forked child repeats the parent's static first message while its window lasts.
    const inheritedPrefix = isForkChild
      ? inheritStaticFirstMessageHooks(input.session.parentSessionId, input.lease.sessionId)
      : undefined;
    const toolSearchContext =
      inheritedPrefix ??
      (isForkedChildFirstTurn
        ? undefined
        : buildRequestPrefixHooks({
            sessionId: input.lease.sessionId,
            tools: input.assembly.tools,
            lightweightMode,
            staticPtcReminder,
            staticReminderBlocks,
            logger: this.options.logger,
            canAppend: this.options.canAppendExecutionBudgetReminder,
          }));
    const {
      beforeLlmCallHooks,
      productResponseHooks,
      productHistoryHooks,
      productPreparedHooks,
      closeProductHooks,
    } = await this.resolveBeforeLlmCallHooks(
      strippedInput,
      // Tool Search's iteration hook only rewrites the request and goes first.
      [
        ...(toolSearchContext ? [toolSearchContext.iteration] : []),
        ...(contextMode === 'full' && !isForkedChildFirstTurn
          ? [createSkillCatalogContextHook({ sessionId: strippedInput.lease.sessionId })]
          : []),
        ...reminders.hooks,
      ],
      suppressExecutionReminders,
      {
        lastHook: toolSearchContext?.initial,
        ptcReminderInStaticFirstMessage: staticPtcReminder !== undefined,
        suppressRequestOnlyReminders: isForkedChildFirstTurn || lightweightMode,
        activeTools: tools,
      },
    );
    try {
      validateResolvedInput({
        input: strippedInput,
        llm,
        systemPrompt,
        userMessage,
        tools: toolResolution,
        toolContext,
        beforeLlmCallHooks,
      });
    } catch (error) {
      closeProductHooks?.();
      throw error;
    }
    return {
      llm,
      systemPrompt,
      ...(systemPromptSections ? { systemPromptSections } : {}),
      ...(promptMetadata ? { promptMetadata } : {}),
      userMessage,
      history,
      ...(contextWireProjection ? { contextWire: contextWireProjection } : {}),
      beforeUserMessages: [
        ...reminders.beforeUserMessages,
        // Right before the Turn's first user or event message (spec 9.1).
        ...(input.request.executionMode === 'continuation' ? [] : deltaBlocks),
        ...beforeBatchMessages,
      ],
      continuationMessages: input.request.executionMode === 'continuation' ? deltaBlocks : [],
      tools,
      ...(ptc.ptcTools ? { ptcTools: ptc.ptcTools } : {}),
      toolResolution,
      toolContext,
      beforeLlmCallHooks,
      // The windows and notices the Turn planned take effect once a request is answered.
      afterLlmCallHooks:
        contextMode === 'full'
          ? [
              createToolSearchResponseHook({ sessionId: strippedInput.lease.sessionId }),
              createSkillCatalogResponseHook({ sessionId: strippedInput.lease.sessionId }),
            ]
          : [],
      productResponseHooks,
      productHistoryHooks,
      productPreparedHooks,
      ...(closeProductHooks ? { closeProductHooks } : {}),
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
      savedPtcScripts,
      resumedTaskReminderIds,
      ptcObserver: ptc.context.ptcObserver,
      ptcFactCollector: ptc.ptcFactCollector,
      prepareSteering: preparedExecution.prepareSteering ?? preparePlainSteering,
      stateLayerApplied,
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
    tail: {
      readonly lastHook: PiBeforeLlmCallHook | undefined;
      readonly ptcReminderInStaticFirstMessage: boolean;
      readonly suppressRequestOnlyReminders: boolean;
      readonly activeTools: readonly RuntimeTool[];
    },
  ): Promise<{
    readonly beforeLlmCallHooks: readonly PiBeforeLlmCallHook[];
    readonly productResponseHooks: readonly PiAfterLlmCallHook[];
    readonly productHistoryHooks: readonly PiOnHistoryChangedHook[];
    readonly productPreparedHooks: readonly PiOnLlmCallPreparedHook[];
    readonly closeProductHooks: (() => void) | undefined;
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
    const ptcCompactionReminder = tail.activeTools.some((tool) => tool.def.name === 'run_code')
      ? createPtcTurnCompactionReminder(input, {
          ...this.options,
          reminderInStaticFirstMessage: tail.ptcReminderInStaticFirstMessage,
        })
      : undefined;
    const hasCuScreenshotTool = tail.activeTools.some(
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
      ...(!tail.suppressRequestOnlyReminders &&
      input.assembly.reminders.some(({ reminder }) => reminder.requestOnly)
        ? [
            createRequestOnlyReminderHook(
              renderAgentRuntimeReminders(
                input.assembly.reminders.filter(({ reminder }) => reminder.requestOnly),
              ),
            ),
          ]
        : []),
      ...(tail.lastHook ? [tail.lastHook] : []),
    ];
    return {
      beforeLlmCallHooks,
      productResponseHooks: product.afterLlmCall,
      productHistoryHooks: product.onHistoryChanged,
      productPreparedHooks: product.onLlmCallPrepared,
      closeProductHooks: product.close,
    };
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

function consumePreparedHistory<TContext extends ToolExecutionContext>(
  prepared: PreparedRunnerInput<TContext>,
): PiAgentMessage[] {
  const history = prepared.history;
  prepared.history = [];
  return history;
}

interface PreparedRunnerInput<TContext extends ToolExecutionContext> {
  readonly llm: LLMModelConfig;
  readonly systemPrompt: string;
  readonly systemPromptSections?: Readonly<Record<string, string>>;
  readonly promptMetadata?: Readonly<Record<string, unknown>>;
  readonly userMessage: UserMessageInput;
  history: PiAgentMessage[];
  /** Context-wire projection of this turn; absent keeps the legacy conversion. */
  readonly contextWire?: ContextWireProjection;
  readonly beforeUserMessages: NonNullable<RunTurnInput['beforeUserMessages']>;
  readonly continuationMessages: NonNullable<RunTurnInput['continuationMessages']>;
  readonly tools: readonly RuntimeTool[];
  readonly ptcTools?: readonly RuntimeTool[];
  readonly toolResolution: LocalTurnPermissionResolution<TContext>;
  readonly toolContext: TContext;
  readonly beforeLlmCallHooks: readonly PiBeforeLlmCallHook[];
  readonly afterLlmCallHooks: readonly PiAfterLlmCallHook[];
  /** Run after every other after-LLM hook; see `mergeLlmCallHooks`. */
  readonly productResponseHooks: readonly PiAfterLlmCallHook[];
  readonly productHistoryHooks: readonly PiOnHistoryChangedHook[];
  readonly productPreparedHooks: readonly PiOnLlmCallPreparedHook[];
  readonly closeProductHooks?: () => void;
  readonly caller: RunTurnCaller;
  readonly agentKind?: RunTurnAgentKind;
  readonly wake?: RunTurnWake;
  readonly unexpectedToolCallFallback?: string;
  readonly contextUsagePromptRanges?: readonly LocalContextUsagePromptRange[];
  readonly contextUsageRequiresProviderAnchor?: boolean;
  readonly readTaskOutputTaskIds: Set<string>;
  readonly savedPtcScripts: SavedPtcScriptSink;
  /** Rounds whose resumed-task reminder block reached this Turn's user message. */
  readonly resumedTaskReminderIds: readonly string[];
  /** Present only on PTC Turns; the after-tool hook reports save metrics to it. */
  readonly ptcObserver?: PtcTurnObserver;
  readonly ptcFactCollector: import('@mavis/agent-core/tools').PtcToolFactCollector;
  readonly prepareSteering: (
    input: AgentHostSteeringMessage,
  ) => Promise<PreparedSteeringUserMessage>;
  /** The Turn runs in Bunny's main conversation with its state layer active. */
  readonly stateLayerApplied: boolean;
}

interface SettledRuntimeTurn<TContext extends ToolExecutionContext> {
  readonly outcome: AgentHostTurnOutcome;
  readonly prepared: PreparedRunnerInput<TContext>;
  readonly deliveredTaskOutputTaskIds: ReadonlySet<string>;
  readonly savedPtcScripts: ReadonlyMap<string, AgentHostSavedPtcScript>;
  readonly runnerResult: LocalRuntimeTurnRunnerResult | void;
  readonly promptSuggestion?: PromptSuggestionScope;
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
