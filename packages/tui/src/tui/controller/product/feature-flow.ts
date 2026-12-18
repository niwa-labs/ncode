import type { AdvisorSessionMode } from '@mavis/protocol/local';
import {
  getConfig,
  readDefaultThinkerFromDisk,
  updateLocalDefaultThinker,
} from '@mavis/config';
import { markAutoCheckinDone } from '../../../checkin/auto-daily.js';
import { formatContextWindow } from '../../features/model/context-window.js';
import type {
  TuiAdvisor,
  TuiConfigurationPort,
  TuiConversationPort,
  TuiDailyCheckin,
  TuiInspectionPort,
  TuiInteractionPort,
  TuiMcpAuthPort,
  TuiModel,
  TuiSession,
  TuiSessionPort,
  TuiSessionForkPort,
  TuiSkillList,
  TuiWorkspaceGitPort,
} from '../../../runtime/port.js';
import type { TuiMcpAuthEvent } from '../../../types/runtime-events.js';
import type { TuiMessage } from '../../../runtime/stream-events.js';
import type { TuiCommand } from '../../commands/catalog.js';
import { TuiSkillsManagerPanel } from '../../features/inspection/skills-manager-panel.js';
import {
  TuiMcpManager,
  type TuiMcpAuthBrowserMode,
  type TuiMcpManagerContent,
} from '../../features/mcp/manager.js';
import {
  describeMcpAuthTarget,
  formatMcpAuthAttentionNotice,
} from '../../../application/mcp-auth.js';
import { isSshSession } from '../../platform/terminal-capabilities.js';
import { TuiReportInspectionPanel } from '../../features/inspection/report-panel.js';
import { TuiModelPicker } from '../../features/model/picker.js';
import { resolveTuiEffortChoice } from '../../features/model/effort.js';
import { TuiCodexLogin } from '../../features/auth/codex-login.js';
import { TuiProviderManager } from '../../features/provider/manager.js';
import {
  TuiProviderOnboarding,
  type TuiProviderOnboardingResult,
} from '../../features/provider/onboarding.js';
import { TuiPluginManager } from '../../features/plugin/manager.js';
import { TuiSessionManager } from '../../features/session/manager.js';
import { TuiTranscriptPanel } from '../../features/transcript/panel.js';
import { TuiChangelogPanel } from '../../features/changelog/panel.js';
import {
  extractTuiChangelogMarkdown,
  readPackagedTuiChangelog,
} from '../../features/changelog/content.js';
import {
  createTuiAccountStatusInspection,
  createTuiConfigInspection,
  createTuiRuntimeInspection,
  createTuiUsageInspection,
  formatTuiAccountStatus,
  formatTuiConfigSummary,
  formatTuiPermissions,
  formatTuiRuntimeDiagnostics,
  formatTuiUsage,
} from '../../features/inspection/product-inspection.js';
import type { TranscriptInspectionReport } from '../../transcript/model.js';
import { basename, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Component } from '../../rendering/component.js';
import type { TuiPlanModeSnapshot } from '../interaction/plan-mode-flow.js';
import type { TuiInteractionSurface } from '../../shell/interaction-surface.js';
import type { Editor } from '../../widgets/editor/editor.js';
import type { TuiFeatureScreenHandle, TuiSurfaceHost } from '../../shell/surface-host.js';
import type { TranscriptStore } from '../../transcript/store.js';
import type { TranscriptView } from '../../transcript/view.js';
import { formatTuiSessionMarkdown, latestAssistantReply } from '../../transcript/export.js';
import {
  writeTuiClipboardText,
  type TuiTextClipboardWriter,
} from '../../../host/clipboard-text.js';
import {
  createTuiExternalTargetOpener,
  type TuiExternalTargetOpener,
} from '../../../host/open-external.js';
import { buildTuiSkillCommands } from '../run/active-run-flow.js';
import type { TuiChatController } from '../chat-controller.js';
import { TuiModelState } from './model-state.js';
import { TuiAdvisorFlow } from './advisor-flow.js';
import { isRuntimeErrorCode, isRuntimeMethodNotImplemented } from '../support.js';
import { resolveTuiThinkingChoice } from '../../features/model/thinking.js';
import { McodeProviderApplication } from '../../../provider/application.js';
import type {
  McodeCodexOAuthStatus,
  McodeProviderTemplate,
} from '../../../provider/contract.js';
import { McodePluginApplication } from '../../../plugin/application.js';
import type { McodePluginRuntimeAccess, McodePluginView } from '../../../plugin/contract.js';
import { formatTuiActionFailure } from '../../../user-facing-failure.js';
import type { TuiTranscriptExporter } from '../../../host/transcript-export.js';
import { TuiSessionForkFlow } from '../session-fork-flow.js';
import { hyperlink } from '../../engine/public.js';
import { sanitizeTerminalText } from '../../rendering/terminal-text.js';
import { MINIMAX_CODE_VERSION } from '../../../build-info.js';
import type { TuiDailyCheckinOutcome } from '../../../checkin/application.js';
import { formatTuiDailyCheckinOutcome } from '../../../checkin/presentation.js';

const OFFICIAL_MODEL_LOGIN_HINT = 'Sign in with /login to use official MiniMax models.';
const SESSION_MANAGER_PAGE_SIZE = 50;
const SESSION_MANAGER_MAX_ROWS = 24;
const SESSION_EXPORT_PAGE_SIZE = 200;

type FeatureRuntime = TuiSessionPort &
  TuiConfigurationPort &
  Pick<TuiConversationPort, 'abortSession'> &
  TuiDailyCheckin &
  TuiInspectionPort &
  TuiInteractionPort &
  TuiMcpAuthPort &
  TuiWorkspaceGitPort &
  McodePluginRuntimeAccess &
  Partial<TuiSessionForkPort>;

/** The code the Runtime reports a stopped manual compaction under (conversation-application.ts `compactionResponse`). */
const COMPACTION_ABORTED_CODE = 'local_compaction_aborted';
const COMPACTION_CANCELLED_NOTICE = 'Compaction cancelled. Your messages are unchanged.';

type AppendLocalCell = (
  content: string,
  kind?: 'final-summary' | 'warning' | 'error' | 'inspection',
  inspection?: TranscriptInspectionReport,
) => void;

interface FeatureInspectionResult {
  readonly content: string;
  readonly inspection: TranscriptInspectionReport;
}

interface ReportInspectionResult {
  readonly content: string;
  readonly inspection?: TranscriptInspectionReport;
}

export interface TuiFeatureFlowOptions {
  readonly dataDir?: string;
  readonly runtime: FeatureRuntime;
  readonly controller: TuiChatController;
  readonly surface: TuiInteractionSurface;
  readonly surfaceHost: TuiSurfaceHost;
  readonly editor: Editor;
  readonly transcript: TranscriptStore;
  readonly transcriptView: TranscriptView;
  readonly writeClipboardText?: TuiTextClipboardWriter;
  readonly openExternalTarget?: TuiExternalTargetOpener;
  /** Defaults to `manual` (print the address, paste the redirect) over SSH. */
  readonly mcpAuthBrowserMode?: TuiMcpAuthBrowserMode;
  readonly exportTranscript?: TuiTranscriptExporter;
  readonly workspaceDir: string;
  readonly version?: string;
  readonly planMode?: () => TuiPlanModeSnapshot;
  readonly defaultAgentName: string;
  readonly terminalRows: () => number;
  readonly append: AppendLocalCell;
  readonly setCompacting: (active: boolean) => void;
  readonly setHint: (message: string) => void;
  readonly onChanged: () => void;
  readonly onNewSession: () => void;
  readonly onOpenSession: (sessionId: string) => Promise<void>;
  readonly onArchivedCurrentSession: (sessionId: string) => Promise<void>;
  readonly refreshAutocomplete: () => void;
  /** Starts the `/login` sign-in flow; absent when the host has no auth. */
  readonly onStartMiniMaxLogin?: () => void;
  readonly loadProviderTemplates?: () => Promise<readonly McodeProviderTemplate[]>;
  readonly isStopped?: () => boolean;
  readonly hasLiveRun?: () => boolean;
  readonly thinkerEnabled?: boolean;
  readonly getAdvisorMode?: () => AdvisorSessionMode | undefined;
  readonly getAdvisorReviewEverySteps?: () => number | undefined;
  readonly setAdvisorMode?: (
    mode: AdvisorSessionMode | undefined,
    sessionId?: string,
    reviewEverySteps?: number,
  ) => void | Promise<void>;
}

export interface TuiSessionManagerOpenOptions {
  /** Select this Session and enter rename mode after the manager loads. */
  readonly initialRenameSessionId?: string;
}

export class TuiFeatureFlow {
  private readonly modelState: TuiModelState;
  private readonly advisorFlow: TuiAdvisorFlow;
  private readonly providerApplication: McodeProviderApplication;
  private readonly pluginApplication: McodePluginApplication;
  private readonly sessionForkFlow: TuiSessionForkFlow;
  private skillCommandsValue: TuiCommand[] = [];
  private skillCommandsScope: SkillCommandsScope | undefined;
  private pendingSkillCommandsScope: SkillCommandsScope | undefined;
  private inspectionPanel: Component | undefined;
  private skillsManager: TuiSkillsManagerPanel | undefined;
  private modelPicker: Component | undefined;
  private thinkerSelection: { readonly model?: string; readonly effort?: string } | undefined;
  private providerManager: Component | undefined;
  private codexLogin: TuiCodexLogin | undefined;
  private providerOnboarding: Component | undefined;
  private transcriptScreen: TuiFeatureScreenHandle | undefined;
  private pluginScreen: TuiFeatureScreenHandle | undefined;
  private mcpManager: TuiMcpManager | undefined;
  private mcpAuthStartupChecked = false;
  /** Target → `${sessionId}\0${reason}` hints already shown; cleared when the target's state changes. */
  private readonly mcpAuthRequiredNotices = new Map<string, Set<string>>();
  private sessionGeneration = 0;
  private modelLoadSequence = 0;
  private providerLoadSequence = 0;
  private pluginLoadSequence = 0;
  private skillRefreshSequence = 0;
  private sessionManagerLoadSequence = 0;
  private compactionSequence = 0;
  private compacting = false;
  /** The manual compaction whose Runtime request is in flight; Esc stops it. */
  private activeCompaction: { readonly sessionId: string } | undefined;
  private stopped = false;
  /** Also carry an in-flight welcome choice into the first Session before its
   * Turn is admitted; the global default is persisted by the same selection. */
  private pendingSessionModelSelection:
    | { readonly model: TuiModel; readonly effort: string }
    | undefined;
  private welcomeModelSelectionSettlement: Promise<void> = Promise.resolve();

