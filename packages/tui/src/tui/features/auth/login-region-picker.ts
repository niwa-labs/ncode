import { panelLayout } from '../../widgets/panel-frame.js';
import type { MavisRegion } from '@mavis/config';
import { detectDefaultRegion, readTrimmedNcodeEnv } from '@mavis/shared/env';
import type { Component } from '../../rendering/component.js';
import {
  tuiChalk as chalk,
  tuiColors as colors,
  tuiSelectListTheme as theme,
} from '../../theme/runtime.js';
import { SelectList } from '../../widgets/select-list.js';

export interface LoginRegionOption {
  readonly value: MavisRegion;
  readonly label: string;
  readonly description: string;
}

const CHINA_LOGIN_REGION: LoginRegionOption = {
  value: 'cn',
  label: 'China (CN)',
  description: 'MiniMax China account',
};

const GLOBAL_LOGIN_REGION: LoginRegionOption = {
  value: 'en',
  label: 'Global',
  description: 'MiniMax international account',
};

function resolvePreferredLoginRegion(): MavisRegion {
  const explicit = readTrimmedNcodeEnv(process.env, 'NCODE_REGION', 'MAVIS_REGION');
  if (explicit === 'cn' || explicit === 'en') return explicit;
  return detectDefaultRegion(process.env);
}

/**
 * Order login region choices so the user's preferred region (active profile/env
 * or timezone-detected default: `cn` for Mainland China, `en` elsewhere) is
 * highlighted first.
 */
export function getOrderedLoginRegions(
  preferredRegion: MavisRegion = resolvePreferredLoginRegion(),
): readonly LoginRegionOption[] {
  return preferredRegion === 'cn'
    ? [CHINA_LOGIN_REGION, GLOBAL_LOGIN_REGION]
    : [GLOBAL_LOGIN_REGION, CHINA_LOGIN_REGION];
}

export class TuiLoginRegionPicker implements Component {
  readonly fullscreenViewport = true;
  readonly capturesViewportInput = true;
  private readonly list: SelectList;

  constructor(
    onSelect: (region: MavisRegion) => void,
    onCancel: () => void,
    preferredRegion: MavisRegion = resolvePreferredLoginRegion(),
  ) {
    const regions = getOrderedLoginRegions(preferredRegion);
    this.list = new SelectList([...regions], regions.length, theme, {
      minPrimaryColumnWidth: 16,
      maxPrimaryColumnWidth: 24,
    });
    this.list.onSelect = (item) => onSelect(item.value as MavisRegion);
    this.list.onCancel = onCancel;
  }

  handleInput(data: string): void {
    this.list.handleInput(data);
  }

  invalidate(): void {
    this.list.invalidate();
  }

  render(width: number): string[] {
    return this.renderViewport(width, 20);
  }

  renderViewport(width: number, height: number): string[] {
    const layout = panelLayout(width, height, '↑↓ select · Enter continue · Esc cancel');
    const helper =
      layout.bodyHeight >= 4
        ? [chalk.hex(colors.muted)('Only one MiniMax account region can be signed in at a time.')]
        : [];
    return layout.render({
      title: 'Choose account region',
      body: [
        ...helper,
        ...this.list.renderViewport(layout.contentWidth, layout.bodyHeight - helper.length),
      ],
    });
  }
}
