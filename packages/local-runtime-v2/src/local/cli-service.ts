import type {
  SessionLookupInput as GetSessionReq,
  SessionLookupResult as GetSessionResp,
  SessionTreeInput as GetSessionTreeReq,
  SessionTreePage as GetSessionTreeResp,
  ListSessionsInput as ListSessionsReq,
  SessionPage as ListSessionsResp,
} from "../application/session/query-contract.js";
import type {
  AbortSessionInput as AbortSessionReq,
  AbortSessionResult as AbortSessionResp,
  ArchiveSessionInput as ArchiveSessionReq,
  ArchiveSessionResult as ArchiveSessionResp,
  CreateSessionInput as CreateSessionReq,
  CreateSessionResult as CreateSessionResp,
  DeleteSessionInput as DeleteSessionReq,
  DeleteSessionResult as DeleteSessionResp,
  DeleteQueueItemInput as DeleteQueueItemReq,
  DeleteQueueItemResult as DeleteQueueItemResp,
  EditSessionMessageInput as EditSessionMessageReq,
  EditSessionMessageResult as EditSessionMessageResp,
  EnqueueMessageInput as EnqueueMessageReq,
  EnqueueMessageResult as EnqueueMessageResp,
  ForkSessionInput as ForkSessionReq,
  ForkSessionResult as ForkSessionResp,
  GetLatestPlanReviewInput as GetLatestPlanReviewReq,
  GetMessagesInput as GetMessagesReq,
  GetMessagesResult as GetMessagesResp,
  GetQuestionnaireResult as GetQuestionnaireResp,
  GetPendingQuestionnaireInput as GetPendingQuestionnaireReq,
  GetPendingQuestionnaireResult as GetPendingQuestionnaireResp,
  GetPeekContextInput as GetPeekContextReq,
  GetPeekContextResult as GetPeekContextResp,
  GetQueueItemInput as GetQueueItemReq,
  GetQueueItemResult as GetQueueItemResp,
  GetSessionActivityInput as GetSessionActivityReq,
  GetSessionActivityResult as GetSessionActivityResp,
  GetSessionForkOptionsInput as GetSessionForkOptionsReq,
  GetSessionForkOptionsResult as GetSessionForkOptionsResp,
  GetSessionUsageInput as GetSessionUsageReq,
  GetSessionUsageResult as GetSessionUsageResp,
  SessionTokenUsageSummaryView,
  GetSessionRewindPreviewInput as GetSessionRewindPreviewReq,
  GetSessionRewindPreviewResult as GetSessionRewindPreviewResp,
  ListSessionInputSummariesInput as ListSessionInputSummariesReq,
  ListSessionInputSummariesResult as ListSessionInputSummariesResp,
  ListQueueMessagesInput as ListQueueMessagesReq,
  ListQueueMessagesResult as ListQueueMessagesResp,
  ListPendingPermissionsInput as ListPendingPermissionsReq,
  ListPendingPermissionsResult as ListPendingPermissionsResp,
  ListInstalledPluginsInput as ListInstalledPluginsReq,
  ListInstalledPluginsResult as ListInstalledPluginsResp,
  ListMarketplacePluginsInput as ListMarketplacePluginsReq,
  ListMarketplacePluginsResult as ListMarketplacePluginsResp,
  ReorderQueueInput as ReorderQueueReq,
  ReorderQueueResult as ReorderQueueResp,
  RewindSessionInput as RewindSessionReq,
  RewindSessionResult as RewindSessionResp,
  RequestCompactionInput as RequestCompactionReq,
  RequestCompactionResult as RequestCompactionResp,
  MutatePluginInput as MutatePluginReq,
  MutatePluginResult as MutatePluginResp,
  ReplyPermissionInput as ReplyPermissionReq,
  ReplyPermissionResult as ReplyPermissionResp,
  ReplyQuestionnaireInput as ReplyQuestionnaireReq,
  ReplyQuestionnaireResult as ReplyQuestionnaireResp,
  DismissQuestionnaireInput as DismissQuestionnaireReq,
  DismissQuestionnaireResult as DismissQuestionnaireResp,
  ResumeSessionInput as ResumeSessionReq,
  SteerSessionInput as SteerSessionReq,
  SteerSessionResult as SteerSessionResp,
  SessionStreamErrorBody,
  SessionStreamFrameView,
  UpdateQueueItemInput as UpdateQueueItemReq,
  UpdateQueueItemResult as UpdateQueueItemResp,
  UpdateSessionInput as UpdateSessionReq,
  UpdateSessionResult as UpdateSessionResp,
} from "@mavis/protocol/local";
import {
  PermissionReply,
  QuestionnairePurpose,
  QuestionnaireSelectionMode,
  QuestionnaireStatus,
} from "@mavis/protocol/local";
import type { ConversationSteerInput } from "@mavis/conversation-contract";
import type {
  ProcessLocalContext,
  ProcessLocalStreamResult,
} from "@mavis/conversation-contract";

import type {
  CliArtifactPage,
  CliArtifactQuery,
  CliBunnyAssignment,
  CliBunnyAssignmentPort,
  CliBunnySpace,
  CliDispatchedTaskSession,
  CliSessionSystemPort,
} from "./cli-contract.js";
export type {
  CliArtifactPage,
  CliArtifactQuery,
  CliBunnyAssignment,
  CliBunnySpace,
  CliDispatchedTaskSession,
} from "./cli-contract.js";
import type {
  ConversationApplication,
  ConversationSendMessageRequest,
  ConversationSendOptions,
} from "../application/conversation/conversation-application.js";
import type { TurnStatusSnapshot } from "../application/conversation/conversation-application.js";
import type { RuntimeApplications } from "../application/initialize.js";
import type { SessionCreateOptions } from "../application/session/lifecycle-application.js";
import type {
  LocalRuntimeApplication,
  McpAuthStartResult,
  McpAuthStateView,
  McpAuthTarget,
  McpAuthTestResult,
} from "../application/session/process-local-application-contract.js";
import type { SessionActivityApplication } from "../application/session/activity-application.js";
import type {
  SessionPermissionMode,
  SessionPermissionModeEntry,
  SessionPermissionModeRegistry,
  SetModeResult,
} from "../service/permission/session-permission-mode.js";
import type {
  SessionToolPolicyOrigin,
  SessionToolPolicyRegistry,
  SessionToolPolicyWireEntry,
} from "../service/permission/session-tool-policy.js";
import type {
  SessionContextStrategyEntry,
  SessionContextStrategyRegistry,
} from "../service/turn-system/session-strategy.js";
import type { SessionPtcModeRegistry } from "../service/turn-system/agent-host/codemode-gate.js";
import type { StorageSmartCleanupPort } from "../background-runtime.js";
import { validateProtectedSessionIds } from "../infra/storage-retention/index.js";

