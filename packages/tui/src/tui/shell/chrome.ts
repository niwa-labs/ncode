import type { TuiCustomStatusLineConfig } from '@mavis/config';
import { getRuntimeLocaleLanguage } from '@mavis/shared/runtime-i18n';
import { formatContextWindow } from '../../application/context-window.js';
import type { Component } from '../rendering/component.js';
import { stripAnsi, truncateToWidth, visibleWidth } from '../rendering/text.js';
import {
  formatTuiPermissionMode,
  formatTuiPermissionModeCompact,
  isDangerousTuiPermissionMode,
} from '../../application/permission-mode.js';
import {
  getTuiThemeSnapshot,
  tuiChalk as chalk,
  tuiColors as colors,
} from '../theme/runtime.js';
import { getCapabilities, hyperlink } from '../engine/public.js';
import type {
  TuiContextStructurerSnapshot,
  TuiReviewStatus,
  TuiTokenPlanQuota,
  TuiTokenPlanQuotaWindow,
  TuiWorkspaceGitMetadata,
} from '../../runtime/port.js';
import { sanitizeTerminalText } from '../rendering/terminal-text.js';
import type { TuiShellState } from './contracts.js';
import { fitFirstStatusCandidate, fitLine, normalizeWidth } from './frame.js';
import { formatTuiAgentStatusLine, type TuiAgentStatus } from './status-protocol.js';
import { TUI_STATUS_LINE_DEFAULT_ITEMS, type TuiStatusLineItem } from './status-line-items.js';
import { renderCustomStatusLines } from './custom-status-text.js';

export { type TuiRuntimeStatus, type TuiShellState } from './contracts.js';
export { TuiWelcome } from './welcome/component.js';

type ResolvedStatusLineItem =
  | TuiStatusLineItem
  | 'mode-prompt'
  | 'active-mode'
  | 'context-mode'
  | 'non-master';

export class TuiUpdateNotice implements Component {
  private availableVersion: string | undefined;

  setAvailableVersion(version: string | undefined): void {
    this.availableVersion = version?.trim() || undefined;
  }

  invalidate(): void {}

  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (!this.availableVersion || safeWidth === 0) return [];

    const headline = fitFirstStatusCandidate(
      [
        ` ${chalk.bold.hex(colors.signal)('✦ A new version of NCode is available')} ${chalk.hex(
          colors.text,
        )('— update for the latest improvements')}`,
        ` ${chalk.bold.hex(colors.signal)(`✦ NCode ${this.availableVersion} is available`)}`,
        ` ${chalk.bold.hex(colors.signal)('✦ NCode update available')}`,
      ],
      safeWidth,
    );
    const action = fitFirstStatusCandidate(
      [
        ` ${chalk.hex(colors.muted)("Run '")}${chalk.bold.hex(colors.signal)(
          '/update',
        )}${chalk.hex(colors.muted)(`' to install NCode ${this.availableVersion}`)}`,
        ` ${chalk.hex(colors.muted)('Run ')}${chalk.bold.hex(colors.signal)(
          '/update',
        )}${chalk.hex(colors.muted)(` to install ${this.availableVersion}`)}`,
        ` ${chalk.bold.hex(colors.signal)('/update')}${chalk.hex(colors.muted)(
          ' · review and install',
        )}`,
        ` ${chalk.bold.hex(colors.signal)('/update')}${chalk.hex(colors.muted)(' · install')}`,
      ],
      safeWidth,
    );

    return [fitLine(headline, safeWidth), fitLine(action, safeWidth)];
  }
}

export class TuiStatusLine implements Component {
  constructor(
    private state: TuiShellState,
    private readonly customStatusConfig?: TuiCustomStatusLineConfig,
  ) {}

  setState(state: TuiShellState): void {
    this.state = state;
  }

  invalidate(): void {}

  render(width: number): string[] {
    return this.renderViewport(width, Number.POSITIVE_INFINITY);
  }

  /** Only custom block rows yield to the viewport; the original line keeps its contract. */
  renderViewport(width: number, height: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];

    // W4 (§4.6): the daemon connection exception line renders BEFORE the
    // item machinery and even over a deliberately blanked status line — a
    // connecting/reconnecting/offline daemon is an honest exception state,
    // not a configurable item, and it is plain text (never a spinner).
    const daemonLine = renderDaemonConnection(this.state.daemonConnection);

    const items = resolveStatusLineItems(this.state);
    // A deliberately blanked status line (`tui.statusLine: []`) renders nothing at all — not a
    // pair of empty strings. Returning zero lines lets the frame reclaim the row instead of
    // reserving a blank one. Exception states (daemon connection, non-master window) still render
    // compact lines so they can never be hidden.
    if (items.length === 0) {
      const nonMasterLine = renderNonMasterFallbackLine(this.state, safeWidth);
      return [daemonLine, nonMasterLine].filter((entry): entry is string => entry !== undefined);
    }

    const block = this.customStatusConfig?.display === 'block' && items.includes('custom-command');
    const hasThinkerTelemetry =
      this.state.thinkerEnabled === true ||
      (this.state.thinkerEnabled !== false &&
        (this.state.contextStructurer !== undefined ||
          (this.state.contextStructurerActivity !== undefined &&
            this.state.contextStructurerActivity !== 'idle')));
    const hasTelemetryData = hasStatusTelemetryData(this.state, hasThinkerTelemetry);
    const showTelemetry =
      !items.includes('build-mode') &&
      safeWidth >= 40 &&
      hasTelemetryData &&
      (this.state.statusLineItems === undefined ||
        (items.length >= 4 &&
          (items.includes('context-meter') ||
            items.includes('context-remaining') ||
            items.includes('token-quota'))));

    let baseLines: string[];
    if (showTelemetry && !hasThinkerTelemetry) {
      baseLines = renderTwoRowStatusDashboard(
        this.state,
        items,
        safeWidth,
        block,
        this.customStatusConfig,
      );
    } else {
      const telemetryLines = showTelemetry
        ? renderTelemetryBars(this.state, safeWidth, hasThinkerTelemetry)
        : [];
      const hideInlineTelemetry = telemetryLines.length > 0;
      const segments = items
        .filter((item) => !block || item !== 'custom-command')
        .filter(
          (item) =>
            !hideInlineTelemetry ||
            (item !== 'context-window' &&
              item !== 'context-meter' &&
              item !== 'context-remaining' &&
              item !== 'token-quota'),
        )
        .map((item) => buildStatusSegment(item, this.state, this.customStatusConfig))
        .filter((segment): segment is StatusSegment => segment !== undefined);

      const line = fitStatusSegments(segments, safeWidth);
      const originalLines = stripAnsi(line).trim() ? [line] : [];
      baseLines = [...originalLines, ...telemetryLines];
    }

    const customLines = block
      ? this.renderCustomBlock(safeWidth, height - baseLines.length - 1)
      : [];
    if (baseLines.length === 0 && customLines.length === 0) {
      return daemonLine === undefined ? [] : [daemonLine];
    }
    const lines =
      this.customStatusConfig?.position === 'below'
        ? ['', ...baseLines, ...customLines]
        : ['', ...customLines, ...baseLines];
    return daemonLine === undefined ? lines : [daemonLine, ...lines];
  }

  private renderCustomBlock(width: number, availableRows: number): string[] {
    const configured = this.customStatusConfig?.maxLines;
    const maxLines =
      typeof configured === 'number' && Number.isFinite(configured)
        ? Math.min(5, Math.max(1, Math.floor(configured)))
        : 3;
    const rowLimit = Math.min(maxLines, Math.max(0, Math.floor(availableRows) || 0));
    if (rowLimit === 0) return [];
    return renderCustomStatusLines(
      this.state.customStatusText ?? '',
      width,
      this.customStatusConfig?.colorMode,
    ).slice(0, rowLimit);
  }
}

/**
 * W4 (§4.6): the honest daemon connection label, or `undefined` when the
 * window runs in-process (`MCODE_SERVER_MODE=off`) or the daemon is simply
 * `ready` (no news is no line).
 */
function renderDaemonConnection(
  state: TuiShellState['daemonConnection'],
): string | undefined {
  switch (state) {
    case 'connecting':
      return chalk.hex(colors.muted)('daemon: connecting…');
    case 'reconnecting':
      return chalk.hex(colors.signal)('daemon: reconnecting…');
    case 'disconnected':
      return chalk.hex(colors.signal)('daemon offline');
    case 'closed':
      return chalk.hex(colors.muted)('daemon disconnected');
    default:
      return undefined;
  }
}

/**
 * Resolves which items to render, in order.
 *
 * The machine-readable status protocol is opt-in through configuration: it
 * renders only when `tui.statusLine` names `build-mode` explicitly, so the
 * default line never leaks the marker regardless of how the bundle was built.
 * When configured, `build-mode` owns the line; an empty list renders nothing.
 */
