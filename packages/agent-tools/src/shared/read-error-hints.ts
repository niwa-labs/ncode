/**
 * Minimal, deterministic error hygiene for `read`:
 * - `EISDIR`: clear message pointing the caller to glob or bash (`ls`), never
 *   auto-listing directory entries.
 * - `ENOENT`: narrow, same-directory-only suggestions (max 3, parent dir <= 500
 *   entries) plus the single parent-of-cwd prefix reroot check. Never walks
 *   the repo and never silently reads another file.
 */

import { basename, dirname, extname, isAbsolute, resolve } from 'node:path';

import type { CoreToolFs } from '../core-tools/ports.js';

const MAX_SUGGESTION_DIR_ENTRIES = 500;
const MAX_READ_SUGGESTIONS = 3;
const MIN_LEVENSHTEIN_BASENAME_LEN = 4;
const MAX_LEVENSHTEIN_DISTANCE = 2;

export function formatDirectoryReadError(displayPath: string): string {
  return `Path is a directory, not a file: ${displayPath}. Use glob or bash (ls) to inspect directory entries.`;
}

export function isDirectoryReadError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'EISDIR'
  );
}

export function isNotFoundReadError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
  );
}

/**
 * Check via `stat` whether `absolutePath` points to a directory (following
 * symlinks). Missing / unreadable paths return `null` so normal ENOENT /
 * variant-fallback behavior continues untouched.
 */
export async function checkDirectoryRead(
  absolutePath: string,
  displayPath: string,
  fs: Pick<CoreToolFs, 'stat'>,
): Promise<string | null> {
  try {
    const st = await fs.stat(absolutePath);
    return st.isDirectory() ? formatDirectoryReadError(displayPath) : null;
  } catch {
    return null;
  }
}

/**
 * Bounded Levenshtein distance: returns `maxDistance + 1` as soon as every
 * cell in the current row exceeds `maxDistance`.
 */
function boundedLevenshtein(a: string, b: string, maxDistance: number): number {
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > maxDistance) return maxDistance + 1;
  if (lenA === 0) return lenB;
  if (lenB === 0) return lenA;

  let prev = new Array<number>(lenB + 1);
  let curr = new Array<number>(lenB + 1);
  for (let j = 0; j <= lenB; j += 1) prev[j] = j;

  for (let i = 1; i <= lenA; i += 1) {
    curr[0] = i;
    let rowMin = curr[0]!;
    const charA = a.charCodeAt(i - 1);
    for (let j = 1; j <= lenB; j += 1) {
      const cost = charA === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDistance) return maxDistance + 1;
    const swap = prev;
    prev = curr;
    curr = swap;
  }
  return prev[lenB]!;
}

function splitStemAndExt(name: string): { stemLower: string; extLower: string } {
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  return { stemLower: stem.toLowerCase(), extLower: ext.toLowerCase() };
}

function formatSuggestionPath(inputPath: string, suggestedName: string): string {
  const normalized = inputPath.replaceAll('\\', '/');
  const slashIdx = normalized.lastIndexOf('/');
  if (slashIdx === -1) return suggestedName;
  const prefix = normalized.slice(0, slashIdx + 1);
  return `${prefix}${suggestedName}`;
}

