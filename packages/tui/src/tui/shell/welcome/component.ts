import type { Component } from '../../rendering/component.js';
import { tuiChalk as chalk, tuiColors as colors } from '../../theme/runtime.js';
import { visibleWidth } from '../../rendering/text.js';
import { buildChannelSuffix, MCODE_BASE_VERSION, PI_VENDOR_VERSION } from '../../../application/build-marker.js';
import type { TuiShellState } from '../contracts.js';
import {
  fitLine,
  normalizeWidth,
  renderFrameBottom,
  renderFrameDivider,
  renderFrameHeader,
  renderFrameRow,
} from '../frame.js';
import { resolveTuiLayoutPolicy } from '../layout-policy.js';
import { formatTuiKeybinding, type TuiKeybindingRegistry } from '../keybindings.js';
import {
  MINIMAX_CODE_WELCOME_DESIGN,
  MINIMAX_CODE_WELCOME_PASTE_IMAGE_SHORTCUT,
} from './design.js';
import { renderTuiWelcomeHero } from './hero.js';

export interface TuiWelcomeContent {
  readonly tips?: readonly string[];
  readonly changelogEntries?: readonly string[];
  /** Collapse Tips and What's new once the user has already seen this version. */
  readonly collapsed?: boolean;
}

export class TuiWelcome implements Component {
  constructor(
    private state: TuiShellState,
    private readonly keybindings?: TuiKeybindingRegistry,
    private readonly content: TuiWelcomeContent = {},
  ) {}

  setState(state: TuiShellState): void {
    this.state = state;
  }

  invalidate(): void {}

  render(width: number): string[] {
    return this.renderViewport(width, Number.POSITIVE_INFINITY);
  }

  renderViewport(width: number, height: number): string[] {
    return this.renderFrame(width, height, false);
  }

  /**
   * Static banner above a conversation. In regular mode it becomes native
   * scrollback, so it omits live account and runtime status; the conversation
   * footer shows those through renderPreludeNotice().
   */
  renderPrelude(width: number): string[] {
    return this.renderFrame(width, Number.POSITIVE_INFINITY, true);
  }

  /** Live account notice for the conversation footer; empty when nothing needs action. */
  renderPreludeNotice(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    const message = resolveWelcomeAccountNotice(this.state);
    if (!message || safeWidth === 0) return [];
    return [fitLine(`  ${renderWelcomeAccountNotice(message)}`, safeWidth)];
  }

  private renderFrame(width: number, height: number, staticBanner: boolean): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];
    if (safeWidth < 4) return [fitLine('N', safeWidth)];

    const policy = resolveTuiLayoutPolicy(safeWidth);
    const options = { keybindings: this.keybindings, content: this.content, staticBanner };
    let frame = this.content.collapsed
      ? renderCollapsedWelcome(this.state, safeWidth, staticBanner)
      : policy.welcome === 'compact'
        ? renderCompactWelcome(this.state, safeWidth, options)
        : policy.welcome === 'stacked'
          ? renderStackedWelcome(this.state, safeWidth, options)
          : renderWideWelcome(this.state, safeWidth, options);
    const contentRows = frame.filter((line) => line.length > 0).length;
    if (!this.content.collapsed && contentRows > height && policy.welcome !== 'compact') {
      frame = renderCompactWelcome(this.state, safeWidth, options);
    }
    return fitWelcomeHeight(['', ...frame, ''], height);
  }
}

interface WelcomeRenderOptions {
  readonly keybindings: TuiKeybindingRegistry | undefined;
  readonly content?: TuiWelcomeContent;
  readonly staticBanner: boolean;
}

function fitWelcomeHeight(lines: string[], height: number): string[] {
  if (!Number.isFinite(height)) return lines;
  const maxRows = Math.max(1, Math.floor(height));
  const fitted = [...lines];
  while (fitted.length > maxRows) {
    const blankIndex = fitted.findIndex((line) => line.length === 0);
    if (blankIndex < 0) break;
    fitted.splice(blankIndex, 1);
  }
  return fitted.slice(0, maxRows);
}

function renderCollapsedWelcome(
  state: TuiShellState,
  width: number,
  staticBanner: boolean,
): string[] {
  return [
    ...renderTuiWelcomeHero(width),
    '',
    ...renderWelcomeHeader(state, width, staticBanner),
    ...(staticBanner ? [] : renderWelcomeAccountNoticeRows(state, width)),
    renderFrameBottom(width),
  ];
}