  constructor(private readonly options: TuiFeatureFlowOptions) {
    this.modelState = new TuiModelState({
      runtime: options.runtime,
      currentSessionId: () => options.controller.snapshot().session?.sessionId,
      onChanged: options.onChanged,
      isStopped: () => this.isStopped(),
    });
    this.advisorFlow = new TuiAdvisorFlow({
      runtime: options.runtime,
      surface: options.surface,
      currentSessionId: () => options.controller.snapshot().session?.sessionId,
      ...(options.getAdvisorMode ? { getAdvisorMode: options.getAdvisorMode } : {}),
      ...(options.getAdvisorReviewEverySteps
        ? { getAdvisorReviewEverySteps: options.getAdvisorReviewEverySteps }
        : {}),
      ...(options.setAdvisorMode ? { setAdvisorMode: options.setAdvisorMode } : {}),
      append: options.append,
      onChanged: options.onChanged,
      isStopped: () => this.isStopped(),
      officialModelLoginHint: OFFICIAL_MODEL_LOGIN_HINT,
    });
    this.providerApplication = new McodeProviderApplication(options.runtime);
    this.pluginApplication = new McodePluginApplication(options.runtime);
    this.sessionForkFlow = new TuiSessionForkFlow({
      runtime: options.runtime,
      currentSession: () => options.controller.snapshot().session,
      isSessionIdle: () => options.controller.snapshot().status === 'idle',
      onOpenSession: options.onOpenSession,
      isStopped: () => this.isStopped(),
    });
    if (options.thinkerEnabled === true) {
      void this.refreshThinkerSelection();
    }
  }

  selectedModel(): TuiModel | undefined {
    return this.modelState.selected();
  }

  selectedEffort(): string | undefined {
    return this.modelState.selectedEffort();
  }

  selectedThinker(): { readonly model?: string; readonly effort?: string } | undefined {
    return this.options.thinkerEnabled === true ? this.thinkerSelection : undefined;
  }

  private async refreshThinkerSelection(): Promise<void> {
    try {
      const saved = readDefaultThinkerFromDisk();
      if (this.isStopped()) return;
      this.thinkerSelection = saved
        ? {
            ...(saved.model ? { model: saved.model } : {}),
            ...(saved.thinking?.effort ? { effort: saved.thinking.effort } : {}),
          }
        : undefined;
      this.options.onChanged();
    } catch {
      // Best-effort hydration; leave previous thinker selection intact.
    }
  }

  /** The advisor the status line shows: the current Session's, or the default on welcome. */
  selectedAdvisor(): TuiAdvisor | undefined {
    return this.advisorFlow.selected();
  }

  async refreshSelectedModel(sessionId?: string): Promise<TuiModel | undefined> {
    const [model] = await Promise.all([
      this.modelState.refresh(sessionId),
      this.advisorFlow.refresh(sessionId),
    ]);
    return model;
  }

  async selectModelSelection(
    model: TuiModel,
    sessionId: string | undefined,
  ): Promise<boolean> {
    const result = await this.modelState.select(model, sessionId);
    return result.status === 'selected';
  }

  setPendingWelcomeModel(model: TuiModel, effort: string | undefined): void {
    this.pendingSessionModelSelection = effort?.trim()
      ? { model, effort: effort.trim() }
      : undefined;
  }

  refreshAdvisor(sessionId?: string): Promise<void> {
    return this.advisorFlow.refresh(sessionId);
  }

  showAdvisorPicker(args: string): Promise<void> {
    return this.advisorFlow.show(args);
  }

  /** Runs after this TUI creates a Session and before its first Turn. */
  applyDefaultAdvisor(sessionId: string): Promise<void> {
    return this.advisorFlow.copyDefaultToSession(sessionId);
  }

  /**
   * Settles the latest welcome-screen selection before Session creation can
   * make that no-Session write stale.
   */
  async waitForWelcomeModelSelection(): Promise<void> {
    let settlement: Promise<void>;
    do {
      settlement = this.welcomeModelSelectionSettlement;
      await settlement;
    } while (settlement !== this.welcomeModelSelectionSettlement);
  }

  /** Applies the parked effort after Session creation and before the first
   * Turn. A rejected write keeps the choice pending for a retry. */
  async applyPendingModelSelection(sessionId: string): Promise<void> {
    await this.waitForWelcomeModelSelection();
    const pending = this.pendingSessionModelSelection;
    if (!pending) return;
    const result = await this.modelState.select(
      { ...pending.model, thinking: { effort: pending.effort } },
      sessionId,
    );
    if (result.status !== 'selected') {
      throw new Error(
        `Runtime rejected the pending model effort before the first message (${result.status}).`,
      );
    }
    if (this.pendingSessionModelSelection === pending) {
      this.pendingSessionModelSelection = undefined;
    }
  }

  private currentSessionId(): string | undefined {
    return this.options.controller.snapshot().session?.sessionId;
  }

  skillCommands(): readonly TuiCommand[] {
    return this.skillCommandsValue;
  }

  clearStaleSkillCommands(): void {
    const scope = this.currentSkillCommandsScope();
    if (!this.skillCommandsScope || sameSkillCommandsScope(this.skillCommandsScope, scope)) {
      return;
    }
    this.skillRefreshSequence += 1;
    this.skillCommandsScope = undefined;
    this.pendingSkillCommandsScope = undefined;
    if (this.skillCommandsValue.length > 0) {
      this.skillCommandsValue = [];
      this.options.refreshAutocomplete();
    }
  }

  async syncSkillCommandsScope(): Promise<void> {
    if (this.isStopped()) return;
    this.clearStaleSkillCommands();
    const scope = this.currentSkillCommandsScope();
    if (
      sameSkillCommandsScope(this.skillCommandsScope, scope) ||
      sameSkillCommandsScope(this.pendingSkillCommandsScope, scope)
    ) {
      return;
    }
    await this.refreshSkillCommands().catch(() => undefined);
  }

  resetSessionState(): void {
    this.invalidateFeatureLoads();
    this.clearStaleSkillCommands();
    this.setCompacting(false);
    this.activeCompaction = undefined;
    this.modelState.reset();
    this.advisorFlow.reset();
    this.pendingSessionModelSelection = undefined;
    this.welcomeModelSelectionSettlement = Promise.resolve();
    this.closeFeatureSurfaces();
    this.options.onChanged();
  }

  stop(): void {
    this.stopped = true;
    void this.codexLogin?.cancel();
    this.invalidateFeatureLoads({ includeSkillRefresh: true });
    this.modelState.stop();
    this.advisorFlow.stop();
    this.setCompacting(false);
    this.activeCompaction = undefined;
    this.closeFeatureSurfaces();
  }

  /**
   * Esc during a manual compaction stops it the way Esc stops a Turn. The
   * stop names the compaction lease, so the Runtime aborts that entry and
   * nothing else of the Session; the request returns within the user-stop
   * budget and `compactSession` reports the cancellation. False when no
   * compaction is in progress, so the key keeps its other uses.
   */
  cancelCompaction(): boolean {
    const active = this.activeCompaction;
    if (!active || this.stopped) return false;
    void this.options.runtime
      .abortSession({ id: active.sessionId, reason: 'compaction_cancel', busyReason: 'compaction' })
      .catch(() => false);
    return true;
  }

  stageCommand(command: TuiCommand): void {
    this.options.editor.setText(command.composerTemplate);
    this.options.surfaceHost.setChatFocus(this.options.editor);
    this.options.setHint(`ready: ${command.usage}`);
    this.options.onChanged();
  }

  showTranscript(): void {
    this.openTranscript();
  }

  async exportCurrentTranscript(rawPath = ''): Promise<void> {
    if (this.isStopped()) return;
    const session = this.options.controller.snapshot().session;
    if (!session) {
      this.options.setHint('Start or resume a Session before exporting it.');
      this.options.onChanged();
      return;
    }
    const exporter = this.options.exportTranscript;
    if (!exporter) {
      this.options.setHint('Transcript export is unavailable.');
      this.options.onChanged();
      return;
    }

    let outputPath: string | undefined;
    try {
      outputPath = parseExportPath(rawPath);
    } catch (error) {
      this.options.append(error instanceof Error ? error.message : String(error), 'warning');
      return;
    }

    const sessionId = session.sessionId;
    const sessionGeneration = this.sessionGeneration;
    this.options.setHint('Exporting Session as Markdown…');
    this.options.onChanged();
    try {
      const messages = await loadAllSessionMessages(this.options.runtime, sessionId);
      if (!this.isCurrentSession(sessionId, sessionGeneration)) return;
      if (!messages.some((message) => message.role === 'user' || message.role === 'assistant')) {
        throw new Error('No conversation content to export.');
      }
      const exportedAtMs = Date.now();
      const markdown = formatTuiSessionMarkdown(messages, {
        sessionId,
        title: session.title,
        exportedAtMs,
      });
      const file = await exporter({
        sessionId,
        markdown,
        exportedAtMs,
        ...(outputPath ? { outputPath } : {}),
        workspaceDirectory: this.options.workspaceDir,
      });
      if (!this.isCurrentSession(sessionId, sessionGeneration)) return;
      this.options.setHint('');
      this.options.append(
        `Exported Markdown: ${hyperlink(basename(file), pathToFileURL(file).href)}`,
      );
    } catch (error) {
      if (!this.isCurrentSession(sessionId, sessionGeneration)) return;
      this.options.setHint('');
      this.options.append(
        formatTuiActionFailure(error, {
          summary: "Couldn't export the Session.",
          nextStep: 'Check the path and permissions, then retry /export.',
        }),
        'warning',
      );
    }
  }

