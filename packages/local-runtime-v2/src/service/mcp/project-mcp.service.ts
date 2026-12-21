import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { McpConnectionPool } from '@mavis/mcp/runtime/connection-pool';
import { resolveProjectPrivateNetworkPolicy } from '@mavis/mcp/runtime/transport/http';
import type { McpConnectionTokenOverrides } from '@mavis/mcp/runtime/types';
import type { GlobalEventInput } from '@mavis/shared/global-events';
import type {
  LocalMcpRuntimeContext,
  LocalMcpServerConfig,
  ProjectMcpApproveInput,
  ProjectMcpPreview,
  ProjectMcpRevokeInput,
} from './contracts.js';
import { LocalMcpSettingsError } from './errors.js';
import { ProjectMcpApprovalStore } from './project-approvals.js';
import {
  expandProjectMcpEntry,
  isReservedProjectMcpName,
  projectMcpDigest,
  readProjectMcpConfig,
  type ProjectMcpDocument,
  type ProjectMcpEntry,
} from './project-config.js';
import { configToTransportConfig } from './runtime/config.js';

interface ProjectSnapshot {
  document: ProjectMcpDocument;
  sessionId: string;
  /** Caller-visible workspace spelling; `document.root` is its realpath. */
  workspaceRoot: string;
  /** Canonical approval fingerprint used to detect approval/revocation changes without editing `.mcp.json`. */
  approvalStateDigest: string;
  /** Snapshot of `env` values that approved templates expanded against; detects env changes. */
  expandedDigest: string;
  /** Servers that were approved in this snapshot: serverName → entryDigest. */
  approvedDigests: Map<string, string>;
  /** Servers awaiting approval in this snapshot: serverName → entryDigest. */
  pendingEntries: Map<string, { entryDigest: string; configChanged: boolean }>;
  /** Expansion errors for approved entries whose env vars were missing/invalid. */
  expansionErrors: Map<string, string>;
  servers: Record<string, LocalMcpServerConfig>;
  keys: Map<string, string>;
  statuses: Map<string, { status: 'available' | 'error'; error?: string }>;
  active: boolean;
  abort: AbortController;
}

/** Where a project server comes from; OAuth namespaces it by the workspace realpath. */
export interface ProjectMcpAuthSource {
  serverName: string;
  sessionId: string;
  workspaceRoot: string;
  realRoot: string;
  configPath: string;
  entryDigest: string;
  canAuthorize: () => Promise<boolean>;
}

export interface ProjectMcpRuntimeOptions {
  readonly pool?: McpConnectionPool;
  readonly approvals: ProjectMcpApprovalStore;
  readonly onApprovalInvalidated?: (input: { realRoot: string; serverName: string }) => Promise<void>;
  readonly publishUpdated?: (event: GlobalEventInput<'mcp.project_updated'>) => void;
}

/** Caller serializes resolve/clear/approve/revoke with the MCP owner's mutation queue. */
export class ProjectMcpRuntime {
  private readonly pool: McpConnectionPool | undefined;
  private readonly approvals: ProjectMcpApprovalStore;
  private readonly onApprovalInvalidated:
    | ((input: { realRoot: string; serverName: string }) => Promise<void>)
    | undefined;
  private readonly publishUpdated:
    | ((event: GlobalEventInput<'mcp.project_updated'>) => void)
    | undefined;
  private readonly snapshots = new Map<string, ProjectSnapshot>();
  private readonly bindings = new WeakMap<
    LocalMcpServerConfig,
    { snapshot: ProjectSnapshot; name: string; entryDigest?: string }
  >();

  constructor(options: ProjectMcpRuntimeOptions) {
    this.pool = options.pool;
    this.approvals = options.approvals;
    this.onApprovalInvalidated = options.onApprovalInvalidated;
    this.publishUpdated = options.publishUpdated;
  }

