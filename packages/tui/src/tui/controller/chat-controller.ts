import type { TuiSession } from '../../runtime/port.js';
import type { TuiMessage, TuiStreamEvent } from '../../runtime/stream-events.js';
import { TuiRunCoordinator } from '../../application/run-coordinator.js';
import { executeTuiInteractiveTurn } from '../../application/interactive-turn-delivery.js';
import {
  extractAccountHoldEndAt,
  formatAccountHoldNotice,
  isAccountOnHoldFailure,
} from '../../account/matrix-account-client.js';
import { requireTuiInteractiveAgentAccess } from '../../application/login-gate.js';
import {
  formatTuiSubmission,
  toTuiTranscriptAttachments,
} from '../features/composer/attachments.js';
import type { TranscriptStore } from '../transcript/store.js';
import type { TranscriptAttachment, TranscriptUserPresentation } from '../transcript/model.js';
import type { TuiTodoItem } from '../todo/model.js';
import { MINIMAX_CODE_DEFAULT_AGENT_NAME } from '../../product-context.js';
import { TuiTurnProjection } from './projection/turn-projection.js';
import type { OptimisticUserCommitMode } from './projection/turn-projection.js';
import { TuiStatusMetricsFlow, withKnownTokenPlan } from './projection/status-metrics-flow.js';
import { TuiTurnOutputRate } from './projection/turn-output-rate.js';
import {
  cloneAccountStatus,
  createTuiActiveTurn,
  createTuiTurnId,
  latestHistoryMessageId,
  numericTuiRunErrorCode,
  resolveCurrentSession,
  resolveTuiSessionFromState,
  requiresQueueFallback,
  requireRuntimeMethod,
  sortSessions,
  upsertSession,
  type TuiActiveTurn,
  type TuiChatRuntimeLike,
  type TuiSubmitStatus,
} from './chat-controller-support.js';
import { resolveTuiRuntimeFailure } from './runtime/runtime-error-presentation.js';
import {
  isTuiStreamFailureRetryable,
  resolveTuiSessionFailureState,
} from './chat-controller-failure.js';
import { toErrorMessage } from './support.js';
import {
  reconcileContextSnapshots,
  stripContextStructurer,
} from '../../runtime/projections/context-snapshot.js';
import { formatTuiActionFailure } from '../../user-facing-failure.js';
import type {
  CreateTuiChatControllerOptions,
  TuiChatSnapshot,
  TuiSettledTurn,
  TuiSubmitOptions,
} from './chat-controller-types.js';
import { abortTuiChatTurn } from './run/chat-turn-abort.js';
import { TuiRuntimeTurnSettlement } from './run/runtime-turn-settlement.js';
import { createTuiSettledTurn } from './run/turn-settlement.js';
import { TuiTurnStartLedger } from './run/turn-start-ledger.js';

export type { TuiSubmitStatus } from './chat-controller-support.js';
export type {
  CreateTuiChatControllerOptions,
  TuiChatSnapshot,
  TuiChatStatus,
  TuiSettledTurn,
  TuiSubmitOptions,
} from './chat-controller-types.js';

const VISIBLE_HISTORY_PAGE_LIMIT = 80;
const MAX_VISIBLE_HISTORY_REFRESH_PAGES = 10;

export class TuiChatController {
  private readonly runtime: TuiChatRuntimeLike;
  private readonly transcript: TranscriptStore;
  private readonly workspaceDir: string;
  private readonly version: string;
  private readonly defaultAgentName: string;
  private readonly createTurnId: () => string;
  private readonly runCoordinator: TuiRunCoordinator;
  private readonly retirementWarningTimeoutMs: number;
  private readonly now: () => number;
  private readonly onChange?: (snapshot: TuiChatSnapshot) => void;
  private readonly onTurnAccepted?: (turnId: string) => void;
  private readonly onUserSubmissionProjected?: () => void;
  private readonly writeAutomationResult?: CreateTuiChatControllerOptions['writeAutomationResult'];
  private readonly turnProjection: TuiTurnProjection;
  private readonly statusMetrics: TuiStatusMetricsFlow;
  private readonly outputRate: TuiTurnOutputRate;
  /** Survives projection switches so a re-adopted live Turn keeps its original start. */
  private readonly turnStarts = new TuiTurnStartLedger();
  readonly runtimeTurnSettlement: TuiRuntimeTurnSettlement;
  private state: TuiChatSnapshot = { status: 'idle', sessions: [] };
  private activeTurn?: TuiActiveTurn;
  private sessionCreation?: Promise<TuiSession>;
  private sessionCreationSequence = 0;
  private sessionCatalogRefreshSequence = 0;
  private sessionProjectionSequence = 0;
  private historyRefreshSequence?: number;
  private durableMessageAnchor?: string;
  private historyMessageIds: string[] = [];
  private pendingHistoryRefresh = false;
  private readonly idleWaiters = new Set<() => void>();
  private notificationBatchDepth = 0;
  private notificationPending = false;
  private latestTodos: readonly TuiTodoItem[] = [];
  private syncingFromLiveContextRewrite = false;
  private readonly thinkerEnabled: boolean;

  constructor(private readonly options: CreateTuiChatControllerOptions) {
    this.runtime = options.runtime;
    this.transcript = options.transcript;
    this.workspaceDir = options.workspaceDir;
    this.version = options.version ?? 'development';
    this.defaultAgentName = options.defaultAgentName ?? MINIMAX_CODE_DEFAULT_AGENT_NAME;
    this.thinkerEnabled = options.thinkerEnabled === true;
    this.createTurnId = options.createTurnId ?? createTuiTurnId;
    this.runCoordinator = options.runCoordinator ?? new TuiRunCoordinator(options.runtime);
    this.retirementWarningTimeoutMs = options.retirementWarningTimeoutMs ?? 5_000;
    this.now = options.now ?? Date.now;
    this.outputRate = new TuiTurnOutputRate();
    this.onChange = options.onChange;
    this.onTurnAccepted = options.onTurnAccepted;
    this.onUserSubmissionProjected = options.onUserSubmissionProjected;
    this.writeAutomationResult = options.writeAutomationResult
      ? async (result) => {
          await options.writeAutomationResult?.(result);
          options.onAutomationResultPublished?.(result);
        }
      : undefined;
    this.turnProjection = new TuiTurnProjection({
      transcript: this.transcript,
      now: this.now,
      onChange: () => this.notify(),
      onTodoChange: (items) => {
        this.latestTodos = items;
        options.onTodoChange?.(items);
      },
      thinkerEnabled: this.thinkerEnabled,
      readLiveAdvisorContext: () => {
        const advisor = options.readSelectedAdvisor?.();
        const modelId = advisor?.enabled ? advisor.modelId?.trim() || undefined : undefined;
        const usedTokens = this.state.contextSnapshot?.contextUsage?.usedTokens;
        const hasTokens = typeof usedTokens === 'number' && Number.isFinite(usedTokens) && usedTokens > 0;
        if (!modelId && !hasTokens) return undefined;
        return {
          ...(modelId ? { modelId } : {}),
          ...(hasTokens ? { usedTokens } : {}),
        };
      },
      ...(this.thinkerEnabled
        ? {
            onContextRewrite: (rw) => this.applyLiveContextRewrite(rw),
            onContextStructurerActivity: (phase) =>
              this.updateState({ contextStructurerActivity: phase }),
          }
        : {}),
    });
    this.runtimeTurnSettlement = new TuiRuntimeTurnSettlement({
      turnProjection: this.turnProjection,
      outputRate: this.outputRate,
      transcript: this.transcript,
      currentSessionId: () => this.state.session?.sessionId,
      updateState: (patch) => this.updateState(patch),
      writeAutomationResult: this.writeAutomationResult,
      runtime: this.runtime,
      currentAgentName: () => this.state.session?.agentName ?? this.defaultAgentName,
      refreshActiveDelegatedAgentCount: options.refreshActiveDelegatedAgentCount,
    });
    this.statusMetrics = new TuiStatusMetricsFlow({
      runtime: this.runtime,
      currentSessionId: () => this.state.session?.sessionId,
      currentAccount: () => this.state.account,
      apply: (patch) => this.updateState(patch),
    });
  }

