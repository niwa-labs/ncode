import type {
  AbortSessionReq,
  AbortSessionResp,
  AddPluginMarketplaceReq,
  AddPluginMarketplaceResp,
  ArchiveSessionReq,
  ArchiveSessionResp,
  CreateSessionReq,
  CreateSessionResp,
  DeleteSessionReq,
  DeleteSessionResp,
  DeleteQueueItemReq,
  DeleteQueueItemResp,
  EditSessionMessageReq,
  EditSessionMessageResp,
  EnqueueMessageReq,
  EnqueueMessageResp,
  ForkSessionReq,
  ForkSessionResp,
  GetLatestPlanReviewReq,
  GetMessagesReq,
  GetMessagesResp,
  GetQuestionnaireResp,
  GetPendingQuestionnaireReq,
  GetPendingQuestionnaireResp,
  GetPeekContextReq,
  GetPeekContextResp,
  GetQueueItemReq,
  GetQueueItemResp,
  GetSessionReq,
  GetSessionResp,
  GetSessionActivityReq,
  GetSessionActivityResp,
  GetSessionForkOptionsReq,
  GetSessionForkOptionsResp,
  GetSessionTreeReq,
  GetSessionTreeResp,
  GetSessionUsageReq,
  GetSessionUsageResp,
  SessionTokenUsageSummaryView,
  GetSessionRewindPreviewReq,
  GetSessionRewindPreviewResp,
  ListSessionInputSummariesReq,
  ListSessionInputSummariesResp,
  ListQueueMessagesReq,
  ListQueueMessagesResp,
  ListPendingPermissionsReq,
  ListPendingPermissionsResp,
  ListInstalledPluginsReq,
  ListInstalledPluginsResp,
  ListMarketplacePluginsReq,
  ListMarketplacePluginsResp,
  ListPluginMarketplacesReq,
  ListPluginMarketplacesResp,
  ListSessionsReq,
  ListSessionsResp,
  RefreshPluginMarketplacesReq,
  RefreshPluginMarketplacesResp,
  RemovePluginMarketplaceReq,
  RemovePluginMarketplaceResp,
  ReorderQueueReq,
  ReorderQueueResp,
  RewindSessionReq,
  RewindSessionResp,
  RequestCompactionReq,
  RequestCompactionResp,
  MutatePluginReq,
  MutatePluginResp,
  ReplyPermissionReq,
  ReplyPermissionResp,
  ReplyQuestionnaireReq,
  ReplyQuestionnaireResp,
  DismissQuestionnaireReq,
  DismissQuestionnaireResp,
  ResumeSessionReq,
  SteerSessionReq,
  SteerSessionResp,
  SessionStreamErrorBody,
  SessionStreamFrameView,
  SetPluginMarketplaceAutoUpdateReq,
  SetPluginMarketplaceAutoUpdateResp,
  UpdateQueueItemReq,
  UpdateQueueItemResp,
  UpdateSessionReq,
  UpdateSessionResp,
} from '@mavis/protocol/local';
import type { ConversationSteerInput } from '@mavis/conversation-contract';
import type { ProcessLocalContext, ProcessLocalStreamResult } from '@mavis/conversation-contract';

import type {
  ConversationApplication,
  ConversationSendMessageRequest,
  ConversationSendOptions,
} from '../application/conversation/conversation-application.js';
import type { TurnStatusSnapshot } from '../application/conversation/conversation-application.js';
import type { RuntimeApplications } from '../application/initialize.js';
import type { SessionCreateOptions } from '../application/session/lifecycle-application.js';
import type {
  LocalRuntimeApplication,
  McpAuthStartResult,
  McpAuthStateView,
  McpAuthTarget,
  McpAuthTestResult,
} from '../application/session/process-local-application-contract.js';
import type {
  SessionPermissionMode,
  SessionPermissionModeEntry,
  SessionPermissionModeRegistry,
  SetModeResult,
} from '../service/permission/session-permission-mode.js';
import type {
  SessionToolPolicyOrigin,
  SessionToolPolicyRegistry,
  SessionToolPolicyWireEntry,
} from '../service/permission/session-tool-policy.js';
import type {
  SessionContextStrategyEntry,
  SessionContextStrategyRegistry,
} from '../service/turn-system/session-strategy.js';
import {
  setSessionMinimaxServicesOverride,
  type ToolSettingId,
  type ToolSettings,
} from '@mavis/config';
import type { SessionPtcModeRegistry } from '../service/turn-system/agent-host/codemode-gate.js';
import type { StorageSmartCleanupService } from '../infra/storage-retention/sqlite-backup-expiry.js';
import { validateProtectedSessionIds } from '../infra/storage-retention/index.js';

import type { SessionActivityApplication } from '../application/session/activity-application.js';
import {
  toPermissionDecision,
  toQuestionnaireRequestView,
  toQuestionnaireStatus,
  type QuestionnaireApplicationRequest,
  type CliArtifactPage,
  type CliArtifactQuery,
  type CliBunnyAssignment,
  type CliBunnyAssignmentPort,
  type CliBunnySpace,
  type CliDispatchedTaskSession,
  type CliSessionSystemPort,
  type RuntimeProcessDrainResult,
  type RuntimeProcessLifecycle,
} from './cli-contract.js';

export interface CliServicePtcModeControl {
  getPtcMode(): { readonly enabled: boolean; readonly launchOverride: boolean };
  setPtcMode(enabled: boolean, options?: { readonly launchOverride?: boolean }): boolean;
}

// Re-exported so existing importers of `cli-service.js` keep working unchanged.
export type {
  CliBunnyAssignment,
  CliBunnySpace,
  CliDispatchedTaskSession,
  RuntimeProcessDrainResult,
} from './cli-contract.js';

export interface CliServiceOptions {
  readonly applications: RuntimeApplications;
  readonly application: LocalRuntimeApplication;
  readonly conversation: ConversationApplication;
  readonly processLifecycle: RuntimeProcessLifecycle;
  /** Optional Bunny ports; structural so `src/local/` stays free of service imports. */
  readonly bunny?: CliBunnyPort;
  readonly worklines?: CliBunnyWorklinePort;
  readonly assignments?: CliBunnyAssignmentPort;
  /** Optional artifact catalog; structural so `src/local/` stays free of service imports. */
  readonly sessionSystem?: CliSessionSystemPort;
  /** Composed only when the Turn System exposes inspection; see `sessionActivityFor`. */
  readonly sessionActivity?: SessionActivityApplication;
  readonly ptcMode?: CliServicePtcModeControl;
  /** §2.1 per-session permission-mode registry (the runtime's ONE instance). */
  readonly sessionPermissionModes?: SessionPermissionModeRegistry;
  /** Per-session built-in tool policy registry (the runtime's ONE instance). */
  readonly sessionToolPolicy?: SessionToolPolicyRegistry;
  /** Per-session compaction, advisor, and tool-output strategy registry. */
  readonly sessionContextStrategies?: SessionContextStrategyRegistry;
  /** Per-session PTC override registry (`--ptc` / `/ptc`). */
  readonly sessionPtcModes?: SessionPtcModeRegistry;
  /** Reads the live or persisted ready background-compaction buffer for a session. */
  readonly getCompactionBuffer?: (
    sessionId: string,
  ) => Promise<import('@mavis/context-compaction').CompactionBufferState | undefined>;
  /** Manual storage retention & smart cleanup surface (process-local, no HTTP). */
  readonly storageSmartCleanup?: StorageSmartCleanupService;
}

