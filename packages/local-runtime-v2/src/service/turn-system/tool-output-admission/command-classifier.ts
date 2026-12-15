/**
 * Pure, zero-IO tool-output classifier for admission-time stubbing.
 *
 * Maps `(toolName, toolArgs, isError, outputGeometry)` to:
 *   - `family`          — admission budget family (drives per-family base/ceiling thresholds),
 *   - `bashIntent`      — what a shell command semantically did (bash-like tools only),
 *   - `previewStrategy` — which part of an oversized output the immutable stub should keep,
 *   - `limitHint`       — a 3-level threshold multiplier (`tight` 0.75x | `normal` 1x | `generous` 1.5x)
 *                         with a structured `limitReason`.
 *
 * Shell commands are parsed structurally with `@mavis/permission`'s quote/heredoc-aware
 * bash splitter (`splitShellSourceSegments` / `splitCommand`), wrapper unwrapper
 * (`unwrapBashCommandWrappers`: env, timeout, nohup, nice, setsid, xargs, command,
 * `bash|zsh|sh -c/-lc`), tokenizer (`shellTokenize`) and git subcommand locator
 * (`findGitSubcommand`). Programs are then resolved through typed exact-name tables
 * (runner layers such as `npx`, `uv run`, `python -m`, `pnpm exec` are peeled first).
 * No regular expressions are evaluated against raw command text.
 */
import {
  findGitSubcommand,
  readBashInlineScript,
  shellTokenize,
  splitCommand,
  splitShellSourceSegments,
  unwrapBashCommandWrappers,
} from '@mavis/permission';

export type ToolFamily =
  | 'exempt'
  | 'read_file'
  | 'bash_shell'
  | 'search_grep_glob'
  | 'mcp_web'
  | 'task_subagent'
  | 'other';

export type BashIntent =
  | 'test_build'
  | 'search_list'
  | 'read_diff'
  | 'api_json'
  | 'package_install'
  | 'generic';

export type PreviewStrategy = 'head_heavy' | 'tail_heavy' | 'head_tail' | 'json_structure';

export type LimitHint = 'tight' | 'normal' | 'generous';

export type LimitReason =
  | 'default'
  | 'explicit_range'
  | 'pipeline_bounded'
  | 'failed_test_build'
  | 'cohesive_diff'
  | 'help_or_schema'
  | 'passing_verbose_build'
  | 'unbounded_listing'
  | 'broad_search';

export type JsonShape = 'object' | 'array';

/** Pure single-pass geometry of a tool-result text payload. */
export interface ToolOutputGeometry {
  readonly bytes: number;
  readonly totalLines: number;
  readonly maxLineBytes: number;
  readonly avgLineBytes: number;
  /** Set iff the whole (trimmed) payload parses as a JSON object or array. */
  readonly jsonShape?: JsonShape;
}

export interface ToolOutputClassification {
  readonly family: ToolFamily;
  /** Family implied by the tool name alone (before bash intent routing). */
  readonly toolFamily: ToolFamily;
  readonly bashIntent?: BashIntent;
  readonly previewStrategy: PreviewStrategy;
  readonly limitHint: LimitHint;
  readonly limitReason: LimitReason;
  /** Short normalized label of the substantive program, e.g. `pytest`, `git diff`, `pnpm test`. */
  readonly program?: string;
  /** True when the command/tool explicitly bounds its own output (range, `| head`, `-n N`). */
  readonly bounded?: boolean;
  readonly jsonShape?: JsonShape;
}

export interface ClassifyToolOutputInput {
  readonly toolName: string;
  readonly toolArgs?: unknown;
  readonly isError?: boolean;
  readonly geometry?: ToolOutputGeometry;
}

/** Hard cap for whole-payload JSON validation (keeps admission O(n) and bounded). */
const JSON_DETECT_MAX_BYTES = 4 * 1024 * 1024;

// ─────────────────────────────── Geometry ───────────────────────────────

/**
 * Single-pass byte/line/max-line scan plus strict whole-payload JSON detection.
 * Line semantics match `splitLinesVerbatim` (LF split, trailing CR stripped).
 */
export function measureToolOutput(text: string): ToolOutputGeometry {
  if (text.length === 0) {
    return { bytes: 0, totalLines: 0, maxLineBytes: 0, avgLineBytes: 0 };
  }
  let totalLines = 0;
  let maxLineBytes = 0;
  let bytes = 0;
  let start = 0;
  while (start <= text.length) {
    const nl = text.indexOf('\n', start);
    const end = nl === -1 ? text.length : nl;
    const lineEnd = end > start && text.charCodeAt(end - 1) === 13 ? end - 1 : end;
    const lineBytes = Buffer.byteLength(text.slice(start, lineEnd), 'utf8');
    bytes += Buffer.byteLength(text.slice(start, end), 'utf8') + (nl === -1 ? 0 : 1);
    if (lineBytes > maxLineBytes) maxLineBytes = lineBytes;
    totalLines += 1;
    if (nl === -1) break;
    start = nl + 1;
  }
  const jsonShape = detectJsonShape(text, bytes);
  return {
    bytes,
    totalLines,
    maxLineBytes,
    avgLineBytes: Math.round(bytes / Math.max(1, totalLines)),
    ...(jsonShape ? { jsonShape } : {}),
  };
}

/** Parses `text` as a JSON object/array (bounded), returning the parsed root or `undefined`. */
export function parseJsonPayload(text: string): unknown[] | Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (trimmed.length < 2) return undefined;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if (!((first === '{' && last === '}') || (first === '[' && last === ']'))) return undefined;
  if (Buffer.byteLength(trimmed, 'utf8') > JSON_DETECT_MAX_BYTES) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object') {
      return parsed as unknown[] | Record<string, unknown>;
    }
  } catch {
    // Not JSON.
  }
  return undefined;
}

function detectJsonShape(text: string, bytes: number): JsonShape | undefined {
  if (bytes > JSON_DETECT_MAX_BYTES) return undefined;
  const parsed = parseJsonPayload(text);
  if (parsed === undefined) return undefined;
  return Array.isArray(parsed) ? 'array' : 'object';
}

// ─────────────────────────────── Tool family ───────────────────────────────

const EXEMPT_TOOLS: ReadonlySet<string> = new Set(['expand_evidence', 'tool_search']);
const READ_TOOLS: ReadonlySet<string> = new Set([
  'read', 'read_file', 'readfile', 'view', 'view_file', 'open_file',
  'notebookread', 'notebook_read', 'read_many_files', 'skill',
]);
const BASH_TOOLS: ReadonlySet<string> = new Set([
  'bash', 'shell', 'exec', 'run_command', 'exec_command', 'local_shell', 'shell_command',
  'run_shell_command', 'run_terminal_cmd', 'execute_command', 'bashoutput', 'write_stdin', 'run_code',
]);
const SEARCH_TOOLS: ReadonlySet<string> = new Set([
  'grep', 'glob', 'find', 'ls', 'list', 'list_dir', 'list_directory', 'list_files',
  'search', 'search_files', 'file_search', 'find_files', 'grep_search', 'codebase_search', 'rg',
]);
const WEB_TOOLS: ReadonlySet<string> = new Set([
  'web_fetch', 'webfetch', 'web_search', 'websearch', 'fetch', 'google_web_search', 'read_url', 'mcp_invoke',
]);
const TASK_TOOLS: ReadonlySet<string> = new Set([
  'task', 'agent', 'subagent', 'task_output', 'task_query', 'task_append',
  'wait_agent', 'spawn_agent', 'send_input', 'delegate',
]);

function normalizeToolName(toolName: string): string {
  const lowered = toolName.trim().toLowerCase();
  // Harness namespaces like `functions.bash` / `default_api:bash` (never MCP names).
  if (lowered.startsWith('mcp')) return lowered;
  const dot = Math.max(lowered.lastIndexOf('.'), lowered.lastIndexOf(':'));
  return dot >= 0 ? lowered.slice(dot + 1) : lowered;
}

/** Exact-name tool family table (no keyword matching). */
export function classifyToolFamily(toolName: string): ToolFamily {
  const name = normalizeToolName(toolName);
  if (EXEMPT_TOOLS.has(name)) return 'exempt';
  if (READ_TOOLS.has(name)) return 'read_file';
  if (BASH_TOOLS.has(name)) return 'bash_shell';
  if (SEARCH_TOOLS.has(name)) return 'search_grep_glob';
  if (name.startsWith('mcp__') || name.startsWith('mcp_') || WEB_TOOLS.has(name)) {
    return 'mcp_web';
  }
  if (TASK_TOOLS.has(name)) return 'task_subagent';
  return 'other';
}

// ─────────────────────────────── Bash analysis ───────────────────────────────

/** Structured description of one bash command, exported for diagnostics and eval tooling. */
export interface BashCommandAnalysis {
  readonly intent: BashIntent;
  readonly program?: string;
  /** Every non-trivial pipeline bounds its own output (`| head`, `sed -n`, `-n 20`). */
  readonly bounded: boolean;
  /** Bounded via standalone range reader (`sed -n '1,80p' f`, `head -n 50 f`) rather than a pipe. */
  readonly boundedByRange: boolean;
  readonly cohesiveDiff: boolean;
  readonly help: boolean;
  readonly unboundedListing: boolean;
  readonly broadSearch: boolean;
  /** The substantive producer is a plain file reader (`cat`, `nl`, `sed -n`, `head`, ...). */
  readonly fileRead: boolean;
  /** CI/build failure log fetch (`gh run view --log-failed`). */
  readonly failureLog: boolean;
  /** Producer streams append-only logs where newest lines live at the tail (`tail`, `docker logs`, `adb logcat`). */
  readonly preferTail: boolean;
  /** True when the pipeline/script redirected stdout to a file (`>`, `>>`, `&>`). */
  readonly stdoutRedirected?: boolean;
}

interface StageInfo {
  readonly program: string;
  readonly label: string;
  readonly intent: BashIntent;
  readonly trivial: boolean;
  /** Downstream bounder (`head`, `tail`, `sed -n`, `wc`, `cut`, `uniq`, `awk`, `grep -c`). */
  readonly bounder: boolean;
  /** Standalone producer that bounds itself (`head -n 50 f`, `sed -n 1,80p f`, `git log -n 5`). */
  readonly selfBounded: boolean;
  readonly selfBoundedByRange: boolean;
  readonly cohesiveDiff: boolean;
  readonly help: boolean;
  readonly unboundedListing: boolean;
  readonly broadSearch: boolean;
  readonly searchTool: boolean;
  readonly fileRead: boolean;
  readonly jsonProcessor: boolean;
  readonly failureLog: boolean;
  readonly preferTail: boolean;
}

