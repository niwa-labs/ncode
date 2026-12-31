import {
  Agent,
  runToolCall,
  type AgentEvent,
  type AgentMessage,
  type AgentTool,
  type AgentToolCall,
  type AgentToolCallOutcome,
  type FinishTurn,
  type runAgentLoop,
} from '@earendil-works/pi-agent-core';
import { withNcodeUserAgent } from '@mavis/shared/product-build-identity';
import {
  formatUserAgent,
  getCurrentSystemMessage,
  type AssistantMessage,
  type ToolResultMessage,
  type UserMessage,
} from '@earendil-works/pi-ai';
import { diffSystemPromptSections } from '@earendil-works/pi-coding-agent';
import type { TurnTerminationReason } from '../event-bridge/types.js';
import { ContextWireImageBudgetExceeded, contextWireRequestMessages } from './context-wire.js';
import { projectAgentMessagesForModel } from './outbound-message-normalizer.js';
import { resolveMaxImagesPerRequest } from './request-image-limit.js';
import { createRequestSnapshotBoundary, type RequestSnapshotBoundary } from './request-snapshot.js';
import {
  contentReviewFailureReason,
  failureReason,
  toNonPlatformTurnFailureKind,
} from './terminal.js';
import { stripVideoAudioForModel } from './video-audio-strip.js';
import {
  omitUnsampleableVideosForModel,
  PROVIDER_MAX_VIDEOS_PER_REQUEST,
  PROVIDER_VIDEO_SAMPLE_FPS,
} from './video-sampling-guard.js';
import { newRuntimeTool, registerResolvedAnswersWithoutRunning } from './tools.js';
import type { turnState } from './turn.js';
import type { RunTurnStartMode, UserMessageInput } from './types.js';

type AgentEventSink = (event: AgentEvent) => Promise<void>;

type PiUserMessage = UserMessage &
  Pick<UserMessageInput, 'canonicalTextRange' | 'genuineUserQueryText' | 'hostMetadata'>;

export function toPiUserMessage(input: UserMessageInput): PiUserMessage {
  const message: PiUserMessage = {
    role: 'user',
    content: [{ type: 'text', text: input.text }, ...(input.attachments ?? [])],
    timestamp: input.timestamp ?? Date.now(),
    ...(input.canonicalTextRange
      ? {
          canonicalTextRange: {
            startOffset: input.canonicalTextRange.startOffset,
            endOffset: input.canonicalTextRange.endOffset,
          },
        }
      : {}),
    ...(input.genuineUserQueryText !== undefined
      ? { genuineUserQueryText: input.genuineUserQueryText }
      : {}),
    ...(input.hostMetadata ? { hostMetadata: { ...input.hostMetadata } } : {}),
  };
  return message;
}

