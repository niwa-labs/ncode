/**
 * The runtime's own service state: the paths a write, edit or append is
 * always refused for.
 *
 * Only the names listed here are protected inside each root, so the assets
 * the runtime hands the agent (skills, memory, plans, an agent's workspace)
 * stay writable. The owner of the ordinary permission pipeline calls this
 * ahead of it, so no permission mode, rule or plugin hook can allow the write.
 *
 * Port of the MiniMax Code 0.7.8 protected-state rule. The reference matches
 * the literal target only; here `~` is expanded and symlinks are resolved
 * too, because the built-in file tools do both.
 */

import path from 'node:path';
import { resolveExistingPath } from './fs-permission.js';
import { isSameResolvedPath } from './path-identity.js';

/** File tools whose target is checked. `bash` gets its own check. */
const PROTECTED_SERVICE_WRITE_TOOLS: ReadonlySet<string> = new Set(['write', 'edit', 'append']);

/** Input fields that carry a file tool's target. Each of them is checked. */
const TARGET_FIELDS: readonly string[] = ['path', 'file_path', 'filePath'];

/** First-level directories that hold service state. */
const SERVICE_STATE_DIRECTORIES: ReadonlySet<string> = new Set([
  'v2',
  'auth',
  'background-tasks',
  'run',
  'cli-auth',
  'mcp-oauth',
  'credentials',
]);

/** First-level files that hold service state. */
const SERVICE_STATE_FILES: ReadonlySet<string> = new Set([
  'local-runtime.auth.json',
  'codex-auth.json',
]);

/** First-level database files, besides any `*.sqlite` / `*.db` side file. */
const SERVICE_STATE_DATABASES: readonly string[] = [
  'runtime-state.sqlite',
  'runtime-state.sqlite-wal',
  'sqlite.db',
  'sqlite.db-shm',
];

const DATABASE_FILE_PATTERN = /\.(?:sqlite|db)(?:-wal|-shm|-journal)?$/i;

/** A glob target is refused when it matches any of these names. */
const SERVICE_STATE_NAMES: readonly string[] = [
  ...SERVICE_STATE_DIRECTORIES,
  ...SERVICE_STATE_FILES,
  ...SERVICE_STATE_DATABASES,
];

/** Sub-trees of `v2` the runtime lets the agent write. */
const V2_WRITABLE_PREFIXES: readonly (readonly string[])[] = [
  ['observability'],
  ['sqlite', 'backups'],
  ['plugin-dev'],
  ['plugin-data'],
  ['hook-data'],
];

export type ProtectedServiceRoot = {
  readonly resolvedRoot: string;
  /** `resolvedRoot` with symlinks resolved, so an alias cannot hide the root. */
  readonly canonicalRoot: string;
};

export type ProtectedServiceWriteInput = {
  readonly toolName: string;
  readonly toolInput: Readonly<Record<string, unknown>>;
  readonly dataDir: string;
  readonly homeDir: string;
  /** Directories a relative target is resolved against: the Session workspace and its run location. */
  readonly relativeBases: readonly string[];
  /** Exact files the runtime issued to the caller; a target that is one of them is not refused. */
  readonly trustedExactWritePaths?: readonly string[];
};

/** Whether `toolName` is one of the file tools whose targets are always checked. */
export function isProtectedServiceWriteTool(toolName: string): boolean {
  return PROTECTED_SERVICE_WRITE_TOOLS.has(toolName);
}

/** The roots that hold service state: the data directory and `~/.minimax`, without duplicates. */
export function protectedServiceRoots(dataDir: string, homeDir: string): ProtectedServiceRoot[] {
  const roots = [dataDir, path.join(homeDir, '.minimax')]
    .filter((root) => Boolean(root))
    .map((root) => path.resolve(root));
  return roots
    .filter((root, index) => roots.findIndex((other) => isSameResolvedPath(other, root)) === index)
    .map((resolvedRoot) => ({ resolvedRoot, canonicalRoot: resolveExistingPath(resolvedRoot) }));
}

/**
 * Whether `candidatePath` is a protected name inside `rootDirectory`.
 *
 * Only the first-level name is examined: a protected directory is protected
 * with everything below it, a protected file only as a direct child of the
 * root. The comparison is lexical and case-insensitive.
 */
export function isProtectedServicePath(rootDirectory: string, candidatePath: string): boolean {
  // A drive-letter root needs the win32 path API even on another host, so a
  // Windows-shaped target still matches.
  const pathApi = /^[A-Za-z]:[\\/]/.test(rootDirectory) ? path.win32 : path;
  const relativePath = pathApi.relative(rootDirectory, candidatePath);
  if (
    relativePath === '..' ||
    relativePath.startsWith(`..${pathApi.sep}`) ||
    pathApi.isAbsolute(relativePath)
  ) {
    return false;
  }
  return isProtectedServiceName(relativePath.split(/[\\/]+/).filter(Boolean));
}