async function checkCwdPrefixReroot(
  inputPath: string,
  workspaceRoot: string,
  fs: Pick<CoreToolFs, 'access'>,
): Promise<string | undefined> {
  if (!inputPath || isAbsolute(inputPath) || inputPath.startsWith('~')) return undefined;
  const normalized = inputPath.replaceAll('\\', '/').replace(/^\.\//u, '');
  const slashIdx = normalized.indexOf('/');
  if (slashIdx <= 0) return undefined;

  const firstSegment = normalized.slice(0, slashIdx);
  const cwdBase = basename(workspaceRoot);
  if (!cwdBase || firstSegment !== cwdBase) return undefined;

  const stripped = normalized.slice(slashIdx + 1);
  if (!stripped) return undefined;

  const candidateAbs = resolve(workspaceRoot, stripped);
  try {
    await fs.access(candidateAbs);
    return stripped;
  } catch {
    return undefined;
  }
}

/**
 * Compute up to 3 deterministic suggestions for a missing `read` target:
 * 1. Parent-of-cwd prefix reroot (when the relative path starts with `basename(workspaceRoot)`).
 * 2. Same-directory entries only (when parent dir exists and has <= 500 entries):
 *    - exact same basename stem with a different extension;
 *    - case-insensitive exact match;
 *    - bounded Levenshtein distance <= 2 (for basenames >= 4 chars, case-insensitive).
 */
export async function suggestReadPaths(
  inputPath: string,
  resolvedAbs: string,
  workspaceRoot: string,
  fs: Pick<CoreToolFs, 'access' | 'readdir'>,
): Promise<string[]> {
  const suggestions: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string): void => {
    if (suggestions.length >= MAX_READ_SUGGESTIONS) return;
    if (seen.has(candidate)) return;
    seen.add(candidate);
    suggestions.push(candidate);
  };

  const reroot = await checkCwdPrefixReroot(inputPath, workspaceRoot, fs);

  const sameStem: string[] = [];
  const caseExact: string[] = [];
  const fuzzy: Array<{ entry: string; distance: number }> = [];

  if (typeof fs.readdir === 'function') {
    const parentDir = dirname(resolvedAbs);
    const targetName = basename(resolvedAbs);
    if (targetName.length > 0 && parentDir !== resolvedAbs) {
      let entries: string[];
      try {
        entries = await fs.readdir(parentDir);
      } catch {
        entries = [];
      }

      if (entries.length > 0 && entries.length <= MAX_SUGGESTION_DIR_ENTRIES) {
        const targetLower = targetName.toLowerCase();
        const { stemLower: targetStemLower, extLower: targetExtLower } =
          splitStemAndExt(targetName);
        const allowFuzzy = targetLower.length >= MIN_LEVENSHTEIN_BASENAME_LEN;

        for (const entry of entries) {
          if (entry === targetName) continue;
          const entryLower = entry.toLowerCase();
          if (entryLower === targetLower) {
            caseExact.push(entry);
            continue;
          }
          const { stemLower: entryStemLower, extLower: entryExtLower } = splitStemAndExt(entry);
          if (
            targetStemLower.length > 0 &&
            entryStemLower === targetStemLower &&
            entryExtLower !== targetExtLower
          ) {
            sameStem.push(entry);
            continue;
          }
          if (allowFuzzy) {
            const distance = boundedLevenshtein(targetLower, entryLower, MAX_LEVENSHTEIN_DISTANCE);
            if (distance >= 1 && distance <= MAX_LEVENSHTEIN_DISTANCE) {
              fuzzy.push({ entry, distance });
            }
          }
        }
      }
    }
  }

  sameStem.sort((a, b) => a.localeCompare(b));
  caseExact.sort((a, b) => a.localeCompare(b));
  fuzzy.sort((a, b) => (a.distance !== b.distance ? a.distance - b.distance : a.entry.localeCompare(b.entry)));

  // Prioritized order: same-stem diff-ext -> case-insensitive exact -> cwd reroot -> Lev <= 2.
  for (const entry of sameStem) push(formatSuggestionPath(inputPath, entry));
  for (const entry of caseExact) push(formatSuggestionPath(inputPath, entry));
  if (reroot) push(reroot);
  for (const item of fuzzy) push(formatSuggestionPath(inputPath, item.entry));

  return suggestions;
}

/**
 * Append `Did you mean: ...?` to an ENOENT error when narrow suggestions are
 * available, preserving the original `code` and errno metadata.
 */
export async function enrichReadNotFoundError(
  error: unknown,
  inputPath: string,
  resolvedAbs: string,
  workspaceRoot: string,
  fs: Pick<CoreToolFs, 'access' | 'readdir'>,
): Promise<unknown> {
  if (!(error instanceof Error) || !isNotFoundReadError(error)) return error;
  const suggestions = await suggestReadPaths(inputPath, resolvedAbs, workspaceRoot, fs);
  if (suggestions.length === 0) return error;
  const enriched = new Error(`${error.message} Did you mean: ${suggestions.join(', ')}?`);
  const src = error as NodeJS.ErrnoException;
  const dst = enriched as NodeJS.ErrnoException;
  dst.code = src.code;
  if (src.errno !== undefined) dst.errno = src.errno;
  if (src.syscall !== undefined) dst.syscall = src.syscall;
  if (src.path !== undefined) dst.path = src.path;
  return enriched;
}
