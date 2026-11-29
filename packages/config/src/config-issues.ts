import { createHash } from 'node:crypto';
import fs from 'node:fs';
import yaml from 'js-yaml';
import { getRuntimeLocaleLanguage } from '@mavis/shared/runtime-i18n';

/**
 * A configuration problem that did not stop startup. The offending setting
 * fell back to its default and the issue is reported to the user once.
 */
export type ConfigIssueKind =
  | 'invalid_section'
  | 'invalid_yaml'
  | 'invalid_root'
  | 'unreadable'
  | 'missing'
  | 'empty';

export interface ConfigIssue {
  readonly kind: ConfigIssueKind;
  /** The top-level key that was reset (`invalid_section` only). */
  readonly section?: string;
  /** Already masked and length-limited; safe to print. */
  readonly message: string;
  /** 1-based line of the YAML syntax error (`invalid_yaml` only). */
  readonly line?: number;
  /** Node error code, such as `EACCES` (`unreadable` only). */
  readonly code?: string;
  /**
   * The setting guards something that must not widen when it cannot be read,
   * so it was disabled or restricted instead of defaulted.
   */
  readonly failClosed?: boolean;
  /**
   * True when `config.yaml` was deleted earlier and a replacement file written
   * afterwards is currently in use (`missing` only).
   */
  readonly fileInUse?: boolean;
}

export const CONFIG_ISSUE_MESSAGE_LIMIT = 300;

// Enumerated values after these names are not secrets and help the user fix the file.
const VISIBLE_VALUE_PREFIXES = [
  'sandbox.filesystem.policy.mode',
  'sandbox.network.policy.mode',
  'sandbox.localAccess',
] as const;
const VISIBLE_VALUE_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;

/**
 * Turn a parser error into one printable line. Quoted values are replaced
 * with an ellipsis because they may carry user data such as domains or paths.
 */
export function maskConfigErrorMessage(error: unknown): string {
  const original = (error instanceof Error ? error.message : String(error))
    .replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ')
    .trim();
  const text = original || 'Invalid configuration';
  const masked = text.replace(/"([^"]*)"/g, (match, value: string, offset: number) => {
    const before = text.slice(0, offset).trimEnd();
    const visible =
      VISIBLE_VALUE_PREFIXES.some((prefix) => before.endsWith(prefix)) &&
      VISIBLE_VALUE_PATTERN.test(value);
    return visible ? match : '"…"';
  });
  return masked.length > CONFIG_ISSUE_MESSAGE_LIMIT
    ? `${masked.slice(0, CONFIG_ISSUE_MESSAGE_LIMIT - 1)}…`
    : masked;
}

export type SectionResolver = <T>(
  section: string,
  parse: (raw: Record<string, unknown>) => T,
  fallback?: () => T,
) => T;

/**
 * Wrap one section parser. When it throws, the section is dropped from the
 * raw config and parsed again, so the parser itself supplies the default.
 * The failure becomes an `invalid_section` issue. The error is rethrown only
 * when the parser also fails without the section and no fallback exists.
 */
export function createSectionResolver(
  raw: Record<string, unknown>,
  issues: ConfigIssue[],
): SectionResolver {
  return (section, parse, fallback) => {
    try {
      return parse(raw);
    } catch (error) {
      issues.push({
        kind: 'invalid_section',
        section,
        message: maskConfigErrorMessage(error),
      });
      const rest = { ...raw };
      delete rest[section];
      try {
        return parse(rest);
      } catch (retryError) {
        try {
          return parse({});
        } catch {
          if (fallback) return fallback();
          throw retryError;
        }
      }
    }
  };
}

/**
 * Like a section resolver, for settings that guard something. When the section
 * is invalid, `sanitize` restricts the parsed result and the issue is marked
 * `failClosed` so the notice says the feature is off or limited this time.
 */
export function createFailClosedResolver(
  resolve: SectionResolver,
  issues: ConfigIssue[],
): <T>(
  section: string,
  parse: (raw: Record<string, unknown>) => T,
  sanitize: (value: T) => T,
  fallback: () => T,
) => T {
  return (section, parse, sanitize, fallback) => {
    const before = issues.length;
    const value = resolve(section, parse, fallback);
    if (issues.length === before) return value;
    for (let index = before; index < issues.length; index += 1) {
      issues[index] = { ...issues[index]!, failClosed: true };
    }
    return sanitize(value);
  };
}

