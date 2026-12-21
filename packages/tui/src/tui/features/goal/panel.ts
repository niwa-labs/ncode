import type { GlobalThreadGoal } from '@mavis/shared/global-events';
import { getKeybindings, matchesKey } from '../../engine/public.js';
import type { Component, Focusable } from '../../rendering/component.js';
import { sanitizeTerminalText } from '../../rendering/terminal-text.js';
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from '../../rendering/text.js';
import { tuiChalk as chalk, tuiColors as colors } from '../../theme/runtime.js';
import { panelLayout } from '../../widgets/panel-frame.js';
import {
  formatGoalPolicyMetrics,
  goalPresentation,
  latestVerificationSummary,
} from './banner.js';
import {
  DEFAULT_GOAL_VERIFY_TIMEOUT_SECONDS,
  detectGoalPreset,
  formatGoalTimeLimit,
  formatGoalTokenLimit,
  formatGoalTurnLimit,
  formatGoalVerificationMode,
  formatGoalVerifyTimeout,
  GOAL_PRESETS,
  GOAL_TIME_SCALE,
  GOAL_TOKEN_SCALE,
  GOAL_TURN_SCALE,
  stepNullableNumberScale,
  stepTimeoutScale,
  stepVerificationMode,
  type TuiGoalDraftConfig,
  type TuiGoalPresetId,
} from './presets.js';

type GoalPanelRow =
  | 'preset'
  | 'objective'
  | 'time'
  | 'turns'
  | 'tokens'
  | 'verifyCommand'
  | 'verifyTimeout'
  | 'verificationMode'
  | 'action';

const ROW_ORDER: readonly GoalPanelRow[] = [
  'preset',
  'objective',
  'time',
  'turns',
  'tokens',
  'verifyCommand',
  'verifyTimeout',
  'verificationMode',
  'action',
];

const BRACKETED_PASTE_START = '\x1b[200~';
const BRACKETED_PASTE_END = '\x1b[201~';

export interface TuiGoalPanelOptions {
  readonly initial: TuiGoalDraftConfig;
  readonly existingGoal?: GlobalThreadGoal;
  readonly onSubmit: (config: TuiGoalDraftConfig) => Promise<void>;
  readonly onTogglePause?: () => Promise<GlobalThreadGoal | void>;
  readonly onClear?: () => Promise<void>;
  readonly onClose: () => void;
  readonly requestRender: () => void;
}

/**
 * Interactive framed dialog for `/goal`: pick a calibrated preset or tune time,
 * round, fresh-token, shell verify gate, timeout, and LLM verifier settings
 * with arrow keys and inline single-line text editing.
 */
export class TuiGoalPanel implements Component, Focusable {
  readonly fullscreenViewport = true;
  readonly capturesViewportInput = true;
  focused = true;

  private draft: TuiGoalDraftConfig;
  private existingGoal: GlobalThreadGoal | undefined;
  private focus: GoalPanelRow = 'preset';
  private editingField: 'objective' | 'verifyCommand' | undefined;
  private editBuffer = '';
  private editCursor = 0;
  private busy = false;
  private errorMessage: string | undefined;
  private disposed = false;

  constructor(private readonly options: TuiGoalPanelOptions) {
    this.draft = {
      ...options.initial,
      verifyTimeoutSeconds:
        options.initial.verifyTimeoutSeconds ?? DEFAULT_GOAL_VERIFY_TIMEOUT_SECONDS,
      verificationMode: options.initial.verificationMode ?? null,
    };
    this.existingGoal =
      options.existingGoal && options.existingGoal.status !== 'complete'
        ? options.existingGoal
        : undefined;
  }

  currentDraft(): TuiGoalDraftConfig {
    return { ...this.draft };
  }

  isEditingText(): boolean {
    return this.editingField !== undefined;
  }

  focusedRow(): GoalPanelRow {
    return this.focus;
  }