export interface CliBunnyViewState {
  readonly panelOpen: boolean;
  readonly spaceId?: string;
  readonly reportedAtMs: number;
}

interface CliBunnyPort {
  ensure(): Promise<{ bunny: { agentName: string; mainSessionId: string } }>;
  viewState(): CliBunnyViewState | undefined;
  reportViewState(input: Omit<CliBunnyViewState, 'reportedAtMs'>): void;
}

interface CliBunnyWorklinePort {
  list(): Promise<readonly { id: string; name: string }[]>;
}

export type CliSendMessageReq = ConversationSendMessageRequest;
export type CliSendMessageOptions = ConversationSendOptions;
export type {
  SessionToolPolicyOrigin,
  SessionToolPolicyWireEntry,
} from '../service/permission/session-tool-policy.js';

/** Process-local entrypoint that reuses generated wire contracts and existing Applications. */
export class CliService {
  private fallbackPtcOverride?: boolean;
  private fallbackPtcLaunchOverride = false;
  private readonly fallbackSessionPtcModes = new Map<string, boolean>();

  constructor(private readonly options: CliServiceOptions) {}

  /** Plugin Hook Session lifecycle of the runtime harness; absent without one. */
  get pluginHookSessions(): LocalRuntimeApplication['pluginHookSessions'] {
    return this.options.application.pluginHookSessions;
  }

  async markNextPluginHookSessionStart(sessionId: string, source: 'clear' | 'fork'): Promise<void> {
    this.options.application.pluginHookSessions?.markNextSessionStart(sessionId, source);
  }

  async abortPluginHookSessionTurn(sessionId: string): Promise<void> {
    await this.options.application.pluginHookSessions?.abortSessionTurn(sessionId);
  }

  async endPluginHookSession(
    sessionId: string,
    reason: 'clear' | 'archive' | 'resume_other',
  ): Promise<void> {
    await this.options.application.pluginHookSessions?.endSession(sessionId, reason);
  }

  listSessions(req: ListSessionsReq, ctx: ProcessLocalContext = {}): Promise<ListSessionsResp> {
    return this.options.applications.session.query.listSessions(ctx, req);
  }

  /** A Session identity a later {@link createSession} can use; nothing is written until then. */
  newSessionId(): string {
    return this.options.applications.session.lifecycle.newSessionId();
  }

  async createSession(
    req: CreateSessionReq,
    ctx: ProcessLocalContext = {},
    options: SessionCreateOptions = {},
  ): Promise<CreateSessionResp> {
    const resp = req.workspaceDir?.trim()
      ? await this.options.applications.session.lifecycle.createExplicitWorkspaceSession(
          ctx,
          req,
          options,
        )
      : await this.options.applications.session.lifecycle.createSession(ctx, req, options);
    const createdId = resp.sessionId ?? resp.session?.sessionId;
    if (createdId) {
      const mergedStrategy = req.contextStrategy;
      if (mergedStrategy) {
        this.options.sessionContextStrategies?.set(createdId, mergedStrategy);
      }
    }
    return resp;
  }

  async configureSessionMcpServers(
    req: Omit<
      Parameters<NonNullable<LocalRuntimeApplication['mcp']>['configureSessionServers']>[0],
      'sessionCwd'
    >,
  ): Promise<void> {
    const mcp = this.requireCapability('mcp', 'MCP');
    const { session } = await this.getSession({ id: req.sessionId });
    if (!session) throw new Error(`Session ${req.sessionId} not found.`);
    return mcp.configureSessionServers({ ...req, sessionCwd: session.workspaceDir });
  }

  async inspectProjectMcp(sessionId: string) {
    return this.requireCapability('mcp', 'MCP').inspectProjectMcp(
      await this.projectMcpContext(sessionId),
    );
  }

  inspectProjectMcpWorkspace(workspaceRoot: string) {
    const mcp = this.requireCapability('mcp', 'MCP');
    if (mcp.inspectProjectMcpWorkspace) return mcp.inspectProjectMcpWorkspace(workspaceRoot);
    return mcp.inspectProjectMcp({ workspaceRoot });
  }

  async approveProjectMcp(input: {
    serverName: string;
    sessionId?: string;
    workspaceRoot?: string;
    expectedEntryDigest?: string;
  }) {
    const mcp = this.requireCapability('mcp', 'MCP');
    if (!mcp.approveProjectMcpServer) {
      throw new Error('Runtime does not expose Project MCP Approval.');
    }
    const context =
      input.sessionId && !input.workspaceRoot
        ? await this.projectMcpContext(input.sessionId)
        : {
            workspaceRoot: input.workspaceRoot ?? '',
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          };
    if (!context.workspaceRoot) throw new Error('Workspace is required for project MCP approval.');
    return mcp.approveProjectMcpServer({
      workspaceRoot: context.workspaceRoot,
      serverName: input.serverName,
      ...(context.sessionId ? { sessionId: context.sessionId } : {}),
      ...(input.expectedEntryDigest ? { expectedEntryDigest: input.expectedEntryDigest } : {}),
    });
  }

  async revokeProjectMcp(input: {
    serverName: string;
    sessionId?: string;
    workspaceRoot?: string;
  }) {
    const mcp = this.requireCapability('mcp', 'MCP');
    if (!mcp.revokeProjectMcpServer) {
      throw new Error('Runtime does not expose Project MCP Approval.');
    }
    const context =
      input.sessionId && !input.workspaceRoot
        ? await this.projectMcpContext(input.sessionId)
        : {
            workspaceRoot: input.workspaceRoot ?? '',
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          };
    if (!context.workspaceRoot) {
      throw new Error('Workspace is required for project MCP revocation.');
    }
    return mcp.revokeProjectMcpServer({
      workspaceRoot: context.workspaceRoot,
      serverName: input.serverName,
      ...(context.sessionId ? { sessionId: context.sessionId } : {}),
    });
  }

  private async projectMcpContext(sessionId: string) {
    const result = await this.getSession({ id: sessionId });
    const workspaceRoot = result.session?.workspaceDir;
    if (!workspaceRoot) throw new Error('Session has no workspace for project MCP.');
    return { sessionId, workspaceRoot };
  }

  /** Only a `sessionId` resolves that Session's workspace; both are used as given. */
  async listMcpAuthStates(input: {
    sessionId?: string;
    workspaceRoot?: string;
  }): Promise<{ states: McpAuthStateView[] }> {
    const mcpAuth = this.requireCapability('mcpAuth', 'MCP Auth');
    const context =
      input.sessionId && !input.workspaceRoot
        ? await this.projectMcpContext(input.sessionId)
        : input;
    return { states: await mcpAuth.listStates(context) };
  }

  testMcpAuthTarget(target: McpAuthTarget): Promise<McpAuthTestResult> {
    return this.requireCapability('mcpAuth', 'MCP Auth').test(target);
  }

  /** Alias for `testMcpAuthTarget`, preserved for daemon RPC / `mcoded` compatibility. */
  testMcpAuth(target: McpAuthTarget): Promise<McpAuthTestResult> {
    return this.testMcpAuthTarget(target);
  }

  startMcpAuth(target: McpAuthTarget, options?: { force?: boolean }): Promise<McpAuthStartResult> {
    return this.requireCapability('mcpAuth', 'MCP Auth').start(target, options);
  }

  cancelMcpAuth(attemptId: string): Promise<boolean> {
    return this.requireCapability('mcpAuth', 'MCP Auth').cancel(attemptId);
  }

