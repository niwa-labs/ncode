import type {
  AbortSessionReq,
  CliSendMessageReq,
  CliSendMessageOptions,
  CliService,
  ConversationSteerInput,
  ConversationSteerResult,
  GetSessionActivityResp,
} from '@mavis/local-runtime-v2/cli-service';
import { BUNNY_TUI_AGENT_NAME, MINIMAX_CODE_DEFAULT_AGENT_NAME } from '../product-context.js';
import { TuiEventAccess } from './adapters/event-access.js';
import { TuiRuntimeAccessContext } from './adapters/access-context.js';
import { TuiWorkspaceAccess } from './adapters/workspace-access.js';
import { TuiSessionAccess } from './adapters/session-access.js';
import { TuiProductAccess } from './adapters/product-access.js';
import { TuiInteractionAccess } from './adapters/interaction-access.js';
import { TuiDelegationAccess } from './adapters/delegation-access.js';
import { normalizeDispatchedTaskSession } from './adapters/normalizers.js';
import { TuiConversationAccess } from './adapters/conversation-access.js';
import { TuiPluginAccess } from './adapters/plugin-access.js';
import { TuiGoalAccess } from './adapters/goal-access.js';
import type { TuiMessage, TuiStreamEvent } from './stream-events.js';
import type {
  CreateTuiSessionInput,
  EnqueueTuiMessageOptions,
  ForkTuiSessionInput,
  ListTuiSessionPageInput,
  ListTuiSessionsOptions,
  TuiAccountStatus,
  TuiAccountStatusOptions,
  TuiActiveRunSnapshot,
  TuiAdvisor,
  TuiAdvisorSelection,
  TuiBackgroundTask,
  TuiBackgroundTaskListOptions,
  TuiBunnyArtifactPage,
  TuiBunnyArtifactQuery,
  TuiBunnyAssignment,
  TuiBunnySpace,
  TuiBunnyViewState,
  TuiCompactionResult,
  TuiDelegationSnapshot,
  TuiDelegationStopOptions,
  TuiDelegationStopReceipt,
  TuiDispatchedTaskQuery,
  TuiDispatchedTaskSession,
  TuiFeedbackPreview,
  TuiFeedbackSubmitOptions,
  TuiFeedbackReceipt,
  TuiEditMessageInput,
  TuiGoalResume,
  TuiEditMessageResult,
  TuiInstructionSource,
  TuiMcpAuthClearResult,
  TuiMcpAuthOutcome,
  TuiMcpAuthScope,
  TuiMcpAuthStartResult,
  TuiMcpAuthStateView,
  TuiMcpAuthTarget,
  TuiMcpServer,
  TuiProjectMcpPreview,
  TuiProjectMcpServerPreview,
  TuiMessagePage,
  TuiMessagePageInput,
  TuiModel,
  TuiModelSelection,
  TuiPendingPermission,
  TuiPermissionDecision,
  TuiPtcSetting,
  TuiQuestionnaireReplyAnswer,
  TuiQuestionnaireRequest,
  TuiQueueReceipt,
  TuiQueuedMessage,
  TuiQueueSnapshot,
  TuiRewindInput,
  TuiRewindPreview,
  TuiRewindResult,
  TuiRuntimeDiagnostics,
  TuiRuntimeEvent,
  TuiSession,
  TuiSessionForkOptions,
  TuiSessionForkResult,
  TuiSessionInputSummary,
  TuiSessionMcpServer,
  TuiSessionPage,
  TuiSessionUsage,
  TuiSetSkillEnabledInput,
  TuiSetSkillEnabledResult,
  TuiSkillList,
  TuiTurnStatusSnapshot,
  TuiRuntime,
  TuiSessionPermissionMode,
  TuiSessionPermissionModeOrigin,
  TuiSessionPermissionModeResult,
  TuiSessionToolPolicyBindRequest,
  TuiSessionToolPolicyBindResult,
  TuiSessionToolPolicyEntry,
  TuiSessionToolPolicyOrigin,
  TuiWorkspaceFileCandidate,
  TuiWorkspaceFileEntry,
  TuiWorkspaceGitMetadata,
  TuiWorkspaceRoot,
  TuiWorkspaceTreeCandidate,
  WatchTuiSessionTurnOptions,
} from './port.js';
import type { TuiPermissionMode } from '../application/permission-mode.js';
import type { TuiSandboxFilesystemMode } from '../application/sandbox-mode.js';
import {
  TuiSessionPermissionModeUnsupportedError,
  TuiSessionToolPolicyUnsupportedError,
} from './port.js';
import { resolveTuiEffortChoice } from '../application/model-effort.js';
import type { TuiObservability } from '../observability/index.js';
import type { TuiTokenPlanAccountStatus } from '../account/matrix-account-client.js';
import type { TuiDailyCheckinOutcome } from '../checkin/application.js';
import {
  getConfig,
  shouldSuppressDefaultPtcForModel,
  type ToolSettingId,
  type ToolSettings,
} from '@mavis/config';
import {
  sessionPurposeForContextMode,
  type McodeContextMode,
} from '@mavis/shared/mcode-context-mode';
import type { SessionContextStrategyPayload } from '@mavis/protocol/local';

export * from './port.js';

/**
 * Warning appended when the daemon's login epoch stays different from this
 * window's after a re-sync (opus 2026-11-01, правка 5): the account status
 * then shows ONLY the daemon's view — the client identity/quota belong to
 * another login and are withheld instead of mixed in.
 */
const ACCOUNT_LOGIN_EPOCH_MISMATCH_WARNING =
  'Auth mismatch: the daemon serves a different login than this window; ' +
  'account details come from the daemon only. Re-login or restart the daemon.';

export interface TuiRuntimeAdapterOptions {
  releaseComputerUse?: (sessionId?: string, turnId?: string) => void;
  createQueueRequestId?: () => string;
  defaultAgentName?: string;
  onSessionDeleted?: (sessionId: string) => void | Promise<void>;
  workspaceDir?: string;
  synchronizeAuth?: () => Promise<void>;
  accountIdentityGetter?: () => TuiAccountStatus['identity'];
  /**
   * Re-reads the account profile from the server. Used only by explicit,
   * force-refreshed inspections so a name changed elsewhere shows up without a
   * new login; failures fall back to `accountIdentityGetter`.
   */
  accountIdentityRefresher?: () => Promise<TuiAccountStatus['identity']>;
  /**
   * The login epoch of THIS window's auth context (opus 2026-11-01, правка
   * 5). The daemon reports its own epoch in every account status; the client
   * may enrich the panel with its identity/quota view only when the two
   * match. Absent getter = the embedder has no epoch to compare and the
   * daemon-reported epoch fails the gate (fail closed: enrichment needs a
   * PROVEN match, not an unverifiable one).
   */
  authLoginEpochGetter?: () => string | undefined;
  observability?: TuiObservability;
  /**
   * Whether this adapter serves an interactive TUI composer. Only interactive
   * TUI turns stamp `interactiveSurface: true` (enabling optional UI-only work
   * like prompt suggestions on shared daemons); headless `exec`/`acp` set false.
   */
  interactiveSurface?: boolean;
  contextMode?: McodeContextMode;
  defaultModelOverride?: {
    readonly model: string;
    readonly effort?: string;
    readonly contextLimit?: number;
  };
  contextStrategyPayload?: SessionContextStrategyPayload;
  /** `--ptc` (`true`) or `--no-ptc` (`false`) overrode PTC for this process. */
  ptcLaunchOverride?: boolean;
  /** `--minimax-services` (`true`) or `--no-minimax-services` (`false`) for this process. */
  minimaxServicesOverride?: boolean;
  /**
   * Reads `beta.ptc` from config.yaml without the `--ptc` / `--no-ptc` override; the
   * Runtime only sees the overridden value. Required with `ptcLaunchOverride`.
   */
  readSavedPtc?: () => boolean;
  /**
   * Applies a permission mode change inside this process instead of writing the
   * profile config. Set only for Runtimes whose permission mode is process-scoped.
   */
  writeProcessPermissionMode?: (mode: TuiPermissionMode) => Promise<TuiPermissionMode>;
  tokenPlanAccountStatusGetter?: (options?: {
    readonly forceRefresh?: boolean;
  }) => Promise<TuiTokenPlanAccountStatus>;
  feedback?: {
    prepare(input: {
      readonly description: string;
      readonly sessionId?: string;
    }): TuiFeedbackPreview | Promise<TuiFeedbackPreview>;
    submit(draftId: string, options?: TuiFeedbackSubmitOptions): Promise<TuiFeedbackReceipt>;
    cancel(draftId: string): boolean | Promise<boolean>;
  };
  dailyCheckin?: {
    run(): Promise<TuiDailyCheckinOutcome>;
  };
}