export interface ConfigDocument {
  readonly raw: Record<string, unknown>;
  readonly issues: ConfigIssue[];
  readonly exists: boolean;
  readonly sha256?: string;
}

/**
 * Read `config.yaml` without throwing. A missing file is not a problem. A file
 * that cannot be used yields an empty document plus a fail-closed issue, so
 * startup continues with defaults and the user is told why.
 */
export function readConfigDocumentLenient(configPath: string): ConfigDocument {
  let text: string;
  try {
    text = fs.readFileSync(configPath, 'utf-8');
  } catch (error) {
    const rawCode = (error as NodeJS.ErrnoException).code;
    if (rawCode === 'ENOENT') return { raw: {}, issues: [], exists: false };
    const code =
      typeof rawCode === 'string' && /^[A-Z0-9_]+$/u.test(rawCode) ? rawCode : undefined;
    return {
      raw: {},
      exists: true,
      issues: [
        {
          kind: 'unreadable',
          ...(code ? { code } : {}),
          message: `config.yaml could not be read${code ? ` (${code})` : ''}`,
          failClosed: true,
        },
      ],
    };
  }

  const sha256 = createHash('sha256').update(text).digest('hex');

  let parsed: unknown;
  try {
    parsed = yaml.load(text);
  } catch (error) {
    const mark = (error as { mark?: { line?: unknown } }).mark;
    const line = typeof mark?.line === 'number' ? mark.line + 1 : undefined;
    const lineSuffix = line === undefined ? '' : ` (line ${line})`;
    return {
      raw: {},
      exists: true,
      sha256,
      issues: [
        {
          kind: 'invalid_yaml',
          ...(line ? { line } : {}),
          message: `config.yaml is not valid YAML${lineSuffix}`,
          failClosed: true,
        },
      ],
    };
  }
  if (parsed == null) return { raw: {}, issues: [], exists: true, sha256 };
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      raw: {},
      exists: true,
      sha256,
      issues: [
        {
          kind: 'invalid_root',
          message: 'config.yaml must be a YAML mapping',
          failClosed: true,
        },
      ],
    };
  }
  return { raw: parsed as Record<string, unknown>, issues: [], exists: true, sha256 };
}

export type ConfigNoticeLocale = 'en' | 'zh';

export interface ConfigNoticeBlock {
  readonly title: string;
  readonly summary: string;
  readonly lines: readonly string[];
  readonly footer: string;
}

function defaultRuntimeLocale(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    return 'en';
  }
}

export function resolveConfigNoticeLocale(locale?: string): ConfigNoticeLocale {
  return getRuntimeLocaleLanguage(locale ?? defaultRuntimeLocale()) === 'zh' ? 'zh' : 'en';
}

const FILE_PROBLEM_SUFFIX_EN =
  ', so the sandbox is off for this start; the plugin deny-list could not be read, so only official plugins load this time';
const FILE_PROBLEM_SUFFIX_ZH =
  '，本次启动已关闭沙箱；插件禁用名单读不出来，本次只加载官方插件';

function appendFileProblemSuffix(issue: ConfigIssue, isZh: boolean, base: string): string {
  if (!issue.failClosed) return base;
  return `${base}${isZh ? FILE_PROBLEM_SUFFIX_ZH : FILE_PROBLEM_SUFFIX_EN}`;
}

function formatFailClosedSectionIssue(issue: ConfigIssue, isZh: boolean): string {
  switch (issue.section) {
    case 'plugins':
      return isZh
        ? `plugins 无法读取，本次只加载官方插件（能读出的禁用名单仍然生效）：${issue.message}`
        : `plugins could not be read, so only official plugins are loaded this time (readable forbidden names still apply): ${issue.message}`;
    case 'skillEvolve':
      return isZh
        ? `skillEvolve 配置有误，本次已关闭：${issue.message}`
        : `skillEvolve is invalid and is off this time: ${issue.message}`;
    default:
      return isZh
        ? `${issue.section ?? '部分配置'} 配置有误，本次已停用：${issue.message}`
        : `${issue.section ?? 'A setting'} is invalid and is off this time: ${issue.message}`;
  }
}

