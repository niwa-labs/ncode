import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

/** Typed repository mutation tools used to track workspace edit progress & pre-mutation gates. */
export const REPO_MUTATION_TOOLS: ReadonlySet<string> = new Set([
  'edit',
  'write',
  'multi_edit',
  'apply_patch',
  'write_file',
  'edit_file',
  'patch',
]);

/** Ephemeral scratch roots excluded when determining whether a mutation targets the workspace repo. */
export const SCRATCH_ROOTS: readonly string[] = [
  '/tmp',
  '/private/tmp',
  '/var/folders',
  '/private/var/folders',
  resolve(tmpdir()),
];

const PATCH_ACTION_PREFIXES = ['Update File:', 'Add File:', 'Delete File:'] as const;

export function isRepositoryMutationToolName(toolName: string | undefined): boolean {
  if (!toolName) return false;
  return REPO_MUTATION_TOOLS.has(toolName.trim().toLowerCase());
}

/**
 * Resolves symlinks (such as macOS `/tmp` -> `/private/tmp`) on the longest
 * existing ancestor so paths inside a symlinked workspace still match it even
 * when the target file does not yet exist on disk.
 */
function canonicalizePath(targetPath: string): string {
  const resolved = resolve(targetPath);
  const trailing: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return trailing.length > 0 ? join(real, ...trailing.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolved;
      trailing.push(relative(parent, current));
      current = parent;
    }
  }
}

export function isUnderRoot(targetPath: string, root: string): boolean {
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(targetPath);
  const rel = relative(resolvedRoot, resolvedTarget);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isPathInsideWorkspace(targetPath: string, workspaceDir: string | undefined): boolean {
  if (!workspaceDir || !workspaceDir.trim()) return false;
  const resolvedWs = resolve(workspaceDir);
  const resolvedTarget = isAbsolute(targetPath)
    ? resolve(targetPath)
    : resolve(resolvedWs, targetPath);
  if (isUnderRoot(resolvedTarget, resolvedWs)) return true;
  return isUnderRoot(canonicalizePath(resolvedTarget), canonicalizePath(resolvedWs));
}

function isScratchPath(targetPath: string, workspaceDir: string | undefined): boolean {
  const trimmed = targetPath.trim();
  if (!trimmed) return false;
  if (isPathInsideWorkspace(trimmed, workspaceDir)) {
    return false;
  }
  const resolvedTarget =
    isAbsolute(trimmed) || !workspaceDir?.trim()
      ? resolve(trimmed)
      : resolve(workspaceDir, trimmed);
  return SCRATCH_ROOTS.some((root) => isUnderRoot(resolvedTarget, root));
}

function extractPatchHeaderPath(rawLine: string): string | undefined {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (line.startsWith('***')) {
    const afterStars = line.slice(3);
    if (afterStars.length === 0 || (afterStars[0] !== ' ' && afterStars[0] !== '\t')) {
      return undefined;
    }
    const rest = afterStars.trimStart();
    for (const prefix of PATCH_ACTION_PREFIXES) {
      if (rest.startsWith(prefix)) {
        const candidate = rest.slice(prefix.length).trim();
        return candidate.length > 0 ? candidate : undefined;
      }
    }
    return undefined;
  }
  if (line.startsWith('+++')) {
    const afterPluses = line.slice(3);
    if (afterPluses.length === 0 || (afterPluses[0] !== ' ' && afterPluses[0] !== '\t')) {
      return undefined;
    }
    const rest = afterPluses.trimStart();
    let tokenEnd = rest.length;
    for (let i = 0; i < rest.length; i += 1) {
      const ch = rest[i]!;
      if (ch === ' ' || ch === '\t') {
        tokenEnd = i;
        break;
      }
    }
    let candidate = rest.slice(0, tokenEnd);
    if (candidate.startsWith('b/')) {
      candidate = candidate.slice(2);
    }
    if (!candidate || candidate === '/dev/null') return undefined;
    return candidate;
  }
  return undefined;
}

/**
 * Extracts deduplicated target file paths from structured file-mutation tool arguments
 * (`edit`, `write`, `multi_edit`, `apply_patch`, `patch`, etc.), including standard
 * `*** Update/Add/Delete File:` and unified `+++ b/...` headers in patch payloads.
 */
export function extractMutationTargetPaths(toolName: string, args: unknown): readonly string[] {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
  const rec = args as Record<string, unknown>;
  const paths: string[] = [];
  const add = (val: unknown): void => {
    if (typeof val === 'string' && val.trim().length > 0) {
      paths.push(val.trim());
    }
  };
  add(rec.file_path);
  add(rec.path);
  add(rec.target_file);
  add(rec.filePath);

  if (Array.isArray(rec.edits)) {
    for (const item of rec.edits) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const entry = item as Record<string, unknown>;
        add(entry.file_path);
        add(entry.path);
        add(entry.target_file);
        add(entry.filePath);
      }
    }
  }

  const normalizedTool = toolName.trim().toLowerCase();
  if (normalizedTool === 'apply_patch' || normalizedTool === 'patch') {
    for (const key of ['patch', 'input', 'diff', 'content'] as const) {
      const text = rec[key];
      if (typeof text !== 'string') continue;
      for (const rawLine of text.split('\n')) {
        const extracted = extractPatchHeaderPath(rawLine);
        if (extracted) add(extracted);
      }
    }
  }

  return [...new Set(paths)];
}

/**
 * Returns true iff `targetPaths` is non-empty and every target resolves strictly under a
 * scratch root (e.g. `/tmp/...`) outside `workspaceDir`.
 */
export function isScratchOnlyMutation(
  targetPaths: readonly string[],
  workspaceDir: string | undefined,
): boolean {
  if (targetPaths.length === 0) return false;
  return targetPaths.every((p) => isScratchPath(p, workspaceDir));
}

/**
 * Returns true iff `toolName` is a typed repository mutation tool whose targets are not
 * exclusively scratch paths outside `workspaceDir`.
 */
export function isWorkspaceRepoMutation(
  toolName: string | undefined,
  args: unknown,
  workspaceDir: string | undefined,
): boolean {
  if (!isRepositoryMutationToolName(toolName)) return false;
  const targetPaths = extractMutationTargetPaths(toolName!, args);
  if (targetPaths.length === 0) return true;
  return !isScratchOnlyMutation(targetPaths, workspaceDir);
}