  async resolve(context?: LocalMcpRuntimeContext): Promise<Record<string, LocalMcpServerConfig>> {
    if (!context?.workspaceRoot || !context.sessionId) return {};
    const document = await readProjectMcpConfig(context.workspaceRoot);
    const approvedMap =
      document.digest === 'missing' || document.digest === 'unreadable'
        ? new Map<string, string>()
        : await this.approvals.getApprovedDigests(document.root);
    const approvalStateDigest = projectMcpDigest(
      JSON.stringify([...approvedMap.entries()].sort((a, b) => a[0].localeCompare(b[0], 'en-US'))),
    );
    const prepared = prepareSnapshotEntries(document, approvedMap);
    const current = this.snapshots.get(context.sessionId);
    if (
      current?.document.root === document.root &&
      current.document.digest === document.digest &&
      current.approvalStateDigest === approvalStateDigest &&
      current.expandedDigest === prepared.expandedDigest
    ) {
      return current.servers;
    }

    const invalidated =
      current && current.document.root === document.root
        ? detectInvalidatedServers(current, document, approvedMap)
        : [];
    await this.clearSnapshot(context.sessionId);

    const snapshot: ProjectSnapshot = {
      document,
      sessionId: context.sessionId,
      workspaceRoot: context.workspaceRoot,
      approvalStateDigest,
      expandedDigest: prepared.expandedDigest,
      approvedDigests: prepared.approvedDigests,
      pendingEntries: prepared.pendingEntries,
      expansionErrors: prepared.expansionErrors,
      servers: prepared.servers,
      keys: new Map(),
      statuses: new Map(),
      active: true,
      abort: new AbortController(),
    };
    for (const [name, config] of Object.entries(prepared.servers)) {
      const entryDigest = prepared.approvedDigests.get(name);
      snapshot.keys.set(
        name,
        `project:${projectMcpDigest(
          JSON.stringify([
            context.sessionId,
            document.root,
            document.digest,
            prepared.expandedDigest,
            name,
          ]),
        )}`,
      );
      this.bindings.set(config, { snapshot, name, ...(entryDigest ? { entryDigest } : {}) });
    }
    this.snapshots.set(context.sessionId, snapshot);

    if (invalidated.length > 0) {
      for (const serverName of invalidated) {
        await this.invalidateCredentials(document.root, serverName);
        this.publishProjectUpdated({
          workspaceRoot: document.root,
          serverName,
          action: 'invalidated',
        });
      }
    }
    return snapshot.servers;
  }

  async inspect(context: LocalMcpRuntimeContext): Promise<ProjectMcpPreview> {
    await this.resolve(context);
    const snapshot = context.sessionId ? this.snapshots.get(context.sessionId) : undefined;
    if (!snapshot) throw new Error('Project MCP inspection requires a session and workspace.');
    return buildPreviewFromSnapshot(snapshot);
  }

  /** Session-less inspection for CLI commands (`ncode mcp list/approve/revoke --project`). */
  async inspectWorkspace(workspaceRoot: string): Promise<ProjectMcpPreview> {
    const document = await readProjectMcpConfig(workspaceRoot);
    const approvedMap =
      document.digest === 'missing' || document.digest === 'unreadable'
        ? new Map<string, string>()
        : await this.approvals.getApprovedDigests(document.root);
    return {
      root: document.root,
      path: document.path,
      digest: document.digest,
      ...(document.error ? { error: document.error } : {}),
      servers: document.entries.map((entry) => {
        const base = {
          name: entry.name,
          transport: entry.transport,
          target: entry.target,
          referencedEnvVars: entry.referencedEnvVars,
          ...(entry.entryDigest ? { entryDigest: entry.entryDigest } : {}),
        };
        if (entry.error || !entry.template || !entry.entryDigest) {
          return { ...base, status: 'error' as const, ...(entry.error ? { error: entry.error } : {}) };
        }
        if (!entry.template.enabled) {
          return { ...base, status: 'disabled' as const };
        }
        const approvedDigest = approvedMap.get(entry.name);
        if (approvedDigest !== entry.entryDigest) {
          return {
            ...base,
            status: 'pending_approval' as const,
            ...(approvedDigest !== undefined ? { configChanged: true } : {}),
          };
        }
        return { ...base, status: 'configured' as const };
      }),
    };
  }

