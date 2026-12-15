import {
  findTaskMode,
  getConfig,
  resolveAvailableTaskModes,
  type TaskModeDefinition,
} from '@mavis/config';
import type { McodeContextMode } from '@mavis/protocol/local';
import type { TuiAdvisorSelection, TuiModel, TuiRuntime } from '../../../runtime/port.js';
import type { Component } from '../../rendering/component.js';
import type { TuiInteractionSurface } from '../../shell/interaction-surface.js';
import type { TranscriptStore } from '../../transcript/store.js';
import {
  formatModeSpec,
  TuiModePicker,
  type ModeApplyTarget,
} from '../../features/modes/picker.js';
import { formatContextWindow } from '../../features/model/context-window.js';
import { formatTuiActionFailure } from '../../../user-facing-failure.js';

export interface TuiModeFlowOptions {
  readonly runtime: Pick<
    TuiRuntime,
    | 'listModels'
    | 'getAccountStatus'
    | 'selectModel'
    | 'selectAdvisor'
    | 'selectSessionAdvisor'
    | 'setAdvisorEnabled'
  >;
  readonly surface: Pick<TuiInteractionSurface, 'show' | 'close'>;
  readonly transcript: Pick<TranscriptStore, 'length' | 'cellAt'>;
  readonly currentSessionId: () => string | undefined;
  readonly currentModel: () => TuiModel | undefined;
  readonly currentEffort: () => string | undefined;
  readonly getContextMode?: () => McodeContextMode;
  readonly setContextMode?: (mode: McodeContextMode) => void;
  readonly setPtcMode?: (enabled: boolean, sessionId?: string) => boolean | Promise<boolean>;
  readonly selectModel: (
    model: TuiModel,
    sessionId: string | undefined,
  ) => Promise<boolean>;
  readonly setPendingWelcomeModel?: (model: TuiModel, effort: string | undefined) => void;
  readonly refreshModelAndAdvisor: (sessionId?: string) => Promise<void>;
  readonly startNewSession: () => Promise<void>;
  readonly append: (content: string, kind?: 'warning' | 'error') => void;
  readonly onChanged: () => void;
  readonly isStopped: () => boolean;
  readonly initialModeId?: string;
}

export class TuiModeFlow {
  private picker: Component | undefined;
  private activeModeValue: TaskModeDefinition | undefined;
  private activeModeIdValue: string | undefined;
  private stopped = false;

  constructor(private readonly options: TuiModeFlowOptions) {
    if (options.initialModeId?.trim()) {
      this.activeModeIdValue = options.initialModeId.trim().toLowerCase();
      try {
        this.activeModeValue = findTaskMode(this.activeModeIdValue, getConfig().modes, {
          minimaxSubscribed: true,
        });
      } catch {
        // Mode details will resolve lazily when /mode opens.
      }
    }
  }

  activeModeId(): string | undefined {
    return this.activeModeIdValue;
  }

  activeMode(): TaskModeDefinition | undefined {
    return this.activeModeValue;
  }

  clearActiveMode(): void {
    this.activeModeIdValue = undefined;
    this.activeModeValue = undefined;
  }

  closePicker(): void {
    const picker = this.picker;
    this.picker = undefined;
    if (picker) this.options.surface.close(picker);
  }

  closeOwnedPanel(panel: Component | undefined): void {
    if (panel === this.picker) this.picker = undefined;
  }

  stop(): void {
    this.stopped = true;
    this.closePicker();
  }