  currentTodos(): readonly TuiTodoItem[] {
    return this.latestTodos;
  }

  snapshot(): TuiChatSnapshot {
    return {
      ...this.state,
      sessions: this.state.sessions.map((session) => ({ ...session })),
      session: this.state.session ? { ...this.state.session } : undefined,
      account: cloneAccountStatus(this.state.account),
      sessionUsage: this.state.sessionUsage ? { ...this.state.sessionUsage } : undefined,
      lastSettledTurn: this.state.lastSettledTurn ? { ...this.state.lastSettledTurn } : undefined,
    };
  }
  async initialize(): Promise<void> {
    this.updateState({
      status: 'starting',
      error: undefined,
      lastSettledTurn: undefined,
      sessionUsage: undefined,
      contextSnapshot: undefined,
    });
    const [sessionsResult] = await Promise.allSettled([
      this.runtime.listSessions?.(this.defaultAgentName),
      this.statusMetrics.refreshAccount(),
    ]);
    const sessions =
      sessionsResult.status === 'fulfilled' && sessionsResult.value
        ? sortSessions(sessionsResult.value)
        : [];
    const errors = [sessionsResult].flatMap((result) =>
      result.status === 'rejected'
        ? [
            formatTuiActionFailure(result.reason, {
              summary: "Couldn't load sessions.",
              nextStep: 'Retry.',
            }),
          ]
        : [],
    );
    this.updateState({
      status: errors.length > 0 && sessions.length === 0 ? 'error' : 'idle',
      sessions,
      error: errors.length > 0 ? errors.join('\n') : undefined,
    });
  }

  async refreshSessionList(): Promise<void> {
    const listSessions = requireRuntimeMethod(this.runtime, 'listSessions');
    const refreshSequence = ++this.sessionCatalogRefreshSequence;
    const sessions = sortSessions(await listSessions(this.defaultAgentName));
    if (refreshSequence !== this.sessionCatalogRefreshSequence) return;
    const session = resolveCurrentSession(sessions, this.state.session);
    const failureState = resolveTuiSessionFailureState(session);
    this.updateState({
      status: this.activeTurn ? this.state.status : failureState.status,
      sessions,
      session,
      error: this.activeTurn ? this.state.error : failureState.error,
      errorRetryable: this.activeTurn ? this.state.errorRetryable : failureState.errorRetryable,
    });
  }

  whenIdle(): Promise<void> {
    if (!this.activeTurn && !this.runCoordinator.retiringTurnId()) return Promise.resolve();
    return new Promise<void>((resolve) => this.idleWaiters.add(resolve));
  }

  async loadSessionProjection(sessionId: string): Promise<void> {
    this.detachActiveTurnForSessionSwitch();
    this.invalidateSessionCatalogRefresh();
    this.invalidateSessionCreation();
    const getSession = requireRuntimeMethod(this.runtime, 'getSession');
    const getMessages = requireRuntimeMethod(this.runtime, 'getMessages');
    const projectionSequence = ++this.sessionProjectionSequence;
    this.updateState({
      status: 'starting',
      error: undefined,
      lastSettledTurn: undefined,
      sessionUsage: undefined,
      contextSnapshot: undefined,
    });
    try {
      const [storedSession, messages] = await Promise.all([
        getSession(sessionId),
        getMessages(sessionId),
      ]);
      if (projectionSequence !== this.sessionProjectionSequence) return;
      const session = storedSession.archived
        ? await this.setSessionArchived(storedSession.sessionId, false)
        : storedSession;
      if (projectionSequence !== this.sessionProjectionSequence) return;
      this.turnProjection.clearTodos();
      this.transcript.clear();
      this.turnProjection.hydrateHistory(messages);
      this.durableMessageAnchor = latestHistoryMessageId(messages);
      this.historyMessageIds = messages.flatMap((message) => (message.id ? [message.id] : []));
      if (projectionSequence !== this.sessionProjectionSequence) return;
      this.updateState({
        ...resolveTuiSessionFailureState(session),
        session,
        sessions: upsertSession(this.state.sessions, session),
      });
      void this.statusMetrics.refresh(session.sessionId);
    } catch (error) {
      if (projectionSequence !== this.sessionProjectionSequence) return;
      this.updateState({
        status: 'error',
        error: formatTuiActionFailure(error, {
          summary: "Couldn't open this session.",
          nextStep: 'Retry.',
          preservation: 'Its saved messages are unchanged.',
        }),
      });
      throw error;
    }
  }

  async refreshCurrentSessionHistory(): Promise<void> {
    this.assertNoActiveTurn('refreshing session history');
    this.invalidateSessionCatalogRefresh();
    const current = this.requireCurrentSession();
    const projectionSequence = ++this.sessionProjectionSequence;
    this.historyRefreshSequence = projectionSequence;
    this.updateState({ status: 'starting', error: undefined });
    try {
      const [session, messages] = await Promise.all([
        this.runtime.getSession?.(current.sessionId) ?? current,
        this.readVisibleSessionHistory(current.sessionId, projectionSequence),
      ]);
      if (projectionSequence !== this.sessionProjectionSequence) return;
      this.turnProjection.clearTodos();
      this.transcript.replaceDurableProjection(() => this.turnProjection.hydrateHistory(messages));
      this.durableMessageAnchor = latestHistoryMessageId(messages);
      this.historyMessageIds = messages.flatMap((message) => (message.id ? [message.id] : []));
      if (projectionSequence !== this.sessionProjectionSequence) return;
      this.updateState({
        ...resolveTuiSessionFailureState(session),
        session,
        sessions: upsertSession(this.state.sessions, session),
      });
      void this.statusMetrics.refresh(session.sessionId);
    } catch (error) {
      if (projectionSequence !== this.sessionProjectionSequence) return;
      this.updateState({
        status: 'error',
        error: formatTuiActionFailure(error, {
          summary: "Couldn't refresh this session.",
          nextStep: 'Reopen it to retry.',
        }),
      });
      throw error;
    } finally {
      if (this.historyRefreshSequence === projectionSequence)
        this.historyRefreshSequence = undefined;
    }
  }