  showForkTranscript(): void {
    this.openTranscript((messageId) => this.sessionForkFlow.forkFromUserMessage(messageId));
  }

  private openTranscript(onForkFromUserMessage?: (messageId: string) => Promise<void>): void {
    if (this.isStopped() || this.transcriptScreen?.isActive()) return;
    this.closeTranscript();
    let handle: TuiFeatureScreenHandle | undefined;
    const exporter = this.options.exportTranscript;
    const panel = new TuiTranscriptPanel({
      source: this.options.transcript,
      onCancel: () => {
        if (handle?.close()) this.transcriptScreen = undefined;
      },
      requestRender: this.options.onChanged,
      writeClipboardText: this.options.writeClipboardText ?? writeTuiClipboardText,
      workspaceDir: this.options.workspaceDir,
      openExternalTarget:
        this.options.openExternalTarget ?? createTuiExternalTargetOpener(this.options.workspaceDir),
      ...(exporter
        ? {
            exportTranscript: async (markdown: string) => {
              const session = this.options.controller.snapshot().session;
              if (!session) throw new Error('Start or resume a Session before exporting.');
              return exporter({
                sessionId: session.sessionId,
                markdown,
                exportedAtMs: Date.now(),
              });
            },
          }
        : {}),
      exportMetadata: () => {
        const session = this.options.controller.snapshot().session;
        return {
          sessionId: session?.sessionId,
          title: session?.title || 'NCode Transcript',
          exportedAtMs: Date.now(),
        };
      },
      ...(onForkFromUserMessage ? { onForkFromUserMessage } : {}),
    });
    handle = this.options.surfaceHost.pushFeature({ screen: panel, focus: panel });
    this.transcriptScreen = handle;
  }

  async copyLastAssistantReply(): Promise<void> {
    if (this.isStopped()) return;
    const reply = latestAssistantReply(this.options.transcript);
    if (!reply) {
      this.options.setHint('No Assistant response to copy.');
      this.options.onChanged();
      return;
    }
    const sessionId = this.options.controller.snapshot().session?.sessionId;
    const sessionGeneration = this.sessionGeneration;
    try {
      await (this.options.writeClipboardText ?? writeTuiClipboardText)(reply);
      if (!this.isCurrentSession(sessionId, sessionGeneration)) return;
      this.options.setHint('Copied last response as Markdown.');
    } catch (error) {
      if (!this.isCurrentSession(sessionId, sessionGeneration)) return;
      this.options.setHint(
        formatTuiActionFailure(error, {
          summary: "Couldn't copy the last response.",
          nextStep: 'Open /transcript and copy it manually.',
        }),
      );
    }
    this.options.onChanged();
  }

  toggleTranscriptDetails(): 'compact' | 'detailed' {
    return this.options.transcriptView.toggleDetailMode();
  }

  async showChangelog(): Promise<void> {
    if (this.isStopped()) return;
    this.closeInspectionPanel();
    try {
      const source = readPackagedTuiChangelog();
      if (!source) throw new Error('Packaged changelog is missing.');
      if (this.isStopped()) return;
      const panel = new TuiChangelogPanel({
        markdown: extractTuiChangelogMarkdown(source),
        version: MINIMAX_CODE_VERSION,
        onClose: () => this.closeInspectionPanel(panel),
        requestRender: this.options.onChanged,
      });
      this.inspectionPanel = panel;
      this.options.surface.show(panel);
    } catch (error) {
      this.options.append(
        formatTuiActionFailure(error, {
          summary: "Couldn't load the packaged changelog.",
          nextStep: 'Reinstall or update NCode, then retry /changelog.',
        }),
        'warning',
      );
    }
  }

  isFeatureScreenActive(): boolean {
    return this.options.surfaceHost.getActiveSurface().kind === 'feature';
  }

  async refreshSkillCommands(current?: TuiSkillList): Promise<TuiSkillList> {
    const scope = this.currentSkillCommandsScope();
    const refreshSequence = ++this.skillRefreshSequence;
    this.pendingSkillCommandsScope = scope;
    try {
      const result = current ?? (await this.listSkillsForScope(scope));
      const currentScope = this.currentSkillCommandsScope();
      if (
        this.isStopped() ||
        refreshSequence !== this.skillRefreshSequence ||
        !sameSkillCommandsScope(currentScope, scope)
      ) {
        return result;
      }
      this.skillCommandsScope = scope;
      this.skillCommandsValue = buildTuiSkillCommands(result);
      this.options.refreshAutocomplete();
      return result;
    } finally {
      if (refreshSequence === this.skillRefreshSequence) {
        this.pendingSkillCommandsScope = undefined;
      }
    }
  }

  async showSessionManager(
    initialQuery = '',
    openOptions: TuiSessionManagerOpenOptions = {},
  ): Promise<void> {
    if (this.isStopped()) return;
    const sourceCommand = openOptions.initialRenameSessionId ? '/rename' : '/sessions';
    if (this.rejectLiveSessionNavigation(sourceCommand)) return;
    this.closeInspectionPanel();
    const sessionGeneration = this.sessionGeneration;
    const loadSequence = ++this.sessionManagerLoadSequence;
    const snapshot = this.options.controller.snapshot();
    const loadSessionPage = (scope: 'workspace' | 'all', cursor?: string) =>
      this.options.runtime.listSessionPage({
        allAgents: true,
        ...(scope === 'workspace' ? { workspaceDir: this.options.workspaceDir } : {}),
        limit: SESSION_MANAGER_PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
        includeArchived: true,
        includeHidden: true,
      });
    const firstPage = await loadSessionPage('workspace').catch((error: unknown) => {
      if (!this.isStopped()) {
        this.options.append(
          formatTuiActionFailure(error, {
            summary: "Couldn't load all conversations.",
            nextStep: 'Retry /sessions.',
            preservation: 'Showing saved results.',
          }),
          'warning',
        );
      }
      return {
        sessions: snapshot.sessions,
        hasMore: false,
        nextCursor: undefined,
      };
    });
    if (
      this.isStopped() ||
      sessionGeneration !== this.sessionGeneration ||
      loadSequence !== this.sessionManagerLoadSequence
    ) {
      return;
    }
    if (this.rejectLiveSessionNavigation(sourceCommand)) return;
    let loadedScope: 'workspace' | 'all' = 'workspace';
    let nextCursor = firstPage.nextCursor;
    const sessions =
      snapshot.session &&
      !firstPage.sessions.some((session) => session.sessionId === snapshot.session?.sessionId)
        ? [snapshot.session, ...firstPage.sessions]
        : firstPage.sessions;
    const manager = new TuiSessionManager({
      sessions,
      hasMore: firstPage.hasMore && Boolean(nextCursor),
      activeSessionId: snapshot.session?.sessionId,
      initialRenameSessionId: openOptions.initialRenameSessionId,
      workspaceDir: this.options.workspaceDir,
      initialQuery,
      onLoadMore: async () => {
        if (!nextCursor) return { sessions: [], hasMore: false };
        const page = await loadSessionPage(loadedScope, nextCursor);
        nextCursor = page.nextCursor;
        return {
          sessions: page.sessions,
          hasMore: page.hasMore && Boolean(nextCursor),
        };
      },
      onScopeChange: async (scope) => {
        const page = await loadSessionPage(scope);
        loadedScope = scope;
        nextCursor = page.nextCursor;
        return {
          sessions: page.sessions,
          hasMore: page.hasMore && Boolean(nextCursor),
        };
      },
      onSelect: async (sessionId) => {
        if (this.rejectLiveSessionNavigation('/sessions')) {
          throw new Error('Stop the running turn before switching Sessions.');
        }
        await this.options.onOpenSession(sessionId);
        this.options.surface.close(manager);
      },
      onNew: async () => {
        if (this.rejectLiveSessionNavigation('/new')) return;
        this.options.onNewSession();
        this.options.surface.close(manager);
      },
      onRename: async (sessionId, title) => {
        if (this.rejectLiveSessionNavigation('/rename')) {
          throw new Error('Stop the running turn before renaming a Session.');
        }
        const renamed = await this.options.controller.renameSession(sessionId, title);
        this.options.onChanged();
        return renamed;
      },
      onSetArchived: async (sessionId, archived) => {
        const wasCurrent = this.options.controller.snapshot().session?.sessionId === sessionId;
        if (this.rejectLiveSessionNavigation('/sessions')) {
          throw new Error('Stop the running turn before archiving or restoring a Session.');
        }
        await this.options.controller.setSessionArchived(sessionId, archived);
        if (archived && wasCurrent) await this.options.onArchivedCurrentSession(sessionId);
        this.options.onChanged();
      },
      onCancel: () => this.options.surface.close(manager),
      requestRender: this.options.onChanged,
      maxRows: () => this.sessionManagerMaxRows(),
    });
    this.options.surface.show(manager);
  }

