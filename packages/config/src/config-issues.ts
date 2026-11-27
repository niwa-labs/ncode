import fs from 'node:fs';
import yaml from 'js-yaml';

/**
 * A configuration problem that did not stop startup. The offending setting
 * fell back to its default and the issue is reported to the user once.
 */
export type ConfigIssueKind =
  | 'invalid_section'
  | 'invalid_yaml'
  | 'invalid_root'
  | 'unreadable';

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
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { raw: {}, issues: [] };
    return {
      raw: {},
      issues: [{ kind: 'unreadable', ...(code ? { code } : {}), message: '', failClosed: true }],
    };
  }

  let parsed: unknown;
  try {
    parsed = yaml.load(text);
  } catch (error) {
    const mark = (error as { mark?: { line?: unknown } }).mark;
    const line = typeof mark?.line === 'number' ? mark.line + 1 : undefined;
    return {
      raw: {},
      issues: [
        { kind: 'invalid_yaml', ...(line ? { line } : {}), message: '', failClosed: true },
      ],
    };
  }
  if (parsed == null) return { raw: {}, issues: [] };
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { raw: {}, issues: [{ kind: 'invalid_root', message: '', failClosed: true }] };
  }
  return { raw: parsed as Record<string, unknown>, issues: [] };
}

const FILE_PROBLEM_SUFFIX =
  ', so the sandbox is off for this start; the plugin deny-list could not be read, so only official plugins load this time';

/** One line of the user notice for one issue. */
export function formatConfigIssue(issue: ConfigIssue): string {
  switch (issue.kind) {
    case 'invalid_section': {
      const name = issue.section ?? 'A setting';
      if (issue.section === 'sandbox') {
        return `sandbox settings were invalid and were reset (the section said enabled: false): the sandbox is off for this start: ${issue.message}`;
      }
      if (!issue.failClosed) return `${name} was reset to its default: ${issue.message}`;
      if (issue.section === 'plugins') {
        return `plugins could not be read, so only official plugins are loaded this time (readable forbidden names still apply): ${issue.message}`;
      }
      return `${name} is invalid and is off this time: ${issue.message}`;
    }
    case 'invalid_yaml':
      return `The file is not valid YAML${issue.line ? ` (line ${issue.line})` : ''}; all settings use defaults${FILE_PROBLEM_SUFFIX}`;
    case 'invalid_root':
      return `The file is not a key-value mapping; all settings use defaults${FILE_PROBLEM_SUFFIX}`;
    case 'unreadable':
      return `The file could not be read${issue.code ? ` (${issue.code})` : ''}; all settings use defaults${FILE_PROBLEM_SUFFIX}`;
  }
}

/**
 * The text shown once at startup, or `undefined` when there is nothing to say.
 * The TUI prints it as a warning cell and `exec` writes the same text to stderr.
 */
export function formatConfigIssueNotice(
  issues: readonly ConfigIssue[],
  configPath: string,
): string | undefined {
  if (issues.length === 0) return undefined;
  return [
    'Some settings in config.yaml could not be used. Ncode started with defaults for them (the file was not changed).',
    ...issues.map((issue) => `- ${formatConfigIssue(issue)}`),
    `Fix ${configPath}, save it, and restart to apply it.`,
  ].join('\n');
}
