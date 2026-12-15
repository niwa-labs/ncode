import {
  findTaskPreset,
  getConfig,
  resolveAvailableTaskPresets,
  type TaskPresetDefinition,
} from '@mavis/config';
import type { McodeContextMode } from '@mavis/protocol/local';
import type { TuiAdvisorSelection, TuiModel, TuiRuntime } from '../../../runtime/port.js';
import type { Component } from '../../rendering/component.js';
import type { TuiInteractionSurface } from '../../shell/interaction-surface.js';
import type { TranscriptStore } from '../../transcript/store.js';
import {
  formatPresetSpec,
  TuiPresetPicker,
  type PresetApplyTarget,
} from '../../features/presets/picker.js';
import { formatContextWindow } from '../../features/model/context-window.js';
import { formatTuiActionFailure } from '../../../user-facing-failure.js';

export interface TuiPresetFlowOptions {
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
  readonly initialPresetId?: string;
}

export class TuiPresetFlow {
  private picker: Component | undefined;
  private activePresetValue: TaskPresetDefinition | undefined;
  private activePresetIdValue: string | undefined;
  private stopped = false;

  constructor(private readonly options: TuiPresetFlowOptions) {
    if (options.initialPresetId?.trim()) {
      this.activePresetIdValue = options.initialPresetId.trim().toLowerCase();
      try {
        this.activePresetValue = findTaskPreset(this.activePresetIdValue, getConfig().presets, {
          minimaxSubscribed: true,
        });
      } catch {
        // Preset details will resolve lazily when /preset opens.
      }
    }
  }

  activePresetId(): string | undefined {
    return this.activePresetIdValue;
  }

  activePreset(): TaskPresetDefinition | undefined {
    return this.activePresetValue;
  }

  clearActivePreset(): void {
    this.activePresetIdValue = undefined;
    this.activePresetValue = undefined;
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
      // Fall back to empty catalog; config-defined presets still resolve.
    }
    if (this.stopped || this.options.isStopped()) return;

    const presetsConfig = readPresetsConfigSafe();
    const minimaxSubscribed =
      managedTokenPresent ||
      models.some((model) => model.providerId === 'minimax' && model.selected === true);
    const presets = resolveAvailableTaskPresets(presetsConfig, { minimaxSubscribed });
    const hasTurns = this.sessionHasConversationTurns(sessionId);

    const requested = args.trim().toLowerCase();
    if (requested) {
      const match = presets.find((preset) => preset.id === requested);
      if (!match) {
        const availableList =
          presets.length > 0
            ? `Available presets: ${presets.map((p) => p.id).join(', ')}.`
            : 'No presets available (sign in to MiniMax or configure "presets:" in config.yaml).';
        this.options.append(`Unknown preset "${args.trim()}". ${availableList}`, 'warning');
        return;
      }
      if (!hasTurns) {
        await this.apply(match, 'current', models);
        return;
      }
      // Mid-session direct `/preset <name>` still requires explicit confirmation.
      this.openPicker({
        presets,
        minimaxSubscribed,
        hasTurns,
        models,
        initialConfirmPreset: match,
      });
      return;
    }