  waitForCurrentSession(): Promise<TuiSession> {
    if (this.state.session) return Promise.resolve(this.state.session);
    if (this.activeTurn || this.sessionCreation) return this.ensureSession();
    return Promise.reject(new Error('No active session.'));
  }

  private async readVisibleSessionHistory(
    sessionId: string,
    projectionSequence: number,
  ): Promise<TuiMessage[]> {
    if (!this.runtime.listMessagePage) {
      return requireRuntimeMethod(this.runtime, 'getMessages')(sessionId, 0);
    }
    const trackedAnchorIds = [
      ...this.historyMessageIds,
      ...this.transcript
        .snapshot()
        .flatMap((cell) => (cell.sourceMessageId ? [cell.sourceMessageId] : [])),
    ];
    const visibleMessageIds = new Set(trackedAnchorIds);
    // Nothing in the current projection anchors an older history window: fetch
    // only the latest page instead of scanning backward through the whole session.
    if (visibleMessageIds.size === 0) {
      const page = await this.runtime.listMessagePage(sessionId, {
        limit: VISIBLE_HISTORY_PAGE_LIMIT,
        before: undefined,
      });
      if (projectionSequence !== this.sessionProjectionSequence) return [];
      return page.messages;
    }

    const startId = trackedAnchorIds[0];
    const historyAnchorIds = new Set(this.historyMessageIds);
    const pages: TuiMessage[][] = [];
    const seenCursors = new Set<string>();
    let before: string | undefined;
    let sawSurvivingAnchor = false;
    let sawSurvivingHistoryAnchor = false;
    for (let pageCount = 0; pageCount < MAX_VISIBLE_HISTORY_REFRESH_PAGES; pageCount += 1) {
      const page = await this.runtime.listMessagePage(sessionId, {
        limit: VISIBLE_HISTORY_PAGE_LIMIT,
        before,
      });
      if (projectionSequence !== this.sessionProjectionSequence) return [];
      const startIndex = startId
        ? page.messages.findIndex((message) => message.id === startId)
        : -1;
      pages.push(startIndex >= 0 ? page.messages.slice(startIndex) : page.messages);
      if (startIndex >= 0) return pages.reverse().flat();

      const firstSurvivingOnPage = page.messages.findIndex((message) =>
        Boolean(message.id && visibleMessageIds.has(message.id)),
      );
      const firstSurvivingHistoryOnPage = page.messages.findIndex((message) =>
        Boolean(message.id && historyAnchorIds.has(message.id)),
      );
      if (firstSurvivingOnPage >= 0) sawSurvivingAnchor = true;
      if (firstSurvivingHistoryOnPage >= 0) sawSurvivingHistoryAnchor = true;

      // Once we have passed into messages older than a surviving tracked anchor
      // without finding `startId`, the oldest anchor disappeared (e.g. after
      // rewind or pruning). Stop scanning instead of reading the full session.
      const oldestAnchorDisappeared =
        (firstSurvivingHistoryOnPage > 0 &&
          !page.messages
            .slice(0, firstSurvivingHistoryOnPage)
            .some((message) => Boolean(message.id && visibleMessageIds.has(message.id)))) ||
        (sawSurvivingHistoryAnchor && firstSurvivingOnPage < 0) ||
        (historyAnchorIds.size === 0 && sawSurvivingAnchor && firstSurvivingOnPage < 0);

      if (
        !page.hasMore ||
        oldestAnchorDisappeared ||
        pageCount + 1 >= MAX_VISIBLE_HISTORY_REFRESH_PAGES
      ) {
        const latestPage = pages[0] ?? [];
        const messages = pages.reverse().flat();
        const firstVisible = messages.findIndex(
          (message) => message.id && visibleMessageIds.has(message.id),
        );
        // A removed anchor must not expand the next refresh to the entire session.
        return firstVisible >= 0 ? messages.slice(firstVisible) : latestPage;
      }
      if (!page.nextCursor || seenCursors.has(page.nextCursor)) {
        throw new Error('Runtime returned an incomplete history page. Retry synchronization.');
      }
      seenCursors.add(page.nextCursor);
      before = page.nextCursor;
    }
    return pages[0] ?? [];
  }

  private invalidatePendingHistoryRefresh(): void {
    if (this.historyRefreshSequence !== this.sessionProjectionSequence) return;
    this.historyRefreshSequence = undefined;
    this.sessionProjectionSequence += 1;
    if (this.activeTurn) this.pendingHistoryRefresh = true;
    else if (this.state.status === 'starting') this.updateState({ status: 'idle' });
  }

  async renameCurrentSession(title: string): Promise<TuiSession> {
    const session = this.requireCurrentSession();
    return this.renameSession(session.sessionId, title);
  }

  async renameSession(sessionId: string, title: string): Promise<TuiSession> {
    this.assertNoActiveTurn('renaming a session');
    this.invalidateSessionCatalogRefresh();
    const nextTitle = title.trim();
    if (!nextTitle) throw new Error('Session title cannot be empty.');
    const existing = await this.resolveSession(sessionId);
    const renameSession = requireRuntimeMethod(this.runtime, 'renameSession');
    const renamed = {
      ...existing,
      ...(await renameSession(sessionId, nextTitle)),
      title: nextTitle,
    };
    this.updateState({
      session: this.state.session?.sessionId === sessionId ? renamed : this.state.session,
      sessions: renamed.archived
        ? this.state.sessions.filter((session) => session.sessionId !== sessionId)
        : upsertSession(this.state.sessions, renamed),
      error: undefined,
    });
    return renamed;
  }

  async archiveCurrentSession(): Promise<void> {
    const session = this.requireCurrentSession();
    await this.setSessionArchived(session.sessionId, true);
  }

  async setSessionArchived(sessionId: string, archived: boolean): Promise<TuiSession> {
    this.assertNoActiveTurn(archived ? 'archiving a session' : 'restoring a session');
    this.invalidateSessionCatalogRefresh();
    const existing = await this.resolveSession(sessionId);
    const archiveSession = requireRuntimeMethod(this.runtime, 'archiveSession');
    await archiveSession(sessionId, archived);
    const session = archived
      ? { ...existing, archived: true }
      : { ...(await this.resolveSession(sessionId, true)), archived: false };
    const isCurrent = this.state.session?.sessionId === sessionId;
    if (archived && isCurrent) {
      this.turnProjection.clearTodos();
      this.transcript.clear();
      this.durableMessageAnchor = undefined;
      this.historyMessageIds = [];
    }
    this.updateState({
      status: 'idle',
      session: archived && isCurrent ? undefined : this.state.session,
      sessions: archived
        ? this.state.sessions.filter((item) => item.sessionId !== sessionId)
        : upsertSession(this.state.sessions, session),
      error: undefined,
      ...(archived && isCurrent ? { lastSettledTurn: undefined } : {}),
    });
    return session;
  }

