/**
 * Lazy nested `AGENTS.md` / `CLAUDE.md` discovery for the file tools.
 *
 * Instructions above the Session workspace are loaded into the static prompt
 * by the Host. Files below it are found only when a `read`, `write` or `edit`
 * enters a directory, once per Session and directory, and returned as a
 * Host-owned `<system-reminder>` on the tool result. Directories are recorded
 * before reading them, so ancestors are included root-first and a directory
 * whose instructions are missing or unreadable is not retried on every call.
 */

import type { Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import type { ToolResult, ToolResultContent } from '@mavis/agent-core/tools';
import { wrapSystemReminderBlocks } from '@mavis/system-reminder';

import { open, realpath, stat } from '../shared/physical-fs.js';

const INSTRUCTION_FILENAMES = ['CLAUDE.md', 'AGENTS.md'] as const;
const PROJECT_INSTRUCTIONS_MAX_BYTES = 32 * 1024;
const MAX_SESSIONS = 512;
const MAX_DIRECTORIES_PER_SESSION = 2048;

const NESTED_INSTRUCTIONS_HEADER =
  'Directory instructions apply to files in their directory and its subdirectories; where they conflict, the deeper directory wins.';

const REMINDER_TAG_NAMES = ['system-reminder'] as const;
const REMINDER_TAG_PATTERN = tagPattern(REMINDER_TAG_NAMES);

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
): Promise<ToolResult> {
  if (!targetPath || !scope.sessionId) return result;
  try {
    const reminder = await nestedDirectoryInstructions(scope, targetPath);
    return reminder ? appendReminder(result, reminder) : result;
  } catch {
    // Instruction discovery is an enhancement; a filesystem error must not
    // turn a completed read/write/edit into a failed one.
    return result;
  }
}

async function nestedDirectoryInstructions(
  scope: NestedInstructionScope,
  targetPath: string,
): Promise<string | undefined> {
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
  return renderReminder(entries);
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
  let canonicalFile: string;
  try {
    canonicalFile = await realpath(filePath);
  } catch {
    return undefined;
  }
  if (![...allowedRoots].some((root) => isWithinRoot(root, canonicalFile))) return undefined;

  let info: Stats;
  try {
    info = await stat(canonicalFile);
  } catch {
    return undefined;
  }
  if (!info.isFile() || info.size === 0) return undefined;

  const truncated = info.size > PROJECT_INSTRUCTIONS_MAX_BYTES;
  const readLength = Math.min(info.size, PROJECT_INSTRUCTIONS_MAX_BYTES);
  const buffer = Buffer.alloc(readLength);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let offset = 0;
  try {
    handle = await open(canonicalFile, 'r');
    while (offset < readLength) {
      const { bytesRead } = await handle.read(buffer, offset, readLength - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
  } catch {
    return undefined;
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }
  const source = offset === readLength ? buffer : buffer.subarray(0, offset);
  if (source.byteLength === 0) return undefined;

  const content = truncated
    ? truncateInstructionContent(source, basename(filePath))
    : source.toString('utf8').trim();
  return content || undefined;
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

function renderReminder(entries: readonly NestedInstructionEntry[]): string {
  const blocks = entries.map(({ path, content }) =>
    [`[${escapeReminderContent(path)}]`, escapeReminderContent(content)].join('\n'),
  );
  return wrapSystemReminderBlocks([`${NESTED_INSTRUCTIONS_HEADER}\n\n${blocks.join('\n\n')}`]);
}

/** Makes every system-reminder tag in quoted file text inert. */
function escapeReminderContent(text: string): string {
  return text.replace(new RegExp(REMINDER_TAG_PATTERN, 'giu'), '<\\$1');
}

function tagPattern(names: readonly string[]): string {
  const alternatives = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|');
  return String.raw`<(\s*\/?\s*(?:${alternatives}))(?=[\s/>]|$)`;
}

function appendReminder(result: ToolResult, reminder: string): ToolResult {
  const text = result.text ? `${result.text}\n\n${reminder}` : reminder;
  const content: ToolResultContent[] = [...result.content];
  let lastTextIndex = -1;
  for (let index = content.length - 1; index >= 0; index -= 1) {
    if (content[index]?.type === 'text') {
      lastTextIndex = index;
      break;
    }
  }
  if (lastTextIndex < 0) {
    content.push({ type: 'text', text: reminder });
  } else {
    const block = content[lastTextIndex];
    if (block?.type === 'text') {
      content[lastTextIndex] = {
        ...block,
        text: block.text ? `${block.text}\n\n${reminder}` : reminder,
      };
    }
  }
  return { ...result, text, content };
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