  handleInput(data: string): void {
    if (this.busy || this.disposed) return;

    if (this.editingField !== undefined) {
      this.handleEditInput(data);
      return;
    }

    const keys = getKeybindings();
    if (keys.matches(data, 'tui.select.cancel') || matchesKey(data, 'ctrl+c')) {
      this.options.onClose();
      return;
    }

    if (matchesKey(data, 'ctrl+s')) {
      void this.submit();
      return;
    }

    if (matchesKey(data, 'ctrl+r')) {
      this.resetLimits();
      return;
    }

    if (data === 'p' || data === 'P') {
      if (this.canTogglePause() && this.options.onTogglePause) {
        void this.togglePause();
      }
      return;
    }

    if (data === 'x' || data === 'X') {
      if (this.existingGoal && this.options.onClear) {
        void this.clearGoal();
      }
      return;
    }

    if (keys.matches(data, 'tui.select.up') || matchesKey(data, 'shift+tab')) {
      this.moveFocus(-1);
      return;
    }

    if (keys.matches(data, 'tui.select.down') || matchesKey(data, 'tab')) {
      this.moveFocus(1);
      return;
    }

    if (keys.matches(data, 'tui.select.confirm')) {
      if (this.focus === 'objective') {
        this.beginEdit('objective');
        return;
      }
      if (this.focus === 'verifyCommand') {
        this.beginEdit('verifyCommand');
        return;
      }
      if (this.focus === 'action') {
        void this.submit();
      }
      return;
    }

    if (
      this.focus === 'verifyCommand' &&
      (matchesKey(data, 'backspace') || matchesKey(data, 'delete'))
    ) {
      if (this.draft.verifyCommand !== null) {
        this.draft = { ...this.draft, verifyCommand: null };
        this.errorMessage = undefined;
        this.options.requestRender();
      }
      return;
    }

    if (matchesKey(data, 'left')) {
      this.adjustFocused(-1);
      return;
    }

    if (matchesKey(data, 'right')) {
      this.adjustFocused(1);
    }
  }

  dispose(): void {
    this.disposed = true;
  }

  invalidate(): void {}

  render(width: number): string[] {
    return this.renderViewport(width, 28);
  }

  renderViewport(width: number, height: number): string[] {
    const rows = Math.max(0, Math.floor(height));
    if (width <= 0 || rows === 0) return [];

    const footer = this.buildFooter(width);
    const layout = panelLayout(width, rows, footer);
    const contentWidth = layout.contentWidth;
    const isEditingExisting = Boolean(this.existingGoal);
    const presetId = detectGoalPreset(this.draft);
    const meta = isEditingExisting
      ? presetId === 'custom'
        ? 'Edit · Custom'
        : `Edit · ${presetLabel(presetId)}`
      : presetId === 'custom'
        ? 'New · Custom'
        : `New · ${presetLabel(presetId)}`;

    const body: string[] = [];
    body.push(this.renderStatusLine(contentWidth));
    const verificationLine = this.existingGoal
      ? latestVerificationSummary(this.existingGoal.lastVerification)
      : undefined;
    if (verificationLine) {
      body.push(
        truncateToWidth(
          chalk.hex(colors.muted)(verificationLine),
          contentWidth,
          chalk.hex(colors.dim)('…'),
        ),
      );
    }
    if (rows >= 15) body.push('');

    body.push(this.renderPresetRow(contentWidth, presetId));
    body.push(this.renderObjectiveRow(contentWidth));
    body.push(this.renderScaleRow('time', 'Time limit     ', formatGoalTimeLimit(this.draft.timeBudgetSeconds), this.draft.timeBudgetSeconds !== null));
    body.push(this.renderScaleRow('turns', 'Round limit    ', formatGoalTurnLimit(this.draft.turnBudget), this.draft.turnBudget !== null));
    body.push(this.renderScaleRow('tokens', 'Fresh tokens   ', formatGoalTokenLimit(this.draft.tokenBudget), this.draft.tokenBudget !== null));
    body.push(this.renderVerifyCommandRow(contentWidth));
    body.push(
      this.renderScaleRow(
        'verifyTimeout',
        'Verify timeout ',
        formatGoalVerifyTimeout(this.draft.verifyTimeoutSeconds),
        this.draft.verifyTimeoutSeconds !== DEFAULT_GOAL_VERIFY_TIMEOUT_SECONDS,
        this.draft.verifyCommand === null,
      ),
    );
    body.push(
      this.renderScaleRow(
        'verificationMode',
        'LLM verifier   ',
        formatGoalVerificationMode(this.draft.verificationMode),
        this.draft.verificationMode !== null,
      ),
    );

    if (rows >= 14) body.push('');
    body.push(this.renderActionRow(isEditingExisting));

    if (this.errorMessage) {
      const errorLines = wrapTextWithAnsi(
        chalk.hex(colors.error)(this.errorMessage),
        Math.max(1, contentWidth),
      );
      if (rows >= 18) body.push('', ...errorLines);
      else body.push(...errorLines);
    } else if (rows >= 18) {
      const helpText = this.describeFocusedRow(presetId, isEditingExisting);
      const helpLines = wrapTextWithAnsi(
        chalk.hex(colors.muted)(helpText),
        Math.max(1, contentWidth),
      );
      body.push('', ...helpLines);
    }

    const tone =
      this.existingGoal?.status === 'blocked'
        ? 'error'
        : this.existingGoal?.status === 'paused' ||
            this.existingGoal?.status === 'budget_limited' ||
            this.existingGoal?.status === 'usage_limited'
          ? 'warning'
          : 'signal';

    return layout.render(
      {
        title: 'Goal',
        meta,
        body: body.map((line) => truncateToWidth(line, contentWidth, chalk.hex(colors.dim)('…'))),
      },
      tone,
    );
  }

