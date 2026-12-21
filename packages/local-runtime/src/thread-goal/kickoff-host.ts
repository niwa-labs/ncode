import type { RuntimeConversation } from '@mavis/conversation-contract';
import type { ThreadGoalState } from '@mavis/goal';

import type {
  InternalGoalPromptTurn,
  LocalThreadGoalIntegration,
  LocalThreadGoalIntegrationDeps,
} from './host-integration.js';
import {
  buildThreadGoalContinuationMessage,
  readThreadGoalContinuationOrigin,
  readThreadGoalKickoffOrigin,
  threadGoalBudgetLimitClientRequestId,
  threadGoalKickoffClientRequestId,
} from './kickoff.js';

type InitialContinuationDeps = Pick<
  LocalThreadGoalIntegrationDeps,
  | 'enqueueInitialContinuationTurn'
  | 'hasPendingInitialContinuation'
  | 'cancelInitialContinuation'
  | 'requestQueueDispatch'
>;

type ConversationPort = Pick<RuntimeConversation, 'query' | 'ingress'>;

export interface LocalThreadGoalKickoffQueueDeps {
  conversation?: ConversationPort;
  getIntegration: () => LocalThreadGoalIntegration;
  reportFailure: (sessionId: string, message: string) => void;
  reportRecoveryFailure: (message: string) => void;
}

/** Initial Thread Goal continuation staging owned exclusively by Session V2. */
export class LocalThreadGoalKickoffQueue {
  private recoveryConversation: ConversationPort | undefined;

  constructor(private readonly deps: LocalThreadGoalKickoffQueueDeps) {}

  integrationDeps(): InitialContinuationDeps {
    return {
      enqueueInitialContinuationTurn: async (
        goal,
        message,
        clientRequestId,
        internalPromptRead?: InternalGoalPromptTurn,
      ) => {
        const conversation = this.requireConversation();
        const existing = await conversation.ingress.findQueuedByClientRequestId(
          goal.sessionId,
          clientRequestId,
        );
        if (existing) {
          if (internalPromptRead) {
            this.deps.getIntegration().discardInternalPromptRead(internalPromptRead);
          }
          return;
        }
        let registeredTurnId = internalPromptRead?.requestedTurnId;
        try {
          const accepted = await conversation.ingress.submit({
            sessionId: goal.sessionId,
            source: 'thread-goal',
            allowQueue: true,
            ...(internalPromptRead ? { requestedTurnId: internalPromptRead.requestedTurnId } : {}),
            message: {
              ...message,
              hideUserMessage: true,
              displayContent: goal.objective,
            },
            clientRequestId,
          });
          if (internalPromptRead && accepted.turnId !== internalPromptRead.requestedTurnId) {
            this.deps
              .getIntegration()
              .rebindInternalPromptRead(internalPromptRead, accepted.turnId);
            registeredTurnId = accepted.turnId;
          }
        } catch (error) {
          if (internalPromptRead) {
            this.deps.getIntegration().discardInternalPromptRead({
              ...internalPromptRead,
              requestedTurnId: registeredTurnId ?? internalPromptRead.requestedTurnId,
            });
          }
          throw error;
        }
      },
      hasPendingInitialContinuation: async (sessionId, clientRequestId) =>
        Boolean(
          await this.requireConversation().ingress.findQueuedByClientRequestId(
            sessionId,
            clientRequestId,
          ),
        ),
      cancelInitialContinuation: async (sessionId, clientRequestId) => {
        const conversation = this.requireConversation();
        const staged = await conversation.ingress.findQueuedByClientRequestId(
          sessionId,
          clientRequestId,
        );
        if (staged) await conversation.ingress.cancelQueued(sessionId, staged.itemId);
      },
      requestQueueDispatch: (sessionId) => {
        void this.dispatch(sessionId).catch((err: unknown) => {
          this.deps.reportFailure(
            sessionId,
            `thread_goal_queue_dispatch_failed:${formatUnknownError(err)}`,
          );
        });
      },
    };
  }