  async showModelPicker(query: string): Promise<void> {
    if (this.isStopped()) return;
    this.closeModelPicker();
    const sessionId = this.options.controller.snapshot().session?.sessionId;
    const sessionGeneration = this.sessionGeneration;
    const loadSequence = ++this.modelLoadSequence;
    let models: TuiModel[];
    let managedTokenPresent = false;
    let codexOAuthStatus: McodeCodexOAuthStatus;
    try {
      const [modelCatalog, account, codexStatus] = await Promise.all([
        this.options.runtime.listModels(sessionId),
        this.options.runtime.getAccountStatus(sessionId),
        this.options.runtime.getCodexOAuthStatus().catch(
          (): McodeCodexOAuthStatus => ({
            state: 'hidden',
            providerId: 'openai-codex',
          }),
        ),
      ]);
      models = modelCatalog;
      managedTokenPresent = account.managedTokenPresent === true;
      codexOAuthStatus = codexStatus;
    } catch (error) {
      if (this.isCurrentSessionRequest(sessionId, sessionGeneration, loadSequence)) {
        this.options.append(
          formatTuiActionFailure(error, {
            summary: "Couldn't load models.",
            nextStep: 'Retry /model.',
          }),
          'warning',
        );
      }
      return;
    }
    if (!this.isCurrentSessionRequest(sessionId, sessionGeneration, loadSequence)) return;
    const normalizedQuery = query.trim();
    const previousModel = models.find((candidate) => candidate.selected);
    const previousEffort = this.modelState.selectedEffort();
    const picker = new TuiModelPicker(
      models,
      (model, effort) => {
        if (
          this.modelPicker !== picker ||
          !this.isCurrentSessionRequest(sessionId, sessionGeneration, loadSequence)
        ) {
          return;
        }
        this.options.surface.close(picker);
        this.modelPicker = undefined;
        const chosenEffort = effort?.trim() || undefined;
        if (!sessionId) this.pendingSessionModelSelection = undefined;
        const selection = this.modelState
          .select(
            {
              ...model,
              thinking: chosenEffort ? { effort: chosenEffort } : undefined,
            },
            sessionId,
          )
          .then((result) => {
            if (result.status !== 'selected') {
              if (result.status === 'rejected') {
                this.options.append(
                  "Couldn't switch models. The previous model is still selected. Retry /model.",
                  'error',
                );
                void this.modelState.refresh(sessionId);
              }
              return;
            }
            const contextLabel = model.contextLimit
              ? ` · Context ${formatContextWindow(model.contextLimit)}`
              : '';
            const effortLabel = chosenEffort ? ` · Effort ${chosenEffort}` : '';
            const thinking = chosenEffort ? undefined : resolveTuiThinkingChoice(model);
            const variant =
              thinking === undefined && !chosenEffort && model.variant ? `#${model.variant}` : '';
            const thinkingLabel = thinking ? ` · Thinking ${thinking === 'on' ? 'On' : 'Off'}` : '';
            // Persist the global default now and also apply the welcome choice
            // to the first Session before its Turn.
            const parked = Boolean(chosenEffort) && !sessionId;
            this.pendingSessionModelSelection =
              parked && chosenEffort ? { model: result.model, effort: chosenEffort } : undefined;
            this.options.append(
              `Model selected: ${model.providerId}/${model.modelId}${variant}${thinkingLabel}${effortLabel}${contextLabel}${
                sessionId ? ' for this session and saved as the default' : ' as the default'
              }.${parked ? ' Think effort applies before the first message is sent.' : ''}`,
            );
            this.warnModelCacheImpact(
              previousModel,
              previousEffort,
              result.model,
              chosenEffort,
              sessionId,
            );
            this.options.controller.refreshStatusMetricsNow();
            if (sessionId) void this.modelState.refresh(sessionId);
            return result;
          });
        if (!sessionId) {
          this.welcomeModelSelectionSettlement = selection.then(
            () => undefined,
            () => undefined,
          );
        }
        void selection.catch((error: unknown) => {
          if (this.isCurrentSession(sessionId, sessionGeneration)) {
            this.options.append(
              formatTuiActionFailure(error, {
                summary: "Couldn't switch models.",
                nextStep: 'Retry /model.',
                preservation: 'The previous model is still selected.',
              }),
              'error',
            );
            void this.modelState.refresh(sessionId);
          }
        });
      },
      () => {
        this.options.surface.close(picker);
        if (this.modelPicker === picker) this.modelPicker = undefined;
      },
      {
        isUnavailable: (model) => model.providerKind === 'minimax-managed' && !managedTokenPresent,
        onUnavailable: () => this.options.append(OFFICIAL_MODEL_LOGIN_HINT, 'warning'),
        ...(codexOAuthStatus.state === 'hidden'
          ? {}
          : {
              codexOAuth: {
                state: codexOAuthStatus.state,
                onConnect: () => {
                  if (
                    this.modelPicker !== picker ||
                    !this.isCurrentSessionRequest(sessionId, sessionGeneration, loadSequence)
                  ) {
                    return;
                  }
                  this.closeModelPicker();
                  this.showCodexLogin('model');
                },
              },
            }),
        onAddProvider: () => {
          this.closeModelPicker();
          void this.showProviderOnboarding();
        },
        ...(this.options.runtime.setModelFavorite
          ? {
              // The picker updates the row first and rolls back on failure.
              onToggleFavorite: (model: TuiModel, favorite: boolean) =>
                this.options.runtime.setModelFavorite?.(
                  { providerId: model.providerId, modelId: model.modelId },
                  favorite,
                ) ?? false,
            }
          : {}),
        onDeleteProvider: async (providerId) => {
          if (
            this.modelPicker !== picker ||
            !this.isCurrentSessionRequest(sessionId, sessionGeneration, loadSequence)
          ) {
            return;
          }
          const providerModels = models.filter((model) => model.providerId === providerId);
          const providerName = sanitizeTerminalText(
            providerModels[0]?.providerName?.trim() || providerId,
          );
          if (sessionId && providerModels.some((model) => model.selected)) {
            throw new Error('Switch to another model before deleting this provider');
          }
          await this.providerApplication.remove(providerId);
          if (!this.isCurrentSessionRequest(sessionId, sessionGeneration, loadSequence)) return;
          if (this.pendingSessionModelSelection?.model.providerId === providerId) {
            this.pendingSessionModelSelection = undefined;
          }
          await this.modelState.refresh(sessionId);
          if (!this.isCurrentSessionRequest(sessionId, sessionGeneration, loadSequence)) return;
          this.options.append(
            `Provider deleted: ${providerName} · ${providerModels.length} model${providerModels.length === 1 ? '' : 's'} removed.`,
          );
          this.options.controller.refreshStatusMetricsNow();
          await this.showModelPicker('');
        },
        describeCacheBreak: (candidate, candidateEffort) =>
          this.describeModelCacheBreak(
            previousModel,
            previousEffort,
            candidate,
            candidateEffort,
            sessionId,
          ),
        requestRender: this.options.onChanged,
        ...(!managedTokenPresent && models.some((model) => model.providerKind === 'minimax-managed')
          ? { unavailableHint: OFFICIAL_MODEL_LOGIN_HINT }
          : {}),
      },
      this.modelState.selectedEffort(),
      normalizedQuery,
    );
    this.closeModelPicker();
    this.modelPicker = picker;
    this.options.surface.show(picker);
  }

  async showThinkerPicker(query: string): Promise<void> {
    if (this.isStopped()) return;
    const sessionId = this.currentSessionId();
    const sessionGeneration = this.sessionGeneration;
    const loadSequence = ++this.modelLoadSequence;
    const trimmed = query.trim();
    const lower = trimmed.toLowerCase();

    await this.refreshThinkerSelection();
    if (!this.isCurrentSessionRequest(sessionId, sessionGeneration, loadSequence)) return;

    const persistThinker = async (
      next: { readonly model?: string; readonly effort?: string },
      summaryText: string,
    ): Promise<void> => {
      try {
        await updateLocalDefaultThinker({
          ...(next.model ? { model: next.model } : {}),
          ...(next.effort ? { thinking: { effort: next.effort } } : {}),
        });
        if (this.isStopped()) return;
        this.thinkerSelection =
          next.model || next.effort
            ? {
                ...(next.model ? { model: next.model } : {}),
                ...(next.effort ? { effort: next.effort } : {}),
              }
            : undefined;
        this.options.append(summaryText);
        this.options.onChanged();
      } catch (error) {
        if (!this.isStopped()) {
          this.options.append(
            formatTuiActionFailure(error, {
              summary: "Couldn't save Thinker settings.",
              nextStep: 'Retry /thinker.',
            }),
            'error',
          );
        }
      }
    };

    if (lower === 'default' || lower === 'reset') {
      await persistThinker(
        { effort: 'xhigh' },
        'Thinker reset: Same as Worker · Effort xhigh (applies on the next Thinker call).',
      );
      return;
    }

    const directEfforts = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    if (directEfforts.has(lower)) {
      const currentModel = this.thinkerSelection?.model;
      await persistThinker(
        { ...(currentModel ? { model: currentModel } : {}), effort: lower },
        `Thinker updated: ${currentModel ?? 'Same as Worker'} · Effort ${lower} (applies on the next Thinker call).`,
      );
      return;
    }

    let models: TuiModel[];
    let managedTokenPresent = false;
    try {
      const [modelCatalog, account] = await Promise.all([
        this.options.runtime.listModels(sessionId),
        this.options.runtime.getAccountStatus(sessionId),
      ]);
      models = modelCatalog;
      managedTokenPresent = account.managedTokenPresent === true;
    } catch (error) {
      if (this.isCurrentSessionRequest(sessionId, sessionGeneration, loadSequence)) {
        this.options.append(
          formatTuiActionFailure(error, {
            summary: "Couldn't load models for Thinker.",
            nextStep: 'Retry /thinker.',
          }),
          'warning',
        );
      }
      return;
    }
    if (!this.isCurrentSessionRequest(sessionId, sessionGeneration, loadSequence)) return;

    const savedModelKey = this.thinkerSelection?.model?.trim();
    const savedEffort = this.thinkerSelection?.effort?.trim() || 'xhigh';
    const thinkerModels = models.map((model) => ({
      ...model,
      selected:
        savedModelKey !== undefined && `${model.providerId}/${model.modelId}` === savedModelKey,
    }));

    const picker = new TuiModelPicker(
      thinkerModels,
      (model, effort) => {
        if (
          this.modelPicker !== picker ||
          !this.isCurrentSessionRequest(sessionId, sessionGeneration, loadSequence)
        ) {
          return;
        }
        this.options.surface.close(picker);
        this.modelPicker = undefined;
        const chosenEffort = effort?.trim() || savedEffort || 'xhigh';
        const modelKey = `${model.providerId}/${model.modelId}`;
        void persistThinker(
          { model: modelKey, effort: chosenEffort },
          `Thinker selected: ${modelKey} · Effort ${chosenEffort} (saved as default, applies on the next Thinker call).`,
        );
      },
      () => {
        this.options.surface.close(picker);
        if (this.modelPicker === picker) this.modelPicker = undefined;
      },
      {
        title: 'Thinker Model',
        hideProviderActions: true,
        leadingOption: {
          label: 'Same as Worker (default)',
          description: `Reuse Worker model · Effort ${savedEffort}`,
          selected: !savedModelKey,
          onSelect: () => {
            if (
              this.modelPicker !== picker ||
              !this.isCurrentSessionRequest(sessionId, sessionGeneration, loadSequence)
            ) {
              return;
            }
            this.options.surface.close(picker);
            this.modelPicker = undefined;
            void persistThinker(
              { effort: savedEffort },
              `Thinker selected: Same as Worker · Effort ${savedEffort} (saved as default, applies on the next Thinker call).`,
            );
          },
        },
        isUnavailable: (model) => model.providerKind === 'minimax-managed' && !managedTokenPresent,
        onUnavailable: () => this.options.append(OFFICIAL_MODEL_LOGIN_HINT, 'warning'),
        requestRender: this.options.onChanged,
        ...(!managedTokenPresent && models.some((model) => model.providerKind === 'minimax-managed')
          ? { unavailableHint: OFFICIAL_MODEL_LOGIN_HINT }
          : {}),
      },
      savedEffort,
      trimmed,
    );
    this.closeModelPicker();
    this.modelPicker = picker;
    this.options.surface.show(picker);
  }

