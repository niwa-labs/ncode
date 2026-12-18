import { panelLayout } from '../../widgets/panel-frame.js';
import { getKeybindings, Input, Key, matchesKey } from '../../engine/public.js';
import type { Component, Focusable } from '../../rendering/component.js';
import { visibleWidth } from '../../rendering/text.js';
import { SelectList } from '../../widgets/select-list.js';
import { sanitizeTerminalText } from '../../rendering/terminal-text.js';
import type { TuiModel } from '../../../runtime/port.js';
import type { McodeCodexOAuthState } from '../../../provider/contract.js';
import {
  tuiChalk as chalk,
  tuiColors as colors,
  tuiSelectListTheme as baseTheme,
} from '../../theme/runtime.js';
import {
  applyTuiThinkingChoice,
  resolveTuiThinkingChoice,
  type TuiThinkingChoice,
} from './thinking.js';
import {
  cycleTuiEffort,
  normalizeTuiEffortOptions,
  renderTuiEffortSlider,
  resolveTuiEffortChoice,
  supportsTuiEffort,
} from './effort.js';

import { contextWindowOptions, formatContextWindow } from './context-window.js';

const modelPickerTheme = {
  ...baseTheme,
  groupLabel: (text: string) => chalk.bold.hex(colors.text)(text),
  noMatch: () => chalk.hex(colors.dim)('  No matching models'),
};
const MODEL_CONTROL_ROWS = 3;

export type TuiAdvisorPickerMode = 'tool' | 'verify' | 'proactive';

const ADVISOR_REVIEW_STEPS_MIN = 2;
const ADVISOR_REVIEW_STEPS_MAX = 30;
const ADVISOR_REVIEW_STEPS_DEFAULT = 10;
const ADVISOR_REVIEW_STEP_PRESETS = [3, 5, 8, 10, 15, 20] as const;

type ModelKey = string;
const CONNECT_CODEX_ITEM_VALUE = '\u0000connect-codex';
const ADD_PROVIDER_ITEM_VALUE = '\u0000add-provider';
const LEADING_ITEM_VALUE = '\u0000leading';
/** Favorite rows repeat a provider row, so they need a distinct list value. */
const FAVORITE_ROW_PREFIX = '\u0000favorite\u0000';
const FAVORITE_UPDATE_FAILED = "Couldn't update favorites. Press ctrl+s to retry.";

interface ModelGroup {
  readonly label: string;
  readonly models: readonly TuiModel[];
}

export class TuiModelPicker implements Component, Focusable {
  readonly fullscreenViewport = true;
  readonly capturesViewportInput = true;
  private list: SelectList;
  private focusedModelKey: ModelKey | undefined;
  private readonly selectedModelKey: ModelKey | undefined;
  private focusBeforeSearchKey: ModelKey | undefined;
  private readonly searchInput = new Input({ prompt: '' });
  private readonly thinkingDrafts = new Map<ModelKey, TuiThinkingChoice>();
  private readonly contextDrafts = new Map<ModelKey, number>();
  private readonly effortDrafts = new Map<ModelKey, string>();
  private readonly modelByKey = new Map<ModelKey, TuiModel>();
  private readonly pendingFavorites = new Set<ModelKey>();
  /** Starred models in the order they were added; new favorites go last. */
  /** Ctrl+D armed on this provider row: Enter confirms, any cancel disarms. */
  private deleteArmedFor?: string;
  /** Last delete rejection text (for example the selected-provider guard). */
  private deleteStatus?: string;
  /** Mid-session KV-cache break confirmation armed on Enter. */
  private cacheBreakArmed?: {
    readonly summary: string;
    readonly model: TuiModel;
    readonly effort?: string;
  };
  private favoriteKeys: ModelKey[];
  private favoriteStatus: string | undefined;
  private advisorBaseModeDraft: 'ask' | 'proactive' | undefined;
  private advisorFinalVerifyDraft = false;
  private advisorReviewStepsDraft: number = ADVISOR_REVIEW_STEPS_DEFAULT;
  private _focused = false;