  completeMcpAuth(
    attemptId: string,
    callbackUrl: string,
  ): Promise<{ state: McpAuthStateView; errorCode?: string }> {
    return this.requireCapability('mcpAuth', 'MCP Auth').complete(attemptId, callbackUrl);
  }

  clearMcpAuth(target: McpAuthTarget): Promise<{ state: McpAuthStateView; revoked: boolean }> {
    return this.requireCapability('mcpAuth', 'MCP Auth').clear(target);
  }

  setMcpUserClientSecret(serverName: string, secret: string | undefined): Promise<boolean> {
    return this.requireCapability('mcpAuth', 'MCP Auth').setUserClientSecret(serverName, secret);
  }

  clearSessionMcpServers(sessionId: string): Promise<void> {
    return this.requireCapability('mcp', 'MCP').clearSessionServers(sessionId);
  }

  getSession(req: GetSessionReq, ctx: ProcessLocalContext = {}): Promise<GetSessionResp> {
    return this.options.applications.session.query.getSession(ctx, req);
  }

  getSessionTree(
    req: GetSessionTreeReq,
    ctx: ProcessLocalContext = {},
  ): Promise<GetSessionTreeResp> {
    return this.options.applications.session.query.getSessionTree(ctx, req);
  }

  updateSession(req: UpdateSessionReq, ctx: ProcessLocalContext = {}): Promise<UpdateSessionResp> {
    return this.options.applications.session.lifecycle.updateSession(ctx, req);
  }

  archiveSession(
    req: ArchiveSessionReq,
    ctx: ProcessLocalContext = {},
  ): Promise<ArchiveSessionResp> {
    return this.options.applications.session.lifecycle.archiveSession(ctx, req);
  }

  async deleteSession(
    req: DeleteSessionReq,
    ctx: ProcessLocalContext = {},
  ): Promise<DeleteSessionResp> {
    return this.options.applications.session.lifecycle.deleteSession(ctx, req);
  }

  getMessages(req: GetMessagesReq, ctx: ProcessLocalContext = {}): Promise<GetMessagesResp> {
    return this.options.applications.session.content.getMessages(ctx, req);
  }

  listSessionInputSummaries(
    req: ListSessionInputSummariesReq,
    ctx: ProcessLocalContext = {},
  ): Promise<ListSessionInputSummariesResp> {
    return this.options.applications.session.content.listSessionInputSummaries(ctx, req, {
      anchorAtTurnEnd: true,
    });
  }

  getSessionForkOptions(
    req: GetSessionForkOptionsReq,
    ctx: ProcessLocalContext = {},
  ): Promise<GetSessionForkOptionsResp> {
    return this.options.applications.session.conversationMutation.getSessionForkOptions(ctx, req);
  }

  forkSession(req: ForkSessionReq, ctx: ProcessLocalContext = {}): Promise<ForkSessionResp> {
    return this.options.applications.session.conversationMutation.forkSession(ctx, req);
  }

  getSessionRewindPreview(
    req: GetSessionRewindPreviewReq,
    ctx: ProcessLocalContext = {},
  ): Promise<GetSessionRewindPreviewResp> {
    return this.options.applications.session.conversationMutation.getSessionRewindPreview(ctx, req);
  }

  rewindSession(req: RewindSessionReq, ctx: ProcessLocalContext = {}): Promise<RewindSessionResp> {
    return this.options.applications.session.conversationMutation.rewindSession(ctx, req);
  }

  editSessionMessage(
    req: EditSessionMessageReq,
    ctx: ProcessLocalContext = {},
  ): Promise<EditSessionMessageResp> {
    return this.options.applications.session.conversationMutation.editSessionMessage(ctx, req);
  }

  getSessionUsage(
    req: GetSessionUsageReq,
    ctx: ProcessLocalContext = {},
  ): Promise<GetSessionUsageResp> {
    return this.options.applications.session.content.getSessionUsage(ctx, req);
  }

  getSessionUsageSummary(
    req: GetSessionUsageReq,
    ctx: ProcessLocalContext = {},
  ): Promise<SessionTokenUsageSummaryView> {
    return this.options.applications.session.content.getSessionUsageSummary(ctx, req);
  }

  /**
   * W10 `/session` warmer status: the one-line prompt-cache warming status of
   * the Session, `undefined` when the application surface keeps no warmer
   * state (warming off, unknown session, or a surface that predates the
   * diagnostics port).
   */
  getSessionCacheWarmingStatus(sessionId: string): string | undefined {
    return this.options.application.diagnostics?.getSessionCacheWarmingStatus?.(sessionId);
  }

  /**
   * W1 §3.2: the sessions whose last durable→jsonl publication failed
   * (`publishStale`) — the status-seam read for `mcode daemon status`; empty
   * when every publication attempt is current or the host predates the
   * diagnostics port.
   */
  getSessionPublishStaleSessions(): readonly string[] {
    return this.options.application.diagnostics?.getSessionPublishStaleSessions?.() ?? [];
  }

  getPeekContext(
    req: GetPeekContextReq,
    ctx: ProcessLocalContext = {},
  ): Promise<GetPeekContextResp> {
    return this.options.applications.session.content.getPeekContext(ctx, req);
  }

  sendMessage(
    req: CliSendMessageReq,
    ctx: ProcessLocalContext = {},
    options?: CliSendMessageOptions,
  ): Promise<ProcessLocalStreamResult<SessionStreamFrameView, SessionStreamErrorBody>> {
    const mergedStrategy = req.contextStrategy;
    if (mergedStrategy) {
      this.options.sessionContextStrategies?.set(req.id, mergedStrategy);
    }
    return options
      ? this.options.conversation.sendMessage(ctx, req, options)
      : this.options.conversation.sendMessage(ctx, req);
  }

  resumeSession(
    req: ResumeSessionReq,
    ctx: ProcessLocalContext = {},
  ): Promise<ProcessLocalStreamResult<SessionStreamFrameView, SessionStreamErrorBody>> {
    return this.options.conversation.resumeSession(ctx, req);
  }

  abortSession(req: AbortSessionReq, ctx: ProcessLocalContext = {}): Promise<AbortSessionResp> {
    return this.options.conversation.abortSession(ctx, req);
  }

  steerSession(req: SteerSessionReq, ctx: ProcessLocalContext = {}): Promise<SteerSessionResp> {
    return this.options.conversation.steerSession(ctx, req);
  }

  enqueueMessage(
    req: EnqueueMessageReq,
    ctx: ProcessLocalContext = {},
  ): Promise<EnqueueMessageResp> {
    return this.options.conversation.enqueueMessage(ctx, req);
  }

  requestCompaction(
    req: RequestCompactionReq,
    ctx: ProcessLocalContext = {},
  ): Promise<RequestCompactionResp> {
    return this.options.conversation.requestCompaction(ctx, req);
  }

  async getPendingQuestionnaire(
    req: GetPendingQuestionnaireReq,
    ctx: ProcessLocalContext = {},
  ): Promise<GetPendingQuestionnaireResp> {
    void ctx;
    const questionnaires = this.requireQuestionnaires();
    const scope = { agentName: req.name, sessionId: req.sessionId };
    let unanswered: QuestionnaireApplicationRequest[] | undefined;
    if (req.includeUnanswered) {
      if (!questionnaires.listUnanswered) {
        throw new Error('Runtime does not expose unanswered Questionnaire recovery.');
      }
      unanswered = await questionnaires.listUnanswered(scope);
    }
    const request = await questionnaires.getPending(scope);
    return {
      ...(request ? { request: toQuestionnaireRequestView(request) } : {}),
      ...(unanswered ? { unansweredRequests: unanswered.map(toQuestionnaireRequestView) } : {}),
    };
  }

