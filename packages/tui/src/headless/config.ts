import {
  ConfigFileError,
  loadConfigFromFile,
  type Config,
  type LoadConfigFromFileOptions,
} from '@mavis/config';

import { TuiExecError } from './exit-policy.js';

export async function loadTuiRuntimeConfig(
  configPath: string,
  options: LoadConfigFromFileOptions,
): Promise<Config> {
  try {
    // An explicit config is a statement of intent, often in CI: a section that
    // cannot be used is an error, not a quiet fallback to defaults.
    return loadConfigFromFile(configPath, { ...options, invalidSections: 'reject' });
  } catch (error) {
    const message =
      error instanceof ConfigFileError
        ? error.message
        : `Config is invalid: ${configPath}${error instanceof Error ? ` (${error.message})` : ''}`;
    throw new TuiExecError('config', message, {
      cause: error,
    });
  }
}