function resolveStatusLineItems(state: TuiShellState): readonly ResolvedStatusLineItem[] {
  const items = state.statusLineItems ?? TUI_STATUS_LINE_DEFAULT_ITEMS;
  if (items.includes('build-mode')) return ['build-mode'];
  const visibleItems: readonly TuiStatusLineItem[] =
    state.statusLineItems !== undefined
      ? // The opt-in meter replaces the percentage at the meter's configured position.
        items.includes('context-meter')
        ? items.filter((item) => item !== 'context-remaining')
        : items
      : items.filter((item) =>
          contextRemainingPercent(state) === undefined
            ? item !== 'context-remaining'
            : item !== 'context-window',
        );
  const resolved: ResolvedStatusLineItem[] = [...visibleItems];
  const hasMode = Boolean(state.activeMode?.trim());
  const hasContextMode = Boolean(resolveShellContextMode(state));
  if (hasMode && hasContextMode) {
    resolved.unshift('mode-prompt');
  } else if (hasContextMode) {
    resolved.unshift('context-mode');
  } else if (hasMode) {
    resolved.unshift('active-mode');
  }
  if (resolved.length > 0 && state.sessionOwnership?.isMaster === false) {
    resolved.unshift('non-master');
  }
  return resolved;
}

/**
 * Maps one item id to its rendered segment.
 *
 * Shrink and drop priorities stay attached to the item rather than to the
 * configured position, so reordering items does not change which segment yields
 * space first on a narrow terminal.
 */
function buildStatusSegment(
  item: ResolvedStatusLineItem,
  state: TuiShellState,
  customStatusConfig?: TuiCustomStatusLineConfig,
): StatusSegment | undefined {
  switch (item) {
    case 'non-master':
      return createStatusSegment(
        nonMasterLabels(state.sessionOwnership).map((label) =>
          chalk.bold.hex(colors.warning)(label),
        ),
        { shrinkPriority: 80, preserveWhenNarrow: true },
      );
    case 'mode-prompt': {
      const mode = sanitizeTerminalText(state.activeMode?.trim() ?? '');
      const promptTier = resolveShellContextMode(state);
      if (!mode || !promptTier) return undefined;
      const tierLabels = contextModeLabels(promptTier);
      const tierFull = tierLabels[0] ?? promptTier;
      const tierCompact = tierLabels[1] ?? tierFull;
      return createStatusSegment(
        [
          `${chalk.bold.hex(colors.accent)(`◈ ${mode}`)}${statusDot()}${chalk.bold.hex(colors.signal)(tierFull)}`,
          `${chalk.bold.hex(colors.accent)(`◈ ${mode}`)}${statusDot()}${chalk.bold.hex(colors.signal)(tierCompact)}`,
          chalk.bold.hex(colors.accent)(`◈ ${mode}`),
          chalk.bold.hex(colors.accent)(mode),
        ],
        { shrinkPriority: 74, preserveWhenNarrow: true },
      );
    }
    case 'active-mode': {
      const mode = sanitizeTerminalText(state.activeMode?.trim() ?? '');
      if (!mode) return undefined;
      return createStatusSegment(
        [`◈ ${mode}`, mode].map((label) => chalk.bold.hex(colors.accent)(label)),
        { shrinkPriority: 74, preserveWhenNarrow: true },
      );
    }
    case 'context-mode': {
      const mode = resolveShellContextMode(state);
      if (!mode) return undefined;
      return createStatusSegment(
        contextModeLabels(mode).map((label) => chalk.bold.hex(colors.signal)(label)),
        { shrinkPriority: 75, preserveWhenNarrow: true },
      );
    }
    case 'build-mode':
      return createStatusSegment([renderBuildMode(state)], {
        shrinkPriority: 70,
        preserveWhenNarrow: true,
      });
    case 'current-dir': {
      const workspace = formatWorkspace(state.workspace, state.homeDir);
      const workspaceVariants = formatWorkspaceVariants(workspace);
      const icon = chalk.hex(colors.accent)('⌂');
      return createStatusSegment(
        [
          `${icon} ${chalk.hex(colors.muted)(workspaceVariants.full)}`,
          `${icon} ${chalk.hex(colors.muted)(workspaceVariants.medium)}`,
          `${icon} ${chalk.hex(colors.muted)(workspaceVariants.compact)}`,
          chalk.hex(colors.muted)(workspaceVariants.base),
        ],
        { shrinkPriority: 10, dropPriority: 30 },
      );
    }
    case 'session-title':
      return createStatusSegment(
        [renderSessionTitle(state), renderSessionTitle(state, 18), renderSessionTitle(state, 10)],
        { shrinkPriority: 15, dropPriority: 60 },
      );
    case 'git-branch':
      return createStatusSegment(
        [
          renderGitContext(state.workspaceGit),
          renderGitContext(state.workspaceGit, 'compact'),
          renderGitContext(state.workspaceGit, 'minimal'),
        ],
        { shrinkPriority: 20, dropPriority: 30 },
      );
    case 'review-link':
      return createStatusSegment(
        [
          renderReviewLink(state.workspaceGit),
          renderReviewLink(state.workspaceGit, 'compact'),
          renderReviewLink(state.workspaceGit, 'minimal'),
        ],
        { shrinkPriority: 25, dropPriority: 35 },
      );
    case 'plan-mode':
      return createStatusSegment([renderPlanMode(state), renderPlanMode(state, true)], {
        shrinkPriority: 55,
        dropPriority: 55,
      });
    case 'approval-mode':
      return createStatusSegment([renderStatusMode(state), renderStatusMode(state, true)], {
        shrinkPriority: 60,
      });
    case 'model-with-reasoning':
      return createStatusSegment(
        [
          renderStatusIdentity(state, 'full'),
          renderStatusIdentity(state, 'compact'),
          renderStatusIdentity(state, 'effort-only'),
          renderStatusIdentity(state, 'minimal'),
        ],
        { shrinkPriority: 30, dropPriority: 65 },
      );
    case 'model':
      return createStatusSegment([renderStatusIdentity(state, 'minimal')], {
        shrinkPriority: 30,
        dropPriority: 20,
      });
    case 'context-window':
      return createStatusSegment([renderContextWindow(state), renderContextWindow(state, true)], {
        shrinkPriority: 35,
        dropPriority: 64,
      });
    case 'subagent':
      return createStatusSegment(
        [renderSubagentIdentity(state), renderSubagentIdentity(state, true)],
        { shrinkPriority: 40, dropPriority: 60 },
      );
    case 'token-quota':
      return createStatusSegment(
        [
          renderTokenPlanAlert(state.tokenPlanQuota, state.tokenPlanQuotaState),
          renderTokenPlanAlert(state.tokenPlanQuota, state.tokenPlanQuotaState, 'compact'),
          renderTokenPlanAlert(state.tokenPlanQuota, state.tokenPlanQuotaState, 'minimal'),
        ],
        { shrinkPriority: 45, dropPriority: 70 },
      );
    case 'cache-read-ratio':
      return createStatusSegment(
        [
          renderCacheReadRatio(state, 'full'),
          renderCacheReadRatio(state, 'compact'),
          renderCacheReadRatio(state, 'minimal'),
        ],
        { shrinkPriority: 48, dropPriority: 10 },
      );
    case 'context-remaining':
    case 'context-meter':
      return createStatusSegment(
        [
          renderContextRemaining(state, 'full', item === 'context-meter'),
          renderContextRemaining(state, 'compact', item === 'context-meter'),
          renderContextRemaining(state, 'minimal', item === 'context-meter'),
        ],
        { shrinkPriority: 50, dropPriority: 80 },
      );
    case 'custom-command':
      return createStatusSegment(
        [
          renderCustomStatus(state, 60, customStatusConfig?.colorMode),
          renderCustomStatus(state, 24, customStatusConfig?.colorMode),
          renderCustomStatus(state, 12, customStatusConfig?.colorMode),
        ],
        { shrinkPriority: 35, dropPriority: 50 },
      );
  }
}

/**
 * Renders the latest custom status command output.
 *
 * Only the first stdout line belongs to inline display. Share color filtering,
 * width handling and style isolation with block display.
 */
function renderCustomStatus(
  state: TuiShellState,
  maxWidth: number,
  colorMode?: TuiCustomStatusLineConfig['colorMode'],
): string {
  const firstLine = (state.customStatusText ?? '').split(/\r?\n/u, 1)[0] ?? '';
  return renderCustomStatusLines(firstLine, maxWidth, colorMode)[0] ?? '';
}

function renderCacheReadRatio(
  state: TuiShellState,
  density: 'full' | 'compact' | 'minimal' = 'full',
): string {
  const ratio = state.sessionCacheReadRatio;
  if (ratio === undefined || !Number.isFinite(ratio)) return '';
  const percent = Math.round(Math.min(1, Math.max(0, ratio)) * 100);
  const label =
    density === 'full'
      ? `Cache ${percent}%`
      : density === 'compact'
        ? `C ${percent}%`
        : `${percent}%`;
  return chalk.hex(colors.muted)(label);
}