  dispatch(sessionId: string): Promise<void> {
    return this.requireConversation().ingress.dispatchQueue(sessionId);
  }

  async recover(conversation?: ConversationPort): Promise<void> {
    const previousConversation = this.recoveryConversation;
    this.recoveryConversation = conversation ?? previousConversation;
    try {
      const integration = this.deps.getIntegration();
      // Before any gated recovery. A verifier only exists inside the process
      // that dispatched it, so a `verification` wait that survived restart is
      // always stale — and nothing downstream would clear it.
      await this.clearStaleVerificationWaits(integration);
      // Active Goals are NEVER silently auto-resumed after a runtime/daemon
      // restart. Atomically pause them with `paused(restarted)`, publish
      // `thread_goal.updated`, and cancel any stale queued kickoff or
      // continuation items belonging to those Goals.
      const pausedOnRestart = await this.pauseActiveGoalsOnRestart(integration);
      const activeConversation = conversation ?? this.deps.conversation;
      if (pausedOnRestart.length > 0) {
        await Promise.all(
          pausedOnRestart.map(async (goal) => {
            if (activeConversation) {
              try {
                await this.cancelStaleGoalQueueItems(activeConversation, goal);
              } catch (error) {
                this.deps.reportFailure(
                  goal.sessionId,
                  `thread_goal_restart_queue_cancel_failed:${formatUnknownError(error)}`,
                );
              }
            }
            integration.publishRestartPausedGoal(goal);
          }),
        );
      }
      const budgetLimitCandidates = await integration.store.listRecoverableBudgetLimitSummaries();
      await Promise.all(
        budgetLimitCandidates.map(async (goal) => {
          try {
            await this.recoverBudgetLimitSummary(conversation ?? this.requireConversation(), goal);
          } catch (error) {
            this.deps.reportFailure(
              goal.sessionId,
              `thread_goal_budget_limit_recovery_failed:${formatUnknownError(error)}`,
            );
          }
        }),
      );
    } catch (error) {
      this.deps.reportRecoveryFailure(formatUnknownError(error));
    } finally {
      this.recoveryConversation = previousConversation;
    }
  }

  async recoverSessionOnAttach(
    sessionId: string,
    beforeMs: number,
    conversation?: ConversationPort,
  ): Promise<ThreadGoalState | undefined> {
    const integration = this.deps.getIntegration();
    let paused: ThreadGoalState | undefined;
    try {
      paused = await integration.pauseActiveGoalOnRestart(sessionId, beforeMs, { publish: false });
    } catch (error) {
      this.deps.reportFailure(
        sessionId,
        `thread_goal_restart_pause_failed:${formatUnknownError(error)}`,
      );
      return undefined;
    }
    if (!paused) return undefined;
    const activeConversation = conversation ?? this.deps.conversation ?? this.recoveryConversation;
    if (activeConversation) {
      try {
        await this.cancelStaleGoalQueueItems(activeConversation, paused, beforeMs);
      } catch (error) {
        this.deps.reportFailure(
          sessionId,
          `thread_goal_restart_queue_cancel_failed:${formatUnknownError(error)}`,
        );
      }
    }
    integration.publishRestartPausedGoal(paused);
    return paused;
  }

  private async pauseActiveGoalsOnRestart(
    integration: LocalThreadGoalIntegration,
  ): Promise<
    Awaited<ReturnType<LocalThreadGoalIntegration['pauseActiveGoalsOnRestart']>>
  > {
    try {
      return await integration.pauseActiveGoalsOnRestart({ publish: false });
    } catch (error) {
      this.deps.reportRecoveryFailure(
        `thread_goal_restart_pause_failed:${formatUnknownError(error)}`,
      );
      return [];
    }
  }

