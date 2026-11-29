import type {
  TuiAccountStatus,
  TuiAdvisorSelection,
  TuiAdvisorState,
  TuiModel,
} from '../../../runtime/port.js';
import { formatTuiActionFailure } from '../../../user-facing-failure.js';
import { normalizeTuiEffortOptions } from '../../../application/model-effort.js';
import { contextWindowOptions, formatContextWindow } from '../../features/model/context-window.js';
import { TuiModelPicker } from '../../features/model/picker.js';
import type { TuiInteractionSurface } from '../../shell/interaction-surface.js';
import type { Component } from '../../rendering/component.js';

export interface TuiAdvisorFlowRuntime {
  listModels(sessionId?: string): Promise<TuiModel[]>;
  getAccountStatus(sessionId?: string): Promise<TuiAccountStatus>;
  getAdvisor?(sessionId?: string): Promise<TuiAdvisorState>;
  selectAdvisor?(selection: TuiAdvisorSelection, sessionId?: string): Promise<TuiAdvisorState>;
  selectSessionAdvisor?(
    selection: TuiAdvisorSelection,
    sessionId: string,
  ): Promise<TuiAdvisorState>;
  getAdvisorEnabled?(): Promise<boolean>;
  setAdvisorEnabled?(enabled: boolean): Promise<boolean>;
}

export interface TuiAdvisorFlowOptions {
  readonly runtime: TuiAdvisorFlowRuntime;
  readonly surface: TuiInteractionSurface;
  readonly currentSessionId: () => string | undefined;
  readonly officialModelLoginHint: string;
  readonly isStopped: () => boolean;
  readonly append: (content: string, kind?: 'final-summary' | 'warning' | 'error') => void;
  readonly onChanged: () => void;
}

const ADVISOR_PRIVACY_NOTE =
  ' The full conversation, including tool results and images, is sent to this model.';

export class TuiAdvisorFlow {
  private picker: TuiModelPicker | undefined;
  private current: TuiAdvisorState | undefined;
  private generation = 0;
  private sequence = 0;
  private stopped = false;
  private welcomeSettlement: Promise<void> = Promise.resolve();

  constructor(private readonly options: TuiAdvisorFlowOptions) {}

  get state(): TuiAdvisorState | undefined {
    return this.current;
  }

  onSessionChanged(sessionId: string | undefined): void {
    this.generation += 1;
    this.closePicker();
    void this.refresh(sessionId);
  }

  dispose(): void {
    this.stopped = true;
    this.closePicker();
  }

  closePicker(): void {
    const active = this.picker;
    this.picker = undefined;
    if (active) this.options.surface.close(active);
  }

  closeOwnedPanel(panel: Component): void {
    if (panel === this.picker) this.picker = undefined;
  }

  async refresh(sessionId: string | undefined): Promise<void> {
    const getAdvisor = this.options.runtime.getAdvisor;
    if (!getAdvisor || this.isStopped()) return;
    const generation = this.generation;
    const sequence = ++this.sequence;
    try {
      const [advisor, switchEnabled] = await Promise.all([
        getAdvisor.call(this.options.runtime, sessionId),
        this.options.runtime.getAdvisorEnabled?.().catch(() => undefined),
      ]);
      if (!this.isCurrentSession(sessionId, generation) || sequence !== this.sequence) return;
      this.current = applyAdvisorSwitchState(advisor, switchEnabled);
      this.options.onChanged();
    } catch {
      // Best-effort hydration; leave previous state intact.
    }
  }

  async copyDefaultToSession(sessionId: string): Promise<void> {
    const { getAdvisor, selectSessionAdvisor } = this.options.runtime;
    if (!getAdvisor || !selectSessionAdvisor || this.isStopped()) return;
    await this.welcomeSettlement;
    let defaultAdvisor: TuiAdvisorState | undefined;
    try {
      defaultAdvisor = await getAdvisor.call(this.options.runtime);
      if (!defaultAdvisor.providerId || !defaultAdvisor.modelId) return;
      await selectSessionAdvisor.call(
        this.options.runtime,
        advisorSelectionFromState(defaultAdvisor),
        sessionId,
      );
    } catch (error) {
      if (this.isStopped() || !(defaultAdvisor?.enabled ?? this.current?.enabled)) return;
      this.sequence += 1;
      this.current = undefined;
      this.options.onChanged();
      this.options.append(
        formatTuiActionFailure(error, {
          summary: "Couldn't apply the default advisor to this session.",
          nextStep: 'Run /advisor to choose one.',
        }),
        'warning',
      );
    }
  }