  async getLatestPlanReview(
    req: GetLatestPlanReviewReq,
    ctx: ProcessLocalContext = {},
  ): Promise<GetQuestionnaireResp> {
    void ctx;
    const record = await this.requireQuestionnaires().getLatestPlanReview({
      agentName: req.name,
      sessionId: req.sessionId,
    });
    if (!record) return {};
    return {
      request: toQuestionnaireRequestView(record.request),
      status: toQuestionnaireStatus(record.status),
      sessionId: record.sessionId,
      ...(record.agentName ? { agentName: record.agentName } : {}),
      createdAt: record.createdAt,
      ...(record.answeredAt !== undefined ? { answeredAt: record.answeredAt } : {}),
      ...(record.dismissedAt !== undefined ? { dismissedAt: record.dismissedAt } : {}),
    };
  }

  getPlanModeCapabilities(): { readonly entryEnabled: boolean } {
    return { entryEnabled: this.requireCapability('plan', 'Plan').isEntryEnabled() };
  }

  async replyQuestionnaire(
    req: ReplyQuestionnaireReq,
    ctx: ProcessLocalContext = {},
  ): Promise<ReplyQuestionnaireResp> {
    const remoteControl =
      (ctx as { readonly fromRemoteControl?: boolean }).fromRemoteControl === true;
    const result = await this.requireQuestionnaires().reply({
      fromLocalDesktop: !remoteControl,
      agentName: req.name,
      requestId: req.requestId,
      answers: req.answers.map((answer) => ({
        stepId: answer.stepId,
        selectedOptionIds: answer.selectedOptionIds ?? [],
        selectedOther: answer.selectedOther === true,
        ...(answer.otherText ? { otherText: answer.otherText } : {}),
        ...(answer.skipped === true ? { skipped: true } : {}),
        ...(answer.contextImages?.length ? { contextImages: answer.contextImages } : {}),
      })),
      submittedAt: req.submittedAt ?? Date.now(),
      ...(remoteControl ? { remoteControl: true } : {}),
    });
    return {
      ...result,
      state: result.state
        ? { ...result.state, status: toQuestionnaireStatus(result.state.status) }
        : undefined,
    };
  }

  dismissQuestionnaire(
    req: DismissQuestionnaireReq,
    ctx: ProcessLocalContext = {},
  ): Promise<DismissQuestionnaireResp> {
    void ctx;
    return this.requireQuestionnaires().dismiss({
      agentName: req.name,
      requestId: req.requestId,
    });
  }

  async listPendingPermissions(
    req: ListPendingPermissionsReq,
    ctx: ProcessLocalContext = {},
  ): Promise<ListPendingPermissionsResp> {
    void req;
    void ctx;
    const requests = await this.requirePermissions().listPending();
    return {
      requests: requests.map((request) => ({
        requestId: request.requestId,
        sessionId: request.sessionId,
        agentName: request.agentName,
        toolName: request.toolName,
        ruleContents: [...request.ruleContents],
        ...(request.toolInput !== undefined ? { toolInput: request.toolInput } : {}),
        ...(request.toolDescription !== undefined
          ? { toolDescription: request.toolDescription }
          : {}),
        reason: request.reason,
        allowAlwaysSupported: request.allowAlwaysSupported,
        createdAt: request.createdAt,
      })),
    };
  }

  async replyPermission(
    req: ReplyPermissionReq,
    ctx: ProcessLocalContext = {},
  ): Promise<ReplyPermissionResp> {
    void ctx;
    const result = await this.requirePermissions().reply({
      requestIds: [req.requestId],
      decision: toPermissionDecision(req.reply),
    });
    return { success: result.processed.includes(req.requestId) };
  }

  listQueueMessages(
    req: ListQueueMessagesReq,
    ctx: ProcessLocalContext = {},
  ): Promise<ListQueueMessagesResp> {
    return this.options.applications.queue.listQueueMessages(ctx, req);
  }

  getQueueItem(req: GetQueueItemReq, ctx: ProcessLocalContext = {}): Promise<GetQueueItemResp> {
    return this.options.applications.queue.getQueueItem(ctx, req);
  }

  updateQueueItem(
    req: UpdateQueueItemReq,
    ctx: ProcessLocalContext = {},
  ): Promise<UpdateQueueItemResp> {
    return this.options.applications.queue.updateQueueItem(ctx, req);
  }

  reorderQueue(req: ReorderQueueReq, ctx: ProcessLocalContext = {}): Promise<ReorderQueueResp> {
    return this.options.applications.queue.reorderQueue(ctx, req);
  }

  deleteQueueItem(
    req: DeleteQueueItemReq,
    ctx: ProcessLocalContext = {},
  ): Promise<DeleteQueueItemResp> {
    return this.options.applications.queue.deleteQueueItem(ctx, req);
  }

  steer(input: ConversationSteerInput) {
    return this.options.conversation.steer(input);
  }

  getActiveTurn(sessionId: string) {
    return this.options.conversation.getActiveTurn(sessionId);
  }

  getTurnStatus(sessionId: string, turnId?: string): Promise<TurnStatusSnapshot> {
    return this.options.conversation.getTurnStatus(sessionId, turnId);
  }

  beginProcessDrain(): RuntimeProcessDrainResult {
    const drain = this.options.processLifecycle.beginDrain();
    return {
      accepted: true,
      ...drain,
      activeBackgroundTaskCount: drain.activeBackgroundTaskCount ?? 0,
    };
  }

  tryBeginProcessDrainIfIdle(): RuntimeProcessDrainResult {
    const result = this.options.processLifecycle.tryBeginDrainIfIdle();
    if (!result.acquired) {
      return {
        accepted: false,
        activeTurnCount: result.activeTurnCount,
        pendingAdmissionCount: result.pendingAdmissionCount,
        activeBackgroundTaskCount: result.activeBackgroundTaskCount ?? 0,
      };
    }
    return {
      accepted: true,
      ...result.drain,
      activeBackgroundTaskCount: result.drain.activeBackgroundTaskCount ?? 0,
    };
  }

  watchEvents(signal?: AbortSignal) {
    return this.options.application.events.watch(signal);
  }

  watchSessionUsageCommits(signal?: AbortSignal): AsyncGenerator<string> {
    return this.requireCapability('usage', 'Usage').watchCommits(signal);
  }

  isGoalEnabled(): boolean {
    return this.requireCapability('goals', 'Goal').isEnabled();
  }

  getGoal(sessionId: string) {
    return this.requireCapability('goals', 'Goal').get(sessionId);
  }

  createGoal(input: Parameters<NonNullable<LocalRuntimeApplication['goals']>['create']>[0]) {
    return this.requireCapability('goals', 'Goal').create(input);
  }

  patchGoal(
    sessionId: string,
    patch: Parameters<NonNullable<LocalRuntimeApplication['goals']>['patch']>[1],
  ) {
    return this.requireCapability('goals', 'Goal').patch(sessionId, patch);
  }

  resumeGoal(sessionId: string) {
    return this.requireCapability('goals', 'Goal').resume(sessionId);
  }

  clearGoal(sessionId: string) {
    return this.requireCapability('goals', 'Goal').clear(sessionId);
  }

