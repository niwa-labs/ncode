import type { TuiAttachment, TuiTransportAttachment } from '../types/invocation.js';
import type { GlobalThreadGoal } from '@mavis/shared/global-events';
import type { ContextStrategyPreset, StageTrackingMode } from '@mavis/protocol/local';
import type {
  TuiCompactionResult,
  TuiMcpServer,
  TuiModel,
  TuiPendingPermission,
  TuiQuestionnaireReplyAnswer,
  TuiQuestionnaireRequest,
  TuiQueuedMessage,
  TuiQueueReceipt,
  TuiSessionUsage,
  TuiSessionUsageSummary,
  TuiSkillList,
} from '../types/runtime-models.js';
import type { TuiRuntimeEvent } from '../types/runtime-events.js';
import type { TuiPermissionMode } from '../application/permission-mode.js';
import type { TuiSandboxFilesystemMode } from '../application/sandbox-mode.js';
import type { TuiMessage, TuiStreamEvent } from './stream-events.js';
import type { McodeProviderRuntimePort } from '../provider/contract.js';
import type { McodePluginRuntimeAccess } from '../plugin/contract.js';
import type { TuiDailyCheckinOutcome } from '../checkin/application.js';
import type {
  AbortSessionReq,
  AcpPermissionMode,
  CliSendMessageReq,
  CliSendMessageOptions,
  ConversationSteerInput,
  ConversationSteerResult,
  GetSessionActivityResp,
  SessionPermissionModeEntry,
  SessionToolPolicyOrigin,
  SetModeResult,
} from '@mavis/local-runtime-v2/cli-service';

/** Wire-legal per-session permission modes (spec §2.2). */
export type TuiSessionPermissionMode = AcpPermissionMode;
export type TuiSessionPermissionModeOrigin = SessionPermissionModeEntry['origin'];
export type TuiSessionPermissionModeResult = SetModeResult;

export type TuiSessionToolPolicyOrigin = SessionToolPolicyOrigin;
/** Wire view of a Session's tool policy: the kept built-ins and its own MCP servers. */
export type TuiSessionToolPolicyEntry = {
  readonly allow: readonly string[];
  readonly servers: readonly string[];
  readonly origin: TuiSessionToolPolicyOrigin;
};
/** One validated bind request: absent fields are ABSENT (never null) over JSON. */
export type TuiSessionToolPolicyBindRequest = {
  readonly allow?: readonly string[];
  readonly servers?: readonly string[];
};
export type TuiSessionToolPolicyBindResult =
  | { readonly ok: true; readonly entry?: TuiSessionToolPolicyEntry }
  | {
      readonly ok: false;
      readonly error: { readonly code: 'turn_active'; readonly current: TuiSessionToolPolicyEntry | null };
    };

/**
 * The runtime cannot serve per-session tool policies (an outdated daemon
 * without the new RPC, or a host without the registry). ACP must fail loudly
 * (-32603) instead of silently falling back to the all-tools mode.
 */
