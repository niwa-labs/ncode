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
 *
 * `bash` is checked against the same roots and names by
 * `protected-service-bash.ts`.
 */

import path from 'node:path';
import {
  LEGACY_MINIMAX_DIR_BASENAME,
  NCODE_DURABLE_DIR_BASENAME,
  NCODE_PROFILES_DIR_BASENAME,
  resolveNcodeHome,
} from '@mavis/shared/ncode-paths';
import { resolveExistingPath } from './fs-permission.js';
import { isSameResolvedPath } from './path-identity.js';

/** File tools whose target is checked. `bash` has its own check against the same roots. */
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
  NCODE_DURABLE_DIR_BASENAME,
]);

/** First-level files that hold service state. */
const SERVICE_STATE_FILES: ReadonlySet<string> = new Set([
  'local-runtime.auth.json',
  'codex-auth.json',
  'permission.json',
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
  /**
   * When true, every path at or below this root is protected (used for
   * `~/.ncode-durable` and the active daemon control root, which hold only
   * runtime databases, CAS blobs, sockets and locks).
   */
  readonly wholeTree?: boolean;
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
  /** Additional whole-tree durable control roots (e.g. `~/.ncode-durable-<profile>`). */
  readonly durableRoots?: readonly string[];
};

/** Whether `toolName` is one of the file tools whose targets are always checked. */
export function isProtectedServiceWriteTool(toolName: string): boolean {
  return PROTECTED_SERVICE_WRITE_TOOLS.has(toolName);
}

/**
 * The roots that hold service state: the active data directory, `~/.ncode`
 * (covering every profile under `profiles/<name>/` and `<NCODE_HOME>/durable`),
 * legacy `~/.minimax`, and any additional whole-tree durable control roots,
 * without duplicates.
 */
export function protectedServiceRoots(
  dataDir: string,
  homeDir: string,
  durableRoots: readonly string[] = [],
): ProtectedServiceRoot[] {
  const ncodeHome = homeDir ? resolveNcodeHome(homeDir) : '';
  const dataCandidates = [
    dataDir,
    ncodeHome,
    homeDir ? path.join(homeDir, LEGACY_MINIMAX_DIR_BASENAME) : '',
  ]
    .filter((root) => Boolean(root))
    .map((root) => path.resolve(root));
  const uniqueDataRoots = dataCandidates
    .filter(
      (root, index) => dataCandidates.findIndex((other) => isSameResolvedPath(other, root)) === index,
    )
    .map((resolvedRoot): ProtectedServiceRoot => ({
      resolvedRoot,
      canonicalRoot: resolveExistingPath(resolvedRoot),
    }));

  const durableCandidates = [
    ncodeHome ? path.join(ncodeHome, NCODE_DURABLE_DIR_BASENAME) : '',
    ...durableRoots,
  ]
    .filter((root) => Boolean(root))
    .map((root) => path.resolve(root));
  const uniqueDurableResolved = durableCandidates.filter(
    (root, index) =>
      durableCandidates.findIndex((other) => isSameResolvedPath(other, root)) === index,
  );
  // Drop any durable root already nested inside a broader durable root (such as
  // `~/.ncode-durable/dd-<hash>` when `~/.ncode-durable` is already protected).
  const minimalDurableRoots = uniqueDurableResolved
    .filter(
      (root) =>
        !uniqueDurableResolved.some(
          (other) => !isSameResolvedPath(other, root) && isPathAtOrWithin(other, root),
        ),
    )
    .map((resolvedRoot): ProtectedServiceRoot => ({
      resolvedRoot,
      canonicalRoot: resolveExistingPath(resolvedRoot),
      wholeTree: true,
    }));

  return [...uniqueDataRoots, ...minimalDurableRoots];
}

/**
 * The roots of one request, with the exact targets the runtime issued for it.
 * A candidate that is one of those targets is never protected; the ordinary
 * pipeline decides about it. The file-tool rule and the bash rule share it,
 * so there is one list of roots and one exemption.
 */
export type ProtectedServiceMatcher = {
  readonly roots: readonly ProtectedServiceRoot[];
  /** Whether `candidate`, as written or with its links resolved, is a target the runtime issued. */
  isTrusted(candidate: string, canonical?: string): boolean;
  /**
   * The root whose protected state `candidate` lies in, as written or with
   * its links resolved, or `undefined` when it is none of them.
   */
  rootFor(candidate: string, canonical?: string): ProtectedServiceRoot | undefined;
};

export function protectedServiceMatcher(
  dataDir: string,
  homeDir: string,
  trustedExactWritePaths: readonly string[] = [],
  durableRoots: readonly string[] = [],
): ProtectedServiceMatcher {
  const roots = protectedServiceRoots(dataDir, homeDir, durableRoots);
  const trusted = trustedExactWritePaths.map((trustedPath) => path.resolve(trustedPath));
  const isTrusted = (candidate: string, canonical: string = candidate): boolean =>
    trusted.some(
      (trustedPath) =>
        isSameResolvedPath(trustedPath, candidate) || isSameResolvedPath(trustedPath, canonical),
    );
  return {
    roots,
    isTrusted,
    rootFor(candidate, canonical = candidate) {
      if (isTrusted(candidate, canonical)) return undefined;
      return roots.find((root) =>
        root.wholeTree
          ? isPathAtOrWithin(root.resolvedRoot, candidate) ||
            isPathAtOrWithin(root.canonicalRoot, canonical)
          : isProtectedServicePath(root.resolvedRoot, candidate) ||
            isProtectedServicePath(root.canonicalRoot, canonical),
      );
    },
  };
}

/**
 * Whether `candidatePath` is `rootDirectory` itself or lies below it.
 * Uses the win32 path API for a drive-letter root, matching `isProtectedServicePath`.
 */
function isPathAtOrWithin(rootDirectory: string, candidatePath: string): boolean {
  const pathApi = /^[A-Za-z]:[\\/]/.test(rootDirectory) ? path.win32 : path;
  const relativePath = pathApi.relative(rootDirectory, candidatePath);
  return (
    relativePath === '' ||
    (relativePath !== '..' &&
      !relativePath.startsWith(`..${pathApi.sep}`) &&
      !pathApi.isAbsolute(relativePath))
  );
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

  const matcher = protectedServiceMatcher(
    input.dataDir,
    input.homeDir,
    input.trustedExactWritePaths,
    input.durableRoots,
  );

  for (const field of TARGET_FIELDS) {
    const target = input.toolInput[field];
    if (typeof target !== 'string' || !target) continue;

    for (const candidate of candidatePaths(target, input.relativeBases, input.homeDir)) {
      const canonical = resolveExistingPath(candidate);
      const matched = matcher.rootFor(candidate, canonical);
      if (matched) return { rootDirectory: matched.resolvedRoot };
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
  return formatRefusal(toolName, rootDirectory, 'this path is', '');
}

/**
 * The refusal for a bash command that would change protected service state.
 * Besides the directory it says why a command that only names the path next
 * to a write is refused.
 */
export function formatProtectedServiceBashRefusal(rootDirectory: string): string {
  return formatRefusal(
    'bash',
    rootDirectory,
    'this command targets',
    ' A command or script that names it next to a file-writing call counts as writing it.',
  );
}

function formatRefusal(
  toolName: string,
  rootDirectory: string,
  subject: string,
  commandNote: string,
): string {
  return (
    `Local hard safety policy blocked ${toolName}: ${subject} the running Ncode app's own state ` +
    `under "${rootDirectory}" (its databases, sign-in credentials, session history or ` +
    'background-task records). No Session may write, move or delete it, in any permission mode, ' +
    `and no rule can allow it.${commandNote} Reading it is fine: to work on a copy, copy it out ` +
    'with one plain cp, Copy-Item or robocopy command and point the script at the copy. Do not ' +
    'try another way to change it; if the user needs it changed, ask them to quit Ncode and do ' +
    'it themselves.'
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

function matchesServiceFileName(segment: string, expected: string): boolean {
  return /[*?[]/.test(segment)
    ? globToRegExp(segment).test(expected)
    : segment.toLowerCase() === expected;
}

function isProtectedServiceName(segments: readonly string[]): boolean {
  const [first] = segments;
  if (!first) return false;

  if (/[*?[]/.test(first)) {
    const pattern = globToRegExp(first);
    if (SERVICE_STATE_NAMES.some((name) => pattern.test(name))) return true;
    return (
      segments.length === 3 &&
      pattern.test('agents') &&
      matchesServiceFileName(segments[2]!, 'permission.json')
    );
  }

  const name = first.toLowerCase();
  if (name === NCODE_PROFILES_DIR_BASENAME && segments.length >= 3) {
    return isProtectedServiceName(segments.slice(2));
  }
  if (name === 'v2') {
    return !V2_WRITABLE_PREFIXES.some((prefix) =>
      prefix.every((segment, index) => segments[index + 1]?.toLowerCase() === segment),
    );
  }
  if (name === 'agents' && segments.length === 3) {
    return matchesServiceFileName(segments[2]!, 'permission.json');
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