function renderWideWelcome(
  state: TuiShellState,
  width: number,
  { keybindings, content, staticBanner }: WelcomeRenderOptions,
): string[] {
  const tips = resolveWelcomeItems(content?.tips, MINIMAX_CODE_WELCOME_DESIGN.wide.tips, 3);
  const news = resolveWelcomeItems(
    content?.changelogEntries,
    MINIMAX_CODE_WELCOME_DESIGN.wide.news,
    3,
  );
  return [
    ...renderTuiWelcomeHero(width),
    '',
    ...renderWelcomeHeader(state, width, staticBanner),
    ...(staticBanner ? [] : renderWelcomeAccountNoticeRows(state, width)),
    renderFrameRow(renderSectionTitle(MINIMAX_CODE_WELCOME_DESIGN.sectionTitles.tips), width),
    ...tips.map((text) =>
      renderFrameRow(renderWelcomeBullet(resolveWelcomeCopy(text, keybindings)), width),
    ),
    renderFrameDivider(width),
    renderFrameRow(renderSectionTitle(MINIMAX_CODE_WELCOME_DESIGN.sectionTitles.news), width),
    ...news.map((text) =>
      renderFrameRow(renderWelcomeBullet(resolveWelcomeCopy(text, keybindings)), width),
    ),
    renderFrameBottom(width),
  ];
}

function renderStackedWelcome(
  state: TuiShellState,
  width: number,
  { keybindings, content, staticBanner }: WelcomeRenderOptions,
): string[] {
  const tips = resolveWelcomeItems(content?.tips, MINIMAX_CODE_WELCOME_DESIGN.stacked.tips, 2);
  const news = resolveWelcomeItems(
    content?.changelogEntries,
    MINIMAX_CODE_WELCOME_DESIGN.stacked.news,
    3,
  );
  return [
    ...renderTuiWelcomeHero(width),
    '',
    ...renderWelcomeHeader(state, width, staticBanner),
    ...(staticBanner ? [] : renderWelcomeAccountNoticeRows(state, width)),
    renderFrameDivider(width),
    renderFrameRow(renderSectionTitle(MINIMAX_CODE_WELCOME_DESIGN.sectionTitles.tips), width),
    ...tips.map((text) =>
      renderFrameRow(renderWelcomeBullet(resolveWelcomeCopy(text, keybindings)), width),
    ),
    renderFrameRow('', width),
    renderFrameRow(renderSectionTitle(MINIMAX_CODE_WELCOME_DESIGN.sectionTitles.news), width),
    ...news.map((text) =>
      renderFrameRow(renderWelcomeBullet(resolveWelcomeCopy(text, keybindings)), width),
    ),
    renderFrameRow('', width),
    renderFrameBottom(width),
  ];
}

function renderCompactWelcome(
  state: TuiShellState,
  width: number,
  { keybindings, content, staticBanner }: WelcomeRenderOptions,
): string[] {
  const tips = resolveWelcomeItems(content?.tips, MINIMAX_CODE_WELCOME_DESIGN.compact.tips, 2);
  const news = resolveWelcomeItems(
    content?.changelogEntries,
    MINIMAX_CODE_WELCOME_DESIGN.compact.news,
    3,
  );
  return [
    ...renderTuiWelcomeHero(width),
    '',
    ...renderWelcomeHeader(state, width, staticBanner),
    ...(staticBanner ? [] : renderWelcomeAccountNoticeRows(state, width)),
    renderFrameRow(
      renderSectionTitle(width >= 30 ? MINIMAX_CODE_WELCOME_DESIGN.sectionTitles.tips : 'Tips'),
      width,
    ),
    ...tips.map((text) =>
      renderFrameRow(chalk.hex(colors.muted)(resolveWelcomeCopy(text, keybindings)), width),
    ),
    renderFrameRow(renderSectionTitle(MINIMAX_CODE_WELCOME_DESIGN.sectionTitles.news), width),
    ...news.map((text) => renderFrameRow(chalk.hex(colors.muted)(text), width)),
    renderFrameBottom(width),
  ];
}