export function newAgent(turn: turnState, runLoop?: typeof runAgentLoop): Agent {
  // W04 C-obligation: canonical snapshot at EVERY prepareRequest boundary —
  // first request included — whenever the host wired the W02/W03 bridge.
  // Absent supplier (legacy default) leaves the pin hook unset, so behavior
  // is byte-identical to the pre-bridge path.
  const requestSnapshots: RequestSnapshotBoundary = createRequestSnapshotBoundary({
    sessionId: turn.input.sessionId,
    turnId: turn.input.turnId,
    logger: turn.logger,
    ...(turn.input.prepareRequestSnapshot ? { supplier: turn.input.prepareRequestSnapshot } : {}),
  });
  turn.requestSnapshots = requestSnapshots;
  return new Agent({
    ...(runLoop ? { runLoop } : {}),
    // Product transports own attribution; do not adopt Pi CLI branding.
    identity: { attribution: null, userAgent: { custom: withNcodeUserAgent(formatUserAgent()) } },
    initialState: {
      ...(turn.input.systemPromptSections ? {} : { systemPrompt: turn.input.systemPrompt }),
      model: turn.llm.model,
      thinkingLevel: turn.thinkingLevel,
      tools: turn.tools,
      messages: turn.input.systemPromptSections
        ? turn.initialMessages
        : turn.initialMessages.filter(
            (message) => message.role !== 'system' || message.sections === undefined,
          ),
    },
    convertToLlm: async (messages) => {
      // Ш4 context-wire: the composition-owned memoized pipeline compiles the
      // provider-bound payload. A structured-image budget rejection stops the
      // request. Other projection failures fall back to legacy conversion. Note the
      // request-shaping contract: the projected window replaces the payload
      // derived from `messages`; request-only before-LLM message replacements
      // (context lifecycle) are superseded by the pipeline's own window.
      // The transcript's system messages are NOT part of the window — they
      // carry the system prompt and the tool declarations the provider
      // request is shaped from — so they ride verbatim ahead of the
      // projection (see `contextWireRequestMessages`).
      if (turn.input.contextWire) {
        try {
          const request = turn.input.contextWire.project();
          if (request) {
            turn.logger.info(
              {
                session_id: turn.input.sessionId,
                turn_id: turn.input.turnId,
                provider: turn.llm.model.provider,
                record_count: request.records.length,
                total_bytes: request.totalBytes,
                last_roles: request.records.slice(-6).map((record) => record.role),
                last_tool_results: request.records
                  .slice(-6)
                  .flatMap((record) => (record.toolCallId ? [record.toolCallId] : [])),
              },
              '[pi-turn-runner] context-wire payload projected',
            );
            return contextWireRequestMessages(messages, request, turn.llm.model);
          }
          turn.logger.debug(
            {
              session_id: turn.input.sessionId,
              turn_id: turn.input.turnId,
              provider: turn.llm.model.provider,
            },
            '[pi-turn-runner] context-wire projection unavailable; legacy conversion used',
          );
        } catch (error) {
          if (error instanceof ContextWireImageBudgetExceeded) throw error;
          turn.logger.warn(
            {
              session_id: turn.input.sessionId,
              turn_id: turn.input.turnId,
              provider: turn.llm.model.provider,
              error: error instanceof Error ? error.message : String(error),
            },
            '[pi-turn-runner] context-wire projection failed; legacy conversion used for this request',
          );
        }
      }
      const outbound = projectAgentMessagesForModel(messages, turn.llm.model);
      if (outbound.removedCount > 0) {
        turn.logger.warn(
          {
            session_id: turn.input.sessionId,
            turn_id: turn.input.turnId,
            provider: turn.llm.model.provider,
            removed_count: outbound.removedCount,
          },
          '[pi-turn-runner] removed orphan tool results from provider-bound history',
        );
      }
      const undeterminedImages = Object.entries(outbound.undeterminedImageMimeTypes);
      if (undeterminedImages.length > 0) {
        // Images kept because their size is unreadable. A recurring cluster here
        // is the signal to teach imageDimensions another format. Diagnostic, not
        // an error: nothing is broken, the block is deliberately passed through,
        // and history is re-projected on every request of the session.
        turn.logger.info(
          {
            event: 'outbound_image_size_undetermined',
            session_id: turn.input.sessionId,
            turn_id: turn.input.turnId,
            provider: turn.llm.model.provider,
            undetermined_image_count: undeterminedImages.reduce(
              (total, [, count]) => total + count,
              0,
            ),
            undetermined_image_mime_types: outbound.undeterminedImageMimeTypes,
          },
          '[pi-turn-runner] kept provider-bound images whose dimensions could not be determined',
        );
      }
      if (outbound.omittedImageCount > 0) {
        // History keeps every image; only this request copy drops the oldest
        // ones so it stays within the model's per-request image limit (#425).
        turn.logger.info(
          {
            event: 'outbound_images_limited',
            session_id: turn.input.sessionId,
            turn_id: turn.input.turnId,
            provider: turn.llm.model.provider,
            omitted_image_count: outbound.omittedImageCount,
            max_images_per_request: resolveMaxImagesPerRequest(turn.llm.model),
          },
          '[pi-turn-runner] replaced older provider-bound images with placeholders',
        );
      }
      // Before the audio strip, so a video the provider would reject is not remuxed.
      const sampled = await omitUnsampleableVideosForModel(outbound.messages, turn.llm.model);
      if (sampled.omittedCount > 0) {
        // The provider rejects the whole request for a video that breaks one of
        // its rules (frame sampling, length, aspect ratio, pixel budget), and
        // history replays it into every later request; only this request copy
        // drops it.
        turn.logger.warn(
          {
            event: 'outbound_unsampleable_videos_omitted',
            session_id: turn.input.sessionId,
            turn_id: turn.input.turnId,
            provider: turn.llm.model.provider,
            omitted_video_count: sampled.omittedCount,
            video_rule_violations: sampled.ruleViolations,
            provider_video_sample_fps: PROVIDER_VIDEO_SAMPLE_FPS,
          },
          '[pi-turn-runner] replaced provider-bound videos that break a provider video rule with placeholders',
        );
      }
      if (sampled.brokenCount > 0) {
        // A broken container (no moov, no video track, an index pointing past
        // the frames, no keyframe, not a video at all) fails the provider's
        // probe and the whole request with it.
        turn.logger.warn(
          {
            event: 'outbound_broken_videos_omitted',
            session_id: turn.input.sessionId,
            turn_id: turn.input.turnId,
            provider: turn.llm.model.provider,
            omitted_video_count: sampled.brokenCount,
            video_container_problems: sampled.containerProblems,
          },
          '[pi-turn-runner] replaced provider-bound videos with a broken container with placeholders',
        );
      }
      if (sampled.limitedCount > 0) {
        // History keeps every video; only this request copy drops the oldest
        // ones so it stays within the provider's per-request video limit.
        turn.logger.info(
          {
            event: 'outbound_videos_limited',
            session_id: turn.input.sessionId,
            turn_id: turn.input.turnId,
            provider: turn.llm.model.provider,
            omitted_video_count: sampled.limitedCount,
            max_videos_per_request: PROVIDER_MAX_VIDEOS_PER_REQUEST,
          },
          '[pi-turn-runner] replaced older provider-bound videos with placeholders',
        );
      }
      const stripped = await stripVideoAudioForModel(sampled.messages, turn.llm.model);
      if (stripped.strippedCount > 0 || Object.keys(stripped.keptMimeTypes).length > 0) {
        // The model cannot hear audio, so only this request copy drops the
        // soundtrack; history keeps the original video.
        turn.logger.info(
          {
            event: 'outbound_video_audio_stripped',
            session_id: turn.input.sessionId,
            turn_id: turn.input.turnId,
            provider: turn.llm.model.provider,
            stripped_video_count: stripped.strippedCount,
            kept_video_mime_types: stripped.keptMimeTypes,
          },
          '[pi-turn-runner] removed audio tracks from provider-bound videos',
        );
      }
      return stripped.messages;
    },
    streamFn: turn.streamFn,
    getApiKey: (provider) => (provider === turn.llm.model.provider ? turn.llm.apiKey : undefined),
    toolExecution: 'parallel',
    ...(turn.input.toolConfig.missingToolMessage
      ? { missingToolMessage: turn.input.toolConfig.missingToolMessage }
      : {}),
    ...(turn.input.toolConfig.resolveMissingTool
      ? { resolveMissingTool: (toolCall) => resolveMissingTool(turn, toolCall) }
      : {}),
    sessionId: turn.input.sessionId,
    // W04 §5.1 row 32: shouldStopAfterTurn migrates onto the pin-native
    // finishTurn hook — product `true` → {action:"end"}, `false`/`undefined` →
    // undefined (normal scheduling). NEVER {action:"continue"}: an explicit
    // continuation would add a provider request the old hook never added.
    ...(turn.input.shouldStopAfterTurn
      ? {
          finishTurn: (async (completedTurn: Parameters<FinishTurn>[0], signal?: AbortSignal) =>
            (await turn.input.shouldStopAfterTurn?.(completedTurn)) === true
              ? ({ action: 'end' } as const)
              : undefined) satisfies FinishTurn,
        }
      : {}),
    // W04 §5.1 row 15: post-dequeue steering admission veto (pin seam, vendored).
    ...(turn.input.shouldStopAfterSteering
      ? { shouldStopAfterSteering: turn.input.shouldStopAfterSteering }
      : {}),
    // Reactive subagents §1.7 (wave 3): accepted-owner-input generation probe
    // for the pin's sequential-executor yield seam. Absent hosts keep the
    // batch behavior byte-identical.
    ...(turn.input.ownerInputGeneration
      ? { ownerInputGeneration: turn.input.ownerInputGeneration }
      : {}),
    // W04 §5.1 row 1: opt-in finalization of unexpected provider tool calls.
    ...(turn.input.unexpectedToolCallFallback
      ? { unexpectedToolCallFallback: turn.input.unexpectedToolCallFallback }
      : {}),
    ...(requestSnapshots.prepareRequest ? { prepareRequest: requestSnapshots.prepareRequest } : {}),
    ...(turn.llm.payloadTransform ? { onPayload: turn.llm.payloadTransform } : {}),
    ...(turn.llm.responseObserver ? { onResponse: turn.llm.responseObserver } : {}),
  });
}