  async approve(input: ProjectMcpApproveInput): Promise<ProjectMcpPreview> {
    const document = await readProjectMcpConfig(input.workspaceRoot);
    if (document.error) {
      throw new LocalMcpSettingsError(400, document.error, 'MCP_CONFIG_INVALID');
    }
    const entry = document.entries.find((candidate) => candidate.name === input.serverName);
    if (!entry) {
      throw new LocalMcpSettingsError(
        404,
        `Project MCP server "${input.serverName}" was not found.`,
        'MCP_PROJECT_SERVER_NOT_FOUND',
      );
    }
    if (entry.error || !entry.template || !entry.entryDigest) {
      throw new LocalMcpSettingsError(
        400,
        entry.error ?? `Project MCP server "${input.serverName}" is invalid.`,
        'MCP_CONFIG_INVALID',
      );
    }
    if (
      input.expectedEntryDigest !== undefined &&
      entry.entryDigest !== input.expectedEntryDigest
    ) {
      throw new LocalMcpSettingsError(
        409,
        'Project MCP configuration changed before approval. Review the updated entry and try again.',
        'MCP_PROJECT_CONFIG_CHANGED',
      );
    }
    await this.approvals.approve(document.root, entry.name, entry.entryDigest);
    await this.clearWorkspaceSnapshots(document.root);
    this.publishProjectUpdated({
      workspaceRoot: document.root,
      serverName: entry.name,
      action: 'approved',
    });
    return input.sessionId
      ? this.inspect({ sessionId: input.sessionId, workspaceRoot: input.workspaceRoot })
      : this.inspectWorkspace(document.root);
  }

  async revoke(input: ProjectMcpRevokeInput): Promise<ProjectMcpPreview> {
    const realRoot = await canonicalWorkspaceRoot(input.workspaceRoot);
    await this.approvals.revoke(realRoot, input.serverName);
    await this.disconnectMatching(realRoot, input.serverName, true);
    await this.clearWorkspaceSnapshots(realRoot);
    await this.invalidateCredentials(realRoot, input.serverName);
    this.publishProjectUpdated({
      workspaceRoot: realRoot,
      serverName: input.serverName,
      action: 'revoked',
    });
    return input.sessionId
      ? this.inspect({ sessionId: input.sessionId, workspaceRoot: input.workspaceRoot })
      : this.inspectWorkspace(realRoot);
  }

  async isEntryApproved(
    realRoot: string,
    serverName: string,
    entryDigest: string,
  ): Promise<boolean> {
    const [document, approved] = await Promise.all([
      readProjectMcpConfig(realRoot),
      this.approvals.getApprovedDigests(realRoot),
    ]);
    if (document.error || document.root !== realRoot) return false;
    const entry = document.entries.find((candidate) => candidate.name === serverName);
    if (!entry || entry.error || !entry.template?.enabled || !entry.entryDigest) return false;
    if (entry.entryDigest !== entryDigest) return false;
    return approved.get(serverName) === entryDigest;
  }

  isPendingApproval(config: LocalMcpServerConfig): boolean {
    const binding = this.bindings.get(config);
    if (!binding) return false;
    return binding.snapshot.pendingEntries.has(binding.name);
  }

  overrides(config: LocalMcpServerConfig): McpConnectionTokenOverrides | undefined {
    const binding = this.bindings.get(config);
    if (!binding) return undefined;
    const { snapshot, name } = binding;
    if (!snapshot.active || !config.enabled) {
      throw new Error('Project MCP configuration is no longer active.');
    }
    const transport = configToTransportConfig(config);
    if (!transport) throw new Error('Invalid project MCP transport.');
    return {
      connectionKey: snapshot.keys.get(name),
      serverOverride: {
        name,
        enabled: true,
        transport:
          transport.type === 'stdio'
            ? { ...transport, cwd: snapshot.document.root, envPolicy: 'minimal' }
            : {
                ...transport,
                protectHeadersOnRedirect: true,
                privateNetworkPolicy: resolveProjectPrivateNetworkPolicy(transport.url),
              },
        workspaceRoot: snapshot.document.root,
        ...(config.timeout ? { timeout: config.timeout } : {}),
      },
    };
  }

  workspaceRootFor(config: LocalMcpServerConfig): string | undefined {
    return this.bindings.get(config)?.snapshot.document.root;
  }

