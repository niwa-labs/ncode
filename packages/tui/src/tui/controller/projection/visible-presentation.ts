import { subscriptionWaitText } from '@mavis/shared/llm-retry-event';
import type { TuiChatSnapshot } from '../chat-controller.js';
import type { TuiActivityControl, TuiActivityLineState } from '../../shell/activity-line.js';
import type { TuiComposerState, TuiShellState, TuiSurface } from '../../shell/index.js';
import { formatTuiKeybinding, type TuiKeybindingRegistry } from '../../shell/keybindings.js';
import { resolveTuiSessionCacheMetrics } from '../../../application/session-cache-metrics.js';
import type { TuiState } from '../../state/index.js';
import type { TranscriptActivitySource } from '../../transcript/store.js';
import type { TuiAccountStatus, TuiAdvisor, TuiModel } from '../../../runtime/port.js';
import { tuiAccountNeedsLoginPrompt } from '../../../application/login-gate.js';
import type { TuiPermissionModeSnapshot } from '../interaction/permission-mode-flow.js';
import { isTuiDelegatedSession } from '../../../runtime/delegation.js';
import { resolveTuiThinkingChoice } from '../../features/model/thinking.js';
import { resolveTuiEffortChoice } from '../../features/model/effort.js';
import type { TuiPlanModeSnapshot } from '../interaction/plan-mode-flow.js';
import type { TuiLlmRetryEvent } from '../../../types/runtime-events.js';
import {
  formatSideConversationLabel,
  type TuiSideConversationPresentation,
} from '../../commands/side-session.js';
import {
  contextModeFromSessionPurpose,
  type AdvisorSessionMode,
  type McodeContextMode,
} from '@mavis/protocol/local';
import {
  resolveAutoCompactSettingsFromSources,
  type TuiAutoCompactSettings,
} from '../../features/settings/autocompact-panel.js';
import { ADVISOR_CALL_TIMEOUT_MS, ADVISOR_LIMIT_HINT_MS } from '@mavis/shared/advisor-call';
import {
  TUI_ADVISOR_REVIEW_TOOL_NAME,
  TUI_ADVISOR_TOOL_NAME,
} from '../../../runtime/stream-events.js';
import { formatCompactAdvisorTokens } from './turn-tool-projection.js';

export interface ResolveTuiVisiblePresentationInput {
  readonly snapshot: TuiChatSnapshot;
  readonly connection: Pick<TuiState['connection'], 'phase' | 'generation' | 'lastError'>;
  readonly surface: TuiSurface;
  readonly currentLiveRunId?: string;
  readonly runtimeStoppingRunId?: string;
  readonly llmRetry?: TuiLlmRetryEvent;
  readonly transcript: TranscriptActivitySource;
  readonly runtimeQueuedCount: number;
  readonly queueEnabled: boolean;
  readonly keybindings?: TuiKeybindingRegistry;
  readonly activePermission: boolean;
  readonly activeQuestionnaire: boolean;
  readonly compacting: boolean;
  readonly transientHint?: string;
  readonly transientHintTone?: TuiComposerState['hintTone'];
  readonly attachmentCount: number;
  readonly draftCharacterCount?: number;
  readonly draftLineCount?: number;
  readonly goalDraft?: boolean;
  readonly version: string;
  readonly workspace: string;
  readonly homeDir?: string;
  readonly selectedModel?: TuiModel;
  /** Session-scoped think effort; the roster never reports the chosen level. */
  readonly selectedEffort?: string;
  /** The current Session's advisor, or the new-conversation default on welcome. */
  readonly selectedAdvisor?: TuiAdvisor;
  /** Default prompt tier before the first Session exists (set via --prompt/--mode or /mode). */
  readonly pendingContextMode?: McodeContextMode;
  /** Active task mode id when chosen via --mode or /mode. */
  readonly activeMode?: string;
  /** Effective Programmatic Tool Calling (`run_code`) state for the active session/process. */
  readonly ptcEnabled?: boolean;
  /** Pending advisor consultation mode before a Session exists (e.g. from `--mode deep` or `/mode deep`). */
  readonly pendingAdvisorMode?: AdvisorSessionMode;
  /** Pending regular review cadence (steps) before a Session exists. */
  readonly pendingAdvisorEverySteps?: number;
  /** Profile/local default auto-compaction settings used when the session has no override yet. */
  readonly autoCompactSettings?: TuiAutoCompactSettings;
  /** True only when Thinker / structured-context mode is explicitly enabled. */
  readonly thinkerEnabled?: boolean;
  /** Selected Thinker (2nd context) model and effort override, when known. */
  readonly selectedThinker?: { readonly model?: string; readonly effort?: string };
  readonly permissionMode?: TuiPermissionModeSnapshot;
  readonly planMode?: TuiPlanModeSnapshot;
  /**
   * W4 (§4.6): the daemon connection state in server mode. Rendered by the
   * status line as an honest exception line; `undefined` on the default
   * in-process path (`MCODE_SERVER_MODE=off`).
   */
  readonly daemonConnection?: TuiShellState['daemonConnection'];
  /** Multi-window ownership for the active session in server mode. */
  readonly sessionOwnership?: TuiShellState['sessionOwnership'];
  /** Present while a paired BTW side conversation exists; identifies the visible half. */
  readonly sideConversation?: TuiSideConversationPresentation;
  /** Earliest observed start of a Turn, kept across Session projection switches. */
  readonly turnStartedAtMs?: (turnId: string) => number | undefined;
  /** Next-message suggestion for the visible Session, offered only on an idle, empty composer. */
  readonly promptSuggestion?: string;
}