  private buildFooter(width: number): string {
    if (this.busy) return 'Saving Goal…';
    if (this.editingField !== undefined) {
      const fieldName = this.editingField === 'objective' ? 'objective' : 'verify command';
      return width >= 62
        ? `Editing ${fieldName} · ←/→ cursor · Enter confirm · Esc cancel`
        : 'Enter confirm · Esc cancel';
    }
    const shortcuts: string[] = [];
    if (this.canTogglePause() && this.options.onTogglePause) {
      shortcuts.push(this.existingGoal?.status === 'active' ? 'p pause' : 'p resume');
    }
    if (this.existingGoal && this.options.onClear) {
      shortcuts.push('x clear');
    }
    if (width >= 88) {
      return [
        '↑↓ move',
        '←/→ cycle',
        'Enter edit/apply',
        'Ctrl+S save',
        'Ctrl+R reset',
        ...shortcuts,
        'Esc close',
      ].join(' · ');
    }
    if (width >= 60) {
      return ['↑↓/←→', 'Ctrl+S save', 'Ctrl+R reset', ...shortcuts, 'Esc close'].join(' · ');
    }
    return ['↑↓/←→', 'Ctrl+S', 'Esc close'].join(' · ');
  }

  private renderStatusLine(width: number): string {
    const goal = this.existingGoal;
    if (!goal) {
      return truncateToWidth(
        chalk.hex(colors.muted)('No active Goal — configure limits and choose Start Goal'),
        width,
        chalk.hex(colors.dim)('…'),
      );
    }
    const presentation = goalPresentation(goal);
    const metrics = formatGoalPolicyMetrics(goal);
    const line = `${chalk.bold.hex(presentation.color)(`◎ ${presentation.label}`)}${chalk.hex(colors.dim)(' · ')}${chalk.hex(colors.text)(metrics)}`;
    return truncateToWidth(line, width, chalk.hex(colors.dim)('…'));
  }

  private renderPresetRow(width: number, activePreset: TuiGoalPresetId | 'custom'): string {
    const focused = this.focus === 'preset';
    const pointer = focused ? chalk.bold.hex(colors.signal)('›') : ' ';
    const label = (focused ? chalk.bold.hex(colors.signal) : chalk.hex(colors.text))(
      'Preset         ',
    );
    if (width < 76) {
      const labelText = activePreset === 'custom' ? 'Custom' : presetLabel(activePreset);
      const chip = this.renderArrowChip(labelText, focused, activePreset === 'custom');
      return `${pointer} ${label}  ${chip}`;
    }
    const pills = GOAL_PRESETS.map((preset) => {
      const active = activePreset === preset.id;
      if (active) {
        return chalk.bold.hex(focused ? colors.signal : colors.success)(`● ${preset.label}`);
      }
      return chalk.hex(colors.dim)(`○ ${preset.label}`);
    });
    if (activePreset === 'custom') {
      pills.push(chalk.bold.hex(colors.warning)('◆ Custom'));
    }
    return `${pointer} ${label}  ${pills.join('  ')}`;
  }

