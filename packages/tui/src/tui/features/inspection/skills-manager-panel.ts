import type { TuiSkillList } from '../../../runtime/port.js';
import { formatTuiActionFailure } from '../../../user-facing-failure.js';
import { Key, matchesKey } from '../../engine/public.js';
import type { Component, Focusable } from '../../rendering/component.js';
import { sanitizeTerminalText } from '../../rendering/terminal-text.js';
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from '../../rendering/text.js';
import { tuiChalk as chalk, tuiColors as colors } from '../../theme/runtime.js';
import { panelLayout } from '../../widgets/panel-frame.js';
import { classifyTuiSkillSource, type TuiSkill } from './product-inspection.js';

type StatusTone = 'success' | 'warning' | 'error' | 'muted';

interface SkillGroup {
  readonly title: string;
  readonly skills: readonly TuiSkill[];
}

interface RenderedBody {
  readonly lines: readonly string[];
  readonly itemLineRanges: readonly { readonly start: number; readonly end: number }[];
}

export interface TuiSkillsManagerPanelOptions {
  readonly result: TuiSkillList;
  readonly filter: string;
  readonly onSetEnabled?: (skill: TuiSkill, enabled: boolean) => Promise<void>;
  readonly onReload: () => Promise<TuiSkillList>;
  readonly onCancel: () => void;
  readonly requestRender: () => void;
  readonly maxRows: () => number;
}

export function isPluginManagedSkill(skill: TuiSkill): boolean {
  return skill.pluginManaged === true || skill.sourceKind === 'plugin';
}

/**
 * Interactive `/skills` manager panel: inspect available/disabled Skills, toggle
 * standalone Skills on/off, reload from runtime, and guard plugin-owned Skills
 * toward `/plugins`.
 */
export class TuiSkillsManagerPanel implements Component, Focusable {
  readonly fullscreenViewport = true;
  readonly capturesViewportInput = true;
  focused = false;
  private result: TuiSkillList;
  private groups: SkillGroup[] = [];
  private orderedSkills: TuiSkill[] = [];
  private selectedIndex = 0;
  private scrollOffset = 0;
  private lastPageStep = 1;
  private inFlight = false;
  private status: { readonly text: string; readonly tone: StatusTone } | undefined;
  private disposed = false;

  constructor(private readonly options: TuiSkillsManagerPanelOptions) {
    this.result = options.result;
    this.rebuildRows();
  }

  dispose(): void {
    this.disposed = true;
  }

  invalidate(): void {}