export interface TuiVisiblePresentation {
  readonly activity: TuiActivityLineState;
  readonly composer: TuiComposerState;
  readonly shell: TuiShellState;
}

export function resolveTuiVisiblePresentation(
  input: ResolveTuiVisiblePresentationInput,
): TuiVisiblePresentation {
  const resolvedActivity = resolveVisibleActivity(input);
  // Anchor the timer to the Turn's real start; the activity line would otherwise
  // restart it whenever a projection switch briefly hides the run.
  const startedAtMs = resolvedActivity.runId
    ? input.turnStartedAtMs?.(resolvedActivity.runId)
    : undefined;
  const visibleActivity =
    startedAtMs === undefined ? resolvedActivity : { ...resolvedActivity, startedAtMs };
  const activity =
    visibleActivity.phase !== 'idle' &&
    visibleActivity.phase !== 'error' &&
    typeof input.snapshot.outputTokensPerSecond === 'number' &&
    Number.isFinite(input.snapshot.outputTokensPerSecond) &&
    input.snapshot.outputTokensPerSecond > 0
      ? {
          ...visibleActivity,
          outputTokensPerSecond: input.snapshot.outputTokensPerSecond,
          outputTokensPerSecondEstimated:
            input.snapshot.outputTokensPerSecondEstimated === true ? true : undefined,
        }
      : visibleActivity;
  const composer = resolveVisibleComposer(input);
  const shell = resolveStableShell(input);
  if (!mergesComposerHeader(input, activity)) return { activity, composer, shell };
  const draftLabel = resolveDraftLabel(input);
  return {
    activity: { ...activity, ...(draftLabel ? { draftLabel } : {}) },
    composer: { ...composer, headerHidden: true },
    shell,
  };
}

/** How to defer the draft using the current queue binding. */
function resolveDraftLabel(input: ResolveTuiVisiblePresentationInput): string | undefined {
  if (!input.queueEnabled) return undefined;
  const attachment = input.attachmentCount
    ? `${String(input.attachmentCount)} attachment${input.attachmentCount === 1 ? '' : 's'}`
    : undefined;
  const queue = `${formatTuiKeybinding('run.queue-draft', input.keybindings)} queue`;
  return attachment ? `${attachment} · ${queue}` : queue;
}