  recoverGoalOnSessionAttach(sessionId: string) {
    return (
      this.requireCapability('goals', 'Goal').recoverOnSessionAttach?.(sessionId) ??
      Promise.resolve(undefined)
    );
  }

  getRunningGoalTurnId(sessionId: string) {
    return this.requireCapability('goals', 'Goal').runningTurnId(sessionId);
  }

  /** Ensures Bunny exists and returns its (hidden) root Session identity. */
  async getBunnyRoot(): Promise<{ agentName: string; mainSessionId: string }> {
    const { bunny } = await this.requireBunny().ensure();
    return { agentName: bunny.agentName, mainSessionId: bunny.mainSessionId };
  }

  getBunnyViewState(): CliBunnyViewState | undefined {
    return this.requireBunny().viewState();
  }

  reportBunnyViewState(input: { panelOpen: boolean; spaceId?: string }): void {
    this.requireBunny().reportViewState(
      input.panelOpen && input.spaceId
        ? { panelOpen: true, spaceId: input.spaceId }
        : { panelOpen: false },
    );
  }

  async listBunnySpaces(): Promise<CliBunnySpace[]> {
    const worklines = this.options.worklines;
    if (!worklines) throw new Error('Runtime does not expose Bunny spaces.');
    return (await worklines.list()).map(({ id, name }) => ({ id, name }));
  }

  /** Open (not yet completed) assignments created by `agentName`, open-first order. */
  async listBunnyOpenAssignments(agentName: string, limit = 20): Promise<CliBunnyAssignment[]> {
    const assignments = this.options.assignments;
    if (!assignments) throw new Error('Runtime does not expose Bunny assignments.');
    return (await assignments.list(agentName, limit))
      .filter((status) => !status.assignment?.completion)
      .map((status) => ({
        sessionId: status.session.sessionId,
        title: status.session.title?.trim() || status.session.sessionId,
        state: status.state,
        ...(status.worklineId ? { spaceId: status.worklineId } : {}),
      }));
  }

  /**
   * The coordinator Session that dispatched `sessionId`, or `undefined` when it
   * runs no dispatched task.
   *
   * Answers `undefined` rather than throwing when the Runtime has no Bunny, so a
   * caller that only wants "can I walk back out of here" degrades to its other
   * links instead of failing.
   */
  async getDispatchedTaskAssigner(sessionId: string): Promise<string | undefined> {
    const assignments = this.options.assignments;
    if (!assignments) return undefined;
    return assignments.assignerSessionOf(sessionId);
  }

  /**
   * Tasks the given coordinator Sessions dispatched, open first and newest
   * assigned first, with the Session each one runs in.
   */
  async listDispatchedTaskSessions(
    assignerSessionIds: readonly string[],
    limit?: number,
  ): Promise<CliDispatchedTaskSession[]> {
    const assignments = this.options.assignments;
    if (!assignments) throw new Error('Runtime does not expose Bunny assignments.');
    return (await assignments.listDispatched(assignerSessionIds, limit ?? undefined)).map(
      ({ sessionId, assignerSessionId, session, completionState }) => ({
        sessionId,
        assignerSessionId,
        ...(completionState ? { assignmentCompletionState: completionState } : {}),
        agentName: session.agentName,
        ...(session.title ? { title: session.title } : {}),
        sessionType: session.sessionType,
        ...(session.sessionKind ? { sessionKind: session.sessionKind } : {}),
        ...(session.purpose ? { purpose: session.purpose } : {}),
        ...(session.archived === undefined ? {} : { archived: session.archived }),
        ...(session.workspaceDir ? { workspaceDir: session.workspaceDir } : {}),
        createdAtMs: session.createdAtMs,
        updatedAtMs: session.updatedAtMs,
        status: session.status,
        ...(session.errorMessage ? { errorMessage: session.errorMessage } : {}),
      }),
    );
  }

  /**
   * Delivered files, newest first. Omit both filters for the whole library,
   * pass `spaceId` for one space, or `sessionId` for one Session's deliveries.
   */
  async listArtifacts(query: CliArtifactQuery = {}): Promise<CliArtifactPage> {
    const catalog = this.options.sessionSystem?.artifactCatalog;
    if (!catalog) throw new Error('Runtime does not expose the artifact catalog.');
    return catalog.list(query);
  }

  getWorkspaceGitMetadata(workspaceDir: string) {
    return this.requireCapability('workspace', 'Workspace').git.getMetadata(workspaceDir);
  }

  /**
   * Reads the review link recorded for a workspace branch.
   *
   * Resolves to `undefined` when the runtime predates the capability, so a
   * caller can treat "not supported" and "nothing recorded" alike — both mean
   * there is no review to show.
   */
  getWorkspaceReviewLink(
    workspaceDir: string,
    branch: string,
  ): Promise<Record<string, unknown> | undefined> {
    const git = this.requireCapability('workspace', 'Workspace').git;
    if (!git.getReviewLink) return Promise.resolve(undefined);
    return git.getReviewLink(workspaceDir, branch);
  }

  listWorkspaceFileTree(
    input: Parameters<
      NonNullable<NonNullable<LocalRuntimeApplication['workspace']>['listFileTree']>
    >[0],
  ) {
    const listFileTree = this.requireCapability('workspace', 'Workspace').listFileTree;
    if (!listFileTree) throw new Error('Runtime does not expose Workspace file-tree reads.');
    return listFileTree(input);
  }

  searchWorkspaceFiles(
    input: Parameters<
      NonNullable<NonNullable<LocalRuntimeApplication['workspace']>['searchFiles']>
    >[0],
  ) {
    const searchFiles = this.requireCapability('workspace', 'Workspace').searchFiles;
    if (!searchFiles) throw new Error('Runtime does not expose Workspace file search.');
    return searchFiles(input);
  }

  getAccountStatus(
    input?: Parameters<NonNullable<LocalRuntimeApplication['account']>['getStatus']>[0],
  ) {
    return this.requireCapability('account', 'Account').getStatus(input);
  }

  getRuntimeDiagnostics() {
    return this.requireCapability('diagnostics', 'Diagnostics').getRuntimeSnapshot();
  }

  collectSessionReport(sessionId: string) {
    const diagnostics = this.requireCapability('diagnostics', 'Diagnostics');
    if (!diagnostics.collectSessionReport) {
      throw new Error('Runtime does not expose Session report diagnostics.');
    }
    return diagnostics.collectSessionReport(sessionId);
  }

  previewSmartCleanup() {
    const cleanup = this.options.storageSmartCleanup;
    if (!cleanup) {
      throw new Error('Runtime does not expose storage smart cleanup.');
    }
    return cleanup.preview();
  }

  runSmartCleanup(input?: {
    readonly protectedSessionIds?: readonly string[];
    readonly signal?: AbortSignal;
  }) {
    const cleanup = this.options.storageSmartCleanup;
    if (!cleanup) {
      throw new Error('Runtime does not expose storage smart cleanup.');
    }
    const protectedSessionIds = validateProtectedSessionIds(input?.protectedSessionIds);
    if (!cleanup.run) throw new Error('Runtime does not own storage cleanup.');
    return cleanup.run(input?.signal, protectedSessionIds);
  }

  getInstructionSources(input: { workspaceDir: string }) {
    return this.requireCapability('instructions', 'Instructions').listSources(input);
  }

  refreshPlugins(): Promise<void> {
    return this.options.application.plugins.refresh();
  }