/**
 * The root whose service state this call targets, or `undefined` when it is
 * not a write, edit or append into protected state.
 *
 * Every `path` / `file_path` / `filePath` target is checked, as written and
 * with symlinks resolved, against each root. Like the private-runtime guards,
 * this follows a link only while its target exists. A target that is exactly
 * a file the runtime issued (`trustedExactWritePaths`, e.g. the Plan
 * document) is left to the ordinary pipeline.
 */
export function protectedServiceWrite(
  input: ProtectedServiceWriteInput,
): { readonly rootDirectory: string } | undefined {
  if (!isProtectedServiceWriteTool(input.toolName)) return undefined;

  const trusted = (input.trustedExactWritePaths ?? []).map((trustedPath) =>
    path.resolve(trustedPath),
  );

  for (const root of protectedServiceRoots(input.dataDir, input.homeDir)) {
    for (const field of TARGET_FIELDS) {
      const target = input.toolInput[field];
      if (typeof target !== 'string' || !target) continue;

      for (const candidate of candidatePaths(target, input.relativeBases, input.homeDir)) {
        const canonical = resolveExistingPath(candidate);
        if (
          trusted.some(
            (trustedPath) =>
              isSameResolvedPath(trustedPath, candidate) ||
              isSameResolvedPath(trustedPath, canonical),
          )
        ) {
          continue;
        }
        if (
          isProtectedServicePath(root.resolvedRoot, candidate) ||
          isProtectedServicePath(root.canonicalRoot, canonical)
        ) {
          return { rootDirectory: root.resolvedRoot };
        }
      }
    }
  }

  return undefined;
}

/**
 * The refusal for a protected-service write. It names the protected directory
 * and what to do instead, because a deny is the last thing the tool call hears.
 */
export function formatProtectedServiceWriteRefusal(
  toolName: string,
  rootDirectory: string,
): string {
  return (
    `Local hard safety policy blocked ${toolName}: this path is the running Ncode app's own state ` +
    `under "${rootDirectory}" (its databases, sign-in credentials, session history or ` +
    'background-task records). No Session may write, move or delete it, in any permission mode, ' +
    'and no rule can allow it. Reading it is fine: to work on a copy, copy it out with one plain ' +
    'cp, Copy-Item or robocopy command and point the script at the copy. Do not try another way ' +
    'to change it; if the user needs it changed, ask them to quit Ncode and do it themselves.'
  );
}

/**
 * Where a target string can land: itself when absolute, else under every
 * base. `~` is expanded the way `validatePath` expands it for the fs tools.
 */
function candidatePaths(
  target: string,
  relativeBases: readonly string[],
  homeDir: string,
): string[] {
  const expanded =
    target === '~'
      ? homeDir
      : target.startsWith('~/')
        ? path.join(homeDir, target.slice(2))
        : target;
  if (path.isAbsolute(expanded)) return [path.resolve(expanded)];
  return relativeBases.filter((base) => Boolean(base)).map((base) => path.resolve(base, expanded));
}

function isProtectedServiceName(segments: readonly string[]): boolean {
  const [first] = segments;
  if (!first) return false;

  if (/[*?[]/.test(first)) {
    const pattern = globToRegExp(first);
    return SERVICE_STATE_NAMES.some((name) => pattern.test(name));
  }

  const name = first.toLowerCase();
  if (name === 'v2') {
    return !V2_WRITABLE_PREFIXES.some((prefix) =>
      prefix.every((segment, index) => segments[index + 1]?.toLowerCase() === segment),
    );
  }
  return (
    SERVICE_STATE_DIRECTORIES.has(name) ||
    (segments.length === 1 && (SERVICE_STATE_FILES.has(name) || DATABASE_FILE_PATTERN.test(first)))
  );
}

/** `*` and `?` become wildcards, `[` and `]` stay a class, anything else is literal. */
function globToRegExp(glob: string): RegExp {
  const source = glob
    .split('')
    .map((char) => {
      if (char === '*') return '.*';
      if (char === '?') return '.';
      if (char === '[' || char === ']') return char;
      return char.replace(/[.+^$(){}|\\]/g, '\\$&');
    })
    .join('');
  try {
    return new RegExp(`^${source}$`, 'i');
  } catch {
    // A broken pattern matches every name: refuse rather than allow.
    return /^/;
  }
}