    this.openPicker({
      presets,
      minimaxSubscribed,
      hasTurns,
      models,
    });
  }

  private openPicker(input: {
    readonly presets: readonly TaskPresetDefinition[];
    readonly minimaxSubscribed: boolean;
    readonly hasTurns: boolean;
    readonly models: readonly TuiModel[];
    readonly initialConfirmPreset?: TaskPresetDefinition;
  }): void {
    const picker = new TuiPresetPicker({
      presets: input.presets,
      activePresetId: this.activePresetIdValue,
      hasConversationTurns: input.hasTurns,
      minimaxSubscribed: input.minimaxSubscribed,
      ...(input.initialConfirmPreset ? { initialConfirmPreset: input.initialConfirmPreset } : {}),
      describeCacheImpact: (preset) => this.describeCacheImpact(preset),
      onApply: (preset, target) => {
        if (this.picker === picker) this.closePicker();
        void this.apply(preset, target, input.models);
      },
      onClose: () => {
        if (this.picker === picker) this.closePicker();
      },
    });
    this.picker = picker;
    this.options.surface.show(picker);
  }

  private async apply(
    preset: TaskPresetDefinition,
    target: PresetApplyTarget,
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

      const [providerId, ...restModel] = preset.model.split('/');
      const modelId = restModel.join('/');
      const catalogModel = models.find(
        (candidate) => candidate.providerId === providerId && candidate.modelId === modelId,
      );
      const modelSelection: TuiModel = catalogModel ?? {
        providerId: providerId ?? 'minimax',
        modelId: modelId || preset.model,
        displayName: modelId || preset.model,
      };

      const previousMode = this.options.getContextMode?.() ?? 'standard';
      const shouldResetSession =
        target === 'new-session' ||
        (Boolean(activeSessionId) && !hasTurns && previousMode !== preset.mode);

      // 1. Update next-session prompt/context mode (`standard` | `coder` | `mini`).
      this.options.setContextMode?.(preset.mode);

      // 2. Update PTC default (and apply to an empty session immediately, never mid-conversation).
      await this.options.setPtcMode?.(
        preset.ptc,
        !shouldResetSession && !hasTurns ? activeSessionId : undefined,
      );

      // 3. Apply worker model + effort + context window (globally and to active session when applying in place).
      const resolvedModelSelection: TuiModel = {
        ...modelSelection,
        ...(preset.contextLimit !== undefined ? { contextLimit: preset.contextLimit } : {}),
        ...(preset.effort ? { thinking: { effort: preset.effort } } : {}),
      };
      const modelSelected = await this.options.selectModel(
        resolvedModelSelection,
        shouldResetSession ? undefined : activeSessionId,
      );
      if (!modelSelected) {
        this.options.append(
          `Couldn't select model ${preset.model} for preset "${preset.id}". Check your provider login or config.yaml.`,
          'error',
        );
        return;
      }

      // 4. Apply advisor configuration.
      await this.applyAdvisor(preset, shouldResetSession ? undefined : activeSessionId);

      this.activePresetIdValue = preset.id;
      this.activePresetValue = preset;

      // 5. When starting fresh mid-session (or changing mode on an empty session), open a clean session.
      if (shouldResetSession) {
        await this.options.startNewSession();
      }
      if (shouldResetSession || !activeSessionId) {
        this.options.setPendingWelcomeModel?.(resolvedModelSelection, preset.effort);
      }

      await this.options.refreshModelAndAdvisor(this.options.currentSessionId());
      this.options.onChanged();

      const suffix =
        target === 'new-session'
          ? 'Started a fresh session with full preset settings.'
          : hasTurns
            ? 'Applied model & advisor to this session (KV cache will re-prefill; mode & PTC apply on next /new).'
            : 'Ready for the next turn.';
      this.options.append(`Preset "${preset.id}" active: ${formatPresetSpec(preset)}. ${suffix}`);
    } catch (error) {
      this.options.append(
        formatTuiActionFailure(error, {
          summary: `Couldn't apply preset "${preset.id}".`,
          nextStep: 'Check provider credentials and retry /preset.',
        }),
        'error',
      );
    }
  }

  private async applyAdvisor(
    preset: TaskPresetDefinition,
    sessionId: string | undefined,
  ): Promise<void> {
    const runtime = this.options.runtime;
    if (!runtime.selectAdvisor) return;
    if (!preset.advisor || preset.advisor === 'off') {
      const offSelection: TuiAdvisorSelection = { enabled: false };
      await runtime.selectAdvisor(offSelection);
      if (sessionId && runtime.selectSessionAdvisor) {
        await runtime.selectSessionAdvisor(offSelection, sessionId);
      }
      return;
    }

    const [providerId, ...rest] = preset.advisor.split('/');
    const modelId = rest.join('/');
    if (!providerId || !modelId) return;
    if (runtime.setAdvisorEnabled) {
      await runtime.setAdvisorEnabled(true).catch(() => undefined);
    }
    const selection: TuiAdvisorSelection = {
      enabled: true,
      providerId,
      modelId,
      ...(preset.advisorEffort ? { thinking: { effort: preset.advisorEffort } } : {}),
    };
    await runtime.selectAdvisor(selection);
    if (sessionId && runtime.selectSessionAdvisor) {
      await runtime.selectSessionAdvisor(selection, sessionId);
    }
  }

  private describeCacheImpact(preset: TaskPresetDefinition): string | undefined {
    const reasons: string[] = [];
    const currentModel = this.options.currentModel();
    const currentRef = currentModel ? `${currentModel.providerId}/${currentModel.modelId}` : undefined;
    if (currentRef && currentRef !== preset.model) {
      reasons.push(`model (${currentModel?.modelId} → ${preset.model.split('/').pop()})`);
    }
    const currentEffort = this.options.currentEffort();
    if (preset.effort && currentEffort && currentEffort !== preset.effort) {
      reasons.push(`effort (${currentEffort} → ${preset.effort})`);
    }
    if (
      preset.contextLimit !== undefined &&
      currentModel?.contextLimit !== undefined &&
      currentModel.contextLimit !== preset.contextLimit
    ) {
      reasons.push(
        `context (${formatContextWindow(currentModel.contextLimit)} → ${formatContextWindow(preset.contextLimit)})`,
      );
    }
    const currentMode = this.options.getContextMode?.() ?? 'standard';
    if (currentMode !== preset.mode) {
      reasons.push(`mode (${currentMode} → ${preset.mode})`);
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

function readPresetsConfigSafe() {
  try {
    return getConfig().presets;
  } catch {
    return undefined;
  }
}