interface PipelineInfo {
  readonly intent: BashIntent;
  readonly program?: string;
  readonly trivial: boolean;
  readonly bounded: boolean;
  readonly boundedByRange: boolean;
  readonly cohesiveDiff: boolean;
  readonly help: boolean;
  readonly unboundedListing: boolean;
  readonly broadSearch: boolean;
  readonly fileRead: boolean;
  readonly failureLog: boolean;
  readonly preferTail: boolean;
  readonly stdoutRedirected: boolean;
  readonly inLoop: boolean;
}

const MAX_SCRIPT_DEPTH = 3;
const POSIX_SHELLS: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish']);
const LOOP_KEYWORDS: ReadonlySet<string> = new Set(['for', 'while', 'until', 'select']);

const TRIVIAL_PROGRAMS: ReadonlySet<string> = new Set([
  'cd', 'pushd', 'popd', 'export', 'set', 'unset', 'source', '.', 'true', 'false', ':', 'sleep',
  'mkdir', 'touch', 'chmod', 'chown', 'ln', 'cp', 'mv', 'rm', 'rmdir', 'wait', 'trap', 'local',
  'declare', 'typeset', 'alias', 'ulimit', 'umask', 'exit', 'return', 'shopt', 'setopt',
  'echo', 'printf', 'clear', 'hash', 'read', 'test', '[', '[[', 'pwd', 'which', 'type', 'date',
  'kill', 'pkill', 'disown',
]);

const TEST_BUILD_PROGRAMS: ReadonlySet<string> = new Set([
  'pytest', 'py.test', 'vitest', 'jest', 'mocha', 'ava', 'tap', 'karma', 'jasmine',
  'playwright', 'cypress', 'tsc', 'tsgo', 'vue-tsc', 'svelte-check', 'eslint', 'biome', 'oxlint',
  'ruff', 'mypy', 'pyright', 'basedpyright', 'pylint', 'flake8', 'black', 'isort', 'prettier',
  'stylelint', 'rubocop', 'rspec', 'phpunit', 'phpstan', 'golangci-lint', 'staticcheck',
  'gotestsum', 'ginkgo', 'shellcheck', 'hadolint', 'actionlint', 'tox', 'nox', 'ctest',
  'make', 'gmake', 'ninja', 'cmake', 'meson', 'scons', 'bazel', 'bazelisk', 'buck', 'buck2',
  'gradle', 'gradlew', 'mvn', 'mvnw', 'ant', 'sbt', 'xcodebuild', 'msbuild', 'turbo', 'nx',
  'lerna', 'webpack', 'rollup', 'esbuild', 'tsup', 'unittest', 'nosetests', 'coverage', 'rustc',
  'gcc', 'g++', 'cc', 'c++', 'clang', 'clang++', 'javac', 'kotlinc', 'swiftc', 'knip', 'depcheck',
  'pre-commit', 'lefthook', 'bats', 'yamllint', 'markdownlint', 'ansible-lint', 'codespell',
  'typos', 'cargo-nextest',
]);

const SEARCH_PROGRAMS: ReadonlySet<string> = new Set(['rg', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'ugrep']);

const LISTING_PROGRAMS: ReadonlySet<string> = new Set([
  'find', 'fd', 'fdfind', 'ls', 'tree', 'du', 'eza', 'exa', 'lsd',
  'locate', 'mdfind', 'ps', 'env', 'printenv', 'lsof', 'netstat', 'ss',
]);

const FILE_READ_PROGRAMS: ReadonlySet<string> = new Set([
  'cat', 'bat', 'batcat', 'less', 'more', 'nl', 'head', 'tail', 'view',
]);

const DIFF_PROGRAMS: ReadonlySet<string> = new Set(['diff', 'colordiff', 'delta', 'difft']);

const API_JSON_PROGRAMS: ReadonlySet<string> = new Set([
  'curl', 'wget', 'http', 'https', 'xh', 'httpie', 'grpcurl', 'aws', 'gcloud', 'az', 'doctl',
]);

const JSON_PROCESSORS: ReadonlySet<string> = new Set(['jq', 'yq', 'gron', 'jaq', 'gojq']);

const HELP_PROGRAMS: ReadonlySet<string> = new Set(['man', 'tldr', 'info', 'apropos']);

const NODE_PACKAGE_MANAGERS: ReadonlySet<string> = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const NODE_INSTALL_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'install', 'i', 'add', 'ci', 'update', 'up', 'upgrade', 'remove', 'rm',
  'uninstall', 'un', 'link', 'rebuild', 'dedupe', 'prune', 'unlink',
]);
const NODE_PM_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--filter', '-F', '-C', '--dir', '--prefix', '--workspace', '--cwd',
  '--config', '--loglevel', '--reporter', '-e', '--eval', '-p', '--print',
  '--preload', '-r', '--env-file',
]);

/** npm-script / task-runner target bases treated as test/build/lint/typecheck work. */
const TEST_BUILD_SCRIPT_BASES: ReadonlySet<string> = new Set([
  'test', 'tests', 'build', 'lint', 'typecheck', 'type-check', 'types', 'tsc', 'check', 'checks',
  'compile', 'ci', 'verify', 'validate', 'e2e', 'smoke', 'scenarios', 'coverage', 'cov', 'bench',
  'format', 'fmt', 'vitest', 'jest', 'pytest', 'dist', 'bundle', 'unit', 'integration',
]);

const INSTALL_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'install', 'add', 'sync', 'lock', 'update', 'upgrade', 'download', 'uninstall', 'remove',
  'reinstall', 'create', 'tap', 'fetch', 'get', 'restore', 'resolve', 'tidy', 'pull',
]);
const INSTALL_PROGRAMS: ReadonlySet<string> = new Set([
  'pip', 'pip3', 'pipx', 'poetry', 'pdm', 'pipenv', 'hatch', 'conda', 'mamba', 'micromamba',
  'brew', 'apt', 'apt-get', 'yum', 'dnf', 'apk', 'pacman', 'zypper', 'port',
  'gem', 'bundle', 'bundler', 'composer', 'rustup', 'elan',
]);

const GIT_SUBCOMMANDS: readonly string[] = [
  'diff', 'show', 'blame', 'annotate', 'format-patch', 'range-diff', 'cat-file', 'status',
  'log', 'shortlog', 'reflog', 'whatchanged', 'ls-files', 'ls-tree', 'ls-remote', 'grep',
  'branch', 'tag', 'stash', 'remote', 'worktree', 'rev-list', 'for-each-ref', 'submodule', 'help',
];
const GIT_READ_DIFF: ReadonlySet<string> = new Set([
  'diff', 'show', 'blame', 'annotate', 'format-patch', 'range-diff', 'cat-file',
]);
const GIT_COHESIVE_DIFF: ReadonlySet<string> = new Set(['diff', 'show', 'format-patch', 'range-diff']);
const DIFF_SUMMARY_FLAGS: ReadonlySet<string> = new Set([
  '--stat', '--shortstat', '--numstat', '--name-only', '--name-status', '--summary',
  '--dirstat', '--compact-summary', '--raw', '--no-patch', '-s', '--quiet', '--brief', '-q', '--types',
]);

function basename(raw: string): string {
  const normalized = raw.replaceAll('\\', '/');
  const idx = normalized.lastIndexOf('/');
  return idx === -1 ? normalized : normalized.slice(idx + 1);
}

function normalizeProgramName(raw: string): string {
  let name = basename(raw).toLowerCase();
  if (name.endsWith('.exe')) name = name.slice(0, -4);
  // `python3.12`, `python3`, `pypy3` -> `python`
  if (name.startsWith('python') || name.startsWith('pypy')) {
    const rest = name.startsWith('python') ? name.slice(6) : name.slice(4);
    let numeric = true;
    for (const ch of rest) {
      if (!((ch >= '0' && ch <= '9') || ch === '.')) numeric = false;
    }
    if (numeric) return 'python';
  }
  return name;
}

/** Strips `@version` from a package spec (`prettier@3` -> `prettier`, `@biomejs/biome@1` -> `biome`). */
function stripPackageSpec(spec: string): string {
  let name = spec;
  if (name.startsWith('@')) {
    const slash = name.indexOf('/');
    name = slash === -1 ? name.slice(1) : name.slice(slash + 1);
  }
  const at = name.indexOf('@');
  return normalizeProgramName(at > 0 ? name.slice(0, at) : name);
}

function isRedirectionToken(token: string): boolean {
  let i = 0;
  while (i < token.length && ((token[i]! >= '0' && token[i]! <= '9') || token[i] === '&')) {
    i += 1;
  }
  const ch = token[i];
  return ch === '>' || ch === '<';
}

function isBareRedirectionOperator(token: string): boolean {
  let i = 0;
  while (i < token.length && ((token[i]! >= '0' && token[i]! <= '9') || token[i] === '&')) {
    i += 1;
  }
  const rest = token.slice(i);
  return rest === '>' || rest === '>>' || rest === '<' || rest === '>|' || rest === '<>';
}

function isAsciiIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isAsciiIdentChar(ch: string): boolean {
  return isAsciiIdentStart(ch) || (ch >= '0' && ch <= '9');
}

/** True for POSIX leading variable assignments like `FOO=1` or `t=$(cmd ...)`. */
function isEnvAssignmentToken(token: string): boolean {
  const eq = token.indexOf('=');
  if (eq <= 0) return false;
  if (!isAsciiIdentStart(token[0]!)) return false;
  for (let i = 1; i < eq; i += 1) {
    if (!isAsciiIdentChar(token[i]!)) return false;
  }
  return true;
}

/** True for POSIX shell function definition headers like `foo()`. */
function isShellFunctionDefToken(token: string): boolean {
  if (!token.endsWith('()') || token.length < 3) return false;
  if (!isAsciiIdentStart(token[0]!)) return false;
  for (let i = 1; i < token.length - 2; i += 1) {
    if (!isAsciiIdentChar(token[i]!)) return false;
  }
  return true;
}

function sanitizeProgramLabel(label: string | undefined): string | undefined {
  if (!label) return undefined;
  const trimmed = label.trim();
  if (trimmed.length === 0 || trimmed.length > 48 || trimmed.startsWith('$')) return undefined;
  for (const ch of trimmed) {
    if (
      ch === '\n' ||
      ch === '\r' ||
      ch === '|' ||
      ch === ';' ||
      ch === '(' ||
      ch === ')' ||
      ch === '<' ||
      ch === '>' ||
      ch === '='
    ) {
      return undefined;
    }
  }
  return trimmed;
}

