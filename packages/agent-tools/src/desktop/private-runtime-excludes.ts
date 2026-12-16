import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  LEGACY_MINIMAX_DIR_BASENAME,
  resolveNcodeHome,
} from '@mavis/shared/ncode-paths';

export interface PrivateRuntimeExcludeOptions {
  /** Override case-insensitivity detection (used by unit tests). */
  caseInsensitive?: boolean;
  /** Override platform fallback (used by unit tests). */
  platform?: NodeJS.Platform;
  /** Override home directory for default root resolution (used by unit tests). */
  homeDir?: string;
}

const RIPGREP_GLOB_META_RE = /[\\*?[\]{}]/gu;
const MAX_ANCESTOR_DEPTH = 64;

/**
 * Symbol attached to tool execution context when a host wrapper overrides
 * `privateRuntimeRoots` without replacing a coordinator-guarded tool wrapper.
 */
export const PRIVATE_RUNTIME_ROOTS_CONTEXT_SYMBOL = Symbol.for(
  'ncode.agentTools.privateRuntimeRoots',
);

export function readContextPrivateRuntimeRoots(ctx: unknown): readonly string[] | undefined {
  if (!ctx || typeof ctx !== 'object') return undefined;
  const value = (ctx as Record<PropertyKey, unknown>)[PRIVATE_RUNTIME_ROOTS_CONTEXT_SYMBOL];
  return Array.isArray(value) ? (value as readonly string[]) : undefined;
}

/**
 * Resolve deduplicated private runtime root directories to exclude from
 * ancestor `grep` / `glob` traversals.
 *
 * Always includes `~/.minimax` alongside any caller-provided roots (such as
 * Ncode's active `dataDir`: `~/.ncode`, `~/.ncode-<profile>`, etc.). When no
 * explicit roots are provided, also includes `MINIMAX_DATA_DIR`,
 * `MAVIS_DATA_DIR`, and `~/.ncode`.
 */
export function resolvePrivateRuntimeRoots(
  privateRuntimeRoots?: readonly string[],
  homeDir?: string,
): string[] {
  const effectiveHome = homeDir ?? os.homedir();
  const candidates: string[] = [];
  if (privateRuntimeRoots && privateRuntimeRoots.length > 0) {
    for (const root of privateRuntimeRoots) {
      const trimmed = root?.trim();
      if (trimmed) candidates.push(path.resolve(trimmed));
    }
  } else {
    for (const envRoot of [
      process.env.NCODE_DATA_DIR,
      process.env.MINIMAX_DATA_DIR,
      process.env.MAVIS_DATA_DIR,
    ]) {
      const trimmed = envRoot?.trim();
      if (trimmed) candidates.push(path.resolve(trimmed));
    }
  }
  if (effectiveHome) {
    candidates.push(resolveNcodeHome(homeDir));
    candidates.push(path.resolve(effectiveHome, LEGACY_MINIMAX_DIR_BASENAME));
  }
  return Array.from(new Set(candidates));
}

/**
 * Build ripgrep `--glob` / `--iglob` exclusion arguments for every private
 * runtime root that is a strict descendant of `searchDir`.
 *
 * If `searchDir` is already AT or INSIDE a private runtime root (meaning the
 * user explicitly targeted/approved searching inside it), that root is NOT
 * excluded.
 */