function renderBuildMode(state: TuiShellState): string {
  return formatTuiAgentStatusLine({
    seq: state.agentSeq ?? '0',
    status: resolveAgentStatus(state),
    sessionId: state.agentSessionId,
    turnId: state.agentRunId,
    requestId: state.agentRequestId,
    activeAgents: state.agentActiveCount,
    totalAgents: state.agentTotalCount,
    waitingAgents: state.agentWaitingCount,
    backgroundTasks: state.agentBackgroundCount,
  });
}

function resolveAgentStatus(state: TuiShellState): TuiAgentStatus {
  if (state.agentStatus) return state.agentStatus;
  if (state.runtimeStatus === 'error') return 'error';
  return state.busy || state.runtimeStatus === 'starting' ? 'run' : 'ready';
}

interface StatusSegment {
  variants: readonly string[];
  shrinkPriority: number;
  dropPriority?: number;
  preserveWhenNarrow?: boolean;
}

function createStatusSegment(
  variants: readonly string[],
  priorities: Pick<StatusSegment, 'shrinkPriority' | 'dropPriority' | 'preserveWhenNarrow'>,
): StatusSegment | undefined {
  const visibleVariants = variants.filter(Boolean).filter((variant, index, values) => {
    const plain = stripAnsi(variant);
    return values.findIndex((candidate) => stripAnsi(candidate) === plain) === index;
  });
  if (visibleVariants.length === 0) return undefined;
  return { variants: visibleVariants, ...priorities };
}

function selectFittedStatusSegments(segments: readonly StatusSegment[], width: number): string[] {
  const active = segments.map((segment) => ({ segment, variant: 0 }));
  const render = () =>
    joinStatusGroups(active.map(({ segment, variant }) => segment.variants[variant] ?? ''));

  while (visibleWidth(render()) > width) {
    const shrinkable = active
      .filter(({ segment, variant }) => variant + 1 < segment.variants.length)
      .sort((left, right) => left.segment.shrinkPriority - right.segment.shrinkPriority)[0];
    if (shrinkable) {
      shrinkable.variant += 1;
      continue;
    }

    const droppable = active
      .filter(({ segment }) => segment.dropPriority !== undefined)
      .sort(
        (left, right) =>
          (left.segment.dropPriority ?? Number.POSITIVE_INFINITY) -
          (right.segment.dropPriority ?? Number.POSITIVE_INFINITY),
      )[0];
    if (droppable) {
      active.splice(active.indexOf(droppable), 1);
      continue;
    }

    if (!active.some(({ segment }) => segment.preserveWhenNarrow)) break;

    const fallbackDroppable = active
      .slice()
      .reverse()
      .find(({ segment }) => !segment.preserveWhenNarrow);
    if (!fallbackDroppable) break;
    active.splice(active.indexOf(fallbackDroppable), 1);
  }

  return active
    .map(({ segment, variant }) => segment.variants[variant] ?? '')
    .filter(Boolean);
}

function fitStatusSegments(segments: readonly StatusSegment[], width: number): string {
  return fitLine(joinStatusGroups(selectFittedStatusSegments(segments, width)), width);
}

function resolveShellContextMode(
  state: Pick<TuiShellState, 'contextMode' | 'lightweightMode'>,
): Exclude<NonNullable<TuiShellState['contextMode']>, never> | undefined {
  if (state.contextMode) return state.contextMode;
  return state.lightweightMode ? 'lightweight' : undefined;
}

function contextModeLabels(
  mode: NonNullable<TuiShellState['contextMode']>,
  locale = Intl.DateTimeFormat().resolvedOptions().locale,
): string[] {
  const isZh = getRuntimeLocaleLanguage(locale) === 'zh';
  switch (mode) {
    case 'lightweight':
      return isZh ? ['≡ 轻量模式', '≡ 轻量', '轻'] : ['≡ Lightweight', '≡ Light', 'Lite'];
    case 'core':
      return isZh ? ['≡ 核心提示词', '≡ 核心', '核'] : ['≡ core prompt', '≡ core', 'core'];
    case 'mini':
      return isZh ? ['≡ 极简提示词', '≡ 极简', '简'] : ['≡ mini prompt', '≡ mini', 'mini'];
  }
}

function nonMasterLabels(
  ownership: TuiShellState['sessionOwnership'],
  locale = Intl.DateTimeFormat().resolvedOptions().locale,
): string[] {
  const isZh = getRuntimeLocaleLanguage(locale) === 'zh';
  switch (ownership?.pendingDecision) {
    case 'questionnaire':
      return isZh
        ? ['非主窗口 · 其他窗口有待回答问题', '其他窗口待回答', '他窗待定']
        : ['Not master · question in other window', 'Question in other window', 'Other window'];
    case 'permission':
      return isZh
        ? ['非主窗口 · 其他窗口有待确认权限', '其他窗口待确认', '他窗待定']
        : ['Not master · approval in other window', 'Approval in other window', 'Other window'];
    default:
      return isZh
        ? ['非主窗口 · 其他窗口持有会话', '非主窗口', '从窗口']
        : ['Not master · other window owns turns', 'Not master', 'Standby'];
  }
}

function renderNonMasterFallbackLine(state: TuiShellState, width: number): string | undefined {
  if (state.sessionOwnership?.isMaster !== false) return undefined;
  return fitFirstStatusCandidate(
    nonMasterLabels(state.sessionOwnership).map((label) => chalk.bold.hex(colors.warning)(label)),
    width,
  );
}

function renderSessionTitle(state: TuiShellState, maxWidth?: number): string {
  if (state.sessionRole === 'subagent') return '';
  const title = sanitizeTerminalText(state.sessionTitle?.trim() ?? '');
  if (!title || title.toLocaleLowerCase() === 'new session') return '';
  const visible = maxWidth ? truncateToWidth(title, maxWidth, '…') : title;
  return `${chalk.hex(colors.signal)('◇')} ${chalk.hex(colors.muted)(visible)}`;
}

interface EffortVisual {
  readonly icon: string;
  readonly darkColor: string;
  readonly lightColor: string;
  readonly bold?: boolean;
}

/**
 * Effort intensity icons and colors sourced from MiniMax Code Desktop's design palette
 * (`--cyan`, `--green`, `--blue`, `--orange`, `--purple_300`, and `--bg_category_purple` for `max`).
 */
function resolveEffortVisual(effort: string): EffortVisual {
  const normalized = effort.trim().toLowerCase();
  if (normalized === 'off' || normalized === 'none') {
    return { icon: '○', darkColor: colors.dim, lightColor: colors.dim };
  }
  if (normalized === 'minimal' || normalized === 'min') {
    return { icon: '◌', darkColor: '#75dcdf', lightColor: '#008e94' };
  }
  if (normalized === 'low' || normalized === 'light') {
    return { icon: '◔', darkColor: '#4ed082', lightColor: '#009c3d' };
  }
  if (
    normalized === 'medium' ||
    normalized === 'med' ||
    normalized === 'normal' ||
    normalized === 'standard' ||
    normalized === 'default'
  ) {
    return { icon: '◑', darkColor: '#3daeff', lightColor: '#0077d9' };
  }
  if (normalized === 'high') {
    return { icon: '◕', darkColor: '#ffa250', lightColor: '#e67b1c' };
  }
  if (normalized === 'xhigh' || normalized === 'x-high') {
    return { icon: '●', darkColor: '#b887ec', lightColor: '#9a55c2' };
  }
  if (normalized === 'max' || normalized === 'maximum' || normalized === 'ultra') {
    return { icon: '◆', darkColor: '#b06add', lightColor: '#8144a2', bold: true };
  }
  return { icon: '◑', darkColor: '#3daeff', lightColor: '#0077d9' };
}

function styleEffortBadge(label: string, effortKey: string): string {
  const visual = resolveEffortVisual(effortKey);
  const isLight = getTuiThemeSnapshot().appearance === 'light';
  const color = isLight ? visual.lightColor : visual.darkColor;
  const text = `${visual.icon} ${label}`;
  return visual.bold ? chalk.bold.hex(color)(text) : chalk.hex(color)(text);
}