  async show(args = ''): Promise<void> {
    if (this.stopped || this.options.isStopped()) return;
    this.closePicker();

    const sessionId = this.options.currentSessionId();
    let models: TuiModel[] = [];
    let managedTokenPresent = false;
    try {
      const [catalog, account] = await Promise.all([
        this.options.runtime.listModels(sessionId).catch(() => [] as TuiModel[]),
        this.options.runtime.getAccountStatus(sessionId).catch(() => undefined),
      ]);
      models = catalog;
      managedTokenPresent = account?.managedTokenPresent === true;
    } catch {
      // Fall back to empty catalog; config-defined modes still resolve.
    }
    if (this.stopped || this.options.isStopped()) return;

    const modesConfig = readModesConfigSafe();
    const minimaxSubscribed =
      managedTokenPresent ||
      models.some((model) => model.providerId === 'minimax' && model.selected === true);
    const modes = resolveAvailableTaskModes(modesConfig, { minimaxSubscribed });
    const hasTurns = this.sessionHasConversationTurns(sessionId);

    const requested = args.trim().toLowerCase();
    if (requested) {
      const match = modes.find((mode) => mode.id === requested);
      if (!match) {
        const availableList =
          modes.length > 0
            ? `Available modes: ${modes.map((m) => m.id).join(', ')}.`
            : 'No modes available (sign in to MiniMax or configure "modes:" in config.yaml).';
        this.options.append(`Unknown mode "${args.trim()}". ${availableList}`, 'warning');
        return;
      }
      if (!hasTurns) {
        await this.apply(match, 'current', models);
        return;
      }
      // Mid-session direct `/mode <name>` still requires explicit confirmation.
      this.openPicker({
        modes,
        minimaxSubscribed,
        hasTurns,
        models,
        initialConfirmMode: match,
      });
      return;
    }

    this.openPicker({
      modes,
      minimaxSubscribed,
      hasTurns,
      models,
    });
  }

  private openPicker(input: {
    readonly modes: readonly TaskModeDefinition[];
    readonly minimaxSubscribed: boolean;
    readonly hasTurns: boolean;
    readonly models: readonly TuiModel[];
    readonly initialConfirmMode?: TaskModeDefinition;
  }): void {
    const picker = new TuiModePicker({
      modes: input.modes,
      activeModeId: this.activeModeIdValue,
      hasConversationTurns: input.hasTurns,
      minimaxSubscribed: input.minimaxSubscribed,
      ...(input.initialConfirmMode ? { initialConfirmMode: input.initialConfirmMode } : {}),
      describeCacheImpact: (mode) => this.describeCacheImpact(mode),
      onApply: (mode, target) => {
        if (this.picker === picker) this.closePicker();
        void this.apply(mode, target, input.models);
      },
      onClose: () => {
        if (this.picker === picker) this.closePicker();
      },
    });
    this.picker = picker;
    this.options.surface.show(picker);
  }

  private async apply(
    mode: TaskModeDefinition,
    target: ModeApplyTarget,
    cachedModels: readonly TuiModel[],
  ): Promise<void> {
    if (this.stopped || this.options.isStopped()) return;
    const activeSessionId = this.options.currentSessionId();
    const hasTurns = this.sessionHasConversationTurns(activeSessionId);

    try {
      const targetSessionId = target === 'new-session' ? undefined : activeSessionId;
      const models =
        cachedModels.length > 0
          ? cachedModels
          : await this.options.runtime.listModels(targetSessionId).catch(() => [] as TuiModel[]);

      const [providerId, ...restModel] = mode.model.split('/');
      const modelId = restModel.join('/');
      const catalogModel = models.find(
        (candidate) => candidate.providerId === providerId && candidate.modelId === modelId,
      );
      const modelSelection: TuiModel = catalogModel ?? {
        providerId: providerId ?? 'minimax',
        modelId: modelId || mode.model,
        displayName: modelId || mode.model,
      };

      const previousPrompt = this.options.getContextMode?.() ?? 'full';
      const shouldResetSession =
        target === 'new-session' ||
        (Boolean(activeSessionId) && !hasTurns && previousPrompt !== mode.prompt);

      // 1. Update next-session prompt tier (`full` | `core` | `mini`).
      this.options.setContextMode?.(mode.prompt);

      // 2. Update process/adapter PTC default (and apply to an empty session immediately, never mid-conversation).
      await this.options.setPtcMode?.(mode.ptc);
      if (!shouldResetSession && !hasTurns && activeSessionId) {
        await this.options.setPtcMode?.(mode.ptc, activeSessionId);
      }

      // 3. Apply worker model + effort + context window (globally and to active session when applying in place).
      const resolvedModelSelection: TuiModel = {
        ...modelSelection,
        ...(mode.contextLimit !== undefined ? { contextLimit: mode.contextLimit } : {}),
        ...(mode.effort ? { thinking: { effort: mode.effort } } : {}),
      };
      const modelSelected = await this.options.selectModel(
        resolvedModelSelection,
        shouldResetSession ? undefined : activeSessionId,
      );
      if (!modelSelected) {
        this.options.append(
          `Couldn't select model ${mode.model} for mode "${mode.id}". Check your provider login or config.yaml.`,
          'error',
        );
        return;
      }

      // 4. Apply advisor configuration.
      await this.applyAdvisor(mode, shouldResetSession ? undefined : activeSessionId);

      this.activeModeIdValue = mode.id;
      this.activeModeValue = mode;

      // 5. When starting fresh mid-session (or changing prompt tier on an empty session), open a clean session.
      if (shouldResetSession) {
        await this.options.startNewSession();
      }
      if (shouldResetSession || !activeSessionId) {
        this.options.setPendingWelcomeModel?.(resolvedModelSelection, mode.effort);
      }

      await this.options.refreshModelAndAdvisor(this.options.currentSessionId());
      this.options.onChanged();

      const suffix =
        target === 'new-session'
          ? 'Started a fresh session with full mode settings.'
          : hasTurns
            ? 'Applied model & advisor to this session (KV cache will re-prefill; prompt tier & PTC apply on next /new).'
            : 'Ready for the next turn.';
      this.options.append(`Mode "${mode.id}" active: ${formatModeSpec(mode)}. ${suffix}`);
    } catch (error) {
      this.options.append(
        formatTuiActionFailure(error, {
          summary: `Couldn't apply mode "${mode.id}".`,
          nextStep: 'Check provider credentials and retry /mode.',
        }),
        'error',
      );
    }
  }