export interface CliServicePtcModeControl {
  getPtcMode(): { readonly enabled: boolean; readonly launchOverride: boolean };
  setPtcMode(
    enabled: boolean,
    options?: { readonly launchOverride?: boolean },
  ): boolean;
}

export interface CliBunnyViewState {
  readonly panelOpen: boolean;
  readonly spaceId?: string;
  readonly reportedAtMs: number;
}

interface CliBunnyPort {
  ensure(): Promise<{ bunny: { agentName: string; mainSessionId: string } }>;
  viewState(): CliBunnyViewState | undefined;
  reportViewState(input: Omit<CliBunnyViewState, "reportedAtMs">): void;
}

interface CliBunnyWorklinePort {
  list(): Promise<readonly { id: string; name: string }[]>;
}

export interface CliProcessDrain {
  readonly activeTurnCount: number;
  readonly pendingAdmissionCount: number;
  readonly activeBackgroundTaskCount: number;
  readonly idle: Promise<void>;
}

export type CliIdleDrainAttempt =
  | { readonly acquired: true; readonly drain: CliProcessDrain }
  | {
      readonly acquired: false;
      readonly activeTurnCount: number;
      readonly pendingAdmissionCount: number;
      readonly activeBackgroundTaskCount: number;
    };

interface CliProcessLifecycleDrainLike {
  readonly activeTurnCount: number;
  readonly pendingAdmissionCount: number;
  readonly activeBackgroundTaskCount?: number;
  readonly idle: Promise<void>;
}

type CliProcessLifecycleIdleAttemptLike =
  | { readonly acquired: true; readonly drain: CliProcessLifecycleDrainLike }
  | {
      readonly acquired: false;
      readonly activeTurnCount: number;
      readonly pendingAdmissionCount: number;
      readonly activeBackgroundTaskCount?: number;
    };

interface CliProcessLifecyclePort {
  beginDrain(): CliProcessLifecycleDrainLike;
  tryBeginDrainIfIdle(): CliProcessLifecycleIdleAttemptLike;
}

export interface CliServiceOptions {
  readonly applications: RuntimeApplications;
  readonly application: LocalRuntimeApplication;
  readonly conversation: ConversationApplication;
  readonly turnSystem?: { readonly processLifecycle?: CliProcessLifecyclePort };
  readonly bunny?: CliBunnyPort;
  readonly worklines?: CliBunnyWorklinePort;
  readonly assignments?: CliBunnyAssignmentPort;
  readonly sessionSystem?: CliSessionSystemPort;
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
  ) => Promise<import("@mavis/context-compaction").CompactionBufferState | undefined>;
  /** Manual storage retention & smart cleanup surface (process-local, no HTTP). */
  readonly storageSmartCleanup?: StorageSmartCleanupPort;
}

export type CliSendMessageReq = ConversationSendMessageRequest;
export type CliSendMessageOptions = ConversationSendOptions;
export type {
  SessionToolPolicyOrigin,
  SessionToolPolicyWireEntry,
} from "../service/permission/session-tool-policy.js";

/** In-process CLI entry point: call local Application directly, without HTTP or RPC envelopes. */
export class CliService {
  private fallbackPtcOverride?: boolean;
  private fallbackPtcLaunchOverride = false;
  private readonly fallbackSessionPtcModes = new Map<string, boolean>();

  constructor(private readonly options: CliServiceOptions) {}

  get pluginHookSessions(): LocalRuntimeApplication["pluginHookSessions"] {
    return this.options.application.pluginHookSessions;
  }

  async markNextPluginHookSessionStart(
    sessionId: string,
    source: "clear" | "fork",
  ): Promise<void> {
    this.options.application.pluginHookSessions?.markNextSessionStart(
      sessionId,
      source,
    );
  }

  async abortPluginHookSessionTurn(sessionId: string): Promise<void> {
    await this.options.application.pluginHookSessions?.abortSessionTurn(
      sessionId,
    );
  }

  async endPluginHookSession(
    sessionId: string,
    reason: "clear" | "archive" | "resume_other",
  ): Promise<void> {
    await this.options.application.pluginHookSessions?.endSession(
      sessionId,
      reason,
    );
  }