  private async showProviderOnboarding(): Promise<void> {
    if (this.isStopped()) return;
    this.closeProviderManager();
    this.closeProviderOnboarding();
    const sessionId = this.currentSessionId();
    const sessionGeneration = this.sessionGeneration;
    const loadSequence = ++this.providerLoadSequence;
    this.options.setHint('Loading provider catalog…');
    this.options.onChanged();
    let templates: readonly McodeProviderTemplate[] = [];
    let catalogWarning: string | undefined;
    try {
      templates = await (
        this.options.loadProviderTemplates ?? (() => this.options.runtime.listProviderPresets())
      )();
    } catch {
      catalogWarning = 'Known providers unavailable; Custom remains available.';
    }
    if (
      !this.isCurrentSession(sessionId, sessionGeneration) ||
      loadSequence !== this.providerLoadSequence
    ) {
      return;
    }
    this.options.setHint('');
    let providers;
    try {
      providers = (await this.providerApplication.snapshot()).providers;
    } catch (error) {
      if (
        this.isCurrentSession(sessionId, sessionGeneration) &&
        loadSequence === this.providerLoadSequence
      ) {
        this.options.append(
          formatTuiActionFailure(error, {
            summary: "Couldn't load saved connections.",
            nextStep: 'Retry /model or /provider.',
          }),
          'warning',
        );
      }
      return;
    }
    if (
      !this.isCurrentSession(sessionId, sessionGeneration) ||
      loadSequence !== this.providerLoadSequence
    )
      return;
    const onboarding: TuiProviderOnboarding = new TuiProviderOnboarding({
      templates,
      providers,
      ...(catalogWarning ? { catalogWarning } : {}),
      onSave: (input) => this.providerApplication.saveCandidate(input),
      onDiscover: (input) => this.providerApplication.discoverModels(input),
      onComplete: (result) =>
        this.completeProviderOnboarding(onboarding, result, sessionId, sessionGeneration),
      onCancel: () => this.closeProviderOnboarding(),
      requestRender: this.options.onChanged,
    });
    this.providerOnboarding = onboarding;
    this.options.surface.show(onboarding);
  }

  private async completeProviderOnboarding(
    onboarding: Component,
    result: TuiProviderOnboardingResult,
    sessionId: string | undefined,
    sessionGeneration: number,
  ): Promise<void> {
    if (!this.isCurrentSession(sessionId, sessionGeneration)) return;
    let selected = !sessionId;
    let previousModel: TuiModel | undefined;
    let selectedModel: TuiModel | undefined;
    if (sessionId && result.providerId) {
      try {
        const models = await this.options.runtime.listModels(sessionId);
        if (!this.isCurrentSession(sessionId, sessionGeneration)) return;
        const model = models.find(
          (candidate) =>
            candidate.providerId === result.providerId && candidate.modelId === result.modelId,
        );
        if (model) {
          previousModel = models.find((candidate) => candidate.selected);
          const selection = await this.modelState.select(model, sessionId);
          selected = selection.status === 'selected';
          if (selection.status === 'selected') selectedModel = selection.model;
        }
      } catch {
        selected = false;
      }
    } else if (!sessionId) {
      await this.modelState.refresh();
    }
    if (!this.isCurrentSession(sessionId, sessionGeneration)) return;
    if (this.providerOnboarding === onboarding) this.closeProviderOnboarding();
    const providerName = sanitizeTerminalText(result.providerName);
    const modelRef = sanitizeTerminalText(
      result.providerId ? `${result.providerId}/${result.modelId}` : result.modelId,
    );
    this.options.append(
      `Provider ${result.reused ? 'updated' : 'added'}: ${providerName} · ${modelRef}.`,
    );
    if (selectedModel) {
      this.warnModelCacheImpact(
        previousModel,
        this.modelState.selectedEffort(),
        selectedModel,
        undefined,
        sessionId,
      );
    }
    if (!selected) {
      this.options.append(
        'The provider was saved, but the active Session did not switch models. Select it in /model.',
        'warning',
      );
    }
    await this.showModelPicker('');
  }

  private sessionHasConversationTurns(): boolean {
    // Local command receipts alone do not imply reusable conversation context.
    for (let index = 0; index < this.options.transcript.length; index += 1) {
      const cell = this.options.transcript.cellAt(index);
      if (cell?.kind === 'user' || cell?.kind === 'assistant') return true;
    }
    return false;
  }

  private describeModelCacheBreak(
    previous: TuiModel | undefined,
    previousEffort: string | undefined,
    selected: TuiModel,
    selectedEffort: string | undefined,
    sessionId: string | undefined,
    respectConfigGate = true,
  ): string | undefined {
    if (!sessionId || !previous) return undefined;
    if (!this.sessionHasConversationTurns()) return undefined;
    if (respectConfigGate) {
      try {
        if (getConfig().modes.cacheBreakConfirm === false) return undefined;
      } catch {
        // Default to protecting cache when config is unavailable in isolated tests.
      }
    }
    const reasons: string[] = [];
    const modelChanged =
      previous.providerId !== selected.providerId || previous.modelId !== selected.modelId;
    if (modelChanged) reasons.push('model');

    const prevEffort = resolveTuiEffortChoice(previous, previousEffort)?.trim();
    const nextEffort = resolveTuiEffortChoice(selected, selectedEffort)?.trim();
    if (!modelChanged && prevEffort && nextEffort && prevEffort !== nextEffort) {
      reasons.push(`effort ${prevEffort} → ${nextEffort}`);
    } else if (modelChanged && nextEffort && prevEffort && prevEffort !== nextEffort) {
      reasons.push(`effort ${nextEffort}`);
    }

    const prevCtx = previous.contextLimit ?? previous.defaultContextLimit;
    const nextCtx = selected.contextLimit ?? selected.defaultContextLimit;
    if (prevCtx !== undefined && nextCtx !== undefined && prevCtx !== nextCtx) {
      reasons.push(`context ${formatContextWindow(prevCtx)} → ${formatContextWindow(nextCtx)}`);
    }

    const prevThinking = resolveTuiThinkingChoice(previous);
    const nextThinking = resolveTuiThinkingChoice(selected);
    if (!modelChanged && prevThinking && nextThinking && prevThinking !== nextThinking) {
      reasons.push(`thinking ${prevThinking} → ${nextThinking}`);
    } else if (
      !modelChanged &&
      !prevEffort &&
      !nextEffort &&
      previous.variant !== selected.variant
    ) {
      reasons.push('thinking variant');
    }

    return reasons.length > 0 ? reasons.join(', ') : undefined;
  }

  private warnModelCacheImpact(
    previous: TuiModel | undefined,
    previousEffort: string | undefined,
    selected: TuiModel,
    selectedEffort: string | undefined,
    sessionId: string | undefined,
  ): void {
    const reason = this.describeModelCacheBreak(
      previous,
      previousEffort,
      selected,
      selectedEffort,
      sessionId,
      false,
    );
    if (!reason) return;
    this.options.append(
      `Changing ${reason} in an active session invalidates the prompt KV cache and may incur additional token costs on the next turn.`,
      'warning',
    );
  }

  async showProviderManager(): Promise<void> {
    if (this.isStopped()) return;
    this.closeProviderManager();
    const loadSequence = ++this.providerLoadSequence;
    let snapshot;
    try {
      snapshot = await this.providerApplication.snapshot({ includeCodexOAuth: true });
    } catch (error) {
      if (!this.isStopped() && loadSequence === this.providerLoadSequence) {
        this.options.append(
          formatTuiActionFailure(error, {
            summary: "Couldn't load providers.",
            nextStep: 'Retry /provider.',
          }),
          'warning',
        );
      }
      return;
    }
    if (this.isStopped() || loadSequence !== this.providerLoadSequence) return;
    const refresh = async () => {
      const next = await this.providerApplication.snapshot({ includeCodexOAuth: true });
      // Await the roster before repainting: disabling a provider drops its
      // models, and a stale status line would keep advertising a model the
      // Runtime no longer resolves.
      await this.modelState.refresh();
      this.options.controller.refreshStatusMetricsNow();
      return next;
    };
    const manager = new TuiProviderManager({
      snapshot,
      onRefresh: refresh,
      onTest: (providerId, modelId) => this.providerApplication.test(providerId, modelId),
      onConnectCodex: () => {
        this.closeProviderManager();
        this.showCodexLogin('provider');
      },
      onRefreshModels: (provider) => this.providerApplication.refreshModels(provider),
      onSaveCustom: (input) => this.providerApplication.saveCandidate(input),
      onTestApiKey: (input) => this.providerApplication.testApiKey(input),
      onUnrestApiKey: (providerId, keyId) =>
        this.providerApplication.unrestApiKey(providerId, keyId),
      onDelete: async (providerId) => {
        const sessionId = this.currentSessionId();
        if (sessionId) {
          const models = await this.options.runtime.listModels(sessionId);
          if (models.some((model) => model.providerId === providerId && model.selected)) {
            throw new Error('Switch to another model before deleting this provider');
          }
        }
        await this.providerApplication.remove(providerId);
        if (this.pendingSessionModelSelection?.model.providerId === providerId) {
          this.pendingSessionModelSelection = undefined;
        }
      },
      onSetMiniMaxApiKey: (apiKey) => this.providerApplication.setMiniMaxApiKey(apiKey),
      onSetMiniMaxSource: (source) =>
        this.providerApplication.setMiniMaxSource(source).then(() => undefined),
      ...(this.options.onStartMiniMaxLogin
        ? {
            // Sign-in takes over the surface, so the panel closes first and the
            // user reopens `/provider` once the browser round-trip finishes.
            onReLogin: () => {
              this.closeProviderManager();
              this.options.onStartMiniMaxLogin?.();
            },
          }
        : {}),
      onCancel: () => {
        this.options.surface.close(manager);
        if (this.providerManager === manager) this.providerManager = undefined;
      },
      requestRender: this.options.onChanged,
    });
    this.providerManager = manager;
    this.options.surface.show(manager);
  }