  constructor(
    private readonly models: readonly TuiModel[],
    private readonly onSelectModel: (model: TuiModel, effort?: string) => void,
    private readonly onCancel: () => void,
    private readonly availability: {
      /** Panel title; `Models` by default. */
      title?: string;
      /** Drops the add-provider and Codex rows when the picker only chooses among configured models. */
      hideProviderActions?: boolean;
      /** Hides the context-window toggle (e.g. advisor matches the session window automatically). */
      hideContextControl?: boolean;
      /** Optional advisor consultation mode selector shown in `/advisor` (Tab cycles mode; [/] adjusts regular interval). */
      advisorModeControl?: {
        readonly mode: TuiAdvisorPickerMode;
        readonly reviewEverySteps?: number;
        readonly onChange?: (mode: TuiAdvisorPickerMode, reviewEverySteps: number) => void;
      };
      /** A row above the models, such as the advisor's `Off`; hidden while searching. */
      leadingOption?: {
        readonly label: string;
        readonly description?: string;
        /** Marks the row as the current choice, as `selected` does for a model. */
        readonly selected?: boolean;
        readonly onSelect: () => void;
      };
      isUnavailable?: (model: TuiModel) => boolean;
      onUnavailable?: (model: TuiModel) => void;
      unavailableHint?: string;
      codexOAuth?: {
        readonly state: Exclude<McodeCodexOAuthState, 'hidden'>;
        readonly onConnect: () => void;
      };
      onAddProvider?: () => void;
      /**
       * OUR UX extension: provider deletion from the
       * picker. Ctrl+D arms the focused custom-provider row, Enter confirms,
       * any cancel disarms; a rejection (for example the selected-provider
       * guard) renders as a warning banner.
       */
      onDeleteProvider?: (providerId: string) => Promise<void>;
      /** Persists a favorite toggle; `false` or a rejection rolls the row back. */
      onToggleFavorite?: (
        model: TuiModel,
        favorite: boolean,
      ) => Promise<boolean | void> | boolean | void;
      /**
       * Optional mid-session KV prompt-cache guard. When it returns a short summary
       * (e.g. "effort low → high"), pressing Enter arms an explicit warning banner
       * and requires a second Enter to confirm.
       */
      describeCacheBreak?: (model: TuiModel, effort?: string) => string | undefined;
      requestRender?: () => void;
    } = {},
    /** Think effort already stored for the current Session, when known. */
    private readonly selectedEffort?: string,
    initialQuery = '',
  ) {
    this.favoriteKeys = models
      .filter((model) => model.favorite)
      .sort((a, b) => (a.favoriteOrder ?? Infinity) - (b.favoriteOrder ?? Infinity))
      .map(modelKey);
    const selectedModel = models.find((model) => model.selected);
    this.selectedModelKey = availability.leadingOption?.selected
      ? LEADING_ITEM_VALUE
      : selectedModel
        ? modelKey(selectedModel)
        : undefined;
    this.focusBeforeSearchKey = this.selectedModelKey;
    const initialAdvisorMode = availability.advisorModeControl?.mode;
    if (initialAdvisorMode) {
      this.advisorBaseModeDraft = initialAdvisorMode === 'proactive' ? 'proactive' : 'ask';
      this.advisorFinalVerifyDraft = initialAdvisorMode === 'verify';
    }
    this.advisorReviewStepsDraft = clampAdvisorReviewSteps(
      availability.advisorModeControl?.reviewEverySteps ?? ADVISOR_REVIEW_STEPS_DEFAULT,
    );
    this.searchInput.setValue(initialQuery.trim());
    this.searchInput.moveCursorToEnd();
    this.list = this.createList();
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.searchInput.focused = value;
  }

  /** Effective advisor consultation mode & regular interval when `advisorModeControl` is enabled. */
  advisorModeChoice():
    | { readonly mode: TuiAdvisorPickerMode; readonly reviewEverySteps: number }
    | undefined {
    if (!this.advisorBaseModeDraft) return undefined;
    const mode: TuiAdvisorPickerMode =
      this.advisorBaseModeDraft === 'proactive'
        ? 'proactive'
        : this.advisorFinalVerifyDraft
          ? 'verify'
          : 'tool';
    return {
      mode,
      reviewEverySteps: this.advisorReviewStepsDraft,
    };
  }