function resolveVisibleActivity(input: ResolveTuiVisiblePresentationInput): TuiActivityLineState {
  const runId =
    input.snapshot.activeTurnId ??
    input.snapshot.retiringTurnId ??
    input.runtimeStoppingRunId ??
    input.currentLiveRunId;
  const error = input.snapshot.status === 'error' ? input.snapshot.error?.trim() : undefined;
  if (error) {
    // Session errors stay turn-less unless an active or matching failed turn proves ownership.
    const visibleError = input.transcript.findVisibleError(error);
    const errorRunId = runId ?? visibleError?.turnId;
    return visibleError
      ? { phase: 'error', errorSettled: true, ...(errorRunId ? { runId: errorRunId } : {}) }
      : { phase: 'error', message: error, ...(errorRunId ? { runId: errorRunId } : {}) };
  }
  // Reconciliation clears snapshot errors; retain transcript-proven failure for the latest turn.
  const settledFailure = !runId ? input.transcript.latestSettledFailure() : undefined;
  if (settledFailure) {
    return {
      phase: 'error',
      errorSettled: true,
      ...(settledFailure.turnId ? { runId: settledFailure.turnId } : {}),
    };
  }
  const controls = resolveActivityControls(input, runId);
  const reconnecting =
    input.connection.phase === 'disconnected' ||
    (input.connection.phase === 'reconciling' && input.connection.generation > 1);
  if (reconnecting) {
    return {
      phase: 'reconnecting',
      runId,
      ...controls,
      ...(input.connection.lastError ? { message: input.connection.lastError } : {}),
    };
  }
  if (input.compacting) return { phase: 'compacting', runId, ...controls };
  if (
    (input.snapshot.cancelling || input.snapshot.retiringTurnId || input.runtimeStoppingRunId) &&
    runId
  ) {
    // Stopping already consumed the interrupt and refuses new guidance: offer neither.
    return { phase: 'stopping', runId };
  }
  if (input.llmRetry?.waitingFor === 'network') {
    return {
      phase: 'retrying',
      runId,
      ...controls,
      message: 'Network offline · the request resumes automatically once it is back',
    };
  }
  if (input.llmRetry) {
    const retryReason = input.llmRetry.error?.reason
      ? formatRetryReason(input.llmRetry.error.reason)
      : undefined;
    const retryCode = input.llmRetry.error?.code;
    const retryDelay = input.llmRetry.delayMs;
    return {
      phase: 'retrying',
      runId,
      ...controls,
      message: input.llmRetry.error?.reason === 'usage_limit' ? subscriptionWaitText(input.llmRetry) : `Retrying model request · ${String(input.llmRetry.retryAttempt)}/${String(
        input.llmRetry.maxRetries,
      )}${retryDelay !== undefined ? ` · next in ${formatRetryDelay(retryDelay)}` : ''}${
        retryReason ? ` · ${retryReason}` : ''
      }${retryCode !== undefined ? ` · code ${String(retryCode)}` : ''}`,
    };
  }
  if (input.activePermission || input.activeQuestionnaire) return { phase: 'idle', runId };
  if (input.snapshot.status === 'starting') {
    return runId
      ? { phase: 'loading', runId, ...controls }
      : { phase: 'loading', loadingTarget: 'session' };
  }
  if (runId) {
    return input.transcript.hasConcreteTurnActivity(runId)
      ? { phase: 'running', runId, ...controls, ...resolveAdvisorWait(input, runId) }
      : { phase: 'loading', runId, ...controls };
  }
  return { phase: 'idle' };
}

/**
 * An advisor call streams nothing for up to the call limit, so the line names it, times this
 * call instead of the Turn, and on the slow tail states the limit and how to cut it short. A
 * review the runtime runs in proactive mode waits the same way.
 */
function resolveAdvisorWait(
  input: ResolveTuiVisiblePresentationInput,
  runId: string,
): Pick<TuiActivityLineState, 'label' | 'stepStartedAtMs' | 'note'> {
  const consulting = input.transcript.runningToolStartedAt?.(runId, TUI_ADVISOR_TOOL_NAME);
  const toolName = consulting === undefined ? TUI_ADVISOR_REVIEW_TOOL_NAME : TUI_ADVISOR_TOOL_NAME;
  const stepStartedAtMs =
    consulting ?? input.transcript.runningToolStartedAt?.(runId, TUI_ADVISOR_REVIEW_TOOL_NAME);
  if (stepStartedAtMs === undefined) return {};
  const action = consulting === undefined ? 'Advisor reviewing' : 'Consulting advisor';
  const runningSummary = input.transcript.runningToolSummary?.(runId, toolName)?.trim();
  let detail = runningSummary;
  if (!detail) {
    const modelId = input.selectedAdvisor?.modelId?.trim();
    const usedTokens = input.snapshot.contextSnapshot?.contextUsage?.usedTokens;
    const parts = [
      modelId,
      typeof usedTokens === 'number' && Number.isFinite(usedTokens) && usedTokens > 0
        ? `~${formatCompactAdvisorTokens(usedTokens)} tok`
        : undefined,
    ].filter((part): part is string => Boolean(part));
    detail = parts.length > 0 ? parts.join(' · ') : undefined;
  }
  const limit = `max ${String(Math.round(ADVISOR_CALL_TIMEOUT_MS / 60_000))}min`;
  return {
    label: detail ? `${action} · ${detail}` : action,
    stepStartedAtMs,
    // A steer ends the call with a normal result; Esc stops the whole run, so it is not offered.
    note: {
      text: input.queueEnabled ? `${limit} · steering interrupts it` : limit,
      afterMs: ADVISOR_LIMIT_HINT_MS,
    },
  };
}