  async show(rawArgs: string): Promise<void> {
    if (this.isStopped()) return;
    this.closePicker();
    const runtime = this.options.runtime;
    if (!runtime.getAdvisor || !runtime.selectAdvisor) {
      this.options.append(
        'This Runtime does not support the advisor; update Runtime to use /advisor.',
        'warning',
      );
      return;
    }
    const arg = rawArgs.trim().toLocaleLowerCase();
    if (arg && arg !== 'on' && arg !== 'off') {
      this.options.append('Usage: /advisor [on | off]', 'warning');
      return;
    }
    const sessionId = this.options.currentSessionId();
    const generation = this.generation;
    if (arg) {
      const enabled = arg === 'on';
      if (!(await this.writeSwitch(enabled, sessionId, generation))) return;
      await this.refresh(sessionId);
      if (this.isCurrentSession(sessionId, generation)) {
        this.options.append(formatAdvisorSwitchMessage(enabled, this.current));
      }
      return;
    }

    let models: TuiModel[];
    let advisor: TuiAdvisorState;
    let managedTokenPresent = false;
    let switchEnabled: boolean | undefined;
    try {
      const [loadedModels, account, loadedAdvisor, loadedSwitch] = await Promise.all([
        runtime.listModels(sessionId),
        runtime.getAccountStatus(sessionId).catch(() => undefined),
        runtime.getAdvisor(sessionId),
        runtime.getAdvisorEnabled?.().catch(() => undefined),
      ]);
      models = loadedModels;
      advisor = applyAdvisorSwitchState(loadedAdvisor, loadedSwitch);
      managedTokenPresent = account?.managedTokenPresent === true;
      switchEnabled = loadedSwitch;
    } catch (error) {
      if (this.isCurrentSession(sessionId, generation)) {
        this.options.append(
          formatTuiActionFailure(error, {
            summary: "Couldn't load the advisor.",
            nextStep: 'Retry /advisor.',
          }),
          'warning',
        );
      }
      return;
    }
    if (!this.isCurrentSession(sessionId, generation)) return;
    this.sequence += 1;
    this.current = advisor;
    this.options.onChanged();

    const isStillActive = () =>
      this.picker === picker && this.isCurrentSession(sessionId, generation);
    const picker = new TuiModelPicker(
      projectAdvisorPickerModels(models, advisor),
      (model, effort) => {
        if (!isStillActive()) return;
        this.closePicker();
        const contextLimit = contextWindowOptions(model).length > 1 ? model.contextLimit : undefined;
        void this.pick(
          {
            enabled: true,
            providerId: model.providerId,
            modelId: model.modelId,
            thinking: effort?.trim() ? { effort: effort.trim() } : {},
            ...(contextLimit !== undefined ? { contextLimit } : {}),
          },
          { sessionId, generation, switchOff: switchEnabled === false },
        );
      },
      () => {
        this.options.surface.close(picker);
        if (this.picker === picker) this.picker = undefined;
      },
      {
        title: 'Advisor',
        hideProviderActions: true,
        leadingOption: {
          label: 'Off',
          description: 'The agent works without an advisor',
          selected: !advisor.enabled,
          onSelect: () => {
            if (!isStillActive()) return;
            this.closePicker();
            void this.write({ enabled: false }, sessionId, generation);
          },
        },
        isUnavailable: (model) => model.providerKind === 'minimax-managed' && !managedTokenPresent,
        onUnavailable: () => this.options.append(this.options.officialModelLoginHint, 'warning'),
        requestRender: this.options.onChanged,
        ...(!managedTokenPresent && models.some((model) => model.providerKind === 'minimax-managed')
          ? { unavailableHint: this.options.officialModelLoginHint }
          : {}),
      },
    );
    this.picker = picker;
    this.options.surface.show(picker);
  }

  private async pick(
    selection: TuiAdvisorSelection,
    scope: { readonly sessionId: string | undefined; readonly generation: number; readonly switchOff: boolean },
  ): Promise<void> {
    if (scope.switchOff) {
      if (!(await this.writeSwitch(true, scope.sessionId, scope.generation))) return;
      if (this.isCurrentSession(scope.sessionId, scope.generation)) {
        this.options.append('Advisor turned on for all sessions.');
      }
    }
    await this.write(selection, scope.sessionId, scope.generation);
  }

  private async writeSwitch(
    enabled: boolean,
    sessionId: string | undefined,
    generation: number,
  ): Promise<boolean> {
    const setAdvisorEnabled = this.options.runtime.setAdvisorEnabled;
    if (!setAdvisorEnabled) {
      if (this.isCurrentSession(sessionId, generation)) {
        this.options.append(
          'This Runtime cannot switch the advisor on or off; update Runtime to use /advisor on|off.',
          'warning',
        );
      }
      return false;
    }
    try {
      await setAdvisorEnabled.call(this.options.runtime, enabled);
      return true;
    } catch (error) {
      if (this.isCurrentSession(sessionId, generation)) {
        this.options.append(
          formatTuiActionFailure(error, {
            summary: enabled ? "Couldn't turn the advisor on." : "Couldn't turn the advisor off.",
            nextStep: `Retry /advisor ${enabled ? 'on' : 'off'}.`,
          }),
          'error',
        );
      }
      return false;
    }
  }

