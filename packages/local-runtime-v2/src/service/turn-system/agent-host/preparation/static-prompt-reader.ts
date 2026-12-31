import { open, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isAgentBuiltinToolEnabled,
  resolveAgentCapabilities,
  resolveAdmittedBuiltinToolNames,
  type ResolvedAgentCapabilities,
} from '@mavis/config';
import type { SessionContext } from '@mavis/harness';
import { resolveRuntimeProcessLocale } from '@mavis/shared/runtime-i18n';

const LEGACY_AGENT_INSTRUCTIONS_FILE = '\x43\x4c\x41\x55\x44\x45.md';
const PROJECT_INSTRUCTIONS_MAX_BYTES = 32 * 1024;
const GLOBAL_INSTRUCTIONS_MAX_BYTES = 32 * 1024;

interface StaticPromptReaderLogger {
  warn(fields: Readonly<Record<string, unknown>>, message: string): void;
}

interface GlobalInstructionsPromptReader {
  readForPrompt(): Promise<string | undefined>;
}

export interface LocalStaticPromptReader {
  readBasePrompt(
    agentRole: string | undefined,
    options?: {
      readonly includeAllLayer?: boolean;
      readonly builtinCapabilities?: ResolvedAgentCapabilities;
      readonly admittedToolNames?: readonly string[];
      readonly memoryEnabled?: boolean;
      readonly memoryReadEnabled?: boolean;
      readonly memoryWriteEnabled?: boolean;
      readonly isForkedTask?: boolean;
      readonly surface?: 'interactive' | 'task-child' | 'cli';
      readonly interactiveSurface?: boolean;
    },
  ): Promise<string>;
  readSessionPrompt(input: {
    readonly sessionType: 'root' | 'branch';
    readonly agentName: string;
    readonly agentConfigDir?: string;
    readonly builtinCapabilities?: ResolvedAgentCapabilities;
    readonly admittedToolNames?: readonly string[];
    readonly memoryEnabled?: boolean;
    readonly memoryReadEnabled?: boolean;
    readonly memoryWriteEnabled?: boolean;
    readonly isForkedTask?: boolean;
    readonly surface?: 'interactive' | 'task-child' | 'cli';
    readonly interactiveSurface?: boolean;
  }): Promise<string>;
  /**
   * Instructions of `workspaceDir`; with `projectRoot` containing it, every directory from that
   * root down to `workspaceDir` contributes, root first. Nothing above `projectRoot` is read.
   */
  readProjectInstructions(workspaceDir: string, projectRoot?: string): Promise<string>;
  readGlobalInstructions?(dataDir: string): Promise<string>;
}

export interface LocalStaticPromptReaderOptions {
  /** Versioned Agent prompt root owned by local-runtime-v2 composition. */
  readonly assetsDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly logger?: StaticPromptReaderLogger;
  readonly globalInstructions?: GlobalInstructionsPromptReader;
}

export function createLocalStaticPromptReader(
  options: LocalStaticPromptReaderOptions = {},
): LocalStaticPromptReader {
  return {
    async readBasePrompt(agentRole, gates = {}) {
      const root = await requireAgentAssetsDir(options.assetsDir);
      const capabilities = gates.builtinCapabilities ?? resolveAgentCapabilities();
      const names = [
        ...(gates.includeAllLayer === false ? [] : ['prompt-base-all.md']),
        ...(shouldReadWindowsBase(options.platform, capabilities)
          ? ['prompt-base-windows.md']
          : []),
        ...(agentRole === 'orchestrator' ? [] : ['prompt-base-worker.md']),
      ];
      const layers = await Promise.all(
        names.map((name) =>
          readRequiredText(
            join(root, '_default', name),
            `Mandatory local-runtime-v2 base prompt is missing: ${name}.`,
          ),
        ),
      );
      return layers
        .map((layer) =>
          renderCapabilityTemplate(
            layer,
            capabilities,
            gates.admittedToolNames,
            gates.memoryEnabled,
            gates.memoryReadEnabled,
            gates.memoryWriteEnabled,
            gates.surface,
            gates.interactiveSurface,
            gates.isForkedTask,
          ),
        )
        .join('\n\n');
    },
    async readSessionPrompt(input) {
      const root = await requireAgentAssetsDir(options.assetsDir);
      const name =
        input.sessionType === 'root' ? 'prompt-session-root.md' : 'prompt-session-branch.md';
      const canonicalName = input.agentName === 'main' ? 'mavis' : input.agentName;
      const candidates = [
        input.agentConfigDir ? join(input.agentConfigDir, name) : undefined,
        join(root, canonicalName, name),
        join(root, '_default', name),
      ].filter((value): value is string => Boolean(value));
      for (const candidate of candidates) {
        const content = await readTextIfPresent(candidate);
        if (content !== undefined) {
          return renderCapabilityTemplate(
            content,
            input.builtinCapabilities ?? resolveAgentCapabilities(),
            input.admittedToolNames,
            input.memoryEnabled,
            input.memoryReadEnabled,
            input.memoryWriteEnabled,
            input.surface,
            input.interactiveSurface,
            input.isForkedTask,
          );
        }
      }
      throw new Error(`Mandatory local-runtime-v2 session prompt is missing: ${name}.`);
    },
    async readProjectInstructions(workspaceDir, projectRoot) {
      const directories = await instructionDirectories(workspaceDir, projectRoot);
      const layers = (
        await Promise.all(directories.map((dir) => readProjectInstruction(dir, options.logger)))
      ).filter((layer) => layer !== undefined);
      if (layers.length <= 1) return layers[0]?.content ?? '';
      return [
        'Project instructions apply from the Project root down to the working directory, root first; where they conflict, the deeper directory wins.',
        ...layers.map((layer) => `[${layer.path}]\n${layer.content}`),
      ].join('\n\n');
    },
    async readGlobalInstructions(dataDir) {
      if (options.globalInstructions)
        return (await options.globalInstructions.readForPrompt()) ?? '';
      return readBoundedTextOrEmpty(join(dataDir, 'AGENTS.md'), GLOBAL_INSTRUCTIONS_MAX_BYTES);
    },
  };
}