  listMarketplacePlugins(req: ListMarketplacePluginsReq): Promise<ListMarketplacePluginsResp> {
    return this.options.application.plugins.listMarketplacePlugins(req);
  }

  listInstalledPlugins(req: ListInstalledPluginsReq): Promise<ListInstalledPluginsResp> {
    return this.options.application.plugins.listInstalledPlugins(req);
  }

  installPlugin(req: MutatePluginReq): Promise<MutatePluginResp> {
    return this.options.application.plugins.installPlugin(req);
  }

  enablePlugin(req: MutatePluginReq): Promise<MutatePluginResp> {
    return this.options.application.plugins.enablePlugin(req);
  }

  disablePlugin(req: MutatePluginReq): Promise<MutatePluginResp> {
    return this.options.application.plugins.disablePlugin(req);
  }

  uninstallPlugin(req: MutatePluginReq): Promise<MutatePluginResp> {
    return this.options.application.plugins.uninstallPlugin(req);
  }

  updatePlugin(req: MutatePluginReq): Promise<MutatePluginResp> {
    return this.options.application.plugins.updatePlugin(req);
  }

  listPluginMarketplaces(req: ListPluginMarketplacesReq): Promise<ListPluginMarketplacesResp> {
    return this.options.application.plugins.listPluginMarketplaces(req);
  }

  addPluginMarketplace(req: AddPluginMarketplaceReq): Promise<AddPluginMarketplaceResp> {
    return this.options.application.plugins.addPluginMarketplace(req);
  }

  refreshPluginMarketplaces(
    req: RefreshPluginMarketplacesReq,
  ): Promise<RefreshPluginMarketplacesResp> {
    return this.options.application.plugins.refreshPluginMarketplaces(req);
  }

  setPluginMarketplaceAutoUpdate(
    req: SetPluginMarketplaceAutoUpdateReq,
  ): Promise<SetPluginMarketplaceAutoUpdateResp> {
    return this.options.application.plugins.setPluginMarketplaceAutoUpdate(req);
  }

  removePluginMarketplace(req: RemovePluginMarketplaceReq): Promise<RemovePluginMarketplaceResp> {
    return this.options.application.plugins.removePluginMarketplace(req);
  }

  getPermissionMode() {
    return this.requireCapability('configuration', 'Configuration').getPermissionMode();
  }

  /**
   * §2.2 ACP surface: binds a Session's permission mode (session/new, load,
   * resume). Sets the mode and lifts the lock; refuses a DIFFERENT mode while
   * a Turn is active in the Session.
   */
  bindSessionPermissionMode(
    sessionId: string,
    mode: SessionPermissionMode,
    origin: SessionPermissionModeEntry['origin'],
  ): Promise<SetModeResult> {
    return Promise.resolve(this.requireSessionPermissionModes().bind(sessionId, mode, origin));
  }

  /**
   * §2.2 ACP surface: set_config_option — same mode is a no-op ok; another
   * mode after the first accepted Turn is refused with the current value.
   */
  setSessionPermissionMode(sessionId: string, mode: SessionPermissionMode): Promise<SetModeResult> {
    return Promise.resolve(this.requireSessionPermissionModes().set(sessionId, mode));
  }

  /** §2.2 ACP surface: the Session's bound mode, `undefined` without an entry. */
  getSessionPermissionMode(sessionId: string): Promise<SessionPermissionMode | undefined> {
    return Promise.resolve(this.requireSessionPermissionModes().get(sessionId)?.mode);
  }

  private requireSessionPermissionModes(): SessionPermissionModeRegistry {
    if (!this.options.sessionPermissionModes) {
      throw new Error('Runtime does not expose the session permission-mode registry.');
    }
    return this.options.sessionPermissionModes;
  }

  /**
   * ACP surface (and daemon RPC): binds a Session's built-in tool policy
   * (session/new, load, resume). The request is ONE validated object —
   * absent fields are absent, never `null` (a positional `undefined`
   * serializes to `null` over JSON and would read as an explicit empty
   * list). An absent `allow` keeps the previous ceiling; an explicit list
   * narrows monotonically; a CHANGING bind under a running Turn is refused
   * with `turn_active`. `servers` names the MCP servers the request carried.
   */
  bindSessionToolPolicy(
    sessionId: string,
    request: { allow?: readonly string[]; servers?: readonly string[] },
    origin: SessionToolPolicyOrigin,
  ): Promise<
    | { ok: true; entry?: SessionToolPolicyWireEntry }
    | { ok: false; error: { code: 'turn_active'; current: SessionToolPolicyWireEntry | null } }
  > {
    const allow = normalizeToolPolicyNames(request.allow, 'allow');
    const servers = normalizeToolPolicyNames(request.servers, 'servers');
    if (origin !== 'new-explicit' && origin !== 'load-explicit' && origin !== 'inherited') {
      throw new Error(`Invalid session tool-policy origin: ${String(origin)}`);
    }
    const result = this.requireSessionToolPolicy().bind(sessionId, allow, origin, servers);
    if (!result.ok) {
      return Promise.resolve({
        ok: false as const,
        error: {
          code: 'turn_active' as const,
          current: result.error.current ? (toWireEntry(result.error.current) ?? null) : null,
        },
      });
    }
    return Promise.resolve({
      ok: true as const,
      ...(result.entry ? { entry: toWireEntry(result.entry) } : {}),
    });
  }

  /** ACP surface: the Session's policy entry (wire view), `undefined` in legacy mode. */
  getSessionToolPolicy(sessionId: string): Promise<SessionToolPolicyWireEntry | undefined> {
    return Promise.resolve(toWireEntry(this.requireSessionToolPolicy().get(sessionId)));
  }

  private requireSessionToolPolicy(): SessionToolPolicyRegistry {
    if (!this.options.sessionToolPolicy) {
      throw new Error('Runtime does not expose the session tool-policy registry.');
    }
    return this.options.sessionToolPolicy;
  }

  setSessionContextStrategy(
    sessionId: string,
    strategy: SessionContextStrategyEntry,
  ): Promise<SessionContextStrategyEntry> {
    if (!this.options.sessionContextStrategies) {
      throw new Error('Runtime does not expose the session context-strategy registry.');
    }
    return Promise.resolve(this.options.sessionContextStrategies.set(sessionId, strategy));
  }

  getSessionContextStrategy(sessionId: string): Promise<SessionContextStrategyEntry | undefined> {
    if (!this.options.sessionContextStrategies) {
      throw new Error('Runtime does not expose the session context-strategy registry.');
    }
    return Promise.resolve(this.options.sessionContextStrategies.get(sessionId));
  }

  getCompactionBuffer(
    sessionId: string,
  ): Promise<import('@mavis/context-compaction').CompactionBufferState | undefined> {
    return this.options.getCompactionBuffer
      ? this.options.getCompactionBuffer(sessionId)
      : Promise.resolve(undefined);
  }

  setPermissionMode(
    input: Parameters<
      NonNullable<LocalRuntimeApplication['configuration']>['setPermissionMode']
    >[0],
  ) {
    return this.requireCapability('configuration', 'Configuration').setPermissionMode(input);
  }

  getDangerousCommandGateEnabled() {
    return this.requireCapability(
      'configuration',
      'Configuration',
    ).getDangerousCommandGateEnabled();
  }

  setDangerousCommandGateEnabled(
    input: Parameters<
      NonNullable<LocalRuntimeApplication['configuration']>['setDangerousCommandGateEnabled']
    >[0],
  ) {
    return this.requireCapability('configuration', 'Configuration').setDangerousCommandGateEnabled(
      input,
    );
  }