  private async write(
    selection: TuiAdvisorSelection,
    sessionId: string | undefined,
    generation: number,
  ): Promise<void> {
    const selectAdvisor = this.options.runtime.selectAdvisor;
    if (!selectAdvisor) return;
    const sequence = ++this.sequence;
    const pending = selectAdvisor.call(this.options.runtime, selection, sessionId);
    if (!sessionId) {
      this.welcomeSettlement = pending.then(
        () => undefined,
        () => undefined,
      );
    }
    let saved: TuiAdvisorState;
    try {
      saved = await pending;
    } catch (error) {
      if (!this.isCurrentSession(sessionId, generation)) return;
      this.options.append(
        formatTuiActionFailure(error, {
          summary: selection.enabled
            ? "Couldn't turn the advisor on."
            : "Couldn't turn the advisor off.",
          nextStep: 'Retry /advisor.',
        }),
        'error',
      );
      void this.refresh(sessionId);
      return;
    }
    if (!this.isCurrentSession(sessionId, generation)) return;
    if (sequence === this.sequence) {
      this.current = saved;
      this.options.onChanged();
    }
    this.options.append(formatAdvisorSelectionMessage(saved, sessionId));
  }

  private isCurrentSession(sessionId: string | undefined, generation: number): boolean {
    return (
      !this.isStopped() &&
      generation === this.generation &&
      this.options.currentSessionId() === sessionId
    );
  }

  private isStopped(): boolean {
    return this.stopped || this.options.isStopped();
  }
}

export function advisorSelectionFromState(state: TuiAdvisorState): TuiAdvisorSelection {
  return {
    enabled: state.enabled,
    ...(state.providerId && state.modelId
      ? { providerId: state.providerId, modelId: state.modelId }
      : {}),
    ...(state.thinking?.effort ? { thinking: { effort: state.thinking.effort } } : {}),
    ...(state.contextLimit !== undefined ? { contextLimit: state.contextLimit } : {}),
  };
}

export function applyAdvisorSwitchState(
  advisor: TuiAdvisorState,
  switchEnabled: boolean | undefined,
): TuiAdvisorState {
  return switchEnabled === false && advisor.enabled ? { ...advisor, enabled: false } : advisor;
}

export function formatAdvisorSwitchMessage(
  enabled: boolean,
  current: TuiAdvisorState | undefined,
): string {
  if (!enabled) {
    return 'Advisor turned off for all sessions. Their advisor choices are kept for /advisor on.';
  }
  if (current?.enabled && current.providerId && current.modelId) {
    return `Advisor turned on for all sessions. This one uses ${current.providerId}/${current.modelId}.`;
  }
  return 'Advisor turned on for all sessions. Run /advisor to choose a model for this one.';
}

export function formatAdvisorSelectionMessage(
  advisor: TuiAdvisorState,
  sessionId: string | undefined,
): string {
  const scope = sessionId ? ' for this session and saved as the default' : ' as the default';
  if (!advisor.enabled || !advisor.providerId || !advisor.modelId) {
    return `Advisor off${scope}.`;
  }
  const effort = advisor.thinking?.effort ? ` · Effort ${advisor.thinking.effort}` : '';
  const context = advisor.contextLimit
    ? ` · Context ${formatContextWindow(advisor.contextLimit)}`
    : '';
  return `Advisor on: ${advisor.providerId}/${advisor.modelId}${effort}${context}${scope}.${ADVISOR_PRIVACY_NOTE}`;
}

function projectAdvisorPickerModels(
  models: readonly TuiModel[],
  advisor: TuiAdvisorState | undefined,
): TuiModel[] {
  return models.map((model) => {
    const copy: TuiModel = { ...model };
    delete copy.selected;
    delete copy.variant;
    delete copy.supportedVariants;
    delete copy.thinking;
    if (copy.thinkingConfig?.mode === 'switchable') {
      copy.thinkingConfig = {
        ...copy.thinkingConfig,
        mode: copy.thinkingConfig.defaultValue === 'true' ? 'forced_on' : 'forced_off',
      };
    }
    if (copy.thinkingConfig?.mode === 'forced_off') {
      delete copy.effortOptions;
      delete copy.defaultEffort;
    }
    if (advisor?.providerId !== model.providerId || advisor.modelId !== model.modelId) {
      return copy;
    }
    if (advisor.enabled) copy.selected = true;
    if (advisor.contextLimit !== undefined) copy.contextLimit = advisor.contextLimit;
    const effort = advisor.thinking?.effort;
    if (effort && normalizeTuiEffortOptions(copy.effortOptions).includes(effort)) {
      copy.defaultEffort = effort;
    }
    return copy;
  });
}