/**
 * A direct call the host resolves outside this turn's catalog gets the same Pi wrapper as a
 * catalog tool: the turn's tool context, no PTC parent, no result observer.
 */
function resolveMissingTool(turn: turnState, toolCall: AgentToolCall): AgentTool | undefined {
  const runtimeTool = turn.input.toolConfig.resolveMissingTool?.({
    id: toolCall.id,
    name: toolCall.name,
    arguments: toolCall.arguments,
  });
  if (runtimeTool?.def.name !== toolCall.name) return undefined;
  registerResolvedAnswersWithoutRunning(turn, toolCall.id, runtimeTool);
  turn.metrics?.registerResolvedTool(runtimeTool);
  return newRuntimeTool(
    runtimeTool,
    turn.input.toolConfig.context,
    () => turn.bridge.getActiveAssistantMessageId(),
    undefined,
    (toolCallId, reason) => turn.metrics?.markToolCallRejected(toolCallId, reason),
  );
}

/**
 * Pi ends its loop on a provider error, so a response an afterLlmCall hook
 * recovered from (already removed from the transcript) is repeated here by
 * continuing from the same transcript.
 *
 * 网关 content_error（action=4）打回的回复同样已移出 transcript，这里按同一方式重发：
 * 从同一份 transcript 继续，前面已执行的工具不会重跑；重发参数（引导词、请求头）只交给
 * 这次 continue 的第一次真实请求。
 */
