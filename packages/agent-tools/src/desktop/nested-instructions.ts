/**
 * Lazy nested `AGENTS.md` / `CLAUDE.md` discovery for the file tools.
 *
 * Instructions above the Session workspace are loaded into the static prompt
 * by the Host. Files below it are found only when a `read`, `write` or `edit`
 * enters a directory, once per Session and directory, and attached to the tool
 * result under the host-private `HOST_TOOL_REMINDERS` symbol (never appended
 * to the model-visible text or content). Ingress renders those reminders
 * itself after escaping untrusted tool output. Directories are recorded before
 * reading them, so ancestors are included root-first and a directory whose
 * instructions are missing or unreadable is not retried on every call.
 */

import { constants } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import {
  attachHostToolReminders,
  toolResultIsError,
  type HostToolReminder,
  type ToolResult,
} from '@mavis/agent-core/tools';
import { escapeQuotedTags } from '@mavis/system-reminder';
import { isSensitivePath } from '@mavis/shared/sensitive-paths';

import { checkBlockedDeviceRead } from '../shared/read-guards.js';
import { open, realpath, stat } from '../shared/physical-fs.js';

const INSTRUCTION_FILENAMES = ['CLAUDE.md', 'AGENTS.md'] as const;
const PROJECT_INSTRUCTIONS_MAX_BYTES = 32 * 1024;
const MAX_SESSIONS = 512;
const MAX_DIRECTORIES_PER_SESSION = 2048;

const NESTED_INSTRUCTIONS_HEADER =
  'Directory instructions apply to files in their directory and its subdirectories; where they conflict, the deeper directory wins.';
const NESTED_INSTRUCTIONS_REMINDER_KIND = 'nested-directory-instructions';

const REMINDER_HOST_TAGS = ['system-reminder'] as const;

/** One session's directories whose instructions were already resolved. */
const seenDirsBySession = new Map<string, Set<string>>();

export interface NestedInstructionScope {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  /** Additional project folders; their own root instructions count as local. */
  readonly workspaceRoots?: readonly string[];
}

interface InstructionRoot {
  readonly path: string;
  readonly includeRoot: boolean;
}

interface CandidateDirectory {
  readonly path: string;
  readonly roots: Set<string>;
}

interface NestedInstructionEntry {
  readonly path: string;
  readonly content: string;
}

/**
 * Adds the instructions of directories this operation newly entered to the
 * tool result. Never changes or fails the operation itself.
 */
export async function appendNestedDirectoryInstructions(
  result: ToolResult,
  scope: NestedInstructionScope,
  targetPath: string | undefined,
  signal?: AbortSignal,
): Promise<ToolResult> {
  if (!targetPath || !scope.sessionId) return result;
  // A rejected or aborted operation must neither inject instructions nor
  // consume the once-per-session directory record: the next successful call
  // has to be able to deliver them.
  if (toolResultIsError(result) || signal?.aborted) return result;
  try {
    const reminder = await nestedDirectoryInstructions(scope, targetPath);
    return reminder ? attachHostToolReminders(result, [reminder]) : result;
  } catch {
    // Instruction discovery is an enhancement; a filesystem error must not
    // turn a completed read/write/edit into a failed one.
    return result;
  }
}

async function nestedDirectoryInstructions(
  scope: NestedInstructionScope,
  targetPath: string,
): Promise<HostToolReminder | undefined> {
  const roots = await instructionRoots(scope);
  if (roots.length === 0) return undefined;
  const directory = await targetInstructionDirectory(targetPath);
  const eligible = eligibleDirectories(directory, roots);
  if (eligible.size === 0) return undefined;

  const seen = seenDirsForSession(scope.sessionId);
  const pending: CandidateDirectory[] = [];
  for (const candidate of [...eligible.values()].sort(compareCandidateDepth)) {
    const key = comparablePath(candidate.path);
    if (seen.has(key)) continue;
    // Record before the async reads so concurrent calls in one Session cannot
    // inject the same directory twice.
    seen.add(key);
    pending.push(candidate);
  }
  boundSeenDirectories(seen);
  if (pending.length === 0) return undefined;

  const entries = (
    await Promise.all(
      pending.map((candidate) => readDirectoryInstruction(candidate.path, candidate.roots)),
    )
  ).filter((entry): entry is NestedInstructionEntry => entry !== undefined);
  if (entries.length === 0) return undefined;
  return {
    kind: NESTED_INSTRUCTIONS_REMINDER_KIND,
    header: NESTED_INSTRUCTIONS_HEADER,
    sections: entries.map(({ path, content }) => ({
      label: escapeQuotedTags(path, REMINDER_HOST_TAGS),
      text: escapeQuotedTags(content, REMINDER_HOST_TAGS),
    })),
  };
}