  private async cancelStaleGoalQueueItems(
    conversation: ConversationPort,
    goal: ThreadGoalState,
    beforeMs?: number,
  ): Promise<void> {
    const listQueued = conversation.ingress.listQueued;
    const cancelQueued = conversation.ingress.cancelQueued;
    if (typeof listQueued !== 'function' || typeof cancelQueued !== 'function') return;
    const queued = await listQueued.call(conversation.ingress, goal.sessionId);
    const kickoffClientRequestId = threadGoalKickoffClientRequestId(goal.goalId);
    const legacyCutoffMs = beforeMs ?? goal.updatedAt;
    for (const item of queued) {
      if (item.source !== 'thread-goal') continue;
      const continuationOrigin = readThreadGoalContinuationOrigin(item.message.origin);
      const kickoffOrigin = readThreadGoalKickoffOrigin(item.message.origin);
      let isStale = false;
      if (continuationOrigin?.goalId === goal.goalId) {
        isStale = continuationOrigin.goalUpdatedAt < goal.updatedAt;
      } else if (kickoffOrigin?.goalId === goal.goalId) {
        isStale = kickoffOrigin.goalUpdatedAt < goal.updatedAt;
      } else if (item.clientRequestId === kickoffClientRequestId) {
        isStale = typeof item.createdAt === 'number' && item.createdAt < legacyCutoffMs;
      }
      if (isStale) {
        await cancelQueued.call(conversation.ingress, goal.sessionId, item.itemId);
      }
    }
  }

  /**
   * Cleanup is an independent correction, not a step of kickoff recovery: a
   * failure here must not stop the recovery scans that follow, so it reports
   * and returns instead of propagating.
   */
  private async clearStaleVerificationWaits(
    integration: LocalThreadGoalIntegration,
  ): Promise<void> {
    try {
      await integration.clearStaleVerificationWaits();
    } catch (error) {
      this.deps.reportRecoveryFailure(
        `thread_goal_stale_verification_wait_cleanup_failed:${formatUnknownError(error)}`,
      );
    }
  }

  private async recoverBudgetLimitSummary(
    conversation: ConversationPort,
    goal: Awaited<
      ReturnType<LocalThreadGoalIntegration['store']['listRecoverableBudgetLimitSummaries']>
    >[number],
  ): Promise<void> {
    const integration = this.deps.getIntegration();
    if (goal.status !== 'budget_limited') return;
    if (!(await conversation.query.getSession(goal.sessionId))) return;
    const clientRequestId = threadGoalBudgetLimitClientRequestId(goal);
    if (await conversation.ingress.findQueuedByClientRequestId(goal.sessionId, clientRequestId)) {
      return;
    }
    const prompt = await integration.preparePrompt(goal, 'budget-limit');
    await this.submitRecoveredPrompt(
      conversation,
      goal.sessionId,
      clientRequestId,
      {
        ...buildThreadGoalContinuationMessage(goal, prompt.content, 'budget-limit'),
        hideUserMessage: true,
      },
      prompt.internalPromptRead,
    );
  }

  private async submitRecoveredPrompt(
    conversation: ConversationPort,
    sessionId: string,
    clientRequestId: string,
    message: Parameters<ConversationPort['ingress']['submit']>[0]['message'],
    internalPromptRead?: InternalGoalPromptTurn,
  ): Promise<void> {
    const integration = this.deps.getIntegration();
    try {
      const accepted = await conversation.ingress.submit({
        sessionId,
        source: 'thread-goal',
        allowQueue: true,
        ...(internalPromptRead ? { requestedTurnId: internalPromptRead.requestedTurnId } : {}),
        message,
        clientRequestId,
      });
      if (internalPromptRead && accepted.turnId !== internalPromptRead.requestedTurnId) {
        integration.rebindInternalPromptRead(internalPromptRead, accepted.turnId);
      }
    } catch (error) {
      if (internalPromptRead) integration.discardInternalPromptRead(internalPromptRead);
      throw error;
    }
  }

  private requireConversation(): ConversationPort {
    const conversation = this.recoveryConversation ?? this.deps.conversation;
    if (!conversation) throw new Error('Runtime Conversation is unavailable for Thread Goal');
    return conversation;
  }
}

function formatUnknownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