  async disconnectMatching(
    workspaceRoot: string,
    serverName: string,
    abortSnapshot = false,
  ): Promise<void> {
    const pool = this.pool;
    const disconnects: Promise<void>[] = [];
    for (const snapshot of this.snapshots.values()) {
      if (snapshot.document.root !== workspaceRoot) continue;
      if (abortSnapshot && snapshot.keys.has(serverName)) {
        snapshot.abort.abort();
      }
      const connectionKey = snapshot.keys.get(serverName);
      if (pool && connectionKey) {
        disconnects.push(pool.disconnect(serverName, { connectionKey }));
      }
    }
    await Promise.allSettled(disconnects);
  }

  authSource(config: LocalMcpServerConfig): ProjectMcpAuthSource | undefined {
    const binding = this.bindings.get(config);
    if (!binding || !binding.entryDigest) return undefined;
    const { snapshot, name, entryDigest } = binding;
    return {
      serverName: name,
      sessionId: snapshot.sessionId,
      workspaceRoot: snapshot.workspaceRoot,
      realRoot: snapshot.document.root,
      configPath: snapshot.document.path,
      entryDigest,
      canAuthorize: () => this.isEntryApproved(snapshot.document.root, name, entryDigest),
    };
  }

  signal(config: LocalMcpServerConfig): AbortSignal | undefined {
    return this.bindings.get(config)?.snapshot.abort.signal;
  }

  record(config: LocalMcpServerConfig | undefined, error?: string): boolean {
    const binding = config ? this.bindings.get(config) : undefined;
    if (!binding) return false;
    if (binding.snapshot.active) {
      binding.snapshot.statuses.set(
        binding.name,
        error ? { status: 'error', error } : { status: 'available' },
      );
    }
    return true;
  }

  async clearSession(sessionId: string): Promise<void> {
    await this.clearSnapshot(sessionId);
  }

  private async clearWorkspaceSnapshots(realRoot: string): Promise<void> {
    const matching = [...this.snapshots.values()]
      .filter((snapshot) => snapshot.document.root === realRoot)
      .map((snapshot) => snapshot.sessionId);
    for (const sessionId of matching) {
      await this.clearSnapshot(sessionId);
    }
  }

  private async clearSnapshot(sessionId: string): Promise<void> {
    const current = this.snapshots.get(sessionId);
    if (!current) return;
    current.active = false;
    current.abort.abort();
    this.snapshots.delete(sessionId);
    const pool = this.pool;
    if (!pool) return;
    await Promise.allSettled(
      [...current.keys].map(([name, connectionKey]) => pool.disconnect(name, { connectionKey })),
    );
  }

  private async invalidateCredentials(realRoot: string, serverName: string): Promise<void> {
    if (!this.onApprovalInvalidated) return;
    try {
      await this.onApprovalInvalidated({ realRoot, serverName });
    } catch {
      // Revocation/invalidation already disconnected the live server; never leave it enabled.
    }
  }

  private publishProjectUpdated(payload: GlobalEventInput<'mcp.project_updated'>['payload']): void {
    try {
      this.publishUpdated?.({ type: 'mcp.project_updated', payload });
    } catch {
      // Best-effort notification.
    }
  }
}