function renderWelcomeHeader(state: TuiShellState, width: number, staticBanner: boolean): string[] {
  const product = chalk.bold.hex(colors.brand)('Ncode');
  const publisher = chalk.hex(colors.orbit)('by Niwa Labs');
  const version = chalk.hex(colors.muted)(`v${state.version}${buildChannelSuffix()}`);
  const title = width >= 30 ? `${product} ${publisher}` : product;
  const left = `${title} ${version}`;
  const activity = staticBanner ? '' : renderActivity(state);
  const inlineActivity = visibleWidth(left) + visibleWidth(activity) + 8 <= width;
  const header = renderFrameHeader(left, inlineActivity ? activity : '', width);
  const longOrigin = `Independent fork of MiniMax Code (MCode) ${MCODE_BASE_VERSION}`;
  const origin = longOrigin.length <= width - 4 ? longOrigin : `MCode ${MCODE_BASE_VERSION} fork`;
  const engine = `Built with Pi ${PI_VENDOR_VERSION}`;
  const credits = `${origin} · ${engine}`;
  const lines = credits.length <= width - 4 ? [credits] : [origin, engine];
  return [
    header,
    ...(width < 30 ? [renderFrameRow(publisher, width)] : []),
    ...(activity && !inlineActivity ? [renderFrameRow(activity, width)] : []),
    ...lines.map((line) => renderFrameRow(chalk.hex(colors.text)(line), width)),
  ];
}

function resolveWelcomeItems(
  selected: readonly string[] | undefined,
  fallback: readonly string[],
  count: number,
): readonly string[] {
  return selected?.length ? selected.slice(0, count) : fallback;
}

function renderSectionTitle(title: string): string {
  return chalk.bold.hex(colors.brand)(title);
}

function renderWelcomeBullet(text: string): string {
  return `${chalk.bold.hex(colors.orbit)('›')} ${chalk.hex(colors.text)(text)}`;
}

function resolveWelcomeCopy(value: string, keybindings: TuiKeybindingRegistry | undefined): string {
  return value.replaceAll(
    MINIMAX_CODE_WELCOME_PASTE_IMAGE_SHORTCUT,
    formatTuiKeybinding('composer.paste-image', keybindings),
  );
}

function resolveWelcomeAccountNotice(state: TuiShellState): string | undefined {
  return state.accountStatus === 'Sign in with /login'
    ? state.accountStatus
    : state.accountStatus === 'Connected with warnings'
      ? 'Check /provider or /status for details.'
      : state.accountStatus === 'Account unavailable'
        ? 'Check /status for details.'
        : undefined;
}

function renderWelcomeAccountNotice(message: string): string {
  return `${chalk.bold.hex(colors.warning)('○')} ${chalk.bold.hex(colors.warning)(message)}`;
}

function renderWelcomeAccountNoticeRows(state: TuiShellState, width: number): string[] {
  const message = resolveWelcomeAccountNotice(state);
  if (!message) return [];
  return [renderFrameRow(renderWelcomeAccountNotice(message), width)];
}

function renderActivity(state: TuiShellState): string {
  switch (state.daemonConnection) {
    case 'ready':
      return chalk.bold.hex(colors.orbit)('● Ready');
    case 'connecting':
      return chalk.bold.hex(colors.signal)('◌ Connecting to server');
    case 'reconnecting':
      return chalk.bold.hex(colors.signal)('◌ Reconnecting to server');
    case 'disconnected':
    case 'closed':
      return chalk.bold.hex(colors.warning)('○ Server disconnected');
  }
  if (state.accountStatus === 'Sign in with /login') {
    return chalk.bold.hex(colors.warning)('○ Login required');
  }
  if (state.runtimeStatus === 'error') {
    return chalk.bold.hex(colors.error)('× Error');
  }
  if (state.accountStatus === 'Checking account') {
    return chalk.bold.hex(colors.signal)('◌ Checking account');
  }
  if (state.accountStatus === 'Connected with warnings') {
    return chalk.bold.hex(colors.warning)('○ Setup warning');
  }
  if (state.accountStatus === 'Account unavailable') {
    return chalk.bold.hex(colors.warning)('○ Account unavailable');
  }
  if (state.runtimeStatus === 'ready') {
    return chalk.bold.hex(colors.orbit)('● Local runtime ready');
  }
  if (state.runtimeStatus === 'starting') {
    return chalk.bold.hex(colors.signal)('◌ Starting');
  }
  if (state.runtimeStatus === 'offline') {
    return chalk.bold.hex(colors.warning)('○ Offline');
  }
  return chalk.bold.hex(colors.error)('× Error');
}