  private showCodexLogin(returnTo: 'provider' | 'model'): void {
    if (this.isStopped()) return;
    const panel = new TuiCodexLogin({
      application: this.providerApplication,
      openExternalTarget:
        this.options.openExternalTarget ?? createTuiExternalTargetOpener(this.options.workspaceDir),
      onConnected: () => {
        if (this.codexLogin !== panel || this.isStopped()) return;
        this.closeCodexLogin();
        void this.finishCodexLogin(returnTo);
      },
      onClose: () => this.closeCodexLogin(),
      requestRender: this.options.onChanged,
    });
    this.codexLogin = panel;
    this.options.surface.show(panel);
    void panel.resume();
  }

  private async finishCodexLogin(returnTo: 'provider' | 'model'): Promise<void> {
    try {
      await this.modelState.refresh();
      if (this.isStopped()) return;
      this.options.controller.refreshStatusMetricsNow();
      this.options.append('OpenAI Codex connected.');
      if (returnTo === 'model') await this.showModelPicker('');
      else await this.showProviderManager();
    } catch (error) {
      if (!this.isStopped())
        this.options.append(
          formatTuiActionFailure(error, {
            summary: "Couldn't refresh Codex models.",
            nextStep: 'Reopen /model to retry.',
          }),
          'error',
        );
    }
  }

  async showPlugins(initialQuery = ''): Promise<void> {
    if (this.isStopped() || this.pluginScreen?.isActive()) return;
    this.closePlugins();
    const loadSequence = ++this.pluginLoadSequence;
    let catalog;
    try {
      catalog = await this.pluginApplication.catalog({ includeAvailable: true });
    } catch (error) {
      if (!this.isStopped() && loadSequence === this.pluginLoadSequence) {
        this.options.append(
          formatTuiActionFailure(error, {
            summary: "Couldn't load Plugins.",
            nextStep: 'Retry /plugins.',
          }),
          'warning',
        );
      }
      return;
    }
    if (this.isStopped() || loadSequence !== this.pluginLoadSequence) return;
    let handle: TuiFeatureScreenHandle | undefined;
    const loadAll = async () => {
      const next = await this.pluginApplication.catalog({ includeAvailable: true });
      return [...next.installed, ...next.available];
    };
    const refreshSkills = async (): Promise<void> => {
      try {
        await this.refreshSkillCommands();
      } catch (error) {
        if (!this.isStopped()) {
          this.options.append(
            formatTuiActionFailure(error, {
              summary: 'Plugin updated, but its Skills could not be refreshed.',
              nextStep: 'Restart NCode or retry /plugins.',
            }),
            'warning',
          );
        }
      }
    };
    const refreshSkillsAfterMutation = async (
      operation: () => Promise<McodePluginView>,
    ): Promise<McodePluginView> => {
      const plugin = await operation();
      await refreshSkills();
      return plugin;
    };
    const manager = new TuiPluginManager({
      plugins: [...catalog.installed, ...catalog.available],
      initialQuery,
      onInstall: (plugin) =>
        refreshSkillsAfterMutation(() => this.pluginApplication.install(plugin)),
      onRemove: (plugin) => refreshSkillsAfterMutation(() => this.pluginApplication.remove(plugin)),
      onSetEnabled: (plugin, enabled) =>
        refreshSkillsAfterMutation(() => this.pluginApplication.setEnabled(plugin, enabled)),
      onRefresh: async () => {
        await this.pluginApplication.refresh();
        await refreshSkills();
        return loadAll();
      },
      onCancel: () => {
        if (handle?.close()) this.pluginScreen = undefined;
      },
      requestRender: this.options.onChanged,
    });
    handle = this.options.surfaceHost.pushFeature({ screen: manager, focus: manager });
    this.pluginScreen = handle;
  }

  async appendInspection(
    label: string,
    operation: () => Promise<string | FeatureInspectionResult>,
  ): Promise<void> {
    if (this.isStopped()) return;
    const sessionId = this.options.controller.snapshot().session?.sessionId;
    const sessionGeneration = this.sessionGeneration;
    try {
      const result = await operation();
      if (this.isCurrentSession(sessionId, sessionGeneration)) {
        if (typeof result === 'string') this.options.append(result);
        else this.options.append(result.content, 'inspection', result.inspection);
      }
    } catch (error) {
      if (this.isCurrentSession(sessionId, sessionGeneration)) {
        this.options.append(
          formatTuiActionFailure(error, {
            summary: `Couldn't load ${label.toLocaleLowerCase()}.`,
            nextStep: 'Retry.',
          }),
          'error',
        );
      }
    }
  }

  async showConfigurationInspection(configOnly: boolean): Promise<void> {
    await this.appendInspection(
      configOnly ? 'Config inspection' : 'Configuration check',
      async () => {
        const diagnostics = await this.options.runtime.getRuntimeDiagnostics();
        return configOnly
          ? {
              content: formatTuiConfigSummary(diagnostics),
              inspection: createTuiConfigInspection(diagnostics),
            }
          : {
              content: formatTuiRuntimeDiagnostics(diagnostics),
              inspection: createTuiRuntimeInspection(diagnostics),
            };
      },
    );
  }

  async showAccountStatus(): Promise<void> {
    await this.showReportInspection(
      'NCode status',
      'Loading status…',
      async (publish) => {
        const session = this.options.controller.snapshot().session;
        const sessionId = session?.sessionId;
        const workspaceDir = session?.workspaceDir ?? this.options.workspaceDir;
        const accountRequest = this.options.runtime
          .getAccountStatus(sessionId, {
            includeMembership: true,
            forceRefresh: true,
          })
          .catch(() => undefined);
        const [permissionMode, workspaceGit, instructionSources] = await Promise.all([
          this.options.runtime.getPermissionMode().catch(() => undefined),
          this.options.runtime.getWorkspaceGitMetadata(workspaceDir).catch(() => undefined),
          this.options.runtime.getInstructionSources(workspaceDir).catch(() => undefined),
        ]);
        const presentation = {
          version: this.options.version ?? MINIMAX_CODE_VERSION,
          model: this.selectedModel(),
          effort: this.selectedEffort(),
          workspaceDir,
          permissionMode,
          session,
          workspaceGit,
          instructionSources,
          planMode: this.options.planMode?.(),
        };
        publish({
          content: formatTuiAccountStatus(undefined, { ...presentation, accountLoading: true }),
          inspection: createTuiAccountStatusInspection(undefined, {
            ...presentation,
            accountLoading: true,
          }),
        });
        const account = await accountRequest;
        return {
          content: formatTuiAccountStatus(account, presentation),
          inspection: createTuiAccountStatusInspection(account, presentation),
        };
      },
      { summary: "Couldn't load account status.", nextStep: 'Retry /status.' },
    );
  }

  async hasManagedAccountLogin(): Promise<boolean> {
    const sessionId = this.options.controller.snapshot().session?.sessionId;
    const account = await this.options.runtime.getAccountStatus(sessionId, { forceRefresh: true });
    return account.managedTokenPresent === true;
  }

  async runDailyCheckin(): Promise<TuiDailyCheckinOutcome | undefined> {
    try {
      const started = new Date();
      const outcome = await this.options.runtime.runDailyCheckin();
      if (this.options.dataDir && outcome.status !== 'unavailable') {
        markAutoCheckinDone(this.options.dataDir, started);
      }
      this.options.append(formatTuiDailyCheckinOutcome(outcome));
      return outcome;
    } catch {
      this.options.append(
        "Couldn't complete daily check-in. Check the connection, then retry /checkin.",
        'warning',
      );
      return undefined;
    }
  }

  async showSessionUsage(): Promise<void> {
    await this.showReportInspection(
      'Usage',
      'Loading usage…',
      async () => {
        const session = this.options.controller.snapshot().session;
        const sessionId = session?.sessionId;
        const accountRequest = this.options.runtime.getAccountStatus(sessionId, {
          includeMembership: true,
          forceRefresh: true,
        });
        const [usage, context, account, cacheWarming] = session
          ? await Promise.all([
              this.options.runtime.getSessionUsage(session.sessionId),
              this.options.runtime.getContextSnapshot(session.sessionId).catch(() => undefined),
              accountRequest.catch(() => undefined),
              this.options.runtime
                .getSessionCacheWarmingStatus?.(session.sessionId)
                .catch(() => undefined),
            ])
          : [
              { summary: undefined, rows: [] },
              undefined,
              await accountRequest,
              undefined,
            ];
        const presentation = {
          context,
          model: this.selectedModel(),
          account,
          scope: session ? ('session' as const) : ('account' as const),
          ...(cacheWarming ? { cacheWarming } : {}),
        };
        const inspection = createTuiUsageInspection(usage, presentation);
        return {
          content: formatTuiUsage(usage, presentation),
          ...(inspection ? { inspection } : {}),
        };
      },
      { summary: "Couldn't load usage.", nextStep: 'Retry /usage.' },
    );
  }