/**
 * Quote- and subshell-aware scan returning true when a pipeline stage redirects
 * stdout (fd 1) to a file (`>`, `>>`, `>|`, `1>`, `1>>`, `&>`, `&>>`), ignoring
 * stderr redirections (`2>`, `2>&1`) and fd duplications (`>&2`, `1>&2`).
 */
function redirectsStdoutToFile(stageText: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let parenDepth = 0;
  for (let i = 0; i < stageText.length; i += 1) {
    const ch = stageText[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;
    if (ch === '$' && stageText[i + 1] === '(') {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      continue;
    }
    if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1;
      continue;
    }
    if (parenDepth > 0) continue;
    if (ch !== '>') continue;

    // Inspect prefix immediately before `>`.
    const prev = i > 0 ? stageText[i - 1] : undefined;
    const prev2 = i > 1 ? stageText[i - 2] : undefined;
    if (prev === '<' || prev === '>') continue; // `<>` or second char of `>>`
    const prevBoundary = (c: string | undefined): boolean =>
      c === undefined || c === ' ' || c === '\t' || c === '\n' || c === ';';
    let targetsStdout = false;
    if (prevBoundary(prev)) {
      targetsStdout = true; // bare `>`, `>>`, `>|`
    } else if ((prev === '1' || prev === '&') && prevBoundary(prev2)) {
      targetsStdout = true; // `1>`, `1>>`, `&>`, `&>>`
    } else if (prev === '2' && prevBoundary(prev2)) {
      targetsStdout = false; // `2>` stderr only
    } else if (prev !== undefined && prev >= '0' && prev <= '9' && prevBoundary(prev2)) {
      targetsStdout = false; // other fd (e.g. `3>`)
    } else {
      // Attached directly after a word (e.g. `foo>/tmp/x`).
      targetsStdout = true;
    }
    if (!targetsStdout) continue;

    // Advance past `>>` or `>|`.
    let after = i + 1;
    if (stageText[after] === '>' || stageText[after] === '|') after += 1;
    // Ignore fd duplications like `>&2`, `>&1`, `>&-` (keep `&> file` where `&` was BEFORE `>`).
    if (stageText[after] === '&') continue;
    return true;
  }
  return false;
}

/** Drops redirections, leading variable assignments, heredoc bodies and subshell parens. */
function cleanTokens(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    let token = tokens[i]!;
    if (token.startsWith('<<')) break; // heredoc marker: the rest is body/target text
    if (isRedirectionToken(token)) {
      if (isBareRedirectionOperator(token)) i += 1; // skip detached redirect target
      continue;
    }
    if (out.length === 0) {
      while (token.startsWith('(')) token = token.slice(1);
      if (token.length === 0) continue;
      if (isEnvAssignmentToken(token)) continue;
    }
    while (token.endsWith(')') && !token.includes('(')) token = token.slice(0, -1);
    if (token.length === 0) continue;
    out.push(token);
  }
  return out;
}

function isFlag(token: string): boolean {
  return token.length > 1 && token.startsWith('-');
}

function hasLongFlag(args: readonly string[], flag: string): boolean {
  return args.some((a) => a === flag || a.startsWith(`${flag}=`));
}

/** True when a single-dash short-flag cluster (e.g. `-laR`) contains `letter`. */
function hasShortFlag(args: readonly string[], letter: string): boolean {
  return args.some(
    (a) => a.length > 1 && a.startsWith('-') && !a.startsWith('--') && a.slice(1).includes(letter),
  );
}

function flagValue(args: readonly string[], ...names: string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    for (const name of names) {
      if (a === name) return args[i + 1];
      if (name.startsWith('--') && a.startsWith(`${name}=`)) return a.slice(name.length + 1);
      if (!name.startsWith('--') && a.startsWith(name) && a.length > name.length) {
        const rest = a.slice(name.length);
        return rest.startsWith('=') ? rest.slice(1) : rest;
      }
    }
  }
  return undefined;
}

function isAllDigits(s: string): boolean {
  if (s.length === 0) return false;
  for (const ch of s) if (ch < '0' || ch > '9') return false;
  return true;
}

function positionals(args: readonly string[], valueFlags: ReadonlySet<string>): string[] {
  const out: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (afterDoubleDash) {
      out.push(a);
      continue;
    }
    if (a === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (isFlag(a)) {
      if (valueFlags.has(a)) i += 1;
      continue;
    }
    out.push(a);
  }
  return out;
}

function hasHelpFlag(args: readonly string[]): boolean {
  if (args.includes('--help') || args.includes('-help')) return true;
  // `-h` means "human"/"no-filename" for ls/du/df/sort/grep; only trust it as the sole flag.
  return args.length <= 2 && args[args.length - 1] === '-h';
}

function looksLikeSingleFile(path: string): boolean {
  if (path === '.' || path === '..' || path.endsWith('/') || path === '-') return false;
  for (const ch of path) {
    if (ch === '*' || ch === '?' || ch === '[' || ch === '{' || ch === '$') return false;
  }
  const base = basename(path);
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1;
}

const RG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-e', '--regexp', '-f', '--file', '-g', '--glob', '--iglob', '-t', '--type', '-T', '--type-not',
  '--type-add', '-A', '-B', '-C', '--context', '--after-context', '--before-context', '-m',
  '--max-count', '-M', '--max-columns', '-j', '--threads', '-d', '--max-depth', '--sort', '--sortr',
  '--color', '--colors', '-r', '--replace', '--max-filesize', '-E', '--encoding', '--ignore-file',
  '--pre', '--pre-glob', '--path-separator',
]);
const GREP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-e', '--regexp', '-f', '--file', '-A', '-B', '-C', '-m', '--max-count', '--include',
  '--exclude', '--exclude-dir', '-d', '-D', '--label', '--color', '--colour',
]);

interface SearchShape {
  /** Recursive / multi-path / cwd-wide search without a tight file target. */
  readonly broad: boolean;
  /** Output provably bounded when this search is the producer (`-q`, or `-m`/`-c` on a targeted file). */
  readonly selfBounded: boolean;
  /** Output provably bounded when filtering a single stdin stream (`| grep -c`, `| rg -m 5`). */
  readonly downstreamBounder: boolean;
}

function analyzeSearchArgs(program: string, args: readonly string[]): SearchShape {
  const isRg = program === 'rg' || program === 'ag' || program === 'ack' || program === 'ugrep';
  const valueFlags = isRg ? RG_VALUE_FLAGS : GREP_VALUE_FLAGS;
  const pos = positionals(args, valueFlags);
  const explicitPattern =
    flagValue(args, '-e', '--regexp') !== undefined || flagValue(args, '-f', '--file') !== undefined;
  const paths = explicitPattern ? pos : pos.slice(1);
  const quiet = hasLongFlag(args, '--quiet') || hasLongFlag(args, '--silent') || hasShortFlag(args, 'q');
  const count = hasLongFlag(args, '--count') || hasShortFlag(args, 'c');
  const maxCount = flagValue(args, '-m', '--max-count');
  const hasMaxCount = maxCount !== undefined && isAllDigits(maxCount);
  const recursive =
    isRg ||
    (!isRg && (hasShortFlag(args, 'r') || hasShortFlag(args, 'R'))) ||
    hasLongFlag(args, '--recursive') ||
    hasLongFlag(args, '--dereference-recursive');
  const targeted =
    paths.length >= 1 && paths.length <= 3 && paths.every((p) => looksLikeSingleFile(p));
  const selfBounded = quiet || (targeted && (hasMaxCount || count));
  const broad = !selfBounded && !targeted && (recursive || paths.length === 0 || paths.length > 3);
  return { broad, selfBounded, downstreamBounder: quiet || count || hasMaxCount };
}

interface ResolvedProgram {
  readonly program: string;
  readonly args: readonly string[];
  readonly prefix: string;
}

const SUDO_VALUE_FLAGS: ReadonlySet<string> = new Set(['-u', '-g', '-U', '-C', '-D', '-p', '-r', '-t', '-h']);
const PREFIX_PROGRAMS: ReadonlySet<string> = new Set([
  'sudo',
  'doas',
  'time',
  'stdbuf',
  'unbuffer',
  'caffeinate',
  'chronic',
  'ionice',
  'noglob',
  'exec',
  'builtin',
  'gtimeout',
  'dotenv',
]);
const NPX_LIKE: ReadonlySet<string> = new Set(['npx', 'bunx', 'pnpx', 'uvx']);
const RUN_SUBCOMMAND_RUNNERS: ReadonlySet<string> = new Set([
  'uv',
  'poetry',
  'pipenv',
  'pdm',
  'hatch',
  'rye',
  'conda',
  'mamba',
  'micromamba',
  'bundle',
]);

/** Peels runner layers (`sudo`, `npx X`, `uv run X`, `python -m X`, `pnpm exec X`, ...). */
function resolveProgram(tokens: readonly string[]): ResolvedProgram | undefined {
  let rest = tokens;
  let prefix = '';
  for (let depth = 0; depth < 5 && rest.length > 0; depth += 1) {
    const program = normalizeProgramName(rest[0]!);
    const args = rest.slice(1);
    if (PREFIX_PROGRAMS.has(program)) {
      let i = 0;
      while (i < args.length && isFlag(args[i]!)) {
        if (program === 'sudo' && SUDO_VALUE_FLAGS.has(args[i]!)) i += 1;
        i += 1;
      }
      if (program === 'gtimeout' && i < args.length) i += 1; // duration
      if (program === 'dotenv' && args[i] === '--') i += 1;
      rest = args.slice(i);
      continue;
    }
    if (NPX_LIKE.has(program)) {
      let i = 0;
      while (i < args.length && isFlag(args[i]!)) {
        if (args[i] === '-p' || args[i] === '--package' || args[i] === '--from' || args[i] === '--with') {
          i += 1;
        }
        i += 1;
      }
      if (i >= args.length) return { program, args, prefix };
      prefix = `${program} `;
      rest = [stripPackageSpec(args[i]!), ...args.slice(i + 1)];
      continue;
    }
    if (program === 'python' && args[0] === '-m' && args[1]) {
      prefix = 'python -m ';
      rest = [stripPackageSpec(args[1]), ...args.slice(2)];
      continue;
    }
    if (RUN_SUBCOMMAND_RUNNERS.has(program)) {
      const pos = positionals(
        args,
        new Set([
          '-n',
          '--name',
          '-p',
          '--prefix',
          '--project',
          '--directory',
          '--python',
          '-e',
          '--env',
          '--extra',
          '--group',
          '--package',
        ]),
      );
      const sub = pos[0];
      if ((sub === 'run' || sub === 'exec') && pos.length > 1) {
        const subIdx = args.indexOf(sub);
        let i = subIdx + 1;
        while (i < args.length && isFlag(args[i]!)) {
          if (
            args[i] === '-n' ||
            args[i] === '--name' ||
            args[i] === '--with' ||
            args[i] === '-p' ||
            args[i] === '--env' ||
            args[i] === '--extra' ||
            args[i] === '--group' ||
            args[i] === '--package' ||
            args[i] === '--directory' ||
            args[i] === '--project' ||
            args[i] === '--python'
          ) {
            i += 1;
          }
          i += 1;
        }
        if (args[i] === '--') i += 1;
        if (i < args.length) {
          prefix = `${program} ${sub} `;
          rest = args.slice(i);
          continue;
        }
      }
      return { program, args, prefix };
    }
    if (program === 'node') {
      const nodeValFlags = new Set(['-e', '--eval', '-p', '--print', '-r', '--require', '--import', '--loader', '--conditions', '-C']);
      const pos = positionals(args, nodeValFlags);
      const script = pos[0];
      if (script) {
        const runner = resolveNodeModulesRunner(script);
        if (runner) {
          const idx = args.indexOf(script);
          prefix = 'node ';
          rest = [runner, ...args.slice(idx + 1)];
          continue;
        }
      }
      return { program, args, prefix };
    }
    if (NODE_PACKAGE_MANAGERS.has(program)) {
      const sub = nodePmSubcommand(args);
      if (sub && (sub.name === 'exec' || sub.name === 'dlx' || sub.name === 'x') && sub.index + 1 < args.length) {
        let i = sub.index + 1;
        while (i < args.length && isFlag(args[i]!)) i += 1;
        if (args[i] === '--') i += 1;
        if (i < args.length) {
          prefix = `${program} ${sub.name} `;
          rest = [stripPackageSpec(args[i]!), ...args.slice(i + 1)];
          continue;
        }
      }
      return { program, args, prefix };
    }
    return { program, args, prefix };
  }
  return undefined;
}

