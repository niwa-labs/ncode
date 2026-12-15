import type { TaskPresetDefinition } from '@mavis/config';
import { applyBackgroundToLine, getKeybindings } from '../../engine/public.js';
import type { Component } from '../../rendering/component.js';
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from '../../rendering/text.js';
import { sanitizeTerminalText } from '../../rendering/terminal-text.js';
import { tuiChalk as chalk, tuiColors as colors } from '../../theme/runtime.js';
import { formatContextWindow } from '../model/context-window.js';
import {
  questionnaireFrameContentWidth,
  renderQuestionnaireFrame,
} from '../interaction/decision-frame.js';

export type PresetApplyTarget = 'current' | 'new-session';

export interface TuiPresetPickerOptions {
  readonly presets: readonly TaskPresetDefinition[];
  readonly activePresetId?: string;
  /** True when the active session already has user/assistant turns. */
  readonly hasConversationTurns: boolean;
  /** Optional summary of what breaks KV cache if applied to the current session. */
  readonly describeCacheImpact?: (preset: TaskPresetDefinition) => string | undefined;
  /** Pre-open directly into the 2-choice mid-session confirmation step for this preset. */
  readonly initialConfirmPreset?: TaskPresetDefinition;
  readonly minimaxSubscribed: boolean;
  readonly onApply: (preset: TaskPresetDefinition, target: PresetApplyTarget) => void;
  readonly onClose: () => void;
}

const CONFIRM_ACTIONS: readonly {
  readonly target: PresetApplyTarget;
  readonly label: string;
}[] = [
  { target: 'new-session', label: 'Start fresh session with this preset (recommended)' },
  { target: 'current', label: 'Apply to current session (model & advisor only)' },
];

const DETAIL_INDENT = '    ';
/** Below this content width the spec wraps under the label instead of sharing its row. */
const COMPACT_ROW_MIN_WIDTH = 60;

export class TuiPresetPicker implements Component {
  private selectedIndex: number;
  private confirmingPreset: TaskPresetDefinition | undefined;
  private confirmIndex = 0;

  constructor(private readonly options: TuiPresetPickerOptions) {
    const activeIndex = options.activePresetId
      ? options.presets.findIndex((preset) => preset.id === options.activePresetId)
      : -1;
    this.selectedIndex = activeIndex >= 0 ? activeIndex : 0;
    this.confirmingPreset = options.initialConfirmPreset;
  }

  handleInput(data: string): void {
    const keybindings = getKeybindings();
    if (this.confirmingPreset) {
      if (keybindings.matches(data, 'tui.select.up')) {
        this.confirmIndex =
          this.confirmIndex === 0 ? CONFIRM_ACTIONS.length - 1 : this.confirmIndex - 1;
        return;
      }
      if (keybindings.matches(data, 'tui.select.down')) {
        this.confirmIndex = (this.confirmIndex + 1) % CONFIRM_ACTIONS.length;
        return;
      }
      if (keybindings.matches(data, 'tui.select.confirm')) {
        const chosen = CONFIRM_ACTIONS[this.confirmIndex];
        const preset = this.confirmingPreset;
        this.confirmingPreset = undefined;
        if (chosen) this.options.onApply(preset, chosen.target);
        return;
      }
      if (keybindings.matches(data, 'tui.select.cancel')) {
        if (this.options.initialConfirmPreset) {
          this.options.onClose();
        } else {
          this.confirmingPreset = undefined;
          this.confirmIndex = 0;
        }
      }
      return;
    }

    if (keybindings.matches(data, 'tui.select.cancel')) {
      this.options.onClose();
      return;
    }
    const count = this.options.presets.length;
    if (count === 0) return;

    if (keybindings.matches(data, 'tui.select.up')) {
      this.selectedIndex = this.selectedIndex === 0 ? count - 1 : this.selectedIndex - 1;
      return;
    }
    if (keybindings.matches(data, 'tui.select.down')) {
      this.selectedIndex = (this.selectedIndex + 1) % count;
      return;
    }
    if (keybindings.matches(data, 'tui.select.confirm')) {
      const preset = this.options.presets[this.selectedIndex];
      if (!preset) return;
      if (this.options.hasConversationTurns) {
        this.confirmingPreset = preset;
        this.confirmIndex = 0;
        return;
      }
      this.options.onApply(preset, 'current');
    }
  }