function renderStatusIdentity(
  state: TuiShellState,
  density: 'full' | 'compact' | 'effort-only' | 'minimal',
): string {
  const model = formatStatusContextLabel(state.model ?? 'no model');
  const thinking =
    density === 'minimal' || !state.thinking || state.effort
      ? undefined
      : styleEffortBadge(
          density === 'compact' || density === 'effort-only'
            ? `Think ${state.thinking === 'on' ? 'On' : 'Off'}`
            : `Thinking ${state.thinking === 'on' ? 'On' : 'Off'}`,
          state.thinking === 'on' ? 'medium' : 'off',
        );
  const effort =
    density === 'minimal' || !state.effort
      ? undefined
      : styleEffortBadge(state.effort, state.effort);
  // The advisor yields before effort/thinking so narrow rows still show model + effort.
  const advisor =
    density === 'minimal' || density === 'effort-only' || !state.advisor
      ? undefined
      : chalk.hex(colors.muted)(
          density === 'compact'
            ? `◎ ${sanitizeTerminalText(formatStatusContextLabel(state.advisor)).replace(/^MiniMax-/iu, '')}`
            : `◎ adv ${sanitizeTerminalText(formatStatusContextLabel(state.advisor))}`,
        );
  const detail = [thinking, effort, advisor]
    .filter((part): part is string => Boolean(part))
    .map((part) => `${statusDot()}${part}`)
    .join('');
  return `${chalk.hex(colors.accent)('✦')} ${chalk.hex(colors.accent)(model)}${detail}`;
}

function contextWindowTokens(state: TuiShellState): number | undefined {
  const usageWindow = state.contextUsage?.contextWindowTokens;
  const contextWindow =
    typeof usageWindow === 'number' && Number.isFinite(usageWindow) && usageWindow > 0
      ? usageWindow
      : state.contextWindowTokens;
  if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return undefined;
  }
  return contextWindow;
}

function renderContextWindow(state: TuiShellState, compact = false): string {
  const window = contextWindowTokens(state);
  if (window === undefined) return '';
  return chalk.hex(colors.muted)(`${compact ? 'Ctx' : 'Context'} ${formatContextWindow(window)}`);
}

/**
 * Renders remaining context headroom as a percentage.
 *
 * The window falls back to the model's advertised context window when the
 * snapshot does not carry one, matching how `/context` reports the same budget.
 * Returns an empty string when no usage is known, so the segment is dropped
 * rather than showing a misleading 100%.
 */
function contextRemainingPercent(state: TuiShellState): number | undefined {
  const usage = state.contextUsage;
  if (!usage || !Number.isFinite(usage.usedTokens)) return undefined;
  const contextWindow = contextWindowTokens(state);
  if (contextWindow === undefined) return undefined;
  const used = Math.max(0, Math.min(usage.usedTokens, contextWindow));
  return Math.round(((contextWindow - used) / contextWindow) * 100);
}

/** Both presentations share usage, fallback, thresholds and the minimal label. */
function renderContextRemaining(
  state: TuiShellState,
  density: 'full' | 'compact' | 'minimal' = 'full',
  meter = false,
): string {
  const remaining = contextRemainingPercent(state);
  if (remaining === undefined) return '';
  const color = remaining <= 10 ? colors.error : remaining <= 25 ? colors.warning : colors.muted;
  let gauge = '';
  if (meter && density !== 'minimal') {
    const cells = density === 'full' ? 8 : 6;
    const filled = Math.round((remaining / 100) * cells);
    gauge = `▕${'█'.repeat(filled)}${'░'.repeat(cells - filled)}▏ `;
  }
  const label =
    density === 'full'
      ? `Context ${gauge}${remaining}% left`
      : `Ctx ${gauge}${remaining}%`;
  return chalk.hex(color)(label);
}

function renderSubagentIdentity(state: TuiShellState, compact = false): string {
  if (state.sessionRole !== 'subagent') return '';
  const agent = formatStatusContextLabel(state.sessionAgentName?.trim() || 'sub-agent');
  const label = compact ? `↳ ${agent}` : `↳ Sub: ${agent}`;
  return chalk.hex(colors.muted)(label);
}

function renderGitContext(
  metadata: TuiWorkspaceGitMetadata | undefined,
  density: 'full' | 'compact' | 'minimal' = 'full',
): string {
  if (!metadata?.isGitRepo) return '';
  const ref = metadata.detached ? 'detached' : metadata.branch || 'unborn';
  const label =
    density === 'full' ? ref : stripAnsi(truncateToWidth(ref, density === 'minimal' ? 7 : 12));
  const worktree = metadata.isWorktree ? (density === 'full' ? 'worktree' : 'wt') : undefined;
  return `${chalk.hex(colors.accent)('⎇')} ${chalk.hex(colors.muted)(label)}${
    worktree ? `${statusDot()}${chalk.hex(colors.muted)(worktree)}` : ''
  }`;
}

/**
 * Renders the pull request / merge request the current branch belongs to.
 *
 * Renders nothing when the Runtime knows no review for the branch. The vendor
 * prefix (`#` / `!`) matches each host's own shorthand so the number reads the
 * way it does everywhere else, and its color shows the review's last known
 * status, so a failed pipeline or a conflict stands out without opening it.
 *
 * The whole segment is wrapped in an OSC 8 hyperlink so the review can be
 * opened straight from the status line, but only where the terminal forwards
 * them — `getCapabilities()` already answers that for tmux and screen, which
 * would otherwise show the escape as garbage. Width maths is unaffected either
 * way: `visibleWidth` skips OSC sequences, and `truncateToWidth` closes an open
 * hyperlink when it cuts.
 */
function renderReviewLink(
  metadata: TuiWorkspaceGitMetadata | undefined,
  density: 'full' | 'compact' | 'minimal' = 'full',
): string {
  const review = metadata?.reviewLink;
  if (!metadata?.isGitRepo || !review) return '';
  const isMergeRequest = review.vendor === 'gitlab';
  const number = chalk.hex(reviewStatusColor(review.status))(
    `${isMergeRequest ? '!' : '#'}${review.number}`,
  );
  const rendered =
    density === 'full'
      ? `${chalk.hex(colors.accent)(isMergeRequest ? 'MR' : 'PR')} ${number}`
      : number;
  return getCapabilities().hyperlinks ? hyperlink(rendered, review.url) : rendered;
}

/**
 * Red when the author must act, yellow for review feedback, the accent while
 * CI runs, green once it can merge or has merged, muted for everything else.
 */
function reviewStatusColor(status: TuiReviewStatus | undefined): string {
  switch (status) {
    case 'pipeline_failed':
    case 'conflict':
      return colors.error;
    case 'changes_requested':
    case 'unresolved_discussions':
      return colors.warning;
    case 'pipeline_running':
      return colors.accent;
    case 'ready_to_merge':
    case 'merged':
      return colors.success;
    default:
      return colors.muted;
  }
}

function renderTokenPlanAlert(
  quota: TuiTokenPlanQuota | undefined,
  quotaState: TuiShellState['tokenPlanQuotaState'],
  density: 'full' | 'compact' | 'minimal' = 'full',
): string {
  if (quotaState !== 'available' || !quota) return '';
  const constrained = [
    quotaAlertWindow('5h', '5h', quota.fiveHour),
    quotaAlertWindow('Week', 'W', quota.weekly),
  ].filter((window): window is TokenPlanAlertWindow => window !== undefined);
  if (constrained.length === 0) return '';

  const lowest = Math.min(...constrained.map(({ remaining }) => remaining));
  const color = lowest <= 10 ? colors.error : lowest <= 30 ? colors.warning : colors.success;
  const visible =
    density === 'minimal'
      ? [
          constrained.reduce((lowestWindow, window) =>
            window.remaining < lowestWindow.remaining ? window : lowestWindow,
          ),
        ]
      : constrained;
  const label = visible
    .map(({ label: fullLabel, compactLabel, remaining }) =>
      density === 'full' ? `${fullLabel} ${remaining}%` : `${compactLabel}${remaining}%`,
    )
    .join(density === 'full' ? ' · ' : '/');
  return chalk.hex(color)(label);
}

interface TokenPlanAlertWindow {
  label: string;
  compactLabel: string;
  remaining: number;
}

function quotaAlertWindow(
  label: string,
  compactLabel: string,
  window: TuiTokenPlanQuota['fiveHour'],
): TokenPlanAlertWindow | undefined {
  if (window.unlimited) return undefined;
  if (typeof window.remainingPercent !== 'number' || !Number.isFinite(window.remainingPercent)) {
    return undefined;
  }
  const remaining = Math.round(Math.min(100, Math.max(0, window.remainingPercent)));
  return remaining <= 30 ? { label, compactLabel, remaining } : undefined;
}

function joinStatusGroups(groups: readonly string[]): string {
  return groups.filter(Boolean).join(chalk.hex(colors.dim)(' │ '));
}

function statusDot(): string {
  return chalk.hex(colors.dim)(' · ');
}

