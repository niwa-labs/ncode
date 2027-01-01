import { isMinimaxProviderId, type ToolSettingId, type ToolSettings } from '@mavis/config';
import type { TuiSettingsSwitchState } from './picker.js';

/** One row of the `/tools` menu. */
export interface TuiToolSetting {
  readonly id: ToolSettingId;
  /** Name typed in `/tools <name> on`. */
  readonly name: string;
  readonly label: string;
  readonly description: string;
  /** The group runs on MiniMax servers, so a custom model also needs the first row on. */
  readonly needsMinimaxServices?: boolean;
}

export const TUI_TOOL_SETTINGS: readonly TuiToolSetting[] = [
  {
    id: 'minimaxServices',
    name: 'minimax',
    label: 'MiniMax services for custom models',
    description: 'Sends search queries, files and commands to check to MiniMax servers.',
  },
  {
    id: 'webSearch',
    name: 'web-search',
    label: 'Web search',
    description: 'web_search',
    needsMinimaxServices: true,
  },
  {
    id: 'media',
    name: 'media',
    label: 'Images, audio and video',
    description: 'Understand and generate media: images_understand and other Matrix tools.',
    needsMinimaxServices: true,
  },
  {
    id: 'cloudTools',
    name: 'cloud-tools',
    label: 'Cloud tools',
    description: 'Site publishing, plugin connectors and mcode-tools.',
    needsMinimaxServices: true,
  },
  {
    id: 'webFetch',
    name: 'web-fetch',
    label: 'Web pages',
    description: 'web_fetch reads a page from this computer.',
  },
  {
    id: 'subagents',
    name: 'subagents',
    label: 'Sub-agents',
    description: 'The Agent may start other Agents for parts of the work.',
  },
];

export function projectToolSetting(
  item: TuiToolSetting,
  settings: ToolSettings,
  providerId: string | undefined,
): TuiSettingsSwitchState {
  const minimaxModel = isMinimaxProviderId(providerId);
  if (item.id === 'minimaxServices') {
    const note = minimaxModel
      ? 'The current model is from MiniMax and uses them anyway.'
      : minimaxServicesNote(settings);
    return { enabled: settings.minimaxServices.enabled, ...(note ? { note } : {}) };
  }
  const enabled = settings.groups[item.id];
  const waiting =
    enabled &&
    item.needsMinimaxServices === true &&
    !minimaxModel &&
    !settings.minimaxServices.enabled;
  return { enabled, ...(waiting ? { note: 'Needs MiniMax services, which are off.' } : {}) };
}

function minimaxServicesNote({ minimaxServices }: ToolSettings): string | undefined {
  if (minimaxServices.source === 'config' || minimaxServices.enabled === minimaxServices.saved) {
    return undefined;
  }
  return minimaxServices.source === 'session'
    ? 'Set for this launch only; switch it here to save a choice.'
    : 'Set by NCODE_MINIMAX_SERVICES; switch it here to save a choice.';
}

export function formatToolSettings(settings: ToolSettings, providerId: string | undefined): string {
  return TUI_TOOL_SETTINGS.map((item) => {
    const { enabled, note } = projectToolSetting(item, settings, providerId);
    return `${item.label} (${item.name}): ${enabled ? 'on' : 'off'}${note ? `. ${note}` : ''}`;
  }).join('\n');
}