  invalidate(): void {}

  render(width: number): string[] {
    const safeWidth = Math.max(0, Math.floor(width));
    if (safeWidth === 0) return [];
    const contentWidth = questionnaireFrameContentWidth(safeWidth);

    if (this.confirmingPreset) {
      return this.renderConfirmFrame(this.confirmingPreset, safeWidth, contentWidth);
    }

    if (this.options.presets.length === 0) {
      return renderQuestionnaireFrame(
        {
          title: 'Task Presets',
          body: [
            chalk.hex(colors.warning)(
              this.options.minimaxSubscribed
                ? 'All presets are disabled in config.yaml.'
                : 'Built-in presets activate with a MiniMax subscription.',
            ),
            '',
            chalk.hex(colors.muted)(
              truncateToWidth(
                'Configure custom presets under "presets:" in config.yaml (mode, model, effort, advisor, ptc).',
                contentWidth,
              ),
            ),
          ],
          footer: 'esc close',
        },
        safeWidth,
        'warning',
      );
    }

    const labelColumnWidth = presetLabelColumnWidth(this.options.presets);
    const compact = contentWidth >= COMPACT_ROW_MIN_WIDTH;
    let focusedSpecTruncated = false;
    const rows = this.options.presets.flatMap((preset, index) => {
      const focused = index === this.selectedIndex;
      const rendered = renderPresetRow(preset, {
        focused,
        active: preset.id === this.options.activePresetId,
        width: contentWidth,
        labelColumnWidth,
        compact,
      });
      if (focused) focusedSpecTruncated = rendered.specTruncated;
      return rendered.lines;
    });
    const focusedPreset = this.options.presets[this.selectedIndex];
    const detail = focusedPreset
      ? renderPresetDetail(focusedPreset, contentWidth, {
          showFullRoute: !compact || focusedSpecTruncated,
        })
      : [];

    return renderQuestionnaireFrame(
      {
        title: 'Task Presets',
        body: [...rows, ...(detail.length > 0 ? ['', ...detail] : [])],
        footer: '↑↓ select · enter apply · esc cancel',
      },
      safeWidth,
      'signal',
    );
  }

  private renderConfirmFrame(
    preset: TaskPresetDefinition,
    safeWidth: number,
    contentWidth: number,
  ): string[] {
    const impact = this.options.describeCacheImpact?.(preset);
    const warningLines = [
      chalk.bold.hex(colors.warning)(
        truncateToWidth(
          '⚠ Applying mid-session resets KV prompt cache on the next turn.',
          contentWidth,
        ),
      ),
      ...(impact
        ? [
            chalk.hex(colors.muted)(
              truncateToWidth(`Changes: ${sanitizeTerminalText(impact)}`, contentWidth),
            ),
          ]
        : []),
    ];
    const background = chalk.bgHex(colors.userMessageBg);
    const actionRows = CONFIRM_ACTIONS.flatMap((action, index) => {
      const focused = index === this.confirmIndex;
      const pointer = focused ? chalk.bold.hex(colors.signal)('› ') : '  ';
      const label = focused
        ? chalk.bold.hex(colors.signal)(action.label)
        : chalk.hex(colors.text)(action.label);
      const detail =
        action.target === 'new-session'
          ? `Full preset: ${formatPresetSpec(preset)} on a clean prefix`
          : `Keeps current chat history; prompt mode (${preset.mode}) & PTC (${preset.ptc ? 'on' : 'off'}) wait for next new session`;
      const primaryLine = `${pointer}${truncateToWidth(label, Math.max(1, contentWidth - 2))}`;
      const detailLine = `    ${chalk.hex(colors.muted)(truncateToWidth(detail, Math.max(1, contentWidth - 4)))}`;
      return focused
        ? [
            applyBackgroundToLine(primaryLine, contentWidth, background),
            applyBackgroundToLine(detailLine, contentWidth, background),
          ]
        : [primaryLine, detailLine];
    });

    return renderQuestionnaireFrame(
      {
        title: `Switch preset → ${sanitizeTerminalText(preset.id)}`,
        meta: sanitizeTerminalText(preset.label),
        body: [...warningLines, '', ...actionRows],
        footer: '↑↓ choose · enter confirm · esc back',
      },
      safeWidth,
      'warning',
    );
  }
}