export class TuiRuntimeAdapter implements TuiRuntime {
  private readonly cliService: CliService;
  private readonly context: TuiRuntimeAccessContext;
  private readonly workspaceAccess: TuiWorkspaceAccess;
  private readonly sessionAccess: TuiSessionAccess;
  private readonly productAccess: TuiProductAccess;
  private readonly interactionAccess: TuiInteractionAccess;
  private readonly eventAccess: TuiEventAccess;
  private readonly delegationAccess: TuiDelegationAccess;
  private readonly conversationAccess: TuiConversationAccess;
  private readonly pluginAccess: TuiPluginAccess;
  private readonly goalAccess: TuiGoalAccess;
  private readonly tokenPlanAccountStatusGetter:
    | ((options?: { readonly forceRefresh?: boolean }) => Promise<TuiTokenPlanAccountStatus>)
    | undefined;
  private readonly synchronizeAuth: TuiRuntimeAdapterOptions['synchronizeAuth'];
  private readonly accountIdentityGetter: TuiRuntimeAdapterOptions['accountIdentityGetter'];
  private readonly accountIdentityRefresher: TuiRuntimeAdapterOptions['accountIdentityRefresher'];
  private readonly authLoginEpochGetter: TuiRuntimeAdapterOptions['authLoginEpochGetter'];
  private readonly feedback: TuiRuntimeAdapterOptions['feedback'];
  private readonly dailyCheckin: TuiRuntimeAdapterOptions['dailyCheckin'];
  private contextMode: McodeContextMode;
  private readonly defaultModelOverride:
    | { readonly model: string; readonly effort?: string; readonly contextLimit?: number }
    | undefined;
  private readonly contextStrategyPayload: SessionContextStrategyPayload | undefined;
  private readonly ptcLaunchOverride: boolean;
  private ptcDefaultOverride: boolean | undefined;
  private minimaxServicesOverride: boolean | undefined;
  /** Sessions whose Runtime already knows that this process made no choice for them. */
  private readonly minimaxServicesSynced = new Set<string>();
  private readonly ptcSessionOverrides = new Map<string, boolean>();
  private readonly readSavedPtc: (() => boolean) | undefined;
  private readonly writeProcessPermissionMode: TuiRuntimeAdapterOptions['writeProcessPermissionMode'];
  private readonly defaultAgentName: string;

  constructor(cliService: CliService, options: TuiRuntimeAdapterOptions = {}) {
    this.cliService = cliService;
    const defaultAgentName = options.defaultAgentName ?? MINIMAX_CODE_DEFAULT_AGENT_NAME;
    this.defaultAgentName = defaultAgentName;
    this.tokenPlanAccountStatusGetter = options.tokenPlanAccountStatusGetter;
    this.synchronizeAuth = options.synchronizeAuth;
    this.accountIdentityGetter = options.accountIdentityGetter;
    this.accountIdentityRefresher = options.accountIdentityRefresher;
    this.authLoginEpochGetter = options.authLoginEpochGetter;
    this.feedback = options.feedback;
    this.dailyCheckin = options.dailyCheckin;
    this.contextMode = options.contextMode ?? 'full';
    this.defaultModelOverride = options.defaultModelOverride;
    this.contextStrategyPayload = options.contextStrategyPayload;
    this.ptcLaunchOverride = options.ptcLaunchOverride !== undefined;
    this.ptcDefaultOverride = options.ptcLaunchOverride;
    this.minimaxServicesOverride = options.minimaxServicesOverride;
    this.readSavedPtc = options.readSavedPtc;
    this.writeProcessPermissionMode = options.writeProcessPermissionMode;
    this.conversationAccess = new TuiConversationAccess(
      cliService,
      options.interactiveSurface !== false,
      options.releaseComputerUse,
    );
    this.pluginAccess = new TuiPluginAccess(cliService);
    this.context = new TuiRuntimeAccessContext({
      cliService,
      ...(options.observability ? { observability: options.observability } : {}),
    });
    this.goalAccess = new TuiGoalAccess(this.context);
    this.workspaceAccess = new TuiWorkspaceAccess(this.context);
    this.sessionAccess = new TuiSessionAccess(
      cliService,
      defaultAgentName,
      options.onSessionDeleted,
    );
    this.productAccess = new TuiProductAccess(this.context, defaultAgentName, options.workspaceDir);
    this.interactionAccess = new TuiInteractionAccess(
      options.createQueueRequestId ?? createTuiQueueRequestId,
      cliService,
      options.interactiveSurface !== false,
    );
    this.eventAccess = new TuiEventAccess(cliService, options.observability);
    this.delegationAccess = new TuiDelegationAccess({
      defaultAgentName,
      listSessionPage: (input) => this.sessionAccess.listSessionPage(input),
      abortSession: (req) => this.abortSession(req),
      getPendingQuestionnaire: (agentName, sessionId) =>
        this.interactionAccess.getPendingQuestionnaire(agentName, sessionId),
      listPendingPermissions: () => this.interactionAccess.listPendingPermissions(),
      listDispatchedTaskSessions: (query) => this.listDispatchedTaskSessions(query),
    });
  }

  sendMessage(
    req: CliSendMessageReq,
    signal?: AbortSignal,
    options?: CliSendMessageOptions,
  ): AsyncGenerator<TuiStreamEvent> {
    const mergedContextStrategy = mergeSessionContextStrategy(
      this.contextStrategyPayload,
      req.contextStrategy,
    );
    const effectiveReq =
      req.contextStrategy === undefined && mergedContextStrategy !== undefined
        ? {
            ...req,
            contextStrategy: mergedContextStrategy,
          }
        : req;
    const ptcOverride = this.ptcSessionOverrides.get(effectiveReq.id) ?? this.ptcDefaultOverride;
    const syncMinimaxServices = this.needsMinimaxServicesSync(effectiveReq.id)
      ? () => this.syncMinimaxServices(effectiveReq.id)
      : undefined;
    if (ptcOverride !== undefined || syncMinimaxServices) {
      const { cliService, conversationAccess } = this;
      return (async function* (): AsyncGenerator<TuiStreamEvent> {
        if (ptcOverride !== undefined) {
          await cliService.setSessionPtcMode?.(effectiveReq.id, ptcOverride);
        }
        await syncMinimaxServices?.();
        yield* conversationAccess.sendMessage(effectiveReq, signal, options);
      })();
    }
    return this.conversationAccess.sendMessage(effectiveReq, signal, options);
  }