const FIVE_HOUR_WINDOW_MS = 5 * 60 * 60 * 1000;
const WEEKLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const COLOR_CTX_BASE = '#a78bfa';
const COLOR_CTX_STRUCTURED = '#2dd4bf';
const COLOR_CTX_PINNED = '#f59e0b';
const COLOR_CTX_TAIL = '#60a5fa';
const COLOR_TRACK = '#464f5e';
const COLOR_PACE_OK = '#4ade80';
const COLOR_PACE_OK_TRACK = '#385447';
const COLOR_PACE_WARN = '#f59e0b';
const COLOR_PACE_WARN_TRACK = '#594832';
const COLOR_PACE_CRIT = '#fb7185';
const COLOR_PACE_CRIT_TRACK = '#5c3942';
const COLOR_PACE_TICK = '#f8fafc';

function renderFilledBarCells(color: string, count: number): string {
  if (count <= 0) return '';
  return chalk.hex(color).bgHex(color)('█'.repeat(count));
}

function renderTrackBarCells(trackColor: string, count: number): string {
  if (count <= 0) return '';
  return chalk.hex(trackColor).bgHex(trackColor)('░'.repeat(count));
}

type BarDensity = 'full' | 'compact' | 'minimal';

function hasStatusTelemetryData(state: TuiShellState, thinkerActive: boolean): boolean {
  const hasWorker =
    state.contextUsage !== undefined &&
    Number.isFinite(state.contextUsage.usedTokens) &&
    contextWindowTokens(state) !== undefined;
  const thinkerBusy =
    thinkerActive &&
    state.contextStructurerActivity !== undefined &&
    state.contextStructurerActivity !== 'idle';
  const hasThinker =
    thinkerActive &&
    ((state.contextStructurer !== undefined &&
      state.contextStructurer.usedTokens !== undefined &&
      Number.isFinite(state.contextStructurer.usedTokens)) ||
      thinkerBusy);
  const quota = state.tokenPlanQuotaState === 'available' ? state.tokenPlanQuota : undefined;
  const hasFiveHour = quota !== undefined && hasQuotaWindowData(quota.fiveHour);
  const hasWeekly = quota !== undefined && hasQuotaWindowData(quota.weekly);
  return hasWorker || hasThinker || hasFiveHour || hasWeekly;
}

const TWO_ROW_BOTTOM_ITEMS: ReadonlySet<ResolvedStatusLineItem> = new Set([
  'model-with-reasoning',
  'model',
  'subagent',
  'cache-read-ratio',
]);

/**
 * Balanced 2-row dual-rail status dashboard (standard non-Thinker sessions):
 *   Row 1: [mode & prompt · workspace · branch · session · permissions]  <->  [5h quota pace bar]
 *   Row 2: [model · effort · advisor · segmented Context meter]          <->  [Wk quota pace bar]
 *
 * Both right-side quota bars share one density so they align column-for-column,
 * while each left rail shrinks gracefully within the exact remaining width.
 */
function renderTwoRowStatusDashboard(
  state: TuiShellState,
  items: readonly ResolvedStatusLineItem[],
  width: number,
  blockCustomCommand: boolean,
  customStatusConfig?: TuiCustomStatusLineConfig,
  nowMs = Date.now(),
): string[] {
  const hasWorker =
    state.contextUsage !== undefined &&
    Number.isFinite(state.contextUsage.usedTokens) &&
    contextWindowTokens(state) !== undefined;
  const hasContextStandby = !hasWorker && contextWindowTokens(state) !== undefined;
  const quota = state.tokenPlanQuotaState === 'available' ? state.tokenPlanQuota : undefined;
  const hasFiveHour = quota !== undefined && hasQuotaWindowData(quota.fiveHour);
  const hasWeekly = quota !== undefined && hasQuotaWindowData(quota.weekly);

  const visibleItems = items
    .filter((item) => !blockCustomCommand || item !== 'custom-command')
    .filter(
      (item) =>
        item !== 'context-window' &&
        item !== 'context-meter' &&
        item !== 'context-remaining' &&
        item !== 'token-quota',
    );

  const row1Segments = visibleItems
    .filter((item) => !TWO_ROW_BOTTOM_ITEMS.has(item))
    .map((item) => buildStatusSegment(item, state, customStatusConfig))
    .filter((segment): segment is StatusSegment => segment !== undefined);

  const row2BaseSegments = visibleItems
    .filter((item) => TWO_ROW_BOTTOM_ITEMS.has(item))
    .map((item) => buildStatusSegment(item, state, customStatusConfig))
    .filter((segment): segment is StatusSegment => segment !== undefined);

  const buildRight1 = (density: BarDensity) =>
    hasFiveHour && quota
      ? renderQuotaPaceBar('5h', quota.fiveHour, FIVE_HOUR_WINDOW_MS, density, nowMs)
      : '';
  const buildRight2 = (density: BarDensity) =>
    hasWeekly && quota
      ? renderQuotaPaceBar('Wk', quota.weekly, WEEKLY_WINDOW_MS, density, nowMs)
      : '';
  const buildContext = (density: BarDensity) => {
    if (hasWorker) return renderWorkerContextBar(state, density, false);
    if (hasContextStandby) return renderWorkerStandbyBar(state, density, false);
    return '';
  };

  // Minimum width needed by Row 2's non-context segments (e.g. minimal model label).
  const minRow2BaseWidth = row2BaseSegments.reduce((sum, seg, idx) => {
    const narrowest = seg.variants[seg.variants.length - 1] ?? '';
    return sum + (idx > 0 ? 3 : 0) + visibleWidth(narrowest);
  }, 0);

  let barDensity: BarDensity = 'minimal';
  for (const candidate of ['full', 'compact', 'minimal'] as const) {
    const r1 = buildRight1(candidate);
    const r2 = buildRight2(candidate);
    const ctx = buildContext(candidate);
    const left1Budget = r1 ? width - visibleWidth(r1) - 2 : width;
    const left2Budget = r2 ? width - visibleWidth(r2) - 2 : width;
    const row1Ok = left1Budget >= (row1Segments.length > 0 ? 24 : 0);
    const minRow2Need =
      minRow2BaseWidth + (ctx ? (minRow2BaseWidth > 0 ? 3 : 0) + visibleWidth(ctx) : 0);
    const row2Ok = left2Budget >= minRow2Need;
    if (row1Ok && row2Ok) {
      barDensity = candidate;
      break;
    }
  }

  const right1 = buildRight1(barDensity);
  const right2 = buildRight2(barDensity);
  const left1Budget = right1 ? Math.max(0, width - visibleWidth(right1) - 2) : width;
  const left2Budget = right2 ? Math.max(0, width - visibleWidth(right2) - 2) : width;

  const parts1 =
    row1Segments.length > 0 ? selectFittedStatusSegments(row1Segments, left1Budget) : [];

  const contextVariants =
    barDensity === 'full'
      ? [buildContext('full'), buildContext('compact'), buildContext('minimal')]
      : barDensity === 'compact'
        ? [buildContext('compact'), buildContext('minimal')]
        : [buildContext('minimal')];
  const ctxSegment = createStatusSegment(contextVariants, {
    shrinkPriority: 28,
    preserveWhenNarrow: true,
  });
  const row2Segments = ctxSegment ? [...row2BaseSegments, ctxSegment] : row2BaseSegments;
  const parts2 =
    row2Segments.length > 0 ? selectFittedStatusSegments(row2Segments, left2Budget) : [];

  if (ctxSegment && parts1.length >= 2 && parts2.length >= 2) {
    alignTwoRowColumnDivider(parts1, parts2, left1Budget, left2Budget);
  }

  const left1Raw = parts1.length > 0 ? fitLine(joinStatusGroups(parts1), left1Budget) : '';
  const left1 = stripAnsi(left1Raw).trim() ? left1Raw.trimEnd() : '';
  const left2Raw = parts2.length > 0 ? fitLine(joinStatusGroups(parts2), left2Budget) : '';
  const left2 = stripAnsi(left2Raw).trim() ? left2Raw.trimEnd() : '';

  const rows: string[] = [];
  const row1 = formatLeftRightAtDensity(width, left1, right1);
  if (row1) rows.push(row1);
  const row2 = formatLeftRightAtDensity(width, left2, right2);
  if (row2) rows.push(row2);
  return rows;
}

const MAX_TWO_ROW_DIVIDER_ALIGN_PAD = 16;

/**
 * Aligns Row 2's vertical `│` divider before the Context meter with the nearest `│` divider
 * on Row 1 whenever a small horizontal pad fits comfortably inside the row's left budget.
 */