  handleInput(data: string): void {
    const keybindings = getKeybindings();
    if (this.cacheBreakArmed !== undefined && keybindings.matches(data, 'tui.select.cancel')) {
      this.cacheBreakArmed = undefined;
      this.availability.requestRender?.();
      return;
    }
    if (this.cacheBreakArmed !== undefined && keybindings.matches(data, 'tui.select.confirm')) {
      const armed = this.cacheBreakArmed;
      this.cacheBreakArmed = undefined;
      if (armed.effort) this.onSelectModel(armed.model, armed.effort);
      else this.onSelectModel(armed.model);
      return;
    }
    if (this.cacheBreakArmed !== undefined) {
      // Any navigation, draft edit, or search key disarms the pending confirmation.
      this.cacheBreakArmed = undefined;
    }
    if (this.deleteArmedFor !== undefined && keybindings.matches(data, 'tui.select.cancel')) {
      this.deleteArmedFor = undefined;
      this.deleteStatus = undefined;
      this.availability.requestRender?.();
      return;
    }
    if (keybindings.matches(data, 'tui.select.cancel')) {
      this.onCancel();
      return;
    }
    if (this.deleteArmedFor !== undefined && keybindings.matches(data, 'tui.select.confirm')) {
      const providerId = this.deleteArmedFor;
      this.deleteArmedFor = undefined;
      void this.availability.onDeleteProvider?.(providerId).catch(
        (error: unknown): void => {
          this.deleteStatus =
            error instanceof Error ? error.message : 'Provider deletion failed.';
          this.availability.requestRender?.();
        },
      );
      return;
    }

    const model = this.focusedModel();
    if (
      model &&
      model.providerKind === 'custom' &&
      this.availability.onDeleteProvider &&
      matchesKey(data, Key.ctrl('d'))
    ) {
      this.deleteArmedFor = model.providerId;
      this.deleteStatus = undefined;
      this.availability.requestRender?.();
      return;
    }
    if (model && this.availability.onToggleFavorite && matchesKey(data, Key.ctrl('s'))) {
      this.toggleFavorite(model);
      return;
    }
    if (model && this.availability.advisorModeControl && matchesKey(data, 'tab')) {
      this.advisorBaseModeDraft =
        this.advisorBaseModeDraft === 'proactive' ? 'ask' : 'proactive';
      const choice = this.advisorModeChoice();
      if (choice) {
        this.availability.advisorModeControl.onChange?.(choice.mode, choice.reviewEverySteps);
      }
      this.availability.requestRender?.();
      return;
    }
    if (
      model &&
      this.availability.advisorModeControl &&
      this.advisorBaseModeDraft === 'ask' &&
      (matchesKey(data, Key.shift('tab')) ||
        (data === ' ' && this.searchInput.getValue().trim().length === 0))
    ) {
      this.advisorFinalVerifyDraft = !this.advisorFinalVerifyDraft;
      const choice = this.advisorModeChoice();
      if (choice) {
        this.availability.advisorModeControl.onChange?.(choice.mode, choice.reviewEverySteps);
      }
      this.availability.requestRender?.();
      return;
    }
    if (
      model &&
      this.availability.advisorModeControl &&
      this.advisorBaseModeDraft === 'proactive' &&
      matchesKey(data, Key.shift('tab'))
    ) {
      const nextPreset =
        ADVISOR_REVIEW_STEP_PRESETS.find((preset) => preset > this.advisorReviewStepsDraft) ??
        ADVISOR_REVIEW_STEP_PRESETS[0];
      this.advisorReviewStepsDraft = nextPreset;
      const choice = this.advisorModeChoice();
      if (choice) {
        this.availability.advisorModeControl.onChange?.(choice.mode, choice.reviewEverySteps);
      }
      this.availability.requestRender?.();
      return;
    }
    if (
      model &&
      this.availability.advisorModeControl &&
      this.advisorBaseModeDraft === 'proactive' &&
      (matchesKey(data, Key.shift('left')) ||
        matchesKey(data, Key.shift('right')) ||
        data === '[' ||
        data === ']' ||
        data === '{' ||
        data === '}')
    ) {
      const delta =
        matchesKey(data, Key.shift('right')) || data === ']'
          ? 1
          : matchesKey(data, Key.shift('left')) || data === '['
            ? -1
            : data === '}'
              ? 5
              : -5;
      this.advisorReviewStepsDraft = clampAdvisorReviewSteps(this.advisorReviewStepsDraft + delta);
      const choice = this.advisorModeChoice();
      if (choice) {
        this.availability.advisorModeControl.onChange?.(choice.mode, choice.reviewEverySteps);
      }
      this.availability.requestRender?.();
      return;
    }
    if (
      model &&
      !this.availability.hideContextControl &&
      contextWindowOptions(model).length > 1 &&
      (matchesKey(data, 'tab') || matchesKey(data, Key.shift('tab')))
    ) {
      const options = contextWindowOptions(model);
      const index = options.indexOf(this.contextChoice(model) ?? 0);
      const direction = matchesKey(data, Key.shift('tab')) ? -1 : 1;
      const next = options[(index + direction + options.length) % options.length];
      if (next !== undefined) this.contextDrafts.set(modelKey(model), next);
      this.list = this.createList();
      return;
    }
    // Left/right always drive the focused model's reasoning control, matching
    // the footer hint even while a search query is active. Models without one
    // fall through, so the keys still move the search cursor.
    if (model && (matchesKey(data, 'left') || matchesKey(data, 'right'))) {
      if (supportsTuiEffort(model)) {
        this.moveEffort(model, matchesKey(data, 'left') ? -1 : 1);
        return;
      }
      if (model.thinkingConfig?.mode === 'switchable') {
        this.toggleThinking(model);
        return;
      }
    }

    if (
      keybindings.matches(data, 'tui.select.up') ||
      keybindings.matches(data, 'tui.select.down') ||
      keybindings.matches(data, 'tui.select.confirm')
    ) {
      this.list.handleInput(data);
      return;
    }

    const previousQuery = this.searchInput.getValue();
    this.searchInput.handleInput(data);
    if (this.searchInput.getValue() !== previousQuery) {
      const nextQuery = this.searchInput.getValue();
      if (previousQuery.trim().length === 0 && nextQuery.trim().length > 0) {
        this.focusBeforeSearchKey = this.focusedModelKey ?? this.selectedModelKey;
      } else if (previousQuery.trim().length > 0 && nextQuery.trim().length === 0) {
        this.focusedModelKey = this.focusBeforeSearchKey ?? this.focusedModelKey;
        this.focusBeforeSearchKey = undefined;
      }
      this.list = this.createList();
    }
  }

