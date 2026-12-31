import type { Agent, AgentEvent, AgentMessage } from '@earendil-works/pi-agent-core';
import { isRecoverableLength, type AssistantMessage } from '@earendil-works/pi-ai';
import {
  buildRunningSessionStatusEvent,
  extractAssistantText,
  extractAssistantThinking,
} from '../event-bridge/index.js';
import type { TurnTerminationReason } from '../event-bridge/types.js';
import {
  readAbandonedStreamAttempt,
  settleAbandonedStreamAttempt,
} from '../protocol/stream-reset.js';
import type { PiEventWriter, RuntimeEvent } from './types.js';
import type { turnHistory } from './history.js';
import type { turnState } from './turn.js';
import {
  decideContentReview,
  parseContentReviewError,
  type ContentReviewError,
  type ContentReviewOutcome,
  type ContentReviewRegeneration,
  type ContentReviewRejection,
} from './content-review.js';
import type { PiTurnFailure } from './hooks.js';
import { isLLMRequestStoppedMessage } from './llm-retry.js';
import { llmCallPreemptedNotice } from './llm-preemption.js';
import { immediateSendBatchId } from './outbound-message-normalizer.js';
import { replaceAssistantText } from './replace-text.js';
import { failureReason, toNonPlatformTurnFailureKind } from './terminal.js';

/** Bounds a turn-failure hook that keeps asking to recover. */
const MAX_TURN_FAILURE_RECOVERIES = 4;

/**
 * Output token ceiling below which an empty `stopReason === 'length'` response
 * is treated as output-budget starvation (even if provider prompt usage is
 * absent), matching Pi's `isRecoverableLength` recovery seam.
 */
const STARVED_LENGTH_OUTPUT_CEILING = 4_096;

/**
 * Context-window utilization floor above which a length-truncated assistant
 * response with no visible text and `output < desiredMaxOutput` triggers one
 * bounded compaction-and-retry pass.
 */
const STARVED_LENGTH_CONTEXT_RATIO = 0.7;

export interface eventSub {
  unsubscribe(): void;
  drain(): Promise<void>;
  dispatch(event: AgentEvent): Promise<void>;
  convergeAtIdle(): Promise<void>;
  forcedTermination(): TurnTerminationReason | undefined;
}

export async function emitRunning(turn: turnState): Promise<void> {
  try {
    await flushEvents(turn.writer, [
      buildRunningSessionStatusEvent({
        sessionId: turn.input.sessionId,
        turnId: turn.input.turnId,
        eventId: turn.nextEventId('coding_running_status'),
      }),
    ]);
  } catch (err) {
    turn.metrics.tryRecordTerminalFailure(
      { errorSource: 'event_writer', errorKind: 'delivery' },
      err,
    );
    turn.logger.error(
      {
        sessionId: turn.input.sessionId,
        turnId: turn.input.turnId,
        errorSource: 'event_writer',
        error: err instanceof Error ? err.message : String(err),
      },
      '[pi-turn-runner] running event writer failed',
    );
    throw err;
  }
}

export async function emitTerminal(turn: turnState, reason: TurnTerminationReason): Promise<void> {
  let events: RuntimeEvent[];
  try {
    events = (await turn.bridge.emitTerminal(reason)).events;
  } catch (err) {
    turn.metrics.tryRecordTerminalFailure(
      { errorSource: 'event_bridge', errorKind: 'translation' },
      err,
    );
    turn.logger.error(
      {
        sessionId: turn.input.sessionId,
        turnId: turn.input.turnId,
        secondaryErrorSource: 'event_bridge',
        error: err instanceof Error ? err.message : String(err),
      },
      '[pi-turn-runner] terminal event bridge failed',
    );
    throw err;
  }
  try {
    await flushEvents(turn.writer, events);
  } catch (err) {
    turn.metrics.tryRecordTerminalFailure(
      { errorSource: 'event_writer', errorKind: 'delivery' },
      err,
    );
    turn.logger.error(
      {
        sessionId: turn.input.sessionId,
        turnId: turn.input.turnId,
        secondaryErrorSource: 'event_writer',
        error: err instanceof Error ? err.message : String(err),
      },
      '[pi-turn-runner] terminal event writer failed',
    );
    throw err;
  }
}