  async submit(rawContent: string, options: TuiSubmitOptions = {}): Promise<TuiSubmitStatus> {
    const content = rawContent.trim();
    const displayContent = options.displayContent?.trim() ?? content;
    const attachments = options.attachments ?? [];
    const isRetryContinuation = options.clientIntent === 'retry-continuation';
    if (!content && attachments.length === 0 && !isRetryContinuation) return 'ignored';
    if (this.activeTurn || this.runCoordinator.activeTurnId()) {
      throw new Error('A turn is already running in this or another Session.');
    }
    if (this.runCoordinator.retiringTurnId()) {
      throw new Error('The previous run is still stopping.');
    }
    const turnId = this.createTurnId();
    const activeTurn = createTuiActiveTurn(turnId);
    let admittedSessionId: string | undefined;
    let resolvedSessionId: string | undefined;
    let recoveringPausedQueue = false;
    const onQueuePaused = options.onQueuePaused;
    this.activeTurn = activeTurn;
    this.invalidatePendingHistoryRefresh();
    const optimisticCell = options.optimisticRequestId
      ? this.transcript.get(`optimistic:user:${options.optimisticRequestId}`)
      : undefined;
    if (options.optimisticRequestId) {
      this.turnProjection.removeOptimisticUserMessage(options.optimisticRequestId);
    }
    const timestamp = optimisticCell?.createdAtMs ?? this.now();
    this.turnStarts.record(turnId, timestamp);
    this.outputRate.beginTurn(turnId);
    if (!isRetryContinuation) {
      this.transcript.upsert({
        id: `user:${turnId}`,
        kind: 'user',
        status: 'pending',
        content: formatTuiSubmission(displayContent, attachments),
        ...(attachments.length > 0 ? { attachments: toTuiTranscriptAttachments(attachments) } : {}),
        turnId,
        createdAtMs: timestamp,
        updatedAtMs: timestamp,
      });
    }
    // The user turn is already visible while the asynchronous login preflight runs.
    this.turnProjection.removePreviousTerminalDuration(turnId);
    this.updateState({
      activeTurnId: turnId,
      unadmittedTurnId: turnId,
      lastSettledTurn: undefined,
      outputTokensPerSecond: undefined,
      outputTokensPerSecondEstimated: undefined,
      error: undefined,
      errorRetryable: undefined,
    });
    if (!optimisticCell && !isRetryContinuation) this.onUserSubmissionProjected?.();
    // Before the first await: the turn id is final, so the caller can retain
    // the original submission snapshot for this turn.
    if (!isRetryContinuation) options.onTurnStarted?.(turnId);

    try {
      await this.requireLoginForAgentAction();
    } catch (error) {
      this.turnProjection.removeTurn(turnId);
      activeTurn.sessionDeliveryAbort.abort();
      if (this.activeTurn === activeTurn) {
        this.activeTurn = undefined;
        this.turnProjection.clearTurn(turnId);
        this.updateState({
          status: 'idle',
          activeTurnId: undefined,
          cancelling: false,
          error: undefined,
        });
      }
      this.resolveIdleWaiters();
      throw error;
    }

    try {
      if (this.activeTurn !== activeTurn || activeTurn.cancelling) return 'cancelled';
      this.turnProjection.beginTurn(turnId, timestamp);
      const session = this.ensureSession(options.onSessionResolved).then(async (resolved) => {
        resolvedSessionId = resolved.sessionId;
        await options.beforeTurnAdmission?.(resolved.sessionId);
        if (this.activeTurn === activeTurn && this.runCoordinator.activeTurnId() === turnId) {
          this.updateState({
            status: 'running',
            session: resolved,
            activeTurnId: turnId,
            error: undefined,
          });
        }
        return resolved;
      });
      const result = await executeTuiInteractiveTurn({
        request: {
          turnId,
          session,
          content,
          ...(options.displayContent !== undefined ? { displayContent } : {}),
          workspace: this.workspaceDir,
          version: this.version,
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(options.clientIntent ? { clientIntent: options.clientIntent } : {}),
          ...(options.reviewRequest ? { reviewRequest: options.reviewRequest } : {}),
          ...(onQueuePaused
            ? {
                onQueuePaused: (sessionId, signal) => {
                  recoveringPausedQueue = true;
                  return onQueuePaused(sessionId, signal);
                },
              }
            : {}),
          ...(this.writeAutomationResult ? { policy: { requireAnswer: true } } : {}),
        },
        coordinator: this.runCoordinator,
        isActive: () => this.activeTurn === activeTurn && !activeTurn.cancelling,
        onSessionEvent: (event) => {
          const failure = this.applyRuntimeTurnEvent(turnId, event);
          if (failure) {
            if (isAccountOnHoldFailure(failure)) {
              this.reportAccountHoldFromFailure(failure);
            }
            this.failTurnState(failure, isTuiStreamFailureRetryable(event), turnId);
          }
        },
        onRunAccepted: () => {
          activeTurn.runtimeAccepted = true;
          admittedSessionId = resolvedSessionId;
          if (this.state.unadmittedTurnId === turnId) {
            this.updateState({ unadmittedTurnId: undefined });
          }
          if (resolvedSessionId) options.onRuntimeAccepted?.(resolvedSessionId);
          this.onTurnAccepted?.(turnId);
        },
        ...(this.writeAutomationResult
          ? {
              onResult: async (execResult) => {
                if (
                  activeTurn.deliveryRetired ||
                  activeTurn.retracted ||
                  (execResult.status === 'blocked' &&
                    execResult.error?.code === 'QUESTIONNAIRE_REQUIRED') ||
                  execResult.error?.code === 'PAUSED_QUEUE_SEND_CANCELLED' ||
                  (!recoveringPausedQueue && requiresQueueFallback(execResult.error?.code))
                ) {
                  return;
                }
                await this.writeAutomationResult?.(execResult);
              },
            }
          : {}),
      });

      if (activeTurn.retracted) {
        this.turnProjection.removeTurn(turnId);
        if (this.activeTurn === activeTurn) {
          this.updateState({
            status: 'idle',
            activeTurnId: undefined,
            cancelling: false,
            error: undefined,
          });
        }
        return 'retracted';
      }

      if (result.status === 'cancelled') {
        if (this.activeTurn !== activeTurn) return 'cancelled';
        this.turnProjection.markTurn(turnId, 'cancelled');
        if (result.outcome.status === 'cancelled') {
          this.turnProjection.recordTerminalDuration(
            turnId,
            'cancelled',
            result.outcome.durationMs,
          );
        }
        if (this.activeTurn === activeTurn) {
          this.settleTurnState(turnId, 'cancelled');
        }
        return 'cancelled';
      }
      if (result.status === 'succeeded') {
        if (this.activeTurn !== activeTurn) return 'succeeded';
        this.turnProjection.markTurn(turnId, 'succeeded');
        if (result.outcome.status === 'succeeded') {
          this.turnProjection.recordTerminalDuration(
            turnId,
            'succeeded',
            result.outcome.durationMs,
            this.outputRate.current(),
            this.outputRate.currentEstimated(),
          );
        }
        if (this.activeTurn === activeTurn) {
          this.settleTurnState(turnId, 'succeeded');
        }
        return 'succeeded';
      }
      if (result.status === 'awaiting-user-continuation') {
        if (this.activeTurn !== activeTurn) return 'blocked';
        this.turnProjection.markTurn(turnId, 'blocked');
        if (this.activeTurn === activeTurn) {
          // Waiting is not a canonical terminal. Keep automation in run/ask/plan
          // until the user's answer starts the continuation Turn.
          this.updateState({
            status: 'idle',
            activeTurnId: undefined,
            cancelling: false,
            error: undefined,
            lastSettledTurn: undefined,
          });
        }
        return 'blocked';
      }
      if (result.outcome.error?.code === 'PAUSED_QUEUE_SEND_CANCELLED') {
        this.turnProjection.removeTurn(turnId);
        if (this.activeTurn === activeTurn)
          this.updateState({
            status: 'idle',
            activeTurnId: undefined,
            cancelling: false,
            error: undefined,
          });
        return 'draft-kept';
      }
      if (!recoveringPausedQueue && requiresQueueFallback(result.outcome.error?.code)) {
        if (this.activeTurn !== activeTurn) return 'queue-required';
        this.turnProjection.removeTurn(turnId);
        if (this.activeTurn === activeTurn) {
          this.updateState({
            status: 'idle',
            activeTurnId: undefined,
            cancelling: false,
            error: undefined,
          });
        }
        return 'queue-required';
      }
      if (this.activeTurn === activeTurn) {
        const numericCode = numericTuiRunErrorCode(result.outcome.error?.code);
        if (
          isAccountOnHoldFailure(result.error, numericCode) ||
          isAccountOnHoldFailure(result.outcome.error, numericCode)
        ) {
          this.reportAccountHoldFromFailure(result.outcome.error ?? result.error);
        }
        const failure = resolveTuiRuntimeFailure(
          result.error ?? 'Run failed.',
          numericCode,
          { retryable: result.outcome.error?.retryable },
        );
        this.failTurn(turnId, failure.content, failure.retryable);
      }
      return 'failed';
    } catch (error) {
      if (this.activeTurn === activeTurn) {
        const failure = resolveTuiRuntimeFailure(toErrorMessage(error));
        this.failTurn(turnId, failure.content, failure.retryable);
      }
      return 'failed';
    } finally {
      activeTurn.sessionDeliveryAbort.abort();
      if (this.activeTurn === activeTurn) {
        const sessionId = this.state.session?.sessionId;
        const refreshHistory = Boolean(sessionId && this.pendingHistoryRefresh);
        const metadataSessionId =
          admittedSessionId ?? (options.clientIntent ? resolvedSessionId : undefined);
        if (!refreshHistory && metadataSessionId) {
          await this.refreshSessionMetadata(metadataSessionId).catch(() => undefined);
        }
        if (this.activeTurn === activeTurn) {
          this.activeTurn = undefined;
          this.turnProjection.clearTurn(turnId);
          if (sessionId && refreshHistory) {
            this.pendingHistoryRefresh = false;
            await this.refreshCurrentSessionHistory().catch(() => undefined);
          }
          if (sessionId) void this.statusMetrics.refresh(sessionId);
        }
      }
      this.resolveIdleWaiters();
    }
  }

