import {
  findTaskMode,
  getConfig,
  resolveAvailableTaskModes,
  type AdvisorMode,
  type TaskModeDefinition,
} from '@mavis/config';
import type { AdvisorSessionMode, McodeContextMode } from '@mavis/protocol/local';
import type { TuiAdvisorSelection, TuiModel, TuiRuntime } from '../../../runtime/port.js';
import type { Component } from '../../rendering/component.js';
import type { TuiInteractionSurface } from '../../shell/interaction-surface.js';
import type { TranscriptStore } from '../../transcript/store.js';
import { formatModeSpec, TuiModePicker } from '../../features/modes/picker.js';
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
  readonly setContextMode?: (mode: McodeContextMode, sessionId?: string) => void | Promise<void>;
  readonly setPtcMode?: (enabled: boolean, sessionId?: string) => boolean | Promise<boolean>;
  readonly setAdvisorMode?: (
    mode: AdvisorSessionMode | undefined,
    sessionId?: string,
  ) => void | Promise<void>;
  readonly selectModel: (
    model: TuiModel,
    sessionId: string | undefined,
  ) => Promise<boolean>;
  readonly setPendingWelcomeModel?: (model: TuiModel, effort: string | undefined) => void;
  readonly refreshModelAndAdvisor: (sessionId?: string) => Promise<void>;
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
    const confirmMidSession = hasTurns && modesConfig?.cacheBreakConfirm !== false;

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
      if (!confirmMidSession) {
        await this.apply(match, models);
        return;
      }
      // Mid-session direct `/mode <name>` confirms cache reset before switching.
      this.openPicker({
        modes,
        minimaxSubscribed,
        confirmMidSession,
        models,
        initialConfirmMode: match,
      });
      return;
    }

    this.openPicker({
      modes,
      minimaxSubscribed,
      confirmMidSession,
      models,
    });
  }

  private openPicker(input: {
    readonly modes: readonly TaskModeDefinition[];
    readonly minimaxSubscribed: boolean;
    readonly confirmMidSession: boolean;
    readonly models: readonly TuiModel[];
    readonly initialConfirmMode?: TaskModeDefinition;
  }): void {
    const picker = new TuiModePicker({
      modes: input.modes,
      activeModeId: this.activeModeIdValue,
      hasConversationTurns: input.confirmMidSession,
      minimaxSubscribed: input.minimaxSubscribed,
      ...(input.initialConfirmMode ? { initialConfirmMode: input.initialConfirmMode } : {}),
      onApply: (mode) => {
        if (this.picker === picker) this.closePicker();
        void this.apply(mode, input.models);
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
    cachedModels: readonly TuiModel[],
  ): Promise<void> {
    if (this.stopped || this.options.isStopped()) return;
    const activeSessionId = this.options.currentSessionId();
    const hasTurns = this.sessionHasConversationTurns(activeSessionId);

    try {
      const models =
        cachedModels.length > 0
          ? cachedModels
          : await this.options.runtime.listModels(activeSessionId).catch(() => [] as TuiModel[]);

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

      // 1. Apply worker model + effort + context window first so a failed selection leaves state intact.
      const resolvedModelSelection: TuiModel = {
        ...modelSelection,
        ...(mode.contextLimit !== undefined ? { contextLimit: mode.contextLimit } : {}),
        ...(mode.effort ? { thinking: { effort: mode.effort } } : {}),
      };
      const modelSelected = await this.options.selectModel(resolvedModelSelection, activeSessionId);
      if (!modelSelected) {
        this.options.append(
          `Couldn't select model ${mode.model} for mode "${mode.id}". Check your provider login or config.yaml.`,
          'error',
        );
        return;
      }

      // 2. Apply prompt tier (`full` | `deep` | `core` | `mini`) to future sessions and the active session.
      if (activeSessionId) {
        await this.options.setContextMode?.(mode.prompt, activeSessionId);
      } else {
        await this.options.setContextMode?.(mode.prompt);
      }

      // 3. Apply PTC setting to future sessions and the active session.
      await this.options.setPtcMode?.(mode.ptc);
      if (activeSessionId) {
        await this.options.setPtcMode?.(mode.ptc, activeSessionId);
      }

      // 4. Apply advisor configuration.
      await this.applyAdvisor(mode, activeSessionId);

      this.activeModeIdValue = mode.id;
      this.activeModeValue = mode;

      if (!activeSessionId) {
        this.options.setPendingWelcomeModel?.(resolvedModelSelection, mode.effort);
      }

      await this.options.refreshModelAndAdvisor(this.options.currentSessionId());
      this.options.onChanged();

      const suffix = hasTurns
        ? 'Prompt cache will reset on the next turn.'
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
      await this.options.setAdvisorMode?.('off', sessionId);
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
    const effectiveAdvisorMode: AdvisorMode = mode.advisorMode ?? 'tool';
    await this.options.setAdvisorMode?.(effectiveAdvisorMode, sessionId);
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