function prepareSnapshotEntries(
  document: ProjectMcpDocument,
  approvedMap: ReadonlyMap<string, string>,
): {
  servers: Record<string, LocalMcpServerConfig>;
  approvedDigests: Map<string, string>;
  pendingEntries: Map<string, { entryDigest: string; configChanged: boolean }>;
  expansionErrors: Map<string, string>;
  expandedDigest: string;
} {
  const servers: Record<string, LocalMcpServerConfig> = Object.create(null);
  const approvedDigests = new Map<string, string>();
  const pendingEntries = new Map<string, { entryDigest: string; configChanged: boolean }>();
  const expansionErrors = new Map<string, string>();
  const expandedFingerprints: Array<[string, unknown]> = [];

  for (const entry of document.entries) {
    if (isReservedProjectMcpName(entry.name)) continue;
    if (entry.error || !entry.template || !entry.entryDigest) {
      servers[entry.name] = {
        enabled: false,
        builtin: false,
        configured: true,
        ...(entry.transport !== 'none' ? { type: entry.transport } : {}),
      };
      continue;
    }
    const { template, entryDigest } = entry;
    if (!template.enabled) {
      servers[entry.name] = {
        type: template.type,
        enabled: false,
        builtin: false,
        configured: true,
        ...(template.defer !== undefined ? { defer: template.defer } : {}),
        ...(template.disclosure ? { disclosure: template.disclosure } : {}),
      };
      // Still track approval state so toggling `enabled` doesn't invalidate stored OAuth credentials.
      if (approvedMap.get(entry.name) === entryDigest) {
        approvedDigests.set(entry.name, entryDigest);
      }
      continue;
    }

    const approvedDigest = approvedMap.get(entry.name);
    if (approvedDigest !== entryDigest) {
      // Unapproved or changed: NEVER expand env vars, NEVER spawn or connect!
      servers[entry.name] = {
        type: template.type,
        enabled: false,
        builtin: false,
        configured: true,
        ...(template.defer !== undefined ? { defer: template.defer } : {}),
        ...(template.disclosure ? { disclosure: template.disclosure } : {}),
      };
      pendingEntries.set(entry.name, {
        entryDigest,
        configChanged: approvedDigest !== undefined,
      });
      continue;
    }

    try {
      const expanded = expandProjectMcpEntry(template, process.env);
      servers[entry.name] = expanded;
      approvedDigests.set(entry.name, entryDigest);
      expandedFingerprints.push([entry.name, expanded]);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to expand MCP configuration.';
      servers[entry.name] = {
        type: template.type,
        enabled: false,
        builtin: false,
        configured: true,
      };
      approvedDigests.set(entry.name, entryDigest);
      expansionErrors.set(entry.name, message);
      expandedFingerprints.push([entry.name, { error: message }]);
    }
  }

  return {
    servers,
    approvedDigests,
    pendingEntries,
    expansionErrors,
    expandedDigest: projectMcpDigest(JSON.stringify(expandedFingerprints)),
  };
}

function detectInvalidatedServers(
  previous: ProjectSnapshot,
  nextDocument: ProjectMcpDocument,
  nextApproved: ReadonlyMap<string, string>,
): string[] {
  const nextByName = new Map<string, ProjectMcpEntry>(
    nextDocument.entries.map((entry) => [entry.name, entry]),
  );
  const invalidated: string[] = [];
  for (const [serverName, oldDigest] of previous.approvedDigests) {
    const nextEntry = nextByName.get(serverName);
    const approvedDigest = nextApproved.get(serverName);
    if (
      !nextEntry ||
      nextEntry.error ||
      !nextEntry.entryDigest ||
      nextEntry.entryDigest !== oldDigest ||
      approvedDigest !== oldDigest
    ) {
      invalidated.push(serverName);
    }
  }
  return invalidated;
}

function buildPreviewFromSnapshot(snapshot: ProjectSnapshot): ProjectMcpPreview {
  return {
    root: snapshot.document.root,
    path: snapshot.document.path,
    digest: snapshot.document.digest,
    ...(snapshot.document.error ? { error: snapshot.document.error } : {}),
    servers: snapshot.document.entries.map((entry) => {
      const base = {
        name: entry.name,
        transport: entry.transport,
        target: entry.target,
        referencedEnvVars: entry.referencedEnvVars,
        ...(entry.entryDigest ? { entryDigest: entry.entryDigest } : {}),
      };
      const status = projectStatus(snapshot, entry);
      return {
        ...base,
        status: status.status,
        ...(status.configChanged ? { configChanged: true } : {}),
        ...(status.error ? { error: status.error } : {}),
      };
    }),
  };
}

function projectStatus(
  snapshot: ProjectSnapshot,
  entry: ProjectMcpEntry,
): {
  status: ProjectMcpPreview['servers'][number]['status'];
  configChanged?: boolean;
  error?: string;
} {
  if (entry.error || !entry.template) return { status: 'error', error: entry.error };
  if (!entry.template.enabled) return { status: 'disabled' };
  const pending = snapshot.pendingEntries.get(entry.name);
  if (pending) {
    return {
      status: 'pending_approval',
      ...(pending.configChanged ? { configChanged: true } : {}),
    };
  }
  const expansionError = snapshot.expansionErrors.get(entry.name);
  if (expansionError) return { status: 'error', error: expansionError };
  return snapshot.statuses.get(entry.name) ?? { status: 'configured' };
}

async function canonicalWorkspaceRoot(workspaceRoot: string): Promise<string> {
  const resolved = resolve(workspaceRoot);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}