function stripJsScriptExtension(name: string): string {
  for (const ext of ['.mjs', '.cjs', '.js', '.ts', '.mts', '.cts']) {
    if (name.endsWith(ext) && name.length > ext.length) {
      return name.slice(0, -ext.length);
    }
  }
  return name;
}

/** Resolves `node node_modules/<pkg>/<entry>.mjs` or `node_modules/.bin/<tool>` to a known CLI tool. */
function resolveNodeModulesRunner(script: string): string | undefined {
  const normalized = script.replaceAll('\\', '/');
  const nmIdx = normalized.lastIndexOf('node_modules/');
  if (nmIdx === -1) return undefined;
  const bin = stripJsScriptExtension(normalizeProgramName(normalized));
  if (TEST_BUILD_PROGRAMS.has(bin) || SEARCH_PROGRAMS.has(bin)) return bin;
  const afterNm = normalized.slice(nmIdx + 'node_modules/'.length);
  const parts = afterNm.split('/').filter((p) => p.length > 0);
  if (parts.length === 0 || parts[0] === '.bin') return undefined;
  const pkg = (parts[0]!.startsWith('@') && parts[1] ? parts[1] : parts[0]!).toLowerCase();
  if (TEST_BUILD_PROGRAMS.has(pkg) || SEARCH_PROGRAMS.has(pkg)) return pkg;
  return undefined;
}
function nodePmSubcommand(args: readonly string[]): { name: string; index: number } | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (isFlag(a)) {
      if (NODE_PM_VALUE_FLAGS.has(a)) i += 1;
      continue;
    }
    if (a === 'workspace') {
      // `yarn workspace <name> <cmd>`
      i += 1;
      continue;
    }
    return { name: a, index: i };
  }
  return undefined;
}

function classifyScriptName(script: string | undefined): BashIntent {
  if (!script) return 'generic';
  const colon = script.indexOf(':');
  const base = (colon > 0 ? script.slice(0, colon) : script).toLowerCase();
  return TEST_BUILD_SCRIPT_BASES.has(base) ? 'test_build' : 'generic';
}

const EMPTY_STAGE_FLAGS = {
  trivial: false,
  bounder: false,
  selfBounded: false,
  selfBoundedByRange: false,
  cohesiveDiff: false,
  help: false,
  unboundedListing: false,
  broadSearch: false,
  searchTool: false,
  fileRead: false,
  jsonProcessor: false,
  failureLog: false,
  preferTail: false,
} as const;

function stage(
  program: string,
  label: string,
  intent: BashIntent,
  flags: Partial<Omit<StageInfo, 'program' | 'label' | 'intent'>> = {},
): StageInfo {
  return { program, label, intent, ...EMPTY_STAGE_FLAGS, ...flags };
}

function isTailBounded(args: readonly string[]): boolean {
  if (hasShortFlag(args, 'f') || hasShortFlag(args, 'F') || hasLongFlag(args, '--follow')) {
    return false;
  }
  const nVal = flagValue(args, '-n', '--lines');
  if (nVal !== undefined && nVal.startsWith('+')) return false;
  const cVal = flagValue(args, '-c', '--bytes');
  if (cVal !== undefined && cVal.startsWith('+')) return false;
  // POSIX `tail +100` (from line 100 to EOF) is unbounded.
  if (args.some((a) => a.startsWith('+') && isAllDigits(a.slice(1)))) return false;
  return true;
}

function classifyGit(tokens: readonly string[]): StageInfo {
  const found = findGitSubcommand(tokens, GIT_SUBCOMMANDS);
  if (!found) {
    const generic = positionals(tokens.slice(1), new Set(['-C', '-c', '--git-dir', '--work-tree']))[0];
    return stage('git', generic ? `git ${generic}` : 'git', 'generic', {
      help: hasHelpFlag(tokens.slice(1)),
    });
  }
  const sub = found.subcommand;
  const args = tokens.slice(found.index + 1);
  const label = `git ${sub}`;
  const help = sub === 'help' || hasHelpFlag(args);
  if (GIT_READ_DIFF.has(sub)) {
    const summary = args.some((a) => DIFF_SUMMARY_FLAGS.has(a) || a.startsWith('--stat='));
    return stage('git', label, 'read_diff', {
      help,
      cohesiveDiff: GIT_COHESIVE_DIFF.has(sub) && !summary,
    });
  }
  if (sub === 'help') return stage('git', label, 'generic', { help: true });
  let unboundedListing = false;
  let selfBounded = false;
  switch (sub) {
    case 'log':
    case 'reflog':
    case 'shortlog':
    case 'whatchanged':
    case 'rev-list': {
      const maxCount = flagValue(args, '-n', '--max-count');
      const numericShort = args.some((a) => a.length > 1 && a.startsWith('-') && isAllDigits(a.slice(1)));
      selfBounded = (maxCount !== undefined && isAllDigits(maxCount)) || numericShort;
      unboundedListing = !selfBounded;
      break;
    }
    case 'branch':
    case 'tag':
    case 'stash':
    case 'remote':
    case 'worktree':
    case 'submodule':
    case 'for-each-ref':
      break;
    case 'status': {
      const pathspec = positionals(args, new Set(['--untracked-files', '-u', '--ignore-submodules'])).length > 0;
      const noUntracked =
        args.includes('-uno') ||
        (hasLongFlag(args, '--untracked-files') && flagValue(args, '--untracked-files') === 'no');
      unboundedListing = !pathspec && !noUntracked;
      break;
    }
    case 'ls-files':
    case 'ls-tree':
      unboundedListing = positionals(args, new Set(['-x', '--exclude', '-X'])).length === 0;
      break;
    case 'grep': {
      const shape = analyzeSearchArgs('rg', args);
      return stage('git', label, 'search_list', {
        help,
        searchTool: true,
        broadSearch: shape.broad,
        selfBounded: shape.selfBounded,
        selfBoundedByRange: shape.selfBounded,
      });
    }
    default:
      break;
  }
  return stage('git', label, 'search_list', {
    help,
    unboundedListing,
    selfBounded,
    selfBoundedByRange: selfBounded,
  });
}

function classifyJj(tokens: readonly string[]): StageInfo {
  const args = tokens.slice(1);
  const sub = positionals(args, new Set(['-R', '--repository', '--at-op', '--at-operation', '--config', '--config-toml', '--color']))[0];
  const subIdx = sub ? args.indexOf(sub) : -1;
  const subArgs = subIdx >= 0 ? args.slice(subIdx + 1) : [];
  const label = sub ? `jj ${sub}` : 'jj';
  const help = sub === 'help' || hasHelpFlag(args);
  if (sub === 'diff' || sub === 'show' || sub === 'interdiff') {
    const summary = subArgs.some((a) => DIFF_SUMMARY_FLAGS.has(a));
    return stage('jj', label, 'read_diff', { help, cohesiveDiff: !summary });
  }
  if (sub === 'file' && subArgs[0] === 'show') {
    return stage('jj', 'jj file show', 'read_diff', { help, fileRead: true });
  }
  if (sub === 'log' || sub === 'status' || sub === 'st' || sub === 'op' || sub === 'bookmark' || sub === 'evolog' || sub === 'obslog') {
    return stage('jj', label, 'search_list', { help });
  }
  return stage('jj', label, 'generic', { help });
}

function classifyGh(tokens: readonly string[]): StageInfo {
  const args = tokens.slice(1);
  const pos = positionals(args, new Set(['-R', '--repo', '--jq', '-q', '--template', '-t', '--json']));
  const group = pos[0];
  const action = pos[1];
  const label = group ? `gh ${group}${action ? ` ${action}` : ''}` : 'gh';
  const help = group === 'help' || hasHelpFlag(args);
  if (group === 'api' || hasLongFlag(args, '--json')) return stage('gh', label, 'api_json', { help });
  if (action === 'diff') return stage('gh', label, 'read_diff', { help, cohesiveDiff: !args.includes('--name-only') });
  if (group === 'run' && action === 'view' && (hasLongFlag(args, '--log') || hasLongFlag(args, '--log-failed'))) {
    return stage('gh', label, 'test_build', { help, failureLog: hasLongFlag(args, '--log-failed') });
  }
  if (action === 'list' || group === 'search') return stage('gh', label, 'search_list', { help });
  return stage('gh', label, 'generic', { help });
}

function hasJsonOutputFlag(args: readonly string[]): boolean {
  const value = flagValue(args, '-o', '--output', '--format', '--out');
  if (value !== undefined) {
    const v = value.toLowerCase();
    if (v === 'json' || v === 'yaml' || v === 'jsonpath' || v.startsWith('json')) return true;
  }
  return args.includes('--json') || args.includes('-json') || args.includes('-ojson') || args.includes('-oyaml');
}