export function formatPresetSpec(preset: TaskPresetDefinition): string {
  const shortModel = shortModelRef(preset.model);
  const eff = preset.effort ? ` ${preset.effort}` : '';
  const ctx =
    preset.contextLimit !== undefined ? ` (${formatContextWindow(preset.contextLimit)})` : '';
  const adv =
    preset.advisor && preset.advisor !== 'off'
      ? ` + adv ${shortModelRef(preset.advisor)}${preset.advisorEffort ? ` ${preset.advisorEffort}` : ''}`
      : ' solo';
  const ptc = preset.ptc ? 'PTC on' : 'PTC off';
  return `${preset.mode} · ${shortModel}${eff}${ctx}${adv} · ${ptc}`;
}

function shortModelRef(value: string): string {
  return value.includes('/') ? value.split('/').slice(1).join('/') : value;
}

function presetLabelColumnWidth(presets: readonly TaskPresetDefinition[]): number {
  const longest = Math.max(
    0,
    ...presets.map((preset) => visibleWidth(sanitizeTerminalText(preset.label))),
  );
  return Math.min(Math.max(longest, 12), 28);
}

function renderPresetRow(
  preset: TaskPresetDefinition,
  options: {
    focused: boolean;
    active: boolean;
    width: number;
    labelColumnWidth: number;
    compact: boolean;
  },
): { readonly lines: string[]; readonly specTruncated: boolean } {
  const pointerText = options.focused ? '› ' : '  ';
  const pointer = options.focused ? chalk.bold.hex(colors.signal)(pointerText) : pointerText;
  const markerText = options.active ? '● ' : '  ';
  const marker = options.active ? chalk.hex(colors.success)(markerText) : markerText;

  const prefixWidth = pointerText.length + markerText.length;
  const labelBudget = options.compact
    ? options.labelColumnWidth
    : Math.max(1, Math.min(options.labelColumnWidth, options.width - prefixWidth));
  const labelText = truncateToWidth(sanitizeTerminalText(preset.label), labelBudget);
  const styledLabel = options.focused
    ? chalk.bold.hex(colors.signal)(labelText)
    : options.active
      ? chalk.bold.hex(colors.text)(labelText)
      : chalk.hex(colors.text)(labelText);
  const rowSpec = renderPresetRowSpec(preset);
  const background = chalk.bgHex(colors.userMessageBg);
  const paint = (line: string) =>
    options.focused ? applyBackgroundToLine(line, Math.max(0, options.width), background) : line;

  if (!options.compact) {
    const titleLine = `${pointer}${marker}${styledLabel}`;
    const specWidth = Math.max(1, options.width - prefixWidth);
    const specTruncated = visibleWidth(rowSpec) > specWidth;
    const specLine = `${' '.repeat(prefixWidth)}${truncateToWidth(rowSpec, specWidth, '…')}`;
    return { lines: [paint(titleLine), paint(specLine)], specTruncated };
  }

  const labelPadding = ' '.repeat(
    Math.max(0, options.labelColumnWidth - visibleWidth(labelText)),
  );
  const specBudget = Math.max(1, options.width - options.labelColumnWidth - 6);
  const specTruncated = visibleWidth(rowSpec) > specBudget;
  const spec = truncateToWidth(rowSpec, specBudget, '…');
  const line = `${pointer}${marker}${styledLabel}${labelPadding}  ${spec}`;
  return { lines: [paint(line)], specTruncated };
}