async function repeatRecoveredRequest(
  agent: Agent,
  turn: turnState,
  convergeAtIdle: (() => Promise<void>) | undefined,
): Promise<void> {
  for (;;) {
    const recovery = turn.recovery.pending;
    const regeneration = turn.contentReview.pending;
    if (!recovery && !regeneration) return;
    delete turn.recovery.pending;
    delete turn.contentReview.pending;
    if (turn.input.signal?.aborted) return;
    if (recovery) turn.recovery.active = recovery;
    if (regeneration) turn.contentReview.active = regeneration;
    turn.metrics.forgetLLMFailureObservation();
    await agent.continue();
    await agent.waitForIdle();
    // 没被消费的重发参数（例如这次被 hook 直接作答）作废，不能落到之后的调用上。
    delete turn.contentReview.active;
    await convergeAtIdle?.();
    await agent.waitForIdle();
  }
}

export async function runAgent(
  agent: Agent,
  turn: turnState,
  convergeAtIdle: (() => Promise<void>) | undefined,
  emit: AgentEventSink,
): Promise<TurnTerminationReason | undefined> {
  const startMode = turn.input.startMode ?? 'prompt';
  try {
    if (turn.input.systemPromptSections) {
      const patch = diffSystemPromptSections(
        getCurrentSystemMessage(agent.state.messages)?.sections ?? {},
        { ...turn.input.systemPromptSections },
      );
      if (patch) {
        agent.state.messages = [
          ...agent.state.messages,
          {
            role: 'system',
            content: '',
            sections: patch,
            timestamp: Date.now(),
          },
        ];
        // Persist before the request, including continuation without a new user.
        await turn.history?.flushTail();
      }
    }
    await startAgent(agent, turn, startMode, emit);
    await runContextOverflowRecovery(agent, turn);
    await agent.waitForIdle();
    await repeatRecoveredRequest(agent, turn, convergeAtIdle);
    await runContextOverflowRecovery(agent, turn);
    await convergeAtIdle?.();
    await agent.waitForIdle();
    await repeatRecoveredRequest(agent, turn, convergeAtIdle);
    await runContextOverflowRecovery(agent, turn);
    if (turn.input.signal?.aborted) {
      return { kind: 'aborted' };
    }
    if (turn.contentReview.outcome) {
      // 不走 LLM 错误分类：分类结果的 message 可能取自原始错误，只用网关给的中性文案结束。
      return contentReviewFailureReason(turn.contentReview.message ?? '');
    }
    // A turn-failure hook restored the failure its recovery replaced: the
    // Turn reports that one, not the host error of the repeated call.
    if (turn.recovery.restoredFailure) return turn.recovery.restoredFailure.termination;
    if (agent.state.errorMessage && !turn.requestStoppedBeforeSend) {
      const observation = turn.metrics.getLLMFailureObservation();
      return failureReason(
        agent.state.errorMessage,
        observation?.normalized,
        toNonPlatformTurnFailureKind(observation?.metricKind),
      );
    }
    return undefined;
  } catch (err) {
    if (turn.input.signal?.aborted) {
      return { kind: 'aborted' };
    }
    const runError = err instanceof Error ? err.message : String(err);
    turn.logger.error(
      {
        session_id: turn.input.sessionId,
        turn_id: turn.input.turnId,
        start_mode: startMode,
        error: runError,
      },
      '[pi-turn-runner] agent start threw',
    );
    return failureReason(runError);
  }
}

