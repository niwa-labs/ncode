/**
 * Digest-pinned approval store for workspace `.mcp.json` servers.
 *
 * Persisted at `<dataDir>/mcp/project-approvals.json` (0700 dir, 0600 file),
 * mutated atomically under a cross-process `proper-lockfile` lock. Fails closed
 * on corrupt, invalid-version, or oversized files so every server requires
 * fresh approval.
 */
import { chmod, mkdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { McpRuntimeLogger } from '@mavis/mcp/runtime/types';
import lockfile from 'proper-lockfile';
import { replaceFileAtomically } from '../../infra/file/jsonl.js';

const APPROVAL_STORE_VERSION = 1;
const MAX_STATE_BYTES = 4 * 1024 * 1024;
export const MAX_APPROVED_PROJECTS = 500;
export const MAX_APPROVED_SERVERS_PER_PROJECT = 256;
const SHA256_HEX = /^[0-9a-f]{64}$/;

const LOCK_OPTIONS = {
  realpath: false,
  stale: 10_000,
  retries: { retries: 100, factor: 1, minTimeout: 50, maxTimeout: 50 },
} as const;

export interface ProjectApprovalRecord {
  servers: Record<string, string>;
  serverOrder: string[];
  updatedAtMs: number;
}

interface ProjectApprovalsFile {
  version: typeof APPROVAL_STORE_VERSION;
  projects: Record<string, ProjectApprovalRecord>;
}

export interface ProjectMcpApprovalStoreOptions {
  readonly nowMs?: () => number;
  readonly logger?: McpRuntimeLogger;
}

export class ProjectMcpApprovalStore {
  private readonly nowMs: () => number;
  private readonly logger: McpRuntimeLogger | undefined;

  constructor(
    private readonly dataDir: () => string,
    options: ProjectMcpApprovalStoreOptions = {},
  ) {
    this.nowMs = options.nowMs ?? Date.now;
    this.logger = options.logger;
  }

  get directory(): string {
    return join(resolve(this.dataDir()), 'mcp');
  }

  get filePath(): string {
    return join(this.directory, 'project-approvals.json');
  }

  async getApprovedDigests(realRoot: string): Promise<Map<string, string>> {
    const state = await this.readState();
    const record = Object.hasOwn(state.projects, realRoot) ? state.projects[realRoot] : undefined;
    if (!record) return new Map();
    return new Map(Object.entries(record.servers));
  }

  async isApproved(realRoot: string, serverName: string, entryDigest: string): Promise<boolean> {
    if (!SHA256_HEX.test(entryDigest)) return false;
    const state = await this.readState();
    const record = Object.hasOwn(state.projects, realRoot) ? state.projects[realRoot] : undefined;
    if (!record || !Object.hasOwn(record.servers, serverName)) return false;
    return record.servers[serverName] === entryDigest;
  }

  async approve(realRoot: string, serverName: string, entryDigest: string): Promise<void> {
    if (!SHA256_HEX.test(entryDigest)) {
      throw new Error('Invalid project MCP entry digest.');
    }
    await this.withLock(async (assertHeld) => {
      const state = await this.readState();
      const now = this.nowMs();
      const existing: ProjectApprovalRecord = Object.hasOwn(state.projects, realRoot)
        ? state.projects[realRoot]!
        : { servers: Object.create(null), serverOrder: [], updatedAtMs: now };
      existing.servers[serverName] = entryDigest;
      existing.serverOrder = existing.serverOrder.filter((name) => name !== serverName);
      existing.serverOrder.push(serverName);
      while (existing.serverOrder.length > MAX_APPROVED_SERVERS_PER_PROJECT) {
        const evicted = existing.serverOrder.shift();
        if (evicted !== undefined) delete existing.servers[evicted];
      }
      existing.updatedAtMs = now;
      state.projects[realRoot] = existing;
      pruneProjectsLru(state.projects);
      assertHeld();
      await this.writeState(state);
    });
  }

  async revoke(realRoot: string, serverName: string): Promise<boolean> {
    return this.withLock(async (assertHeld) => {
      const state = await this.readState();
      if (!Object.hasOwn(state.projects, realRoot)) return false;
      const record = state.projects[realRoot]!;
      if (!Object.hasOwn(record.servers, serverName)) return false;
      delete record.servers[serverName];
      record.serverOrder = record.serverOrder.filter((name) => name !== serverName);
      record.updatedAtMs = this.nowMs();
      if (record.serverOrder.length === 0) {
        delete state.projects[realRoot];
      }
      assertHeld();
      await this.writeState(state);
      return true;
    });
  }

  private async ensureDirectory(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') await chmod(this.directory, 0o700);
  }

  private async withLock<T>(operation: (assertHeld: () => void) => Promise<T>): Promise<T> {
    await this.ensureDirectory();
    const target = this.filePath;
    let compromised = false;
    const assertHeld = () => {
      if (compromised) throw new Error('Project MCP approvals lock was lost.');
    };
    const release = await lockfile.lock(target, {
      ...LOCK_OPTIONS,
      lockfilePath: `${target}.lock`,
      onCompromised: (error) => {
        compromised = true;
        this.logger?.warn('mcp.project_approvals.lock_compromised', {
          code: (error as NodeJS.ErrnoException | undefined)?.code,
        });
      },
    });
    try {
      const result = await operation(assertHeld);
      assertHeld();
      return result;
    } finally {
      try {
        await release();
      } catch {
        // Leave stale recovery to proper-lockfile.
      }
    }
  }

  private async readState(): Promise<ProjectApprovalsFile> {
    try {
      const info = await stat(this.filePath);
      if (!info.isFile() || info.size > MAX_STATE_BYTES) {
        this.logger?.warn('mcp.project_approvals.oversized', { size: info.size });
        return emptyState();
      }
      const raw = await readFile(this.filePath, 'utf8');
      if (Buffer.byteLength(raw, 'utf8') > MAX_STATE_BYTES) {
        this.logger?.warn('mcp.project_approvals.oversized');
        return emptyState();
      }
      return parseState(raw) ?? this.warnInvalid();
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        return emptyState();
      }
      this.logger?.warn('mcp.project_approvals.read_failed', {
        code: (error as NodeJS.ErrnoException | undefined)?.code,
      });
      return emptyState();
    }
  }

  private warnInvalid(): ProjectApprovalsFile {
    this.logger?.warn('mcp.project_approvals.invalid_state');
    return emptyState();
  }

  private async writeState(state: ProjectApprovalsFile): Promise<void> {
    const serialized = `${JSON.stringify(state, null, 2)}\n`;
    if (Buffer.byteLength(serialized, 'utf8') > MAX_STATE_BYTES) {
      throw new Error('Project MCP approvals store exceeded maximum size.');
    }
    await replaceFileAtomically(this.filePath, serialized);
    if (process.platform !== 'win32') await chmod(this.filePath, 0o600);
  }
}

