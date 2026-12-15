import type { TaskModeDefinition } from '@mavis/config';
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

export type ModeApplyTarget = 'current' | 'new-session';

export interface TuiModePickerOptions {
  readonly modes: readonly TaskModeDefinition[];
  readonly activeModeId?: string;
  /** True when the active session already has user/assistant turns. */
  readonly hasConversationTurns: boolean;
  /** Optional summary of what breaks KV cache if applied to the current session. */
  readonly describeCacheImpact?: (mode: TaskModeDefinition) => string | undefined;
  /** Pre-open directly into the 2-choice mid-session confirmation step for this mode. */
  readonly initialConfirmMode?: TaskModeDefinition;
  readonly minimaxSubscribed: boolean;
  readonly onApply: (mode: TaskModeDefinition, target: ModeApplyTarget) => void;
  readonly onClose: () => void;
}

const CONFIRM_ACTIONS: readonly {
  readonly target: ModeApplyTarget;
  readonly label: string;
}[] = [
  { target: 'new-session', label: 'Start fresh session with this mode (recommended)' },
  { target: 'current', label: 'Apply to current session (model & advisor only)' },
];

const ROW_PREFIX_WIDTH = 4; // '› ' (2) + '● ' (2)
const DETAIL_INDENT = '    ';
const COLUMN_GAP = '  ';
const COLUMN_GAP_WIDTH = COLUMN_GAP.length;
/** Minimum content width for the 5-column aligned table before falling back to 2-line rows. */
const TABLE_MIN_WIDTH = 56;

interface ModeTableLayout {
  readonly modeCol: number;
  readonly promptCol: number;
  readonly modelCol: number;
  readonly ctxCol: number;
  readonly extrasCol: number;
}

export class TuiModePicker implements Component {
  private selectedIndex: number;
  private confirmingMode: TaskModeDefinition | undefined;
  private confirmIndex = 0;

  constructor(private readonly options: TuiModePickerOptions) {
    const activeIndex = options.activeModeId
      ? options.modes.findIndex((mode) => mode.id === options.activeModeId)
      : -1;
    this.selectedIndex = activeIndex >= 0 ? activeIndex : 0;
    this.confirmingMode = options.initialConfirmMode;
  }

  handleInput(data: string): void {
    const keybindings = getKeybindings();
    if (this.confirmingMode) {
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
        const mode = this.confirmingMode;
        this.confirmingMode = undefined;
        if (chosen) this.options.onApply(mode, chosen.target);
        return;
      }
      if (keybindings.matches(data, 'tui.select.cancel')) {
        if (this.options.initialConfirmMode) {
          this.options.onClose();
        } else {
          this.confirmingMode = undefined;
          this.confirmIndex = 0;
        }
      }
      return;
    }

