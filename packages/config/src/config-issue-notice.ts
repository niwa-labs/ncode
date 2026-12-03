import { getRuntimeLocaleLanguage } from '@mavis/shared/runtime-i18n';

import { getConfig, getConfigPath, resetConfig, type ConfigIssue } from './config.js';
import { acknowledgeConfigResetAt } from './config-file-state.js';
import {
  configIssuesLostKinds,
  describeConfigIssue,
  describeConfigNotice,
  type ConfigIssueLanguage,
} from './config-issue-copy.js';

/**
 * Called by a host after it told the user that config.yaml's settings were
 * lost. Until then every reader keeps reporting it. Afterwards the current
 * file, generated defaults, empty or none, counts as a fresh start.
 */
export function acknowledgeConfigReset(
  configPath = getConfigPath(),
  shown: { missing?: boolean; empty?: boolean } = { missing: true },
): void {
  acknowledgeConfigResetAt(configPath, shown);
  // The cached Config still carries the notice; the next read must not repeat it.
  resetConfig();
}

/**
 * The profile config.yaml's problems for an interactive host (Desktop window,
 * TUI transcript). Call `acknowledge` after showing them: it marks lost settings
 * as told, and does nothing for problems that remain until the file is fixed.
 */
export function readProfileConfigNotice(): {
  issues: readonly ConfigIssue[];
  configPath: string;
  acknowledge: () => void;
} {
  const configPath = getConfigPath();
  const issues = getConfig().configIssues;
  return {
    issues,
    configPath,
    acknowledge: () => {
      const shown = configIssuesLostKinds(issues);
      if (shown.missing || shown.empty) acknowledgeConfigReset(configPath, shown);
    },
  };
}

function defaultNoticeLocale(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    return 'en';
  }
}

function resolveNoticeLanguage(locale?: string): ConfigIssueLanguage {
  return getRuntimeLocaleLanguage(locale ?? defaultNoticeLocale()) === 'zh' ? 'zh' : 'en';
}

function formatNoticeIssueLine(issue: ConfigIssue, language: ConfigIssueLanguage): string {
  const zh = language === 'zh';
  if (issue.kind === 'invalid_section' && issue.section === 'sandbox') {
    return zh
      ? `sandbox 配置有误，已重置（配置中为 enabled: false），本次启动已关闭沙箱：${issue.message}`
      : `sandbox settings were invalid and were reset (the section said enabled: false): the sandbox is off for this start: ${issue.message}`;
  }
  if (
    issue.failClosed &&
    (issue.kind === 'invalid_yaml' || issue.kind === 'invalid_root' || issue.kind === 'unreadable')
  ) {
    const base = describeConfigIssue({ ...issue, failClosed: false }, language);
    return zh
      ? `${base}，本次启动已关闭沙箱；插件禁用名单读不出来，本次只加载官方插件`
      : `${base}, so the sandbox is off for this start; the plugin deny-list could not be read, so only official plugins load this time`;
  }
  return describeConfigIssue(issue, language);
}

/**
 * The text shown once at startup, or `undefined` when there is nothing to say.
 * The TUI prints it as a warning cell, `exec`/`acp` write it to stderr, and the
 * daemon logs it on startup.
 */
export function formatConfigIssueNotice(
  issues: readonly ConfigIssue[],
  configPath: string,
  locale?: string,
): string | undefined {
  if (issues.length === 0) return undefined;
  const language = resolveNoticeLanguage(locale);
  const notice = describeConfigNotice(issues, language, configPath);
  return [
    notice.summary,
    ...issues.map((issue) => `- ${formatNoticeIssueLine(issue, language)}`),
    notice.footer,
  ].join('\n');
}