export function buildPrivateRuntimeExcludeArgs(
  searchDir: string,
  privateRuntimeRoots?: readonly string[],
  options: PrivateRuntimeExcludeOptions = {},
): string[] {
  const roots = resolvePrivateRuntimeRoots(privateRuntimeRoots, options.homeDir);
  if (roots.length === 0) return [];

  const searchDirLexical = path.resolve(searchDir);
  const searchDirReal = safeRealpath(searchDirLexical);
  const caseInsensitive =
    options.caseInsensitive ??
    detectCaseInsensitiveDir(searchDirReal ?? searchDirLexical, options.platform);
  const flag = caseInsensitive ? '--iglob' : '--glob';

  const seenRelKeys = new Set<string>();
  const args: string[] = [];

  const addRelativeExclude = (rawRel: string): void => {
    const posixRel = toPosixRelative(rawRel);
    if (!posixRel || posixRel === '.' || posixRel.startsWith('../') || posixRel === '..') {
      return;
    }
    const dedupeKey = caseInsensitive ? posixRel.toLowerCase() : posixRel;
    if (seenRelKeys.has(dedupeKey)) return;
    seenRelKeys.add(dedupeKey);
    const escaped = escapeRipgrepGlob(posixRel);
    args.push(flag, `!/${escaped}`, flag, `!/${escaped}/**`);
  };

  for (const root of roots) {
    const rootLexical = path.resolve(root);
    const rootReal = safeRealpathOrExistingParent(rootLexical);

    // If the caller explicitly targeted at or inside this private root, do not
    // hide its own contents.
    if (
      isSameOrDescendant(searchDirLexical, rootLexical, caseInsensitive) ||
      (searchDirReal !== undefined &&
        rootReal !== undefined &&
        isSameOrDescendant(searchDirReal, rootReal, caseInsensitive))
    ) {
      continue;
    }

    if (isStrictDescendant(rootLexical, searchDirLexical, caseInsensitive)) {
      addRelativeExclude(path.relative(searchDirLexical, rootLexical));
    }

    if (
      searchDirReal !== undefined &&
      rootReal !== undefined &&
      isStrictDescendant(rootReal, searchDirReal, caseInsensitive)
    ) {
      addRelativeExclude(path.relative(searchDirReal, rootReal));
    }
  }

  return args;
}

export function escapeRipgrepGlob(value: string): string {
  return value.replace(RIPGREP_GLOB_META_RE, '\\$&');
}

function toPosixRelative(rel: string): string {
  return rel.replaceAll('\\', '/').replace(/^\/+|\/+$/gu, '');
}

function normalizeForComparison(filePath: string, caseInsensitive: boolean): string {
  const normalized = path.resolve(filePath);
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

function isSameOrDescendant(target: string, ancestor: string, caseInsensitive: boolean): boolean {
  const normTarget = normalizeForComparison(target, caseInsensitive);
  const normAncestor = normalizeForComparison(ancestor, caseInsensitive);
  const rel = path.relative(normAncestor, normTarget);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function isStrictDescendant(target: string, ancestor: string, caseInsensitive: boolean): boolean {
  const normTarget = normalizeForComparison(target, caseInsensitive);
  const normAncestor = normalizeForComparison(ancestor, caseInsensitive);
  const rel = path.relative(normAncestor, normTarget);
  return rel !== '' && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel);
}

function safeRealpath(targetPath: string): string | undefined {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return undefined;
  }
}

function safeRealpathOrExistingParent(targetPath: string): string | undefined {
  const direct = safeRealpath(targetPath);
  if (direct !== undefined) return direct;

  const missingSegments: string[] = [];
  let cursor = path.resolve(targetPath);
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missingSegments.push(path.basename(cursor));
    cursor = parent;
    const resolved = safeRealpath(cursor);
    if (resolved !== undefined) {
      return path.join(resolved, ...missingSegments.reverse());
    }
  }
  return undefined;
}

function flipAsciiCase(value: string): string | undefined {
  let flipped = '';
  let changed = false;
  for (const ch of value) {
    const lower = ch.toLowerCase();
    const upper = ch.toUpperCase();
    if (lower !== upper) {
      flipped += ch === lower ? upper : lower;
      changed = true;
    } else {
      flipped += ch;
    }
  }
  return changed ? flipped : undefined;
}

function detectCaseInsensitiveDir(dir: string, platform?: NodeJS.Platform): boolean {
  const fallbackPlatform = platform ?? process.platform;
  const fallback = fallbackPlatform === 'win32' || fallbackPlatform === 'darwin';

  let cursor = path.resolve(dir);
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    const parent = path.dirname(cursor);
    const base = path.basename(cursor);
    if (parent === cursor || !base) break;
    const flipped = flipAsciiCase(base);
    if (flipped) {
      try {
        const origStat = fs.statSync(cursor);
        try {
          const flippedStat = fs.statSync(path.join(parent, flipped));
          return origStat.dev === flippedStat.dev && origStat.ino === flippedStat.ino;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code === 'ENOENT' || code === 'ENOTDIR') return false;
          return fallback;
        }
      } catch {
        cursor = parent;
        continue;
      }
    }
    cursor = parent;
  }

  return fallback;
}