  private renderObjectiveRow(width: number): string {
    const focused = this.focus === 'objective';
    const editing = this.editingField === 'objective';
    const pointer = focused ? chalk.bold.hex(colors.signal)('›') : ' ';
    const label = (focused ? chalk.bold.hex(colors.signal) : chalk.hex(colors.text))(
      'Objective      ',
    );
    const prefixWidth = 19;
    const valueWidth = Math.max(8, width - prefixWidth);
    if (editing) {
      const input = renderInlineTextInput(this.editBuffer, this.editCursor, valueWidth);
      return `${pointer} ${label}  ${input}`;
    }
    const cleaned = oneLine(this.draft.objective);
    if (!cleaned) {
      const hint = focused ? '(required — press Enter to type)' : '(required)';
      return `${pointer} ${label}  ${chalk.hex(colors.warning)(truncateToWidth(hint, valueWidth, '…'))}`;
    }
    return `${pointer} ${label}  ${chalk.hex(colors.text)(truncateToWidth(cleaned, valueWidth, chalk.hex(colors.dim)('…')))}`;
  }

  private renderVerifyCommandRow(width: number): string {
    const focused = this.focus === 'verifyCommand';
    const editing = this.editingField === 'verifyCommand';
    const pointer = focused ? chalk.bold.hex(colors.signal)('›') : ' ';
    const label = (focused ? chalk.bold.hex(colors.signal) : chalk.hex(colors.text))(
      'Verify command ',
    );
    const prefixWidth = 19;
    const valueWidth = Math.max(8, width - prefixWidth);
    if (editing) {
      const input = renderInlineTextInput(this.editBuffer, this.editCursor, valueWidth);
      return `${pointer} ${label}  ${input}`;
    }
    if (!this.draft.verifyCommand) {
      const text = focused ? 'Off (press Enter to set)' : 'Off';
      return `${pointer} ${label}  ${chalk.hex(colors.dim)(truncateToWidth(text, valueWidth, '…'))}`;
    }
    const suffix = focused && width >= 66 ? chalk.hex(colors.dim)('  [Backspace clears]') : '';
    const cmdWidth = Math.max(4, valueWidth - visibleWidth(suffix));
    const cmd = truncateToWidth(oneLine(this.draft.verifyCommand), cmdWidth, chalk.hex(colors.dim)('…'));
    return `${pointer} ${label}  ${chalk.hex(colors.success)(cmd)}${suffix}`;
  }

  private renderScaleRow(
    row: GoalPanelRow,
    labelText: string,
    valueText: string,
    isActive: boolean,
    dimmed = false,
  ): string {
    const focused = this.focus === row;
    const pointer = focused ? chalk.bold.hex(colors.signal)('›') : ' ';
    const labelColor = dimmed ? colors.dim : focused ? colors.signal : colors.text;
    const label = (focused && !dimmed ? chalk.bold : (text: string) => text)(
      chalk.hex(labelColor)(labelText),
    );
    const chip = this.renderArrowChip(valueText, focused, isActive, dimmed);
    const inactiveHint =
      dimmed && row === 'verifyTimeout'
        ? `  ${chalk.hex(colors.dim)('(inactive until verify command is set)')}`
        : '';
    return `${pointer} ${label}  ${chip}${inactiveHint}`;
  }

  private renderArrowChip(
    valueText: string,
    focused: boolean,
    highlighted: boolean,
    dimmed = false,
  ): string {
    const arrowColor = focused ? colors.signal : colors.dim;
    const valueColor = dimmed
      ? colors.dim
      : focused
        ? colors.signal
        : highlighted
          ? colors.text
          : colors.muted;
    const left = chalk.hex(arrowColor)('‹');
    const right = chalk.hex(arrowColor)('›');
    const val = (focused || highlighted) && !dimmed
      ? chalk.bold.hex(valueColor)(valueText)
      : chalk.hex(valueColor)(valueText);
    return `${left} ${val} ${right}`;
  }

  private renderActionRow(isEditingExisting: boolean): string {
    const focused = this.focus === 'action';
    const pointer = focused ? chalk.bold.hex(colors.signal)('›') : ' ';
    const buttonLabel = isEditingExisting ? 'Apply changes' : 'Start Goal';
    const button = focused
      ? chalk.bold.hex(colors.signal)(`[ ${buttonLabel} ]`)
      : chalk.hex(colors.success)(`[ ${buttonLabel} ]`);
    const hint = focused ? `  ${chalk.hex(colors.dim)('Enter or Ctrl+S')}` : '';
    return `${pointer} ${button}${hint}`;
  }