  invalidate(): void {
    this.list.invalidate();
    this.searchInput.invalidate();
  }

  render(width: number): string[] {
    return this.renderViewport(width, 24);
  }

  renderViewport(width: number, height: number): string[] {
    const layout = panelLayout(width, height, this.renderHint());
    const searchPrompt = chalk.hex(colors.muted)('Search: ');
    const search =
      this.searchInput.render(Math.max(1, layout.contentWidth - visibleWidth(searchPrompt)))[0] ??
      '';
    const header = [
      ...(layout.bodyHeight >= 10 ? [chalk.hex(colors.muted)('Available models')] : []),
      ...(layout.bodyHeight >= 3 && this.availability.unavailableHint
        ? [chalk.hex(colors.warning)(sanitizeTerminalText(this.availability.unavailableHint))]
        : []),
      ...(layout.bodyHeight >= 3 && this.favoriteStatus
        ? [chalk.hex(colors.warning)(this.favoriteStatus)]
        : []),
      ...(layout.bodyHeight >= 3 && this.cacheBreakArmed !== undefined
        ? [
            chalk.bold.hex(colors.warning)(
              `⚠ Cache reset (${sanitizeTerminalText(this.cacheBreakArmed.summary)}): breaks KV prompt cache. Press Enter again to confirm, Esc to cancel`,
            ),
          ]
        : []),
      ...(layout.bodyHeight >= 3 && this.deleteArmedFor !== undefined
        ? [chalk.hex(colors.warning)('Delete provider? Press Enter to confirm, Esc to cancel')]
        : []),
      ...(layout.bodyHeight >= 3 && this.deleteStatus
        ? [chalk.hex(colors.warning)(sanitizeTerminalText(this.deleteStatus))]
        : []),
      ...(layout.bodyHeight >= 2 ? [`${searchPrompt}${search}`] : []),
      ...(layout.bodyHeight >= 4 &&
      this.visibleModels().length === 0 &&
      (this.availability.onAddProvider || this.availability.codexOAuth)
        ? [chalk.hex(colors.muted)('No matching models')]
        : []),
    ];
    const controls = this.renderModelControl(layout.contentWidth, layout.bodyHeight).slice(
      0,
      Math.max(0, layout.bodyHeight - header.length - 1),
    );
    return layout.render({
      title: this.availability.title ?? 'Models',
      body: [
        ...header,
        ...(this.visibleModels().length === 0 &&
        !this.leadingOptionVisible() &&
        (this.availability.hideProviderActions ||
          (!this.availability.onAddProvider && !this.availability.codexOAuth))
          ? [chalk.hex(colors.muted)('No matching models')]
          : this.list.renderViewport(
              layout.contentWidth,
              Math.max(1, layout.bodyHeight - header.length - controls.length),
            )),
        ...controls,
      ],
    });
  }

  private focusedModel(): TuiModel | undefined {
    const item = this.list.getSelectedItem();
    return item ? this.modelByKey.get(rowModelKey(item.value)) : undefined;
  }

  private isFavorite(model: TuiModel): boolean {
    return this.favoriteKeys.includes(modelKey(model));
  }