  abortSession(req: AbortSessionReq): Promise<boolean> {
    return this.conversationAccess.abortSession(req);
  }

  markNextPluginHookSessionStart(sessionId: string, source: 'clear'): void {
    void this.cliService
      .markNextPluginHookSessionStart?.(sessionId, source)
      ?.catch(() => undefined);
  }

  async abortPluginHookSessionTurn(
    sessionId: string,
    // The runtime aborts the Turn itself: a callback cannot cross the daemon boundary.
    _abortSession: (executionSessionId: string) => Promise<unknown>,
  ): Promise<void> {
    await this.cliService.abortPluginHookSessionTurn?.(sessionId);
  }

  async endPluginHookSession(sessionId: string, reason: 'clear' | 'resume_other'): Promise<void> {
    await this.cliService.endPluginHookSession?.(sessionId, reason);
  }

  steer(input: ConversationSteerInput): Promise<ConversationSteerResult> {
    return this.conversationAccess.steer(input);
  }

  newSessionId(): string {
    return this.sessionAccess.newSessionId();
  }

  async createSession(input: CreateTuiSessionInput): Promise<TuiSession> {
    // Bunny owns exactly one (hidden) root conversation: reuse it instead of
    // creating another root. Side/branch Sessions keep the normal path, and a
    // reserved identity is never silently swapped for the root's.
    if (
      this.isBunnyDefault() &&
      !input.sessionId &&
      !input.parentSessionId &&
      !input.purpose &&
      !input.visibility
    ) {
      const { mainSessionId } = await this.cliService.getBunnyRoot();
      return this.sessionAccess.getSession(mainSessionId);
    }
    const mergedContextStrategy = mergeSessionContextStrategy(
      this.contextStrategyPayload,
      input.contextStrategy,
    );
    const contextModePurpose = sessionPurposeForContextMode(this.contextMode);
    const sessionInput: CreateTuiSessionInput = {
      ...input,
      ...(contextModePurpose && !input.parentSessionId && !input.purpose
        ? { purpose: contextModePurpose }
        : {}),
      ...(mergedContextStrategy !== undefined ? { contextStrategy: mergedContextStrategy } : {}),
    };
    const explicitDefaultModel = (() => {
      const raw = this.defaultModelOverride?.model?.trim();
      if (!raw) return undefined;
      const slash = raw.indexOf('/');
      if (slash < 1 || slash >= raw.length - 1) return undefined;
      return {
        providerId: raw.slice(0, slash),
        modelId: raw.slice(slash + 1),
        effort: this.defaultModelOverride?.effort?.trim() || undefined,
        contextLimit: this.defaultModelOverride?.contextLimit,
      };
    })();
    const defaultModel = explicitDefaultModel
      ? undefined
      : await this.productAccess
          .listModels()
          .then((models) => models.find((model) => model.selected === true))
          .catch(() => undefined);
    let session: TuiSession;
    let effectiveDefaultProviderId: string | undefined;
    let effectiveDefaultModelId: string | undefined;
    let effectiveDefaultEffort: string | undefined;
    if (explicitDefaultModel) {
      effectiveDefaultProviderId = explicitDefaultModel.providerId;
      effectiveDefaultModelId = explicitDefaultModel.modelId;
      effectiveDefaultEffort = explicitDefaultModel.effort;
      session = await this.sessionAccess.createSession(sessionInput, {
        providerId: explicitDefaultModel.providerId,
        modelId: explicitDefaultModel.modelId,
        ...(explicitDefaultModel.contextLimit !== undefined
          ? { contextLimit: explicitDefaultModel.contextLimit }
          : {}),
        ...(explicitDefaultModel.effort
          ? { thinking: { effort: explicitDefaultModel.effort } }
          : {}),
      });
    } else if (!defaultModel) {
      session = await this.sessionAccess.createSession(sessionInput);
    } else {
      // Inherit Runtime's saved global selection before catalog defaults, using
      // the same rule as the status line and without changing existing Sessions.
      const effort = resolveTuiEffortChoice(defaultModel)?.trim();
      effectiveDefaultProviderId = defaultModel.providerId;
      effectiveDefaultModelId = defaultModel.modelId;
      effectiveDefaultEffort = effort;
      session = await this.sessionAccess.createSession(sessionInput, {
        providerId: defaultModel.providerId,
        modelId: defaultModel.modelId,
        ...(defaultModel.variant !== undefined ? { variant: defaultModel.variant } : {}),
        ...(defaultModel.contextLimit !== undefined
          ? { contextLimit: defaultModel.contextLimit }
          : {}),
        ...(effort ? { thinking: { effort } } : {}),
      });
    }
    await this.syncMinimaxServices(session.sessionId);
    if (this.ptcDefaultOverride !== undefined) {
      this.ptcSessionOverrides.set(session.sessionId, this.ptcDefaultOverride);
      await this.cliService.setSessionPtcMode?.(session.sessionId, this.ptcDefaultOverride);
    } else if (!this.ptcLaunchOverride && effectiveDefaultProviderId && effectiveDefaultModelId) {
      const cfg = getConfig();
      if (
        cfg.explicitPtc === undefined &&
        shouldSuppressDefaultPtcForModel({
          providerId: effectiveDefaultProviderId,
          modelId: effectiveDefaultModelId,
          effort: effectiveDefaultEffort,
          smartPtcDefault: cfg.modes.smartPtcDefault,
        })
      ) {
        this.ptcSessionOverrides.set(session.sessionId, false);
        await this.cliService.setSessionPtcMode?.(session.sessionId, false);
      }
    }
    return session;
  }
  configureSessionMcpServers(
    sessionId: string,
    servers: readonly TuiSessionMcpServer[],
  ): Promise<void> {
    return this.sessionAccess.configureSessionMcpServers(sessionId, servers);
  }
  clearSessionMcpServers(sessionId: string): Promise<void> {
    return this.sessionAccess.clearSessionMcpServers(sessionId);
  }
  listSessions(agentName?: string, options?: ListTuiSessionsOptions): Promise<TuiSession[]> {
    return this.sessionAccess.listSessions(agentName, options);
  }
  listSessionPage(
    input?: ListTuiSessionPageInput | string,
    options?: ListTuiSessionsOptions,
  ): Promise<TuiSessionPage> {
    return this.sessionAccess.listSessionPage(input, options);
  }
  getSession(sessionId: string): Promise<TuiSession> {
    return this.sessionAccess.getSession(sessionId);
  }
  getMessages(sessionId: string, limit?: number): Promise<TuiMessage[]> {
    return this.sessionAccess.getMessages(sessionId, limit);
  }
  listMessagePage(sessionId: string, input?: TuiMessagePageInput): Promise<TuiMessagePage> {
    return this.sessionAccess.listMessagePage(sessionId, input);
  }
  getSessionForkOptions(
    sessionId: string,
    assistantMessageId?: string,
  ): Promise<TuiSessionForkOptions> {
    return this.sessionAccess.getSessionForkOptions(sessionId, assistantMessageId);
  }
  forkSession(input: ForkTuiSessionInput): Promise<TuiSessionForkResult> {
    return this.sessionAccess.forkSession(input);
  }
  renameSession(sessionId: string, title: string): Promise<TuiSession> {
    return this.sessionAccess.renameSession(sessionId, title);
  }
  archiveSession(sessionId: string, archived: boolean): Promise<void> {
    return this.sessionAccess.archiveSession(sessionId, archived);
  }
  deleteSession(sessionId: string): Promise<void> {
    return this.sessionAccess.deleteSession(sessionId);
  }
  listSessionInputSummaries(
    sessionId: string,
    input?: { limit?: number; before?: string },
  ): Promise<readonly TuiSessionInputSummary[]> {
    return this.sessionAccess.listSessionInputSummaries(sessionId, input);
  }
  getSessionRewindPreview(input: {
    sessionId: string;
    userMessageId: string;
  }): Promise<TuiRewindPreview> {
    return this.sessionAccess.getSessionRewindPreview(input);
  }
  rewindSession(input: TuiRewindInput): Promise<TuiRewindResult> {
    return this.sessionAccess.rewindSession(input);
  }
  editSessionMessage(input: TuiEditMessageInput): Promise<TuiEditMessageResult> {
    return this.sessionAccess.editSessionMessage(input);
  }
  async getBunnyViewState(): Promise<TuiBunnyViewState | undefined> {
    const view = await this.cliService.getBunnyViewState();
    if (!view) return undefined;
    return { panelOpen: view.panelOpen, ...(view.spaceId ? { spaceId: view.spaceId } : {}) };
  }
  async reportBunnyViewState(input: TuiBunnyViewState): Promise<void> {
    await this.cliService.reportBunnyViewState(input);
  }
  listBunnySpaces(): Promise<readonly TuiBunnySpace[]> {
    return this.cliService.listBunnySpaces();
  }
  listBunnyOpenAssignments(limit: number): Promise<readonly TuiBunnyAssignment[]> {
    return this.cliService.listBunnyOpenAssignments(BUNNY_TUI_AGENT_NAME, limit);
  }
  async listDispatchedTaskSessions(
    query: TuiDispatchedTaskQuery,
  ): Promise<readonly TuiDispatchedTaskSession[]> {
    const tasks =
      query.limit === undefined
        ? await this.cliService.listDispatchedTaskSessions(query.assignerSessionIds)
        : await this.cliService.listDispatchedTaskSessions(query.assignerSessionIds, query.limit);
    return tasks.map((task) => ({
      session: normalizeDispatchedTaskSession(task),
      assignerSessionId: task.assignerSessionId,
    }));
  }
  async listBunnyArtifacts(query: TuiBunnyArtifactQuery = {}): Promise<TuiBunnyArtifactPage> {
    const page = await this.cliService.listArtifacts(query);
    return {
      artifacts: page.artifacts.map((artifact) => ({
        id: artifact.id,
        name: artifact.name,
        path: artifact.path,
        category: artifact.category,
        sessionId: artifact.sessionId,
        sessionTitle: artifact.sessionTitle,
        workspaceDir: artifact.workspaceDir,
        deliveredAtMs: artifact.deliveredAtMs,
        ...(artifact.spaceId ? { spaceId: artifact.spaceId } : {}),
      })),
      hasMore: page.hasMore,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      indexing: page.indexing,
      indexErrorCount: page.indexErrorCount,
      spaces: page.spaces,
    };
  }
  private isBunnyDefault(): boolean {
    return this.defaultAgentName === BUNNY_TUI_AGENT_NAME;
  }
  isGoalEnabled(): boolean {
    return this.goalAccess.isEnabled();
  }
  getGoal(sessionId: string) {
    return this.goalAccess.get(sessionId);
  }
  createGoal(input: Parameters<TuiGoalAccess['create']>[0]) {
    return this.goalAccess.create(input);
  }
  patchGoal(sessionId: string, patch: Parameters<TuiGoalAccess['patch']>[1]) {
    return this.goalAccess.patch(sessionId, patch);
  }
  resumeGoal(sessionId: string): Promise<TuiGoalResume> {
    return this.goalAccess.resume(sessionId);
  }
  clearGoal(sessionId: string): Promise<boolean> {
    return this.goalAccess.clear(sessionId);
  }
  runningGoalTurnId(sessionId: string): Promise<string | undefined> | string | undefined {
    return this.goalAccess.runningTurnId(sessionId);
  }
  recoverGoalOnSessionAttach(sessionId: string) {
    return this.goalAccess.recoverOnSessionAttach(sessionId);
  }
  getWorkspaceGitMetadata(workspaceDir: string): Promise<TuiWorkspaceGitMetadata> {
    return this.workspaceAccess.getWorkspaceGitMetadata(workspaceDir);
  }
  listWorkspaceFileTree(
    workspaceDir: string,
    path?: string,
    signal?: AbortSignal,
  ): Promise<TuiWorkspaceFileEntry[]> {
    return this.workspaceAccess.listWorkspaceFileTree(workspaceDir, path, signal);
  }
  searchWorkspaceFiles(
    workspaceDir: string,
    query: string,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<string[]> {
    return this.workspaceAccess.searchWorkspaceFiles(workspaceDir, query, limit, signal);
  }
  listWorkspaceFileTreeCandidates(
    request: { roots: readonly TuiWorkspaceRoot[]; path?: string },
    signal?: AbortSignal,
  ): Promise<TuiWorkspaceTreeCandidate[]> {
    return this.workspaceAccess.listWorkspaceFileTreeCandidates(request, signal);
  }
  searchWorkspaceFileCandidates(
    request: {
      roots: readonly TuiWorkspaceRoot[];
      query: string;
      limit?: number;
    },
    signal?: AbortSignal,
  ): Promise<TuiWorkspaceFileCandidate[]> {
    return this.workspaceAccess.searchWorkspaceFileCandidates(request, signal);
  }
  async getAccountStatus(
    sessionId?: string,
    options?: TuiAccountStatusOptions,
  ): Promise<TuiAccountStatus> {
    let account = await this.productAccess.getAccountStatus(sessionId, options);
    const usesManagedAuth = account.modelSource
      ? account.modelSource === 'token-plan'
      : account.authMode === 'managed-login';
    const loginEpochDiffers = (): boolean =>
      account.loginEpoch !== undefined && account.loginEpoch !== this.authLoginEpochGetter?.();
    if (
      this.synchronizeAuth &&
      (usesManagedAuth ||
        options?.requireManagedAuth ||
        // opus 2026-11-01, правка 5: an epoch disagreement means the daemon
        // holds a different login than this window — re-project the shared
        // lease once (a just-completed CLI login lands in the store) before
        // judging the mismatch permanent.
        loginEpochDiffers())
    ) {
      await this.synchronizeAuth();
      account = await this.productAccess.getAccountStatus(sessionId, options);
    }
    // Client-side enrichment (identity, Token Plan quota) describes THIS
    // window's login; blending it into a daemon view built from another
    // login is exactly the mixed-account /status bug. When the daemon did
    // not report an epoch (older daemon) the gate stays open.
    const identityEpochMatches =
      account.loginEpoch === undefined || account.loginEpoch === this.authLoginEpochGetter?.();
    if (!identityEpochMatches) {
      // Persisting disagreement: show the DAEMON's data plus a warning, and
      // never the client's name/quota — no field mixing.
      return {
        ...account,
        warnings: [...account.warnings, ACCOUNT_LOGIN_EPOCH_MISMATCH_WARNING],
      };
    }
    const membershipRequested = options?.includeMembership !== false;
    const explicitUsageInspection = options?.includeMembership === true;
    // Starts before the Token Plan request so an explicit refresh adds no serial latency.
    const identityRequest = account.managedTokenPresent
      ? this.resolveAccountIdentity(explicitUsageInspection && options?.forceRefresh === true)
      : Promise.resolve(undefined);
    const shouldFetchTokenPlan =
      membershipRequested &&
      (explicitUsageInspection ||
        (account.modelSource === 'token-plan' && account.managedTokenPresent === true)) &&
      Boolean(this.tokenPlanAccountStatusGetter);
    const tokenPlanRequest =
      shouldFetchTokenPlan && this.tokenPlanAccountStatusGetter
        ? (options?.forceRefresh
            ? this.tokenPlanAccountStatusGetter({ forceRefresh: true })
            : this.tokenPlanAccountStatusGetter()
          ).catch(() => undefined)
        : Promise.resolve(undefined);
    const [identity, tokenPlan] = await Promise.all([identityRequest, tokenPlanRequest]);
    if (identity) {
      account = {
        ...account,
        identity: { email: identity.email, name: identity.name },
      };
    }
    if (!tokenPlan) return account;
    return {
      ...account,
      ...(tokenPlan.quotaState ? { tokenPlanQuotaState: tokenPlan.quotaState } : {}),
      ...(tokenPlan.quota ? { tokenPlanQuota: tokenPlan.quota } : {}),
      ...(tokenPlan.subscriptionType
        ? { tokenPlanSubscriptionType: tokenPlan.subscriptionType }
        : {}),
      // Background reads omit the summary, but the status line needs the tier.
      ...(tokenPlan.summary?.tier ? { tokenPlanTier: tokenPlan.summary.tier } : {}),
      ...(explicitUsageInspection && tokenPlan.summary
        ? { tokenPlanSummary: tokenPlan.summary }
        : {}),
    };
  }
  private async resolveAccountIdentity(refresh: boolean): Promise<TuiAccountStatus['identity']> {
    if (refresh && this.accountIdentityRefresher) {
      const refreshed = await this.accountIdentityRefresher().catch(() => undefined);
      if (refreshed) return refreshed;
    }
    return this.accountIdentityGetter?.();
  }
  getRuntimeDiagnostics(): Promise<TuiRuntimeDiagnostics> {
    return this.productAccess.getRuntimeDiagnostics();
  }

  getInstructionSources(workspaceDir: string): Promise<readonly TuiInstructionSource[]> {
    return this.productAccess.getInstructionSources(workspaceDir);
  }
  async prepareFeedback(input: {
    description: string;
    sessionId?: string;
  }): Promise<TuiFeedbackPreview> {
    if (!this.feedback) throw new Error('NCode feedback is unavailable.');
    return this.feedback.prepare(input);
  }
  submitFeedback(draftId: string, options?: TuiFeedbackSubmitOptions): Promise<TuiFeedbackReceipt> {
    if (!this.feedback) return Promise.reject(new Error('NCode feedback is unavailable.'));
    return this.feedback.submit(draftId, options);
  }
  cancelFeedback(draftId: string): Promise<boolean> {
    if (!this.feedback) return Promise.resolve(false);
    return Promise.resolve(this.feedback.cancel(draftId));
  }
  runDailyCheckin(): Promise<TuiDailyCheckinOutcome> {
    if (!this.dailyCheckin) {
      return Promise.reject(new Error('Daily check-in is unavailable.'));
    }
    return this.dailyCheckin.run();
  }
  getPermissionMode(): Promise<TuiPermissionMode | undefined> {
    return this.productAccess.getPermissionMode();
  }
  setPermissionMode(mode: TuiPermissionMode): Promise<TuiPermissionMode> {
    if (this.writeProcessPermissionMode) return this.writeProcessPermissionMode(mode);
    return this.productAccess.setPermissionMode(mode);
  }
  bindSessionPermissionMode(
    sessionId: string,
    mode: TuiSessionPermissionMode,
    origin: TuiSessionPermissionModeOrigin,
  ): Promise<TuiSessionPermissionModeResult> {
    return resolveSessionPermissionModeCall(() =>
      this.cliService.bindSessionPermissionMode(sessionId, mode, origin),
    );
  }
  setSessionPermissionMode(
    sessionId: string,
    mode: TuiSessionPermissionMode,
  ): Promise<TuiSessionPermissionModeResult> {
    return resolveSessionPermissionModeCall(() =>
      this.cliService.setSessionPermissionMode(sessionId, mode),
    );
  }
  getSessionPermissionMode(sessionId: string): Promise<TuiSessionPermissionMode | undefined> {
    return resolveSessionPermissionModeCall(() =>
      this.cliService.getSessionPermissionMode(sessionId),
    );
  }
  setSessionContextStrategy(
    sessionId: string,
    strategy: SessionContextStrategyPayload,
  ): Promise<SessionContextStrategyPayload> {
    return this.cliService.setSessionContextStrategy(
      sessionId,
      strategy as Parameters<CliService['setSessionContextStrategy']>[1],
    ) as Promise<SessionContextStrategyPayload>;
  }
  getSessionContextStrategy(sessionId: string): Promise<SessionContextStrategyPayload | undefined> {
    return this.cliService.getSessionContextStrategy(sessionId) as Promise<
      SessionContextStrategyPayload | undefined
    >;
  }
  bindSessionToolPolicy(
    sessionId: string,
    request: TuiSessionToolPolicyBindRequest,
    origin: TuiSessionToolPolicyOrigin,
  ): Promise<TuiSessionToolPolicyBindResult> {
    return resolveSessionToolPolicyCall(async () => {
      const result = await this.cliService.bindSessionToolPolicy(sessionId, request, origin);
      if (result.ok) {
        return {
          ok: true as const,
          ...(result.entry ? { entry: toToolPolicyView(result.entry)! } : {}),
        };
      }
      return {
        ok: false as const,
        error: {
          code: 'turn_active' as const,
          current: result.error.current ? toToolPolicyView(result.error.current)! : null,
        },
      };
    });
  }
  getSessionToolPolicy(sessionId: string): Promise<TuiSessionToolPolicyEntry | undefined> {
    return resolveSessionToolPolicyCall(() =>
      this.cliService.getSessionToolPolicy(sessionId).then(toToolPolicyView),
    );
  }
  getDangerousCommandGateEnabled(): Promise<boolean | undefined> {
    return this.productAccess.getDangerousCommandGateEnabled();
  }
  setDangerousCommandGateEnabled(enabled: boolean): Promise<boolean> {
    return this.productAccess.setDangerousCommandGateEnabled(enabled);
  }
  getSandboxFilesystemMode(): Promise<TuiSandboxFilesystemMode | undefined> {
    return this.productAccess.getSandboxFilesystemMode();
  }
  setSandboxFilesystemMode(mode: TuiSandboxFilesystemMode): Promise<TuiSandboxFilesystemMode> {
    return this.productAccess.setSandboxFilesystemMode(mode);
  }
  getPromptSuggestionEnabled(): Promise<boolean | undefined> {
    return this.productAccess.getPromptSuggestionEnabled();
  }
  setPromptSuggestionEnabled(enabled: boolean): Promise<boolean | undefined> {
    return this.productAccess.setPromptSuggestionEnabled(enabled);
  }
  getContextMode(): McodeContextMode {
    return this.contextMode;
  }
  async setContextMode(mode: McodeContextMode, sessionId?: string): Promise<void> {
    this.contextMode = mode;
    if (sessionId && typeof this.cliService.updateSession === 'function') {
      await this.cliService.updateSession({ id: sessionId, promptMode: mode });
    }
  }
  setLocalPtcOverride(enabled: boolean, sessionId?: string): void {
    if (sessionId !== undefined) {
      this.ptcSessionOverrides.set(sessionId, enabled);
      return;
    }
    this.ptcDefaultOverride = enabled;
  }
  async getPtcMode(
    sessionId?: string,
  ): Promise<{ readonly enabled: boolean; readonly launchOverride: boolean }> {
    let enabled =
      sessionId !== undefined ? this.ptcSessionOverrides.get(sessionId) : this.ptcDefaultOverride;
    if (enabled === undefined && sessionId !== undefined) {
      enabled = await this.cliService.getSessionPtcMode?.(sessionId);
    }
    if (enabled === undefined) {
      enabled = this.ptcDefaultOverride;
    }
    if (enabled === undefined) {
      enabled = (await this.cliService.getPtcMode?.())?.enabled === true;
    }
    return { enabled, launchOverride: this.ptcLaunchOverride };
  }
  async setPtcMode(enabled: boolean, sessionId?: string): Promise<boolean> {
    if (sessionId !== undefined) {
      this.ptcSessionOverrides.set(sessionId, enabled);
      if (typeof this.cliService.setSessionPtcMode === 'function') {
        return this.cliService.setSessionPtcMode(sessionId, enabled);
      }
      return enabled;
    }
    this.ptcDefaultOverride = enabled;
    return enabled;
  }
  async getToolSettings(sessionId?: string): Promise<ToolSettings | undefined> {
    // Until the next message the Runtime may still hold the choice of an earlier launch.
    const known = sessionId && !this.needsMinimaxServicesSync(sessionId) ? sessionId : undefined;
    const settings = await this.productAccess.getToolSettings(known);
    const choice = this.minimaxServicesOverride;
    if (!settings || choice === undefined) return settings;
    const minimaxServices = { ...settings.minimaxServices, enabled: choice, source: 'session' };
    return { ...settings, minimaxServices } as ToolSettings;
  }

  async setToolSetting(
    id: ToolSettingId,
    enabled: boolean,
    sessionId?: string,
  ): Promise<ToolSettings | undefined> {
    const settings = await this.productAccess.setToolSetting({
      id,
      enabled,
      ...(sessionId ? { sessionId } : {}),
    });
    if (id === 'minimaxServices' && settings) {
      // The saved choice replaces the launch flag. Only a daemon whose environment says otherwise
      // still has to be told for every Session of this process.
      const { enabled: effective, source } = settings.minimaxServices;
      this.minimaxServicesOverride =
        source === 'session' || effective !== enabled ? enabled : undefined;
      this.minimaxServicesSynced.clear();
      if (sessionId) await this.syncMinimaxServices(sessionId);
    }
    return settings;
  }

  private needsMinimaxServicesSync(sessionId: string): boolean {
    return (
      this.minimaxServicesOverride !== undefined || !this.minimaxServicesSynced.has(sessionId)
    );
  }

  /**
   * States this process's choice for a Session before its next Turn. Without a choice that is
   * said once, so a Session started with the flag does not keep it when resumed without one.
   */
  private async syncMinimaxServices(sessionId: string): Promise<void> {
    if (!this.needsMinimaxServicesSync(sessionId)) return;
    const choice = this.minimaxServicesOverride;
    try {
      const set = this.cliService.setSessionMinimaxServices?.bind(this.cliService);
      if (!set && choice !== undefined) throw new Error('the Runtime does not support it');
      await set?.(sessionId, choice);
    } catch (error) {
      // An older daemon has no such choice to clear, but must not ignore one that was made.
      if (choice !== undefined) {
        throw new Error(
          `Couldn't turn MiniMax services ${choice ? 'on' : 'off'} for this Session. Restart the NCode daemon, then retry.`,
          { cause: error },
        );
      }
    }
    this.minimaxServicesSynced.add(sessionId);
  }

  async getPtcSetting(): Promise<TuiPtcSetting | undefined> {
    return this.projectPtcSetting(await this.productAccess.getPtcEnabled());
  }
  async setPtcEnabled(enabled: boolean): Promise<TuiPtcSetting | undefined> {
    return this.projectPtcSetting(await this.productAccess.setPtcEnabled(enabled));
  }

  getSubagentConcurrencyLimit(): Promise<number | undefined> {
    return this.productAccess.getSubagentConcurrencyLimit();
  }

  setSubagentConcurrencyLimit(limit: number): Promise<number | undefined> {
    return this.productAccess.setSubagentConcurrencyLimit(limit);
  }

  private projectPtcSetting(enabled: boolean | undefined): TuiPtcSetting | undefined {
    if (enabled === undefined) return undefined;
    if (!this.ptcLaunchOverride) return { enabled, saved: enabled, launchOverride: false };
    // The Runtime reads the overridden config, so the saved choice comes from the file.
    const saved = this.readSavedPtc?.();
    return saved === undefined ? undefined : { enabled, saved, launchOverride: true };
  }
  listModels(sessionId?: string): Promise<TuiModel[]> {
    return this.productAccess.listModels(sessionId);
  }
  selectModel(model: TuiModelSelection, sessionId?: string): Promise<boolean> {
    return this.productAccess.selectModel(model, sessionId);
  }
  selectSessionModel(model: TuiModelSelection, sessionId: string): Promise<boolean> {
    return this.productAccess.selectSessionModel(model, sessionId);
  }
  setModelFavorite(model: TuiModelSelection, favorite: boolean): Promise<boolean> {
    return this.productAccess.setModelFavorite(model, favorite);
  }
  getAdvisor(sessionId?: string): Promise<TuiAdvisor> {
    return this.productAccess.getAdvisor(sessionId);
  }
  selectAdvisor(selection: TuiAdvisorSelection, sessionId?: string): Promise<TuiAdvisor> {
    return this.productAccess.selectAdvisor(selection, sessionId);
  }
  selectSessionAdvisor(selection: TuiAdvisorSelection, sessionId: string): Promise<TuiAdvisor> {
    return this.productAccess.selectSessionAdvisor(selection, sessionId);
  }
  getAdvisorEnabled(): Promise<boolean | undefined> {
    return this.productAccess.getAdvisorEnabled();
  }
  setAdvisorEnabled(enabled: boolean): Promise<boolean | undefined> {
    return this.productAccess.setAdvisorEnabled(enabled);
  }
  listUserModelProviders() {
    return this.productAccess.listUserModelProviders();
  }
  listProviderPresets() {
    return this.productAccess.listProviderPresets();
  }
  getCodexOAuthStatus() {
    return this.productAccess.getCodexOAuthStatus();
  }
  startCodexOAuthLogin(options?: Parameters<TuiProductAccess['startCodexOAuthLogin']>[0]) {
    return this.productAccess.startCodexOAuthLogin(options);
  }
  cancelCodexOAuthLogin(loginId: string) {
    return this.productAccess.cancelCodexOAuthLogin(loginId);
  }
  getMiniMaxApiKeyStatus() {
    return this.productAccess.getMiniMaxApiKeyStatus();
  }
  getMiniMaxModelSource() {
    return this.productAccess.getMiniMaxModelSource();
  }
  setMiniMaxModelSource(source: import('../provider/contract.js').McodeMiniMaxModelSource) {
    return this.productAccess.setMiniMaxModelSource(source);
  }
  upsertMiniMaxApiKey(input: { apiKey: string; saveAndUse?: boolean }) {
    return this.productAccess.upsertMiniMaxApiKey(input);
  }
  createUserModelProvider(input: import('../provider/contract.js').McodeCreateProviderInput) {
    return this.productAccess.createUserModelProvider(input);
  }
  discoverUserModelsCandidate(
    input: import('../provider/contract.js').McodeDiscoverProviderModelsInput,
  ) {
    return this.productAccess.discoverUserModelsCandidate(input);
  }
  saveUserModelProviderCandidate(
    input: import('../provider/contract.js').McodeSaveProviderCandidateInput,
  ) {
    return this.productAccess.saveUserModelProviderCandidate(input);
  }
  updateUserModelProvider(input: import('../provider/contract.js').McodeUpdateProviderInput) {
    return this.productAccess.updateUserModelProvider(input);
  }
  deleteUserModelProvider(providerId: string) {
    return this.productAccess.deleteUserModelProvider(providerId);
  }
  testUserModelProvider(providerId: string) {
    return this.productAccess.testUserModelProvider(providerId);
  }
  testUserModel(providerId: string, modelId: string) {
    return this.productAccess.testUserModel(providerId, modelId);
  }
  testUserModelApiKey(input: import('../provider/contract.js').McodeTestProviderApiKeyInput) {
    return this.productAccess.testUserModelApiKey(input);
  }
  unrestUserModelApiKey(providerId: string, keyId: string) {
    return this.productAccess.unrestUserModelApiKey(providerId, keyId);
  }
  getSessionUsage(sessionId: string): Promise<TuiSessionUsage> {
    return this.productAccess.getSessionUsage(sessionId);
  }
  getSessionActivity(sessionId: string): Promise<GetSessionActivityResp> {
    return this.cliService.getSessionActivity({ id: sessionId });
  }
  getSessionUsageSummary(sessionId: string) {
    return this.productAccess.getSessionUsageSummary(sessionId);
  }
  getSessionCacheWarmingStatus(sessionId: string): Promise<string | undefined> {
    return this.productAccess.getSessionCacheWarmingStatus(sessionId);
  }
  watchSessionUsageCommits(signal: AbortSignal): AsyncGenerator<string> {
    return this.eventAccess.watchSessionUsageCommits(signal);
  }
  requestCompaction(
    sessionId: string,
    agentName?: string,
    customInstructions?: string,
    reason?: string,
  ): Promise<TuiCompactionResult> {
    return this.productAccess.requestCompaction(sessionId, agentName, customInstructions, reason);
  }
  getContextSnapshot(sessionId: string) {
    return this.productAccess.getContextSnapshot(sessionId);
  }
  getActiveRun(sessionId: string): Promise<TuiActiveRunSnapshot> {
    return this.productAccess.getActiveRun(sessionId);
  }
  listSkills(agentName?: string, keyword?: string, workspaceDir?: string): Promise<TuiSkillList> {
    return this.productAccess.listSkills(agentName, keyword, workspaceDir);
  }
  listManageableSkills(
    agentName?: string,
    keyword?: string,
    workspaceDir?: string,
  ): Promise<TuiSkillList> {
    return this.productAccess.listManageableSkills(agentName, keyword, workspaceDir);
  }
  setSkillEnabled(input: TuiSetSkillEnabledInput): Promise<TuiSetSkillEnabledResult> {
    return this.productAccess.setSkillEnabled(input);
  }
  inspectProjectMcp(sessionId: string): Promise<TuiProjectMcpPreview | undefined> {
    return this.productAccess.inspectProjectMcp(sessionId);
  }
  inspectProjectMcpWorkspace(workspaceRoot: string): Promise<TuiProjectMcpPreview> {
    return this.productAccess.inspectProjectMcpWorkspace(workspaceRoot);
  }
  approveProjectMcp(input: {
    serverName: string;
    sessionId?: string;
    workspaceRoot?: string;
    expectedEntryDigest?: string;
  }): Promise<TuiProjectMcpServerPreview> {
    return this.productAccess.approveProjectMcp(input);
  }
  revokeProjectMcp(input: {
    serverName: string;
    sessionId?: string;
    workspaceRoot?: string;
  }): Promise<{ revoked: boolean; server?: TuiProjectMcpServerPreview }> {
    return this.productAccess.revokeProjectMcp(input);
  }
  listMcpServers(keyword?: string, sessionId?: string): Promise<TuiMcpServer[]> {
    return this.productAccess.listMcpServers(keyword, sessionId);
  }
  listMcpAuthStates(scope?: TuiMcpAuthScope): Promise<TuiMcpAuthStateView[]> {
    return this.productAccess.listMcpAuthStates(scope);
  }
  startMcpAuth(
    target: TuiMcpAuthTarget,
    options?: { readonly force?: boolean },
  ): Promise<TuiMcpAuthStartResult> {
    return this.productAccess.startMcpAuth(target, options);
  }
  cancelMcpAuth(attemptId: string): Promise<boolean> {
    return this.productAccess.cancelMcpAuth(attemptId);
  }
  completeMcpAuth(attemptId: string, callbackUrl: string): Promise<TuiMcpAuthOutcome> {
    return this.productAccess.completeMcpAuth(attemptId, callbackUrl);
  }
  clearMcpAuth(target: TuiMcpAuthTarget): Promise<TuiMcpAuthClearResult> {
    return this.productAccess.clearMcpAuth(target);
  }
  setMcpUserClientSecret(serverName: string, secret: string | undefined): Promise<boolean> {
    return this.productAccess.setMcpUserClientSecret(serverName, secret);
  }
  listInstalledPlugins(input?: Parameters<TuiPluginAccess['listInstalledPlugins']>[0]) {
    return this.pluginAccess.listInstalledPlugins(input);
  }
  listMarketplacePlugins(input: Parameters<TuiPluginAccess['listMarketplacePlugins']>[0]) {
    return this.pluginAccess.listMarketplacePlugins(input);
  }
  mutatePlugin(input: Parameters<TuiPluginAccess['mutatePlugin']>[0]) {
    return this.pluginAccess.mutatePlugin(input);
  }
  refreshPlugins(): Promise<void> {
    return this.pluginAccess.refreshPlugins();
  }
  listPluginMarketplaces() {
    return this.pluginAccess.listPluginMarketplaces();
  }
  addPluginMarketplace(input: Parameters<TuiPluginAccess['addPluginMarketplace']>[0]) {
    return this.pluginAccess.addPluginMarketplace(input);
  }
  refreshPluginMarketplaces(input?: Parameters<TuiPluginAccess['refreshPluginMarketplaces']>[0]) {
    return this.pluginAccess.refreshPluginMarketplaces(input);
  }
  removePluginMarketplace(input: Parameters<TuiPluginAccess['removePluginMarketplace']>[0]) {
    return this.pluginAccess.removePluginMarketplace(input);
  }

  listQueuedMessages(sessionId: string): Promise<TuiQueuedMessage[]> {
    return this.interactionAccess.listQueuedMessages(sessionId);
  }
  getQueueSnapshot(sessionId: string): Promise<TuiQueueSnapshot> {
    return this.interactionAccess.getQueueSnapshot(sessionId);
  }
  getTurnStatus(sessionId: string, turnId?: string): Promise<TuiTurnStatusSnapshot> {
    return this.interactionAccess.getTurnStatus(sessionId, turnId);
  }
  continueQueue(sessionId: string): Promise<void> {
    return this.interactionAccess.continueQueue(sessionId);
  }
  steerQueuedMessage(
    sessionId: string,
    itemId: string,
  ): Promise<{ queueItemId: string; turnId: string }> {
    return this.interactionAccess.steerQueuedMessage(sessionId, itemId);
  }
  enqueueMessage(
    sessionId: string,
    content: string,
    options?: EnqueueTuiMessageOptions,
  ): Promise<TuiQueueReceipt> {
    return this.interactionAccess.enqueueMessage(sessionId, content, options);
  }
  updateQueuedMessageContent(
    sessionId: string,
    itemId: string,
    content: string,
  ): Promise<TuiQueuedMessage | undefined> {
    return this.interactionAccess.updateQueuedMessageContent(sessionId, itemId, content);
  }
  deleteQueuedMessage(sessionId: string, itemId: string): Promise<TuiQueuedMessage | undefined> {
    return this.interactionAccess.deleteQueuedMessage(sessionId, itemId);
  }
  getPendingQuestionnaire(
    agentName: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<TuiQuestionnaireRequest | undefined> {
    return this.interactionAccess.getPendingQuestionnaire(agentName, sessionId, signal);
  }

  getLatestPlanReview(
    agentName: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<TuiQuestionnaireRequest | undefined> {
    return this.interactionAccess.getLatestPlanReview(agentName, sessionId, signal);
  }

  getPlanModeCapabilities(): Promise<{ readonly entryEnabled: boolean }> {
    return this.interactionAccess.getPlanModeCapabilities();
  }
  replyQuestionnaire(
    agentName: string,
    requestId: string,
    answers: TuiQuestionnaireReplyAnswer[],
  ): Promise<boolean> {
    return this.interactionAccess.replyQuestionnaire(agentName, requestId, answers);
  }
  dismissQuestionnaire(agentName: string, requestId: string): Promise<boolean> {
    return this.interactionAccess.dismissQuestionnaire(agentName, requestId);
  }
  listPendingPermissions(signal?: AbortSignal): Promise<TuiPendingPermission[]> {
    return this.interactionAccess.listPendingPermissions(signal);
  }
  replyPermission(
    agentName: string,
    requestId: string,
    decision: TuiPermissionDecision,
  ): Promise<boolean> {
    return this.interactionAccess.replyPermission(agentName, requestId, decision);
  }

  watchEvents(signal: AbortSignal): AsyncGenerator<TuiRuntimeEvent> {
    return this.eventAccess.watch(signal);
  }
  watchSessionTurn(
    sessionId: string,
    turnId: string,
    signal: AbortSignal,
    options?: WatchTuiSessionTurnOptions,
  ): AsyncGenerator<TuiStreamEvent> {
    return this.conversationAccess.resumeSession(
      {
        id: sessionId,
        ...(options?.afterMsgId ? { afterMsgId: options.afterMsgId } : {}),
        ...(options?.afterCursor ? { afterCursor: options.afterCursor } : {}),
      },
      turnId,
      signal,
    );
  }
  getDelegationSnapshot(rootSessionId: string): Promise<TuiDelegationSnapshot> {
    return this.delegationAccess.getSnapshot(rootSessionId);
  }

  async listBackgroundTasks(
    ownerSessionId: string,
    options?: TuiBackgroundTaskListOptions,
  ): Promise<readonly TuiBackgroundTask[]> {
    const activeStatuses = ['queued', 'running', 'stopping'] as const;
    const terminalStatuses = ['succeeded', 'failed', 'canceled', 'lost'] as const;
    // Subagent rows are part of every projection now: a subagent promoted
    // foreground→background is a background task of the session and must reach
    // the work bar (owner bug 2026-11-06). The `includeSubagent` option stays
    // for the explicit lifetime callers; `machineStatus` additionally asks the
    // Runtime for each terminal task's root notification ledger state.
    const kinds = ['bash', 'workflow', 'custom', 'subagent'] as const;
    const query = options?.machineStatus
      ? { kinds: [...kinds], includeNotification: true }
      : { kinds: [...kinds] };
    const [active, terminal] = await Promise.all([
      this.cliService.listBackgroundTasks({
        ownerSessionId,
        statuses: activeStatuses,
        ...query,
        limit: 100,
      }),
      this.cliService.listBackgroundTasks({
        ownerSessionId,
        statuses: terminalStatuses,
        ...query,
        limit: 100,
      }),
    ]);
    const tasks = new Map([...active, ...terminal].map((task) => [task.taskId, task]));
    return [...tasks.values()]
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .map((task) => ({
        taskId: task.taskId,
        kind: task.kind,
        status: task.status,
        ownerSessionId: task.ownerSessionId,
        ...(task.description ? { description: task.description } : {}),
        ...(task.kind === 'bash' && typeof task.metadata?.command === 'string'
          ? { command: task.metadata.command }
          : {}),
        createdAtMs: task.createdAt,
        updatedAtMs: task.updatedAt,
        ...(task.startedAt !== undefined ? { startedAtMs: task.startedAt } : {}),
        ...(task.endedAt !== undefined ? { endedAtMs: task.endedAt } : {}),
        ...(task.deliveredAt !== undefined ? { deliveredAtMs: task.deliveredAt } : {}),
        ...(task.lastError?.message ? { lastError: task.lastError.message } : {}),
        ...(task.kind === 'bash' && task.metadata?.executionMode === 'managed_foreground'
          ? { foreground: true as const }
          : {}),
        ...(task.kind === 'subagent' && typeof task.metadata?.childSessionId === 'string'
          ? { childSessionId: task.metadata.childSessionId }
          : {}),
        ...(task.notification
          ? {
              notification: {
                state: task.notification.state,
                ...(task.notification.turnId ? { turnId: task.notification.turnId } : {}),
              },
            }
          : {}),
      }));
  }

  stopDelegation(
    rootSessionId: string,
    options?: TuiDelegationStopOptions,
  ): Promise<TuiDelegationStopReceipt> {
    return this.delegationAccess.stop(rootSessionId, options);
  }
}

function mergeSessionContextStrategy(
  base: SessionContextStrategyPayload | undefined,
  override: SessionContextStrategyPayload | undefined,
): SessionContextStrategyPayload | undefined {
  if (!base && !override) return undefined;
  const merged: SessionContextStrategyPayload = {
    ...(base ?? {}),
    ...(override ?? {}),
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function createTuiQueueRequestId(): string {
  return `minimax-code_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Maps a per-session permission-mode call onto one honest outcome: an
 * outdated daemon (its allowlist has no such method → METHOD_NOT_ALLOWED) or
 * a registry-less host surfaces as {@link TuiSessionPermissionModeUnsupportedError},
 * never as a silent process-mode fallback.
 */
async function resolveSessionPermissionModeCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === 'METHOD_NOT_ALLOWED'
    ) {
      throw new TuiSessionPermissionModeUnsupportedError(error);
    }
    throw error;
  }
}

async function resolveSessionToolPolicyCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === 'METHOD_NOT_ALLOWED'
    ) {
      throw new TuiSessionToolPolicyUnsupportedError(error);
    }
    throw error;
  }
}

/**
 * The registry/CliService entry (Sets) and the daemon RPC's wire view (arrays)
 * both land here; normalize to the port's wire view.
 */
function toToolPolicyView(
  entry:
    | {
        readonly allow: ReadonlySet<string> | readonly string[];
        readonly servers: ReadonlySet<string> | readonly string[];
        readonly origin: string;
      }
    | undefined,
): TuiSessionToolPolicyEntry | undefined {
  return entry === undefined
    ? undefined
    : {
        allow: [...entry.allow],
        servers: [...entry.servers],
        origin: entry.origin as TuiSessionToolPolicyOrigin,
      };
}