  async refreshSessionMetadata(sessionId: string): Promise<void> {
    const getSession = this.runtime.getSession?.bind(this.runtime);
    if (!getSession || this.state.session?.sessionId !== sessionId) return;
    const session = await getSession(sessionId);
    if (this.state.session?.sessionId !== sessionId) return;
    this.updateState({
      session,
      sessions: upsertSession(this.state.sessions, session),
    });
  }

  /** `retractedRuntimeTurnId`: a withdrawn Runtime-owned Turn whose live cells are dropped. */
  async reconcileOwnerHistory(
    retractActiveTurn = false,
    retractedRuntimeTurnId?: string,
  ): Promise<boolean> {
    if (retractActiveTurn && this.activeTurn) {
      this.activeTurn.retracted = true;
      this.pendingHistoryRefresh = true;
      this.turnProjection.removeTurn(this.activeTurn.id);
      return false;
    }
    if (this.activeTurn) {
      this.pendingHistoryRefresh = true;
      return false;
    }
    if (retractActiveTurn && retractedRuntimeTurnId) {
      this.turnProjection.removeTurn(retractedRuntimeTurnId);
    }
    await this.refreshCurrentSessionHistory();
    return true;
  }

  async abort(): Promise<boolean> {
    return abortTuiChatTurn({
      activeTurn: this.activeTurn,
      coordinator: this.runCoordinator,
      resultDeliveryEnabled: Boolean(this.writeAutomationResult),
      retirementWarningTimeoutMs: this.retirementWarningTimeoutMs,
      invalidateSessionCreation: () => this.invalidateSessionCreation(),
      markCancelled: (turnId) => this.turnProjection.markTurn(turnId, 'cancelled'),
      settledTurn: (turnId, status) =>
        createTuiSettledTurn(this.state.session?.sessionId, turnId, status),
      isCurrent: (turn) => this.activeTurn === turn,
      clearCurrent: (turn) => {
        this.activeTurn = undefined;
        this.turnProjection.clearTurn(turn.id);
      },
      apply: (patch) => this.updateState(patch),
      currentRetiringTurnId: () => this.state.retiringTurnId,
      resolveIdleWaiters: () => this.resolveIdleWaiters(),
    });
  }

  hasInProcessRun(): boolean {
    return Boolean(this.activeTurn || this.runCoordinator.activeTurnId());
  }

  getTerminalDurationId(): string | undefined {
    // Older notes can stay in history once settled output follows them (#426);
    // the terminal duration is the most recent one.
    const cells = this.transcript.snapshot();
    for (let index = cells.length - 1; index >= 0; index -= 1) {
      if (cells[index]?.kind === 'turn-duration') return cells[index]?.id;
    }
    return undefined;
  }

  dismissTerminalDuration(id: string | undefined): void {
    if (!id || this.transcript.get(id)?.kind !== 'turn-duration') return;
    if (this.transcript.remove(id)) this.notify();
  }

  /** Records an observed Turn start; returns the earliest start known for that Turn. */
  recordTurnStart(turnId: string, timestampMs: number): number {
    return this.turnStarts.record(turnId, timestampMs);
  }

  /** Earliest observed start of a Turn, independent of the currently loaded projection. */
  turnStartedAtMs(turnId: string): number | undefined {
    return this.turnStarts.get(turnId);
  }

  beginRuntimeTurn(turnId: string, timestamp: number): void {
    this.invalidatePendingHistoryRefresh();
    this.outputRate.beginTurn(turnId);
    this.turnProjection.beginTurn(turnId, timestamp);
    if (
      this.state.lastSettledTurn ||
      this.state.outputTokensPerSecond !== undefined ||
      this.state.outputTokensPerSecondEstimated !== undefined
    ) {
      this.updateState({
        lastSettledTurn: undefined,
        outputTokensPerSecond: undefined,
        outputTokensPerSecondEstimated: undefined,
      });
    }
  }