  handleInput(data: string): void {
    if (this.disposed) return;
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl('c'))) {
      this.options.onCancel();
      return;
    }
    if (this.inFlight) return;

    if (matchesKey(data, Key.up) || data === 'k') {
      this.move(-1);
      return;
    }
    if (matchesKey(data, Key.down) || data === 'j') {
      this.move(1);
      return;
    }
    if (matchesKey(data, Key.pageUp)) {
      this.move(-this.lastPageStep);
      return;
    }
    if (matchesKey(data, Key.pageDown)) {
      this.move(this.lastPageStep);
      return;
    }
    if (matchesKey(data, Key.space) || matchesKey(data, Key.enter)) {
      void this.toggleSelected();
      return;
    }
    if (matchesKey(data, Key.ctrl('r'))) {
      void this.reload();
    }
  }

  render(width: number): string[] {
    return this.renderViewport(width, resolveMaxRows(this.options.maxRows));
  }

  renderViewport(width: number, height?: number): string[] {
    const footer = this.options.onSetEnabled
      ? width < 56
        ? '↑↓/jk select · Space/Enter toggle · Ctrl+R reload · Esc close'
        : '↑↓/jk select · PgUp/PgDn scroll · Space/Enter toggle · Ctrl+R reload · Esc close'
      : '↑↓/jk select · PgUp/PgDn scroll · Ctrl+R reload · Esc close';
    const layout = panelLayout(width, height, footer);
    const body = this.renderBody(layout.contentWidth);
    const rows = Math.max(1, layout.bodyHeight);
    this.lastPageStep = Math.max(1, Math.floor(rows / 3));

    const range = body.itemLineRanges[this.selectedIndex];
    if (range) {
      if (range.start < this.scrollOffset) {
        this.scrollOffset = range.start;
      } else if (range.end > this.scrollOffset + rows) {
        this.scrollOffset = Math.max(0, range.end - rows);
      }
    }
    const maxScroll = Math.max(0, body.lines.length - rows);
    this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScroll));

    const total = this.orderedSkills.length;
    const enabledCount = this.orderedSkills.filter((skill) => skill.enabled !== false).length;
    const meta =
      total > 0
        ? chalk.bold.hex(colors.accent)(
            `${enabledCount}/${total}${this.result.hasMore ? '+' : ''} ENABLED`,
          )
        : chalk.hex(colors.muted)('0 FOUND');

    return layout.render({
      title: 'Skills',
      meta,
      body: body.lines.slice(this.scrollOffset, this.scrollOffset + rows),
    });
  }

  private rebuildRows(preserveKey?: string): void {
    const skills = this.result.skills ?? [];
    const groups: SkillGroup[] = [
      {
        title: 'Built-in',
        skills: skills.filter((skill) => classifyTuiSkillSource(skill) === 'builtin'),
      },
      {
        title: 'User',
        skills: skills.filter((skill) => classifyTuiSkillSource(skill) === 'user'),
      },
      {
        title: 'Other',
        skills: skills.filter((skill) => classifyTuiSkillSource(skill) === 'other'),
      },
    ].filter((group) => group.skills.length > 0);
    this.groups = groups;
    this.orderedSkills = groups.flatMap((group) => group.skills);

    if (this.orderedSkills.length === 0) {
      this.selectedIndex = 0;
      this.scrollOffset = 0;
      return;
    }
    if (preserveKey) {
      const preserved = this.orderedSkills.findIndex((skill) => skillIdentityKey(skill) === preserveKey);
      if (preserved >= 0) {
        this.selectedIndex = preserved;
        return;
      }
    }
    this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, this.orderedSkills.length - 1));
  }

  private move(delta: number): void {
    const count = this.orderedSkills.length;
    if (count === 0) return;
    this.selectedIndex = Math.max(0, Math.min(count - 1, this.selectedIndex + delta));
    this.status = undefined;
    this.options.requestRender();
  }

  private async toggleSelected(): Promise<void> {
    const skill = this.orderedSkills[this.selectedIndex];
    if (!skill) return;
    const label = sanitizeTerminalText(skill.displayName ?? skill.name).trim() || skill.name;
    if (isPluginManagedSkill(skill)) {
      this.status = {
        text: `${label} is managed by a plugin. Open /plugins to enable or disable its plugin.`,
        tone: 'warning',
      };
      this.options.requestRender();
      return;
    }
    if (!this.options.onSetEnabled) {
      this.status = {
        text: 'This Runtime does not support toggling Skills.',
        tone: 'warning',
      };
      this.options.requestRender();
      return;
    }

    const nextEnabled = skill.enabled === false;
    const key = skillIdentityKey(skill);
    this.inFlight = true;
    this.status = {
      text: `${nextEnabled ? 'Enabling' : 'Disabling'} ${label}…`,
      tone: 'muted',
    };
    this.options.requestRender();

    try {
      await this.options.onSetEnabled(skill, nextEnabled);
      if (this.disposed) return;
      try {
        this.result = await this.options.onReload();
      } catch {
        this.result = {
          ...this.result,
          skills: (this.result.skills ?? []).map((candidate) =>
            skillIdentityKey(candidate) === key ? { ...candidate, enabled: nextEnabled } : candidate,
          ),
        };
      }
      if (this.disposed) return;
      this.rebuildRows(key);
      this.status = {
        text: `${label}: ${nextEnabled ? 'enabled' : 'disabled'}`,
        tone: 'success',
      };
    } catch (error) {
      if (this.disposed) return;
      this.status = {
        text: formatTuiActionFailure(error, {
          summary: `Couldn't update ${label}.`,
          nextStep: 'Press Ctrl+R to reload or retry.',
        }),
        tone: 'error',
      };
    } finally {
      if (!this.disposed) {
        this.inFlight = false;
        this.options.requestRender();
      }
    }
  }

  private async reload(): Promise<void> {
    const current = this.orderedSkills[this.selectedIndex];
    const preserveKey = current ? skillIdentityKey(current) : undefined;
    this.inFlight = true;
    this.status = { text: 'Reloading skills…', tone: 'muted' };
    this.options.requestRender();
    try {
      this.result = await this.options.onReload();
      if (this.disposed) return;
      this.rebuildRows(preserveKey);
      this.status = { text: 'Skills reloaded.', tone: 'muted' };
    } catch (error) {
      if (this.disposed) return;
      this.status = {
        text: formatTuiActionFailure(error, {
          summary: "Couldn't reload skills.",
          nextStep: 'Retry with Ctrl+R.',
        }),
        tone: 'error',
      };
    } finally {
      if (!this.disposed) {
        this.inFlight = false;
        this.options.requestRender();
      }
    }
  }

  private renderBody(width: number): RenderedBody {
    const safeWidth = Math.max(1, width);
    const lines: string[] = [];
    const itemLineRanges: { readonly start: number; readonly end: number }[] = [];

    const normalizedFilter = this.options.filter.trim();
    const subtitleParts = [
      normalizedFilter
        ? `Matching “${sanitizeTerminalText(normalizedFilter)}”`
        : 'Manage Skills for the current Agent',
      this.result.hasMore ? 'More results exist' : undefined,
    ].filter((part): part is string => Boolean(part));
    if (subtitleParts.length > 0) {
      lines.push(
        ...wrapTextWithAnsi(chalk.hex(colors.muted)(subtitleParts.join(' · ')), safeWidth),
      );
    }

    if (this.status) {
      lines.push('');
      const painted = paintStatus(this.status.text, this.status.tone);
      lines.push(...wrapTextWithAnsi(painted, safeWidth));
    }

    if (this.groups.length === 0) {
      lines.push('');
      lines.push(chalk.bold.hex(colors.text)('No matches'));
      const emptyDetail = normalizedFilter
        ? 'Close this panel and try a broader /skills filter.'
        : 'The current Agent has no visible Skills.';
      lines.push(...wrapTextWithAnsi(chalk.hex(colors.muted)(emptyDetail), safeWidth));
      return { lines, itemLineRanges };
    }

    let flatIndex = 0;
    for (const group of this.groups) {
      lines.push('');
      lines.push(
        truncateToWidth(
          chalk.bold.hex(colors.accent)(`${group.title} · ${group.skills.length}`),
          safeWidth,
          '…',
        ),
      );
      for (const skill of group.skills) {
        const selected = flatIndex === this.selectedIndex;
        const start = lines.length;
        const rowLines = renderSkillRow(skill, selected, safeWidth);
        lines.push(...rowLines);
        itemLineRanges.push({ start, end: lines.length });
        flatIndex += 1;
      }
    }

    return { lines, itemLineRanges };
  }
}