  getSandboxFilesystemMode() {
    return this.requireCapability('configuration', 'Configuration').getSandboxFilesystemMode();
  }

  setSandboxFilesystemMode(
    input: Parameters<
      NonNullable<LocalRuntimeApplication['configuration']>['setSandboxFilesystemMode']
    >[0],
  ) {
    return this.requireCapability('configuration', 'Configuration').setSandboxFilesystemMode(input);
  }

  async getPromptSuggestionEnabled(): Promise<boolean | undefined> {
    const config = this.requireCapability('configuration', 'Configuration');
    if (!config.getPromptSuggestionEnabled) return undefined;
    return config.getPromptSuggestionEnabled();
  }

  async setPromptSuggestionEnabled(
    input: boolean | { enabled: boolean },
  ): Promise<boolean | undefined> {
    const config = this.requireCapability('configuration', 'Configuration');
    if (!config.setPromptSuggestionEnabled) return undefined;
    const enabled = typeof input === 'boolean' ? input : input.enabled;
    return config.setPromptSuggestionEnabled({ enabled });
  }

  async getToolSettings(sessionId?: string): Promise<ToolSettings | undefined> {
    const config = this.requireCapability('configuration', 'Configuration');
    return config.getToolSettings?.(sessionId ? { sessionId } : {});
  }

  async setToolSetting(input: {
    id: ToolSettingId;
    enabled: boolean;
    sessionId?: string;
  }): Promise<ToolSettings | undefined> {
    const config = this.requireCapability('configuration', 'Configuration');
    return config.setToolSetting?.(input);
  }

  /**
   * `--minimax-services` / `--no-minimax-services` for one Session in this process; `undefined`
   * states that the client opened the Session without a choice. config.yaml is unchanged.
   */
  async setSessionMinimaxServices(sessionId: string, enabled: boolean | undefined): Promise<void> {
    // Positional `undefined` arrives as `null` over JSON-RPC.
    setSessionMinimaxServicesOverride(sessionId, enabled ?? undefined);
  }

  async getPtcEnabled(): Promise<boolean | undefined> {
    const config = this.requireCapability('configuration', 'Configuration');
    if (!config.getPtcEnabled) return undefined;
    return config.getPtcEnabled();
  }

  async setPtcEnabled(input: boolean | { enabled: boolean }): Promise<boolean | undefined> {
    const config = this.requireCapability('configuration', 'Configuration');
    if (!config.setPtcEnabled) return undefined;
    const enabled = typeof input === 'boolean' ? input : input.enabled;
    return config.setPtcEnabled({ enabled });
  }

  async getPtcMode(): Promise<{
    readonly enabled: boolean;
    readonly launchOverride: boolean;
  }> {
    if (this.options.ptcMode) {
      return this.options.ptcMode.getPtcMode();
    }
    return {
      enabled: this.fallbackPtcOverride ?? false,
      launchOverride: this.fallbackPtcLaunchOverride,
    };
  }

  async setPtcMode(
    enabled: boolean,
    options?: { readonly launchOverride?: boolean },
  ): Promise<boolean> {
    if (this.options.ptcMode) {
      return this.options.ptcMode.setPtcMode(enabled, options);
    }
    this.fallbackPtcOverride = enabled;
    if (options?.launchOverride === true) {
      this.fallbackPtcLaunchOverride = true;
    }
    return enabled;
  }

  /** Returns the explicit per-session PTC override, or `undefined` when unset. */
  async getSessionPtcMode(sessionId: string): Promise<boolean | undefined> {
    if (this.options.sessionPtcModes) {
      return this.options.sessionPtcModes.get(sessionId);
    }
    return this.fallbackSessionPtcModes.get(sessionId);
  }

  /**
   * Sets or clears a session-scoped PTC override without mutating daemon-wide
   * `ptcMode` or `config.yaml`, returning the session's effective enabled state.
   */
  async setSessionPtcMode(sessionId: string, enabled: boolean | undefined): Promise<boolean> {
    // Positional `undefined` arrives as `null` over JSON-RPC.
    const normalized = enabled == null ? undefined : enabled;
    if (this.options.sessionPtcModes) {
      this.options.sessionPtcModes.set(sessionId, normalized);
    } else if (normalized === undefined) {
      this.fallbackSessionPtcModes.delete(sessionId);
    } else {
      this.fallbackSessionPtcModes.set(sessionId, normalized);
    }
    if (normalized !== undefined) return normalized;
    return (await this.getPtcMode()).enabled;
  }

  async getAdvisorEnabled(): Promise<boolean> {
    const config = this.requireCapability('configuration', 'Configuration');
    if (!config.getAdvisorEnabled) return false;
    return config.getAdvisorEnabled();
  }

  async setAdvisorEnabled(input: boolean | { enabled: boolean }): Promise<boolean> {
    const config = this.requireCapability('configuration', 'Configuration');
    if (!config.setAdvisorEnabled) {
      throw new Error('Runtime does not support toggling advisor.enabled.');
    }
    const enabled = typeof input === 'boolean' ? input : input.enabled;
    return config.setAdvisorEnabled({ enabled });
  }

  /** Undefined when this host cannot read the per-Session subagent concurrency limit. */
  getSubagentConcurrencyLimit(): Promise<number> | undefined {
    return this.options.application.configuration?.getSubagentConcurrencyLimit?.();
  }

  /** Undefined when this host cannot persist the per-Session subagent concurrency limit. */
  setSubagentConcurrencyLimit(limit: number): Promise<number> | undefined {
    return this.options.application.configuration?.setSubagentConcurrencyLimit?.({ limit });
  }

  listModels(input?: Parameters<NonNullable<LocalRuntimeApplication['models']>['list']>[0]) {
    return this.requireCapability('models', 'Model').list(input);
  }

  selectModel(input: Parameters<NonNullable<LocalRuntimeApplication['models']>['select']>[0]) {
    return this.requireCapability('models', 'Model').select(input);
  }

  /** The advisor ListModels carries: the Session's with `sessionId`, else the default. */
  getAdvisor(input?: Parameters<NonNullable<LocalRuntimeApplication['models']>['getAdvisor']>[0]) {
    return this.requireCapability('models', 'Model').getAdvisor(input);
  }

  selectAdvisor(
    input: Parameters<NonNullable<LocalRuntimeApplication['models']>['selectAdvisor']>[0],
  ) {
    return this.requireCapability('models', 'Model').selectAdvisor(input);
  }

  /** Resolves false when the host has no model-favorite store. */
  async setModelFavorite(
    input: Parameters<
      NonNullable<NonNullable<LocalRuntimeApplication['models']>['setFavorite']>
    >[0],
  ): Promise<boolean> {
    const models = this.requireCapability('models', 'Model');
    if (!models.setFavorite) return false;
    return models.setFavorite(input);
  }

  listUserModelProviders() {
    return this.requireCapability('modelProviders', 'Model Provider').listUser();
  }

  /** Synchronous: false when this build does not ship agent model access (`beta.modelAccess`). */
  hasModelAccess(): boolean {
    return this.options.application.modelAccess !== undefined;
  }

  getModelAccess(): NonNullable<LocalRuntimeApplication['modelAccess']> {
    return this.requireCapability('modelAccess', 'Model Access');
  }

  listProviderPresets() {
    return this.requireCapability('modelProviders', 'Model Provider').listProviderPresets();
  }