function formatRetryDelay(delayMs: number): string {
  if (delayMs < 1_000) return `${String(Math.max(0, Math.round(delayMs)))}ms`;
  return `${String(Math.max(1, Math.ceil(delayMs / 1_000)))}s`;
}

function formatRetryReason(reason: string): string {
  return reason
    .split('_')
    .map((part) => `${part.slice(0, 1).toLocaleUpperCase()}${part.slice(1)}`)
    .join(' ');
}

/**
 * The activity line owns the controls that act on the live run, so they are only offered while
 * such a run exists: compaction runs without one, and a blocked surface owes its answer first.
 * Steering additionally needs a Runtime that accepts an active-Turn Draft.
 */
function resolveActivityControls(
  input: ResolveTuiVisiblePresentationInput,
  runId: string | undefined,
): { controls?: readonly TuiActivityControl[] } {
  if (!runId || input.activePermission || input.activeQuestionnaire) return {};
  return {
    controls: input.queueEnabled
      ? (['guide', 'details', 'interrupt'] as const)
      : (['details', 'interrupt'] as const),
  };
}

/**
 * While the activity line is visible it carries the draft label too, so the composer header is
 * suppressed and the two rows collapse into one. A transient hint or a blocked surface keeps its
 * own row, because that text replaces the draft label rather than qualifying the run.
 */
function mergesComposerHeader(
  input: ResolveTuiVisiblePresentationInput,
  activity: TuiActivityLineState,
): boolean {
  if (activity.phase === 'idle' || activity.phase === 'error') return false;
  if (input.activePermission || input.activeQuestionnaire) return false;
  return !input.transientHint?.trim();
}

function resolveVisibleComposer(input: ResolveTuiVisiblePresentationInput): TuiComposerState {
  const blocked = input.activePermission || input.activeQuestionnaire;
  const running = Boolean(
    input.snapshot.activeTurnId ??
    input.snapshot.retiringTurnId ??
    input.runtimeStoppingRunId ??
    input.currentLiveRunId,
  );
  const mode = blocked
    ? 'blocked'
    : running
      ? input.queueEnabled
        ? 'follow-up'
        : 'working'
      : input.runtimeQueuedCount > 0
        ? 'follow-up'
        : input.goalDraft
          ? 'goal'
          : 'message';
  const hint =
    input.transientHint ??
    resolvePlanTransitionHint(input.planMode) ??
    (running
      ? input.runtimeStoppingRunId
        ? 'Stopping · draft preserved'
        : undefined
      : input.runtimeQueuedCount > 0
        ? `Message · ${formatTuiKeybinding('tui.input.submit', input.keybindings)} send`
        : undefined);
  const promptSuggestion = resolveVisiblePromptSuggestion(input, mode, hint);
  return {
    surface: input.surface,
    mode,
    ...(promptSuggestion ? { placeholder: promptSuggestion, promptSuggestion } : {}),
    ...(input.sideConversation
      ? {
          ...(input.sideConversation.view === 'side'
            ? { placeholder: 'Ask a side question…' }
            : {}),
          contextLabel: formatSideConversationLabel(
            input.sideConversation,
            formatTuiKeybinding('app.toggle-side-session', input.keybindings),
            formatTuiKeybinding('app.clear', input.keybindings),
          ),
        }
      : {}),
    ...(hint ? { hint } : {}),
    ...(input.runtimeStoppingRunId
      ? { hintTone: 'danger' as const }
      : input.transientHint && input.transientHintTone
        ? { hintTone: input.transientHintTone }
        : {}),
    ...(blocked
      ? { attention: input.activePermission ? ('permission' as const) : ('question' as const) }
      : {}),
    attachmentCount: input.attachmentCount,
    ...(input.draftCharacterCount === undefined
      ? {}
      : { draftCharacterCount: input.draftCharacterCount }),
    ...(input.draftLineCount === undefined ? {} : { draftLineCount: input.draftLineCount }),
  };
}

/**
 * A suggestion only replaces the placeholder of an idle main conversation with
 * an empty draft: a run, a blocked prompt, a hint, a goal draft, attachments or
 * a side conversation each own the composer instead.
 */
