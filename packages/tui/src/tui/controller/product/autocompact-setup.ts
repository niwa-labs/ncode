import {
  TuiAutoCompactPanel,
  type TuiAutoCompactSettings,
} from '../../features/settings/autocompact-panel.js';
import type { TuiInteractionSurface } from '../../shell/interaction-surface.js';

export function showTuiAutoCompactSetup(options: {
  readonly initial: TuiAutoCompactSettings;
  readonly contextWindowTokens?: number;
  readonly surface: Pick<TuiInteractionSurface, 'show' | 'close' | 'request'>;
  readonly save: (settings: TuiAutoCompactSettings) => Promise<void>;
}): void {
  const panel = new TuiAutoCompactPanel({
    initial: options.initial,
    ...(options.contextWindowTokens !== undefined
      ? { contextWindowTokens: options.contextWindowTokens }
      : {}),
    save: options.save,
    onClose: () => {
      options.surface.close(panel);
    },
    requestRender: () => options.surface.request(),
  });
  options.surface.show(panel);
}