  private describeFocusedRow(
    presetId: TuiGoalPresetId | 'custom',
    isEditingExisting: boolean,
  ): string {
    switch (this.focus) {
      case 'preset': {
        if (presetId === 'custom') {
          return 'Custom limits selected. Press ←/→ to snap to Quick, Work, Night, Day, Marathon, or Unlimited.';
        }
        const preset = GOAL_PRESETS.find((item) => item.id === presetId);
        return preset?.description ?? '';
      }
      case 'objective':
        return 'Persistent objective the agent pursues across turns until verified complete or stopped. Press Enter to edit inline.';
      case 'time':
        return this.draft.timeBudgetSeconds === null
          ? 'Active wall-clock limit is Unlimited (paused time never counts). Press ←/→ to cap active runtime.'
          : `Stops with Budget limited after ${formatGoalTimeLimit(this.draft.timeBudgetSeconds)} of active Goal time (paused time does not count).`;
      case 'turns':
        return this.draft.turnBudget === null
          ? 'Round limit is Unlimited. Press ←/→ to cap the number of main-agent turns before pausing.'
          : `Stops with Budget limited after ${formatGoalTurnLimit(this.draft.turnBudget)} main-agent turns.`;
      case 'tokens':
        return 'Counts fresh non-cached input + output tokens (1M fresh ≈ 50–100M total with cache). Unlimited removes the token cap.';
      case 'verifyCommand':
        return 'Operator-only shell gate run in the session sandbox on completion claim. The model can see it but cannot modify or bypass it.';
      case 'verifyTimeout':
        return this.draft.verifyCommand === null
          ? 'Set a Verify command above to activate this timeout (defaults to 2m when enabled).'
          : `Maximum runtime (${formatGoalVerifyTimeout(this.draft.verifyTimeoutSeconds)}) before the shell verify command is marked timed out.`;
      case 'verificationMode': {
        const modeNote =
          this.draft.verificationMode === 'subagent'
            ? 'Selected: Subagent — runs a dedicated verifier subagent.'
            : this.draft.verificationMode === 'evaluator'
              ? 'Selected: Evaluator — runs a lightweight evaluator check.'
              : this.draft.verificationMode === 'none'
                ? 'Selected: Off — skips the LLM verifier entirely.'
                : 'Selected: Default — follows runtime route policy.';
        return `Runs after the shell check passes (when both are set). Setting a verify command never disables an enabled LLM verifier unless you choose Off. ${modeNote}`;
      }
      case 'action':
        return isEditingExisting
          ? 'Applies the updated objective, limits, and verification settings to the current Goal.'
          : 'Starts the Goal immediately with these limits and verification settings.';
    }
  }

  private moveFocus(delta: -1 | 1): void {
    const idx = Math.max(0, ROW_ORDER.indexOf(this.focus));
    this.focus = ROW_ORDER[(idx + delta + ROW_ORDER.length) % ROW_ORDER.length] ?? 'preset';
    this.options.requestRender();
  }

  private adjustFocused(delta: -1 | 1): void {
    if (this.focus === 'preset') {
      const current = detectGoalPreset(this.draft);
      let nextPreset;
      if (current === 'custom') {
        nextPreset =
          delta > 0 ? GOAL_PRESETS[0]! : GOAL_PRESETS[GOAL_PRESETS.length - 1]!;
      } else {
        const idx = GOAL_PRESETS.findIndex((item) => item.id === current);
        nextPreset =
          GOAL_PRESETS[(idx + delta + GOAL_PRESETS.length) % GOAL_PRESETS.length] ??
          GOAL_PRESETS[0]!;
      }
      this.draft = {
        ...this.draft,
        timeBudgetSeconds: nextPreset.timeBudgetSeconds,
        turnBudget: nextPreset.turnBudget,
        tokenBudget: nextPreset.tokenBudget,
      };
      this.errorMessage = undefined;
      this.options.requestRender();
      return;
    }

    if (this.focus === 'time') {
      this.draft = {
        ...this.draft,
        timeBudgetSeconds: stepNullableNumberScale(
          GOAL_TIME_SCALE,
          this.draft.timeBudgetSeconds,
          delta,
        ),
      };
      this.errorMessage = undefined;
      this.options.requestRender();
      return;
    }

    if (this.focus === 'turns') {
      this.draft = {
        ...this.draft,
        turnBudget: stepNullableNumberScale(GOAL_TURN_SCALE, this.draft.turnBudget, delta),
      };
      this.errorMessage = undefined;
      this.options.requestRender();
      return;
    }

    if (this.focus === 'tokens') {
      this.draft = {
        ...this.draft,
        tokenBudget: stepNullableNumberScale(GOAL_TOKEN_SCALE, this.draft.tokenBudget, delta),
      };
      this.errorMessage = undefined;
      this.options.requestRender();
      return;
    }

    if (this.focus === 'verifyTimeout') {
      this.draft = {
        ...this.draft,
        verifyTimeoutSeconds: stepTimeoutScale(this.draft.verifyTimeoutSeconds, delta),
      };
      this.errorMessage = undefined;
      this.options.requestRender();
      return;
    }

    if (this.focus === 'verificationMode') {
      this.draft = {
        ...this.draft,
        verificationMode: stepVerificationMode(this.draft.verificationMode, delta),
      };
      this.errorMessage = undefined;
      this.options.requestRender();
    }
  }