function alignTwoRowColumnDivider(
  parts1: string[],
  parts2: string[],
  left1Budget: number,
  left2Budget: number,
): void {
  const row2SepIndex = parts2.length - 1;
  const row2SepCol = separatorColumnBefore(parts2, row2SepIndex);
  const row1Total = visibleWidth(joinStatusGroups(parts1));
  const row2Total = visibleWidth(joinStatusGroups(parts2));
  const row1Slack = Math.max(0, left1Budget - row1Total);
  const row2Slack = Math.max(0, left2Budget - row2Total);

  let best: { readonly row: 1 | 2; readonly partIndex: number; readonly pad: number } | undefined;
  for (let sepIndex = 1; sepIndex < parts1.length; sepIndex += 1) {
    const row1SepCol = separatorColumnBefore(parts1, sepIndex);
    const delta = row2SepCol - row1SepCol;
    if (delta === 0) return;
    const pad = Math.abs(delta);
    if (pad > MAX_TWO_ROW_DIVIDER_ALIGN_PAD) continue;
    if (delta > 0 && pad <= row1Slack) {
      if (!best || pad < best.pad) best = { row: 1, partIndex: sepIndex - 1, pad };
    } else if (delta < 0 && pad <= row2Slack) {
      if (!best || pad < best.pad) best = { row: 2, partIndex: row2SepIndex - 1, pad };
    }
  }
  if (!best) return;
  if (best.row === 1) {
    parts1[best.partIndex] = `${parts1[best.partIndex]}${' '.repeat(best.pad)}`;
  } else {
    parts2[best.partIndex] = `${parts2[best.partIndex]}${' '.repeat(best.pad)}`;
  }
}

function separatorColumnBefore(parts: readonly string[], index: number): number {
  let width = 0;
  for (let i = 0; i < index; i += 1) {
    if (i > 0) width += 3;
    width += visibleWidth(parts[i] ?? '');
  }
  return width;
}

/**
 * Dual-rail telemetry bars below the status line (Thinker 2nd-context mode):
 *   LEFT  = Worker segmented context (Row 1) + Thinker/Companion 2nd context (Row 2)
 *   RIGHT = 5-hour quota with time-pace tick (Row 1) + Weekly quota with time-pace tick (Row 2)
 */
function renderTelemetryBars(
  state: TuiShellState,
  width: number,
  thinkerActive = false,
  nowMs = Date.now(),
): string[] {
  const hasWorker =
    state.contextUsage !== undefined &&
    Number.isFinite(state.contextUsage.usedTokens) &&
    contextWindowTokens(state) !== undefined;
  const thinkerBusy =
    thinkerActive &&
    state.contextStructurerActivity !== undefined &&
    state.contextStructurerActivity !== 'idle';
  const hasThinker =
    thinkerActive &&
    ((state.contextStructurer !== undefined &&
      state.contextStructurer.usedTokens !== undefined &&
      Number.isFinite(state.contextStructurer.usedTokens)) ||
      thinkerBusy);
  const quota = state.tokenPlanQuotaState === 'available' ? state.tokenPlanQuota : undefined;
  const hasFiveHour = quota !== undefined && hasQuotaWindowData(quota.fiveHour);
  const hasWeekly = quota !== undefined && hasQuotaWindowData(quota.weekly);

  if (!hasWorker && !hasThinker && !hasFiveHour && !hasWeekly) return [];

  const buildLeft1 = (density: BarDensity) => {
    if (hasWorker) return renderWorkerContextBar(state, density, thinkerActive);
    if (thinkerActive || contextWindowTokens(state) !== undefined) {
      return renderWorkerStandbyBar(state, density, thinkerActive);
    }
    return '';
  };
  const buildRight1 = (density: BarDensity) =>
    hasFiveHour && quota
      ? renderQuotaPaceBar('5h', quota.fiveHour, FIVE_HOUR_WINDOW_MS, density, nowMs)
      : '';
  const buildLeft2 = (density: BarDensity) => {
    if (!hasThinker) return '';
    return state.contextStructurer &&
      state.contextStructurer.usedTokens !== undefined &&
      Number.isFinite(state.contextStructurer.usedTokens)
      ? renderThinkerContextBar(
          state.contextStructurer,
          state,
          density,
          state.contextStructurerActivity,
        )
      : renderThinkerStandbyBar(state, density, state.contextStructurerActivity);
  };
  const buildRight2 = (density: BarDensity) =>
    hasWeekly && quota
      ? renderQuotaPaceBar('Wk', quota.weekly, WEEKLY_WINDOW_MS, density, nowMs)
      : '';

  const showRow1 = hasWorker || hasFiveHour || hasThinker;
  const showRow2 = hasThinker || hasWeekly;

  // Pick ONE shared density so Row 1 (Worker / 5h) and Row 2 (Thinker / Wk) always align column-for-column.
  const density = pickSharedBarDensity(width, [
    ...(showRow1 ? [{ left: buildLeft1, right: buildRight1 }] : []),
    ...(showRow2 ? [{ left: buildLeft2, right: buildRight2 }] : []),
  ]);

  const rows: string[] = [];
  if (showRow1) {
    const row1 = formatLeftRightAtDensity(width, buildLeft1(density), buildRight1(density));
    if (row1) rows.push(row1);
  }
  if (showRow2) {
    const row2 = formatLeftRightAtDensity(width, buildLeft2(density), buildRight2(density));
    if (row2) rows.push(row2);
  }
  return rows;
}

function pickSharedBarDensity(
  width: number,
  rowBuilders: readonly {
    readonly left: (density: BarDensity) => string;
    readonly right: (density: BarDensity) => string;
  }[],
): BarDensity {
  for (const density of ['full', 'compact', 'minimal'] as const) {
    const allFit = rowBuilders.every(({ left, right }) => {
      const l = left(density);
      const r = right(density);
      if (l && r) return visibleWidth(l) + visibleWidth(r) + 2 <= width;
      return visibleWidth(l || r) <= width;
    });
    if (allFit) return density;
  }
  return 'minimal';
}

function formatLeftRightAtDensity(width: number, left: string, right: string): string {
  if (!left && !right) return '';
  if (!right) return fitLine(left, width);
  if (!left) {
    const rightWidth = visibleWidth(right);
    return rightWidth <= width
      ? `${' '.repeat(Math.max(0, width - rightWidth))}${right}`
      : fitLine(right, width);
  }
  const leftWidth = visibleWidth(left);
  const rightWidth = visibleWidth(right);
  if (leftWidth + rightWidth + 2 <= width) {
    return `${left}${' '.repeat(width - leftWidth - rightWidth)}${right}`;
  }
  return fitLine(`${left}  ${right}`, width);
}

function formatTelemetryModelName(
  rawModel: string | undefined,
  workerDisplayModel?: string,
): string | undefined {
  const normalize = (value: string) =>
    formatStatusContextLabel(value).replace(/^MiniMax-/i, '');
  const candidate = rawModel?.trim();
  if (!candidate) {
    return workerDisplayModel ? normalize(workerDisplayModel) : undefined;
  }
  const short = normalize(candidate);
  if (workerDisplayModel) {
    const workerShort = normalize(workerDisplayModel);
    if (short.toLowerCase().endsWith(workerShort.toLowerCase())) {
      return workerShort;
    }
  }
  return short;
}

function renderModelEffortSuffix(
  modelLabel: string | undefined,
  effort: string | undefined,
  thinking: 'on' | 'off' | undefined,
  density: BarDensity,
): string {
  if (density === 'minimal' || !modelLabel) return '';
  const effortText =
    effort?.trim() || (thinking === 'on' ? 'on' : thinking === 'off' ? 'off' : undefined);
  return `${statusDot()}${chalk.hex(colors.accent)(modelLabel)}${
    effortText ? ` ${chalk.hex(colors.muted)(`(${effortText})`)}` : ''
  }`;
}

function resolveThinkerEffort(
  structurer: TuiContextStructurerSnapshot | undefined,
  state: TuiShellState,
): string {
  return state.thinkerEffort?.trim() || structurer?.effort?.trim() || 'xhigh';
}