/** Resolves current instruction sources with the same selection and size rules as Turn assembly. */
export async function readLocalInstructionSources(input: {
  readonly workspaceDir: string;
  readonly dataDir: string;
}): Promise<readonly { readonly scope: 'global' | 'project'; readonly path: string }[]> {
  const globalPath = join(input.dataDir, 'AGENTS.md');
  const [global, project] = await Promise.all([
    readBoundedTextOrEmpty(globalPath, GLOBAL_INSTRUCTIONS_MAX_BYTES),
    readProjectInstruction(input.workspaceDir),
  ]);
  return [
    ...(global.trim() ? [{ scope: 'global' as const, path: globalPath }] : []),
    ...(project ? [{ scope: 'project' as const, path: project.path }] : []),
  ];
}

/**
 * The directory project instructions are read from, down to the Session's working directory:
 * the worktree a task runs in (it mirrors the Project root), else the registered Project the
 * creator recorded. `undefined` keeps reading the working directory alone.
 */
export function projectInstructionsRoot(
  session: Pick<SessionContext, 'projectWorkspaceDir' | 'runLocation'>,
): string | undefined {
  const location = session.runLocation;
  if (location && location.mode !== 'current') return location.resolvedDir;
  return session.projectWorkspaceDir;
}

/**
 * `workspaceDir` alone, or every directory from `projectRoot` down to it when the root
 * contains it. Both sides are compared after symlinks are resolved, so a working directory
 * that only looks inside the root never pulls in directories outside it.
 */
async function instructionDirectories(
  workspaceDir: string,
  projectRoot: string | undefined,
): Promise<readonly string[]> {
  if (!projectRoot) return [workspaceDir];
  const [dir, root] = await Promise.all([canonicalPath(workspaceDir), canonicalPath(projectRoot)]);
  const inside = relative(comparablePath(root), comparablePath(dir));
  if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    return [workspaceDir];
  }
  const directories = [dir];
  for (let depth = inside.split(sep).length; depth > 0; depth -= 1) {
    directories.unshift(dirname(directories[0] ?? dir));
  }
  return directories;
}

async function canonicalPath(directory: string): Promise<string> {
  try {
    return await realpath(directory);
  } catch {
    return resolve(directory);
  }
}

/** macOS and Windows file systems compare paths without case by default. */
function comparablePath(directory: string): string {
  return process.platform === 'darwin' || process.platform === 'win32'
    ? directory.toLowerCase()
    : directory;
}

async function readProjectInstruction(
  workspaceDir: string,
  logger?: StaticPromptReaderLogger,
): Promise<{ readonly path: string; readonly content: string } | undefined> {
  for (const name of [LEGACY_AGENT_INSTRUCTIONS_FILE, 'AGENTS.md']) {
    const path = join(workspaceDir, name);
    const content = await readProjectInstructionsOrEmpty(path, name, logger);
    if (content) return { path, content };
  }
  return undefined;
}

function shouldReadWindowsBase(
  configuredPlatform: NodeJS.Platform | undefined,
  capabilities: ResolvedAgentCapabilities,
): boolean {
  return (
    (configuredPlatform ?? process.platform) === 'win32' &&
    isAgentBuiltinToolEnabled(capabilities, 'bash')
  );
}

export function resolveRuntimeLocale(): string {
  return resolveRuntimeProcessLocale();
}