/**
 * В1 (opus-decisions-20261101) context-overflow recovery at the loop level —
 * the pi `_checkCompaction`/`agent.continue()` shape (agent-session.ts
 * :3037-3107). The transport retry inside `withLLMRetry` re-sends the SAME
 * provider context, so an overflowed request can only be retried where the
 * context is rebuilt: after the run settles with an overflow-failed
 * response, the failed response is rejected out of the transcript (the same
 * surgery the response-control discard path applies) and the host recovery
 * wraps the ONE continuation whose request recompiles the context — the
 * compacted window in wire mode. Absent recovery or a non-overflow failure
 * changes nothing.
 */
const MAX_OVERFLOW_RECOVERY_PASSES = 8;

async function runContextOverflowRecovery(agent: Agent, turn: turnState): Promise<void> {
  const recovery = turn.input.llmRetry?.contextOverflowRecovery;
  if (recovery === undefined || turn.input.signal?.aborted) return;

  for (let pass = 0; pass < MAX_OVERFLOW_RECOVERY_PASSES; pass += 1) {
    if (turn.input.signal?.aborted) return;

    const pendingLength = turn.lengthCompactionRecovery.pending;
    if (pendingLength !== undefined) {
      delete turn.lengthCompactionRecovery.pending;
      turn.logger.info(
        {
          session_id: turn.input.sessionId,
          turn_id: turn.input.turnId,
          reason: pendingLength.reason,
          output_tokens: pendingLength.outputTokens,
          desired_max_output: pendingLength.desiredMaxOutput,
          prompt_tokens: pendingLength.promptTokens,
          context_window: pendingLength.contextWindow,
        },
        '[pi-turn-runner] response truncated below output budget; running compaction recovery',
      );
      turn.metrics.forgetLLMFailureObservation();
      await recovery.recover(
        async () => {
          await agent.continue();
          const retryFailure = agent.state.errorMessage;
          if (retryFailure !== undefined) {
            if (recovery.isOverflowError(retryFailure)) {
              rejectFailedAssistantResponse(agent, turn);
            }
            throw new Error(retryFailure);
          }
        },
        { error: 'context_length_exceeded: truncated response below desired output limit' },
      );
      continue;
    }

    const failure = agent.state.errorMessage;
    if (failure === undefined || !recovery.isOverflowError(failure)) return;
    turn.logger.info(
      {
        session_id: turn.input.sessionId,
        turn_id: turn.input.turnId,
        error: failure,
      },
      '[pi-turn-runner] context overflow failed the request; running progressive compaction recovery',
    );
    rejectFailedAssistantResponse(agent, turn);
    await recovery.recover(
      async () => {
        await agent.continue();
        const retryFailure = agent.state.errorMessage;
        if (retryFailure !== undefined) {
          if (recovery.isOverflowError(retryFailure)) {
            rejectFailedAssistantResponse(agent, turn);
          }
          throw new Error(retryFailure);
        }
      },
      { error: failure },
    );
    if (turn.lengthCompactionRecovery.pending === undefined) return;
  }
}