async function instructionRoots(scope: NestedInstructionScope): Promise<InstructionRoot[]> {
  const requested = [
    { path: scope.workspaceRoot, includeRoot: false },
    ...(scope.workspaceRoots ?? []).map((path) => ({ path, includeRoot: true })),
  ];
  const roots: InstructionRoot[] = [];
  const seen = new Set<string>();
  for (const request of requested) {
    if (!request.path) continue;
    const canonical = await canonicalDirectoryPath(request.path);
    const key = comparablePath(canonical);
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push({ path: canonical, includeRoot: request.includeRoot });
  }
  return roots;
}

async function targetInstructionDirectory(targetPath: string): Promise<string> {
  const absolute = resolve(targetPath);
  let directory = dirname(absolute);
  try {
    if ((await stat(absolute)).isDirectory()) directory = absolute;
  } catch {
    // A target that does not exist yet is still a file path.
  }
  return canonicalDirectoryPath(directory);
}

function eligibleDirectories(
  canonicalDirectory: string,
  roots: readonly InstructionRoot[],
): Map<string, CandidateDirectory> {
  const eligible = new Map<string, CandidateDirectory>();
  for (const root of roots) {
    if (!isWithinRoot(root.path, canonicalDirectory)) continue;
    for (const directory of instructionChain(root, canonicalDirectory)) {
      const key = comparablePath(directory);
      const existing = eligible.get(key);
      if (existing) existing.roots.add(root.path);
      else eligible.set(key, { path: directory, roots: new Set([root.path]) });
    }
  }
  return eligible;
}

/**
 * Directories from the root down to `canonicalDirectory`. The primary
 * workspace root itself is skipped because the static prompt already loads
 * it; an additional project folder's root is included because nothing else
 * loads it.
 */
function instructionChain(root: InstructionRoot, canonicalDirectory: string): string[] {
  const chain: string[] = [];
  let current = canonicalDirectory;
  while (comparablePath(current) !== comparablePath(root.path)) {
    const parent = dirname(current);
    if (parent === current) return [];
    chain.unshift(current);
    current = parent;
    if (!isWithinRoot(root.path, current)) return [];
  }
  if (root.includeRoot) chain.unshift(root.path);
  return chain;
}

async function readDirectoryInstruction(
  directory: string,
  allowedRoots: ReadonlySet<string>,
): Promise<NestedInstructionEntry | undefined> {
  for (const filename of INSTRUCTION_FILENAMES) {
    const filePath = join(directory, filename);
    const content = await readInstructionFile(filePath, allowedRoots);
    if (content) return { path: filePath, content };
  }
  return undefined;
}