  private toggleFavorite(model: TuiModel): void {
    const onToggle = this.availability.onToggleFavorite;
    if (!onToggle) return;
    const key = modelKey(model);
    if (this.pendingFavorites.has(key)) return;
    this.pendingFavorites.add(key);
    const previousIndex = this.favoriteKeys.indexOf(key);
    const favorite = previousIndex < 0;
    this.favoriteKeys = favorite
      ? [...this.favoriteKeys, key]
      : this.favoriteKeys.filter((candidate) => candidate !== key);
    this.favoriteStatus = undefined;
    // Unstarring from the Favorites group keeps focus on the same model.
    if (!favorite && this.focusedModelKey === favoriteRowValue(key)) this.focusedModelKey = key;
    this.list = this.createList();
    this.availability.requestRender?.();

    const rollback = () => {
      this.pendingFavorites.delete(key);
      const current = this.favoriteKeys.filter((candidate) => candidate !== key);
      if (!favorite) current.splice(Math.min(previousIndex, current.length), 0, key);
      this.favoriteKeys = current;
      this.favoriteStatus = FAVORITE_UPDATE_FAILED;
      this.list = this.createList();
      this.availability.requestRender?.();
    };
    let result: ReturnType<typeof onToggle>;
    try {
      result = onToggle(model, favorite);
    } catch {
      rollback();
      return;
    }
    void Promise.resolve(result).then((saved) => {
      this.pendingFavorites.delete(key);
      if (saved === false) rollback();
    }, rollback);
  }

  private defaultContextChoice(model: TuiModel): number | undefined {
    const options = contextWindowOptions(model);
    if (options.length < 2) return model.contextLimit;
    if (model.contextLimit !== undefined && options.includes(model.contextLimit)) {
      return model.contextLimit;
    }
    if (
      model.providerKind !== 'minimax-managed' &&
      model.contextLimit !== undefined &&
      model.defaultContextLimit !== undefined &&
      model.contextLimit > 0 &&
      model.contextLimit <= model.defaultContextLimit
    ) {
      return model.contextLimit;
    }
    if (model.defaultContextLimit !== undefined && options.includes(model.defaultContextLimit)) {
      return model.defaultContextLimit;
    }
    return options[0];
  }

  private contextChoice(model: TuiModel): number | undefined {
    return this.contextDrafts.get(modelKey(model)) ?? this.defaultContextChoice(model);
  }

  private renderContextControl(): string[] {
    if (this.availability.hideContextControl) return [];
    const model = this.focusedModel();
    if (!model) return [];
    const options = contextWindowOptions(model);
    if (options.length < 2) return [];
    const choice = this.contextChoice(model);
    const labels = options.map((value) =>
      value === choice
        ? chalk.bold.hex(colors.signal)(`[ ${formatContextWindow(value)} ]`)
        : chalk.hex(colors.text)(formatContextWindow(value)),
    );
    const higherUsage = model.contextWindowOptionHints?.[String(choice)] === 'higher_usage';
    return [
      `${chalk.hex(colors.muted)('Context')} ${labels.join('  ')} ${chalk.hex(colors.dim)('(Tab to switch)')}`,
      ...(higherUsage ? [chalk.hex(colors.warning)('Higher usage with this context window.')] : []),
    ];
  }

  private renderAdvisorModeControl(contentWidth: number): string[] {
    if (!this.availability.advisorModeControl || !this.focusedModel()) return [];
    const baseMode = this.advisorBaseModeDraft ?? 'ask';
    const compact = contentWidth < 66;
    const askLabel = compact ? 'On demand' : 'When model asks';
    const regLabel = compact ? 'Regular' : 'Regular reviews';
    const askPill =
      baseMode === 'ask'
        ? chalk.bold.hex(colors.signal)(`[ ${askLabel} ]`)
        : chalk.hex(colors.dim)(askLabel);
    const regPill =
      baseMode === 'proactive'
        ? chalk.bold.hex(colors.warning)(`[ ${regLabel} ]`)
        : chalk.hex(colors.dim)(regLabel);
    const lines: string[] = [
      `${chalk.hex(colors.muted)('Advisor joins')} ${askPill}  ${regPill} ${chalk.hex(colors.dim)('(Tab to switch)')}`,
    ];
    if (baseMode === 'ask') {
      const checked = this.advisorFinalVerifyDraft;
      const box = checked ? chalk.bold.hex(colors.success)('[x]') : chalk.hex(colors.dim)('[ ]');
      const label = checked
        ? chalk.hex(colors.text)('Pre-finish verify')
        : chalk.hex(colors.muted)('Pre-finish verify');
      const hint = compact
        ? chalk.hex(colors.dim)('(Shift+Tab)')
        : chalk.hex(colors.dim)('(Shift+Tab / Space · mandatory check before finish)');
      lines.push(`${box} ${label} ${hint}`);
      if (checked) {
        lines.push(
          chalk.hex(colors.warning)(
            'Higher usage — runs a mandatory advisor check before finishing each turn.',
          ),
        );
      }
    } else {
      const steps = this.advisorReviewStepsDraft;
      const intervalHint = compact
        ? chalk.hex(colors.dim)('(Shift+Tab)')
        : chalk.hex(colors.dim)('(Shift+Tab / Shift+←→)');
      lines.push(
        `${chalk.hex(colors.warning)('Review interval')} ${chalk.bold.hex(colors.warning)(`‹ ${steps} steps ›`)} ${intervalHint}`,
        chalk.hex(colors.warning)(
          `Higher usage — reviews every ${steps} steps and before final reply (pauses 10–20s).`,
        ),
      );
    }
    return lines;
  }