export class TuiSessionToolPolicyUnsupportedError extends Error {
  constructor(cause?: unknown) {
    super('runtime does not support per-session tool policy; restart ncoded');
    this.name = 'TuiSessionToolPolicyUnsupportedError';
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

/**
 * The runtime cannot serve per-session permission modes (an outdated daemon
 * without the new RPC, or a host without the registry). ACP must fail loudly
 * (-32603) instead of silently falling back to the process mode.
 */
export class TuiSessionPermissionModeUnsupportedError extends Error {
  constructor(cause?: unknown) {
    super('runtime does not support per-session permissionMode; restart ncoded');
    this.name = 'TuiSessionPermissionModeUnsupportedError';
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

export type { TuiMessage, TuiMessagePart, TuiStreamEvent, TuiToolCall } from './stream-events.js';
export type { TuiRuntimeEvent } from '../types/runtime-events.js';

/** TUI presentation choice for the two rewind modes exposed by DesktopService. */
export type TuiRewindScope = 'conversation' | 'conversation_and_files';

export interface TuiSessionInputSummary {
  userMessageId: string;
  assistantMessageId?: string;
  contentHead?: string;
  timestamp: number;
  fileChangeCount: number;
}

export interface TuiRewindPreviewFile {
  readonly filePath: string;
  readonly action: string;
  readonly skipped: boolean;
}

export interface TuiRewindPreviewTurn {
  readonly turnId: string;
  readonly files: readonly TuiRewindPreviewFile[];
}

export interface TuiRewindPreview {
  readonly turns: readonly TuiRewindPreviewTurn[];
}

export interface TuiRewindTurnDiffOutcome {
  status: string;
  revertedTurnIds?: readonly string[];
  errorCode?: string;
}

export interface TuiRewindResult {
  rewound: boolean;
  displayRevision?: string;
  historyRevision?: string;
  deletedMessageIds?: readonly string[];
  turnDiffRewind?: TuiRewindTurnDiffOutcome;
}

export interface TuiRewindInput {
  sessionId: string;
  userMessageId: string;
  clientRequestId: string;
  rewindTurnDiff?: boolean;
}

export interface TuiEditMessageAttachment {
  type: 'file' | 'image';
  fileName: string;
  mimeType: string;
  sizeBytes?: number;
  filePath?: string;
  assetId?: string;
}

export interface TuiEditMessageInput extends TuiRewindInput {
  content: string;
  attachments?: readonly TuiEditMessageAttachment[];
}

export interface TuiEditMessageResult extends TuiRewindResult {
  turnId?: string;
  userMessageId?: string;
}

export interface TuiSession {
  sessionId: string;
  agentName?: string;
  title?: string;
  parentSessionId?: string;
  sessionType?: 'root' | 'branch';
  sessionKind?: string;
  visibility?: 'visible' | 'hidden';
  purpose?: string;
  archived?: boolean;
  workspaceDir?: string;
  createdAt?: number | string;
  updatedAt?: number | string;
  status?: string;
  errorMessage?: string;
  errorCode?: number;
  errorSource?: string;
  errorDetail?: string;
  errorProviderId?: string;
  interactionMode?: 'plan';
  /**
   * Session-scoped model echo. `thinking.effort` is the authoritative
   * think-effort for this Session; the model roster only reports the
   * available options, never the chosen one.
   */
  model?: TuiSessionModelSelection;
}

export interface TuiSessionModelSelection {
  providerId?: string;
  modelId?: string;
  variant?: string;
  thinking?: TuiModelThinkingSelection;
}

export interface CreateTuiSessionInput {
  sessionId?: string;
  workspaceDir: string;
  title?: string;
  mcpServers?: readonly TuiSessionMcpServer[];
  /** Parent Session of a branch child. Required to create a BTW side session. */
  parentSessionId?: string;
  /** `hidden` keeps the Session out of every user-facing Session list. */
  visibility?: 'visible' | 'hidden';
  /**
   * Session purpose marker. Runtime derives `sessionKind: 'peek'` from a
   * `peek_` / `peek:` prefix on a branch child, and every Session-list index
   * predicate already excludes `peek`, so a peek purpose is what keeps a side
   * Session out of `/sessions` and `/resume` without a schema change.
   */
  purpose?: string;
  contextMode?: ContextStrategyPreset;
  stages?: StageTrackingMode;
}

export type TuiSessionMcpServer =
  | {
      readonly name: string;
      readonly type: 'stdio';
      readonly command: string;
      readonly args: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
    }
  | {
      readonly name: string;
      readonly type: 'http' | 'sse';
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
    };

export interface ListTuiSessionsOptions {
  limit?: number;
  cursor?: string;
  includeArchived?: boolean;
  onlyArchived?: boolean;
  includeHidden?: boolean;
  includePurposePrefix?: string;
  excludePurposePrefix?: string;
}

export interface ListTuiSessionPageInput extends ListTuiSessionsOptions {
  agentName?: string;
  allAgents?: boolean;
  workspaceDir?: string;
}

export interface TuiSessionPage {
  sessions: TuiSession[];
  hasMore: boolean;
  nextCursor?: string;
}

export interface TuiMessagePageInput {
  limit?: number;
  before?: string;
}

export interface TuiMessagePage {
  messages: TuiMessage[];
  hasMore: boolean;
  nextCursor?: string;
}

export interface TuiSessionPort {
  newSessionId?(): string;
  createSession(input: CreateTuiSessionInput): Promise<TuiSession>;
  configureSessionMcpServers(
    sessionId: string,
    servers: readonly TuiSessionMcpServer[],
  ): Promise<void>;
  clearSessionMcpServers(sessionId: string): Promise<void>;
  listSessions(agentName?: string, options?: ListTuiSessionsOptions): Promise<TuiSession[]>;
  listSessionPage(input?: ListTuiSessionPageInput): Promise<TuiSessionPage>;
  /** @deprecated Use the object-shaped input overload. */
  listSessionPage(agentName?: string, options?: ListTuiSessionsOptions): Promise<TuiSessionPage>;
  getSession(sessionId: string): Promise<TuiSession>;
  getMessages(sessionId: string, limit?: number): Promise<TuiMessage[]>;
  listMessagePage(sessionId: string, input?: TuiMessagePageInput): Promise<TuiMessagePage>;
  renameSession(sessionId: string, title: string): Promise<TuiSession>;
  archiveSession(sessionId: string, archived: boolean): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;
  listSessionInputSummaries(
    sessionId: string,
    input?: { limit?: number; before?: string },
  ): Promise<readonly TuiSessionInputSummary[]>;
  getSessionRewindPreview(input: {
    sessionId: string;
    userMessageId: string;
  }): Promise<TuiRewindPreview>;
  rewindSession(input: TuiRewindInput): Promise<TuiRewindResult>;
  editSessionMessage(input: TuiEditMessageInput): Promise<TuiEditMessageResult>;
}

export interface TuiSessionForkOptions {
  canFork: boolean;
  unavailableReason?: string;
  suggestedTitle?: string;
  nextForkOrdinal?: number;
  sourceTitle?: string;
  worktreeVisible: boolean;
  worktreeEligible: boolean;
  worktreeUnavailableReason?: string;
}

export interface ForkTuiSessionInput {
  sessionId: string;
  assistantMessageId?: string;
  clientRequestId: string;
  title?: string;
  useSuggestedTitle: boolean;
  createIsolatedWorktree: boolean;
}

export interface TuiSessionForkResult {
  session: TuiSession;
  forkOriginMessageId?: string;
  sourceDisplayMessageId?: string;
  displayRevision?: string;
  historyRevision?: string;
}

export interface TuiSessionForkPort {
  getSessionForkOptions(
    sessionId: string,
    assistantMessageId?: string,
  ): Promise<TuiSessionForkOptions>;
  forkSession(input: ForkTuiSessionInput): Promise<TuiSessionForkResult>;
}

export interface TuiConfigurationPort extends McodeProviderRuntimePort {
  getRuntimeDiagnostics(): Promise<TuiRuntimeDiagnostics>;
  getInstructionSources(workspaceDir: string): Promise<readonly TuiInstructionSource[]>;
  getAccountStatus(
    sessionId?: string,
    options?: TuiAccountStatusOptions,
  ): Promise<TuiAccountStatus>;
  getPermissionMode(): Promise<TuiPermissionMode | undefined>;
  setPermissionMode(mode: TuiPermissionMode): Promise<TuiPermissionMode>;
  /**
   * Per-session permission mode (spec §2.2): `bind` rides session/new, load
   * and resume (it also lifts the lock); `set` rides set_config_option
   * (refused with `locked` after the first accepted prompt); `get` reads the
   * Session's bound mode. Optional so older runtime mocks stay assignable;
   * the ACP layer treats an absent method like an outdated daemon (-32603).
   */
  bindSessionPermissionMode?(
    sessionId: string,
    mode: TuiSessionPermissionMode,
    origin: TuiSessionPermissionModeOrigin,
  ): Promise<TuiSessionPermissionModeResult>;
  setSessionPermissionMode?(
    sessionId: string,
    mode: TuiSessionPermissionMode,
  ): Promise<TuiSessionPermissionModeResult>;
  getSessionPermissionMode?(
    sessionId: string,
  ): Promise<TuiSessionPermissionMode | undefined>;
  setSessionContextStrategy?(
    sessionId: string,
    strategy: {
      readonly contextMode?: ContextStrategyPreset;
      readonly stages?: StageTrackingMode;
    },
  ): Promise<{
    readonly contextMode?: ContextStrategyPreset;
    readonly stages?: StageTrackingMode;
  }>;
  getSessionContextStrategy?(
    sessionId: string,
  ): Promise<
    | {
        readonly contextMode?: ContextStrategyPreset;
        readonly stages?: StageTrackingMode;
      }
    | undefined
  >;
  /**
   * Per-session built-in tool policy (`minimax-code/toolPolicy`): `bind`
   * rides session/new, load and resume with the client's validated allow
   * list and the names of the MCP servers the same request supplied (under
   * an exact policy only those servers' tools stay reachable). Optional so
   * runtime mocks stay assignable; the ACP layer treats an absent method as
   * an unsupported runtime (-32603).
   */
  bindSessionToolPolicy?(
    sessionId: string,
    request: TuiSessionToolPolicyBindRequest,
    origin: TuiSessionToolPolicyOrigin,
  ): Promise<TuiSessionToolPolicyBindResult>;
  getSessionToolPolicy?(
    sessionId: string,
  ): Promise<TuiSessionToolPolicyEntry | undefined>;
  /**
   * Whether the destructive-delete guard is enforced. `undefined` means the
   * host does not own this setting, which the UI reports instead of guessing.
   *
   * Optional like {@link setModelFavorite}: a host that predates the setting
   * must degrade to "unmanaged", never break permission hydration.
   */
  getDangerousCommandGateEnabled?(): Promise<boolean | undefined>;
  setDangerousCommandGateEnabled?(enabled: boolean): Promise<boolean>;
  /**
   * The sandbox filesystem level the host enforces. `undefined` means the host
   * runs no sandbox, which the UI reports instead of naming a level nothing is
   * enforcing.
   *
   * Optional like the delete guard: a host that predates the setting must
   * degrade to "managed by host", never break the sandbox command.
   */
  getSandboxFilesystemMode?(): Promise<TuiSandboxFilesystemMode | undefined>;
  setSandboxFilesystemMode?(mode: TuiSandboxFilesystemMode): Promise<TuiSandboxFilesystemMode>;
  listModels(sessionId?: string): Promise<TuiModel[]>;
  selectModel(model: TuiModelSelection, sessionId?: string): Promise<boolean>;
  selectSessionModel(model: TuiModelSelection, sessionId: string): Promise<boolean>;
  /** Stars or unstars a model; resolves false when favorites are unavailable. */
  setModelFavorite?(model: TuiModelSelection, favorite: boolean): Promise<boolean>;
  getAdvisorEnabled?(): Promise<boolean>;
  setAdvisorEnabled?(enabled: boolean): Promise<boolean>;
  getAdvisor?(sessionId?: string): Promise<TuiAdvisorState>;
  selectAdvisor?(selection: TuiAdvisorSelection, sessionId?: string): Promise<TuiAdvisorState>;
  selectSessionAdvisor?(selection: TuiAdvisorSelection, sessionId: string): Promise<TuiAdvisorState>;
}

export interface TuiAdvisorState {
  readonly enabled: boolean;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly thinking?: { readonly effort: string };
  readonly contextLimit?: number;
}

export interface TuiAdvisorSelection {
  readonly enabled: boolean;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly thinking?: { readonly effort?: string } | null;
  readonly contextLimit?: number;
}

export interface TuiAccountStatusOptions {
  /** Inspect the model selected for this invocation without changing saved configuration. */
  readonly model?: TuiModelSelection;
  /** Validate the MiniMax account even when the selected model uses an API key. */
  readonly requireManagedAuth?: boolean;
  includeMembership?: boolean;
  /** Bypass completed account/membership caches while still coalescing in-flight work. */
  forceRefresh?: boolean;
}

export interface TuiInspectionPort {
  getSessionUsage(sessionId: string): Promise<TuiSessionUsage>;
  getSessionActivity?(sessionId: string): Promise<GetSessionActivityResp>;
  /**
   * Durable liveness probe (incident 2026-11-15): the admitted active Turn
   * and the latest turn activity from the ingress ledger — "is a Turn
   * running and when did it last move" in one cheap read, for integrators
   * that would otherwise poll session history pages. `undefined` when the
   * runtime predates the port.
   */
  getTurnStatus?(sessionId: string, turnId?: string): Promise<TuiTurnStatusSnapshot>;
  getSessionUsageSummary?(sessionId: string): Promise<TuiSessionUsageSummary>;
  /**
   * W10 `/session` warmer status: the one-line prompt-cache warming status
   * of the Session, `undefined` when the host keeps no warmer state (warming
   * off, unknown session, or a runtime that predates the port).
   */
  getSessionCacheWarmingStatus?(sessionId: string): Promise<string | undefined>;
  watchSessionUsageCommits?(signal: AbortSignal): AsyncGenerator<string>;
  requestCompaction(
    sessionId: string,
    agentName?: string,
    customInstructions?: string,
  ): Promise<TuiCompactionResult>;
  listSkills(agentName?: string, keyword?: string, workspaceDir?: string): Promise<TuiSkillList>;
  listMcpServers(keyword?: string, sessionId?: string): Promise<TuiMcpServer[]>;
  inspectProjectMcp(sessionId: string): Promise<TuiProjectMcpPreview | undefined>;
  listMcpAuthStates?(options?: {
    readonly workspaceRoot?: string;
    readonly sessionId?: string;
  }): Promise<readonly TuiMcpAuthTargetState[]>;
  testMcpAuth?(target: TuiMcpAuthTarget): Promise<TuiMcpAuthTestResult>;
  startMcpAuth?(input: TuiMcpAuthStartInput): Promise<TuiMcpAuthStartResult>;
  cancelMcpAuth?(attemptId: string): Promise<{ readonly cancelled: boolean }>;
  completeMcpAuth?(attemptId: string, redirectUrl: string): Promise<TuiMcpAuthCompleteResult>;
  clearMcpAuth?(target: TuiMcpAuthTarget): Promise<TuiMcpAuthTargetState>;
  setMcpUserClientSecret?(
    serverName: string,
    secret: string | null,
  ): Promise<{ readonly configured: boolean }>;
  getContextSnapshot(sessionId: string): Promise<TuiContextSnapshotResponse>;
}

export type TuiMcpAuthTarget =
  | { readonly kind: 'user'; readonly serverName: string }
  | { readonly kind: 'project'; readonly serverName: string; readonly workspaceRoot: string }
  | {
      readonly kind: 'plugin';
      readonly serverName: string;
      readonly pluginName: string;
      readonly pluginMarketplace?: string;
    };

export type TuiMcpAuthState =
  | 'unknown'
  | 'not_required'
  | 'static'
  | 'needs_auth'
  | 'needs_reauth'
  | 'authorizing'
  | 'authorized'
  | 'failed';

export interface TuiMcpAuthTargetState {
  readonly target: TuiMcpAuthTarget;
  readonly authState: TuiMcpAuthState;
  readonly trust: 'trusted' | 'confirm';
  readonly serverOrigin?: string;
  readonly reason?: string;
  readonly missingScopes?: readonly string[];
  readonly attemptId?: string;
  readonly lastAttemptId?: string;
  readonly lastAttemptOutcome?: 'authorized' | 'failed' | 'cancelled';
  readonly lastAttemptErrorCode?: string;
  readonly clientSecretConfigured?: boolean;
}

export interface TuiMcpAuthConfirmation {
  readonly sourceLabel: string;
  readonly serverOrigin: string;
  readonly issuer: string;
  readonly authorizationHost?: string;
  readonly clientId: string;
  readonly confirmationToken: string;
}

export interface TuiMcpAuthStartInput {
  readonly target: TuiMcpAuthTarget;
  readonly forceReauth?: boolean;
  readonly confirmationToken?: string;
}

export type TuiMcpAuthStartResult =
  | { readonly status: 'authorized'; readonly state: TuiMcpAuthTargetState }
  | {
      readonly status: 'confirm';
      readonly confirmation: TuiMcpAuthConfirmation;
      readonly state: TuiMcpAuthTargetState;
    }
  | {
      readonly status: 'pending';
      readonly attemptId: string;
      readonly authorizationUrl: string;
      readonly redirectUrl: string;
      readonly state: TuiMcpAuthTargetState;
    };

export interface TuiMcpAuthCompleteResult {
  readonly state: TuiMcpAuthTargetState;
  readonly errorCode?: string;
}

export interface TuiMcpAuthTestResult {
  readonly state: TuiMcpAuthTargetState;
  readonly errorCode?: string;
}

export type TuiContextComponentKind =
  | 'SYSTEM_PROMPT'
  | 'MEMORY'
  | 'TOOLS'
  | 'SKILLS'
  | 'MESSAGES'
  | 'OTHER';

export interface TuiContextUsageSnapshot {
  readonly contextWindowTokens: number;
  readonly usedTokens: number;
  readonly totalCountSource: 'LOCAL_ESTIMATE' | 'PROVIDER_USAGE_ANCHORED';
  readonly components: ReadonlyArray<{
    readonly kind: TuiContextComponentKind;
    readonly tokens: number;
  }>;
}

export interface TuiContextStructurerSubtask {
  readonly id: string;
  readonly title: string;
  readonly status: 'done' | 'in_progress' | 'todo' | 'blocked';
  readonly parentId?: string;
  readonly progressPct?: number;
  readonly done?: boolean;
  readonly isStage?: boolean;
}

export interface TuiContextStructurerSnapshot {
  readonly sessionId: string;
  readonly mode: 'living' | 'shelf' | 'tree_fold';
  readonly topology: 'flat_list' | 'tree' | 'dag' | 'nested_graph' | 'file_map';
  readonly usedTokens?: number;
  readonly systemTokens?: number;
  readonly toolsTokens?: number;
  readonly contextWindowTokens?: number;
  readonly modelId?: string;
  readonly effort?: string;
  readonly flushCount: number;
  readonly rolloverCount?: number;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  readonly structuredTokens?: number;
  readonly rawKeptTokens?: number;
  readonly rawTailTokens?: number;
  readonly stageGuidance?: string;
  readonly outOfScope?: readonly string[];
  readonly lastRewrittenAtMs?: number;
  readonly subtasks: readonly TuiContextStructurerSubtask[];
}

export interface TuiContextSnapshotResponse {
  readonly status: 'loading' | 'empty' | 'live' | 'stale';
  readonly model?: {
    readonly provider: string;
    readonly id: string;
    readonly contextWindow?: number;
  };
  readonly contextUsage?: TuiContextUsageSnapshot;
  readonly compaction?: {
    readonly state: 'never' | 'running' | 'completed' | 'failed';
    readonly lastCompactedAtMs?: number;
  };
  readonly structurer?: TuiContextStructurerSnapshot;
}

/** Mirrors the durable turn-liveness view served over the ACP extension. */
export interface TuiTurnStatusSnapshot {
  readonly activeTurn: {
    readonly turnId: string;
    readonly busyReason: 'turn' | 'compaction';
    readonly locallyOwned: boolean;
  } | null;
  readonly latestActivity: {
    readonly turnId: string;
    readonly acceptedAtMs: number;
    readonly completedAtMs?: number;
    readonly outcome?: 'completed' | 'failed' | 'aborted';
    readonly activityAtMs: number;
    readonly failureReason?: string;
  } | null;
}

export interface TuiFeedbackPort {
  prepareFeedback(input: { description: string; sessionId?: string }): Promise<TuiFeedbackPreview>;
  submitFeedback(draftId: string, options?: TuiFeedbackSubmitOptions): Promise<TuiFeedbackReceipt>;
  cancelFeedback(draftId: string): Promise<boolean>;
}

export interface TuiDailyCheckin {
  runDailyCheckin(): Promise<TuiDailyCheckinOutcome>;
}

export interface TuiQueueSnapshot {
  readonly items: readonly TuiQueuedMessage[];
  readonly paused: boolean;
  readonly pendingCount: number;
}

export interface TuiQueuePort {
  getQueueSnapshot(sessionId: string): Promise<TuiQueueSnapshot>;
  continueQueue(sessionId: string): Promise<void>;
  listQueuedMessages(sessionId: string): Promise<TuiQueuedMessage[]>;
  steerQueuedMessage(
    sessionId: string,
    itemId: string,
  ): Promise<{ queueItemId: string; turnId: string }>;
  enqueueMessage(
    sessionId: string,
    content: string,
    options?: EnqueueTuiMessageOptions,
  ): Promise<TuiQueueReceipt>;
  updateQueuedMessageContent(
    sessionId: string,
    itemId: string,
    content: string,
  ): Promise<TuiQueuedMessage | undefined>;
  deleteQueuedMessage(sessionId: string, itemId: string): Promise<TuiQueuedMessage | undefined>;
}

export interface TuiInteractionPort {
  getPendingQuestionnaire(
    agentName: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<TuiQuestionnaireRequest | undefined>;
  getLatestPlanReview(
    agentName: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<TuiQuestionnaireRequest | undefined>;
  getPlanModeCapabilities(): Promise<{ readonly entryEnabled: boolean }>;
  replyQuestionnaire(
    agentName: string,
    requestId: string,
    answers: TuiQuestionnaireReplyAnswer[],
  ): Promise<boolean>;
  dismissQuestionnaire(agentName: string, requestId: string): Promise<boolean>;
  listPendingPermissions(signal?: AbortSignal): Promise<TuiPendingPermission[]>;
  replyPermission(
    agentName: string,
    requestId: string,
    decision: TuiPermissionDecision,
  ): Promise<boolean>;
}

export interface TuiRuntimeEventPort {
  watchEvents(signal: AbortSignal): AsyncGenerator<TuiRuntimeEvent>;
}

export interface TuiGoalPort {
  isGoalEnabled(): boolean;
  getGoal(sessionId: string): Promise<GlobalThreadGoal | undefined>;
  createGoal(input: {
    readonly sessionId: string;
    readonly objective: string;
    readonly tokenBudget?: number | null;
    readonly attachments?: readonly TuiAttachment[];
  }): Promise<GlobalThreadGoal>;
  patchGoal(
    sessionId: string,
    patch: {
      readonly status?: GlobalThreadGoal['status'];
      readonly objective?: string;
      readonly tokenBudget?: number | null;
    },
  ): Promise<GlobalThreadGoal>;
  clearGoal(sessionId: string): Promise<boolean>;
}

export interface TuiSessionTurnPort {
  watchSessionTurn(
    sessionId: string,
    turnId: string,
    signal: AbortSignal,
    options?: WatchTuiSessionTurnOptions,
  ): AsyncGenerator<TuiStreamEvent>;
}

export interface TuiConversationPort {
  sendMessage(
    req: CliSendMessageReq,
    signal?: AbortSignal,
    options?: CliSendMessageOptions,
  ): AsyncGenerator<TuiStreamEvent>;
  abortSession(req: AbortSessionReq): Promise<boolean>;
  steer(input: ConversationSteerInput): Promise<ConversationSteerResult>;
}

export interface WatchTuiSessionTurnOptions {
  afterMsgId?: string;
  afterCursor?: string;
}

export interface TuiWorkspaceFileEntry {
  name: string;
  path: string;
  type: 'file' | 'directory';
  ignored?: boolean;
}

export interface TuiWorkspaceRoot {
  path: string;
  label?: string;
  primary?: boolean;
}

export interface TuiWorkspaceFileCandidate {
  workspaceDir: string;
  path: string;
}

export interface TuiWorkspaceTreeCandidate extends TuiWorkspaceFileEntry {
  workspaceDir: string;
}

/**
 * A pull request / merge request the current branch is known to belong to.
 *
 * Recorded by the Runtime when an agent turn ran `gh pr create|view` or
 * `glab mr create|view`; never fetched from a git host, so it is present only
 * for branches whose review passed through this machine.
 */
export interface TuiReviewLink {
  vendor: 'github' | 'gitlab';
  url: string;
  number: number;
}

export interface TuiWorkspaceGitMetadata {
  isGitRepo: boolean;
  branch: string;
  detached: boolean;
  isWorktree: boolean;
  reviewLink?: TuiReviewLink;
}

export interface TuiWorkspaceGitPort {
  getWorkspaceGitMetadata(workspaceDir: string): Promise<TuiWorkspaceGitMetadata>;
}

export interface TuiWorkspaceFilePort {
  listWorkspaceFileTree(
    workspaceDir: string,
    path?: string,
    signal?: AbortSignal,
  ): Promise<TuiWorkspaceFileEntry[]>;
  searchWorkspaceFiles(
    workspaceDir: string,
    query: string,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<string[]>;
  listWorkspaceFileTreeCandidates?(
    request: {
      roots: readonly TuiWorkspaceRoot[];
      path?: string;
    },
    signal?: AbortSignal,
  ): Promise<TuiWorkspaceTreeCandidate[]>;
  searchWorkspaceFileCandidates?(
    request: {
      roots: readonly TuiWorkspaceRoot[];
      query: string;
      limit?: number;
    },
    signal?: AbortSignal,
  ): Promise<TuiWorkspaceFileCandidate[]>;
}

export type TuiDelegatedAgentStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'unknown';

export interface TuiDelegatedAgent {
  sessionId: string;
  parentSessionId: string;
  agentName?: string;
  task?: string;
  status: TuiDelegatedAgentStatus;
  backgroundTaskId?: string;
  createdAtMs?: number;
  updatedAtMs?: number;
  errorMessage?: string;
}

export interface TuiDelegationSnapshot {
  schemaVersion: 1;
  rootSessionId: string;
  members: TuiDelegatedAgent[];
}

export interface TuiDelegationStopReceipt {
  schemaVersion: 1;
  rootSessionId: string;
  targetSessionId?: string;
  rootStopped: boolean;
  stoppedSessionIds: string[];
  activeSessionIds: string[];
  failedSessionIds: string[];
}

export interface TuiStopDelegationOptions {
  readonly targetSessionId?: string;
}

export interface TuiDelegationPort {
  getDelegationSnapshot(rootSessionId: string): Promise<TuiDelegationSnapshot>;
  stopDelegation(
    rootSessionId: string,
    options?: TuiStopDelegationOptions,
  ): Promise<TuiDelegationStopReceipt>;
}

export type TuiBackgroundTaskStatus =
  | 'queued'
  | 'running'
  | 'stopping'
  | 'succeeded'
  | 'failed'
  | 'canceled'
  | 'lost';

export interface TuiBackgroundTask {
  readonly taskId: string;
  readonly kind: 'bash' | 'workflow' | 'custom' | 'subagent';
  readonly status: TuiBackgroundTaskStatus;
  readonly ownerSessionId: string;
  readonly description?: string;
  /** Full Bash source, distinct from the Runtime's shortened list description. */
  readonly command?: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly startedAtMs?: number;
  readonly endedAtMs?: number;
  readonly deliveredAtMs?: number;
  readonly lastError?: string;
  /** Bash still owned by its foreground tool call (not auto-promoted to the background). */
  readonly foreground?: true;
}

export interface TuiBackgroundTaskCapability {
  /**
   * The work panel projection always includes subagent rows: a subagent
   * promoted foreground→background is a background task of the session and
   * must be visible in the work bar (owner bug 2026-11-06) — the agent-team
   * panel keeps showing its child session as an agent. `includeSubagent` is
   * accepted for the explicit lifetime callers (headless drain, §5.4 №20).
   */
  listBackgroundTasks?(
    ownerSessionId: string,
    options?: { readonly includeSubagent?: boolean },
  ): Promise<readonly TuiBackgroundTask[]>;
}

export interface TuiActiveRunSnapshot {
  schemaVersion: 1;
  sessionId: string;
  state: 'running' | 'decision-blocked' | 'terminal' | 'idle';
  turnId?: string;
  runningElsewhere?: boolean;
  actions: {
    steer: boolean;
  };
  retryReason?: string;
}

export interface TuiActiveRunControlPort {
  getActiveRun(sessionId: string): Promise<TuiActiveRunSnapshot>;
}

/**
 * Product-facing Runtime surface required by the interactive MCode TUI.
 *
 * Headless run lifecycle is intentionally excluded: commands and application
 * services should depend on the narrow domain ports above instead of this
 * composed product boundary.
 */
export type TuiRuntime = TuiSessionPort &
  TuiConversationPort &
  TuiConfigurationPort &
  TuiInspectionPort &
  TuiFeedbackPort &
  TuiDailyCheckin &
  TuiQueuePort &
  TuiInteractionPort &
  TuiRuntimeEventPort &
  TuiGoalPort &
  TuiSessionTurnPort &
  TuiDelegationPort &
  TuiBackgroundTaskCapability &
  TuiActiveRunControlPort &
  TuiWorkspaceGitPort &
  McodePluginRuntimeAccess &
  Partial<TuiSessionForkPort> &
  Partial<TuiWorkspaceFilePort>;

export type TuiPermissionDecision = 'allowOnce' | 'allowAlways' | 'deny' | 'denyAlways';
export interface TuiModelThinkingSelection {
  /** Explicit think-effort level; omitted means "let Runtime pick the default". */
  effort?: string;
}

export interface TuiModelSelection {
  contextLimit?: number;
  providerId: string;
  modelId: string;
  variant?: string;
  thinking?: TuiModelThinkingSelection;
}
export type {
  TuiCompactionResult,
  TuiMcpServer,
  TuiModel,
  TuiPendingPermission,
  TuiQuestionnaireReplyAnswer,
  TuiQuestionnaireRequest,
  TuiQueuedMessage,
  TuiQueueReceipt,
  TuiSessionUsage,
  TuiSessionUsageRow,
  TuiSessionUsageSummary,
  TuiSkillList,
} from '../types/runtime-models.js';

export interface TuiFeedbackDiagnosticRow {
  label: string;
  value: string;
}

export interface TuiFeedbackPreview {
  schemaVersion: 1;
  draftId: string;
  description: string;
  diagnostics: TuiFeedbackDiagnosticRow[];
  diagnosticBundleIncluded: boolean;
  included: string[];
  excluded: string[];
  expiresAtMs: number;
}

export interface TuiFeedbackReceipt {
  schemaVersion: 1;
  ticketId?: string;
  uploadId?: string;
  status: 'processing' | 'resolved' | 'unknown';
  createdAtMs?: number;
}

export type TuiFeedbackPhase =
  | 'preparing'
  | 'uploading-diagnostics'
  | 'creating-ticket'
  | 'completed';

export interface TuiFeedbackSubmitOptions {
  readonly signal?: AbortSignal;
  readonly onPhase?: (phase: TuiFeedbackPhase) => void;
}

export interface EnqueueTuiMessageOptions {
  attachments?: readonly TuiTransportAttachment[];
  clientIntent?: TuiPlanClientIntent;
  model?: TuiModelSelection;
  reviewRequest?: { readonly scope: 'local_changes' };
}

export type TuiPlanClientIntent = 'plan-entry' | 'plan-exit';
export type TuiPausedQueueSendIntent = 'paused-queue-keep' | 'paused-queue-clear';
export type TuiClientIntent = TuiPlanClientIntent | 'retry-continuation' | TuiPausedQueueSendIntent;

export interface TuiAccountStatus {
  status: 'ready' | 'needs-login' | 'warning' | 'unknown';
  defaultModel?: string;
  providerId?: string;
  modelId?: string;
  authMode?: string;
  managedTokenPresent?: boolean;
  identity?: { readonly email?: string; readonly name?: string };
  modelSource?: 'token-plan' | 'byok';
  tokenPlanQuotaState?: 'available' | 'not-subscribed' | 'unavailable';
  tokenPlanSummary?: TuiTokenPlanSummary;
  tokenPlanQuota?: TuiTokenPlanQuota;
  /**
   * Profile label the SERVING daemon pins its data plane with (`null` = the
   * default profile; opus 2026-11-01, правка 5). Absent when the daemon
   * predates the field — the /status panel then omits the Profile row.
   */
  profile?: string | null;
  /** The data directory the daemon serves (the credential-store identity). */
  dataDir?: string;
  /**
   * Login epoch of the daemon's own auth session. The thin client may only
   * blend in ITS identity/quota view when its own epoch equals this one; a
   * mismatch means client and daemon hold different logins.
   */
  loginEpoch?: string;
  warnings: string[];
}

export interface TuiInstructionSource {
  readonly scope: 'global' | 'project';
  readonly path: string;
}

export interface TuiTokenPlanQuotaWindow {
  remainingPercent?: number;
  resetAtMs?: number;
  unlimited: boolean;
}

export interface TuiTokenPlanQuota {
  fiveHour: TuiTokenPlanQuotaWindow;
  weekly: TuiTokenPlanQuotaWindow;
  video?: TuiTokenPlanVideoQuota;
}

export interface TuiTokenPlanSummary {
  tier?: string;
  expiresAtMs?: number;
  creditBalance?: string;
}

export interface TuiTokenPlanVideoQuota {
  remainingCount?: number;
  totalCount?: number;
  resetAtMs?: number;
  unlimited: boolean;
}

export interface TuiRuntimeDiagnostics {
  status?: string;
  surface?: string;
  runtimeMode?: string;
  runtimeOwnerKind?: string;
  runtimeOwnerId?: string;
  dataDir?: string;
  configPath?: string;
  configPresent?: boolean;
  authCachePresent?: boolean;
  defaultModel?: string;
  providerId?: string;
  modelId?: string;
  providerBaseUrl?: string;
  authMode?: string;
  authModeSource?: string;
  managedTokenPresent?: boolean;
  apiKeyPresent?: boolean;
  customProviderCount?: number;
  warnings: string[];
}

export interface TuiProjectMcpPreview {
  path: string;
  digest: string;
  error?: string;
  servers: Array<{
    name: string;
    transport: string;
    target: string;
    status: 'configured' | 'available' | 'disabled' | 'error';
    error?: string;
  }>;
}