function resolveVisiblePromptSuggestion(
  input: ResolveTuiVisiblePresentationInput,
  mode: TuiComposerState['mode'],
  hint: string | undefined,
): string | undefined {
  const suggestion = input.promptSuggestion?.trim();
  if (
    !suggestion ||
    mode !== 'message' ||
    input.surface !== 'conversation' ||
    input.sideConversation ||
    input.compacting ||
    hint?.trim() ||
    input.attachmentCount > 0 ||
    (input.draftCharacterCount ?? 0) > 0
  )
    return undefined;
  return suggestion;
}

function resolvePlanTransitionHint(planMode: TuiPlanModeSnapshot | undefined): string | undefined {
  if (planMode?.transition === 'next-message') {
    return planMode.displayMode === 'plan'
      ? 'Plan Mode · next message enters Plan'
      : 'Default Mode · next message exits Plan';
  }
  if (planMode?.transition === 'submitting') {
    return `${planMode.displayMode === 'plan' ? 'Plan' : 'Default'} Mode change submitting…`;
  }
  return undefined;
}

function resolveStableShell(input: ResolveTuiVisiblePresentationInput): TuiShellState {
  const session = input.snapshot.session;
  const delegatedSession = session && isTuiDelegatedSession(session) ? session : undefined;
  const parentSession = delegatedSession
    ? input.snapshot.sessions.find(
        ({ sessionId }) => sessionId === delegatedSession.parentSessionId,
      )
    : undefined;
  const sessionCacheMetrics = resolveTuiSessionCacheMetrics(input.snapshot.sessionUsage);
  const sessionContextMode = session
    ? contextModeFromSessionPurpose(session.purpose)
    : (input.pendingContextMode ?? 'full');
  return {
    version: input.version,
    workspace: session?.workspaceDir ?? input.workspace,
    homeDir: input.homeDir,
    runtimeStatus:
      input.snapshot.status === 'error'
        ? 'error'
        : input.snapshot.account?.status === 'needs-login'
          ? 'offline'
          : 'ready',
    sessionTitle: session?.title ?? 'New session',
    ...(sessionContextMode === 'lightweight' ? { lightweightMode: true } : {}),
    ...(sessionContextMode !== 'full' ? { contextMode: sessionContextMode } : {}),
    ...(input.activeMode ? { activeMode: input.activeMode } : {}),
    ...(sessionContextMode !== 'lightweight' && input.ptcEnabled !== undefined
      ? { ptcEnabled: input.ptcEnabled }
      : {}),
    sessionRole: delegatedSession ? 'subagent' : 'root',
    sessionAgentName: delegatedSession?.agentName,
    parentSessionTitle: delegatedSession
      ? (parentSession?.title ?? delegatedSession.parentSessionId)
      : undefined,
    ...resolveAccountShellState(input.snapshot.account, input.selectedModel, input.selectedEffort),
    ...resolveAdvisorShellState(
      input.selectedAdvisor,
      input.snapshot.contextSnapshot?.strategy?.advisorEffort ??
        input.snapshot.contextSnapshot?.advisor?.effort,
      input.snapshot.contextSnapshot?.strategy?.advisorMode ??
        input.snapshot.contextSnapshot?.advisor?.mode ??
        input.pendingAdvisorMode,
      input.snapshot.contextSnapshot?.strategy?.advisorEverySteps ??
        input.snapshot.contextSnapshot?.advisor?.reviewEverySteps ??
        input.pendingAdvisorEverySteps,
    ),
    sessionCount: input.snapshot.sessions.length,
    sessionCacheReadRatio: sessionCacheMetrics?.cacheReadRatio,
    contextUsage: input.snapshot.contextSnapshot?.contextUsage,
    ...(input.snapshot.compactionBuffer ?? input.snapshot.contextSnapshot?.compactionBuffer
      ? {
          compactionBuffer:
            input.snapshot.compactionBuffer ?? input.snapshot.contextSnapshot?.compactionBuffer,
        }
      : {}),
    ...(() => {
      const effectiveAutoCompact = resolveAutoCompactSettingsFromSources({
        sessionStrategy: input.snapshot.contextSnapshot?.strategy,
        configDefaults: input.autoCompactSettings,
      });
      return {
        autoCompactionEnabled: effectiveAutoCompact.mode !== 'off',
        ...(effectiveAutoCompact.mode === 'always'
          ? { proactiveCompaction: true }
          : effectiveAutoCompact.mode === 'blocking' || effectiveAutoCompact.mode === 'off'
            ? { proactiveCompaction: false }
            : {}),
        ...(effectiveAutoCompact.backgroundPercent !== undefined
          ? { compactionBackgroundPercent: effectiveAutoCompact.backgroundPercent }
          : {}),
        ...(effectiveAutoCompact.blockingPercent !== undefined
          ? { compactionBlockingPercent: effectiveAutoCompact.blockingPercent }
          : {}),
      };
    })(),
    ...(input.thinkerEnabled === true
      ? {
          thinkerEnabled: true,
          contextStructurer: input.snapshot.contextSnapshot?.structurer,
          contextStructurerActivity: input.snapshot.contextStructurerActivity,
          ...(input.selectedThinker?.model ? { thinkerModel: input.selectedThinker.model } : {}),
          ...(input.selectedThinker?.effort ? { thinkerEffort: input.selectedThinker.effort } : {}),
        }
      : {}),
    contextWindowTokens: input.snapshot.session
      ? input.snapshot.contextSnapshot?.model?.contextWindow
      : (input.snapshot.contextSnapshot?.model?.contextWindow ?? input.selectedModel?.contextLimit),
    busy: Boolean(input.currentLiveRunId),
    permissionMode: input.permissionMode?.mode,
    permissionModeUpdating: input.permissionMode?.updating ?? false,
    planMode: input.planMode?.displayMode,
    planModeTransition: input.planMode?.transition,
    ...(input.daemonConnection ? { daemonConnection: input.daemonConnection } : {}),
    ...(input.sessionOwnership ? { sessionOwnership: input.sessionOwnership } : {}),
  };
}