  projectOptimisticUserMessage(
    requestId: string,
    content: string,
    timestamp: number,
    attachments: readonly TranscriptAttachment[] = [],
    userPresentation?: TranscriptUserPresentation,
  ): void {
    if (userPresentation !== 'pending-steer') {
      this.turnProjection.removePreviousTerminalDuration();
    }
    this.turnProjection.projectOptimisticUserMessage(
      requestId,
      content,
      timestamp,
      attachments,
      userPresentation,
    );
    this.onUserSubmissionProjected?.();
  }

  removeOptimisticUserMessage(requestId: string): void {
    this.turnProjection.removeOptimisticUserMessage(requestId);
  }

  acceptOptimisticUserMessage(
    requestId: string,
    turnId: string,
    timestamp: number,
    commitMode: OptimisticUserCommitMode = 'immediate',
  ): void {
    this.turnProjection.acceptOptimisticUserMessage(requestId, turnId, timestamp, commitMode);
  }

  applyRuntimeTurnEvent(turnId: string, event: TuiStreamEvent): string | undefined {
    return this.batchNotifications(() => {
      if (event.type === 'message' && event.message.id)
        this.durableMessageAnchor = event.message.id;
      const outputTokensPerSecond = this.outputRate.apply(turnId, event);
      const outputTokensPerSecondEstimated = this.outputRate.currentEstimated();
      if (
        !Object.is(outputTokensPerSecond, this.state.outputTokensPerSecond) ||
        !Object.is(outputTokensPerSecondEstimated, this.state.outputTokensPerSecondEstimated)
      ) {
        this.updateState({ outputTokensPerSecond, outputTokensPerSecondEstimated });
      }
      return this.turnProjection.applyStreamEvent(turnId, event);
    });
  }

  resetActiveTurnOutputRate(): void {
    if (!this.activeTurn && !this.state.activeTurnId) return;
    this.outputRate.resetSamples();
    if (
      this.state.outputTokensPerSecond !== undefined ||
      this.state.outputTokensPerSecondEstimated !== undefined
    ) {
      this.updateState({
        outputTokensPerSecond: undefined,
        outputTokensPerSecondEstimated: undefined,
      });
    }
  }

  latestDurableMessageId(): string | undefined {
    return this.durableMessageAnchor;
  }

  startNewSession(markSessionCleared = true): void {
    if (this.runCoordinator.retiringTurnId()) {
      throw new Error('Stop the running turn before starting a new session.');
    }
    this.detachActiveTurnForSessionSwitch();
    this.invalidateSessionCreation();
    this.invalidateSessionCatalogRefresh();
    this.sessionProjectionSequence += 1;
    this.turnProjection.clearTodos();
    this.outputRate.reset();
    this.transcript.clear();
    this.durableMessageAnchor = undefined;
    this.historyMessageIds = [];
    if (markSessionCleared) this.options.onSessionLifecycle?.();
    this.state = {
      status: 'idle',
      sessions: this.state.sessions,
      account: this.state.account,
    };
    this.notify();
  }

  async ensureSession(onResolved?: (sessionId: string) => void): Promise<TuiSession> {
    if (this.state.session) {
      onResolved?.(this.state.session.sessionId);
      return this.state.session;
    }
    if (this.sessionCreation) {
      const session = await this.sessionCreation;
      onResolved?.(session.sessionId);
      return session;
    }
    this.invalidateSessionCatalogRefresh();
    const creationSequence = ++this.sessionCreationSequence;
    const projectionSequence = this.sessionProjectionSequence;
    this.updateState({ status: 'starting', error: undefined });
    const settle = (session: TuiSession): TuiSession => {
      this.options.onSessionLifecycle?.(session.sessionId);
      onResolved?.(session.sessionId);
      if (
        creationSequence !== this.sessionCreationSequence ||
        projectionSequence !== this.sessionProjectionSequence
      ) {
        return session;
      }
      this.updateState({
        status: 'idle',
        session,
        sessions: upsertSession(this.state.sessions, session),
      });
      return session;
    };
    const prepare = this.options.prepareCreatedSession;
    const creation = this.runtime
      .createSession({ workspaceDir: this.workspaceDir })
      .then((session) =>
        prepare
          ? prepare(session).then(
              () => settle(session),
              () => settle(session),
            )
          : settle(session),
      )
      .finally(() => {
        if (this.sessionCreation === creation) this.sessionCreation = undefined;
      });
    this.sessionCreation = creation;
    return creation;
  }

  private invalidateSessionCreation(): void {
    this.sessionCreationSequence += 1;
    this.sessionCreation = undefined;
  }

  private invalidateSessionCatalogRefresh(): void {
    this.sessionCatalogRefreshSequence += 1;
  }

  refreshAccountStatusNow(): void {
    void this.statusMetrics.refreshAccount(this.state.session?.sessionId);
  }

  refreshStatusMetricsNow(): void {
    this.statusMetrics.refreshCurrent();
  }

  applyFetchedContextSnapshot(
    sessionId: string,
    contextSnapshot: TuiChatSnapshot['contextSnapshot'],
  ): void {
    if (!contextSnapshot || this.state.session?.sessionId !== sessionId) return;
    this.updateState({ contextSnapshot });
  }

  applyCompactionBuffer(
    sessionId: string,
    buffer: TuiChatSnapshot['compactionBuffer'],
  ): void {
    if (this.state.session?.sessionId !== sessionId) return;
    const normalized = buffer && buffer.status !== 'idle' ? buffer : undefined;
    this.updateState({ compactionBuffer: normalized });
  }

  applyContextStrategy(
    sessionId: string,
    strategy: NonNullable<NonNullable<TuiChatSnapshot['contextSnapshot']>['strategy']>,
  ): void {
    if (this.state.session?.sessionId !== sessionId) return;
    const prev = this.state.contextSnapshot;
    const nextSnapshot: NonNullable<TuiChatSnapshot['contextSnapshot']> = prev
      ? {
          ...prev,
          strategy: { ...strategy },
        }
      : {
          status: 'empty',
          strategy: { ...strategy },
        };
    this.updateState({ contextSnapshot: nextSnapshot });
  }

  refreshSessionUsageNow(sessionId: string): void {
    if (this.state.session?.sessionId !== sessionId) return;
    void this.statusMetrics.refreshSessionUsage(sessionId);
    void this.statusMetrics.refreshContext(sessionId);
    if (!this.thinkerEnabled) return;
    // Companion post-turn sync (`turn_end` push or initial bootstrap) settles a few seconds after
    // the main turn finishes; refresh context so Thinker tokens, transcript card, drawer, and /stages catch up.
    for (const delayMs of [3_500, 10_000, 22_000, 35_000, 60_000, 90_000]) {
      const timer = setTimeout(() => {
        if (this.state.session?.sessionId === sessionId && !this.activeTurn) {
          void this.statusMetrics.refreshContext(sessionId);
        }
      }, delayMs);
      timer.unref?.();
    }
  }