/**
 * Removes the failed assistant response (the transcript tail) from the agent
 * state and marks it rejected so `transformContext` also strips any
 * loop-context copy before the recovery's continuation request.
 */
function rejectFailedAssistantResponse(agent: Agent, turn: turnState): void {
  const messages = agent.state.messages;
  const last = messages[messages.length - 1];
  if (last === undefined || last.role !== 'assistant') return;
  turn.rejectedAssistantMessages.add(last);
  agent.state.messages = messages.slice(0, -1);
  turn.history?.reconcileRemoval();
}

async function startAgent(
  agent: Agent,
  turn: turnState,
  startMode: RunTurnStartMode,
  emit: AgentEventSink,
): Promise<void> {
  switch (startMode) {
    case 'continue':
      if (!(await appendContinuationMessages(agent, turn, emit))) return;
      return agent.continue();
    case 'resume-tool-calls':
      return resumePendingToolCalls(agent, turn, emit);
    case 'settle-interrupted-tool-calls':
      return settleInterruptedToolCalls(agent, turn, emit);
    default:
      return agent.prompt([
        ...(turn.input.beforeUserMessages ?? []),
        toPiUserMessage(turn.input.userMessage),
      ]);
  }
}

async function appendContinuationMessages(
  agent: Agent,
  turn: turnState,
  emit: AgentEventSink,
): Promise<boolean> {
  const continuationMessages = turn.input.continuationMessages;
  if (!continuationMessages || continuationMessages.length === 0) return true;
  for (const message of continuationMessages) {
    if (turn.input.signal?.aborted) return false;
    agent.state.messages.push(message);
    await emit({ type: 'message_start', message });
    await emit({ type: 'message_end', message });
  }
  return !turn.input.signal?.aborted;
}

/**
 * Runs, in order and with their original ids, the tool calls of the last
 * assistant message that have no result yet, then continues the loop unless a
 * result stops the agent or the Turn is aborted. Each result enters the
 * transcript before its `message_end`, so the Host receives it as a
 * `messageDelta` exactly like a tool batch result.
 */
async function resumePendingToolCalls(
  agent: Agent,
  turn: turnState,
  emit: AgentEventSink,
): Promise<void> {
  if (!(await executePendingToolCallsBatch(agent, turn, emit))) return;
  if (!(await appendContinuationMessages(agent, turn, emit))) return;
  await agent.continue();
}