async function requireAgentAssetsDir(explicit: string | undefined): Promise<string> {
  const root = await resolveAgentAssetsDir(explicit);
  if (root) return root;
  throw new Error('Mandatory local-runtime-v2 Agent prompt asset root is missing.');
}

async function resolveAgentAssetsDir(explicit: string | undefined): Promise<string | undefined> {
  const here = dirname(fileURLToPath(import.meta.url));
  const configured = explicit?.trim();
  const candidates = configured
    ? [configured]
    : [
        resolve(here, '../../../../../assets/agents'),
        resolve(here, 'assets/agents'),
        resolve(process.cwd(), 'assets/agents'),
        resolve(here, 'assets/local-runtime-v2/agents'),
        resolve(process.cwd(), 'packages/local-runtime-v2/assets/agents'),
        resolve(process.cwd(), 'assets/local-runtime-v2/agents'),
      ];
  for (const candidate of candidates) {
    if (await isDirectory(candidate)) return candidate;
  }
  return undefined;
}

const PROJECT_INSTRUCTIONS_BOUNDED_READ_BYTES = PROJECT_INSTRUCTIONS_MAX_BYTES * 2;

async function readBoundedLeadingBytes(filePath: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    let offset = 0;
    while (offset < maxBytes) {
      const { bytesRead } = await handle.read(buffer, offset, maxBytes - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

async function readFullProjectInstructions(
  filePath: string,
  filename: string,
  logger: StaticPromptReaderLogger | undefined,
): Promise<string> {
  const source = await readFile(filePath);
  const normalized = Buffer.from(source.toString('utf8').trim(), 'utf8');
  if (normalized.byteLength === 0) return '';
  if (normalized.byteLength <= PROJECT_INSTRUCTIONS_MAX_BYTES) {
    return normalized.toString('utf8');
  }
  return formatTruncatedProjectInstructions(normalized, source.byteLength, filename, logger);
}

function formatTruncatedProjectInstructions(
  normalized: Buffer,
  originalBytes: number,
  filename: string,
  logger: StaticPromptReaderLogger | undefined,
): string {
  const content = truncateProjectInstructions(normalized, filename);
  logger?.warn(
    {
      filename,
      originalBytes,
      injectedBytes: Buffer.byteLength(content, 'utf8'),
      maxBytes: PROJECT_INSTRUCTIONS_MAX_BYTES,
    },
    'Project instructions exceeded the prompt budget and were truncated',
  );
  return content;
}

async function readProjectInstructionsOrEmpty(
  filePath: string,
  filename: string,
  logger: StaticPromptReaderLogger | undefined,
): Promise<string> {
  try {
    const fileStat = await stat(filePath);
    if (!fileStat.isFile() || fileStat.size === 0) return '';
    if (fileStat.size <= PROJECT_INSTRUCTIONS_BOUNDED_READ_BYTES) {
      return await readFullProjectInstructions(filePath, filename, logger);
    }

    // Oversized file fast-path: read only a bounded leading slice instead of pulling megabytes
    // into the Node heap during concurrent turn/recovery startups.
    const headBuffer = await readBoundedLeadingBytes(
      filePath,
      PROJECT_INSTRUCTIONS_BOUNDED_READ_BYTES,
    );
    const decodedHead = decodeUtf8Prefix(headBuffer, headBuffer.byteLength).trimStart();
    const normalizedHead = Buffer.from(decodedHead, 'utf8');
    if (normalizedHead.byteLength <= PROJECT_INSTRUCTIONS_MAX_BYTES) {
      // Leading whitespace consumed most of the bounded window; read full file to preserve trim semantics.
      return await readFullProjectInstructions(filePath, filename, logger);
    }
    return formatTruncatedProjectInstructions(normalizedHead, fileStat.size, filename, logger);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

function truncateProjectInstructions(source: Buffer, filename: string): string {
  const separator = '\n\n';
  const notice = [
    `[${filename} content truncated by local-runtime-v2 to fit the ${PROJECT_INSTRUCTIONS_MAX_BYTES}-byte UTF-8 project instructions budget.`,
    `Read the source ${filename} file directly when the omitted instructions are needed.]`,
  ].join('\n');
  const contentBudget =
    PROJECT_INSTRUCTIONS_MAX_BYTES - Buffer.byteLength(separator + notice, 'utf8');
  const prefix = decodeUtf8Prefix(source, contentBudget).trimEnd();
  const lastNewline = prefix.lastIndexOf('\n');
  const completePrefix =
    lastNewline >= Math.floor(prefix.length * 0.8)
      ? prefix.slice(0, lastNewline).trimEnd()
      : prefix;
  return `${completePrefix}${separator}${notice}`;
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

async function readBoundedTextOrEmpty(filePath: string, maxBytes: number): Promise<string> {
  try {
    const info = await stat(filePath);
    if (info.size > maxBytes) return '';
    const content = await readFile(filePath, 'utf8');
    return Buffer.byteLength(content, 'utf8') <= maxBytes ? content.trim() : '';
  } catch {
    return '';
  }
}

function renderCapabilityTemplate(
  template: string,
  capabilities: ResolvedAgentCapabilities,
  admittedToolNames?: readonly string[],
  memoryEnabled?: boolean,
  memoryReadEnabled?: boolean,
  memoryWriteEnabled?: boolean,
  surface?: 'interactive' | 'task-child' | 'cli',
  interactiveSurface?: boolean,
  isForkedTask?: boolean,
): string {
  const admitted = new Set(admittedToolNames ?? resolveAdmittedBuiltinToolNames(capabilities));
  const memoryPolicyAllows = memoryReadEnabled !== false || memoryWriteEnabled !== false;
  const interactive =
    (surface !== 'task-child' || isForkedTask === true) && interactiveSurface !== false;
  const requestedMemory = (memoryEnabled ?? capabilities.features.mavis) && memoryPolicyAllows;
  const memoryTool = admittedToolNames === undefined ? requestedMemory : admitted.has('memory');
  const context = {
    features: capabilities.features,
    tools: {
      ...Object.fromEntries([...admitted].map((toolName) => [toolName, true])),
      task:
        capabilities.features.delegation &&
        (admittedToolNames === undefined
          ? capabilities.tools === undefined ||
            ['task_query', 'task_output', 'task_stop'].some((name) => admitted.has(name))
          : admitted.has('task')),
      memory: memoryTool,
    },
    memory: {
      enabled: requestedMemory && memoryTool && interactive,
    },
    skills: { mavis: capabilities.features.mavis },
    surface: {
      interactive,
      taskChild: surface === 'task-child' && isForkedTask !== true,
      cli: surface === 'cli',
    },
  };
  return renderConditionalBlocks(template, context);
}

function renderConditionalBlocks(
  template: string,
  context: Readonly<Record<string, unknown>>,
): string {
  let output = '';
  let cursor = 0;
  while (cursor < template.length) {
    const open = /\{\{#(if|unless)\s+([A-Za-z][A-Za-z0-9_.]*)\}\}/gu;
    open.lastIndex = cursor;
    const match = open.exec(template);
    if (!match) {
      output += template.slice(cursor);
      break;
    }
    output += template.slice(cursor, match.index);
    const start = match.index + match[0].length;
    const parsed = parseConditional(template, start);
    if (!parsed) {
      output += template.slice(match.index);
      break;
    }
    const truthy = readContextPath(context, match[2] ?? '') === true;
    const keep = match[1] === 'unless' ? !truthy : truthy;
    output += renderConditionalBlocks(keep ? parsed.content : parsed.alternate, context);
    cursor = parsed.end;
  }
  return output;
}

function parseConditional(
  template: string,
  contentStart: number,
): { readonly content: string; readonly alternate: string; readonly end: number } | undefined {
  let depth = 1;
  let mainEnd = -1;
  let alternateStart = -1;
  let scan = contentStart;
  const token = /\{\{\s*(\/if|\/unless|else|#if\s+[^}]+|#unless\s+[^}]+)\}\}/gu;
  token.lastIndex = scan;
  for (let match = token.exec(template); match; match = token.exec(template)) {
    const value = match[1]?.trim() ?? '';
    if (value.startsWith('#if') || value.startsWith('#unless')) {
      depth += 1;
    } else if (value === `/if` || value === `/unless`) {
      depth -= 1;
      if (depth === 0) {
        const closeIndex = match.index;
        return {
          content: template.slice(contentStart, mainEnd >= 0 ? mainEnd : closeIndex),
          alternate: alternateStart >= 0 ? template.slice(alternateStart, closeIndex) : '',
          end: match.index + match[0].length,
        };
      }
    } else if (value === 'else' && depth === 1 && mainEnd < 0) {
      mainEnd = match.index;
      alternateStart = match.index + match[0].length;
    }
    scan = token.lastIndex;
  }
  return undefined;
}

function readContextPath(context: Readonly<Record<string, unknown>>, path: string): unknown {
  let current: unknown = context;
  for (const segment of path.split('.')) {
    if (!current || typeof current !== 'object') return undefined;
    current = Reflect.get(current, segment);
  }
  return current;
}

async function readRequiredText(filePath: string, message: string): Promise<string> {
  const content = await readTextIfPresent(filePath);
  if (content === undefined) throw new Error(message);
  return content;
}

async function readTextIfPresent(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function isDirectory(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isDirectory();
  } catch {
    return false;
  }
}