/** One line of the user notice for one issue. */
export function formatConfigIssue(issue: ConfigIssue, locale?: string): string {
  const isZh = resolveConfigNoticeLocale(locale) === 'zh';
  switch (issue.kind) {
    case 'invalid_section': {
      if (issue.section === 'sandbox') {
        return isZh
          ? `sandbox 配置有误，已重置（配置中为 enabled: false），本次启动已关闭沙箱：${issue.message}`
          : `sandbox settings were invalid and were reset (the section said enabled: false): the sandbox is off for this start: ${issue.message}`;
      }
      if (issue.failClosed) return formatFailClosedSectionIssue(issue, isZh);
      return isZh
        ? `${issue.section ?? '部分配置'} 已改用默认值：${issue.message}`
        : `${issue.section ?? 'A setting'} was reset to its default: ${issue.message}`;
    }
    case 'invalid_yaml': {
      const lineSuffix = issue.line
        ? isZh
          ? `（第 ${issue.line} 行）`
          : ` (line ${issue.line})`
        : '';
      return appendFileProblemSuffix(
        issue,
        isZh,
        isZh
          ? `文件不是合法的 YAML${lineSuffix}，全部配置已改用默认值`
          : `The file is not valid YAML${lineSuffix}; all settings use defaults`,
      );
    }
    case 'invalid_root':
      return appendFileProblemSuffix(
        issue,
        isZh,
        isZh
          ? '文件顶层不是键值映射，全部配置已改用默认值'
          : 'The file is not a key-value mapping; all settings use defaults',
      );
    case 'unreadable':
      return appendFileProblemSuffix(
        issue,
        isZh,
        isZh
          ? `无法读取文件${issue.code ? `（${issue.code}）` : ''}，全部配置已改用默认值`
          : `The file could not be read${issue.code ? ` (${issue.code})` : ''}; all settings use defaults`,
      );
    case 'missing':
      if (issue.fileInUse) {
        return isZh
          ? '文件曾被删除，当前使用的是之后重新写入的配置；删除前的其他设置（如自定义模型、默认模型）可能需要重新配置'
          : 'The file was deleted and the one written afterwards is in use; other settings it held before, such as custom models, may need to be set up again';
      }
      return isZh
        ? '文件曾被删除，其中的设置（如自定义模型、默认模型）已丢失，需要重新配置'
        : 'The file was deleted; the settings it held, such as custom models, are lost and need to be set up again';
    case 'empty':
      return isZh
        ? '文件内容为空，全部配置已改用默认值'
        : 'The file is empty; all settings use defaults';
  }
}

export function buildConfigNotice(
  issues: readonly ConfigIssue[],
  locale: string | undefined,
  configPath: string,
): ConfigNoticeBlock {
  const lang = resolveConfigNoticeLocale(locale);
  const isZh = lang === 'zh';
  const hasLost = issues.some(
    (issue) => (issue.kind === 'missing' || issue.kind === 'empty') && !issue.fileInUse,
  );
  const hasReplaced = !hasLost && issues.some((issue) => issue.kind === 'missing');
  return {
    title: isZh ? '配置文件有误' : 'Configuration problem',
    summary: hasReplaced
      ? isZh
        ? 'config.yaml 曾被删除，Ncode 正在使用之后重新写入的配置。'
        : 'config.yaml was deleted earlier; Ncode uses the file written afterwards.'
      : hasLost
        ? isZh
          ? 'config.yaml 中的配置已丢失，Ncode 已改用默认值启动。'
          : 'Settings in config.yaml were lost. Ncode started with defaults.'
        : isZh
          ? 'config.yaml 中有配置无法使用，Ncode 已对这些配置改用默认值启动（原文件未被修改）。'
          : 'Some settings in config.yaml could not be used. Ncode started with defaults for them (the file was not changed).',
    lines: issues.map((issue) => formatConfigIssue(issue, lang)),
    footer:
      hasLost || hasReplaced
        ? isZh
          ? `可以在 ${configPath} 或设置中重新配置。`
          : `Set them up again in ${configPath} or in Settings.`
        : isZh
          ? `修正 ${configPath} 并保存后重启即可生效。`
          : `Fix ${configPath}, save it, and restart to apply it.`,
  };
}

/**
 * The text shown once at startup, or `undefined` when there is nothing to say.
 * The TUI prints it as a warning cell and `exec` writes the same text to stderr.
 */
export function formatConfigIssueNotice(
  issues: readonly ConfigIssue[],
  configPath: string,
  locale?: string,
): string | undefined {
  if (issues.length === 0) return undefined;
  const notice = buildConfigNotice(issues, locale, configPath);
  return [
    notice.summary,
    ...notice.lines.map((line) => `- ${line}`),
    notice.footer,
  ].join('\n');
}