function renderWorkerContextBar(
  state: TuiShellState,
  density: BarDensity,
  thinkerActive = false,
): string {
  const usage = state.contextUsage;
  const window = contextWindowTokens(state);
  if (!usage || !Number.isFinite(usage.usedTokens) || window === undefined || window <= 0) {
    return '';
  }
  const used = Math.max(0, usage.usedTokens);
  const pct = Math.min(100, Math.round((used / window) * 100));
  const cells = thinkerActive
    ? density === 'full'
      ? 16
      : density === 'compact'
        ? 10
        : 6
    : density === 'full'
      ? 12
      : density === 'compact'
        ? 8
        : 6;
  const segments = buildWorkerBarSegments(usage, thinkerActive ? state.contextStructurer : undefined);
  const bar = renderSegmentedBar(segments, used, window, cells);
  const prefix = thinkerActive
    ? density === 'full'
      ? chalk.bold.hex(colors.text)('Worker ')
      : density === 'compact'
        ? chalk.bold.hex(colors.text)('W1')
        : chalk.bold.hex(colors.text)('W')
    : density === 'full'
      ? `${chalk.hex(colors.accent)('⛁')} ${chalk.bold.hex(colors.text)('Context')}`
      : density === 'compact'
        ? `${chalk.hex(colors.accent)('⛁')} ${chalk.bold.hex(colors.text)('Ctx')}`
        : chalk.hex(colors.accent)('⛁');
  const pctColor = pct >= 85 ? COLOR_PACE_CRIT : pct >= 70 ? COLOR_PACE_WARN : colors.text;
  const numbers =
    density === 'minimal'
      ? chalk.hex(pctColor)(`${formatCompactTokens(used)}/${formatCompactTokens(window)}`)
      : `${chalk.hex(pctColor)(`${formatCompactTokens(used)}/${formatCompactTokens(window)}`)} ${chalk.hex(colors.dim)(`(${pct}%)`)}`;

  const modelSuffix = thinkerActive
    ? renderModelEffortSuffix(
        formatTelemetryModelName(state.model),
        state.effort,
        state.thinking,
        density,
      )
    : '';
  const modeLabel = state.contextStructurer?.mode === 'tree_fold' ? 'fold' : 'graph';
  const structuredTokens = thinkerActive ? (state.contextStructurer?.structuredTokens ?? 0) : 0;
  const reportedRawTokens =
    (state.contextStructurer?.rawKeptTokens ?? 0) + (state.contextStructurer?.rawTailTokens ?? 0);
  const rawTokens =
    structuredTokens > 0 && used >= structuredTokens
      ? Math.min(reportedRawTokens, Math.max(0, used - structuredTokens))
      : reportedRawTokens;
  const breakdown =
    thinkerActive && density === 'full' && state.contextStructurer && structuredTokens > 0
      ? `${statusDot()}${chalk.hex(COLOR_CTX_STRUCTURED)(`${formatCompactTokens(structuredTokens)} ${modeLabel}`)}${statusDot()}${chalk.hex(COLOR_CTX_TAIL)(`${formatCompactTokens(rawTokens)} raw`)}`
      : '';
  return `${prefix} ${bar} ${numbers}${modelSuffix}${breakdown}`;
}

function renderWorkerStandbyBar(
  state: TuiShellState,
  density: BarDensity,
  thinkerActive = false,
): string {
  const cells = thinkerActive
    ? density === 'full'
      ? 16
      : density === 'compact'
        ? 10
        : 6
    : density === 'full'
      ? 12
      : density === 'compact'
        ? 8
        : 6;
  const bar = renderTrackBarCells(COLOR_TRACK, cells);
  const prefix = thinkerActive
    ? density === 'full'
      ? chalk.bold.hex(colors.muted)('Worker ')
      : density === 'compact'
        ? chalk.bold.hex(colors.muted)('W1')
        : chalk.bold.hex(colors.muted)('W')
    : density === 'full'
      ? `${chalk.hex(colors.muted)('⛁')} ${chalk.bold.hex(colors.muted)('Context')}`
      : density === 'compact'
        ? `${chalk.hex(colors.muted)('⛁')} ${chalk.bold.hex(colors.muted)('Ctx')}`
        : chalk.hex(colors.muted)('⛁');
  const window = contextWindowTokens(state);
  const label =
    window !== undefined
      ? density === 'minimal'
        ? `0/${formatCompactTokens(window)}`
        : `0/${formatCompactTokens(window)} (0%)`
      : 'standby';
  const modelSuffix = thinkerActive
    ? renderModelEffortSuffix(
        formatTelemetryModelName(state.model),
        state.effort,
        state.thinking,
        density,
      )
    : '';
  return `${prefix} ${bar} ${chalk.hex(colors.dim)(label)}${modelSuffix}`;
}

function buildWorkerBarSegments(
  usage: NonNullable<TuiShellState['contextUsage']>,
  structurer: TuiContextStructurerSnapshot | undefined,
): Array<{ readonly tokens: number; readonly color: string }> {
  const components = usage.components ?? [];
  let baseTokens = 0;
  let messageTokens = 0;
  for (const comp of components) {
    if (!Number.isFinite(comp.tokens) || comp.tokens <= 0) continue;
    if (comp.kind === 'MESSAGES') messageTokens += comp.tokens;
    else baseTokens += comp.tokens;
  }
  if (baseTokens === 0 && messageTokens === 0) {
    messageTokens = Math.max(0, usage.usedTokens);
  }
  const out: Array<{ readonly tokens: number; readonly color: string }> = [];
  if (baseTokens > 0) {
    out.push({ tokens: baseTokens, color: COLOR_CTX_BASE });
  }
  const structured = Math.max(0, structurer?.structuredTokens ?? 0);
  const pinned = Math.max(0, structurer?.rawKeptTokens ?? 0);
  const tail = Math.max(0, structurer?.rawTailTokens ?? 0);
  const mixTotal = structured + pinned + tail;
  if (messageTokens > 0 && mixTotal > 0 && structured > 0) {
    const scale = messageTokens / mixTotal;
    const sTok = Math.round(structured * scale);
    const pTok = Math.round(pinned * scale);
    const tTok = Math.max(0, messageTokens - sTok - pTok);
    if (sTok > 0) out.push({ tokens: sTok, color: COLOR_CTX_STRUCTURED });
    if (pTok > 0) out.push({ tokens: pTok, color: COLOR_CTX_PINNED });
    if (tTok > 0) out.push({ tokens: tTok, color: COLOR_CTX_TAIL });
  } else if (messageTokens > 0) {
    out.push({ tokens: messageTokens, color: COLOR_CTX_TAIL });
  }
  return out;
}

function renderSegmentedBar(
  segments: readonly { readonly tokens: number; readonly color: string }[],
  usedTokens: number,
  windowTokens: number,
  cells: number,
): string {
  const usedRatio = Math.min(1, Math.max(0, usedTokens / windowTokens));
  const usedCells = Math.min(cells, usedTokens > 0 ? Math.max(1, Math.round(usedRatio * cells)) : 0);
  const totalSegTokens = segments.reduce((sum, seg) => sum + seg.tokens, 0);
  let filledStr = '';
  if (usedCells > 0 && totalSegTokens > 0) {
    const exact = segments.map((s) => (s.tokens / totalSegTokens) * usedCells);
    const counts = exact.map(Math.floor);
    let rem = usedCells - counts.reduce((a, b) => a + b, 0);
    const order = exact
      .map((val, idx) => ({ idx, frac: val - Math.floor(val) }))
      .sort((a, b) => b.frac - a.frac || a.idx - b.idx);
    for (const item of order) {
      if (rem <= 0) break;
      counts[item.idx] = (counts[item.idx] ?? 0) + 1;
      rem -= 1;
    }
    for (let i = 0; i < segments.length; i += 1) {
      const c = counts[i] ?? 0;
      if (c > 0) filledStr += renderFilledBarCells(segments[i]!.color, c);
    }
  }
  const emptyCells = Math.max(0, cells - usedCells);
  const emptyStr = renderTrackBarCells(COLOR_TRACK, emptyCells);
  return `${filledStr}${emptyStr}`;
}

function formatThinkerActivityBadge(
  activity: TuiShellState['contextStructurerActivity'],
  density: BarDensity,
): string {
  if (!activity || activity === 'idle') return '';
  const label =
    density === 'minimal'
      ? activity === 'planning'
        ? 'plan…'
        : activity === 'updating'
          ? 'upd…'
          : 'str…'
      : activity === 'planning'
        ? 'planning…'
        : activity === 'updating'
          ? 'updating…'
          : 'structuring…';
  return `${chalk.bold.hex(COLOR_CTX_STRUCTURED)('●')} ${chalk.hex(COLOR_CTX_STRUCTURED)(label)}`;
}

function renderThinkerContextBar(
  structurer: TuiContextStructurerSnapshot,
  state: TuiShellState,
  density: BarDensity,
  activity?: TuiShellState['contextStructurerActivity'],
): string {
  const used = Math.max(0, structurer.usedTokens ?? 0);
  const window =
    structurer.contextWindowTokens && structurer.contextWindowTokens > 0
      ? structurer.contextWindowTokens
      : 200_000;
  const pct = Math.min(100, Math.round((used / window) * 100));
  const cells = density === 'full' ? 16 : density === 'compact' ? 10 : 6;
  const usedCells = Math.min(cells, used > 0 ? Math.max(1, Math.round((used / window) * cells)) : 0);
  const fillColor = pct >= 45 ? COLOR_CTX_PINNED : COLOR_CTX_STRUCTURED;
  const bar = `${renderFilledBarCells(fillColor, usedCells)}${renderTrackBarCells(COLOR_TRACK, Math.max(0, cells - usedCells))}`;
  const prefix =
    density === 'full'
      ? chalk.bold.hex(COLOR_CTX_STRUCTURED)('Thinker')
      : density === 'compact'
        ? chalk.bold.hex(COLOR_CTX_STRUCTURED)('M2')
        : chalk.bold.hex(COLOR_CTX_STRUCTURED)('M');
  const numbers =
    density === 'minimal'
      ? chalk.hex(colors.muted)(`${formatCompactTokens(used)}/${formatCompactTokens(window)}`)
      : `${chalk.hex(colors.muted)(`${formatCompactTokens(used)}/${formatCompactTokens(window)}`)} ${chalk.hex(colors.dim)(`(${pct}%)`)}`;
  const modelSuffix = renderModelEffortSuffix(
    formatTelemetryModelName(state.thinkerModel ?? structurer.modelId, state.model),
    resolveThinkerEffort(structurer, state),
    undefined,
    density,
  );
  const badge = formatThinkerActivityBadge(activity, density);
  const extra = badge ? `${statusDot()}${badge}` : '';
  return `${prefix} ${bar} ${numbers}${modelSuffix}${extra}`;
}