function classifyContainerTool(program: string, args: readonly string[]): StageInfo {
  const pos = positionals(args, new Set(['-f', '--file', '-p', '--project-name', '--context', '-H', '--host', '-n', '--namespace', '--kubeconfig', '-c', '--container', '-l', '--selector']));
  let sub = pos[0];
  let subIdx = 0;
  if ((sub === 'compose' || sub === 'buildx' || sub === 'container' || sub === 'image') && pos[1]) {
    sub = pos[1];
    subIdx = 1;
  }
  const label = sub ? `${program} ${subIdx === 1 ? `${pos[0]} ` : ''}${sub}` : program;
  const help = sub === 'help' || sub === 'explain' || hasHelpFlag(args);
  if (hasJsonOutputFlag(args) || sub === 'inspect') return stage(program, label, 'api_json', { help });
  if (sub === 'build') return stage(program, label, 'test_build', { help });
  if (sub === 'pull' || sub === 'push') return stage(program, label, 'package_install', { help });
  if (sub === 'logs') {
    const tailVal = flagValue(args, '--tail', '-n');
    const bounded = tailVal !== undefined && isAllDigits(tailVal);
    return stage(program, label, 'generic', {
      help,
      preferTail: true,
      selfBounded: bounded,
      selfBoundedByRange: bounded,
    });
  }
  if (sub === 'ps' || sub === 'images' || sub === 'ls' || sub === 'get' || sub === 'top' || sub === 'list') {
    return stage(program, label, 'search_list', { help });
  }
  return stage(program, label, 'generic', { help });
}

function classifyAdb(args: readonly string[]): StageInfo {
  const pos = positionals(args, new Set(['-s', '-H', '-P', '-L', '-t']));
  const sub = pos[0];
  const label = sub ? `adb ${sub}` : 'adb';
  const help = sub === 'help' || hasHelpFlag(args);
  if (sub === 'logcat') {
    const tVal = flagValue(args, '-t', '-T');
    const bounded = tVal !== undefined && isAllDigits(tVal);
    return stage('adb', label, 'generic', {
      help,
      preferTail: true,
      selfBounded: bounded,
      selfBoundedByRange: bounded,
    });
  }
  if (sub === 'devices') return stage('adb', label, 'search_list', { help });
  if (sub === 'install' || sub === 'install-multiple') return stage('adb', label, 'package_install', { help });
  return stage('adb', label, 'generic', { help });
}

interface ToolchainTable {
  readonly test: ReadonlySet<string>;
  readonly install: ReadonlySet<string>;
  readonly list?: ReadonlySet<string>;
  readonly json?: ReadonlySet<string>;
}

const SUBCOMMAND_TOOLCHAIN_ENTRIES: Readonly<Record<string, ToolchainTable>> = {
  cargo: {
    test: new Set(['build', 'b', 'check', 'c', 'clippy', 'test', 't', 'nextest', 'bench', 'doc', 'fmt', 'miri', 'llvm-cov', 'tarpaulin', 'udeps', 'deny', 'audit']),
    install: new Set(['install', 'add', 'update', 'fetch', 'remove', 'rm', 'vendor', 'generate-lockfile']),
    list: new Set(['tree', 'search']),
    json: new Set(['metadata', 'read-manifest']),
  },
  go: {
    test: new Set(['build', 'test', 'vet', 'generate', 'fix']),
    install: new Set(['get', 'install', 'mod', 'work']),
    list: new Set(['list', 'env']),
  },
  dotnet: {
    test: new Set(['build', 'test', 'publish', 'pack', 'format', 'msbuild']),
    install: new Set(['restore', 'add', 'tool', 'workload']),
    list: new Set(['list']),
  },
  swift: { test: new Set(['build', 'test']), install: new Set(['package']) },
  deno: {
    test: new Set(['test', 'check', 'lint', 'fmt', 'bench', 'compile', 'coverage', 'doc']),
    install: new Set(['install', 'add', 'cache', 'remove', 'outdated']),
  },
  lake: { test: new Set(['build', 'test', 'lint', 'check-test']), install: new Set(['update', 'exe-update']) },
  zig: { test: new Set(['build', 'test', 'build-exe', 'build-lib']), install: new Set(['fetch']) },
  mix: { test: new Set(['test', 'compile', 'format', 'credo', 'dialyzer']), install: new Set(['deps.get', 'deps.update']) },
  stack: { test: new Set(['build', 'test', 'bench']), install: new Set(['install', 'setup']) },
  cabal: { test: new Set(['build', 'test', 'bench', 'check']), install: new Set(['install', 'update']) },
  terraform: { test: new Set(['validate', 'fmt']), install: new Set(['init', 'get']) },
  just: { test: new Set(), install: new Set() },
  task: { test: new Set(), install: new Set() },
};
const SUBCOMMAND_TOOLCHAINS: ReadonlyMap<string, ToolchainTable> = new Map(
  Object.entries(SUBCOMMAND_TOOLCHAIN_ENTRIES),
);

function classifyToolchain(program: string, args: readonly string[]): StageInfo {
  const table = SUBCOMMAND_TOOLCHAINS.get(program)!;
  const pos = positionals(args, new Set(['-p', '--package', '-C', '--manifest-path', '--target', '--features', '-F', '-j', '--jobs', '--profile', '-o', '-tags', '-run', '-count', '-timeout', '--configuration', '-c']));
  const sub = pos[0];
  const label = sub ? `${program} ${sub}` : program;
  const help = sub === 'help' || hasHelpFlag(args);
  if (program === 'just' || program === 'task') {
    return stage(program, label, classifyScriptName(sub), { help: help || sub === '--list' || args.includes('--list') });
  }
  if (program === 'go' && sub === 'doc') return stage(program, label, 'generic', { help: true });
  if (sub && table.json?.has(sub)) return stage(program, label, 'api_json', { help });
  if (program === 'go' && sub === 'list' && args.includes('-json')) return stage(program, label, 'api_json', { help });
  if (sub && table.test.has(sub)) return stage(program, label, 'test_build', { help });
  if (sub && table.install.has(sub)) return stage(program, label, 'package_install', { help });
  if (sub && table.list?.has(sub)) {
    return stage(program, label, 'search_list', { help, unboundedListing: program === 'go' && sub === 'env' && pos.length === 1 });
  }
  return stage(program, label, 'generic', { help });
}

function classifyNodePackageManager(program: string, args: readonly string[]): StageInfo {
  if (
    program === 'bun' &&
    (hasLongFlag(args, '--eval') ||
      hasShortFlag(args, 'e') ||
      hasLongFlag(args, '--print') ||
      hasShortFlag(args, 'p'))
  ) {
    return stage('bun', 'bun -e', 'generic', { help: hasHelpFlag(args) });
  }
  const sub = nodePmSubcommand(args);
  const help = hasHelpFlag(args) || sub?.name === 'help';
  if (!sub) {
    // Bare `pnpm` / `yarn` / `bun` installs dependencies.
    return program === 'npm'
      ? stage(program, program, 'generic', { help })
      : stage(program, program, help ? 'generic' : 'package_install', { help });
  }
  const subArgs = args.slice(sub.index + 1);
  const label = `${program} ${sub.name}`;
  if (NODE_INSTALL_SUBCOMMANDS.has(sub.name)) return stage(program, label, 'package_install', { help });
  if (sub.name === 'test' || sub.name === 't' || sub.name === 'tst') {
    return stage(program, label, 'test_build', { help });
  }
  if (sub.name === 'run' || sub.name === 'run-script') {
    const script = positionals(subArgs, NODE_PM_VALUE_FLAGS)[0];
    if (program === 'bun' && script && looksLikeSingleFile(script)) {
      return stage(program, `${program} run`, 'generic', { help });
    }
    return stage(program, script ? `${program} run ${script}` : label, classifyScriptName(script), { help });
  }
  if (sub.name === 'build' && program === 'bun') return stage(program, label, 'test_build', { help });
  if (sub.name === 'outdated' || sub.name === 'audit') return stage(program, label, 'generic', { help });
  if (sub.name === 'ls' || sub.name === 'list' || sub.name === 'why') {
    return stage(program, label, 'search_list', { help });
  }
  if (sub.name === 'view' || sub.name === 'info' || sub.name === 'show') {
    return stage(program, label, hasLongFlag(subArgs, '--json') ? 'api_json' : 'generic', { help });
  }
  if (program !== 'npm') {
    // `pnpm vitest`, `yarn tsc`, `bun x`: local binaries run through the manager.
    const direct = normalizeProgramName(sub.name);
    if (TEST_BUILD_PROGRAMS.has(direct)) return stage(program, `${program} ${direct}`, 'test_build', { help });
    return stage(program, label, classifyScriptName(sub.name), { help });
  }
  return stage(program, label, 'generic', { help });
}

function classifyListing(program: string, args: readonly string[]): StageInfo {
  let unbounded = false;
  switch (program) {
    case 'find': {
      const depth = flagValue(args, '-maxdepth');
      unbounded = !(args.includes('-quit') || (depth !== undefined && isAllDigits(depth) && Number(depth) <= 1));
      break;
    }
    case 'fd':
    case 'fdfind': {
      const depth = flagValue(args, '-d', '--max-depth');
      unbounded = !(
        hasLongFlag(args, '--max-results') ||
        args.includes('-1') ||
        (depth !== undefined && isAllDigits(depth) && Number(depth) <= 1)
      );
      break;
    }
    case 'tree': {
      const level = flagValue(args, '-L');
      unbounded = !(level !== undefined && isAllDigits(level) && Number(level) <= 2);
      break;
    }
    case 'ls':
    case 'eza':
    case 'exa':
    case 'lsd':
      unbounded = hasShortFlag(args, 'R') || hasLongFlag(args, '--recursive') || hasLongFlag(args, '--tree');
      break;
    case 'du':
      unbounded = !(hasShortFlag(args, 's') || hasShortFlag(args, 'd') || hasLongFlag(args, '--max-depth') || hasLongFlag(args, '--summarize'));
      break;
    case 'ps':
      unbounded = !(hasShortFlag(args, 'p') || hasLongFlag(args, '--pid'));
      break;
    case 'env':
    case 'printenv':
      unbounded = positionals(args, new Set()).length === 0;
      break;
    default:
      unbounded = true;
  }
  return stage(program, program, 'search_list', {
    help: hasHelpFlag(args),
    unboundedListing: unbounded,
  });
}