  private beginEdit(field: 'objective' | 'verifyCommand'): void {
    this.editingField = field;
    this.editBuffer =
      field === 'objective' ? this.draft.objective : (this.draft.verifyCommand ?? '');
    this.editCursor = this.editBuffer.length;
    this.errorMessage = undefined;
    this.options.requestRender();
  }

  private handleEditInput(data: string): void {
    const keys = getKeybindings();
    if (matchesKey(data, 'ctrl+c')) {
      this.editingField = undefined;
      this.options.onClose();
      return;
    }
    if (keys.matches(data, 'tui.select.cancel') || matchesKey(data, 'escape')) {
      this.editingField = undefined;
      this.options.requestRender();
      return;
    }
    if (keys.matches(data, 'tui.select.confirm') || data === '\r' || data === '\n') {
      const trimmed = this.editBuffer.trim();
      if (this.editingField === 'objective') {
        this.draft = { ...this.draft, objective: trimmed };
      } else if (this.editingField === 'verifyCommand') {
        this.draft = { ...this.draft, verifyCommand: trimmed || null };
      }
      this.editingField = undefined;
      this.errorMessage = undefined;
      this.options.requestRender();
      return;
    }
    if (matchesKey(data, 'left')) {
      this.editCursor = Math.max(0, this.editCursor - 1);
      this.options.requestRender();
      return;
    }
    if (matchesKey(data, 'right')) {
      this.editCursor = Math.min(this.editBuffer.length, this.editCursor + 1);
      this.options.requestRender();
      return;
    }
    if (matchesKey(data, 'home') || matchesKey(data, 'ctrl+a')) {
      this.editCursor = 0;
      this.options.requestRender();
      return;
    }
    if (matchesKey(data, 'end') || matchesKey(data, 'ctrl+e')) {
      this.editCursor = this.editBuffer.length;
      this.options.requestRender();
      return;
    }
    if (matchesKey(data, 'backspace')) {
      if (this.editCursor > 0) {
        this.editBuffer =
          this.editBuffer.slice(0, this.editCursor - 1) + this.editBuffer.slice(this.editCursor);
        this.editCursor -= 1;
        this.options.requestRender();
      }
      return;
    }
    if (matchesKey(data, 'delete')) {
      if (this.editCursor < this.editBuffer.length) {
        this.editBuffer =
          this.editBuffer.slice(0, this.editCursor) + this.editBuffer.slice(this.editCursor + 1);
        this.options.requestRender();
      }
      return;
    }
    if (matchesKey(data, 'ctrl+u')) {
      this.editBuffer = this.editBuffer.slice(this.editCursor);
      this.editCursor = 0;
      this.options.requestRender();
      return;
    }
    if (matchesKey(data, 'ctrl+w')) {
      const before = this.editBuffer.slice(0, this.editCursor).replace(/\s*\S+\s*$/, '');
      this.editBuffer = before + this.editBuffer.slice(this.editCursor);
      this.editCursor = before.length;
      this.options.requestRender();
      return;
    }

    const inserted = extractPrintableText(data);
    if (inserted) {
      this.editBuffer =
        this.editBuffer.slice(0, this.editCursor) + inserted + this.editBuffer.slice(this.editCursor);
      this.editCursor += inserted.length;
      this.options.requestRender();
    }
  }

  private resetLimits(): void {
    this.draft = {
      ...this.draft,
      timeBudgetSeconds: null,
      turnBudget: null,
      tokenBudget: null,
      verifyCommand: null,
      verifyTimeoutSeconds: DEFAULT_GOAL_VERIFY_TIMEOUT_SECONDS,
      verificationMode: null,
    };
    this.errorMessage = undefined;
    this.options.requestRender();
  }