    if (keybindings.matches(data, 'tui.select.cancel')) {
      this.options.onClose();
      return;
    }
    const count = this.options.modes.length;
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
      const mode = this.options.modes[this.selectedIndex];
      if (!mode) return;
      if (this.options.hasConversationTurns) {
        this.confirmingMode = mode;
        this.confirmIndex = 0;
        return;
      }
      this.options.onApply(mode, 'current');
    }
  }

  invalidate(): void {}

  render(width: number): string[] {
    const safeWidth = Math.max(0, Math.floor(width));
    if (safeWidth === 0) return [];
    const contentWidth = questionnaireFrameContentWidth(safeWidth);

    if (this.confirmingMode) {
      return this.renderConfirmFrame(this.confirmingMode, safeWidth, contentWidth);
    }

    if (this.options.modes.length === 0) {
      return renderQuestionnaireFrame(
        {
          title: 'Modes',
          body: [
            chalk.hex(colors.warning)(
              this.options.minimaxSubscribed
                ? 'All modes are disabled in config.yaml.'
                : 'Built-in modes activate with a MiniMax subscription.',
            ),
            '',
            chalk.hex(colors.muted)(
              truncateToWidth(
                'Configure custom modes under "modes:" in config.yaml (prompt, model, effort, advisor, ptc).',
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

    const tableLayout = computeTableLayout(this.options.modes, contentWidth);
    let focusedTruncated = false;
    const bodyLines: string[] = [];

    if (tableLayout) {
      bodyLines.push(renderTableHeader(tableLayout, contentWidth));
    }

    for (const [index, mode] of this.options.modes.entries()) {
      const focused = index === this.selectedIndex;
      const active = mode.id === this.options.activeModeId;
      const rendered = tableLayout
        ? renderTableRow(mode, {
            focused,
            active,
            width: contentWidth,
            layout: tableLayout,
          })
        : renderNarrowRow(mode, {
            focused,
            active,
            width: contentWidth,
          });
      if (focused) focusedTruncated = rendered.truncated;
      bodyLines.push(...rendered.lines);
    }

    const focusedMode = this.options.modes[this.selectedIndex];
    const detail = focusedMode
      ? renderModeDetail(focusedMode, contentWidth, {
          showFullRoute: !tableLayout || focusedTruncated,
        })
      : [];

    return renderQuestionnaireFrame(
      {
        title: 'Modes',
        body: [...bodyLines, ...(detail.length > 0 ? ['', ...detail] : [])],
        footer: '↑↓ select · enter apply · esc cancel',
      },
      safeWidth,
      'signal',
    );
  }

  private renderConfirmFrame(
    mode: TaskModeDefinition,
    safeWidth: number,
    contentWidth: number,
  ): string[] {
    const impact = this.options.describeCacheImpact?.(mode);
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
          ? `Full mode: ${formatModeSpec(mode)} on a clean prefix`
          : `Keeps current chat history; prompt tier (${mode.prompt}) & PTC (${mode.ptc ? 'on' : 'off'}) wait for next new session`;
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
        title: `Switch mode → ${sanitizeTerminalText(mode.id)}`,
        meta: sanitizeTerminalText(mode.label),
        body: [...warningLines, '', ...actionRows],
        footer: '↑↓ choose · enter confirm · esc back',
      },
      safeWidth,
      'warning',
    );
  }
}

export function formatModeSpec(mode: TaskModeDefinition): string {
  const shortModel = shortModelRef(mode.model);
  const eff = mode.effort ? ` ${mode.effort}` : '';
  const ctx =
    mode.contextLimit !== undefined ? ` (${formatContextWindow(mode.contextLimit)})` : '';
  const adv =
    mode.advisor && mode.advisor !== 'off'
      ? ` + adv ${shortModelRef(mode.advisor)}${mode.advisorEffort ? ` ${mode.advisorEffort}` : ''}`
      : ' solo';
  const ptc = mode.ptc ? 'PTC on' : 'PTC off';
  return `${mode.prompt} · ${shortModel}${eff}${ctx}${adv} · ${ptc}`;
}

function shortModelRef(value: string): string {
  return value.includes('/') ? value.split('/').slice(1).join('/') : value;
}

function compactAdvisorRef(value: string): string {
  const short = shortModelRef(value);
  return short.startsWith('MiniMax-') && short.length > 'MiniMax-'.length
    ? short.slice('MiniMax-'.length)
    : short;
}

function formatModelCell(mode: TaskModeDefinition): string {
  return sanitizeTerminalText(
    `${shortModelRef(mode.model)}${mode.effort ? ` ${mode.effort}` : ''}`,
  );
}

function formatCtxCell(mode: TaskModeDefinition): string {
  return mode.contextLimit !== undefined ? formatContextWindow(mode.contextLimit) : '—';
}

function formatAdvisorCompact(mode: TaskModeDefinition): string | undefined {
  if (!mode.advisor || mode.advisor === 'off') return undefined;
  return sanitizeTerminalText(
    `+ adv ${compactAdvisorRef(mode.advisor)}${mode.advisorEffort ? ` ${mode.advisorEffort}` : ''}`,
  );
}

function formatExtrasPlain(mode: TaskModeDefinition): string {
  const advisor = formatAdvisorCompact(mode);
  if (advisor && mode.ptc) return `${advisor} · PTC`;
  if (advisor) return advisor;
  if (mode.ptc) return 'PTC';
  return '—';
}

function renderExtrasStyled(mode: TaskModeDefinition): string {
  const advisor = formatAdvisorCompact(mode);
  if (advisor && mode.ptc) {
    return `${chalk.hex(colors.warning)(advisor)}${chalk.hex(colors.dim)(' · ')}${chalk.hex(colors.success)('PTC')}`;
  }
  if (advisor) return chalk.hex(colors.warning)(advisor);
  if (mode.ptc) return chalk.hex(colors.success)('PTC');
  return chalk.dim.hex(colors.muted)('—');
}

function padPlainRight(value: string, targetWidth: number): string {
  return `${value}${' '.repeat(Math.max(0, targetWidth - visibleWidth(value)))}`;
}

function computeTableLayout(
  modes: readonly TaskModeDefinition[],
  contentWidth: number,
): ModeTableLayout | undefined {
  if (contentWidth < TABLE_MIN_WIDTH) return undefined;

  const modeNatural = Math.max(
    visibleWidth('MODE'),
    ...modes.map((mode) => visibleWidth(sanitizeTerminalText(mode.label))),
  );
  const modeCol = Math.min(modeNatural, 18);
  const promptCol = Math.max(
    visibleWidth('PROMPT'),
    ...modes.map((mode) => visibleWidth(mode.prompt)),
  );
  const ctxCol = Math.max(
    visibleWidth('CTX'),
    ...modes.map((mode) => visibleWidth(formatCtxCell(mode))),
  );
  const modelNatural = Math.max(
    visibleWidth('MODEL'),
    ...modes.map((mode) => visibleWidth(formatModelCell(mode))),
  );
  const extrasNatural = Math.max(
    visibleWidth('EXTRAS'),
    ...modes.map((mode) => visibleWidth(formatExtrasPlain(mode))),
  );

  const fixedOverhead = ROW_PREFIX_WIDTH + modeCol + promptCol + ctxCol + 4 * COLUMN_GAP_WIDTH;
  const remaining = contentWidth - fixedOverhead;
  if (remaining < 18) return undefined;

  let modelCol: number;
  let extrasCol: number;
  if (modelNatural + extrasNatural <= remaining) {
    modelCol = modelNatural;
    extrasCol = remaining - modelCol;
  } else {
    extrasCol = Math.min(extrasNatural, Math.max(8, Math.floor(remaining * 0.38)));
    modelCol = Math.max(8, remaining - extrasCol);
  }

  return { modeCol, promptCol, modelCol, ctxCol, extrasCol };
}

function renderTableHeader(layout: ModeTableLayout, contentWidth: number): string {
  const header = [
    padPlainRight('MODE', layout.modeCol),
    padPlainRight('PROMPT', layout.promptCol),
    padPlainRight('MODEL', layout.modelCol),
    padPlainRight('CTX', layout.ctxCol),
    'EXTRAS',
  ].join(COLUMN_GAP);
  return chalk.hex(colors.muted)(truncateToWidth(`${DETAIL_INDENT}${header}`, contentWidth));
}

function renderTableRow(
  mode: TaskModeDefinition,
  options: {
    focused: boolean;
    active: boolean;
    width: number;
    layout: ModeTableLayout;
  },
): { readonly lines: string[]; readonly truncated: boolean } {
  const { layout } = options;
  const pointer = options.focused ? chalk.bold.hex(colors.signal)('› ') : '  ';
  const marker = options.active ? chalk.hex(colors.success)('● ') : '  ';

  const rawLabel = sanitizeTerminalText(mode.label);
  const labelTruncated = visibleWidth(rawLabel) > layout.modeCol;
  const labelText = truncateToWidth(rawLabel, layout.modeCol, '…');
  const labelPad = ' '.repeat(Math.max(0, layout.modeCol - visibleWidth(labelText)));
  const styledLabel = options.focused
    ? chalk.bold.hex(colors.signal)(labelText)
    : options.active
      ? chalk.bold.hex(colors.text)(labelText)
      : chalk.hex(colors.text)(labelText);

  const promptText = truncateToWidth(mode.prompt, layout.promptCol, '…');
  const promptPad = ' '.repeat(Math.max(0, layout.promptCol - visibleWidth(promptText)));
  const styledPrompt = chalk.hex(colors.orbit)(promptText);

  const rawModel = formatModelCell(mode);
  const modelTruncated = visibleWidth(rawModel) > layout.modelCol;
  const modelText = truncateToWidth(rawModel, layout.modelCol, '…');
  const modelPad = ' '.repeat(Math.max(0, layout.modelCol - visibleWidth(modelText)));
  const styledModel = chalk.hex(colors.text)(modelText);

  const rawCtx = formatCtxCell(mode);
  const ctxText = truncateToWidth(rawCtx, layout.ctxCol, '…');
  const ctxPad = ' '.repeat(Math.max(0, layout.ctxCol - visibleWidth(ctxText)));
  const styledCtx = chalk.hex(colors.muted)(ctxText);

  const rawExtras = formatExtrasPlain(mode);
  const extrasTruncated = visibleWidth(rawExtras) > layout.extrasCol;
  const styledExtras = truncateToWidth(renderExtrasStyled(mode), layout.extrasCol, '…');

  const line = [
    `${pointer}${marker}${styledLabel}${labelPad}`,
    `${styledPrompt}${promptPad}`,
    `${styledModel}${modelPad}`,
    `${styledCtx}${ctxPad}`,
    styledExtras,
  ].join(COLUMN_GAP);

  const background = chalk.bgHex(colors.userMessageBg);
  const painted = options.focused
    ? applyBackgroundToLine(line, Math.max(0, options.width), background)
    : line;

  return {
    lines: [painted],
    truncated: labelTruncated || modelTruncated || extrasTruncated,
  };
}

function renderNarrowRow(
  mode: TaskModeDefinition,
  options: {
    focused: boolean;
    active: boolean;
    width: number;
  },
): { readonly lines: string[]; readonly truncated: boolean } {
  const pointer = options.focused ? chalk.bold.hex(colors.signal)('› ') : '  ';
  const marker = options.active ? chalk.hex(colors.success)('● ') : '  ';
  const labelBudget = Math.max(1, options.width - ROW_PREFIX_WIDTH);
  const labelText = truncateToWidth(sanitizeTerminalText(mode.label), labelBudget, '…');
  const styledLabel = options.focused
    ? chalk.bold.hex(colors.signal)(labelText)
    : options.active
      ? chalk.bold.hex(colors.text)(labelText)
      : chalk.hex(colors.text)(labelText);

  const sep = chalk.hex(colors.dim)(' · ');
  const parts = [
    chalk.hex(colors.orbit)(mode.prompt),
    chalk.hex(colors.text)(formatModelCell(mode)),
    ...(mode.contextLimit !== undefined
      ? [chalk.hex(colors.muted)(formatContextWindow(mode.contextLimit))]
      : []),
    ...(formatAdvisorCompact(mode) || mode.ptc ? [renderExtrasStyled(mode)] : []),
  ];
  const spec = parts.join(sep);
  const specBudget = Math.max(1, options.width - ROW_PREFIX_WIDTH);
  const titleLine = `${pointer}${marker}${styledLabel}`;
  const specLine = `${DETAIL_INDENT}${truncateToWidth(spec, specBudget, '…')}`;

  const background = chalk.bgHex(colors.userMessageBg);
  const paint = (line: string) =>
    options.focused ? applyBackgroundToLine(line, Math.max(0, options.width), background) : line;

  return { lines: [paint(titleLine), paint(specLine)], truncated: true };
}

/** Description and non-redundant metadata (or full route when the row was narrow/truncated). */
function renderModeDetail(
  mode: TaskModeDefinition,
  width: number,
  options: { readonly showFullRoute: boolean },
): string[] {
  const innerWidth = Math.max(1, width - DETAIL_INDENT.length);
  const lines: string[] = [];
  const description = sanitizeTerminalText(mode.description).trim();
  if (description) {
    for (const line of wrapTextWithAnsi(description, innerWidth)) {
      lines.push(`${DETAIL_INDENT}${chalk.hex(colors.muted)(line)}`);
    }
  }
  const sep = chalk.hex(colors.dim)(' · ');
  const hasAdvisor = Boolean(mode.advisor && mode.advisor !== 'off');
  const idPart = `${chalk.hex(colors.dim)('id')} ${chalk.hex(colors.muted)(sanitizeTerminalText(mode.id))}`;
  let metaParts: string[];
  if (options.showFullRoute) {
    const model = formatModelCell(mode);
    const advisor = hasAdvisor
      ? chalk.hex(colors.warning)(
          `${shortModelRef(mode.advisor)}${mode.advisorEffort ? ` ${mode.advisorEffort}` : ''}`,
        )
      : chalk.hex(colors.muted)('off');
    metaParts = [
      `${chalk.hex(colors.dim)('prompt')} ${chalk.hex(colors.orbit)(mode.prompt)}`,
      `${chalk.hex(colors.dim)('model')} ${chalk.hex(colors.text)(model)}`,
      ...(mode.contextLimit !== undefined
        ? [
            `${chalk.hex(colors.dim)('context')} ${chalk.hex(colors.text)(
              formatContextWindow(mode.contextLimit),
            )}`,
          ]
        : []),
      `${chalk.hex(colors.dim)('advisor')} ${advisor}`,
      `${chalk.hex(colors.dim)('PTC')} ${
        mode.ptc ? chalk.hex(colors.success)('on') : chalk.hex(colors.muted)('off')
      }`,
      idPart,
    ];
  } else {
    metaParts = [
      idPart,
      ...(!hasAdvisor
        ? [`${chalk.hex(colors.dim)('advisor')} ${chalk.hex(colors.muted)('off')}`]
        : []),
      ...(!mode.ptc ? [`${chalk.hex(colors.dim)('PTC')} ${chalk.hex(colors.muted)('off')}`] : []),
    ];
  }
  for (const line of wrapTextWithAnsi(metaParts.join(sep), innerWidth)) {
    lines.push(`${DETAIL_INDENT}${line}`);
  }
  return lines;
}