function classifyFileReader(program: string, args: readonly string[]): StageInfo {
  const help = hasHelpFlag(args);
  if (program === 'head') {
    return stage(program, program, 'read_diff', {
      help,
      fileRead: true,
      selfBounded: true,
      selfBoundedByRange: true,
      bounder: true,
    });
  }
  if (program === 'tail') {
    const bounded = isTailBounded(args);
    return stage(program, program, 'read_diff', {
      help,
      fileRead: true,
      selfBounded: bounded,
      selfBoundedByRange: bounded,
      bounder: bounded,
      preferTail: true,
    });
  }
  return stage(program, program, 'read_diff', { help, fileRead: true });
}

function classifyDatabaseCli(program: string, args: readonly string[]): StageInfo {
  const schema = args.some((a) => a === '.schema' || a.startsWith('.schema ') || a === '.tables' || a.startsWith('\\d') || a.startsWith('PRAGMA table_info') || a.startsWith('DESCRIBE '));
  const json = args.includes('-json') || args.includes('--json') || flagValue(args, '-cmd') === '.mode json';
  return stage(program, program, json ? 'api_json' : 'generic', { help: schema || hasHelpFlag(args) });
}

/** Classifies one already-tokenized simple command (wrappers peeled, no pipes). */
function classifyStageTokens(rawTokens: readonly string[]): StageInfo | undefined {
  const tokens = cleanTokens(rawTokens);
  if (tokens.length === 0) return undefined;
  if (isShellFunctionDefToken(tokens[0]!)) {
    return stage(tokens[0]!, '', 'generic', { trivial: true });
  }
  const resolved = resolveProgram(tokens);
  if (!resolved) return undefined;
  const { program, args, prefix } = resolved;
  const withPrefix = (info: StageInfo): StageInfo =>
    prefix ? { ...info, label: `${prefix}${info.label}` } : info;

  if (TRIVIAL_PROGRAMS.has(program)) {
    return stage(program, program, 'generic', { trivial: true });
  }
  if (HELP_PROGRAMS.has(program)) return withPrefix(stage(program, program, 'generic', { help: true }));
  if (program === 'git') return withPrefix(classifyGit([program, ...args]));
  if (program === 'jj') return withPrefix(classifyJj([program, ...args]));
  if (program === 'gh') return withPrefix(classifyGh([program, ...args]));
  if (program === 'docker' || program === 'podman' || program === 'kubectl' || program === 'oc' || program === 'nerdctl') {
    return withPrefix(classifyContainerTool(program, args));
  }
  if (program === 'adb') return withPrefix(classifyAdb(args));
  if (program === 'journalctl' || program === 'dmesg') {
    const nVal = flagValue(args, '-n', '--lines');
    const bounded = nVal !== undefined && isAllDigits(nVal);
    return withPrefix(
      stage(program, program, 'generic', {
        help: hasHelpFlag(args),
        preferTail: true,
        selfBounded: bounded,
        selfBoundedByRange: bounded,
      }),
    );
  }
  if (SUBCOMMAND_TOOLCHAINS.has(program)) return withPrefix(classifyToolchain(program, args));
  if (NODE_PACKAGE_MANAGERS.has(program)) return withPrefix(classifyNodePackageManager(program, args));
  if (program === 'node' && (args.includes('--test') || args.some((a) => a.startsWith('--test=')))) {
    return withPrefix(stage(program, 'node --test', 'test_build'));
  }
  if (program === 'make' || program === 'gmake') {
    const target = positionals(args, new Set(['-C', '-f', '-j', '--directory', '--file', '--jobs']))[0];
    if (target === 'help') return withPrefix(stage(program, `${program} help`, 'generic', { help: true }));
    return withPrefix(stage(program, target ? `${program} ${target}` : program, 'test_build', { help: hasHelpFlag(args) }));
  }
  if (TEST_BUILD_PROGRAMS.has(program)) {
    if (program === 'prettier' && !args.includes('--check') && !args.includes('-c') && !args.includes('--list-different')) {
      return withPrefix(stage(program, program, 'generic', { help: hasHelpFlag(args) }));
    }
    return withPrefix(stage(program, program, 'test_build', { help: hasHelpFlag(args) }));
  }
  if (INSTALL_PROGRAMS.has(program)) {
    const sub = positionals(args, new Set(['-r', '--requirement', '-c', '--constraint', '-n', '--name', '-p', '--prefix']))[0];
    const help = hasHelpFlag(args) || sub === 'help';
    if (program === 'pip' || program === 'pip3') {
      if (sub === 'list' || sub === 'freeze') {
        return withPrefix(stage(program, `${program} ${sub}`, hasLongFlag(args, '--format') && flagValue(args, '--format') === 'json' ? 'api_json' : 'search_list', { help }));
      }
    }
    if (program === 'brew' && (sub === 'list' || sub === 'search' || sub === 'outdated')) {
      return withPrefix(stage(program, `${program} ${sub}`, 'search_list', { help }));
    }
    if (sub && INSTALL_SUBCOMMANDS.has(sub)) {
      return withPrefix(stage(program, `${program} ${sub}`, 'package_install', { help }));
    }
    if (program === 'uv' && sub === 'pip') {
      const inner = positionals(args.slice(args.indexOf('pip') + 1), new Set())[0];
      if (inner && INSTALL_SUBCOMMANDS.has(inner)) return withPrefix(stage(program, `uv pip ${inner}`, 'package_install', { help }));
    }
    return withPrefix(stage(program, sub ? `${program} ${sub}` : program, 'generic', { help }));
  }
  if (program === 'uv') {
    const sub = positionals(args, new Set(['--directory', '--project', '-p', '--python']))[0];
    const help = hasHelpFlag(args) || sub === 'help';
    if (sub === 'pip') {
      const inner = positionals(args.slice(args.indexOf('pip') + 1), new Set())[0];
      if (inner && INSTALL_SUBCOMMANDS.has(inner)) return withPrefix(stage(program, `uv pip ${inner}`, 'package_install', { help }));
      if (inner === 'list' || inner === 'freeze') return withPrefix(stage(program, `uv pip ${inner}`, 'search_list', { help }));
    }
    if (sub === 'build') return withPrefix(stage(program, 'uv build', 'test_build', { help }));
    if (sub === 'tool' || sub === 'venv' || sub === 'python' || (sub !== undefined && INSTALL_SUBCOMMANDS.has(sub))) {
      return withPrefix(stage(program, `uv ${sub}`, 'package_install', { help }));
    }
    return withPrefix(stage(program, sub ? `uv ${sub}` : 'uv', 'generic', { help }));
  }
  if (SEARCH_PROGRAMS.has(program)) {
    const shape = analyzeSearchArgs(program, args);
    return withPrefix(stage(program, program, 'search_list', {
      help: hasHelpFlag(args),
      searchTool: true,
      broadSearch: shape.broad,
      selfBounded: shape.selfBounded,
      selfBoundedByRange: shape.selfBounded,
      bounder: shape.downstreamBounder,
    }));
  }
  if (LISTING_PROGRAMS.has(program)) return withPrefix(classifyListing(program, args));
  if (program === 'sed') {
    const quiet = hasShortFlag(args, 'n') || hasLongFlag(args, '--quiet') || hasLongFlag(args, '--silent');
    const inPlace = hasShortFlag(args, 'i') || hasLongFlag(args, '--in-place');
    if (inPlace) return withPrefix(stage(program, 'sed -i', 'generic', { trivial: true }));
    return withPrefix(stage(program, quiet ? 'sed -n' : program, 'read_diff', {
      help: hasHelpFlag(args),
      fileRead: true,
      selfBounded: quiet,
      selfBoundedByRange: quiet,
      bounder: quiet,
    }));
  }
  if (FILE_READ_PROGRAMS.has(program)) return withPrefix(classifyFileReader(program, args));
  if (DIFF_PROGRAMS.has(program)) {
    const summary = args.some((a) => DIFF_SUMMARY_FLAGS.has(a));
    return withPrefix(stage(program, program, 'read_diff', { help: hasHelpFlag(args), cohesiveDiff: !summary }));
  }
  if (API_JSON_PROGRAMS.has(program)) {
    return withPrefix(stage(program, program, 'api_json', { help: hasHelpFlag(args) }));
  }
  if (JSON_PROCESSORS.has(program)) {
    return withPrefix(stage(program, program, 'api_json', { help: hasHelpFlag(args), jsonProcessor: true }));
  }
  if (program === 'sqlite3' || program === 'duckdb' || program === 'psql' || program === 'mysql') {
    return withPrefix(classifyDatabaseCli(program, args));
  }
  if (program === 'wc') {
    const files = positionals(args, new Set(['--files0-from']));
    const selfBounded = files.length <= 5;
    return withPrefix(
      stage(program, program, 'generic', {
        bounder: true,
        selfBounded,
        selfBoundedByRange: selfBounded,
        help: hasHelpFlag(args),
      }),
    );
  }
  if (program === 'cut' || program === 'uniq' || program === 'awk' || program === 'gawk' || program === 'mawk') {
    return withPrefix(stage(program, program, 'generic', { bounder: true, help: hasHelpFlag(args) }));
  }
  return withPrefix(stage(program, program, 'generic', { help: hasHelpFlag(args) }));
}

const INTENT_PRIORITY_WITHIN_PIPELINE: readonly BashIntent[] = [
  'test_build',
  'package_install',
  'api_json',
  'search_list',
  'read_diff',
  'generic',
];
const INTENT_PRIORITY_ACROSS_SEGMENTS: readonly BashIntent[] = [
  'test_build',
  'package_install',
  'read_diff',
  'api_json',
  'search_list',
  'generic',
];

function pickIntent(intents: readonly BashIntent[], order: readonly BashIntent[]): BashIntent {
  for (const candidate of order) {
    if (intents.includes(candidate)) return candidate;
  }
  return 'generic';
}

const SSH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w',
]);

/** Extracts an embedded remote shell script from `ssh host <cmd>` or `adb shell <cmd>`. */
function extractRemoteShellScript(tokens: readonly string[]): string | undefined {
  const cleaned = cleanTokens(tokens);
  if (cleaned.length < 2) return undefined;
  const head = normalizeProgramName(cleaned[0]!);
  const args = cleaned.slice(1);
  if (head === 'ssh') {
    const pos = positionals(args, SSH_VALUE_FLAGS);
    if (pos.length < 2) return undefined;
    // If the remote command was passed as a single quoted string, inspect it verbatim;
    // otherwise rejoin the remote argv tokens safely.
    return pos.length === 2 ? pos[1] : pos.slice(1).map(quoteArgvToken).join(' ');
  }
  if (head === 'adb') {
    const adbValFlags = new Set(['-s', '-H', '-P', '-L', '-t']);
    let i = 0;
    while (i < args.length && isFlag(args[i]!)) {
      if (adbValFlags.has(args[i]!)) i += 1;
      i += 1;
    }
    if (args[i] !== 'shell') return undefined;
    const remote = args.slice(i + 1).filter((t, idx) => !(idx === 0 && (t === '-t' || t === '-T' || t === '-n' || t === '-x')));
    if (remote.length === 0) return undefined;
    return remote.length === 1 ? remote[0] : remote.map(quoteArgvToken).join(' ');
  }
  return undefined;
}