/** Compact, colored one-line summary: mode · model + effort · context · advisor · PTC. */
function renderPresetRowSpec(preset: TaskPresetDefinition): string {
  const sep = chalk.hex(colors.dim)(' · ');
  const model = `${shortModelRef(preset.model)}${preset.effort ? ` ${preset.effort}` : ''}`;
  const parts = [
    chalk.hex(colors.orbit)(preset.mode),
    chalk.hex(colors.text)(model),
  ];
  if (preset.contextLimit !== undefined) {
    parts.push(chalk.hex(colors.muted)(formatContextWindow(preset.contextLimit)));
  }
  if (preset.advisor && preset.advisor !== 'off') {
    const advisor = `${shortModelRef(preset.advisor)}${preset.advisorEffort ? ` ${preset.advisorEffort}` : ''}`;
    parts.push(chalk.hex(colors.muted)(`+ advisor ${advisor}`));
  }
  if (preset.ptc) parts.push(chalk.hex(colors.success)('PTC'));
  return parts.join(sep);
}

/** Description and non-redundant metadata (or full route when the row was truncated). */
function renderPresetDetail(
  preset: TaskPresetDefinition,
  width: number,
  options: { readonly showFullRoute: boolean },
): string[] {
  const innerWidth = Math.max(1, width - DETAIL_INDENT.length);
  const lines: string[] = [];
  const description = sanitizeTerminalText(preset.description).trim();
  if (description) {
    for (const line of wrapTextWithAnsi(description, innerWidth)) {
      lines.push(`${DETAIL_INDENT}${chalk.hex(colors.muted)(line)}`);
    }
  }
  const sep = chalk.hex(colors.dim)(' · ');
  const hasAdvisor = Boolean(preset.advisor && preset.advisor !== 'off');
  const idPart = `${chalk.hex(colors.dim)('id')} ${chalk.hex(colors.muted)(sanitizeTerminalText(preset.id))}`;
  let metaParts: string[];
  if (options.showFullRoute) {
    const model = `${shortModelRef(preset.model)}${preset.effort ? ` ${preset.effort}` : ''}`;
    const advisor = hasAdvisor
      ? chalk.hex(colors.text)(
          `${shortModelRef(preset.advisor)}${preset.advisorEffort ? ` ${preset.advisorEffort}` : ''}`,
        )
      : chalk.hex(colors.muted)('off');
    metaParts = [
      `${chalk.hex(colors.dim)('mode')} ${chalk.hex(colors.orbit)(preset.mode)}`,
      `${chalk.hex(colors.dim)('model')} ${chalk.hex(colors.text)(model)}`,
      ...(preset.contextLimit !== undefined
        ? [
            `${chalk.hex(colors.dim)('context')} ${chalk.hex(colors.text)(
              formatContextWindow(preset.contextLimit),
            )}`,
          ]
        : []),
      `${chalk.hex(colors.dim)('advisor')} ${advisor}`,
      `${chalk.hex(colors.dim)('PTC')} ${
        preset.ptc ? chalk.hex(colors.success)('on') : chalk.hex(colors.muted)('off')
      }`,
      idPart,
    ];
  } else {
    metaParts = [
      idPart,
      ...(!hasAdvisor ? [`${chalk.hex(colors.dim)('advisor')} ${chalk.hex(colors.muted)('off')}`] : []),
      ...(!preset.ptc ? [`${chalk.hex(colors.dim)('PTC')} ${chalk.hex(colors.muted)('off')}`] : []),
    ];
  }
  for (const line of wrapTextWithAnsi(metaParts.join(sep), innerWidth)) {
    lines.push(`${DETAIL_INDENT}${line}`);
  }
  return lines;
}