  getCodexOAuthStatus() {
    return this.requireCapability('modelProviders', 'Model Provider').getCodexOAuthStatus();
  }

  startCodexOAuthLogin(
    options?: Parameters<
      NonNullable<LocalRuntimeApplication['modelProviders']>['startCodexOAuthLogin']
    >[0],
  ) {
    return this.requireCapability('modelProviders', 'Model Provider').startCodexOAuthLogin(options);
  }
  cancelCodexOAuthLogin(loginId: string) {
    return this.requireCapability('modelProviders', 'Model Provider').cancelCodexOAuthLogin(
      loginId,
    );
  }

  getMiniMaxApiKeyStatus() {
    return this.requireCapability('modelProviders', 'Model Provider').getMiniMaxApiKeyStatus();
  }

  getMiniMaxModelSource() {
    return this.requireCapability('modelProviders', 'Model Provider').getMiniMaxModelSource();
  }

  setMiniMaxModelSource(
    input: Parameters<
      NonNullable<LocalRuntimeApplication['modelProviders']>['setMiniMaxModelSource']
    >[0],
  ) {
    return this.requireCapability('modelProviders', 'Model Provider').setMiniMaxModelSource(input);
  }

  upsertMiniMaxApiKey(
    input: Parameters<
      NonNullable<LocalRuntimeApplication['modelProviders']>['upsertMiniMaxApiKey']
    >[0],
  ) {
    return this.requireCapability('modelProviders', 'Model Provider').upsertMiniMaxApiKey(input);
  }

  createUserModelProvider(
    input: Parameters<NonNullable<LocalRuntimeApplication['modelProviders']>['create']>[0],
  ) {
    return this.requireCapability('modelProviders', 'Model Provider').create(input);
  }

  discoverUserModelsCandidate(
    input: Parameters<
      NonNullable<LocalRuntimeApplication['modelProviders']>['discoverCandidate']
    >[0],
  ) {
    return this.requireCapability('modelProviders', 'Model Provider').discoverCandidate(input);
  }

  saveUserModelProviderCandidate(
    input: Parameters<NonNullable<LocalRuntimeApplication['modelProviders']>['saveCandidate']>[0],
  ) {
    return this.requireCapability('modelProviders', 'Model Provider').saveCandidate(input);
  }

  updateUserModelProvider(
    input: Parameters<NonNullable<LocalRuntimeApplication['modelProviders']>['update']>[0],
  ) {
    return this.requireCapability('modelProviders', 'Model Provider').update(input);
  }

  deleteUserModelProvider(
    input: Parameters<NonNullable<LocalRuntimeApplication['modelProviders']>['delete']>[0],
  ) {
    return this.requireCapability('modelProviders', 'Model Provider').delete(input);
  }

  testUserModelProvider(
    input: Parameters<NonNullable<LocalRuntimeApplication['modelProviders']>['testProvider']>[0],
  ) {
    return this.requireCapability('modelProviders', 'Model Provider').testProvider(input);
  }

  testUserModel(
    input: Parameters<NonNullable<LocalRuntimeApplication['modelProviders']>['testModel']>[0],
  ) {
    return this.requireCapability('modelProviders', 'Model Provider').testModel(input);
  }

  testUserModelApiKey(
    input: Parameters<NonNullable<LocalRuntimeApplication['modelProviders']>['testApiKey']>[0],
  ) {
    return this.requireCapability('modelProviders', 'Model Provider').testApiKey(input);
  }

  unrestUserModelApiKey(
    input: Parameters<NonNullable<LocalRuntimeApplication['modelProviders']>['unrestApiKey']>[0],
  ) {
    return this.requireCapability('modelProviders', 'Model Provider').unrestApiKey(input);
  }

  listSkills(input: Parameters<LocalRuntimeApplication['skills']['listSkills']>[0]) {
    return this.options.application.skills.listSkills(input);
  }

  listRuntimeSkills(input: Parameters<LocalRuntimeApplication['skills']['listRuntimeSkills']>[0]) {
    return this.options.application.skills.listRuntimeSkills(input);
  }

  setSkillEnabled(
    input: Parameters<LocalRuntimeApplication['skills']['setSkillEnabled']>[0],
    enabled: Parameters<LocalRuntimeApplication['skills']['setSkillEnabled']>[1],
  ) {
    return this.options.application.skills.setSkillEnabled(input, enabled);
  }

  /** Quiescence snapshot of a session tree, the same evaluation contract the Desktop route serves. */
  getSessionActivity(
    req: GetSessionActivityReq,
    ctx: ProcessLocalContext = {},
  ): Promise<GetSessionActivityResp> {
    const activity = this.options.sessionActivity;
    if (!activity) throw new Error('Runtime does not expose Session Activity.');
    return activity.getSessionActivity(ctx, req);
  }

  listBackgroundTasks(
    input: Parameters<NonNullable<LocalRuntimeApplication['backgroundTasks']>['list']>[0],
  ): ReturnType<NonNullable<LocalRuntimeApplication['backgroundTasks']>['list']> {
    return this.requireCapability('backgroundTasks', 'Background Task').list(input);
  }

  async listMcpServers(input: { keyword?: string; sessionId?: string }) {
    const mcp = this.requireCapability('mcp', 'MCP');
    const context = input.sessionId ? await this.projectMcpContext(input.sessionId) : undefined;
    return mcp.listMcpCapabilities
      ? mcp.listMcpCapabilities({ keyword: input.keyword, context })
      : mcp.listLocalMcpServers(input);
  }

  private requireBunny(): CliBunnyPort {
    const bunny = this.options.bunny;
    if (!bunny) throw new Error('Runtime does not expose Bunny.');
    return bunny;
  }

  private requireQuestionnaires(): NonNullable<LocalRuntimeApplication['questionnaires']> {
    const questionnaires = this.options.application.questionnaires;
    if (!questionnaires) throw new Error('Runtime does not expose Questionnaire Application.');
    return questionnaires;
  }

  private requirePermissions(): NonNullable<LocalRuntimeApplication['permissions']> {
    const permissions = this.options.application.permissions;
    if (!permissions) throw new Error('Runtime does not expose Permission Application.');
    return permissions;
  }

  private requireCapability<Key extends keyof LocalRuntimeApplication>(
    key: Key,
    label: string,
  ): NonNullable<LocalRuntimeApplication[Key]> {
    const capability = this.options.application[key];
    if (!capability) throw new Error(`Runtime does not expose ${label} Application.`);
    return capability as NonNullable<LocalRuntimeApplication[Key]>;
  }
}

/** The registry's Set entry as the JSON-safe wire view. */
function toWireEntry(
  entry:
    | {
        readonly allow: ReadonlySet<string>;
        readonly servers: ReadonlySet<string>;
        readonly origin: SessionToolPolicyOrigin;
      }
    | undefined,
): SessionToolPolicyWireEntry | undefined {
  return entry === undefined
    ? undefined
    : { allow: [...entry.allow], servers: [...entry.servers], origin: entry.origin };
}

/**
 * One bind-request field over the wire: `undefined`/`null` mean ABSENT (the
 * JSON encoding of a positional `undefined`), anything but an array of
 * non-empty strings is refused.
 */
function normalizeToolPolicyNames(value: unknown, label: string): readonly string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((name) => typeof name !== 'string' || !name)) {
    throw new Error(`Invalid session tool-policy ${label}: expected an array of tool names`);
  }
  return value as readonly string[];
}