  private moveEffort(model: TuiModel, direction: -1 | 1): void {
    const next = cycleTuiEffort(model.effortOptions, this.effortChoice(model), direction);
    if (next) this.effortDrafts.set(modelKey(model), next);
  }

  private toggleThinking(model: TuiModel): void {
    const current = this.thinkingChoice(model) ?? 'off';
    this.thinkingDrafts.set(modelKey(model), current === 'on' ? 'off' : 'on');
  }

  private thinkingChoice(model: TuiModel): TuiThinkingChoice | undefined {
    return this.thinkingDrafts.get(modelKey(model)) ?? resolveTuiThinkingChoice(model);
  }

  private effortChoice(model: TuiModel): string | undefined {
    const draft = this.effortDrafts.get(modelKey(model));
    if (draft) return draft;
    const thinking = this.thinkingDrafts.get(modelKey(model));
    const candidate = thinking ? applyTuiThinkingChoice(model, thinking) : model;
    // Only the selected row carries saved effort; every other row
    // starts from the configured default.
    return resolveTuiEffortChoice(candidate, model.selected ? this.selectedEffort : undefined);
  }

  private createList(): SelectList {
    const visible = this.visibleModels();
    const groups = groupModels(visible);
    this.modelByKey.clear();
    for (const model of this.models) this.modelByKey.set(modelKey(model), model);

    const row = (model: TuiModel, value: string, groupLabel: string, star: boolean) => {
      const unavailable = Boolean(this.availability.isUnavailable?.(model));
      return {
        value,
        label: `${model.selected ? '● ' : ''}${star ? '★ ' : ''}${unavailable ? '[login] ' : ''}${sanitizeTerminalText(model.displayName ?? model.modelId)}`,
        description: formatModelDescription(
          { ...model, contextLimit: this.contextChoice(model) },
          unavailable,
        ),
        groupLabel,
      };
    };
    const visibleKeys = new Set(visible.map(modelKey));
    const favorites = this.favoriteKeys.flatMap((key) => {
      const model = visibleKeys.has(key) ? this.modelByKey.get(key) : undefined;
      return model ? [model] : [];
    });
    const leading = this.leadingOptionVisible() ? this.availability.leadingOption : undefined;
    const items = [
      ...(leading
        ? [
            {
              value: LEADING_ITEM_VALUE,
              label: `${leading.selected ? '● ' : ''}${sanitizeTerminalText(leading.label)}`,
              description: leading.description
                ? sanitizeTerminalText(leading.description)
                : undefined,
            },
          ]
        : []),
      ...favorites.map((model) =>
        row(model, favoriteRowValue(modelKey(model)), `★ Favorites · ${favorites.length}`, false),
      ),
      ...groups.flatMap((group) =>
        group.models.map((model) =>
          row(
            model,
            modelKey(model),
            `${sanitizeTerminalText(group.label)} · ${group.models.length}`,
            this.isFavorite(model),
          ),
        ),
      ),
    ];
    if (this.availability.onAddProvider && !this.availability.hideProviderActions) {
      items.push({
        value: ADD_PROVIDER_ITEM_VALUE,
        label: '+ Add provider…',
        description: 'Configure an API Key provider and add its models',
        groupLabel: 'Providers',
      });
    }
    if (this.availability.codexOAuth && !this.availability.hideProviderActions) {
      items.push({
        value: CONNECT_CODEX_ITEM_VALUE,
        ...codexOAuthAction(this.availability.codexOAuth.state),
        groupLabel: 'Providers',
      });
    }

    const list = new SelectList(items, Math.min(Math.max(items.length, 1), 10), modelPickerTheme, {
      minPrimaryColumnWidth: 26,
      maxPrimaryColumnWidth: 42,
    });
    list.onSelectionChange = (item) => {
      this.focusedModelKey = item.value;
    };
    list.onSelect = (item) => {
      if (item.value === LEADING_ITEM_VALUE) {
        this.availability.leadingOption?.onSelect();
        return;
      }
      if (item.value === CONNECT_CODEX_ITEM_VALUE) {
        this.availability.codexOAuth?.onConnect();
        return;
      }
      if (item.value === ADD_PROVIDER_ITEM_VALUE) {
        this.availability.onAddProvider?.();
        return;
      }
      const model = this.modelByKey.get(rowModelKey(item.value));
      if (!model) return;
      if (this.availability.isUnavailable?.(model)) {
        this.availability.onUnavailable?.(model);
        return;
      }
      const effort = this.effortChoice(model);
      const choice =
        this.thinkingDrafts.get(modelKey(model)) ??
        (effort ? undefined : this.thinkingChoice(model));
      const contextLimit = this.contextChoice(model);
      const withContext =
        contextLimit === model.contextLimit
          ? model
          : {
              ...model,
              ...(contextLimit === undefined ? {} : { contextLimit }),
            };
      const applied = choice ? applyTuiThinkingChoice(withContext, choice) : withContext;
      const breakSummary = this.availability.describeCacheBreak?.(applied, effort);
      if (breakSummary) {
        this.cacheBreakArmed = { summary: breakSummary, model: applied, effort };
        this.availability.requestRender?.();
        return;
      }
      // Models without effort levels keep the single-argument contract.
      if (effort) this.onSelectModel(applied, effort);
      else this.onSelectModel(applied);
    };
    list.onCancel = this.onCancel;

    // Explicit focus is tracked by row value. Otherwise use the model's first
    // row, so the selected favorite opens on its Favorites row at the top.
    // The leading row, when shown, is the first focusable row.
    const modelRows = items.filter(
      (item) => item.value === LEADING_ITEM_VALUE || this.modelByKey.has(rowModelKey(item.value)),
    );
    const target = this.focusedModelKey ?? this.selectedModelKey;
    let preferredIndex = this.focusedModelKey
      ? modelRows.findIndex((item) => item.value === this.focusedModelKey)
      : -1;
    if (preferredIndex < 0 && target) {
      preferredIndex = modelRows.findIndex(
        (item) => rowModelKey(item.value) === rowModelKey(target),
      );
    }
    if (preferredIndex >= 0) {
      list.setSelectedIndex(preferredIndex);
      this.focusedModelKey = modelRows[preferredIndex]?.value;
    } else if (modelRows[0]) {
      this.focusedModelKey = modelRows[0].value;
    }
    return list;
  }