function emptyState(): ProjectApprovalsFile {
  return { version: APPROVAL_STORE_VERSION, projects: Object.create(null) };
}

function parseState(raw: string): ProjectApprovalsFile | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record['version'] !== APPROVAL_STORE_VERSION) return undefined;
  const rawProjects = record['projects'];
  if (!rawProjects || typeof rawProjects !== 'object' || Array.isArray(rawProjects)) return undefined;

  const projects: Record<string, ProjectApprovalRecord> = Object.create(null);
  for (const [root, value] of Object.entries(rawProjects)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const entry = value as Record<string, unknown>;
    const rawServers = entry['servers'];
    const rawOrder = entry['serverOrder'];
    const updatedAtMs = entry['updatedAtMs'];
    if (
      !rawServers ||
      typeof rawServers !== 'object' ||
      Array.isArray(rawServers) ||
      !Array.isArray(rawOrder) ||
      typeof updatedAtMs !== 'number' ||
      !Number.isFinite(updatedAtMs)
    ) {
      return undefined;
    }
    const servers: Record<string, string> = Object.create(null);
    for (const [name, digest] of Object.entries(rawServers)) {
      if (typeof digest !== 'string' || !SHA256_HEX.test(digest)) return undefined;
      servers[name] = digest;
    }
    const serverOrder: string[] = [];
    const seen = new Set<string>();
    for (const name of rawOrder) {
      if (typeof name !== 'string') return undefined;
      if (Object.hasOwn(servers, name) && !seen.has(name)) {
        seen.add(name);
        serverOrder.push(name);
      }
    }
    for (const name of Object.keys(servers)) {
      if (!seen.has(name)) serverOrder.push(name);
    }
    projects[root] = { servers, serverOrder, updatedAtMs };
  }
  pruneProjectsLru(projects);
  return { version: APPROVAL_STORE_VERSION, projects };
}

function pruneProjectsLru(projects: Record<string, ProjectApprovalRecord>): void {
  const keys = Object.keys(projects);
  if (keys.length <= MAX_APPROVED_PROJECTS) return;
  keys.sort((left, right) => (projects[left]!.updatedAtMs ?? 0) - (projects[right]!.updatedAtMs ?? 0));
  const removeCount = keys.length - MAX_APPROVED_PROJECTS;
  for (let i = 0; i < removeCount; i += 1) {
    delete projects[keys[i]!];
  }
}