  private async showReportInspection(
    title: string,
    loadingMessage: string,
    operation: (
      publish: (result: ReportInspectionResult) => void,
    ) => Promise<ReportInspectionResult>,
    failure: { readonly summary: string; readonly nextStep: string },
  ): Promise<void> {
    if (this.isStopped()) return;
    const sessionId = this.options.controller.snapshot().session?.sessionId;
    const sessionGeneration = this.sessionGeneration;
    const panel = new TuiReportInspectionPanel({
      title,
      loadingMessage,
      maxRows: () => this.inspectionMaxRows(),
      requestRender: this.options.onChanged,
      onCancel: () => this.closeInspectionPanel(panel),
      onDispose: () => {
        if (this.inspectionPanel === panel) this.inspectionPanel = undefined;
      },
    });
    this.showInspectionPanel(panel);
    try {
      const result = await operation((progress) => {
        if (this.isCurrentSession(sessionId, sessionGeneration) && this.inspectionPanel === panel) {
          panel.setResult(progress.content, progress.inspection);
        }
      });
      if (!this.isCurrentSession(sessionId, sessionGeneration)) {
        this.closeInspectionPanel(panel);
        return;
      }
      if (this.inspectionPanel === panel) panel.setResult(result.content, result.inspection);
    } catch (error) {
      if (!this.isCurrentSession(sessionId, sessionGeneration)) {
        this.closeInspectionPanel(panel);
        return;
      }
      if (this.inspectionPanel === panel) {
        panel.setError(
          formatTuiActionFailure(error, {
            summary: failure.summary,
            nextStep: failure.nextStep,
          }),
        );
      }
    }
  }

  async showSkills(filter: string): Promise<void> {
    if (this.isStopped()) return;
    const sessionId = this.options.controller.snapshot().session?.sessionId;
    const sessionGeneration = this.sessionGeneration;
    const scope = this.currentSkillCommandsScope();
    const trimmedFilter = filter.trim();
    const loadManageable = () => this.listManageableSkillsForScope(scope, trimmedFilter || undefined);
    try {
      const result = await loadManageable();
      if (
        !this.isCurrentSession(sessionId, sessionGeneration) ||
        !sameSkillCommandsScope(this.currentSkillCommandsScope(), scope)
      ) {
        return;
      }
      if (!trimmedFilter) {
        await (this.options.runtime.listManageableSkills
          ? this.refreshSkillCommands()
          : this.refreshSkillCommands(result));
      }
      if (!this.isCurrentSession(sessionId, sessionGeneration)) return;
      const setSkillEnabled = this.options.runtime.setSkillEnabled;
      const panel = new TuiSkillsManagerPanel({
        result,
        filter,
        ...(setSkillEnabled
          ? {
              onSetEnabled: async (skill, enabled) => {
                const updated = await setSkillEnabled.call(
                  this.options.runtime,
                  {
                    skillName: skill.name,
                    ...(skill.locationUri ? { locationUri: skill.locationUri } : {}),
                    agentName: scope.agentName,
                    ...(scope.workspaceDir ? { workspaceDir: scope.workspaceDir } : {}),
                  },
                  enabled,
                );
                if (!updated) {
                  throw new Error(`Skill "${skill.name}" could not be found in the current scope.`);
                }
                await this.refreshSkillCommands();
              },
            }
          : {}),
        onReload: async () => {
          const reloaded = await loadManageable();
          await this.refreshSkillCommands().catch(() => undefined);
          return reloaded;
        },
        onCancel: () => this.closeInspectionPanel(panel),
        requestRender: () => this.options.onChanged(),
        maxRows: () => this.inspectionMaxRows(),
      });
      this.showInspectionPanel(panel);
      this.skillsManager = panel;
    } catch (error) {
      if (this.isCurrentSession(sessionId, sessionGeneration)) {
        this.options.append(
          formatTuiActionFailure(error, {
            summary: "Couldn't load skills.",
            nextStep: 'Retry /skills.',
          }),
          'error',
        );
      }
    }
  }

  async showMcpServers(filter: string): Promise<void> {
    if (this.isStopped()) return;
    try {
      const session = await this.options.controller.ensureSession();
      const keyword = filter === 'reload' ? '' : filter.trim();
      const preview = await this.options.runtime.inspectProjectMcp(session.sessionId);
      if (preview?.error) this.options.append(`${preview.error} (${preview.path})`, 'warning');
      const scope = { sessionId: session.sessionId };
      const load = async (): Promise<TuiMcpManagerContent> => {
        const [servers, auth] = await Promise.all([
          this.options.runtime.listMcpServers(keyword || undefined, session.sessionId),
          this.options.runtime.listMcpAuthStates(scope).then(
            (authStates) => ({ authStates }),
            (error: unknown) => ({
              authStates: [],
              authError: formatTuiActionFailure(error, {
                summary: "Couldn't load MCP authorization status.",
                nextStep: 'Press Ctrl+R to retry.',
              }),
            }),
          ),
        ]);
        return { servers, ...auth };
      };
      const content = await load();
      if (this.currentSessionId() !== session.sessionId) return;
      if (this.isStopped()) return;
      const manager: TuiMcpManager = new TuiMcpManager({
        ...content,
        filter: keyword,
        browserMode:
          this.options.mcpAuthBrowserMode ?? (isSshSession(process.env) ? 'manual' : 'open'),
        auth: this.options.runtime,
        reload: load,
        loadAuthStates: () => this.options.runtime.listMcpAuthStates(scope),
        openExternalTarget:
          this.options.openExternalTarget ??
          createTuiExternalTargetOpener(this.options.workspaceDir),
        copyText: this.options.writeClipboardText ?? writeTuiClipboardText,
        onClose: () => this.closeInspectionPanel(manager),
        requestRender: this.options.onChanged,
        maxRows: () => this.inspectionMaxRows(),
      });
      this.showInspectionPanel(manager);
      this.mcpManager = manager;
    } catch (error) {
      if (this.isStopped()) return;
      if (isRuntimeMethodNotImplemented(error)) {
        this.options.append(
          'MCP status is not available in this build. Configured MCP tools remain available.',
          'warning',
        );
        return;
      }
      this.options.append(
        formatTuiActionFailure(error, {
          summary: "Couldn't load MCP status.",
          nextStep: 'Retry /mcp.',
        }),
        'error',
      );
    }
  }

  /** Routes Runtime MCP auth events to an open `/mcp` panel and the current Session. */
  handleMcpAuthEvent(event: TuiMcpAuthEvent): void {
    if (this.isStopped()) return;
    const manager = this.inspectionPanel === this.mcpManager ? this.mcpManager : undefined;
    const target = event.target;
    const targetKey = [
      target.kind,
      target.serverName,
      target.pluginName ?? '',
      target.pluginMarketplace ?? '',
      target.workspaceRoot ?? '',
    ].join('\0');
    if (event.type === 'mcp.auth_updated') {
      // A committed change re-arms the Session hint, like the Runtime's own deduplication.
      this.mcpAuthRequiredNotices.delete(targetKey);
      manager?.applyAuthUpdate(event);
      return;
    }
    manager?.applyAuthRequired(target, event.reason);
    const sessionId = this.currentSessionId();
    if (!sessionId || event.sessionId !== sessionId) return;
    const noticed = this.mcpAuthRequiredNotices.get(targetKey) ?? new Set<string>();
    const noticeKey = `${sessionId}\0${event.reason}`;
    if (noticed.has(noticeKey)) return;
    noticed.add(noticeKey);
    this.mcpAuthRequiredNotices.set(targetKey, noticed);
    const label = describeMcpAuthTarget(target);
    this.options.append(
      event.reason === 'insufficient_scope'
        ? `${label} needs more permissions for this request. Run /mcp to reauthorize.`
        : event.reason === 'reauth_required'
          ? `${label} authorization expired. Run /mcp to reauthorize.`
          : `${label} needs authorization before its tools can be used. Run /mcp to authorize.`,
      'warning',
    );
  }

  /** Startup hint, once per process, for servers the Runtime already knows need sign-in. */
  async noticeMcpAuthAttention(): Promise<void> {
    if (this.mcpAuthStartupChecked || this.isStopped()) return;
    this.mcpAuthStartupChecked = true;
    const sessionId = this.currentSessionId();
    let notice: string | undefined;
    try {
      notice = formatMcpAuthAttentionNotice(
        await this.options.runtime.listMcpAuthStates(sessionId ? { sessionId } : {}),
      );
    } catch {
      // A startup hint must never surface as a startup failure; /mcp reports the real error.
      return;
    }
    if (notice && !this.isStopped()) this.options.append(notice, 'warning');
  }

  async showPermissions(): Promise<void> {
    if (this.isStopped()) return;
    await this.appendInspection('Permission inspection', async () =>
      formatTuiPermissions(await this.options.runtime.listPendingPermissions()),
    );
  }