async function executePendingToolCallsBatch(
  agent: Agent,
  turn: turnState,
  emit: AgentEventSink,
): Promise<boolean> {
  const { assistant, pending, settled } = pendingToolCalls(agent.state.messages);
  const anchor = turn.input.resumeAssistantMessageId;
  if (anchor) {
    turn.bridge.resumeAssistantMessage({ msgId: anchor, assistant, toolResults: settled });
  }
  const tools = toolsForCalls(agent, turn, pending);
  const context = {
    systemPrompt: agent.state.systemPrompt,
    messages: [...agent.state.messages],
    tools,
  };
  const outcomes: AgentToolCallOutcome[] = [];
  const toolResults: ToolResultMessage[] = [];
  turn.activeResumedToolCallIds ??= new Set();
  for (const [toolIndex, toolCall] of pending.entries()) {
    if (turn.input.signal?.aborted) return false;
    await emit({
      type: 'tool_execution_start',
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      args: toolCall.arguments,
    });
    turn.activeResumedToolCallIds.add(toolCall.id);
    let outcome: AgentToolCallOutcome;
    try {
      outcome = await runToolCall(toolCall, {
        tools,
        assistantMessage: assistant,
        context,
        signal: turn.input.signal,
        beforeToolCall: agent.beforeToolCall,
        ...(agent.onToolExecutionStart ? { onToolExecutionStart: agent.onToolExecutionStart } : {}),
        afterToolCall: agent.afterToolCall,
        ...(agent.missingToolMessage ? { missingToolMessage: agent.missingToolMessage } : {}),
        onUpdate: (partialResult) =>
          emit({
            type: 'tool_execution_update',
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            args: toolCall.arguments,
            partialResult,
          }),
      });
    } finally {
      turn.activeResumedToolCallIds.delete(toolCall.id);
    }
    await emit({
      type: 'tool_execution_end',
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      result: outcome.result,
      isError: outcome.isError,
      ...(outcome.durationMs !== undefined ? { durationMs: outcome.durationMs } : {}),
    });
    const message = toolResultMessage(outcome);
    agent.state.messages.push(message);
    await emit({ type: 'message_start', message });
    await emit({ type: 'message_end', message });
    outcomes.push(outcome);
    toolResults.push(message);

    if (outcome.terminateAgent === true) {
      for (const skippedToolCall of pending.slice(toolIndex + 1)) {
        await emit({
          type: 'tool_execution_start',
          toolCallId: skippedToolCall.id,
          toolName: skippedToolCall.name,
          args: skippedToolCall.arguments,
        });
        const skippedOutcome: AgentToolCallOutcome = {
          toolCall: skippedToolCall,
          result: {
            content: [
              {
                type: 'text',
                text: 'Tool execution skipped because the agent was stopped by a hook',
              },
            ],
            details: {},
          },
          isError: true,
        };
        await emit({
          type: 'tool_execution_end',
          toolCallId: skippedToolCall.id,
          toolName: skippedToolCall.name,
          result: skippedOutcome.result,
          isError: true,
        });
        const skippedMessage = toolResultMessage(skippedOutcome);
        agent.state.messages.push(skippedMessage);
        await emit({ type: 'message_start', message: skippedMessage });
        await emit({ type: 'message_end', message: skippedMessage });
        outcomes.push(skippedOutcome);
        toolResults.push(skippedMessage);
      }
      break;
    }
  }
  await emit({ type: 'turn_end', message: assistant, toolResults });
  return !turn.input.signal?.aborted && !stopsAgent(outcomes);
}

const INTERRUPTED_TOOL_CALL_CODE = 'TOOL_CALL_INTERRUPTED_BY_RUN_RESTART';
const INTERRUPTED_TOOL_CALL_MESSAGE =
  'This tool call was interrupted because the run executing it stopped (instance restart or failure). Its result is unknown and it may already have had side effects. Do not replay it automatically; check the current state first when the outcome matters.';

/**
 * Settles the tool calls of the last assistant message that have no result
 * yet: the run executing them stopped, so nobody knows whether they finished.
 * Each gets an error result saying so, with its original id, instead of being
 * dropped or run again; then the loop continues and the model decides.
 */