  private async applyAdvisor(
    mode: TaskModeDefinition,
    sessionId: string | undefined,
  ): Promise<void> {
    const runtime = this.options.runtime;
    if (!runtime.selectAdvisor) return;
    if (!mode.advisor || mode.advisor === 'off') {
      const offSelection: TuiAdvisorSelection = { enabled: false };
      await runtime.selectAdvisor(offSelection);
      if (sessionId && runtime.selectSessionAdvisor) {
        await runtime.selectSessionAdvisor(offSelection, sessionId);
      }
      return;
    }

    const [providerId, ...rest] = mode.advisor.split('/');
    const modelId = rest.join('/');
    if (!providerId || !modelId) return;
    if (runtime.setAdvisorEnabled) {
      await runtime.setAdvisorEnabled(true).catch(() => undefined);
    }
    const selection: TuiAdvisorSelection = {
      enabled: true,
      providerId,
      modelId,
      ...(mode.advisorEffort ? { thinking: { effort: mode.advisorEffort } } : {}),
    };
    await runtime.selectAdvisor(selection);
    if (sessionId && runtime.selectSessionAdvisor) {
      await runtime.selectSessionAdvisor(selection, sessionId);
    }
  }

  private describeCacheImpact(mode: TaskModeDefinition): string | undefined {
    const reasons: string[] = [];
    const currentModel = this.options.currentModel();
    const currentRef = currentModel ? `${currentModel.providerId}/${currentModel.modelId}` : undefined;
    if (currentRef && currentRef !== mode.model) {
      reasons.push(`model (${currentModel?.modelId} → ${mode.model.split('/').pop()})`);
    }
    const currentEffort = this.options.currentEffort();
    if (mode.effort && currentEffort && currentEffort !== mode.effort) {
      reasons.push(`effort (${currentEffort} → ${mode.effort})`);
    }
    if (
      mode.contextLimit !== undefined &&
      currentModel?.contextLimit !== undefined &&
      currentModel.contextLimit !== mode.contextLimit
    ) {
      reasons.push(
        `context (${formatContextWindow(currentModel.contextLimit)} → ${formatContextWindow(mode.contextLimit)})`,
      );
    }
    const currentPrompt = this.options.getContextMode?.() ?? 'full';
    if (currentPrompt !== mode.prompt) {
      reasons.push(`prompt (${currentPrompt} → ${mode.prompt})`);
    }
    return reasons.length > 0 ? reasons.join(', ') : undefined;
  }

  private sessionHasConversationTurns(sessionId: string | undefined): boolean {
    if (!sessionId) return false;
    for (let index = 0; index < this.options.transcript.length; index += 1) {
      const cell = this.options.transcript.cellAt(index);
      if (cell?.kind === 'user' || cell?.kind === 'assistant') return true;
    }
    return false;
  }
}

function readModesConfigSafe() {
  try {
    return getConfig().modes;
  } catch {
    return undefined;
  }
}