function renderThinkerStandbyBar(
  state: TuiShellState,
  density: BarDensity,
  activity?: TuiShellState['contextStructurerActivity'],
): string {
  const cells = density === 'full' ? 16 : density === 'compact' ? 10 : 6;
  const bar = renderTrackBarCells(COLOR_TRACK, cells);
  const badge = formatThinkerActivityBadge(activity, density);
  const isBusy = badge.length > 0;
  const prefix =
    density === 'full'
      ? chalk.hex(isBusy ? COLOR_CTX_STRUCTURED : colors.muted)('Thinker')
      : density === 'compact'
        ? chalk.hex(isBusy ? COLOR_CTX_STRUCTURED : colors.muted)('M2')
        : chalk.hex(isBusy ? COLOR_CTX_STRUCTURED : colors.muted)('M');
  const modelSuffix = renderModelEffortSuffix(
    formatTelemetryModelName(state.thinkerModel ?? state.contextStructurer?.modelId, state.model),
    resolveThinkerEffort(state.contextStructurer, state),
    undefined,
    density,
  );
  const tail = badge || chalk.hex(colors.dim)(density === 'minimal' ? 'idle' : 'standby');
  return `${prefix} ${bar} ${tail}${modelSuffix}`;
}

function hasQuotaWindowData(window: TuiTokenPlanQuotaWindow | undefined): boolean {
  if (!window) return false;
  if (window.unlimited) return true;
  return typeof window.remainingPercent === 'number' && Number.isFinite(window.remainingPercent);
}

function renderQuotaPaceBar(
  label: '5h' | 'Wk',
  window: TuiTokenPlanQuotaWindow,
  windowDurationMs: number,
  density: BarDensity,
  nowMs: number,
): string {
  const tag = chalk.bold.hex(colors.muted)(`${label} `);
  if (window.unlimited) {
    return `${tag}${chalk.hex(COLOR_PACE_OK)('unlimited')}`;
  }
  const rawRem =
    typeof window.remainingPercent === 'number' && Number.isFinite(window.remainingPercent)
      ? Math.min(100, Math.max(0, window.remainingPercent))
      : 100;
  const spentPct = Math.max(0, Math.min(100, 100 - rawRem));
  const remainingMs =
    typeof window.resetAtMs === 'number' && Number.isFinite(window.resetAtMs)
      ? Math.max(0, window.resetAtMs - nowMs)
      : undefined;
  const elapsedPct =
    remainingMs !== undefined && windowDurationMs > 0
      ? Math.min(100, Math.max(0, ((windowDurationMs - Math.min(windowDurationMs, remainingMs)) / windowDurationMs) * 100))
      : undefined;

  const overPace = elapsedPct !== undefined && spentPct > elapsedPct + 1;
  const fillColor =
    rawRem <= 15 ? COLOR_PACE_CRIT : overPace ? COLOR_PACE_WARN : COLOR_PACE_OK;
  const trackColor =
    rawRem <= 15 ? COLOR_PACE_CRIT_TRACK : overPace ? COLOR_PACE_WARN_TRACK : COLOR_PACE_OK_TRACK;

  const cells = density === 'full' ? 12 : density === 'compact' ? 8 : 6;
  const spentCells = Math.min(cells, spentPct > 0 ? Math.max(1, Math.round((spentPct / 100) * cells)) : 0);
  const paceTickIdx =
    elapsedPct !== undefined
      ? Math.min(cells - 1, Math.max(0, Math.round((elapsedPct / 100) * (cells - 1))))
      : -1;

  let barInner = '';
  for (let i = 0; i < cells; i += 1) {
    if (i === paceTickIdx) {
      const tickBg = i < spentCells ? fillColor : trackColor;
      barInner += chalk.bgHex(tickBg).bold.hex(COLOR_PACE_TICK)('┃');
    } else if (i < spentCells) {
      barInner += renderFilledBarCells(fillColor, 1);
    } else {
      barInner += renderTrackBarCells(trackColor, 1);
    }
  }
  const bar = barInner;
  const remRaw = Number.isInteger(rawRem) ? `${rawRem}%` : `${rawRem.toFixed(1)}%`;
  const remPadded = `${remRaw} rem`.padStart(9);
  const resetStr =
    remainingMs !== undefined ? formatQuotaResetDuration(remainingMs, label === 'Wk') : '';
  const resetText =
    density !== 'minimal'
      ? `${statusDot()}${chalk.hex(colors.dim)((resetStr || '--').padEnd(6))}`
      : '';
  const suffix =
    density === 'minimal'
      ? chalk.hex(fillColor)(remRaw.padStart(5))
      : `${chalk.hex(fillColor)(remPadded)}${resetText}`;
  return `${tag}${bar} ${suffix}`;
}

function formatQuotaResetDuration(remainingMs: number, includeDays: boolean): string {
  const totalMinutes = Math.max(0, Math.floor(remainingMs / 60_000));
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (includeDays && days > 0) return `${days}d ${hours}h`;
  if (hours > 0 || days > 0) return `${days * 24 + hours}h ${minutes}m`;
  return `${minutes}m`;
}

function formatCompactTokens(value: number): string {
  const amount = Number.isFinite(value) ? Math.max(0, value) : 0;
  if (amount >= 1_000_000) {
    const m = amount / 1_000_000;
    return `${m >= 100 || Number.isInteger(m) ? m.toFixed(0) : m.toFixed(1)}M`;
  }
  if (amount >= 1_000) {
    const k = amount / 1_000;
    return `${k >= 100 || Number.isInteger(k) ? k.toFixed(0) : k.toFixed(1)}k`;
  }
  return String(Math.floor(amount));
}

function renderPlanMode(state: TuiShellState, compact = false): string {
  if (state.planMode !== 'plan' && !state.planModeTransition) return '';
  const label = state.planMode === 'plan' ? '◈ PLAN' : '◈ DEFAULT';
  const suffix =
    state.planModeTransition === 'next-message'
      ? compact
        ? '…'
        : ' next'
      : state.planModeTransition === 'submitting'
        ? compact
          ? '…'
          : ' submitting'
        : '';
  return chalk.bold.hex(colors.accent)(`${label}${suffix}`);
}

function renderPermissionMode(state: TuiShellState, compact = false): string {
  const label = state.permissionMode
    ? compact
      ? formatTuiPermissionModeCompact(state.permissionMode)
      : formatTuiPermissionMode(state.permissionMode)
    : 'Permissions';
  const suffix = state.permissionModeUpdating ? '…' : '';
  const dangerous = Boolean(state.permissionMode && isDangerousTuiPermissionMode(state.permissionMode));
  const glyph = dangerous ? '▲' : state.permissionMode === 'auto' ? '◉' : '◎';
  const renderedMode = chalk.bold.hex(dangerous ? colors.error : colors.signal)(
    `${glyph} ${label}${suffix}`,
  );
  return renderedMode;
}

function renderStatusMode(state: TuiShellState, compact = false): string {
  return renderPermissionMode(state, compact);
}

function formatWorkspace(workspace: string, homeDir: string | undefined): string {
  if (!homeDir) return workspace;
  if (workspace === homeDir) return '~';
  if (workspace.startsWith(`${homeDir}/`) || workspace.startsWith(`${homeDir}\\`)) {
    return `~${workspace.slice(homeDir.length)}`;
  }
  return workspace;
}

function formatWorkspaceVariants(workspace: string): {
  full: string;
  medium: string;
  compact: string;
  base: string;
} {
  const normalized = workspace.replaceAll('\\', '/').replace(/\/+$/u, '') || workspace;
  const segments = normalized.split('/').filter(Boolean);
  const base = segments.at(-1) || normalized;
  return {
    full: normalized,
    medium: compactWorkspacePath(segments, 3, base),
    compact: compactWorkspacePath(segments, 2, base),
    base,
  };
}

function compactWorkspacePath(
  segments: readonly string[],
  count: number,
  fallback: string,
): string {
  if (segments.length <= count) return segments.join('/') || fallback;
  return `…/${segments.slice(-count).join('/')}`;
}

function formatStatusContextLabel(value: string): string {
  const normalized = value.replaceAll('\\', '/').replace(/\/+$/u, '');
  return normalized.split('/').at(-1) || value;
}