function resolveAccountShellState(
  account: TuiAccountStatus | undefined,
  selectedModel: TuiModel | undefined,
  selectedEffort: string | undefined,
): Partial<TuiShellState> {
  const tokenPlan = account?.modelSource === 'token-plan';
  const selectedModelLabel = selectedModel
    ? selectedModel.displayName?.trim() || `${selectedModel.providerId}/${selectedModel.modelId}`
    : undefined;
  const effort = selectedModel ? resolveTuiEffortChoice(selectedModel, selectedEffort) : undefined;
  const thinking = selectedModel && !effort ? resolveTuiThinkingChoice(selectedModel) : undefined;
  // Resolve rather than echo: Thinking Off suppresses effort; otherwise use
  // the saved selection, catalog default, then the catalog midpoint.
  const variant =
    selectedModel?.variant && selectedModel.variant !== 'thinking'
      ? `#${selectedModel.variant}`
      : '';
  return {
    model: selectedModel ? `${selectedModelLabel}${variant}` : account?.defaultModel,
    ...(thinking ? { thinking } : {}),
    ...(effort ? { effort } : {}),
    accountStatus: resolveWelcomeAccountStatus(account),
    tokenPlanQuotaState: tokenPlan
      ? (account.tokenPlanQuotaState ?? (account.tokenPlanQuota ? 'available' : 'unavailable'))
      : undefined,
    tokenPlanQuota: tokenPlan ? account.tokenPlanQuota : undefined,
  };
}

function resolveAdvisorShellState(
  advisor: TuiAdvisor | undefined,
  fallbackEffort?: string,
  advisorMode?: AdvisorSessionMode,
  reviewEverySteps?: number,
): Partial<TuiShellState> {
  if (!advisor?.enabled || !advisor.providerId || !advisor.modelId) return {};
  const effort = advisor.thinking?.effort?.trim() || fallbackEffort?.trim() || undefined;
  return {
    advisor: `${advisor.providerId}/${advisor.modelId}`,
    ...(effort ? { advisorEffort: effort } : {}),
    ...(advisorMode && advisorMode !== 'off' ? { advisorMode } : {}),
    ...(advisorMode === 'proactive' &&
    typeof reviewEverySteps === 'number' &&
    Number.isFinite(reviewEverySteps) &&
    reviewEverySteps > 0
      ? { advisorReviewEverySteps: Math.round(reviewEverySteps) }
      : {}),
  };
}

function resolveWelcomeAccountStatus(account: TuiAccountStatus | undefined): string {
  if (!account) return 'Checking account';
  if (tuiAccountNeedsLoginPrompt(account)) return 'Sign in with /login';
  if (account.accountHold?.onHold) return 'Account on hold';
  if (account.status === 'ready') return 'Account ready';
  if (account.status === 'warning') return 'Connected with warnings';
  return 'Account unavailable';
}
