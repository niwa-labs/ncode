import path from 'node:path';

import {
  acknowledgeConfigIssues,
  formatConfigIssueNotice,
  inspectConfigIssues,
} from '@mavis/config';

/**
 * The text to log once when the daemon starts if its `config.yaml` has
 * problems, or `undefined`. The daemon has no terminal, so this is the only
 * place a user can find out that a setting was reset or a plugin policy is
 * in force. Reading it never throws.
 */
export function readConfigNotice(
  dataDir: string,
  inspect: typeof inspectConfigIssues = inspectConfigIssues,
  locale?: string,
): string | undefined {
  try {
    const configPath = path.join(dataDir, 'config.yaml');
    const issues = inspect(configPath, dataDir);
    const notice = formatConfigIssueNotice(issues, configPath, locale);
    if (notice) acknowledgeConfigIssues(configPath, issues);
    return notice;
  } catch {
    return undefined;
  }
}