  async compactSession(customInstructions: string, hasLiveRun: boolean): Promise<void> {
    if (this.isStopped()) return;
    // Wave 3 (item 3.4, canon 05 §2.3: «Ручной /compact — контрольный элемент
    // inbox»): a live run or a non-empty queue no longer REFUSES the owner's
    // /compact — the request goes to the runtime, which stands it at the back
    // of the inbox FIFO (queue-deferred) and runs it after the queued
    // messages are delivered.
    const session = this.requireActiveSession();
    if (!session) return;
    const sessionGeneration = this.sessionGeneration;
    const compactionSequence = ++this.compactionSequence;
    this.setCompacting(true);
    const active = { sessionId: session.sessionId };
    this.activeCompaction = active;
    try {
      const result = await this.options.runtime.requestCompaction(
        session.sessionId,
        session.agentName ?? this.options.defaultAgentName,
        customInstructions || undefined,
      );
      if (!this.isCurrentSession(session.sessionId, sessionGeneration)) return;
      if (result.success) return;
      if (result.code === COMPACTION_ABORTED_CODE) {
        this.options.append(COMPACTION_CANCELLED_NOTICE);
        return;
      }
      if (result.code === 'NOTHING_TO_COMPACT' || result.code === 'unchanged') {
        this.options.append('No compaction is needed for this conversation yet.');
        return;
      }
      // Wave-0 item 0.6 + wave-3 item 3.4: the compaction stands at the back
      // of the queue and runs on the next release — a queued notice, not a
      // failure.
      if (result.code === 'LOCAL_COMPACTION_DEFERRED') {
        this.options.append(
          hasLiveRun
            ? 'Compaction is queued behind the running turn and any queued messages — it will run when they finish.'
            : 'Compaction is queued behind earlier queued messages — it will run when the queue drains.',
        );
        return;
      }
      this.options.append(
        formatTuiActionFailure(result.error ?? result.code ?? 'Runtime rejected the request', {
          summary: "Couldn't compact this conversation.",
          nextStep: 'Retry /compact later.',
          preservation: 'Your messages are unchanged.',
        }),
        'error',
      );
    } catch (error) {
      if (!this.isCurrentSession(session.sessionId, sessionGeneration)) return;
      if (isRuntimeErrorCode(error, COMPACTION_ABORTED_CODE)) {
        this.options.append(COMPACTION_CANCELLED_NOTICE);
        return;
      }
      if (isRuntimeErrorCode(error, 'NOTHING_TO_COMPACT')) {
        this.options.append('No compaction is needed for this conversation yet.');
        return;
      }
      if (isRuntimeErrorCode(error, 'LOCAL_COMPACTION_DEFERRED')) {
        this.options.append(
          hasLiveRun
            ? 'Compaction is queued behind the running turn and any queued messages — it will run when they finish.'
            : 'Compaction is queued behind earlier queued messages — it will run when the queue drains.',
        );
        return;
      }
      this.options.append(
        formatTuiActionFailure(error, {
          summary: "Couldn't compact this conversation.",
          nextStep: 'Retry /compact later.',
          preservation: 'Your messages are unchanged.',
        }),
        'error',
      );
    } finally {
      if (this.activeCompaction === active) this.activeCompaction = undefined;
      if (compactionSequence === this.compactionSequence) this.setCompacting(false);
    }
  }

  private setCompacting(active: boolean): void {
    if (this.compacting === active) return;
    this.compacting = active;
    this.options.setCompacting(active);
  }

  private rejectLiveSessionNavigation(command: string): boolean {
    if (!this.options.hasLiveRun?.()) return false;
    this.options.setHint(`Stop the running turn before using ${command}.`);
    this.options.onChanged();
    return true;
  }

  requireActiveSession(): TuiSession | undefined {
    const session = this.options.controller.snapshot().session;
    if (!session) {
      this.options.append('No active session. Send a message or use /sessions first.', 'warning');
    }
    return session;
  }

  private invalidateFeatureLoads(options: { readonly includeSkillRefresh?: boolean } = {}): void {
    this.sessionGeneration += 1;
    this.modelLoadSequence += 1;
    this.providerLoadSequence += 1;
    this.pluginLoadSequence += 1;
    if (options.includeSkillRefresh) this.skillRefreshSequence += 1;
    this.sessionManagerLoadSequence += 1;
    this.compactionSequence += 1;
  }

  private closeFeatureSurfaces(): void {
    this.closeModelPicker();
    this.advisorFlow.closePicker();
    this.closeProviderManager();
    this.closeCodexLogin();
    this.closeProviderOnboarding();
    this.closeInspectionPanel();
    this.closeTranscript();
    this.closePlugins();
  }

  async announceMcpAuthRequiredOnce(_sessionId?: string): Promise<void> {
    await this.noticeMcpAuthAttention();
  }

  closeOwnedPanel(panel: Component | undefined): void {
    if (panel === this.inspectionPanel) {
      if (this.mcpManager && panel === this.mcpManager) {
        this.mcpManager.dispose();
        this.mcpManager = undefined;
      }
      if (this.skillsManager && panel === this.skillsManager) {
        this.skillsManager.dispose();
        this.skillsManager = undefined;
      }
      this.inspectionPanel = undefined;
    }
    if (panel === this.modelPicker) this.modelPicker = undefined;
    this.advisorFlow.closeOwnedPanel(panel);
    if (panel === this.providerManager) this.providerManager = undefined;
    if (panel === this.codexLogin) this.codexLogin = undefined;
    if (panel === this.providerOnboarding) this.providerOnboarding = undefined;
  }

  private showInspectionPanel(panel: Component): void {
    this.closeInspectionPanel();
    this.inspectionPanel = panel;
    // The panel is appended below the fullscreen transcript and hides the Composer; it must be in
    // view, otherwise End/PgDn go to the off-screen panel and the user appears stuck.
    this.options.surface.show(panel, { reveal: true });
  }

  private closeInspectionPanel(panel?: Component): void {
    if (panel && panel !== this.inspectionPanel) return;
    const current = this.inspectionPanel;
    this.inspectionPanel = undefined;
    if (current && current === this.mcpManager) {
      this.mcpManager.dispose();
      this.mcpManager = undefined;
    }
    if (current && current === this.skillsManager) {
      this.skillsManager.dispose();
      this.skillsManager = undefined;
    }
    if (current) this.options.surface.close(current);
  }

  private currentSkillCommandsScope(): SkillCommandsScope {
    const session = this.options.controller.snapshot().session;
    const agentName = session?.agentName ?? this.options.defaultAgentName;
    const workspaceDir =
      session?.workspaceDir?.trim() || this.options.workspaceDir?.trim() || undefined;
    return {
      agentName,
      ...(workspaceDir ? { workspaceDir } : {}),
    };
  }

  private listSkillsForScope(scope: SkillCommandsScope, filter?: string): Promise<TuiSkillList> {
    const defaultWorkspaceDir = this.options.workspaceDir?.trim() || undefined;
    const explicitWorkspaceDir =
      scope.workspaceDir && scope.workspaceDir !== defaultWorkspaceDir
        ? scope.workspaceDir
        : undefined;
    if (explicitWorkspaceDir) {
      return this.options.runtime.listSkills(scope.agentName, filter, explicitWorkspaceDir);
    }
    if (filter !== undefined) {
      return this.options.runtime.listSkills(scope.agentName, filter);
    }
    return this.options.runtime.listSkills(scope.agentName);
  }

  private listManageableSkillsForScope(
    scope: SkillCommandsScope,
    filter?: string,
  ): Promise<TuiSkillList> {
    if (this.options.runtime.listManageableSkills) {
      return this.options.runtime.listManageableSkills(
        scope.agentName,
        filter,
        scope.workspaceDir,
      );
    }
    return this.listSkillsForScope(scope, filter);
  }

  private closeModelPicker(): void {
    const picker = this.modelPicker;
    this.modelPicker = undefined;
    if (picker) this.options.surface.close(picker);
  }

  private closeCodexLogin(): void {
    const panel = this.codexLogin;
    this.codexLogin = undefined;
    if (panel) this.options.surface.close(panel);
  }

  private closeProviderManager(): void {
    const manager = this.providerManager;
    this.providerManager = undefined;
    if (manager) this.options.surface.close(manager);
  }

  private closeProviderOnboarding(): void {
    const onboarding = this.providerOnboarding;
    this.providerOnboarding = undefined;
    if (onboarding) this.options.surface.close(onboarding);
  }

  private closeTranscript(): void {
    const screen = this.transcriptScreen;
    this.transcriptScreen = undefined;
    screen?.close();
  }

  private closePlugins(): void {
    const screen = this.pluginScreen;
    this.pluginScreen = undefined;
    screen?.close();
  }

  private isCurrentSession(sessionId: string | undefined, sessionGeneration: number): boolean {
    return (
      !this.isStopped() &&
      sessionGeneration === this.sessionGeneration &&
      this.options.controller.snapshot().session?.sessionId === sessionId
    );
  }

  private isCurrentSessionRequest(
    sessionId: string | undefined,
    sessionGeneration: number,
    loadSequence: number,
  ): boolean {
    return (
      loadSequence === this.modelLoadSequence && this.isCurrentSession(sessionId, sessionGeneration)
    );
  }

  private inspectionMaxRows(): number {
    const rows = this.options.terminalRows();
    return Math.max(4, rows - 4);
  }

  private sessionManagerMaxRows(): number {
    const rows = this.options.terminalRows();
    return Math.max(4, Math.min(SESSION_MANAGER_MAX_ROWS, rows - 6));
  }

  private isStopped(): boolean {
    return this.stopped || Boolean(this.options.isStopped?.());
  }
}

async function loadAllSessionMessages(
  runtime: FeatureRuntime,
  sessionId: string,
): Promise<readonly TuiMessage[]> {
  let before: string | undefined;
  const seenCursors = new Set<string>();
  let messages: TuiMessage[] = [];
  for (;;) {
    const page = await runtime.listMessagePage(sessionId, {
      limit: SESSION_EXPORT_PAGE_SIZE,
      ...(before ? { before } : {}),
    });
    messages = [...page.messages, ...messages];
    if (!page.hasMore) return messages;
    if (!page.nextCursor) {
      throw new Error('Runtime did not return a cursor for the next history page.');
    }
    if (seenCursors.has(page.nextCursor)) {
      throw new Error('Runtime returned a duplicate history cursor.');
    }
    seenCursors.add(page.nextCursor);
    before = page.nextCursor;
  }
}

function parseExportPath(rawPath: string): string | undefined {
  const value = rawPath.trim();
  if (!value) return undefined;
  const quoted =
    value.length >= 2 && ['"', "'"].includes(value[0] ?? '') && value.at(-1) === value[0];
  const path = quoted ? value.slice(1, -1) : value;
  if (!path.trim()) throw new Error('Usage: /export [path.md]');
  const extension = extname(path).toLocaleLowerCase();
  if (extension && extension !== '.md' && extension !== '.markdown') {
    throw new Error('Usage: /export [path.md]');
  }
  return path;
}

interface SkillCommandsScope {
  readonly agentName: string;
  readonly workspaceDir?: string;
}

function sameSkillCommandsScope(
  left: SkillCommandsScope | undefined,
  right: SkillCommandsScope | undefined,
): boolean {
  return left?.agentName === right?.agentName && left?.workspaceDir === right?.workspaceDir;
}