/** Resolves a simple command into its innermost stage(s), recursing into `bash -c` / `zsh -lc` / `ssh` / `adb shell`. */
function analyzeStage(
  stageText: string,
  depth: number,
  isError: boolean,
): { stages: StageInfo[]; nested?: BashCommandAnalysis; viaXargs: boolean } {
  const outerTokens = shellTokenize(stageText);
  const viaXargs = outerTokens.length > 0 && (normalizeProgramName(outerTokens[0]!) === 'xargs' || normalizeProgramName(outerTokens[0]!) === 'parallel');
  let candidates: string[];
  try {
    candidates = unwrapBashCommandWrappers(stageText);
  } catch {
    candidates = [stageText];
  }
  const innermost = candidates[candidates.length - 1] ?? stageText;

  // `unwrapBashCommandWrappers` deliberately stops on `-lc "..."` payloads with `$VAR`
  // expansions (dynamic) for permission safety; for output classification we still want
  // to inspect the wrapped script (e.g. Codex `/bin/zsh -lc "export PATH=$HOME/... && pytest"`).
  if (depth < MAX_SCRIPT_DEPTH) {
    try {
      const inline = readBashInlineScript(innermost, true);
      if (inline && inline.script.length > 0 && inline.script !== innermost.trim()) {
        return { stages: [], nested: analyzeBashCommandAtDepth(inline.script, depth + 1, isError), viaXargs };
      }
    } catch {
      // Fall through to standard token classification.
    }
  }

  const innerTokens = innermost !== stageText.trim() ? shellTokenize(innermost) : outerTokens;
  if (depth < MAX_SCRIPT_DEPTH) {
    const remoteScript = extractRemoteShellScript(innerTokens);
    if (remoteScript) {
      return { stages: [], nested: analyzeBashCommandAtDepth(remoteScript, depth + 1, isError), viaXargs };
    }
  }

  if (innermost !== stageText.trim() && depth < MAX_SCRIPT_DEPTH) {
    // The innermost candidate is either a peeled simple command or an inline `sh -c` script.
    const strippedHead = candidates.length >= 2 ? shellTokenize(candidates[candidates.length - 2]!) : [];
    const fromShellC =
      strippedHead.length >= 2 &&
      POSIX_SHELLS.has(normalizeProgramName(strippedHead[0]!)) &&
      strippedHead.some((t, i) => i > 0 && t.startsWith('-') && !t.startsWith('--') && t.includes('c'));
    const outerShellC =
      outerTokens.length >= 2 &&
      POSIX_SHELLS.has(normalizeProgramName(outerTokens[0]!)) &&
      outerTokens.some((t, i) => i > 0 && t.startsWith('-') && !t.startsWith('--') && t.includes('c'));
    if (fromShellC || outerShellC || splitCommand(innermost).length > 1) {
      return { stages: [], nested: analyzeBashCommandAtDepth(innermost, depth + 1, isError), viaXargs };
    }
    const info = classifyStageTokens(innerTokens);
    return { stages: info ? [info] : [], viaXargs };
  }
  const info = classifyStageTokens(outerTokens);
  return { stages: info ? [info] : [], viaXargs };
}

function analyzePipeline(
  stageTexts: readonly string[],
  inLoop: boolean,
  depth: number,
  isError: boolean,
): PipelineInfo {
  const stages: StageInfo[] = [];
  const nestedResults: BashCommandAnalysis[] = [];
  const producerFlags: { stage: StageInfo; downstream: boolean; viaXargs: boolean }[] = [];
  const lastStageText = stageTexts[stageTexts.length - 1] ?? '';
  const outerStdoutRedirected = redirectsStdoutToFile(lastStageText);
  stageTexts.forEach((text, index) => {
    const analyzed = analyzeStage(text, depth, isError);
    if (analyzed.nested) nestedResults.push(analyzed.nested);
    for (const s of analyzed.stages) {
      stages.push(s);
      producerFlags.push({ stage: s, downstream: index > 0, viaXargs: analyzed.viaXargs });
    }
  });

  if (nestedResults.length > 0 && stages.length === 0 && nestedResults.length === 1) {
    const nested = nestedResults[0]!;
    const cleanProgram = sanitizeProgramLabel(nested.program);
    return {
      intent: nested.intent,
      ...(cleanProgram ? { program: cleanProgram } : {}),
      trivial: false,
      bounded: nested.bounded,
      boundedByRange: nested.boundedByRange,
      cohesiveDiff: nested.cohesiveDiff,
      help: nested.help,
      unboundedListing: nested.unboundedListing,
      broadSearch: nested.broadSearch,
      fileRead: nested.fileRead,
      failureLog: nested.failureLog,
      preferTail: nested.preferTail,
      stdoutRedirected: outerStdoutRedirected || nested.stdoutRedirected === true,
      inLoop,
    };
  }

  const nonTrivial = producerFlags.filter((p) => !p.stage.trivial);
  if (nonTrivial.length === 0 && nestedResults.length === 0) {
    const last = stages[stages.length - 1];
    const cleanProgram = sanitizeProgramLabel(last?.label);
    return {
      intent: 'generic',
      ...(cleanProgram ? { program: cleanProgram } : {}),
      trivial: true,
      bounded: false,
      boundedByRange: false,
      cohesiveDiff: false,
      help: false,
      unboundedListing: false,
      broadSearch: false,
      fileRead: false,
      failureLog: false,
      preferTail: false,
      stdoutRedirected: outerStdoutRedirected,
      inLoop,
    };
  }

  const producers = nonTrivial.filter((p) => !p.downstream || p.viaXargs);
  const downstream = nonTrivial.filter((p) => p.downstream && !p.viaXargs);
  const intents: BashIntent[] = [];
  for (const p of nonTrivial) {
    // Downstream non-bounding search filters (`... | grep x`) re-scope output to matches.
    if (p.downstream && !p.viaXargs && p.stage.intent === 'read_diff' && !p.stage.fileRead) continue;
    if (p.downstream && !p.viaXargs && p.stage.fileRead) continue; // `| cat`, `| head`, `| less`
    intents.push(p.stage.intent);
  }
  for (const nested of nestedResults) intents.push(nested.intent);
  const intent = pickIntent(intents, INTENT_PRIORITY_WITHIN_PIPELINE);

  const lastStage = nonTrivial[nonTrivial.length - 1];
  const downstreamBounded =
    downstream.length > 0 && lastStage !== undefined && lastStage.downstream && lastStage.stage.bounder;
  const producer = producers[0]?.stage;
  const selfBounded =
    downstream.length === 0 && producers.length > 0 && producers.every((p) => p.stage.selfBounded);
  const nestedBounded = nestedResults.length > 0 && nestedResults.every((n) => n.bounded);
  const bounded = downstreamBounded || selfBounded || (stages.length === 0 && nestedBounded);
  const boundedByRange =
    !downstreamBounded && selfBounded && producers.every((p) => p.stage.selfBoundedByRange);
  const filtered =
    downstream.some(
      (p) => p.stage.searchTool || p.stage.jsonProcessor || p.stage.intent === 'search_list',
    ) || producers.some((p) => p.downstream && p.viaXargs && p.stage.searchTool);

  const primary =
    nonTrivial.find((p) => p.stage.intent === intent && p.downstream && p.viaXargs)?.stage ??
    nonTrivial.find((p) => p.stage.intent === intent && !p.downstream)?.stage ??
    nonTrivial.find((p) => p.stage.intent === intent)?.stage ??
    producer;
  const programLabel = sanitizeProgramLabel(primary?.label ?? nestedResults[0]?.program);
  return {
    intent,
    ...(programLabel ? { program: programLabel } : {}),
    trivial: false,
    bounded,
    boundedByRange,
    cohesiveDiff:
      !filtered &&
      !downstreamBounded &&
      (producers.some((p) => p.stage.cohesiveDiff) || nestedResults.some((n) => n.cohesiveDiff)),
    help: nonTrivial.some((p) => p.stage.help) || nestedResults.some((n) => n.help),
    unboundedListing:
      !bounded &&
      !filtered &&
      (producers.some((p) => p.stage.unboundedListing) || nestedResults.some((n) => n.unboundedListing)),
    broadSearch:
      !bounded &&
      (producers.some((p) => p.stage.broadSearch || (p.viaXargs && p.stage.searchTool)) ||
        nestedResults.some((n) => n.broadSearch)),
    fileRead:
      intent === 'read_diff' &&
      producers.length > 0 &&
      producers.every((p) => p.stage.fileRead) &&
      !filtered,
    failureLog: producers.some((p) => p.stage.failureLog) || nestedResults.some((n) => n.failureLog),
    preferTail:
      (lastStage?.stage.preferTail ?? false) ||
      producers.some((p) => p.stage.preferTail) ||
      nestedResults.some((n) => n.preferTail),
    stdoutRedirected: outerStdoutRedirected,
    inLoop,
  };
}

function splitPipelines(command: string): { stages: string[]; inLoop: boolean }[] {
  // Heredoc bodies are only understood by `splitCommand`; keep its flat stage list then.
  if (command.includes('<<')) {
    return splitCommand(command).map((s) => ({ stages: [s], inLoop: false }));
  }
  let segments: string[];
  try {
    segments = splitShellSourceSegments(command, true);
  } catch {
    segments = [command];
  }
  const out: { stages: string[]; inLoop: boolean }[] = [];
  let loopDepth = 0;
  for (const segment of segments) {
    const tokens = shellTokenize(segment);
    const head = tokens[0];
    if (head !== undefined && LOOP_KEYWORDS.has(head)) loopDepth += 1;
    const stages = splitCommand(segment);
    if (stages.length > 0) out.push({ stages, inLoop: loopDepth > 0 });
    if (tokens[tokens.length - 1] === 'done') loopDepth = Math.max(0, loopDepth - 1);
  }
  return out;
}