  listSessions(
    req: ListSessionsReq,
    ctx: ProcessLocalContext = {},
  ): Promise<ListSessionsResp> {
    return this.options.applications.session.query.listSessions(ctx, req);
  }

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
      Parameters<NonNullable<LocalRuntimeApplication["mcp"]>["configureSessionServers"]>[0],
      "sessionCwd"
    >,
  ): Promise<void> {
    const mcp = this.requireCapability("mcp", "MCP");
    const { session } = await this.getSession({ id: req.sessionId });
    return mcp.configureSessionServers({ ...req, sessionCwd: session.workspaceDir });
  }

  async inspectProjectMcp(sessionId: string) {
    return this.requireCapability("mcp", "MCP").inspectProjectMcp(
      await this.projectMcpContext(sessionId),
    );
  }

  async inspectProjectMcpByWorkspace(workspaceRoot: string) {
    return this.requireCapability("mcp", "MCP").inspectProjectMcpByWorkspace(workspaceRoot);
  }

  async approveProjectMcp(input: {
    sessionId?: string;
    workspaceRoot?: string;
    serverName: string;
    expectedEntryDigest?: string;
  }) {
    const mcp = this.requireCapability("mcp", "MCP");
    const workspaceRoot = input.workspaceRoot?.trim()
      ? input.workspaceRoot
      : input.sessionId
        ? (await this.projectMcpContext(input.sessionId)).workspaceRoot
        : undefined;
    if (!workspaceRoot) {
      throw new Error("Project MCP approval requires a workspace or session.");
    }
    return mcp.approveProjectMcp({
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      workspaceRoot,
      serverName: input.serverName,
      ...(input.expectedEntryDigest !== undefined
        ? { expectedEntryDigest: input.expectedEntryDigest }
        : {}),
    });
  }

  async revokeProjectMcp(input: {
    sessionId?: string;
    workspaceRoot?: string;
    serverName: string;
  }) {
    const mcp = this.requireCapability("mcp", "MCP");
    const workspaceRoot = input.workspaceRoot?.trim()
      ? input.workspaceRoot
      : input.sessionId
        ? (await this.projectMcpContext(input.sessionId)).workspaceRoot
        : undefined;
    if (!workspaceRoot) {
      throw new Error("Project MCP revocation requires a workspace or session.");
    }
    return mcp.revokeProjectMcp({
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      workspaceRoot,
      serverName: input.serverName,
    });
  }

  private async projectMcpContext(sessionId: string) {
    const result = await this.getSession({ id: sessionId });
    const workspaceRoot = result.session?.workspaceDir;
    if (!workspaceRoot)
      throw new Error("Session has no workspace for project MCP.");
    return { sessionId, workspaceRoot };
  }

  async listMcpAuthStates(input: {
    sessionId?: string;
    workspaceRoot?: string;
  }): Promise<{ states: McpAuthStateView[] }> {
    const mcpAuth = this.requireCapability("mcpAuth", "MCP Auth");
    const context =
      input.sessionId && !input.workspaceRoot
        ? await this.projectMcpContext(input.sessionId)
        : input;
    return { states: await mcpAuth.listStates(context) };
  }

  testMcpAuthTarget(target: McpAuthTarget): Promise<McpAuthTestResult> {
    return this.requireCapability("mcpAuth", "MCP Auth").test(target);
  }

  /** Alias for `testMcpAuthTarget`, preserved for daemon RPC / `mcoded` compatibility. */
  testMcpAuth(target: McpAuthTarget): Promise<McpAuthTestResult> {
    return this.testMcpAuthTarget(target);
  }

  startMcpAuth(target: McpAuthTarget, options?: { force?: boolean }): Promise<McpAuthStartResult> {
    return this.requireCapability("mcpAuth", "MCP Auth").start(target, options);
  }

  cancelMcpAuth(attemptId: string): Promise<boolean> {
    return this.requireCapability("mcpAuth", "MCP Auth").cancel(attemptId);
  }

  completeMcpAuth(
    attemptId: string,
    callbackUrl: string,
  ): Promise<{ state: McpAuthStateView; errorCode?: string }> {
    return this.requireCapability("mcpAuth", "MCP Auth").complete(attemptId, callbackUrl);
  }

  clearMcpAuth(target: McpAuthTarget): Promise<{ state: McpAuthStateView; revoked: boolean }> {
    return this.requireCapability("mcpAuth", "MCP Auth").clear(target);
  }

  setMcpUserClientSecret(serverName: string, secret: string | undefined): Promise<boolean> {
    return this.requireCapability("mcpAuth", "MCP Auth").setUserClientSecret(serverName, secret);
  }

  clearSessionMcpServers(sessionId: string): Promise<void> {
    return this.requireCapability("mcp", "MCP").clearSessionServers(sessionId);
  }

  getSession(
    req: GetSessionReq,
    ctx: ProcessLocalContext = {},
  ): Promise<GetSessionResp> {
    return this.options.applications.session.query.getSession(ctx, req);
  }

  getSessionTree(
    req: GetSessionTreeReq,
    ctx: ProcessLocalContext = {},
  ): Promise<GetSessionTreeResp> {
    return this.options.applications.session.query.getSessionTree(ctx, req);
  }

  updateSession(
    req: UpdateSessionReq,
    ctx: ProcessLocalContext = {},
  ): Promise<UpdateSessionResp> {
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

  getMessages(
    req: GetMessagesReq,
    ctx: ProcessLocalContext = {},
  ): Promise<GetMessagesResp> {
    return this.options.applications.session.content.getMessages(ctx, req);
  }

  listSessionInputSummaries(
    req: ListSessionInputSummariesReq,
    ctx: ProcessLocalContext = {},
  ): Promise<ListSessionInputSummariesResp> {
    return this.options.applications.session.content.listSessionInputSummaries(
      ctx,
      req,
    );
  }

  getSessionForkOptions(
    req: GetSessionForkOptionsReq,
    ctx: ProcessLocalContext = {},
  ): Promise<GetSessionForkOptionsResp> {
    return this.options.applications.session.conversationMutation.getSessionForkOptions(
      ctx,
      req,
    );
  }

  forkSession(
    req: ForkSessionReq,
    ctx: ProcessLocalContext = {},
  ): Promise<ForkSessionResp> {
    return this.options.applications.session.conversationMutation.forkSession(
      ctx,
      req,
    );
  }

  getSessionRewindPreview(
    req: GetSessionRewindPreviewReq,
    ctx: ProcessLocalContext = {},
  ): Promise<GetSessionRewindPreviewResp> {
    return this.options.applications.session.conversationMutation.getSessionRewindPreview(
      ctx,
      req,
    );
  }

  rewindSession(
    req: RewindSessionReq,
    ctx: ProcessLocalContext = {},
  ): Promise<RewindSessionResp> {
    return this.options.applications.session.conversationMutation.rewindSession(
      ctx,
      req,
    );
  }

  editSessionMessage(
    req: EditSessionMessageReq,
    ctx: ProcessLocalContext = {},
  ): Promise<EditSessionMessageResp> {
    return this.options.applications.session.conversationMutation.editSessionMessage(
      ctx,
      req,
    );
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
    return this.options.applications.session.content.getSessionUsageSummary(
      ctx,
      req,
    );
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
  ): Promise<
    ProcessLocalStreamResult<SessionStreamFrameView, SessionStreamErrorBody>
  > {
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
  ): Promise<
    ProcessLocalStreamResult<SessionStreamFrameView, SessionStreamErrorBody>
  > {
    return this.options.conversation.resumeSession(ctx, req);
  }

  abortSession(
    req: AbortSessionReq,
    ctx: ProcessLocalContext = {},
  ): Promise<AbortSessionResp> {
    return this.options.conversation.abortSession(ctx, req);
  }

  steerSession(
    req: SteerSessionReq,
    ctx: ProcessLocalContext = {},
  ): Promise<SteerSessionResp> {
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
    const request = await questionnaires.getPending({
      agentName: req.name,
      sessionId: req.sessionId,
    });
    return request ? { request: toQuestionnaireRequestView(request) } : {};
  }

  async getLatestPlanReview(
    req: GetLatestPlanReviewReq,
    ctx: ProcessLocalContext = {},
  ): Promise<GetQuestionnaireResp> {
    void ctx;
    const request = await this.requireQuestionnaires().getLatestPlanReview({
      agentName: req.name,
      sessionId: req.sessionId,
    });
    return request ? { request: toQuestionnaireRequestView(request) } : {};
  }

  getPlanModeCapabilities(): { readonly entryEnabled: boolean } {
    return {
      entryEnabled: this.requireCapability("plan", "Plan").isEntryEnabled(),
    };
  }

  async replyQuestionnaire(
    req: ReplyQuestionnaireReq,
    ctx: ProcessLocalContext = {},
  ): Promise<ReplyQuestionnaireResp> {
    void ctx;
    return this.requireQuestionnaires().reply({
      agentName: req.name,
      requestId: req.requestId,
      answers: req.answers.map((answer) => ({
        stepId: answer.stepId,
        selectedOptionIds: answer.selectedOptionIds ?? [],
        selectedOther: answer.selectedOther === true,
        ...(answer.otherText ? { otherText: answer.otherText } : {}),
        ...(answer.skipped === true ? { skipped: true } : {}),
      })),
      submittedAt: req.submittedAt ?? Date.now(),
    });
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
        ...(request.toolInput !== undefined
          ? { toolInput: request.toolInput }
          : {}),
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

  getQueueItem(
    req: GetQueueItemReq,
    ctx: ProcessLocalContext = {},
  ): Promise<GetQueueItemResp> {
    return this.options.applications.queue.getQueueItem(ctx, req);
  }

  updateQueueItem(
    req: UpdateQueueItemReq,
    ctx: ProcessLocalContext = {},
  ): Promise<UpdateQueueItemResp> {
    return this.options.applications.queue.updateQueueItem(ctx, req);
  }

  reorderQueue(
    req: ReorderQueueReq,
    ctx: ProcessLocalContext = {},
  ): Promise<ReorderQueueResp> {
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

  watchEvents(signal?: AbortSignal) {
    return this.options.application.events.watch(signal);
  }

  watchSessionUsageCommits(signal?: AbortSignal): AsyncGenerator<string> {
    return this.requireCapability("usage", "Usage").watchCommits(signal);
  }

  isGoalEnabled(): boolean {
    return this.requireCapability("goals", "Goal").isEnabled();
  }

  getGoal(sessionId: string) {
    return this.requireCapability("goals", "Goal").get(sessionId);
  }

  createGoal(
    input: Parameters<
      NonNullable<LocalRuntimeApplication["goals"]>["create"]
    >[0],
  ) {
    return this.requireCapability("goals", "Goal").create(input);
  }

  patchGoal(
    sessionId: string,
    patch: Parameters<
      NonNullable<LocalRuntimeApplication["goals"]>["patch"]
    >[1],
  ) {
    return this.requireCapability("goals", "Goal").patch(sessionId, patch);
  }

  clearGoal(sessionId: string) {
    return this.requireCapability("goals", "Goal").clear(sessionId);
  }

  recoverGoalOnSessionAttach(sessionId: string) {
    return (
      this.requireCapability("goals", "Goal").recoverOnSessionAttach?.(
        sessionId,
      ) ?? Promise.resolve(undefined)
    );
  }

  getWorkspaceGitMetadata(workspaceDir: string) {
    return this.requireCapability("workspace", "Workspace").git.getMetadata(
      workspaceDir,
    );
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
    const git = this.requireCapability("workspace", "Workspace").git;
    if (!git.getReviewLink) return Promise.resolve(undefined);
    return git.getReviewLink(workspaceDir, branch);
  }

  listWorkspaceFileTree(
    input: Parameters<
      NonNullable<
        NonNullable<LocalRuntimeApplication["workspace"]>["listFileTree"]
      >
    >[0],
  ) {
    const listFileTree = this.requireCapability(
      "workspace",
      "Workspace",
    ).listFileTree;
    if (!listFileTree)
      throw new Error("Runtime does not expose Workspace file-tree reads.");
    return listFileTree(input);
  }

  searchWorkspaceFiles(
    input: Parameters<
      NonNullable<
        NonNullable<LocalRuntimeApplication["workspace"]>["searchFiles"]
      >
    >[0],
  ) {
    const searchFiles = this.requireCapability(
      "workspace",
      "Workspace",
    ).searchFiles;
    if (!searchFiles)
      throw new Error("Runtime does not expose Workspace file search.");
    return searchFiles(input);
  }

  getAccountStatus(
    input?: Parameters<
      NonNullable<LocalRuntimeApplication["account"]>["getStatus"]
    >[0],
  ) {
    return this.requireCapability("account", "Account").getStatus(input);
  }

  getRuntimeDiagnostics() {
    return this.requireCapability(
      "diagnostics",
      "Diagnostics",
    ).getRuntimeSnapshot();
  }

  collectSessionReport(sessionId: string) {
    const diagnostics = this.requireCapability("diagnostics", "Diagnostics");
    if (!diagnostics.collectSessionReport) {
      throw new Error("Runtime does not expose Session report diagnostics.");
    }
    return diagnostics.collectSessionReport(sessionId);
  }

  previewSmartCleanup() {
    const cleanup = this.options.storageSmartCleanup;
    if (!cleanup) {
      throw new Error("Runtime does not expose storage smart cleanup.");
    }
    return cleanup.preview();
  }

  runSmartCleanup(input?: {
    readonly protectedSessionIds?: readonly string[];
    readonly signal?: AbortSignal;
  }) {
    const cleanup = this.options.storageSmartCleanup;
    if (!cleanup) {
      throw new Error("Runtime does not expose storage smart cleanup.");
    }
    const protectedSessionIds = validateProtectedSessionIds(
      input?.protectedSessionIds,
    );
    return cleanup.run(input?.signal, protectedSessionIds);
  }

  getInstructionSources(input: { workspaceDir: string }) {
    return this.requireCapability("instructions", "Instructions").listSources(
      input,
    );
  }

  refreshPlugins(): Promise<void> {
    return this.options.application.plugins.refresh();
  }

  listMarketplacePlugins(
    req: ListMarketplacePluginsReq,
  ): Promise<ListMarketplacePluginsResp> {
    return this.options.application.plugins.listMarketplacePlugins(req);
  }

  listInstalledPlugins(
    req: ListInstalledPluginsReq,
  ): Promise<ListInstalledPluginsResp> {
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

  getPermissionMode() {
    return this.requireCapability(
      "configuration",
      "Configuration",
    ).getPermissionMode();
  }

  /**
   * §2.2 ACP surface: binds a Session's permission mode (session/new, load,
   * resume). Sets the mode and lifts the lock; refuses a DIFFERENT mode while
   * a Turn is active in the Session.
   */
  bindSessionPermissionMode(
    sessionId: string,
    mode: SessionPermissionMode,
    origin: SessionPermissionModeEntry["origin"],
  ): Promise<SetModeResult> {
    return Promise.resolve(
      this.requireSessionPermissionModes().bind(sessionId, mode, origin),
    );
  }

  /**
   * §2.2 ACP surface: set_config_option — same mode is a no-op ok; another
   * mode after the first accepted Turn is refused with the current value.
   */
  setSessionPermissionMode(
    sessionId: string,
    mode: SessionPermissionMode,
  ): Promise<SetModeResult> {
    return Promise.resolve(
      this.requireSessionPermissionModes().set(sessionId, mode),
    );
  }

  /** §2.2 ACP surface: the Session's bound mode, `undefined` without an entry. */
  getSessionPermissionMode(
    sessionId: string,
  ): Promise<SessionPermissionMode | undefined> {
    return Promise.resolve(
      this.requireSessionPermissionModes().get(sessionId)?.mode,
    );
  }

  private requireSessionPermissionModes(): SessionPermissionModeRegistry {
    if (!this.options.sessionPermissionModes) {
      throw new Error("Runtime does not expose the session permission-mode registry.");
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
    | { ok: false; error: { code: "turn_active"; current: SessionToolPolicyWireEntry | null } }
  > {
    const allow = normalizeToolPolicyNames(request.allow, "allow");
    const servers = normalizeToolPolicyNames(request.servers, "servers");
    if (origin !== "new-explicit" && origin !== "load-explicit" && origin !== "inherited") {
      throw new Error(`Invalid session tool-policy origin: ${String(origin)}`);
    }
    const result = this.requireSessionToolPolicy().bind(sessionId, allow, origin, servers);
    if (!result.ok) {
      return Promise.resolve({
        ok: false as const,
        error: {
          code: "turn_active" as const,
          current: result.error.current ? toWireEntry(result.error.current) ?? null : null,
        },
      });
    }
    return Promise.resolve({
      ok: true as const,
      ...(result.entry ? { entry: toWireEntry(result.entry) } : {}),
    });
  }

  /** ACP surface: the Session's policy entry (wire view), `undefined` in legacy mode. */
  getSessionToolPolicy(
    sessionId: string,
  ): Promise<SessionToolPolicyWireEntry | undefined> {
    return Promise.resolve(
      toWireEntry(this.requireSessionToolPolicy().get(sessionId)),
    );
  }

  private requireSessionToolPolicy(): SessionToolPolicyRegistry {
    if (!this.options.sessionToolPolicy) {
      throw new Error("Runtime does not expose the session tool-policy registry.");
    }
    return this.options.sessionToolPolicy;
  }

  setSessionContextStrategy(
    sessionId: string,
    strategy: SessionContextStrategyEntry,
  ): Promise<SessionContextStrategyEntry> {
    if (!this.options.sessionContextStrategies) {
      throw new Error("Runtime does not expose the session context-strategy registry.");
    }
    return Promise.resolve(
      this.options.sessionContextStrategies.set(sessionId, strategy),
    );
  }

  getSessionContextStrategy(
    sessionId: string,
  ): Promise<SessionContextStrategyEntry | undefined> {
    if (!this.options.sessionContextStrategies) {
      throw new Error("Runtime does not expose the session context-strategy registry.");
    }
    return Promise.resolve(this.options.sessionContextStrategies.get(sessionId));
  }

  getCompactionBuffer(
    sessionId: string,
  ): Promise<import("@mavis/context-compaction").CompactionBufferState | undefined> {
    return this.options.getCompactionBuffer
      ? this.options.getCompactionBuffer(sessionId)
      : Promise.resolve(undefined);
  }

  setPermissionMode(
    input: Parameters<
      NonNullable<LocalRuntimeApplication["configuration"]>["setPermissionMode"]
    >[0],
  ) {
    return this.requireCapability(
      "configuration",
      "Configuration",
    ).setPermissionMode(input);
  }

  getDangerousCommandGateEnabled() {
    return this.requireCapability(
      "configuration",
      "Configuration",
    ).getDangerousCommandGateEnabled();
  }

  setDangerousCommandGateEnabled(
    input: Parameters<
      NonNullable<
        LocalRuntimeApplication["configuration"]
      >["setDangerousCommandGateEnabled"]
    >[0],
  ) {
    return this.requireCapability(
      "configuration",
      "Configuration",
    ).setDangerousCommandGateEnabled(input);
  }

  getSandboxFilesystemMode() {
    return this.requireCapability(
      "configuration",
      "Configuration",
    ).getSandboxFilesystemMode();
  }

  setSandboxFilesystemMode(
    input: Parameters<
      NonNullable<LocalRuntimeApplication["configuration"]>["setSandboxFilesystemMode"]
    >[0],
  ) {
    return this.requireCapability("configuration", "Configuration").setSandboxFilesystemMode(
      input,
    );
  }

  async getPromptSuggestionEnabled(): Promise<boolean | undefined> {
    const config = this.requireCapability("configuration", "Configuration");
    if (!config.getPromptSuggestionEnabled) return undefined;
    return config.getPromptSuggestionEnabled();
  }

  async setPromptSuggestionEnabled(
    input: boolean | { enabled: boolean },
  ): Promise<boolean | undefined> {
    const config = this.requireCapability("configuration", "Configuration");
    if (!config.setPromptSuggestionEnabled) return undefined;
    const enabled = typeof input === "boolean" ? input : input.enabled;
    return config.setPromptSuggestionEnabled({ enabled });
  }

  async getPtcEnabled(): Promise<boolean | undefined> {
    const config = this.requireCapability("configuration", "Configuration");
    if (!config.getPtcEnabled) return undefined;
    return config.getPtcEnabled();
  }

  async setPtcEnabled(
    input: boolean | { enabled: boolean },
  ): Promise<boolean | undefined> {
    const config = this.requireCapability("configuration", "Configuration");
    if (!config.setPtcEnabled) return undefined;
    const enabled = typeof input === "boolean" ? input : input.enabled;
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
  async setSessionPtcMode(
    sessionId: string,
    enabled: boolean | undefined,
  ): Promise<boolean> {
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
    const config = this.requireCapability("configuration", "Configuration");
    if (!config.getAdvisorEnabled) return false;
    return config.getAdvisorEnabled();
  }

  async setAdvisorEnabled(input: boolean | { enabled: boolean }): Promise<boolean> {
    const config = this.requireCapability("configuration", "Configuration");
    if (!config.setAdvisorEnabled) {
      throw new Error("Runtime does not support toggling advisor.enabled.");
    }
    const enabled = typeof input === "boolean" ? input : input.enabled;
    return config.setAdvisorEnabled({ enabled });
  }

  listModels(
    input?: Parameters<
      NonNullable<LocalRuntimeApplication["models"]>["list"]
    >[0],
  ) {
    return this.requireCapability("models", "Model").list(input);
  }

  selectModel(
    input: Parameters<
      NonNullable<LocalRuntimeApplication["models"]>["select"]
    >[0],
  ) {
    return this.requireCapability("models", "Model").select(input);
  }

  getAdvisor(input?: Parameters<NonNullable<LocalRuntimeApplication["models"]>["getAdvisor"]>[0]) {
    return this.requireCapability("models", "Model").getAdvisor(input);
  }

  selectAdvisor(
    input: Parameters<NonNullable<LocalRuntimeApplication["models"]>["selectAdvisor"]>[0],
  ) {
    return this.requireCapability("models", "Model").selectAdvisor(input);
  }

  /** Resolves false when the host has no model-favorite store. */
  async setModelFavorite(
    input: Parameters<
      NonNullable<
        NonNullable<LocalRuntimeApplication["models"]>["setFavorite"]
      >
    >[0],
  ): Promise<boolean> {
    const models = this.requireCapability("models", "Model");
    if (!models.setFavorite) return false;
    return models.setFavorite(input);
  }

  listUserModelProviders() {
    return this.requireCapability(
      "modelProviders",
      "Model Provider",
    ).listUser();
  }

  listProviderPresets() {
    return this.requireCapability(
      "modelProviders",
      "Model Provider",
    ).listProviderPresets();
  }

  getCodexOAuthStatus() {
    return this.requireCapability(
      "modelProviders",
      "Model Provider",
    ).getCodexOAuthStatus();
  }

  startCodexOAuthLogin(
    options?: Parameters<
      NonNullable<
        LocalRuntimeApplication["modelProviders"]
      >["startCodexOAuthLogin"]
    >[0],
  ) {
    return this.requireCapability(
      "modelProviders",
      "Model Provider",
    ).startCodexOAuthLogin(options);
  }
  cancelCodexOAuthLogin(loginId: string) {
    return this.requireCapability(
      "modelProviders",
      "Model Provider",
    ).cancelCodexOAuthLogin(loginId);
  }

  getMiniMaxApiKeyStatus() {
    return this.requireCapability(
      "modelProviders",
      "Model Provider",
    ).getMiniMaxApiKeyStatus();
  }

  getMiniMaxModelSource() {
    return this.requireCapability(
      "modelProviders",
      "Model Provider",
    ).getMiniMaxModelSource();
  }

  setMiniMaxModelSource(
    input: Parameters<
      NonNullable<
        LocalRuntimeApplication["modelProviders"]
      >["setMiniMaxModelSource"]
    >[0],
  ) {
    return this.requireCapability(
      "modelProviders",
      "Model Provider",
    ).setMiniMaxModelSource(input);
  }

  upsertMiniMaxApiKey(
    input: Parameters<
      NonNullable<
        LocalRuntimeApplication["modelProviders"]
      >["upsertMiniMaxApiKey"]
    >[0],
  ) {
    return this.requireCapability(
      "modelProviders",
      "Model Provider",
    ).upsertMiniMaxApiKey(input);
  }

  createUserModelProvider(
    input: Parameters<
      NonNullable<LocalRuntimeApplication["modelProviders"]>["create"]
    >[0],
  ) {
    return this.requireCapability("modelProviders", "Model Provider").create(
      input,
    );
  }

  discoverUserModelsCandidate(
    input: Parameters<
      NonNullable<
        LocalRuntimeApplication["modelProviders"]
      >["discoverCandidate"]
    >[0],
  ) {
    return this.requireCapability(
      "modelProviders",
      "Model Provider",
    ).discoverCandidate(input);
  }

  saveUserModelProviderCandidate(
    input: Parameters<
      NonNullable<LocalRuntimeApplication["modelProviders"]>["saveCandidate"]
    >[0],
  ) {
    return this.requireCapability(
      "modelProviders",
      "Model Provider",
    ).saveCandidate(input);
  }

  updateUserModelProvider(
    input: Parameters<
      NonNullable<LocalRuntimeApplication["modelProviders"]>["update"]
    >[0],
  ) {
    return this.requireCapability("modelProviders", "Model Provider").update(
      input,
    );
  }

  deleteUserModelProvider(
    input: Parameters<
      NonNullable<LocalRuntimeApplication["modelProviders"]>["delete"]
    >[0],
  ) {
    return this.requireCapability("modelProviders", "Model Provider").delete(
      input,
    );
  }

  testUserModelProvider(
    input: Parameters<
      NonNullable<LocalRuntimeApplication["modelProviders"]>["testProvider"]
    >[0],
  ) {
    return this.requireCapability(
      "modelProviders",
      "Model Provider",
    ).testProvider(input);
  }

  testUserModel(
    input: Parameters<
      NonNullable<LocalRuntimeApplication["modelProviders"]>["testModel"]
    >[0],
  ) {
    return this.requireCapability("modelProviders", "Model Provider").testModel(
      input,
    );
  }

  testUserModelApiKey(
    input: Parameters<
      NonNullable<LocalRuntimeApplication["modelProviders"]>["testApiKey"]
    >[0],
  ) {
    return this.requireCapability(
      "modelProviders",
      "Model Provider",
    ).testApiKey(input);
  }

  unrestUserModelApiKey(
    input: Parameters<
      NonNullable<LocalRuntimeApplication["modelProviders"]>["unrestApiKey"]
    >[0],
  ) {
    return this.requireCapability(
      "modelProviders",
      "Model Provider",
    ).unrestApiKey(input);
  }

  listSkills(
    input: Parameters<LocalRuntimeApplication["skills"]["listSkills"]>[0],
  ) {
    return this.options.application.skills.listSkills(input);
  }

  listRuntimeSkills(
    input: Parameters<
      LocalRuntimeApplication["skills"]["listRuntimeSkills"]
    >[0],
  ) {
    return this.options.application.skills.listRuntimeSkills(input);
  }

  async setSkillEnabled(
    input: Parameters<
      NonNullable<LocalRuntimeApplication["skills"]["setSkillEnabled"]>
    >[0],
    enabled: boolean,
  ): Promise<{ ok: true; name: string; enabled: boolean } | undefined> {
    const setSkillEnabled = this.options.application.skills.setSkillEnabled;
    if (!setSkillEnabled) {
      throw new Error("Runtime does not expose Skill enable/disable mutations.");
    }
    return setSkillEnabled(input, enabled);
  }

  getSessionActivity(
    req: GetSessionActivityReq,
    ctx: ProcessLocalContext = {},
  ): Promise<GetSessionActivityResp> {
    const activity = this.options.sessionActivity;
    if (!activity) throw new Error("Runtime does not expose Session Activity.");
    return activity.getSessionActivity(ctx, req);
  }

  listBackgroundTasks(
    input: Parameters<
      NonNullable<LocalRuntimeApplication["backgroundTasks"]>["list"]
    >[0],
  ): ReturnType<
    NonNullable<LocalRuntimeApplication["backgroundTasks"]>["list"]
  > {
    return this.requireCapability("backgroundTasks", "Background Task").list(
      input,
    );
  }

  async listMcpServers(input: { keyword?: string; sessionId?: string }) {
    const mcp = this.requireCapability("mcp", "MCP");
    const context = input.sessionId
      ? await this.projectMcpContext(input.sessionId)
      : undefined;
    return mcp.listMcpCapabilities
      ? mcp.listMcpCapabilities({ keyword: input.keyword, context })
      : mcp.listLocalMcpServers(input);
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
    if (!worklines) throw new Error("Runtime does not expose Bunny spaces.");
    return (await worklines.list()).map(({ id, name }) => ({ id, name }));
  }

  async listBunnyOpenAssignments(agentName: string, limit = 20): Promise<CliBunnyAssignment[]> {
    const assignments = this.options.assignments;
    if (!assignments) throw new Error("Runtime does not expose Bunny assignments.");
    return (await assignments.list(agentName, limit))
      .filter((status) => !status.assignment?.completion)
      .map((status) => ({
        sessionId: status.session.sessionId,
        title: status.session.title?.trim() || status.session.sessionId,
        state: status.state,
        ...(status.worklineId ? { spaceId: status.worklineId } : {}),
      }));
  }

  async getDispatchedTaskAssigner(sessionId: string): Promise<string | undefined> {
    const assignments = this.options.assignments;
    if (!assignments) return undefined;
    return assignments.assignerSessionOf(sessionId);
  }

  async listDispatchedTaskSessions(
    assignerSessionIds: readonly string[],
    limit?: number,
  ): Promise<CliDispatchedTaskSession[]> {
    const assignments = this.options.assignments;
    if (!assignments) throw new Error("Runtime does not expose Bunny assignments.");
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

  async listArtifacts(query: CliArtifactQuery = {}): Promise<CliArtifactPage> {
    const catalog = this.options.sessionSystem?.artifactCatalog;
    if (!catalog) throw new Error("Runtime does not expose the artifact catalog.");
    return catalog.list(query);
  }

  /** Begins draining the host runtime, projecting `activeBackgroundTaskCount` (default 0). */
  beginProcessDrain(): CliProcessDrain {
    const lifecycle = this.requireProcessLifecycle();
    return projectProcessDrain(lifecycle.beginDrain());
  }

  /** Atomically begins process drain only when turns, admissions, and background tasks are idle. */
  tryBeginProcessDrainIfIdle(): CliIdleDrainAttempt {
    const lifecycle = this.requireProcessLifecycle();
    const result = lifecycle.tryBeginDrainIfIdle();
    if (result.acquired) {
      return {
        acquired: true,
        drain: projectProcessDrain(result.drain),
      };
    }
    return {
      acquired: false,
      activeTurnCount: result.activeTurnCount,
      pendingAdmissionCount: result.pendingAdmissionCount,
      activeBackgroundTaskCount: result.activeBackgroundTaskCount ?? 0,
    };
  }

  private requireProcessLifecycle(): CliProcessLifecyclePort {
    const lifecycle = this.options.turnSystem?.processLifecycle;
    if (!lifecycle) {
      throw new Error("Runtime does not expose process drain lifecycle.");
    }
    return lifecycle;
  }

  private requireBunny(): CliBunnyPort {
    const bunny = this.options.bunny;
    if (!bunny) throw new Error("Runtime does not expose Bunny.");
    return bunny;
  }

  private requireQuestionnaires(): NonNullable<
    LocalRuntimeApplication["questionnaires"]
  > {
    const questionnaires = this.options.application.questionnaires;
    if (!questionnaires)
      throw new Error("Runtime does not expose Questionnaire Application.");
    return questionnaires;
  }

  private requirePermissions(): NonNullable<
    LocalRuntimeApplication["permissions"]
  > {
    const permissions = this.options.application.permissions;
    if (!permissions)
      throw new Error("Runtime does not expose Permission Application.");
    return permissions;
  }

  private requireCapability<Key extends keyof LocalRuntimeApplication>(
    key: Key,
    label: string,
  ): NonNullable<LocalRuntimeApplication[Key]> {
    const capability = this.options.application[key];
    if (!capability)
      throw new Error(`Runtime does not expose ${label} Application.`);
    return capability as NonNullable<LocalRuntimeApplication[Key]>;
  }
}

function toPermissionDecision(
  reply: ReplyPermissionReq["reply"],
): "allowAlways" | "allowOnce" | "deny" | "denyAlways" {
  switch (reply) {
    case PermissionReply.AllowOnce:
      return "allowOnce";
    case PermissionReply.AllowAlways:
      return "allowAlways";
    case PermissionReply.Deny:
      return "deny";
    case PermissionReply.DenyAlways:
      return "denyAlways";
    default:
      throw new Error(`Unsupported permission reply: ${String(reply)}`);
  }
}

type QuestionnaireApplicationRequest = NonNullable<
  Awaited<
    ReturnType<
      NonNullable<LocalRuntimeApplication["questionnaires"]>["getPending"]
    >
  >
>;

type QuestionnaireRequestView = NonNullable<
  GetPendingQuestionnaireResp["request"]
>;

function toQuestionnaireRequestView(
  request: QuestionnaireApplicationRequest,
): QuestionnaireRequestView {
  return {
    schemaVersion: request.schemaVersion,
    id: request.id,
    ...(request.title ? { title: request.title } : {}),
    ...(request.tool
      ? {
          tool: {
            messageId: request.tool.message_id,
            callId: request.tool.call_id,
          },
        }
      : {}),
    ...(request.requester ? { requester: { ...request.requester } } : {}),
    presentation: { ...request.presentation },
    steps: request.steps.map(toQuestionnaireStepView),
    ...(request.expiresAt !== undefined
      ? { expiresAt: request.expiresAt }
      : {}),
    ...(request.purpose === "goal"
      ? { purpose: QuestionnairePurpose.Goal }
      : {}),
    ...(request.status
      ? { status: toQuestionnaireStatus(request.status) }
      : {}),
    ...(request.createdAt !== undefined
      ? { createdAt: request.createdAt }
      : {}),
    mode: request.mode ?? "questionnaire",
    ...(request.modePayload
      ? { modePayload: toQuestionnaireModePayloadView(request.modePayload) }
      : {}),
  };
}

function toQuestionnaireStepView(
  step: QuestionnaireApplicationRequest["steps"][number],
): QuestionnaireRequestView["steps"][number] {
  return {
    ...step,
    selectionMode:
      step.selectionMode === "multiple"
        ? QuestionnaireSelectionMode.Multiple
        : QuestionnaireSelectionMode.Single,
    options: step.options.map((option) => ({
      ...option,
      ...(option.image ? { image: { ...option.image } } : {}),
    })),
    ...(step.image ? { image: { ...step.image } } : {}),
  };
}

function toQuestionnaireModePayloadView(
  modePayload: NonNullable<QuestionnaireApplicationRequest["modePayload"]>,
): NonNullable<QuestionnaireRequestView["modePayload"]> {
  return {
    ...modePayload,
    ...(modePayload.planReview
      ? { planReview: { ...modePayload.planReview } }
      : {}),
  };
}

function toQuestionnaireStatus(
  status: "pending" | "answered" | "expired" | "superseded" | "dismissed",
): (typeof QuestionnaireStatus)[keyof typeof QuestionnaireStatus] {
  switch (status) {
    case "pending":
      return QuestionnaireStatus.Pending;
    case "answered":
      return QuestionnaireStatus.Answered;
    case "expired":
      return QuestionnaireStatus.Expired;
    case "superseded":
      return QuestionnaireStatus.Superseded;
    case "dismissed":
      return QuestionnaireStatus.Dismissed;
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
  if (!Array.isArray(value) || value.some((name) => typeof name !== "string" || !name)) {
    throw new Error(`Invalid session tool-policy ${label}: expected an array of tool names`);
  }
  return value as readonly string[];
}

function projectProcessDrain(drain: CliProcessLifecycleDrainLike): CliProcessDrain {
  return {
    activeTurnCount: drain.activeTurnCount,
    pendingAdmissionCount: drain.pendingAdmissionCount,
    activeBackgroundTaskCount: drain.activeBackgroundTaskCount ?? 0,
    idle: drain.idle,
  };
}