export function subscribeEvents(
  agent: Agent,
  turn: turnState,
  history: turnHistory,
  nowMs: () => number,
): eventSub {
  let pendingMessageID: Promise<string> | undefined;
  let queue: Promise<void> = Promise.resolve();
  let forcedTermination: TurnTerminationReason | undefined;
  let continuationsClosed = false;
  let steeringModeBeforeResend: Agent['steeringMode'] | undefined;
  // W04 §5.1 row 32: the stop controller rides the pin-native finishTurn hook
  // (the old shouldStopAfterTurn Agent property does not exist at the pin).
  // Composition order: forced termination or pending recovery wins; otherwise
  // the product hook decides (true → end, false/undefined → normal scheduling).
  const productFinishTurn = agent.finishTurn;
  agent.finishTurn = async (turnContext, signal) => {
    if (
      forcedTermination !== undefined ||
      turn.recovery.pending !== undefined ||
      turn.lengthCompactionRecovery.pending !== undefined
    ) {
      return { action: 'end' as const };
    }
    const decision = await productFinishTurn?.(turnContext, signal);
    return decision ?? undefined;
  };

  /**
   * Asks the turn-failure hooks about a Turn that is about to fail. True when
   * one of them recovers: the response is dropped and the call repeated. Once
   * a history change failed to persist, nothing more of the Turn can be
   * written, so a recovery would end the Turn looking complete with its
   * records missing: only `restore` is honoured then.
   */
  const recoverTurnFailure = async (
    message: AssistantMessage,
    failure: PiTurnFailure,
    termination: TurnTerminationReason,
    errorMessage: string,
  ): Promise<boolean> => {
    const stopped = (): boolean => turn.input.signal?.aborted === true;
    if (turn.hooks.turnFailure.length === 0 || stopped()) return false;
    const requestMessages = turn.recovery.lastRequestPrepared
      ? turn.recovery.lastRequest
      : undefined;
    const recoverable = (): boolean =>
      !history.deliveryFailed() &&
      turn.recovery.turnFailureRecoveries < MAX_TURN_FAILURE_RECOVERIES;
    for (const hook of turn.hooks.turnFailure) {
      let decision: Awaited<ReturnType<typeof hook>>;
      try {
        decision = await hook({
          sessionId: turn.input.sessionId,
          turnId: turn.input.turnId,
          failure,
          message,
          ...(requestMessages ? { requestMessages } : {}),
          signal: turn.input.signal ?? agent.signal,
          recoverable: recoverable(),
        });
      } catch (error) {
        turn.logger.error(
          {
            session_id: turn.input.sessionId,
            turn_id: turn.input.turnId,
            error: error instanceof Error ? error.message : String(error),
          },
          '[pi-turn-runner] turnFailure hook threw; leaving the failure as it is',
        );
        continue;
      }
      if (!decision || decision.type === 'continue') continue;
      if (decision.type === 'restore') {
        const replaced = turn.recovery.replacedFailure;
        if (replaced) {
          turn.recovery.restoredFailure = replaced;
          if (message.stopReason === 'error') message.errorMessage = replaced.errorMessage;
        }
        return false;
      }
      // The hook may have awaited a stop.
      if (stopped() || !recoverable()) return false;
      turn.recovery.turnFailureRecoveries += 1;
      message.content = message.content.filter((block) => block.type !== 'toolCall');
      turn.recovery.pending = {
        reason: decision.reason,
        errorMessage,
        requestMessages: requestMessages ?? [],
        ...(decision.detail !== undefined ? { detail: decision.detail } : {}),
        ...(decision.replay === true && requestMessages ? { replay: true } : {}),
      };
      turn.recovery.replacedFailure = { termination, errorMessage };
      return true;
    }
    return false;
  };

  const applyAfterLlmControl = async (
    event: Extract<AgentEvent, { type: 'message_end' }>,
  ): Promise<{ action: 'emit' } | { action: 'discard'; reason: string }> => {
    if (event.message.role !== 'assistant') {
      return { action: 'emit' };
    }
    if (event.message.stopReason !== 'error') turn.recovery.used = false;
    if (event.message.stopReason !== 'error' && event.message.stopReason !== 'length') {
      turn.lengthCompactionRecovery.attempted = false;
    }
    if (
      turn.input.llmRetry?.contextOverflowRecovery !== undefined &&
      turn.input.signal?.aborted !== true
    ) {
      const starved = evaluateRecoverableStarvedLength(
        event.message,
        turn.llm.model,
        turn.llm.maxTokens,
      );
      if (starved !== undefined) {
        event.message.content = event.message.content.filter((block) => block.type !== 'toolCall');
        if (!turn.lengthCompactionRecovery.attempted) {
          turn.lengthCompactionRecovery.attempted = true;
          turn.lengthCompactionRecovery.pending = {
            reason: 'recoverable_length_compaction',
            ...starved,
          };
          turn.logger.info(
            {
              session_id: turn.input.sessionId,
              turn_id: turn.input.turnId,
              output_tokens: starved.outputTokens,
              desired_max_output: starved.desiredMaxOutput,
              prompt_tokens: starved.promptTokens,
              context_window: starved.contextWindow,
            },
            '[pi-turn-runner] starved length response detected; scheduling compaction recovery',
          );
          return { action: 'discard', reason: 'recoverable_length_compaction' };
        }
        turn.logger.warn(
          {
            session_id: turn.input.sessionId,
            turn_id: turn.input.turnId,
            output_tokens: starved.outputTokens,
            desired_max_output: starved.desiredMaxOutput,
            prompt_tokens: starved.promptTokens,
            context_window: starved.contextWindow,
          },
          '[pi-turn-runner] starved length response persisted after compact-and-retry; failing turn',
        );
        forcedTermination = {
          kind: 'failed',
          message:
            'output_limit_exhausted: truncated response recovery failed after compact-and-retry attempt',
        };
        return isEmptyAssistantResponse(event.message)
          ? { action: 'discard', reason: 'output_limit_exhausted' }
          : { action: 'emit' };
      }
    }
    if (turn.hooks.afterLLM.length === 0 && turn.hooks.turnFailure.length === 0) {
      return { action: 'emit' };
    }
    // A follow-up is sent only once every hook has kept this response: a later
    // retry or failure discards it, and the follow-up would ask about a reply
    // the model never sees again. Every hook that asked for one has already
    // acted on asking, so all their prompts go out together, in hook order.
    const followUpPrompts: string[] = [];
    for (const hook of turn.hooks.afterLLM) {
      let decision: Awaited<ReturnType<typeof hook>>;
      try {
        decision = await hook({
          sessionId: turn.input.sessionId,
          turnId: turn.input.turnId,
          message: event.message,
          // pi 48c8f322 keeps the system prompt as transcript-resident
          // `system` messages; hook-visible messages stay conversation-only
          // (0.79 parity — no `system` role crosses hook boundaries).
          messages: agent.state.messages.filter((message) => message.role !== 'system'),
          signal: turn.input.signal ?? agent.signal,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        turn.logger.error(
          {
            session_id: turn.input.sessionId,
            turn_id: turn.input.turnId,
            error: message,
          },
          '[pi-turn-runner] afterLlmCall hook threw; failing response control closed',
        );
        event.message.content = event.message.content.filter((block) => block.type !== 'toolCall');
        const termination: TurnTerminationReason = {
          kind: 'failed',
          message: `after_llm_call_failed: ${message}`,
        };
        if (
          await recoverTurnFailure(
            event.message,
            { kind: 'hook_error', errorMessage: message },
            termination,
            termination.message,
          )
        ) {
          return { action: 'discard', reason: 'after_llm_call_recovered' };
        }
        forcedTermination = termination;
        return isEmptyAssistantResponse(event.message)
          ? { action: 'discard', reason: 'after_llm_call_failed' }
          : { action: 'emit' };
      }
      if (!decision || decision.type === 'continue') continue;
      if (decision.type === 'replaceText') {
        event.message.content = replaceAssistantText(event.message.content, decision.text);
        continue;
      }
      if (decision.type === 'retry') {
        // Pi selects tool calls from this same final message after listeners
        // settle. Strip rejected tool intent synchronously so retry cannot
        // leak side effects before the recovery request is processed.
        event.message.content = event.message.content.filter((block) => block.type !== 'toolCall');
        agent.followUp({
          role: 'user',
          content: [{ type: 'text', text: decision.prompt }],
          timestamp: Date.now(),
        });
        return { action: 'discard', reason: `retry: ${decision.reason}` };
      }
      if (decision.type === 'followUp') {
        const final =
          event.message.stopReason !== 'error' &&
          !event.message.content.some((block) => block.type === 'toolCall');
        if (final) followUpPrompts.push(decision.prompt);
        continue;
      }
      if (decision.type === 'recover') {
        if (
          event.message.stopReason !== 'error' ||
          turn.recovery.used ||
          turn.input.signal?.aborted === true
        ) {
          continue;
        }
        turn.recovery.used = true;
        turn.recovery.pending = {
          reason: decision.reason,
          errorMessage: event.message.errorMessage ?? '',
          requestMessages: turn.recovery.lastRequest ?? [],
        };
        return { action: 'discard', reason: `recover: ${decision.reason}` };
      }
      // A failed response is rejected as a whole. Never let its still-pending
      // tool intent execute.
      event.message.content = event.message.content.filter((block) => block.type !== 'toolCall');
      const termination: TurnTerminationReason = { kind: 'failed', message: decision.reason };
      if (
        await recoverTurnFailure(
          event.message,
          { kind: 'response_rejected', reason: decision.reason },
          termination,
          decision.reason,
        )
      ) {
        return { action: 'discard', reason: `recovered: ${decision.reason}` };
      }
      forcedTermination = termination;
      return isEmptyAssistantResponse(event.message)
        ? { action: 'discard', reason: `fail: ${decision.reason}` }
        : { action: 'emit' };
    }
    if (event.message.stopReason !== 'error') {
      if (followUpPrompts.length > 0) {
        agent.followUp({
          role: 'user',
          content: followUpPrompts.map((text) => ({ type: 'text' as const, text })),
          timestamp: Date.now(),
        });
      }
      return { action: 'emit' };
    }
    const errorMessage = event.message.errorMessage ?? '';
    const observation = turn.metrics.getLLMFailureObservation();
    const normalized = observation?.normalized;
    const recovered = await recoverTurnFailure(
      event.message,
      { kind: 'provider_error', errorMessage, ...(normalized ? { normalized } : {}) },
      failureReason(
        errorMessage,
        normalized,
        toNonPlatformTurnFailureKind(observation?.metricKind),
      ),
      errorMessage,
    );
    return recovered ? { action: 'discard', reason: 'turn_failure_recovered' } : { action: 'emit' };
  };

  /**
   * 宿主注入的模型输出审核：依次审非空思考与非空正文，任一段不放行即返回对应的 ContentReviewError。
   * 审核回调自身抛错按放行处理（fail-open），不阻塞主对话队列。
   */
  const reviewAssistantOutput = async (
    message: AssistantMessage,
  ): Promise<ContentReviewError | undefined> => {
    const review = turn.contentReview.options?.reviewResponse;
    if (!review) return undefined;
    const signal = turn.input.signal;
    const signalField = signal ? { signal } : {};
    try {
      const thinking = extractAssistantThinking(message);
      if (thinking.trim()) {
        const rejected = await review({ stage: 'thinking', content: thinking, ...signalField });
        if (rejected) return rejected;
      }
      const text = extractAssistantText(message);
      if (text.trim()) {
        return await review({ stage: 'output', content: text, ...signalField });
      }
      return undefined;
    } catch (err) {
      turn.logger.warn(
        {
          session_id: turn.input.sessionId,
          turn_id: turn.input.turnId,
          error: err instanceof Error ? err.message : String(err),
        },
        '[pi-turn-runner] content review callback threw; allowing response',
      );
      return undefined;
    }
  };

  const notifyContentRejected = async (
    error: ContentReviewError,
    rejection: ContentReviewRejection,
  ): Promise<void> => {
    turn.logger.info(
      {
        session_id: turn.input.sessionId,
        turn_id: turn.input.turnId,
        kind: rejection.kind,
        code: error.code,
        action: error.action,
        request_id: error.requestId,
        regenerations: rejection.regenerations,
      },
      '[pi-turn-runner] gateway rejected the model response',
    );
    try {
      await turn.contentReview.options?.onRejected?.(rejection);
    } catch (err) {
      turn.logger.error(
        {
          session_id: turn.input.sessionId,
          turn_id: turn.input.turnId,
          error: err instanceof Error ? err.message : String(err),
        },
        '[pi-turn-runner] content review rejection callback threw; continuing',
      );
    }
  };

  /**
   * 内容审核（网关 content_error 或宿主 reviewResponse）：先于 afterLlmCall hook 处理，不交给 recover。
   * 被打回的这条回复一律丢弃（不发完成事件、不进历史）；action=4 且预算内时登记重发，由 runAgent 从
   * 同一份 transcript 重发，其他结果记为本轮结果。每次都先通知调用方，带上这条消息的 id 供撤回。
   */
  const applyContentReview = async (
    event: Extract<AgentEvent, { type: 'message_end' }>,
  ): Promise<boolean> => {
    const message = event.message;
    if (message.role !== 'assistant') return false;
    const state = turn.contentReview;
    delete state.inFlight;
    // 断流半截输出已触发终止类打回并中止了后续重试时，不再用空中止帧覆盖已有结论。
    if (state.outcome !== undefined) return true;
    await pendingMessageID?.catch(() => undefined);
    let error = parseContentReviewError(message);
    if (!error) {
      error = await reviewAssistantOutput(message);
      if (!error) {
        if (message.stopReason !== 'error' && message.stopReason !== 'aborted') {
          state.regenerations = 0;
        }
        return false;
      }
      // 宿主审核不放行：标记为 error，阻止 agentLoop 执行这条回复携带的 toolCall。
      message.stopReason = 'error';
      message.errorMessage = error.message ?? '';
    }
    const settled = settleContentReviewVerdict(error);
    if (settled.regeneration) state.pending = settled.regeneration;
    await notifyContentRejected(error, settled.rejection);
    return true;
  };

  /**
   * 统一计算一次打回结论并推进本轮 `contentReview` 预算与终态；调用方只决定重发参数的去向
   * （完整回复收尾写 `state.pending`，断流半截续跑写 `state.inFlight`）。
   */
  const settleContentReviewVerdict = (
    error: ContentReviewError,
  ): {
    readonly rejection: ContentReviewRejection;
    readonly regeneration?: ContentReviewRegeneration;
  } => {
    const state = turn.contentReview;
    const regenerations = state.regenerations;
    const kind = decideContentReview(error, {
      regenerations,
      maxRegenerations: state.options?.maxRegenerations ?? 0,
      aborted: turn.input.signal?.aborted === true,
    });
    const assistantMessageId = turn.bridge.getActiveAssistantMessageId();
    const rejection: ContentReviewRejection = {
      kind,
      ...(assistantMessageId ? { assistantMessageId } : {}),
      ...(error.requestId ? { requestId: error.requestId } : {}),
      ...(error.code === undefined ? {} : { code: error.code }),
      ...(error.action === undefined ? {} : { action: error.action }),
      ...(kind === 'replace' && error.suggestion ? { suggestion: error.suggestion } : {}),
      regenerations,
    };
    if (kind === 'regenerate') {
      state.regenerations = regenerations + 1;
      return {
        rejection,
        regeneration: {
          attempt: regenerations + 1,
          ...(error.requestId ? { requestId: error.requestId } : {}),
          guidePrompt: error.guidePrompt ?? state.options?.defaultGuidePrompt ?? '',
        },
      };
    }
    state.regenerations = 0;
    delete state.inFlight;
    state.outcome = rejection as ContentReviewOutcome;
    if (error.message !== undefined) state.message = error.message;
    return { rejection };
  };

  /**
   * A request the host refused to send (its request budget closed while a
   * steering, retry or regeneration path still asked for one) ends the Turn
   * normally: Pi reports it as a run failure, which is dropped here and not
   * shown, and `runAgent` does not treat it as a failure.
   */
  const isRefusedRequestFailure = (message: AgentMessage): boolean => {
    if (
      message.role !== 'assistant' ||
      message.stopReason !== 'error' ||
      !isLLMRequestStoppedMessage(message.errorMessage)
    ) {
      return false;
    }
    turn.requestStoppedBeforeSend = true;
    return true;
  };

  const discardAssistantMessage = async (
    event: Extract<AgentEvent, { type: 'message_end' }>,
    reason: string,
  ): Promise<void> => {
    // Agent.state and Pi's private loop context are distinct arrays containing
    // the same final message object. Remove the public transcript copy now and
    // let transformContext remove the loop-context copy before the next call.
    turn.rejectedAssistantMessages.add(event.message);
    const messages = agent.state.messages;
    const messageIndex = messages.lastIndexOf(event.message);
    if (messageIndex >= 0) {
      agent.state.messages = [
        ...messages.slice(0, messageIndex),
        ...messages.slice(messageIndex + 1),
      ];
      // The removed message never reached onHistory (flushTail below skips
      // discarded message_end events), so the delivery cursor still points
      // past the live tail — reconcile it explicitly to the shrunken
      // transcript so the replacement attempt's messages deliver as a fresh
      // delta instead of being swallowed by a stale length comparison.
      history.reconcileRemoval();
    }
    const discarded = turn.bridge.discardActiveAssistantMessage(reason);
    if (discarded.events.length > 0) {
      await flushEvents(turn.writer, discarded.events);
    }
  };

  /**
   * The preempted response never reached history, so nothing of it is flushed.
   * Its text may already be on screen: the host retracts it by message id.
   */
  const discardPreemptedResponse = async (
    event: Extract<AgentEvent, { type: 'message_end' }>,
  ): Promise<void> => {
    // An id still being allocated would be written back after the discard.
    await pendingMessageID?.catch(() => undefined);
    const messageId = turn.bridge.getActiveAssistantMessageId();
    const delivered = turn.preemption.discarded?.delivered === true;
    delete turn.preemption.discardMessage;
    turn.preemption.resumePending = true;
    await discardAssistantMessage(event, 'preempted');
    turn.logger.info(
      { session_id: turn.input.sessionId, turn_id: turn.input.turnId, message_id: messageId },
      '[pi-turn-runner] discarded preempted LLM response',
    );
    // Retraction removes the whole message, including what the user already read.
    if (!messageId || delivered) return;
    try {
      await turn.input.llmPreemption?.onResponseDiscarded?.(messageId);
    } catch (error) {
      turn.logger.warn(
        {
          session_id: turn.input.sessionId,
          turn_id: turn.input.turnId,
          error: error instanceof Error ? error.message : String(error),
        },
        '[pi-turn-runner] retracting preempted response failed; continuing the resend',
      );
    }
  };

  const cannotContinueAtIdle = (): boolean =>
    forcedTermination !== undefined ||
    turn.recovery.pending !== undefined ||
    turn.lengthCompactionRecovery.pending !== undefined ||
    turn.input.signal?.aborted === true ||
    agent.state.errorMessage !== undefined;

  const failContinuationPoll = (error: unknown): void => {
    const message = formatUnknownError(error);
    forcedTermination = {
      kind: 'failed',
      message: `continuation_poll_failed: ${message}`,
    };
    turn.logger.error(
      {
        session_id: turn.input.sessionId,
        turn_id: turn.input.turnId,
        error: message,
      },
      '[pi-turn-runner] continuation poll threw; failing the turn closed',
    );
  };

  const pollExternalContinuations = async (
    event: Extract<AgentEvent, { type: 'turn_end' }>,
  ): Promise<void> => {
    if (
      cannotContinueAtIdle() ||
      event.message.role !== 'assistant' ||
      event.message.stopReason === 'aborted' ||
      event.message.stopReason === 'error'
    ) {
      return;
    }
    try {
      const hasToolCalls = event.message.content.some((block) => block.type === 'toolCall');
      const resending = turn.preemption.resumePending === true;
      delete turn.preemption.resumePending;
      const discarded = turn.preemption.discarded;
      delete turn.preemption.discarded;
      let closeRefused = false;
      for (;;) {
        // Once the host closed the Turn's work, every poll is an exit.
        const workClosed = (await turn.input.isWorkClosed?.()) === true;
        // A preempted step produced nothing, so it finished no answer: the
        // user steering that caused it must join the resend, not wait for a
        // next Turn. Closed work or a stopping prompt falls through to a close.
        const boundary =
          !workClosed && (resending || hasToolCalls || agent.hasQueuedMessages())
            ? 'mid-turn'
            : 'exit';
        const steering = [
          ...((await turn.input.getSteeringMessages?.(
            workClosed ? { boundary, workClosed } : { boundary, resendBatch: resending },
          )) ?? []),
        ];
        const hasSteeredUserInput = steering.some(
          (msg) => (msg as { role?: string }).role === 'user',
        );
        if (
          resending &&
          boundary === 'mid-turn' &&
          (await turn.input.shouldStopAfterSteering?.()) !== true
        ) {
          try {
            // An older batch can still be waiting in Pi after a tool. The very next
            // request must include it and the trigger in FIFO order.
            const hasBacklog = agent.hasQueuedMessages();
            agent.steerBatch([
              llmCallPreemptedNotice({ timestamp: nowMs(), ...discarded }),
              ...steering,
            ]);
            if (hasBacklog) {
              steeringModeBeforeResend = agent.steeringMode;
              agent.steeringMode = 'all';
            }
            if (hasSteeredUserInput) delete turn.preemption.priorReplyDelivered;
            return;
          } catch (error) {
            // Without the notice the steering still joins the next call, as it always did.
            turn.logger.warn(
              {
                session_id: turn.input.sessionId,
                turn_id: turn.input.turnId,
                error: error instanceof Error ? error.message : String(error),
              },
              '[pi-turn-runner] preempted resend notice failed; queueing steering as usual',
            );
            void Promise.resolve()
              .then(() => turn.input.llmPreemption?.onResendFallback?.())
              .catch(() => undefined);
          }
        }
        enqueueSteering(agent, steering);
        if (hasSteeredUserInput) delete turn.preemption.priorReplyDelivered;
        if (steering.length > 0 || hasToolCalls || agent.hasQueuedMessages()) return;
        if (!turn.input.tryBeginClose) return;
        if (
          await turn.input.tryBeginClose({
            ...lastAssistantMessageContext(event.message),
            ...(workClosed ? { workClosed } : {}),
          })
        ) {
          continuationsClosed = true;
          return;
        }
        if (closeRefused) {
          throw new Error('continuation close was refused without drainable work');
        }
        closeRefused = true;
      }
    } catch (error) {
      failContinuationPoll(error);
    }
  };

  /**
   * A refused request ends the Turn: no further request can carry steering
   * into it. Close once anyway, as a final close the host cannot refuse for
   * pending steering, so user steering this Turn never consumed goes back to
   * the session instead of being dropped when the Turn completes (Goal spec
   * §5.5). Steering that keeps arriving cannot loop: nothing continues.
   */
  const closeAfterRefusedRequest = async (): Promise<void> => {
    if (
      continuationsClosed ||
      !turn.requestStoppedBeforeSend ||
      forcedTermination !== undefined ||
      turn.input.signal?.aborted === true
    ) {
      return;
    }
    continuationsClosed = true;
    await turn.input.tryBeginClose?.({
      ...lastAssistantMessageContext(lastAssistantMessage(agent)),
      workClosed: true,
      final: true,
    });
  };

  const convergeAtIdle = async (): Promise<void> => {
    if (!turn.input.tryBeginClose || continuationsClosed) return;
    try {
      let closeRefused = false;
      while (!continuationsClosed && !cannotContinueAtIdle()) {
        // A Turn whose work is closed only closes here: its pending user
        // steering is handed back to the session by the close (spec: no
        // input lost, none run inside a Turn that can only wrap up). When
        // other steering refuses that close, the poll below stays a
        // work-closed exit so it still leaves user steering to the session.
        const workClosed = (await turn.input.isWorkClosed?.()) === true;
        if (
          workClosed &&
          (await turn.input.tryBeginClose({
            ...lastAssistantMessageContext(lastAssistantMessage(agent)),
            workClosed: true,
          }))
        ) {
          continuationsClosed = true;
          return;
        }
        const boundary = !workClosed && agent.hasQueuedMessages() ? 'mid-turn' : 'exit';
        const steering = [
          ...((await turn.input.getSteeringMessages?.(
            workClosed ? { boundary, workClosed } : { boundary },
          )) ?? []),
        ];
        if (steering.length > 0) {
          enqueueSteering(agent, steering);
          closeRefused = false;
          await agent.continue();
          continue;
        }
        if (
          await turn.input.tryBeginClose({
            ...lastAssistantMessageContext(lastAssistantMessage(agent)),
            ...(workClosed ? { workClosed } : {}),
          })
        ) {
          continuationsClosed = true;
          return;
        }
        if (closeRefused) {
          throw new Error('continuation close was refused without drainable work');
        }
        closeRefused = true;
      }
      await closeAfterRefusedRequest();
    } catch (error) {
      failContinuationPoll(error);
    }
  };

  const allocateAssistantId = async (): Promise<void> => {
    // The bridge may ask for the assistant message id before it can emit
    // assistant deltas. Hold later events on the same allocation promise so
    // deltas never race ahead of their message anchor.
    const allocPromise = turn.allocator
      .allocateAssistantMessageId(turn.input.sessionId, turn.input.turnId)
      .then((id) => {
        turn.bridge.setActiveAssistantMessageId(id);
        return id;
      })
      .catch((err) => {
        turn.metrics.recordDegradation('message_identity', 'identity', err);
        const message = err instanceof Error ? err.message : String(err);
        turn.logger.error(
          { session_id: turn.input.sessionId, turn_id: turn.input.turnId, error: message },
          '[pi-turn-runner] assistant message id allocation failed',
        );
        turn.bridge.setActiveAssistantMessageId('');
        throw err;
      });
    pendingMessageID = allocPromise;
    await allocPromise;
  };

  /**
   * 断流续跑（LLM_PARTIAL_STREAM_RESET）即将把半截输出固化为独立消息前，先过宿主输出审核：
   * 放行则照常固化保留；不放行则不生成半截完成消息、通知调用方按当前消息 id 撤掉已流出的片段，
   * 若判终止（Block / 耗尽）则记录本轮结果并结束，若判重发（Guide）则重置 bridge 分配新消息 id 供续跑继续。
   */
  const withdrawRejectedAbandonedAttempt = async (
    abandoned: AssistantMessage,
  ): Promise<boolean> => {
    const state = turn.contentReview;
    if (!state.options?.reviewResponse) return false;
    await pendingMessageID?.catch(() => undefined);
    const error = await reviewAssistantOutput(abandoned);
    if (!error) return false;
    const settled = settleContentReviewVerdict(error);
    if (!settled.regeneration) {
      turn.bridge.discardActiveAssistantMessage();
      await notifyContentRejected(error, settled.rejection);
      return true;
    }
    state.inFlight?.(settled.regeneration);
    await notifyContentRejected(error, settled.rejection);
    turn.bridge.resetWithdrawnStreamAttempt();
    await allocateAssistantId();
    return true;
  };

  const writeAgentEvent = async (event: AgentEvent, observedAtMs: number): Promise<void> => {
    // Read before the bridge closes the message: a message without tool calls
    // drops its id as soon as its completed frame is built.
    const endedAssistantId =
      event.type === 'message_end' &&
      event.message.role === 'assistant' &&
      event.message.stopReason !== 'aborted'
        ? turn.bridge.getActiveAssistantMessageId()
        : undefined;
    let out: Awaited<ReturnType<typeof turn.bridge.processEvent>>;
    try {
      out = await turn.bridge.processEvent(event, observedAtMs);
    } catch (err) {
      turn.metrics.recordDegradation('event_bridge', 'translation', err);
      throw err;
    }
    if (endedAssistantId && event.type === 'message_end') {
      turn.assistantMessageIds.set(event.message, endedAssistantId);
    }
    if (out.requestAssistantMessageId) {
      await allocateAssistantId();
    } else if (pendingMessageID) {
      await pendingMessageID;
    }
    if (out.events.length > 0) {
      try {
        await flushEvents(turn.writer, out.events);
      } catch (err) {
        turn.metrics.recordDegradation('event_writer', 'delivery', err);
        throw err;
      }
    }
  };

  const onAgentEvent = async (event: AgentEvent, observedAtMs: number): Promise<void> => {
    try {
      await handleAgentEvent(event, observedAtMs);
    } finally {
      if (event.type === 'message_update') {
        settleAbandonedStreamAttempt(event.assistantMessageEvent);
      }
    }
  };

  const handleAgentEvent = async (event: AgentEvent, observedAtMs: number): Promise<void> => {
    if (
      event.type === 'message_start' ||
      event.type === 'message_end' ||
      event.type === 'turn_end'
    ) {
      turn.logger.info(
        {
          session_id: turn.input.sessionId,
          turn_id: turn.input.turnId,
          event_type: event.type,
          role: event.message.role,
          ...(event.message.role === 'assistant' ? { stop_reason: event.message.stopReason } : {}),
        },
        '[pi-turn-runner] agent boundary',
      );
    }
    // Pi drains steering between turn_end and the next turn_start.
    if (steeringModeBeforeResend && (event.type === 'turn_start' || event.type === 'agent_end')) {
      agent.steeringMode = steeringModeBeforeResend;
      steeringModeBeforeResend = undefined;
    }
    // A yielded run writes nothing more: the resuming run re-emits what it
    // owns. History still flows so the host fence keeps settled tool results.
    if (turn.input.isYieldStopped?.() === true) {
      if (event.type === 'message_end' || event.type === 'tool_execution_end') {
        await history.flushTail();
      }
      return;
    }
    let discardMessage = false;
    if (
      event.type === 'tool_execution_start' &&
      !(event as { parentToolCallId?: string }).parentToolCallId &&
      turn.input.llmPreemption?.deliversOnToolStart?.(event.toolName, event.args) === true
    ) {
      turn.preemption.deliveredInCall = true;
      turn.preemption.priorReplyDelivered = true;
    }
    try {
      const abandoned =
        event.type === 'message_update'
          ? readAbandonedStreamAttempt(event.assistantMessageEvent)
          : undefined;
      if (abandoned && (await withdrawRejectedAbandonedAttempt(abandoned))) {
        return;
      }
      if (event.type === 'message_end' && event.message === turn.preemption.discardMessage) {
        discardMessage = true;
        await discardPreemptedResponse(event);
      } else if (event.type === 'message_end') {
        let discardReason: string | undefined;
        if (await applyContentReview(event)) {
          discardReason = 'content_review';
        } else if (isRefusedRequestFailure(event.message)) {
          discardReason = 'request_refused';
        } else {
          const control = await applyAfterLlmControl(event);
          if (control.action === 'discard') discardReason = control.reason;
        }
        discardMessage = discardReason !== undefined;
        if (discardReason !== undefined) await discardAssistantMessage(event, discardReason);
      }
      if (!discardMessage) {
        if (
          event.type === 'message_end' &&
          event.message.role === 'assistant' &&
          event.message.stopReason !== 'aborted' &&
          event.message.stopReason !== 'error' &&
          event.message.content.some(
            (block) => block.type === 'text' && block.text.trim().length > 0,
          )
        ) {
          turn.preemption.priorReplyDelivered = true;
        }
        await writeAgentEvent(event, observedAtMs);
      }
    } catch (err) {
      turn.logger.error(
        {
          session_id: turn.input.sessionId,
          turn_id: turn.input.turnId,
          event_type: event.type,
          error: err instanceof Error ? err.message : String(err),
        },
        '[pi-turn-runner] event handler threw',
      );
    }

    if ((!discardMessage && event.type === 'message_end') || event.type === 'tool_execution_end') {
      await history.flushTail();
    }
    // A preempted step did no work, so step-end hooks have nothing to observe.
    if (
      event.type === 'turn_end' &&
      turn.hooks.onStepEnd.length > 0 &&
      turn.preemption.resumePending !== true &&
      turn.lengthCompactionRecovery.pending === undefined
    ) {
      const blockedToolCalls = turn.blockedToolCalls;
      turn.blockedToolCalls = [];
      // Step-end hooks may enqueue follow-up messages into the same Agent.
      // Pi polls those follow-ups after this listener settles, so await the
      // hooks here but keep hook failures isolated to this event branch.
      // (Pi's `turn_end` fires per-step in our vocabulary — see design §11.)
      const signal = turn.input.signal ?? new AbortController().signal;
      for (const hook of turn.hooks.onStepEnd) {
        try {
          await hook({
            agent,
            message: event.message,
            toolResults: event.toolResults,
            signal,
            blockedToolCalls,
          });
        } catch (hookErr) {
          turn.metrics.recordDegradation('turn_end_hook', 'hook_error', hookErr);
          turn.logger.error(
            {
              session_id: turn.input.sessionId,
              turn_id: turn.input.turnId,
              error: hookErr instanceof Error ? hookErr.message : String(hookErr),
            },
            '[pi-turn-runner] onStepEnd hook threw; ignoring so agent loop continues',
          );
        }
      }
    }
    if (event.type === 'turn_end') await pollExternalContinuations(event);
  };

  const dispatch = (event: AgentEvent): Promise<void> => {
    // Capture before queueing or awaiting response hooks so decode timing only
    // spans model events, not caller-side control or delivery work.
    const observedAtMs = nowMs();
    // Serialize caller-side work even when Pi emits events from parallel
    // tool completions. History delivery failures reject the current Pi
    // listener; the resolved queue link still lets Pi's failure events drain.
    const queued = queue.then(() => onAgentEvent(event, observedAtMs));
    queue = queued.catch(() => undefined);
    return queued;
  };

  turn.dispatchEvent = dispatch;
  const unsubscribe = agent.subscribe(dispatch);

  return {
    unsubscribe,
    drain: () => queue,
    dispatch,
    convergeAtIdle,
    forcedTermination: () => forcedTermination,
  };
}

function enqueueSteering(agent: Agent, messages: AgentMessage[]): void {
  if (messages.some((message) => immediateSendBatchId(message) !== undefined)) {
    agent.steerBatch(messages);
  } else {
    messages.forEach((message) => agent.steer(message));
  }
}

function lastAssistantMessage(agent: Agent): AssistantMessage | undefined {
  return [...agent.state.messages]
    .reverse()
    .find((message): message is AssistantMessage => message.role === 'assistant');
}

function lastAssistantMessageContext(message: AssistantMessage | undefined): {
  readonly lastAssistantMessage?: string;
} {
  if (!message) return {};
  const text = message.content
    .filter(
      (block): block is Extract<(typeof message.content)[number], { type: 'text' }> =>
        block.type === 'text',
    )
    .map((block) => block.text)
    .join('')
    .trim();
  return text ? { lastAssistantMessage: text } : {};
}

function formatUnknownError(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return 'unknown continuation error';
  }
}

function isEmptyAssistantResponse(message: AssistantMessage): boolean {
  const hasVisibleText = message.content.some(
    (block) => block.type === 'text' && block.text.trim().length > 0,
  );
  const hasToolCall = message.content.some((block) => block.type === 'toolCall');
  return !hasVisibleText && !hasToolCall;
}

function evaluateRecoverableStarvedLength(
  message: AssistantMessage,
  model: turnState['llm']['model'],
  configuredMaxTokens: number | undefined,
):
  | {
      readonly outputTokens: number;
      readonly desiredMaxOutput: number;
      readonly promptTokens: number;
      readonly contextWindow: number;
    }
  | undefined {
  if (message.stopReason !== 'length') return undefined;
  const hasVisibleText = message.content.some(
    (block) => block.type === 'text' && block.text.trim().length > 0,
  );
  if (hasVisibleText) return undefined;
  const desiredMaxOutput =
    typeof configuredMaxTokens === 'number' &&
    Number.isFinite(configuredMaxTokens) &&
    configuredMaxTokens > 0
      ? configuredMaxTokens
      : typeof model.maxTokens === 'number' &&
          Number.isFinite(model.maxTokens) &&
          model.maxTokens > 0
        ? model.maxTokens
        : 0;
  if (!isRecoverableLength(message, desiredMaxOutput)) return undefined;
  const outputTokens =
    typeof message.usage?.output === 'number' && Number.isFinite(message.usage.output)
      ? message.usage.output
      : 0;
  const promptTokens =
    (typeof message.usage?.input === 'number' && Number.isFinite(message.usage.input)
      ? message.usage.input
      : 0) +
    (typeof message.usage?.cacheRead === 'number' && Number.isFinite(message.usage.cacheRead)
      ? message.usage.cacheRead
      : 0) +
    (typeof message.usage?.cacheWrite === 'number' && Number.isFinite(message.usage.cacheWrite)
      ? message.usage.cacheWrite
      : 0);
  const contextWindow =
    typeof model.contextWindow === 'number' &&
    Number.isFinite(model.contextWindow) &&
    model.contextWindow > 0
      ? model.contextWindow
      : 0;
  const starvedOutput = outputTokens < Math.min(desiredMaxOutput, STARVED_LENGTH_OUTPUT_CEILING);
  const highContextPressure =
    contextWindow > 0 && promptTokens >= contextWindow * STARVED_LENGTH_CONTEXT_RATIO;
  if (!starvedOutput && !highContextPressure) return undefined;
  return { outputTokens, desiredMaxOutput, promptTokens, contextWindow };
}

export async function flushEvents(
  eventWriter: PiEventWriter,
  events: ReadonlyArray<RuntimeEvent>,
): Promise<void> {
  if (events.length === 0) return;
  if (typeof eventWriter.appendEvents === 'function') {
    await eventWriter.appendEvents([...events]);
    return;
  }
  for (const event of events) {
    await eventWriter.pushRuntime(event);
  }
}