function analyzeBashCommandAtDepth(
  command: string,
  depth: number,
  isError: boolean,
): BashCommandAnalysis {
  const empty: BashCommandAnalysis = {
    intent: 'generic',
    bounded: false,
    boundedByRange: false,
    cohesiveDiff: false,
    help: false,
    unboundedListing: false,
    broadSearch: false,
    fileRead: false,
    failureLog: false,
    preferTail: false,
  };
  const trimmed = command.trim();
  if (!trimmed) return empty;
  let pipelines: PipelineInfo[];
  try {
    pipelines = splitPipelines(trimmed).map((p) =>
      analyzePipeline(p.stages, p.inLoop, depth, isError),
    );
  } catch {
    return empty;
  }
  const allSignificant = pipelines.filter((p) => !p.trivial);
  if (allSignificant.length === 0) {
    const last = pipelines[pipelines.length - 1];
    const cleanProgram = sanitizeProgramLabel(last?.program);
    return { ...empty, ...(cleanProgram ? { program: cleanProgram } : {}) };
  }
  // When a compound command succeeded (`!isError`), pipelines whose stdout was redirected
  // to a file (`> /tmp/out.txt`) did not emit to the tool output — classify what DID emit.
  const emitting = !isError ? allSignificant.filter((p) => !p.stdoutRedirected) : allSignificant;
  const significant = emitting.length > 0 ? emitting : allSignificant;
  const allStdoutRedirected = allSignificant.every((p) => p.stdoutRedirected);

  const intent = pickIntent(
    significant.map((p) => p.intent),
    INTENT_PRIORITY_ACROSS_SEGMENTS,
  );
  const primary = significant.find((p) => p.intent === intent) ?? significant[0]!;
  const bounded = significant.every((p) => p.bounded && !p.inLoop);
  const cleanProgram = sanitizeProgramLabel(primary.program);
  return {
    intent,
    ...(cleanProgram ? { program: cleanProgram } : {}),
    bounded,
    boundedByRange: bounded && significant.every((p) => p.boundedByRange),
    cohesiveDiff: significant.some((p) => p.cohesiveDiff && p.intent === 'read_diff'),
    help: significant.some((p) => p.help),
    unboundedListing: significant.some((p) => p.unboundedListing),
    broadSearch: significant.some((p) => p.broadSearch),
    fileRead:
      intent === 'read_diff' &&
      significant.every((p) => p.intent !== 'read_diff' || p.fileRead) &&
      significant.some((p) => p.fileRead),
    failureLog: significant.some((p) => p.failureLog),
    preferTail: primary.preferTail || significant.some((p) => p.preferTail),
    ...(allStdoutRedirected ? { stdoutRedirected: true } : {}),
  };
}

/** Structural bash command analysis (wrappers, pipelines, compound statements, `sh -c`). */
export function analyzeBashCommand(command: string, isError = false): BashCommandAnalysis {
  return analyzeBashCommandAtDepth(command, 0, isError);
}

function quoteArgvToken(token: string): string {
  if (token.length === 0) return "''";
  for (const ch of token) {
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '"' || ch === "'" || ch === '\\' || ch === '$' || ch === '`' || ch === '|' || ch === '&' || ch === ';' || ch === '(' || ch === ')' || ch === '<' || ch === '>' || ch === '*' || ch === '?') {
      return `'${token.replaceAll("'", "'\\''")}'`;
    }
  }
  return token;
}

/** Extracts the shell command string from bash-like tool args (string or argv array forms). */
export function extractShellCommand(toolArgs: unknown): string | undefined {
  if (!toolArgs || typeof toolArgs !== 'object') {
    return typeof toolArgs === 'string' ? toolArgs : undefined;
  }
  const record = toolArgs as Record<string, unknown>;
  const raw = record.command ?? record.cmd ?? record.script;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw) && raw.every((t) => typeof t === 'string')) {
    const argv = raw as string[];
    if (argv.length === 3 && POSIX_SHELLS.has(normalizeProgramName(argv[0]!)) && (argv[1] === '-lc' || argv[1] === '-c')) {
      return argv[2];
    }
    return argv.map(quoteArgvToken).join(' ');
  }
  return undefined;
}

// ─────────────────────────────── Native tool hints ───────────────────────────────

function argRecord(toolArgs: unknown): Record<string, unknown> {
  return toolArgs && typeof toolArgs === 'object' && !Array.isArray(toolArgs)
    ? (toolArgs as Record<string, unknown>)
    : {};
}

function isSetArg(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function nativeReadHasExplicitRange(args: Record<string, unknown>): boolean {
  return (
    isSetArg(args.offset) ||
    isSetArg(args.limit) ||
    isSetArg(args.start_line) ||
    isSetArg(args.end_line) ||
    isSetArg(args.startLine) ||
    isSetArg(args.endLine) ||
    isSetArg(args.view_range) ||
    isSetArg(args.line_start) ||
    isSetArg(args.line_end)
  );
}

function nativeSearchHint(name: string, args: Record<string, unknown>): { hint: LimitHint; reason: LimitReason; bounded: boolean } {
  if (name === 'glob' || name === 'find' || name === 'find_files' || name === 'file_search') {
    return isSetArg(args.limit) || isSetArg(args.max_results) || isSetArg(args.maxResults)
      ? { hint: 'normal', reason: 'default', bounded: true }
      : { hint: 'tight', reason: 'broad_search', bounded: false };
  }
  if (name === 'ls' || name === 'list' || name === 'list_dir' || name === 'list_directory' || name === 'list_files') {
    const depth = typeof args.depth === 'number' ? args.depth : typeof args.max_depth === 'number' ? args.max_depth : undefined;
    const recursive = args.recursive === true || (depth !== undefined && depth > 2);
    return recursive
      ? { hint: 'tight', reason: 'unbounded_listing', bounded: false }
      : { hint: 'normal', reason: 'default', bounded: false };
  }
  const limited =
    isSetArg(args.limit) ||
    isSetArg(args.head_limit) ||
    isSetArg(args.max_results) ||
    isSetArg(args.maxResults) ||
    isSetArg(args.max_count);
  if (limited) return { hint: 'normal', reason: 'default', bounded: true };
  const outputMode = typeof args.output_mode === 'string' ? args.output_mode : undefined;
  if (outputMode === 'files_with_matches' || outputMode === 'count') {
    return { hint: 'normal', reason: 'default', bounded: false };
  }
  const path = typeof args.path === 'string' ? args.path : undefined;
  if (path && looksLikeSingleFile(path) && !isSetArg(args.glob)) {
    return { hint: 'normal', reason: 'default', bounded: false };
  }
  return { hint: 'tight', reason: 'broad_search', bounded: false };
}

// ─────────────────────────────── Top-level classifier ───────────────────────────────

function bashLimit(
  analysis: BashCommandAnalysis,
  isError: boolean,
): { hint: LimitHint; reason: LimitReason } {
  const intent = analysis.intent;
  if ((intent === 'test_build' && isError) || analysis.failureLog) {
    return { hint: 'generous', reason: 'failed_test_build' };
  }
  if (analysis.bounded) {
    return { hint: 'generous', reason: analysis.boundedByRange ? 'explicit_range' : 'pipeline_bounded' };
  }
  if (analysis.cohesiveDiff && intent === 'read_diff') {
    return { hint: 'generous', reason: 'cohesive_diff' };
  }
  if (analysis.help) return { hint: 'generous', reason: 'help_or_schema' };
  if ((intent === 'test_build' || intent === 'package_install') && !isError) {
    return { hint: 'tight', reason: 'passing_verbose_build' };
  }
  if (analysis.unboundedListing) return { hint: 'tight', reason: 'unbounded_listing' };
  if (analysis.broadSearch) return { hint: 'tight', reason: 'broad_search' };
  return { hint: 'normal', reason: 'default' };
}

function bashPreview(
  analysis: BashCommandAnalysis,
  family: ToolFamily,
  isError: boolean,
  jsonShape: JsonShape | undefined,
): PreviewStrategy {
  if (jsonShape) return 'json_structure';
  const intent = analysis.intent;
  if (intent === 'test_build' || intent === 'package_install' || isError || analysis.preferTail) {
    return 'tail_heavy';
  }
  if (intent === 'read_diff' || intent === 'search_list' || family === 'search_grep_glob' || family === 'read_file') {
    return 'head_heavy';
  }
  return 'head_tail';
}

/**
 * Classifies one tool result for admission. Pure and deterministic: identical inputs
 * always yield identical classifications (stub bytes stay reproducible for KV caching).
 */
export function classifyToolOutput(input: ClassifyToolOutputInput): ToolOutputClassification {
  const toolFamily = classifyToolFamily(input.toolName);
  const isError = input.isError === true;
  const jsonShape = input.geometry?.jsonShape;
  const args = argRecord(input.toolArgs);
  const name = normalizeToolName(input.toolName);

  switch (toolFamily) {
    case 'exempt':
      return {
        family: 'exempt',
        toolFamily,
        previewStrategy: 'head_tail',
        limitHint: 'normal',
        limitReason: 'default',
        ...(jsonShape ? { jsonShape } : {}),
      };
    case 'read_file': {
      const explicit = nativeReadHasExplicitRange(args);
      return {
        family: 'read_file',
        toolFamily,
        previewStrategy: jsonShape ? 'json_structure' : 'head_heavy',
        limitHint: explicit ? 'generous' : 'normal',
        limitReason: explicit ? 'explicit_range' : 'default',
        bounded: explicit,
        ...(jsonShape ? { jsonShape } : {}),
      };
    }
    case 'bash_shell': {
      const command = extractShellCommand(input.toolArgs);
      const analysis =
        command !== undefined ? analyzeBashCommand(command, isError) : analyzeBashCommand('', isError);
      const intent = analysis.intent;
      let family: ToolFamily = 'bash_shell';
      if (intent === 'search_list' && !analysis.bounded) family = 'search_grep_glob';
      else if (intent === 'api_json' && jsonShape) family = 'mcp_web';
      const limit = bashLimit(analysis, isError);
      return {
        family,
        toolFamily,
        bashIntent: intent,
        previewStrategy: bashPreview(analysis, family, isError, jsonShape),
        limitHint: limit.hint,
        limitReason: limit.reason,
        ...(analysis.program ? { program: analysis.program } : {}),
        bounded: analysis.bounded,
        ...(jsonShape ? { jsonShape } : {}),
      };
    }
    case 'search_grep_glob': {
      const limit = nativeSearchHint(name, args);
      return {
        family: 'search_grep_glob',
        toolFamily,
        previewStrategy: jsonShape ? 'json_structure' : 'head_heavy',
        limitHint: limit.hint,
        limitReason: limit.reason,
        bounded: limit.bounded,
        ...(jsonShape ? { jsonShape } : {}),
      };
    }
    case 'mcp_web':
    case 'task_subagent':
    case 'other':
    default:
      return {
        family: toolFamily,
        toolFamily,
        previewStrategy: jsonShape ? 'json_structure' : 'head_tail',
        limitHint: 'normal',
        limitReason: 'default',
        ...(jsonShape ? { jsonShape } : {}),
      };
  }
}