  private applyLiveContextRewrite(rw: Readonly<Record<string, unknown>>): void {
    if (!this.thinkerEnabled) return;
    const prev = this.state.contextSnapshot;
    const sessionId =
      typeof rw.structurerSessionId === 'string' ? rw.structurerSessionId.trim() : '';
    const mode: 'living' | 'shelf' | 'tree_fold' | undefined =
      rw.mode === 'living' || rw.mode === 'shelf' || rw.mode === 'tree_fold' ? rw.mode : undefined;
    const topology: 'flat_list' | 'tree' | 'dag' | 'nested_graph' | 'file_map' | undefined =
      rw.topology === 'flat_list' ||
      rw.topology === 'tree' ||
      rw.topology === 'dag' ||
      rw.topology === 'nested_graph' ||
      rw.topology === 'file_map'
        ? rw.topology
        : undefined;
    if (!sessionId || !mode || !topology) return;

    const num = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
    const rawSubtasks = Array.isArray(rw.subtasks) ? rw.subtasks : [];
    const subtasks = rawSubtasks.flatMap((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
      const rec = entry as Readonly<Record<string, unknown>>;
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      const title = typeof rec.title === 'string' ? rec.title.trim() : '';
      if (!id || !title) return [];
      const status: 'done' | 'in_progress' | 'todo' | 'blocked' =
        rec.status === 'done' ||
        rec.status === 'in_progress' ||
        rec.status === 'todo' ||
        rec.status === 'blocked'
          ? rec.status
          : 'todo';
      const parentId =
        typeof rec.parentId === 'string' && rec.parentId.trim() ? rec.parentId.trim() : undefined;
      const rawPct = num(rec.progressPct);
      const progressPct =
        rawPct !== undefined ? Math.round(Math.min(100, rawPct) / 5) * 5 : undefined;
      const done = typeof rec.done === 'boolean' ? rec.done : undefined;
      const isStage = typeof rec.isStage === 'boolean' ? rec.isStage : undefined;
      return [
        {
          id,
          title,
          status,
          ...(parentId ? { parentId } : {}),
          ...(progressPct !== undefined ? { progressPct } : {}),
          ...(done !== undefined ? { done } : {}),
          ...(isStage !== undefined ? { isStage } : {}),
        },
      ];
    });
    const outOfScope = Array.isArray(rw.outOfScope)
      ? rw.outOfScope.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : undefined;
    const stageGuidance =
      typeof rw.stageGuidance === 'string' && rw.stageGuidance.trim()
        ? rw.stageGuidance.trim()
        : undefined;
    const structurer = {
      sessionId,
      mode,
      topology,
      flushCount: num(rw.flushCount) ?? 0,
      ...(num(rw.rolloverCount) !== undefined ? { rolloverCount: num(rw.rolloverCount) } : {}),
      ...(num(rw.structurerUsedTokens) !== undefined
        ? { usedTokens: num(rw.structurerUsedTokens) }
        : {}),
      ...(num(rw.structurerSystemTokens) !== undefined
        ? { systemTokens: num(rw.structurerSystemTokens) }
        : {}),
      ...(num(rw.structurerToolsTokens) !== undefined
        ? { toolsTokens: num(rw.structurerToolsTokens) }
        : {}),
      ...(num(rw.structurerContextWindowTokens) !== undefined
        ? { contextWindowTokens: num(rw.structurerContextWindowTokens) }
        : {}),
      ...(typeof rw.structurerModelId === 'string' && rw.structurerModelId.trim()
        ? { modelId: rw.structurerModelId.trim() }
        : {}),
      ...(typeof rw.structurerEffort === 'string' && rw.structurerEffort.trim()
        ? { effort: rw.structurerEffort.trim() }
        : {}),
      ...(num(rw.tokensBefore) !== undefined ? { tokensBefore: num(rw.tokensBefore) } : {}),
      ...(num(rw.tokensAfter) !== undefined ? { tokensAfter: num(rw.tokensAfter) } : {}),
      ...(num(rw.structuredTokens) !== undefined
        ? { structuredTokens: num(rw.structuredTokens) }
        : {}),
      ...(num(rw.rawKeptTokens) !== undefined ? { rawKeptTokens: num(rw.rawKeptTokens) } : {}),
      ...(num(rw.rawTailTokens) !== undefined ? { rawTailTokens: num(rw.rawTailTokens) } : {}),
      ...(stageGuidance ? { stageGuidance } : {}),
      ...(outOfScope && outOfScope.length > 0 ? { outOfScope } : {}),
      ...(num(rw.createdAtMs) !== undefined ? { lastRewrittenAtMs: num(rw.createdAtMs) } : {}),
      ...(typeof rw.toolProtocol === 'string' && rw.toolProtocol.trim()
        ? { toolProtocol: rw.toolProtocol.trim() }
        : {}),
      subtasks,
    };

    const nextUsed = num(rw.tokensAfter);
    const prevUsage = prev?.contextUsage;
    const contextWindowTokens =
      prevUsage?.contextWindowTokens ??
      prev?.model?.contextWindow ??
      structurer.contextWindowTokens ??
      200_000;
    const contextUsage =
      prevUsage && nextUsed !== undefined
        ? { ...prevUsage, usedTokens: nextUsed }
        : prevUsage ??
          (nextUsed !== undefined
            ? {
                contextWindowTokens,
                usedTokens: nextUsed,
                totalCountSource: 'LOCAL_ESTIMATE' as const,
                components: [{ kind: 'MESSAGES' as const, tokens: nextUsed }],
              }
            : undefined);

    this.syncingFromLiveContextRewrite = true;
    try {
      this.updateState({
        contextStructurerActivity: 'idle',
        contextSnapshot: {
          status: prev?.status ?? 'live',
          ...(prev?.model ? { model: prev.model } : {}),
          ...(prev?.compaction ? { compaction: prev.compaction } : {}),
          ...(prev?.strategy ? { strategy: prev.strategy } : {}),
          ...(prev?.advisor ? { advisor: prev.advisor } : {}),
          ...(contextUsage ? { contextUsage } : {}),
          structurer,
        },
      });
    } finally {
      this.syncingFromLiveContextRewrite = false;
    }
  }

  async requireLoginForAgentAction(): Promise<void> {
    await requireTuiInteractiveAgentAccess(this.runtime, this.state.session?.sessionId, (account) =>
      this.updateState({ account }),
    );
  }

  private reportAccountHoldFromFailure(source: unknown): void {
    const currentAccount = this.state.account;
    if (currentAccount?.modelSource === 'byok') return;
    if (currentAccount?.authMode && currentAccount.authMode !== 'managed-login') return;
    const reported = this.runtime.reportAccountHold?.(extractAccountHoldEndAt(source));
    if (!reported || !currentAccount) return;
    const notice = formatAccountHoldNotice(reported);
    this.updateState({
      account: {
        ...currentAccount,
        status: currentAccount.status === 'ready' ? 'warning' : currentAccount.status,
        accountHold: reported,
        warnings: currentAccount.warnings.includes(notice)
          ? currentAccount.warnings
          : [...currentAccount.warnings, notice],
      },
    });
  }

  private assertNoActiveTurn(action: string): void {
    if (this.activeTurn || this.runCoordinator.retiringTurnId()) {
      throw new Error(`Stop the running turn before ${action}.`);
    }
  }