  private leadingOptionVisible(): boolean {
    return Boolean(this.availability.leadingOption) && !this.searchInput.getValue().trim();
  }

  private visibleModels(): TuiModel[] {
    const query = this.searchInput.getValue().trim().toLocaleLowerCase();
    if (!query) return [...this.models];
    return this.models.filter((model) => searchableModelText(model).includes(query));
  }

  private renderHint(): string {
    if (this.cacheBreakArmed !== undefined) {
      return 'enter confirm cache reset · esc cancel';
    }
    if (this.list.getSelectedItem()?.value === CONNECT_CODEX_ITEM_VALUE) {
      return '↑↓ select · type to search · enter connect Codex · esc cancel';
    }
    if (this.list.getSelectedItem()?.value === ADD_PROVIDER_ITEM_VALUE) {
      return '↑↓ select · type to search · enter add provider · esc cancel';
    }
    const model = this.focusedModel();
    const switchable = model?.thinkingConfig?.mode === 'switchable';
    const tabHint =
      model && this.availability.advisorModeControl
        ? this.advisorBaseModeDraft === 'proactive'
          ? ' · tab mode · shift+tab steps'
          : ' · tab mode · shift+tab verify'
        : model && !this.availability.hideContextControl && contextWindowOptions(model).length > 1
          ? ' · tab context'
          : '';
    const favoriteHint =
      model && this.availability.onToggleFavorite
        ? this.isFavorite(model)
          ? ' · ctrl+s unfavorite'
          : ' · ctrl+s favorite'
        : '';
    if (supportsTuiEffort(model)) {
      return `↑↓ select · type to search · ←/→ effort · enter apply${tabHint}${favoriteHint} · esc cancel`;
    }
    return switchable
      ? `↑↓ select · type to search · ←/→ thinking · enter apply${tabHint}${favoriteHint} · esc cancel`
      : `↑↓ select · type to search · enter apply${tabHint}${favoriteHint} · esc cancel`;
  }


  private renderEffortControl(contentWidth: number, bodyHeight: number): string[] {
    const model = this.focusedModel();
    if (!model) return [];
    const options = normalizeTuiEffortOptions(model.effortOptions);
    const choice = this.effortChoice(model);
    if (options.length === 0) {
      return choice ? ['', chalk.hex(colors.muted)(`Effort ${choice} (fixed)`)] : [];
    }
    const includeBar = bodyHeight >= 11 && contentWidth >= 18;
    return ['', ...renderTuiEffortSlider(options, choice, contentWidth, includeBar)];
  }