  private canTogglePause(): boolean {
    const status = this.existingGoal?.status;
    return (
      status === 'active' ||
      status === 'paused' ||
      status === 'blocked' ||
      status === 'usage_limited'
    );
  }

  private async submit(): Promise<void> {
    if (!this.draft.objective.trim()) {
      this.errorMessage = this.existingGoal
        ? 'Objective cannot be empty.'
        : 'Enter an objective first (select Objective and press Enter).';
      this.focus = 'objective';
      this.options.requestRender();
      return;
    }
    this.busy = true;
    this.errorMessage = undefined;
    this.options.requestRender();
    try {
      await this.options.onSubmit({
        ...this.draft,
        objective: this.draft.objective.trim(),
        verifyCommand: this.draft.verifyCommand?.trim() || null,
      });
      if (!this.disposed) {
        this.options.onClose();
      }
    } catch (error) {
      this.errorMessage =
        error instanceof Error && error.message.trim()
          ? error.message.trim()
          : 'Unable to save Goal settings.';
    } finally {
      this.busy = false;
      if (!this.disposed) this.options.requestRender();
    }
  }

  private async togglePause(): Promise<void> {
    if (!this.options.onTogglePause) return;
    this.busy = true;
    this.errorMessage = undefined;
    this.options.requestRender();
    try {
      const updated = await this.options.onTogglePause();
      if (updated) {
        this.existingGoal = updated.status === 'complete' ? undefined : updated;
      }
    } catch (error) {
      this.errorMessage =
        error instanceof Error && error.message.trim()
          ? error.message.trim()
          : 'Unable to toggle Goal state.';
    } finally {
      this.busy = false;
      if (!this.disposed) this.options.requestRender();
    }
  }

  private async clearGoal(): Promise<void> {
    if (!this.options.onClear) return;
    this.busy = true;
    this.errorMessage = undefined;
    this.options.requestRender();
    try {
      await this.options.onClear();
      if (!this.disposed) this.options.onClose();
    } catch (error) {
      this.errorMessage =
        error instanceof Error && error.message.trim()
          ? error.message.trim()
          : 'Unable to clear Goal.';
    } finally {
      this.busy = false;
      if (!this.disposed) this.options.requestRender();
    }
  }
}

function presetLabel(id: TuiGoalPresetId): string {
  return GOAL_PRESETS.find((preset) => preset.id === id)?.label ?? id;
}

function oneLine(value: string): string {
  return sanitizeTerminalText(value).replace(/\s+/gu, ' ').trim();
}

function extractPrintableText(data: string): string {
  let cleaned = data;
  if (cleaned.startsWith(BRACKETED_PASTE_START) && cleaned.endsWith(BRACKETED_PASTE_END)) {
    cleaned = cleaned.slice(BRACKETED_PASTE_START.length, -BRACKETED_PASTE_END.length);
  }
  if (cleaned.includes('\x1b')) return '';
  cleaned = cleaned.replace(/[\r\n]+/g, ' ');
  let out = '';
  for (const ch of cleaned) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f) out += ch;
  }
  return out;
}

function renderInlineTextInput(buffer: string, cursor: number, maxWidth: number): string {
  const safeWidth = Math.max(4, maxWidth);
  const clampedCursor = Math.max(0, Math.min(cursor, buffer.length));
  // Reserve 1 cell for the block cursor when at the end of the buffer.
  const windowWidth = Math.max(1, safeWidth - 1);
  let start = 0;
  if (clampedCursor >= windowWidth) {
    start = clampedCursor - windowWidth + 1;
  }
  const visibleSlice = buffer.slice(start, start + windowWidth);
  const relCursor = clampedCursor - start;
  const before = visibleSlice.slice(0, relCursor);
  const atCursor = visibleSlice[relCursor] ?? ' ';
  const after = visibleSlice.slice(relCursor + 1);
  const prefix = start > 0 ? chalk.hex(colors.dim)('‹') : '';
  const suffix = start + windowWidth < buffer.length ? chalk.hex(colors.dim)('›') : '';
  return `${prefix}${chalk.hex(colors.text)(before)}${chalk.inverse(atCursor)}${chalk.hex(colors.text)(after)}${suffix}`;
}