export { TuiSkillsManagerPanel as SkillsManagerPanel };

function renderSkillRow(skill: TuiSkill, selected: boolean, width: number): string[] {
  const available = skill.enabled !== false;
  const pluginManaged = isPluginManagedSkill(skill);
  const pointer = selected ? chalk.hex(colors.signal)('▸') : ' ';
  const nameText = sanitizeTerminalText(skill.displayName ?? skill.name).trim() || skill.name;
  const sourceLabel = skillSourceLabel(skill);
  const stateLabel = available ? '● available' : '○ disabled';
  const suffix = pluginManaged ? `${stateLabel} · ${sourceLabel} (/plugins)` : `${stateLabel} · ${sourceLabel}`;
  const coloredState = available ? chalk.hex(colors.success)(suffix) : chalk.hex(colors.muted)(suffix);
  const nameStyled = selected
    ? chalk.bold.hex(colors.signal)(nameText)
    : chalk.bold.hex(colors.text)(nameText);

  const prefix = `${pointer} ${nameStyled}`;
  const stateWidth = visibleWidth(coloredState);
  let headerLine: string;
  if (visibleWidth(prefix) + 2 + stateWidth <= width) {
    const gap = Math.max(2, width - visibleWidth(prefix) - stateWidth);
    headerLine = `${prefix}${' '.repeat(gap)}${coloredState}`;
  } else {
    const maxNameWidth = Math.max(4, width - stateWidth - 4);
    const trimmedName = truncateToWidth(nameText, maxNameWidth, '…');
    const styledTrimmed = selected
      ? chalk.bold.hex(colors.signal)(trimmedName)
      : chalk.bold.hex(colors.text)(trimmedName);
    headerLine = truncateToWidth(`${pointer} ${styledTrimmed}  ${coloredState}`, width, '…');
  }

  const lines = [headerLine];
  const rawDetail = sanitizeTerminalText(skill.displayDescription ?? skill.description ?? '').trim();
  if (rawDetail) {
    const detailWidth = Math.max(1, width - 2);
    const wrapped = wrapTextWithAnsi(rawDetail, detailWidth).slice(0, 2);
    for (const detailLine of wrapped) {
      lines.push(`  ${chalk.hex(colors.muted)(detailLine)}`);
    }
  }
  return lines;
}

function skillIdentityKey(skill: TuiSkill): string {
  const uri = skill.locationUri?.trim();
  if (uri) return `uri:${uri}`;
  return `name:${skill.sourceKind ?? ''}:${skill.name.trim().toLocaleLowerCase()}`;
}

function skillSourceLabel(skill: TuiSkill): string {
  if (skill.sourceKind) return skill.sourceKind;
  if (skill.sourceType === 1) return 'official';
  if (skill.sourceType === 2) return 'user';
  return skill.sourceType === undefined ? 'unknown source' : `source ${skill.sourceType}`;
}

function paintStatus(text: string, tone: StatusTone): string {
  const clean = sanitizeTerminalText(text);
  switch (tone) {
    case 'success':
      return chalk.hex(colors.success)(clean);
    case 'warning':
      return chalk.hex(colors.warning)(clean);
    case 'error':
      return chalk.hex(colors.error)(clean);
    case 'muted':
      return chalk.hex(colors.muted)(clean);
  }
}

function resolveMaxRows(maxRows: () => number): number {
  const value = maxRows();
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 20;
}