  private renderModelControl(contentWidth: number, bodyHeight: number): string[] {
    const hasModelControls =
      Boolean(this.availability.advisorModeControl) ||
      this.models.some(
        (model) =>
          (!this.availability.hideContextControl && contextWindowOptions(model).length > 1) ||
          supportsTuiEffort(model) ||
          resolveTuiEffortChoice(model) !== undefined ||
          resolveTuiThinkingChoice(model) !== undefined,
      );
    if (!hasModelControls) return [];
    const control = [
      ...this.renderContextControl(),
      ...this.renderAdvisorModeControl(contentWidth),
      ...this.renderEffortControl(contentWidth, bodyHeight),
      ...this.renderThinkingControl(),
    ];
    return [
      ...control,
      ...Array.from({ length: Math.max(0, MODEL_CONTROL_ROWS - control.length) }, () => ''),
    ];
  }

  private renderThinkingControl(): string[] {
    const model = this.focusedModel();
    if (!model) return [];
    if (supportsTuiEffort(model)) return [];
    if (model.thinkingConfig?.mode !== 'switchable' && this.effortChoice(model)) return [];
    const choice = this.thinkingChoice(model);
    if (!choice) return [];
    if (model.thinkingConfig?.mode !== 'switchable') {
      return ['', chalk.hex(colors.muted)(`Thinking ${choice === 'on' ? 'On' : 'Off'}`)];
    }
    const option = (value: TuiThinkingChoice, label: string) =>
      value === choice
        ? chalk.bold.hex(colors.signal)(`[ ${label} ]`)
        : chalk.hex(colors.text)(label);
    return [
      '',
      `${chalk.hex(colors.muted)('Thinking')} ${chalk.hex(colors.dim)('(←/→ to switch)')}`,
      `${option('on', 'On')}  ${option('off', 'Off')}`,
    ];
  }
}

function codexOAuthAction(state: Exclude<McodeCodexOAuthState, 'hidden'>): {
  readonly label: string;
  readonly description: string;
} {
  if (state === 'connected') {
    return { label: '✓ OpenAI Codex connected', description: 'OAuth credentials are ready' };
  }
  if (state === 'pending') {
    return {
      label: '↻ Continue OpenAI Codex sign-in…',
      description: 'Open the browser sign-in again',
    };
  }
  if (state === 'failed') {
    return {
      label: '↻ Retry OpenAI Codex sign-in…',
      description: 'The previous sign-in failed',
    };
  }
  return { label: '+ Connect OpenAI Codex…', description: 'Sign in with OpenAI OAuth' };
}

function modelKey(model: TuiModel): ModelKey {
  return `${model.providerId}\u0000${model.modelId}`;
}

function favoriteRowValue(key: ModelKey): string {
  return `${FAVORITE_ROW_PREFIX}${key}`;
}

function rowModelKey(value: string): ModelKey {
  return value.startsWith(FAVORITE_ROW_PREFIX) ? value.slice(FAVORITE_ROW_PREFIX.length) : value;
}

function searchableModelText(model: TuiModel): string {
  return [
    model.providerId,
    model.providerName,
    model.modelId,
    model.displayName,
    model.variant,
    `${model.providerId}/${model.modelId}`,
  ]
    .filter((value): value is string => Boolean(value))
    .join(' ')
    .toLocaleLowerCase();
}

function groupModels(models: readonly TuiModel[]): ModelGroup[] {
  const groups = new Map<string, TuiModel[]>();
  for (const model of models) {
    const label = model.providerName?.trim() || model.providerId;
    const group = groups.get(label);
    if (group) group.push(model);
    else groups.set(label, [model]);
  }
  return Array.from(groups, ([label, group]) => ({ label, models: group }));
}

function clampAdvisorReviewSteps(value: number): number {
  if (!Number.isFinite(value)) return ADVISOR_REVIEW_STEPS_DEFAULT;
  return Math.max(ADVISOR_REVIEW_STEPS_MIN, Math.min(ADVISOR_REVIEW_STEPS_MAX, Math.round(value)));
}

function formatModelDescription(model: TuiModel, unavailable: boolean): string {
  const efforts = normalizeTuiEffortOptions(model.effortOptions);
  return [
    sanitizeTerminalText(`${model.providerId}/${model.modelId}`),
    unavailable ? 'Login required' : undefined,
    model.variant && model.variant !== 'thinking' ? sanitizeTerminalText(model.variant) : undefined,
    efforts.length > 0 ? `${String(efforts.length)} efforts` : undefined,
    model.contextLimit ? `${formatContextWindow(model.contextLimit)} ctx` : undefined,
  ]
    .filter((value): value is string => Boolean(value))
    .join(' · ');
}