  /** Called only after repeated authoritative idle reads for this exact turn. */
  reconcileCompletedForegroundTurn(sessionId: string, turnId: string): boolean {
    const activeTurn = this.activeTurn;
    if (
      this.state.session?.sessionId !== sessionId ||
      activeTurn?.id !== turnId ||
      !activeTurn.runtimeAccepted ||
      activeTurn.cancelling
    )
      return false;
    activeTurn.deliveryRetired = true;
    this.activeTurn = undefined;
    activeTurn.sessionDeliveryAbort.abort();
    this.runCoordinator.retireCompletedRun(turnId);
    this.pendingHistoryRefresh = false;
    this.turnProjection.clearTurn(turnId);
    // Idle does not establish a canonical success/failure outcome. History owns it.
    this.updateState({
      status: 'idle',
      activeTurnId: undefined,
      cancelling: false,
      error: undefined,
    });
    this.resolveIdleWaiters();
    return true;
  }

  private detachActiveTurnForSessionSwitch(): void {
    const activeTurn = this.activeTurn;
    if (!activeTurn) return;
    activeTurn.sessionDeliveryAbort.abort();
    this.runCoordinator.detachActiveRun(activeTurn.id);
    this.activeTurn = undefined;
    this.pendingHistoryRefresh = false;
    this.updateState({
      status: 'idle',
      activeTurnId: undefined,
      cancelling: false,
      error: undefined,
    });
    this.resolveIdleWaiters();
  }

  private requireCurrentSession(): TuiSession {
    if (!this.state.session) throw new Error('No active session.');
    return this.state.session;
  }

  private resolveSession(sessionId: string, forceRefresh = false): Promise<TuiSession> {
    return resolveTuiSessionFromState(this.runtime, this.state, sessionId, forceRefresh);
  }

  private failTurn(turnId: string, message: string, retryable?: boolean): void {
    this.turnProjection.failTurn(turnId, message);
    this.failTurnState(message, retryable, turnId);
  }

  private settleTurnState(turnId: string, status: TuiSettledTurn['status']): void {
    this.updateState({
      status: 'idle',
      activeTurnId: undefined,
      cancelling: false,
      error: undefined,
      lastSettledTurn: createTuiSettledTurn(this.state.session?.sessionId, turnId, status),
    });
  }

  private failTurnState(message: string, retryable?: boolean, turnId?: string): void {
    this.updateState({
      status: 'error',
      activeTurnId: undefined,
      cancelling: false,
      error: message,
      errorRetryable: retryable,
      ...(turnId
        ? { lastSettledTurn: createTuiSettledTurn(this.state.session?.sessionId, turnId, 'failed') }
        : {}),
    });
  }

  private updateState(patch: Partial<TuiChatSnapshot>): void {
    const currentSessionId = this.state.session?.sessionId;
    const nextSessionId = 'session' in patch ? patch.session?.sessionId : currentSessionId;
    const sameSession = currentSessionId === nextSessionId;

    const mergedAccount =
      'account' in patch && patch.account
        ? withKnownTokenPlan(this.state.account, patch.account)
        : 'account' in patch
          ? patch.account
          : this.state.account;

    let mergedContextSnapshot =
      'contextSnapshot' in patch
        ? patch.contextSnapshot
        : sameSession
          ? this.state.contextSnapshot
          : undefined;
    if (!this.thinkerEnabled) {
      if (mergedContextSnapshot) {
        mergedContextSnapshot = stripContextStructurer(mergedContextSnapshot);
      }
    } else if (sameSession && mergedContextSnapshot && this.state.contextSnapshot) {
      const prevSnap = this.state.contextSnapshot;
      const nextSnap = mergedContextSnapshot;
      const prevStruct = prevSnap.structurer;
      mergedContextSnapshot = reconcileContextSnapshots(prevSnap, nextSnap);
      const mergedStructurer = mergedContextSnapshot.structurer;
      const keepPrevStruct = prevStruct !== undefined && mergedStructurer === prevStruct;
      if (!keepPrevStruct && mergedStructurer && mergedStructurer !== prevStruct) {
        this.turnProjection.applyContextSubtasksSnapshot(mergedStructurer.subtasks);
        if (
          mergedStructurer.subtasks.length > 0 &&
          !this.syncingFromLiveContextRewrite &&
          !this.activeTurn &&
          'contextSnapshot' in patch &&
          (mergedStructurer.lastRewrittenAtMs ?? 0) > (prevStruct?.lastRewrittenAtMs ?? 0)
        ) {
          this.turnProjection.upsertThinkerSnapshotCell(
            mergedStructurer,
            this.state.lastSettledTurn?.turnId ?? 'thinker',
          );
        }
      }
    } else if (
      mergedContextSnapshot?.structurer &&
      mergedContextSnapshot.structurer !== this.state.contextSnapshot?.structurer
    ) {
      this.turnProjection.applyContextSubtasksSnapshot(mergedContextSnapshot.structurer.subtasks);
      if (
        mergedContextSnapshot.structurer.subtasks.length > 0 &&
        !this.syncingFromLiveContextRewrite &&
        !this.activeTurn &&
        'contextSnapshot' in patch
      ) {
        this.turnProjection.upsertThinkerSnapshotCell(
          mergedContextSnapshot.structurer,
          this.state.lastSettledTurn?.turnId ?? 'thinker',
        );
      }
    }

    this.state = {
      ...this.state,
      ...patch,
      account: mergedAccount,
      contextSnapshot: mergedContextSnapshot,
      ...(this.thinkerEnabled
        ? !sameSession && !('contextStructurerActivity' in patch)
          ? { contextStructurerActivity: 'idle' as const }
          : patch.status === 'idle' && !('contextStructurerActivity' in patch)
            ? { contextStructurerActivity: 'idle' as const }
            : {}
        : { contextStructurerActivity: undefined }),
      ...(!sameSession && !('sessionUsage' in patch) ? { sessionUsage: undefined } : {}),
      ...(!sameSession && !('compactionBuffer' in patch)
        ? { compactionBuffer: mergedContextSnapshot?.compactionBuffer }
        : !('compactionBuffer' in patch) &&
            'contextSnapshot' in patch &&
            mergedContextSnapshot?.compactionBuffer !== undefined
          ? { compactionBuffer: mergedContextSnapshot.compactionBuffer }
          : {}),
    };
    this.notify();
  }

  private notify(): void {
    if (this.notificationBatchDepth > 0) {
      this.notificationPending = true;
      return;
    }
    this.onChange?.(this.snapshot());
  }

  private batchNotifications<T>(operation: () => T): T {
    this.notificationBatchDepth += 1;
    try {
      return operation();
    } finally {
      this.notificationBatchDepth -= 1;
      if (this.notificationBatchDepth === 0 && this.notificationPending) {
        this.notificationPending = false;
        this.onChange?.(this.snapshot());
      }
    }
  }

  private resolveIdleWaiters(): void {
    if (this.activeTurn || this.runCoordinator.retiringTurnId()) return;
    for (const resolve of this.idleWaiters) resolve();
    this.idleWaiters.clear();
  }
}