async function settleInterruptedToolCalls(
  agent: Agent,
  turn: turnState,
  emit: AgentEventSink,
): Promise<void> {
  if (!(await settleInterruptedToolCallsBatch(agent, turn, emit))) return;
  if (!(await appendContinuationMessages(agent, turn, emit))) return;
  await agent.continue();
}

async function settleInterruptedToolCallsBatch(
  agent: Agent,
  turn: turnState,
  emit: AgentEventSink,
): Promise<boolean> {
  const { assistant, pending, settled } = pendingToolCalls(agent.state.messages);
  const anchor = turn.input.resumeAssistantMessageId;
  if (anchor) {
    turn.bridge.resumeAssistantMessage({ msgId: anchor, assistant, toolResults: settled });
  }
  const toolResults: ToolResultMessage[] = [];
  for (const toolCall of pending) {
    if (turn.input.signal?.aborted) return false;
    const result = {
      content: [{ type: 'text' as const, text: INTERRUPTED_TOOL_CALL_MESSAGE }],
      details: { interrupted: { code: INTERRUPTED_TOOL_CALL_CODE, outcome_unknown: true } },
    };
    await emit({
      type: 'tool_execution_end',
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      result,
      isError: true,
    });
    // The recorder listens to the Agent, which never sees events emitted here.
    turn.metrics.recordInterruptedToolCall('run_restart');
    const message: ToolResultMessage = {
      role: 'toolResult',
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      content: result.content,
      details: result.details,
      isError: true,
      timestamp: Date.now(),
    };
    agent.state.messages.push(message);
    await emit({ type: 'message_start', message });
    await emit({ type: 'message_end', message });
    toolResults.push(message);
  }
  await emit({ type: 'turn_end', message: assistant, toolResults });
  return !turn.input.signal?.aborted;
}

function pendingToolCalls(messages: readonly AgentMessage[]): {
  readonly assistant: AssistantMessage;
  readonly pending: readonly AgentToolCall[];
  readonly settled: readonly ToolResultMessage[];
} {
  let index = messages.length - 1;
  while (index >= 0 && messages[index]?.role !== 'assistant') index -= 1;
  const assistant = messages[index];
  if (assistant?.role !== 'assistant') {
    throw new Error('No assistant message to resume tool calls from');
  }
  const settled = messages
    .slice(index + 1)
    .flatMap((message) => (message.role === 'toolResult' ? [message] : []));
  const settledIds = new Set(settled.map((message) => message.toolCallId));
  const pending = assistant.content.filter(
    (part): part is AgentToolCall => part.type === 'toolCall' && !settledIds.has(part.id),
  );
  if (pending.length === 0) {
    throw new Error('The last assistant message has no tool call without a result');
  }
  return { assistant, pending, settled };
}

/** Catalog tools plus the ones the Host resolves for uncataloged calls, as in a tool batch. */
function toolsForCalls(
  agent: Agent,
  turn: turnState,
  calls: readonly AgentToolCall[],
): AgentTool[] {
  const tools = [...agent.state.tools];
  for (const call of calls) {
    if (tools.some((tool) => tool.name === call.name)) continue;
    const tool = resolveMissingTool(turn, call);
    if (tool?.name === call.name) tools.push(tool);
  }
  return tools;
}

function toolResultMessage(outcome: AgentToolCallOutcome): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId: outcome.toolCall.id,
    toolName: outcome.toolCall.name,
    content: outcome.result.content,
    details: outcome.result.details,
    isError: outcome.isError,
    timestamp: Date.now(),
  };
}

/** The rule Pi applies to a tool batch: any hook stop, or every result asks to terminate. */
function stopsAgent(outcomes: readonly AgentToolCallOutcome[]): boolean {
  return (
    outcomes.some((outcome) => outcome.terminateAgent === true) ||
    (outcomes.length > 0 && outcomes.every((outcome) => outcome.result.terminate === true))
  );
}