async function readInstructionFile(
  filePath: string,
  allowedRoots: ReadonlySet<string>,
): Promise<string | undefined> {
  if (checkBlockedDeviceRead(filePath) || isSensitivePath(filePath)) return undefined;
  let canonicalFile: string;
  try {
    canonicalFile = await realpath(filePath);
  } catch {
    return undefined;
  }
  if (![...allowedRoots].some((root) => isWithinRoot(root, canonicalFile))) return undefined;
  // A symlinked instruction file could target a read-denied secret or a
  // binary/other file the read tool would refuse; only read the literal file.
  if (comparablePath(canonicalFile) !== comparablePath(resolve(filePath))) return undefined;
  if (isSensitivePath(canonicalFile)) return undefined;

  const flags =
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(canonicalFile, flags);
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0) return undefined;
    const truncated = info.size > PROJECT_INSTRUCTIONS_MAX_BYTES;
    const readLength = Math.min(info.size, PROJECT_INSTRUCTIONS_MAX_BYTES);
    const buffer = Buffer.alloc(readLength);
    let offset = 0;
    while (offset < readLength) {
      const { bytesRead } = await handle.read(buffer, offset, readLength - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const source = offset === readLength ? buffer : buffer.subarray(0, offset);
    if (source.byteLength === 0) return undefined;
    const content = truncated
      ? truncateInstructionContent(source, basename(filePath))
      : source.toString('utf8').trim();
    return content || undefined;
  } catch {
    return undefined;
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }
}

function truncateInstructionContent(source: Buffer, filename: string): string {
  const separator = '\n\n';
  const notice = [
    `[${filename} content truncated by the local runtime to fit the ${PROJECT_INSTRUCTIONS_MAX_BYTES}-byte UTF-8 directory instructions budget.`,
    `Read the source ${filename} file directly when the omitted instructions are needed.]`,
  ].join('\n');
  const contentBudget =
    PROJECT_INSTRUCTIONS_MAX_BYTES - Buffer.byteLength(separator + notice, 'utf8');
  let prefix = decodeUtf8Prefix(source, contentBudget).trimEnd();
  const lastNewline = prefix.lastIndexOf('\n');
  if (lastNewline >= Math.floor(prefix.length * 0.8)) {
    prefix = prefix.slice(0, lastNewline).trimEnd();
  }
  return `${prefix}${separator}${notice}`;
}

function decodeUtf8Prefix(source: Buffer, maxBytes: number): string {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const endExclusive = Math.min(source.byteLength, maxBytes);
  const minimumEnd = Math.max(0, endExclusive - 3);
  for (let end = endExclusive; end >= minimumEnd; end -= 1) {
    try {
      return decoder.decode(source.subarray(0, end));
    } catch {
      // A UTF-8 code point spans at most four bytes, so only the boundary tail
      // can be incomplete after applying the byte cap.
    }
  }
  return '';
}

function compareCandidateDepth(a: CandidateDirectory, b: CandidateDirectory): number {
  const depth = a.path.split(sep).length - b.path.split(sep).length;
  return depth !== 0 ? depth : a.path.localeCompare(b.path);
}

function seenDirsForSession(sessionId: string): Set<string> {
  const existing = seenDirsBySession.get(sessionId);
  if (existing) {
    seenDirsBySession.delete(sessionId);
    seenDirsBySession.set(sessionId, existing);
    return existing;
  }
  if (seenDirsBySession.size >= MAX_SESSIONS) {
    const oldest = seenDirsBySession.keys().next().value;
    if (oldest !== undefined) seenDirsBySession.delete(oldest);
  }
  const created = new Set<string>();
  seenDirsBySession.set(sessionId, created);
  return created;
}

function boundSeenDirectories(seen: Set<string>): void {
  while (seen.size > MAX_DIRECTORIES_PER_SESSION) {
    const oldest = seen.values().next().value;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
}

async function canonicalDirectoryPath(directory: string): Promise<string> {
  const absolute = resolve(directory);
  const missing: string[] = [];
  let current = absolute;
  while (true) {
    try {
      const canonical = await realpath(current);
      return missing.length === 0 ? canonical : resolve(canonical, ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.push(basename(current));
      current = parent;
    }
  }
}

function isWithinRoot(root: string, candidate: string): boolean {
  const inside = relative(comparablePath(root), comparablePath(candidate));
  return (
    inside === '' || (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside))
  );
}

/** macOS and Windows file systems compare paths without case by default. */
function comparablePath(value: string): string {
  return process.platform === 'darwin' || process.platform === 'win32'
    ? value.toLowerCase()
    : value;
}
