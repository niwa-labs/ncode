import { ProjectMcpRuntime } from '../project-mcp.service.js';
import { SessionMcpServers } from './session-servers.js';
import { projectNativeTools, reserveConfiguredServerNames } from './native-tool-projection.js';
import { noBuiltinToolsFromEnv, sessionMcpOnlyFromEnv } from '@mavis/config';
import { isMcpAuthRequiredError, McpNameRegistry } from '@mavis/mcp';
import { coerceRuntimeToolInput } from '@mavis/agent-core/tools';
import type { RuntimeTool, ToolResult } from '@mavis/agent-core/tools';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { LocalMavisMcpServiceAdapter } from '../tools/local-mavis-adapter.js';
import { mapMcpContent, normalizeCallResult } from '../tools/result-mapping.js';
import { listMcpRuntimeToolEntriesForTurn } from '../tools/runtime-tools.js';
import { readConfiguredMcpServerNames } from './config-file.js';
import { readLocalMcpFile, writeLocalMcpFile } from './configuration.repository.js';
import {
  configuredConnectionFailure,
  configuredDetail,
  configuredInputFromStored,
  ConfiguredMcpConnectionTimeoutError,
  configuredSummary,
  isUserConfiguredServer,
  publicTransport,
  requireConfiguredInput,
  requireUserConfiguredServer,
  storedConfigFromInput,
  toTypeSchema,
  toManagedServerSummary,
  validateConfiguredServerName,
  withConfiguredConnectionTimeout,
} from './settings-config.js';

import type { McpServerLookup } from '@mavis/mcp/runtime/connection-pool';
import type { McpConnectionTokenOverrides, ResolvedMcpServer } from '@mavis/mcp/runtime/types';
import { MCP_DEFAULTS } from '@mavis/mcp/runtime/types';
import {
  buildBuiltinMatrixServerConfig,
  buildBuiltinMatrixTokenOverrides,
  BUILTIN_MATRIX_SERVER_NAME,
  isBuiltinMatrixConfig,
  isRetiredLegacyMatrixMcpServerConfig,
  listBuiltinMatrixMcpToolDescriptors,
} from './builtin-matrix.js';
import {
  configToTransportConfig,
  hasLocalCallAdapter,
  inferAuthStatus,
  inferTransport,
  normalizeServerConfig,
  normalizeServerName,
  readConfiguredTools,
  readRecord,
  readStringArray,
} from './config.js';
import { isRetiredLegacyCuMcpServerConfig } from './retired-cu.js';
import { resolveTurnDiscoveryTimeoutMs } from './discovery-budget.js';

import type {
  ConfiguredMcpConnectionTestResult,
  ConfiguredMcpServerDetail,
  ConfiguredMcpServerInput,
  ConfiguredMcpServerSummary,
  LocalMcpCallResult,
  LocalMcpManagedServerSummary,
  LocalMcpNativeToolInfo,
  LocalMcpPublicServerCapability,
  LocalMcpPublicServerStatus,
  LocalMcpRuntimeContext,
  LocalMcpServerConfig,
  LocalMcpServiceOptions,
  LocalMcpSessionServer,
  LocalMcpToolInfo,
} from '../contracts.js';
import { LocalMcpSettingsError } from '../errors.js';
import { readProjectMcpConfig } from '../project-config.js';
import {
  McpOAuthError,
  resolveMcpOAuthBinding,
  type McpOAuthBinding,
  type McpOAuthCompleteResult,
  type McpOAuthConfig,
  type McpOAuthManager,
  type McpOAuthStartInput,
  type McpOAuthStartResult,
  type McpOAuthTarget,
  type McpOAuthTargetState,
  type McpOAuthTestResult,
} from '../oauth/index.js';

export interface LocalMcpPluginAuthServerDescriptor {
  readonly serverName: string;
  readonly pluginName: string;
  readonly pluginMarketplace?: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly oauth?: McpOAuthConfig;
  readonly disconnect: () => Promise<void>;
  readonly probe?: (binding: McpOAuthBinding) => Promise<void>;
}

interface LocalMcpFile extends Record<string, unknown> {
  mcpServers: Record<string, LocalMcpServerConfig>;
}

interface LocalMcpRawDocument {
  document: Record<string, unknown>;
  servers: Record<string, unknown>;
}

export class LocalMcpService {
  private closed = false;
  private runtimeNames: McpNameRegistry | undefined;

  getRuntimeNameRegistry(): McpNameRegistry {
    this.runtimeNames ??= new McpNameRegistry(join(this.dataDir(), 'mcp-runtime-names.json'));
    return this.runtimeNames;
  }
  private readonly pendingReads = new Set<Promise<unknown>>();
  private closePromise: Promise<void> | undefined;
  private readonly shutdownSignal = new AbortController();

  private syncState: 'IDLE' | 'SYNCING' | 'SYNC_DONE' | 'SYNC_ERROR' = 'IDLE';
  private lastSyncError: string | undefined;
  private mutationQueue: Promise<void> = Promise.resolve();
  private readonly publicRuntimeErrors = new Map<string, string>();
  private readonly publiclyAvailableServers = new Set<string>();
  private pluginAuthServersProvider:
    | (() => readonly LocalMcpPluginAuthServerDescriptor[])
    | undefined;

  setPluginAuthServersProvider(
    provider: (() => readonly LocalMcpPluginAuthServerDescriptor[]) | undefined,
  ): void {
    this.pluginAuthServersProvider = provider;
  }

  getOAuthManager(): McpOAuthManager | undefined {
    return this.options.oauthManager;
  }
  /**
   * Last successfully parsed mcp.json contents. Populated by `readFile()` and
   * read by `getServerLookup().getResolvedServer()` which the connection pool
   * calls synchronously inside `doConnect`. Falls back to an empty record
   * before the first read.
   */
  private lastReadFile: LocalMcpFile | undefined;
  private readonly serverChangeListeners = new Set<() => void>();
  private readonly sessionServers: SessionMcpServers;
  private readonly projectMcp: ProjectMcpRuntime;

  constructor(
    private readonly dataDir: () => string,
    private options: LocalMcpServiceOptions = {},
  ) {
    this.sessionServers = new SessionMcpServers(options.connectionPool);
    this.projectMcp = new ProjectMcpRuntime(options.connectionPool);
  }

  getSessionMcpServers(sessionId: string) {
    return this.sessionServers.get(sessionId);
  }

  async disposeSession(sessionId: string): Promise<void> {
    await this.enqueueMutation(async () => {
      await this.projectMcp.clearSession(sessionId);
      await this.sessionServers.remove(sessionId);
    });
  }

  async inspectProjectMcp(context: LocalMcpRuntimeContext) {
    this.assertOpen();
    const project = this.projectMcp;
    return this.enqueueMutation(() => project.inspect(context));
  }

  readConfiguredServerNames(): Promise<Set<string>> {
    this.assertOpen();
    return readConfiguredMcpServerNames(this.dataDir());
  }

  createMavisAdapter(
    emit: (type: string, payload: Record<string, unknown>) => void,
  ): LocalMavisMcpServiceAdapter {
    this.assertOpen();
    return new LocalMavisMcpServiceAdapter(this, emit);
  }

  listToolEntriesForTurn(
    input: Omit<Parameters<typeof listMcpRuntimeToolEntriesForTurn>[0], 'mcpService'>,
  ) {
    this.assertOpen();
    return listMcpRuntimeToolEntriesForTurn({ ...input, mcpService: this });
  }

  close(): Promise<void> {
    if (!this.closePromise) {
      this.closed = true;
      this.shutdownSignal.abort();
      this.closePromise = (async () => {
        await this.mutationQueue;
        await Promise.allSettled([...this.pendingReads]);
        await this.options.connectionPool?.shutdown();
        this.serverChangeListeners.clear();
        this.sessionServers.clear();
        this.publicRuntimeErrors.clear();
        this.publiclyAvailableServers.clear();
      })();
    }
    return this.closePromise;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('MCP runtime has been closed');
  }

  onDidChangeServers(listener: () => void): () => void {
    this.assertOpen();
    this.serverChangeListeners.add(listener);
    return () => this.serverChangeListeners.delete(listener);
  }

  async configureSessionServers(
    sessionId: string,
    servers: readonly LocalMcpSessionServer[],
    sessionCwd?: string,
  ): Promise<void> {
    this.assertOpen();
    return this.enqueueMutation(() => this.sessionServers.configure(sessionId, servers, sessionCwd));
  }

  async clearSessionServers(sessionId: string): Promise<void> {
    this.assertOpen();
    return this.enqueueMutation(() => this.sessionServers.remove(sessionId));
  }

  async listUserConfiguredServers(): Promise<LocalMcpManagedServerSummary[]> {
    this.assertOpen();
    const raw = await this.readRawDocument();
    this.lastReadFile = this.normalizeRawServers(raw.servers);
    return Object.entries(raw.servers)
      .flatMap(([rawName, rawConfig]) => {
        const rawConfigObject = readRecord(rawConfig);
        if (!rawConfigObject) return [];
        const name = normalizeServerName(rawName);
        const config = normalizeServerConfig(rawConfigObject);
        if (
          config.builtin === true ||
          isRetiredLegacyMatrixMcpServerConfig(name, config) ||
          isRetiredLegacyCuMcpServerConfig(name, config)
        ) {
          return [];
        }
        return [toManagedServerSummary(name, rawConfigObject, config)];
      })
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  async setUserConfiguredServerEnabled(
    name: string,
    enabled: boolean,
  ): Promise<LocalMcpManagedServerSummary | undefined> {
    this.assertOpen();
    return this.enqueueMutation(async () => {
      const serverName = normalizeServerName(name);
      const raw = await this.readRawDocument();
      const entry = Object.entries(raw.servers).find(
        ([candidate]) => normalizeServerName(candidate) === serverName,
      );
      if (!entry) return undefined;
      const [rawName, rawCurrent] = entry;
      const current = readRecord(rawCurrent);
      if (!current) return undefined;
      const normalized = normalizeServerConfig(current);
      if (
        normalized.builtin === true ||
        isRetiredLegacyMatrixMcpServerConfig(serverName, normalized) ||
        isRetiredLegacyCuMcpServerConfig(serverName, normalized)
      ) {
        return undefined;
      }
      const next = { ...current, enabled };
      raw.servers[rawName] = next;
      raw.document['mcpServers'] = raw.servers;
      await this.writeRawDocument(raw.document);
      this.lastReadFile = this.normalizeRawServers(raw.servers);
      await this.options.connectionPool?.disconnect(serverName);
      this.resetPublicRuntimeStatus(serverName);
      this.notifyServerChangeListeners();
      return toManagedServerSummary(serverName, next, normalizeServerConfig(next));
    });
  }

  isBuiltinMatrixAvailable(): boolean {
    this.assertOpen();
    return this.isBuiltinMatrixEnabled();
  }

  async listPublicServerStatuses(): Promise<LocalMcpPublicServerStatus[]> {
    this.assertOpen();
    const file = await this.readFile();
    const statuses: LocalMcpPublicServerStatus[] = [];
    for (const [name, config] of Object.entries(file.mcpServers)) {
      if (config.builtin === true || config.configured === false) continue;
      const base = {
        name,
        enabled: config.enabled !== false,
        transport: publicTransport(config),
        ...(config.description ? { description: config.description } : {}),
      };
      if (config.enabled === false) {
        statuses.push({ ...base, status: 'disabled', available: false });
        continue;
      }
      const runtimeError = this.publicRuntimeErrors.get(name);
      if (runtimeError) {
        statuses.push({ ...base, status: 'error', available: false, error: runtimeError });
        continue;
      }
      const unavailable = this.unavailableReason(config);
      if (unavailable) {
        statuses.push({ ...base, status: 'unavailable', available: false, error: unavailable });
        continue;
      }
      statuses.push(
        this.publiclyAvailableServers.has(name)
          ? { ...base, status: 'available', available: true }
          : { ...base, status: 'configured', available: false },
      );
    }
    return statuses;
  }

  async listBuiltinPublicServerCapabilities(): Promise<LocalMcpPublicServerCapability[]> {
    this.assertOpen();
    if (this.options.builtinMatrix?.enabled !== true) return [];
    const available = this.isBuiltinMatrixEnabled();
    return [
      {
        name: BUILTIN_MATRIX_SERVER_NAME,
        sourceKind: 'builtin',
        managed: true,
        enabled: available,
        transport: 'stdio',
        description: 'Built-in Matrix capabilities for web and media workflows.',
        status: available ? 'available' : 'unavailable',
        available,
        ...(!available ? { error: 'Built-in MCP server is not active in this Runtime.' } : {}),
        tools: listBuiltinMatrixMcpToolDescriptors().map((tool) => ({
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
        })),
      },
    ];
  }

  async listServers(context?: LocalMcpRuntimeContext) {
    this.assertOpen();
    const file = this.withBuiltinServers(await this.readFile(), context);
    return Object.entries(file.mcpServers).map(([name, config]) => {
      const tools = readConfiguredTools(config);
      return {
        name,
        transport: inferTransport(config),
        authStatus: inferAuthStatus(config),
        skillStatus: tools.length > 0 ? 'active' : 'not_generated',
        enabled: config.enabled !== false,
        configured: config.configured !== false,
        builtin: config.builtin === true,
        description: config.description,
        tools: {
          count: tools.length,
          items: tools.map((tool) => ({
            name: tool.name,
            description: tool.description ?? '',
          })),
          syncedAt: this.nowMs(),
        },
      };
    });
  }

  async listConfiguredServers(keyword?: string): Promise<ConfiguredMcpServerSummary[]> {
    this.assertOpen();
    const file = await this.readFile(true);
    const normalizedKeyword = keyword?.trim().toLocaleLowerCase();
    return Object.entries(file.mcpServers).flatMap(([name, config]) => {
      if (!isUserConfiguredServer(config)) return [];
      if (normalizedKeyword && !name.toLocaleLowerCase().includes(normalizedKeyword)) return [];
      const input = configuredInputFromStored(config);
      if (!input) return [];
      return [configuredSummary(name, config, input)];
    });
  }

  /** Existing configuration keys must be addressed exactly, without creation-time normalization. */
  async getConfiguredServer(name: string): Promise<ConfiguredMcpServerDetail | undefined> {
    this.assertOpen();
    const serverName = name;
    const config = (await this.readFile(true)).mcpServers[serverName];
    if (!config || !isUserConfiguredServer(config)) return undefined;
    const input = configuredInputFromStored(config);
    if (!input) return undefined;
    const secretConfigured =
      input.transport !== 'stdio' && this.options.oauthManager
        ? await this.options.oauthManager.fileStore.hasUserClientSecret(serverName)
        : undefined;
    return configuredDetail(serverName, config, input, secretConfigured);
  }

  async createConfiguredServer(
    name: string,
    input: ConfiguredMcpServerInput,
    enabled = true,
  ): Promise<ConfiguredMcpServerDetail> {
    this.assertOpen();
    const serverName = validateConfiguredServerName(name);
    if (this.isBuiltinMatrixServerName(serverName)) {
      throw new LocalMcpSettingsError(
        409,
        `MCP server "${serverName}" already exists.`,
        'MCP_SERVER_EXISTS',
      );
    }
    const stored = storedConfigFromInput(input, enabled);
    return this.enqueueMutation(async () => {
      const file = await this.readFileWithinMutation(true);
      if (file.mcpServers[serverName]) {
        throw new LocalMcpSettingsError(
          409,
          `MCP server "${serverName}" already exists.`,
          'MCP_SERVER_EXISTS',
        );
      }
      file.mcpServers[serverName] = stored;
      await this.writeFile(file);
      this.notifyServerChangeListeners();
      return configuredDetail(serverName, stored, requireConfiguredInput(stored));
    });
  }

  async updateConfiguredServer(
    name: string,
    input: ConfiguredMcpServerInput,
    enabled?: boolean,
  ): Promise<ConfiguredMcpServerDetail> {
    this.assertOpen();
    const serverName = name;
    return this.enqueueMutation(async () => {
      const file = await this.readFileWithinMutation(true);
      const current = requireUserConfiguredServer(file, serverName);
      const stored = storedConfigFromInput(input, enabled ?? current.enabled !== false);
      await this.writeConfiguredMutation(serverName, {
        ...file,
        mcpServers: { ...file.mcpServers, [serverName]: stored },
      });
      return configuredDetail(serverName, stored, requireConfiguredInput(stored));
    });
  }

  async deleteConfiguredServer(name: string): Promise<boolean> {
    this.assertOpen();
    const serverName = name;
    return this.enqueueMutation(async () => {
      const file = await this.readFileWithinMutation(true);
      const removed = requireUserConfiguredServer(file, serverName);
      const remainingServers = { ...file.mcpServers };
      delete remainingServers[serverName];
      await this.writeConfiguredMutation(serverName, {
        ...file,
        mcpServers: remainingServers,
      });
      if (this.options.oauthManager) {
        if (removed.url) {
          const binding = resolveMcpOAuthBinding({
            target: { kind: 'user', serverName },
            serverUrl: removed.url,
            oauth: removed.oauth,
            headers: removed.headers,
          });
          const stillReferenced = Object.entries(remainingServers).some(([otherName, otherCfg]) => {
            if (!otherCfg?.url) return false;
            try {
              return (
                resolveMcpOAuthBinding({
                  target: { kind: 'user', serverName: otherName },
                  serverUrl: otherCfg.url,
                  oauth: otherCfg.oauth,
                  headers: otherCfg.headers,
                }).credentialKey === binding.credentialKey
              );
            } catch {
              return false;
            }
          });
          if (!stillReferenced) {
            await this.options.oauthManager.clear(binding).catch(() => undefined);
          }
        }
        await this.options.oauthManager.fileStore
          .deleteUserClientSecret(serverName)
          .catch(() => undefined);
      }
      return true;
    });
  }

  async setConfiguredServerEnabled(
    name: string,
    enabled: boolean,
  ): Promise<ConfiguredMcpServerSummary> {
    this.assertOpen();
    const serverName = name;
    return this.enqueueMutation(async () => {
      const file = await this.readFileWithinMutation(true);
      const current = requireUserConfiguredServer(file, serverName);
      const next: LocalMcpServerConfig = { ...current, enabled };
      await this.writeConfiguredMutation(serverName, {
        ...file,
        mcpServers: { ...file.mcpServers, [serverName]: next },
      });
      const input = configuredInputFromStored(next);
      if (!input) {
        throw new LocalMcpSettingsError(
          400,
          'MCP server configuration is invalid.',
          'MCP_CONFIG_INVALID',
        );
      }
      return configuredSummary(serverName, next, input);
    });
  }

  async testConfiguredServer(name: string): Promise<ConfiguredMcpConnectionTestResult> {
    this.assertOpen();
    const serverName = name;
    const file = await this.readFile(true);
    const config = requireUserConfiguredServer(file, serverName);
    if (config.enabled === false) {
      return {
        success: false,
        errorCode: 'MCP_SERVER_DISABLED',
        errorMessage: 'Enable the MCP server before testing the connection.',
      };
    }
    const pool = this.options.connectionPool;
    if (!pool) {
      return {
        success: false,
        errorCode: 'MCP_CONNECTION_UNAVAILABLE',
        errorMessage: 'MCP connections are unavailable in this runtime.',
      };
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.shutdownSignal.signal]);
    try {
      const timeoutMs =
        config.timeout && config.timeout > 0 ? config.timeout : MCP_DEFAULTS.timeout;
      const tools = await withConfiguredConnectionTimeout(
        (async () => {
          const overrides = await this.resolveConnectionOverrides(serverName, config);
          this.assertOpen();
          signal.throwIfAborted();
          return pool.listTools(serverName, overrides, { signal });
        })(),
        timeoutMs,
        () => controller.abort(),
      );
      return { success: true, toolCount: tools.length };
    } catch (error) {
      return configuredConnectionFailure(error, config);
    }
  }

  async addServer(name: string, config: Record<string, unknown>) {
    this.assertOpen();
    return this.enqueueMutation(async () => {
      const serverName = normalizeServerName(name);
      const file = await this.readFileWithinMutation(true);
      const next = normalizeServerConfig(config);
      const serverConfig: LocalMcpServerConfig = {
        ...file.mcpServers[serverName],
        ...next,
        enabled: next.enabled ?? true,
        configured: next.configured ?? true,
      };
      file.mcpServers[serverName] = serverConfig;
      await this.writeConfiguredMutation(serverName, file);
      const tools = readConfiguredTools(serverConfig);
      return {
        name: serverName,
        transport: inferTransport(serverConfig),
        authStatus: inferAuthStatus(serverConfig),
        skillStatus: tools.length > 0 ? 'active' : 'not_generated',
        enabled: serverConfig.enabled !== false,
        configured: serverConfig.configured !== false,
        builtin: serverConfig.builtin === true,
        description: serverConfig.description,
        tools: {
          count: tools.length,
          items: tools.map((tool) => ({ name: tool.name, description: tool.description ?? '' })),
          syncedAt: this.nowMs(),
        },
      };
    });
  }

  async disableServer(name: string): Promise<boolean> {
    this.assertOpen();
    return this.enqueueMutation(async () => {
      const serverName = normalizeServerName(name);
      if (this.isBuiltinMatrixServerName(serverName)) return false;
      const file = await this.readFileWithinMutation(true);
      const current = file.mcpServers[serverName];
      if (!current) return false;
      file.mcpServers[serverName] = {
        ...current,
        enabled: false,
        metadata: {
          ...(current.metadata ?? {}),
          disabledBy: 'user',
        },
      };
      await this.writeConfiguredMutation(serverName, file);
      return true;
    });
  }

  async getServerConfig(
    name: string,
    context?: LocalMcpRuntimeContext,
  ): Promise<LocalMcpServerConfig | undefined> {
    this.assertOpen();
    const file = await this.readEffectiveFile(context);
    return file.mcpServers[normalizeServerName(name)];
  }

  async getAuthStatus() {
    this.assertOpen();
    const file = this.withBuiltinServers(await this.readFile());
    return Object.entries(file.mcpServers).map(([name, config]) => ({
      name,
      status: inferAuthStatus(config),
      authenticated: inferAuthStatus(config) === 'authenticated',
      scopes: readStringArray(config.auth?.['scopes']),
    }));
  }

  async startAuth(server: string) {
    this.assertOpen();
    const config = await this.getServerConfig(server);
    if (!config) {
      return { ok: false, status: 'not_found', error: `MCP server "${server}" not found` };
    }
    return {
      ok: true,
      status: inferAuthStatus(config),
      authUrl: undefined,
      localRuntime: true,
    };
  }

  async sync() {
    this.assertOpen();
    this.syncState = 'SYNCING';
    this.lastSyncError = undefined;
    try {
      const servers = await this.listServers();
      const total = servers.length;
      this.syncState = 'SYNC_DONE';
      return {
        state: this.syncState,
        progress: { total, done: total, failed: 0 },
      };
    } catch (err) {
      this.syncState = 'SYNC_ERROR';
      this.lastSyncError = err instanceof Error ? err.message : String(err);
      return {
        state: this.syncState,
        progress: { total: 0, done: 0, failed: 1 },
        error: this.lastSyncError,
      };
    }
  }

  getSyncStatus() {
    this.assertOpen();
    return {
      state: this.syncState,
      ...(this.lastSyncError ? { error: this.lastSyncError } : {}),
    };
  }

  async listTools(server: string, context?: LocalMcpRuntimeContext): Promise<LocalMcpToolInfo[]> {
    this.assertOpen();
    const config = await this.getServerConfig(server, context);
    return config ? readConfiguredTools(config) : [];
  }

  /**
   * Query the MCP server for its live tool list via the connection pool.
   * Returns the projected `mcp.json` view when no pool is configured or the
   * server has no usable transport.
   */
  async listToolsLive(
    server: string,
    context?: LocalMcpRuntimeContext,
  ): Promise<LocalMcpToolInfo[]> {
    this.assertOpen();
    const config = await this.getServerConfig(server, context);
    if (!config || config.enabled === false) return [];
    const pool = this.options.connectionPool;
    if (!pool) return readConfiguredTools(config);
    if (!configToTransportConfig(config)) return readConfiguredTools(config);
    try {
      const overrides = await this.resolveConnectionOverrides(server, config, context);
      this.assertOpen();
      const tools = await pool.listTools(server, overrides, {
        signal: this.connectionSignal(config),
      });
      this.recordPublicRuntimeSuccess(server, context, config);
      return tools;
    } catch {
      this.recordPublicRuntimeFailure(
        server,
        context,
        'MCP server connection failed. Retry or check its configuration.',
        config,
      );
      return readConfiguredTools(config);
    }
  }

  async listNativeTools(context?: LocalMcpRuntimeContext): Promise<LocalMcpNativeToolInfo[]> {
    this.assertOpen();
    const file = await this.readEffectiveFile(context);
    const invalidNames = this.reserveRuntimeServerNames(file, context);
    const out: LocalMcpNativeToolInfo[] = [];
    for (const [server, config] of Object.entries(file.mcpServers)) {
      if (config.enabled === false || invalidNames.has(server)) continue;
      if (!hasLocalCallAdapter(config)) continue;
      const isBuiltinMatrix = isBuiltinMatrixConfig(server, config);
      const rawTools =
        isBuiltinMatrix && !context
          ? readConfiguredTools(config)
          : await this.listToolsLive(server, context);
      out.push(...this.toNativeToolInfos(server, config, rawTools, context));
    }
    return out;
  }

  async listNativeToolsForTurn(
    context?: LocalMcpRuntimeContext,
  ): Promise<LocalMcpNativeToolInfo[]> {
    this.assertOpen();
    const file = await this.readEffectiveFile(context);
    const invalidNames = this.reserveRuntimeServerNames(file, context);
    const discovered = await Promise.all(
      Object.entries(file.mcpServers).map(async ([server, config]) => {
        if (config.enabled === false || invalidNames.has(server) || !hasLocalCallAdapter(config))
          return [];
        const isBuiltinMatrix = isBuiltinMatrixConfig(server, config);
        const rawTools =
          isBuiltinMatrix && !context
            ? readConfiguredTools(config)
            : await this.listToolsForTurn(server, config, context);
        return this.toNativeToolInfos(server, config, rawTools, context);
      }),
    );
    return discovered.flat();
  }

  runtimeToolsFromNative(
    nativeTools: LocalMcpNativeToolInfo[],
    context?: LocalMcpRuntimeContext,
  ): RuntimeTool[] {
    this.assertOpen();
    return nativeTools.map((tool) => {
      const def = {
        name: tool.nativeName,
        description:
          tool.description ?? `Call MCP tool ${tool.toolName} on local MCP server ${tool.server}.`,
        schema: toTypeSchema(tool.inputSchema),
      };
      return {
        def,
        impl: {
          execute: async (_ctx, input, signal): Promise<ToolResult> => {
            if (signal?.aborted) {
              throw new Error(`MCP tool aborted: ${tool.server}/${tool.toolName}`);
            }
            // Forward the pi turn signal into the pool so abort during a
            // long-running remote MCP call (e.g. built-in matrix generation
            // tools) unblocks the tool immediately instead of waiting for the
            // per-server timeout to fire.
            // Silent lossless coercion before dispatch ("42" → 42 against a
            // declared type), like pi's own agent-loop coercion. No model-
            // facing note: every studied harness (pi/deepseek/MiMo/QwenPaw/
            // grok) keeps this quiet (owner decision 2026-11-17).
            const coerced = coerceRuntimeToolInput(def.schema, input);
            const result = await this.call(
              tool.server,
              tool.toolName,
              readRecord(coerced) ?? {},
              {
                context,
                signal,
              },
            );
            const mapped = mapMcpContent(result);
            return {
              tool_name: def.name,
              text: mapped.text,
              content: mapped.content,
              ...(result.isError !== undefined ? { isError: result.isError } : {}),
              details: { mcp: result, server: tool.server, tool: tool.toolName },
              output: { mcp: result },
            };
          },
        },
        source: tool.source,
      };
    });
  }

  async listRuntimeTools(context?: LocalMcpRuntimeContext): Promise<RuntimeTool[]> {
    this.assertOpen();
    return this.runtimeToolsFromNative(await this.listNativeTools(context), context);
  }

  private async listToolsForTurn(
    server: string,
    config: LocalMcpServerConfig,
    context?: LocalMcpRuntimeContext,
  ): Promise<LocalMcpToolInfo[]> {
    const pool = this.options.connectionPool;
    const transport = configToTransportConfig(config);
    if (!pool || !transport) return [];
    const timeoutMs = resolveTurnDiscoveryTimeoutMs({
      transportType: transport.type,
      serverTimeoutMs: configuredTimeout(config),
      ...(this.options.turnDiscoveryTimeoutMs !== undefined
        ? { turnDiscoveryTimeoutMs: this.options.turnDiscoveryTimeoutMs }
        : {}),
      ...(this.options.turnStdioDiscoveryTimeoutMs !== undefined
        ? { turnStdioDiscoveryTimeoutMs: this.options.turnStdioDiscoveryTimeoutMs }
        : {}),
    });
    const controller = new AbortController();
    try {
      const tools = await withConfiguredConnectionTimeout(
        (async () => {
          const overrides = await this.resolveConnectionOverrides(server, config, context, {
            background: true,
          });
          this.assertOpen();
          // zcode-model freshness (cross-harness study 2026-11-17: codex /
          // zcode / grok all cache tools/list on the connection; exact
          // per-question schema rides the tools/list_changed notification,
          // which invalidates the pool snapshot — the next turn's cached
          // listTools refetches it). Upstream behavior restored.
          return pool.listTools(server, overrides, {
            signal: this.connectionSignal(config, controller.signal),
            timeout: timeoutMs,
          });
        })(),
        timeoutMs,
        () => controller.abort(),
      );
      this.recordPublicRuntimeSuccess(server, context, config);
      const binding = this.resolveOAuthBindingForConfig(server, config, context);
      if (binding) this.options.oauthManager?.recordConnectionSuccess(binding);
      return tools;
    } catch (error) {
      if (isMcpAuthRequiredError(error)) {
        const binding = this.resolveOAuthBindingForConfig(server, config, context);
        if (binding) {
          await this.options.oauthManager
            ?.recordAuthRequired(binding, {
              sessionId: context?.sessionId,
            })
            .catch(() => undefined);
        }
        this.recordPublicRuntimeFailure(
          server,
          context,
          'MCP server requires authorization. Run /mcp to authorize.',
          config,
        );
        return [];
      }
      this.recordPublicRuntimeFailure(
        server,
        context,
        error instanceof ConfiguredMcpConnectionTimeoutError
          ? 'MCP server connection timed out. Retry or check its configuration.'
          : 'MCP server connection failed. Retry or check its configuration.',
        config,
      );
      return [];
    }
  }

  private toNativeToolInfos(
    server: string,
    config: LocalMcpServerConfig,
    rawTools: LocalMcpToolInfo[],
    context?: LocalMcpRuntimeContext,
  ): LocalMcpNativeToolInfo[] {
    return projectNativeTools({
      server,
      config,
      rawTools,
      registry: this.getRuntimeNameRegistry(),
      matrixWebSearchOnly: this.isBuiltinMatrixWebSearchOnly(),
      onError: (error) => this.recordPublicRuntimeFailure(server, context, error, config),
    });
  }

  private reserveRuntimeServerNames(
    file: LocalMcpFile,
    context?: LocalMcpRuntimeContext,
  ): ReadonlySet<string> {
    return reserveConfiguredServerNames(
      this.getRuntimeNameRegistry(),
      file.mcpServers,
      (server, error) =>
        this.recordPublicRuntimeFailure(server, context, error, file.mcpServers[server]),
    );
  }

  async call(
    server: string,
    toolName: string,
    args: Record<string, unknown>,
    options: { context?: LocalMcpRuntimeContext; signal?: AbortSignal } = {},
  ): Promise<LocalMcpCallResult> {
    const { context, signal } = options;
    this.assertOpen();
    const config = await this.getServerConfig(server, context);
    if (!config || config.enabled === false) {
      return {
        isError: true,
        content: [{ type: 'text', text: `MCP server "${server}" is not enabled.` }],
      };
    }
    const configuredTool = readConfiguredTools(config).find((item) => item.name === toolName);
    const tool =
      configuredTool ??
      (await this.listToolsLive(server, context)).find((item) => item.name === toolName);
    if (!tool) {
      return {
        isError: true,
        content: [{ type: 'text', text: `MCP tool "${toolName}" not found on "${server}".` }],
      };
    }
    const mockResponses = readRecord(config.metadata?.['mockResponses']);
    const key = toolName;
    const mocked = readRecord(mockResponses?.[key]);
    if (mocked) return normalizeCallResult(mocked);

    return this.callLive(server, config, { toolName, args, context, signal });
  }

  private async callLive(
    server: string,
    config: LocalMcpServerConfig,
    input: {
      toolName: string;
      args: Record<string, unknown>;
      context?: LocalMcpRuntimeContext;
      signal?: AbortSignal;
    },
  ): Promise<LocalMcpCallResult> {
    const { toolName, args, context, signal } = input;
    // Live path: route through the injected connection pool when configured.
    const pool = this.options.connectionPool;
    if (pool) {
      const transport = configToTransportConfig(config);
      if (!transport) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text:
                `MCP server "${server}" has no usable transport (need command for stdio or url for ` +
                'http/sse).',
            },
          ],
        };
      }
      try {
        const overrides = await this.resolveConnectionOverrides(server, config, context, {
          background: true,
        });
        this.assertOpen();
        const result = await pool.callTool(server, toolName, args, overrides, {
          ...(config.timeout && config.timeout > 0 ? { timeout: config.timeout } : {}),
          signal: this.connectionSignal(config, signal),
        });
        this.recordPublicRuntimeSuccess(server, context, config);
        const binding = this.resolveOAuthBindingForConfig(server, config, context);
        if (binding) this.options.oauthManager?.recordConnectionSuccess(binding);
        return result;
      } catch (err) {
        if (isMcpAuthRequiredError(err)) {
          const binding = this.resolveOAuthBindingForConfig(server, config, context);
          if (binding) {
            await this.options.oauthManager
              ?.recordAuthRequired(binding, {
                sessionId: context?.sessionId,
              })
              .catch(() => undefined);
          }
          this.recordPublicRuntimeFailure(
            server,
            context,
            'MCP server requires authorization. Run /mcp to authorize.',
            config,
          );
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `MCP server "${server}" requires authorization. Run /mcp to authorize.`,
              },
            ],
          };
        }
        this.recordPublicRuntimeFailure(
          server,
          context,
          'MCP server connection failed. Retry or check its configuration.',
          config,
        );
        return {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        };
      }
    }

    return {
      isError: true,
      content: [
        {
          type: 'text',
          text:
            `Local MCP server "${server}" is registered natively, but no local connection ` +
            'adapter is configured for this minimal clean-runtime MCP call path.',
        },
      ],
    };
  }

  /**
   * `McpServerLookup` view onto this service for the connection pool.
   * Returns null for unknown / unparseable / disabled servers so the pool
   * fails closed.
   */
  getServerLookup(): McpServerLookup {
    this.assertOpen();
    return {
      getResolvedServer: (serverName: string): ResolvedMcpServer | null => {
        const file = this.withBuiltinServers(this.readFileSyncSafe());
        const normalizedServerName = normalizeServerName(serverName);
        const config = file.mcpServers[normalizedServerName];
        if (!config || config.enabled === false) return null;
        const transport = configToTransportConfig(config);
        if (!transport) return null;
        return {
          name: normalizedServerName,
          transport,
          enabled: true,
          ...(config.timeout && config.timeout > 0 ? { timeout: config.timeout } : {}),
        };
      },
    };
  }

  private readFileSyncSafe(): LocalMcpFile {
    // The pool's `getResolvedServer` is invoked synchronously from connect
    // path; we cache nothing here yet, so do a cheap re-read using the same
    // async helper but capture in a holder. To avoid blocking, we accept that
    // the pool will call us at connect-time (already an async path), so this
    // is fine to be sync-style by returning the cached parse from the most
    // recent async readFile call.
    return this.lastReadFile ?? { mcpServers: {} };
  }

  private withBuiltinServers(file: LocalMcpFile, context?: LocalMcpRuntimeContext): LocalMcpFile {
    if (!this.isBuiltinMatrixEnabled()) return file;
    const matrix = buildBuiltinMatrixServerConfig(
      { ...(context ?? {}), dataDir: this.dataDir() },
      { webSearchOnly: this.isBuiltinMatrixWebSearchOnly() },
    );
    return {
      ...file,
      mcpServers: {
        ...file.mcpServers,
        [BUILTIN_MATRIX_SERVER_NAME]: matrix,
      },
    };
  }

  private isBuiltinMatrixEnabled(): boolean {
    return this.options.builtinMatrix?.enabled === true && !!this.options.connectionPool;
  }

  private isBuiltinMatrixWebSearchOnly(): boolean {
    return this.isBuiltinMatrixEnabled() && this.options.builtinMatrix?.webSearchOnly === true;
  }

  private isBuiltinMatrixServerName(serverName: string): boolean {
    return (
      this.isBuiltinMatrixEnabled() &&
      normalizeServerName(serverName) === BUILTIN_MATRIX_SERVER_NAME
    );
  }

  private resolveOAuthBindingForConfig(
    server: string,
    config: LocalMcpServerConfig,
    context?: LocalMcpRuntimeContext,
  ): McpOAuthBinding | undefined {
    if (!this.options.oauthManager) return undefined;
    if (config.builtin === true || isBuiltinMatrixConfig(server, config)) return undefined;
    if (this.sessionServers.signal(config) || this.isSessionServer(server, context)) {
      return undefined;
    }
    const transport = configToTransportConfig(config);
    if (!transport || (transport.type !== 'http' && transport.type !== 'sse')) return undefined;
    const projectRoot = this.projectMcp.workspaceRootFor(config);
    const target: McpOAuthTarget = projectRoot
      ? { kind: 'project', serverName: server, workspaceRoot: projectRoot }
      : { kind: 'user', serverName: server };
    return resolveMcpOAuthBinding({
      target,
      serverUrl: transport.url,
      oauth: config.oauth,
      headers: config.headers,
    });
  }

  private async resolveConnectionOverrides(
    server: string,
    config: LocalMcpServerConfig,
    context?: LocalMcpRuntimeContext,
    options?: { readonly background?: boolean },
  ): Promise<McpConnectionTokenOverrides | undefined> {
    const session = this.sessionServers.overrides(server, config, context?.sessionId);
    if (session) return session;
    if (sessionMcpOnlyFromEnv(process.env)) {
      throw new Error('Session MCP configuration changed before connection.');
    }
    const project = this.projectMcp.overrides(config);
    if (project) {
      return this.attachOAuthOverrides(server, config, context, project, options);
    }
    const base =
      context === undefined
        ? await this.options.resolveTokenOverrides?.(server, config)
        : await this.options.resolveTokenOverrides?.(server, config, context);
    if (isBuiltinMatrixConfig(server, config)) {
      return matrixTokenOverrides(this.dataDir(), base, context);
    }
    return this.attachOAuthOverrides(server, config, context, base ?? undefined, options);
  }

  private async attachOAuthOverrides(
    server: string,
    config: LocalMcpServerConfig,
    context: LocalMcpRuntimeContext | undefined,
    base: McpConnectionTokenOverrides | undefined,
    options?: { readonly background?: boolean },
  ): Promise<McpConnectionTokenOverrides | undefined> {
    const oauthManager = this.options.oauthManager;
    if (!oauthManager) return base;
    const binding = this.resolveOAuthBindingForConfig(server, config, context);
    if (!binding) return base;
    const authProvider = await oauthManager.createAuthProvider(binding, {
      background: options?.background,
      sessionId: context?.sessionId,
    });
    const fetchImpl =
      binding.privateNetwork === 'deny' ? oauthManager.fetchForBinding(binding) : undefined;
    if (!authProvider && !fetchImpl) return base;
    return {
      ...(base ?? {}),
      ...(authProvider ? { authProvider } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    };
  }

  async listMcpAuthStates(options?: {
    readonly workspaceRoot?: string;
    readonly sessionId?: string;
  }): Promise<readonly McpOAuthTargetState[]> {
    this.assertOpen();
    const oauthManager = this.options.oauthManager;
    if (!oauthManager) return [];
    const bindings: McpOAuthBinding[] = [];

    const userFile = await this.readFile();
    for (const [serverName, config] of Object.entries(userFile.mcpServers)) {
      if (!isUserConfiguredServer(config) || config.enabled === false) continue;
      const transport = configToTransportConfig(config);
      if (!transport || (transport.type !== 'http' && transport.type !== 'sse')) continue;
      bindings.push(
        resolveMcpOAuthBinding({
          target: { kind: 'user', serverName },
          serverUrl: transport.url,
          oauth: config.oauth,
          headers: config.headers,
        }),
      );
    }

    if (options?.workspaceRoot) {
      const projectDoc = await readProjectMcpConfig(options.workspaceRoot);
      for (const entry of projectDoc.entries) {
        if (!entry.config || entry.error || entry.config.enabled === false) continue;
        const transport = configToTransportConfig(entry.config);
        if (!transport || (transport.type !== 'http' && transport.type !== 'sse')) continue;
        bindings.push(
          resolveMcpOAuthBinding({
            target: { kind: 'project', serverName: entry.name, workspaceRoot: projectDoc.root },
            serverUrl: transport.url,
            oauth: entry.config.oauth,
            headers: entry.config.headers,
          }),
        );
      }
    }

    for (const pluginServer of this.pluginAuthServersProvider?.() ?? []) {
      bindings.push(
        resolveMcpOAuthBinding({
          target: {
            kind: 'plugin',
            serverName: pluginServer.serverName,
            pluginName: pluginServer.pluginName,
            ...(pluginServer.pluginMarketplace
              ? { pluginMarketplace: pluginServer.pluginMarketplace }
              : {}),
          },
          serverUrl: pluginServer.url,
          oauth: pluginServer.oauth,
          headers: pluginServer.headers,
        }),
      );
    }

    return Promise.all(bindings.map((binding) => oauthManager.getTargetState(binding)));
  }

  private async resolveTargetBinding(target: McpOAuthTarget): Promise<{
    readonly binding: McpOAuthBinding;
    readonly probe: (binding: McpOAuthBinding) => Promise<void>;
    readonly disconnect: () => Promise<void>;
  }> {
    if (target.kind === 'user') {
      const file = await this.readFile();
      const config = file.mcpServers[target.serverName];
      if (!config || !isUserConfiguredServer(config)) {
        throw new McpOAuthError('MCP_OAUTH_TARGET_NOT_FOUND', undefined, 404);
      }
      const transport = configToTransportConfig(config);
      if (!transport || (transport.type !== 'http' && transport.type !== 'sse')) {
        throw new McpOAuthError('MCP_OAUTH_TRANSPORT_UNSUPPORTED', undefined, 400);
      }
      const binding = resolveMcpOAuthBinding({
        target,
        serverUrl: transport.url,
        oauth: config.oauth,
        headers: config.headers,
      });
      return {
        binding,
        disconnect: async () => {
          await this.options.connectionPool?.disconnect(target.serverName);
        },
        probe: async () => {
          const pool = this.options.connectionPool;
          if (!pool) return;
          const overrides = await this.resolveConnectionOverrides(target.serverName, config);
          await pool.listTools(target.serverName, overrides);
        },
      };
    }

    if (target.kind === 'project') {
      const doc = await readProjectMcpConfig(target.workspaceRoot);
      const entry = doc.entries.find((item) => item.name === target.serverName);
      if (!entry?.config || entry.error) {
        throw new McpOAuthError('MCP_OAUTH_TARGET_NOT_FOUND', undefined, 404);
      }
      const transport = configToTransportConfig(entry.config);
      if (!transport || (transport.type !== 'http' && transport.type !== 'sse')) {
        throw new McpOAuthError('MCP_OAUTH_TRANSPORT_UNSUPPORTED', undefined, 400);
      }
      const normalizedTarget: McpOAuthTarget = {
        kind: 'project',
        serverName: target.serverName,
        workspaceRoot: doc.root,
      };
      const binding = resolveMcpOAuthBinding({
        target: normalizedTarget,
        serverUrl: transport.url,
        oauth: entry.config.oauth,
        headers: entry.config.headers,
      });
      return {
        binding,
        disconnect: async () => {
          await this.projectMcp.disconnectMatching(doc.root, target.serverName);
        },
        probe: async (probeBinding) => {
          const pool = this.options.connectionPool;
          if (!pool || !this.options.oauthManager) return;
          const authProvider = await this.options.oauthManager.createAuthProvider(probeBinding);
          const fetchImpl = this.options.oauthManager.fetchForBinding(probeBinding);
          const overrides: McpConnectionTokenOverrides = {
            connectionKey: `project-probe:${probeBinding.credentialKey}`,
            serverOverride: {
              name: target.serverName,
              enabled: true,
              transport: { ...transport, protectHeadersOnRedirect: true },
              workspaceRoot: doc.root,
              ...(entry.config?.timeout ? { timeout: entry.config.timeout } : {}),
            },
            ...(authProvider ? { authProvider } : {}),
            fetchImpl,
          };
          try {
            await pool.listTools(target.serverName, overrides);
          } finally {
            await pool.disconnect(target.serverName, { connectionKey: overrides.connectionKey });
          }
        },
      };
    }

    const pluginServer = (this.pluginAuthServersProvider?.() ?? []).find(
      (item) =>
        item.serverName === target.serverName &&
        item.pluginName === target.pluginName &&
        (target.pluginMarketplace === undefined ||
          item.pluginMarketplace === target.pluginMarketplace),
    );
    if (!pluginServer) {
      throw new McpOAuthError('MCP_OAUTH_TARGET_NOT_FOUND', undefined, 404);
    }
    const normalizedTarget: McpOAuthTarget = {
      kind: 'plugin',
      serverName: pluginServer.serverName,
      pluginName: pluginServer.pluginName,
      ...(pluginServer.pluginMarketplace
        ? { pluginMarketplace: pluginServer.pluginMarketplace }
        : {}),
    };
    const binding = resolveMcpOAuthBinding({
      target: normalizedTarget,
      serverUrl: pluginServer.url,
      oauth: pluginServer.oauth,
      headers: pluginServer.headers,
    });
    return {
      binding,
      disconnect: pluginServer.disconnect,
      probe: async (probeBinding) => {
        if (pluginServer.probe) {
          await pluginServer.probe(probeBinding);
        }
      },
    };
  }

  async testMcpAuth(target: McpOAuthTarget): Promise<McpOAuthTestResult> {
    this.assertOpen();
    const oauthManager = this.requireOAuthManager();
    const { binding, probe } = await this.resolveTargetBinding(target);
    return oauthManager.test(binding, probe);
  }

  async startMcpAuth(input: McpOAuthStartInput): Promise<McpOAuthStartResult> {
    this.assertOpen();
    const oauthManager = this.requireOAuthManager();
    const { binding } = await this.resolveTargetBinding(input.target);
    return oauthManager.start(binding, {
      forceReauth: input.forceReauth,
      confirmationToken: input.confirmationToken,
    });
  }

  async cancelMcpAuth(attemptId: string): Promise<{ readonly cancelled: boolean }> {
    this.assertOpen();
    const oauthManager = this.requireOAuthManager();
    return { cancelled: await oauthManager.cancel(attemptId) };
  }

  async completeMcpAuth(attemptId: string, redirectUrl: string): Promise<McpOAuthCompleteResult> {
    this.assertOpen();
    const oauthManager = this.requireOAuthManager();
    return oauthManager.complete(attemptId, redirectUrl);
  }

  async clearMcpAuth(target: McpOAuthTarget): Promise<McpOAuthTargetState> {
    this.assertOpen();
    const oauthManager = this.requireOAuthManager();
    const { binding, disconnect } = await this.resolveTargetBinding(target);
    const state = await oauthManager.clear(binding);
    await disconnect().catch(() => undefined);
    return state;
  }

  async setMcpUserClientSecret(
    serverName: string,
    secret: string | null,
  ): Promise<{ readonly configured: boolean }> {
    this.assertOpen();
    const oauthManager = this.requireOAuthManager();
    const file = await this.readFile(true);
    requireUserConfiguredServer(file, serverName);
    const result = await oauthManager.setUserClientSecret(serverName, secret);
    await this.options.connectionPool?.disconnect(serverName);
    return result;
  }

  async disconnectForOAuthBinding(binding: McpOAuthBinding): Promise<void> {
    const target = binding.target;
    if (target.kind === 'user') {
      await this.options.connectionPool?.disconnect(target.serverName);
      this.resetPublicRuntimeStatus(target.serverName);
      return;
    }
    if (target.kind === 'project') {
      await this.projectMcp.disconnectMatching(
        target.workspaceRoot,
        target.serverName,
      );
      return;
    }
    const pluginServer = (this.pluginAuthServersProvider?.() ?? []).find(
      (item) =>
        item.serverName === target.serverName &&
        item.pluginName === target.pluginName &&
        (target.pluginMarketplace === undefined ||
          item.pluginMarketplace === target.pluginMarketplace),
    );
    await pluginServer?.disconnect();
  }

  private requireOAuthManager(): McpOAuthManager {
    if (!this.options.oauthManager) {
      throw new McpOAuthError('MCP_OAUTH_UNSUPPORTED', undefined, 501);
    }
    return this.options.oauthManager;
  }

  private connectionSignal(config: LocalMcpServerConfig, signal?: AbortSignal): AbortSignal {
    const project = this.projectMcp.signal(config);
    const session = this.sessionServers.signal(config);
    return AbortSignal.any([
      this.shutdownSignal.signal,
      ...(signal ? [signal] : []),
      ...(project ? [project] : []),
      ...(session ? [session] : []),
    ]);
  }

  private unavailableReason(config: LocalMcpServerConfig): string | undefined {
    const hasMockAdapter = Boolean(readRecord(config.metadata?.['mockResponses']));
    if (!configToTransportConfig(config) && !hasMockAdapter) {
      return 'MCP server transport is incomplete. Configure a command or URL and retry.';
    }
    if (!this.options.connectionPool && !hasMockAdapter) {
      return 'MCP connection support is unavailable in this Runtime.';
    }

    return undefined;
  }
  private nowMs(): number {
    return this.options.nowMs?.() ?? Date.now();
  }

  private async readEffectiveFile(context?: LocalMcpRuntimeContext): Promise<LocalMcpFile> {
    if (sessionMcpOnlyFromEnv(process.env)) {
      const session = context?.sessionId ? this.sessionServers.get(context.sessionId) : undefined;
      return { mcpServers: session ?? {} };
    }
    const configured = await this.readFile();
    const base = noBuiltinToolsFromEnv(process.env) ? configured : this.withBuiltinServers(configured, context);
    const project = await this.enqueueMutation(() => this.projectMcp.resolve(context));
    const session = context?.sessionId ? this.sessionServers.get(context.sessionId) : undefined;
    return { mcpServers: { ...base.mcpServers, ...project, ...session } };
  }

  private filePath(): string {
    return join(this.dataDir(), 'mcp.json');
  }

  private async readRawDocument(): Promise<LocalMcpRawDocument> {
    try {
      const parsed = JSON.parse(await readFile(this.filePath(), 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { document: {}, servers: {} };
      }
      const document = parsed as Record<string, unknown>;
      const rawServers = readRecord(document['mcpServers']) ?? {};
      return { document, servers: rawServers };
    } catch {
      return { document: {}, servers: {} };
    }
  }

  private normalizeRawServers(servers: Readonly<Record<string, unknown>>): LocalMcpFile {
    const normalized: Record<string, LocalMcpServerConfig> = {};
    for (const [name, rawConfig] of Object.entries(servers)) {
      const rawConfigObject = readRecord(rawConfig);
      if (!rawConfigObject) continue;
      const serverName = normalizeServerName(name);
      const config = normalizeServerConfig(rawConfigObject);
      if (
        !isRetiredLegacyMatrixMcpServerConfig(serverName, config) &&
        !(isBuiltinMatrixConfig(serverName, config) && !this.isBuiltinMatrixEnabled()) &&
        !isRetiredLegacyCuMcpServerConfig(serverName, config) &&
        !(serverName === 'nd' && config.builtin === true)
      ) {
        normalized[serverName] = config;
      }
    }
    return { mcpServers: normalized };
  }

  private readFile(failClosed = false): Promise<LocalMcpFile> {
    // Reads can persist retired-server cleanup, so read the latest document inside
    // the same queue as explicit writes. Mutations use the inner method to avoid re-entry.
    return this.enqueueMutation(() => this.readFileWithinMutation(failClosed));
  }

  private async readFileWithinMutation(failClosed = false): Promise<LocalMcpFile> {
    const pending = readLocalMcpFile(this.filePath(), failClosed);
    this.pendingReads.add(pending);
    try {
      const file = await pending;
      this.lastReadFile = this.isBuiltinMatrixEnabled()
        ? file
        : {
            ...file,
            mcpServers: Object.fromEntries(
              Object.entries(file.mcpServers).filter(
                ([name, config]) => !isBuiltinMatrixConfig(name, config),
              ),
            ),
          };
      return this.lastReadFile;
    } catch (error) {
      this.lastReadFile = { mcpServers: {} };
      throw error;
    } finally {
      this.pendingReads.delete(pending);
    }
  }
  private async writeFile(file: LocalMcpFile): Promise<void> {
    await writeLocalMcpFile(this.filePath(), file);
    this.lastReadFile = file;
  }

  private async writeRawDocument(document: Record<string, unknown>): Promise<void> {
    const filePath = this.filePath();
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  }

  private async writeConfiguredMutation(serverName: string, file: LocalMcpFile): Promise<void> {
    await this.options.connectionPool?.disconnect(serverName);
    await this.writeFile(file);
    await this.options.connectionPool?.disconnect(serverName);
    this.resetPublicRuntimeStatus(serverName);
    this.notifyServerChangeListeners();
  }

  private recordPublicRuntimeSuccess(
    serverName: string,
    context?: LocalMcpRuntimeContext,
    config?: LocalMcpServerConfig,
  ): void {
    if ((config && this.sessionServers.signal(config)) || this.isSessionServer(serverName, context)) return;
    if (this.projectMcp.record(config)) return;
    const normalized = normalizeServerName(serverName);
    this.publicRuntimeErrors.delete(normalized);
    this.publiclyAvailableServers.add(normalized);
  }

  private recordPublicRuntimeFailure(
    serverName: string,
    context: LocalMcpRuntimeContext | undefined,
    error: string,
    config?: LocalMcpServerConfig,
  ): void {
    if ((config && this.sessionServers.signal(config)) || this.isSessionServer(serverName, context)) return;
    if (this.projectMcp.record(config, error)) return;
    const normalized = normalizeServerName(serverName);
    this.publiclyAvailableServers.delete(normalized);
    this.publicRuntimeErrors.set(normalized, error);
  }

  private isSessionServer(serverName: string, context?: LocalMcpRuntimeContext): boolean {
    return Boolean(
      context?.sessionId &&
      this.sessionServers.get(context.sessionId)?.[normalizeServerName(serverName)],
    );
  }

  private resetPublicRuntimeStatus(serverName: string): void {
    const normalized = normalizeServerName(serverName);
    this.publicRuntimeErrors.delete(normalized);
    this.publiclyAvailableServers.delete(normalized);
  }

  private notifyServerChangeListeners(): void {
    for (const listener of this.serverChangeListeners) listener();
  }

  private enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.mutationQueue;
    const result = (async () => {
      await previous;
      return operation();
    })();
    this.mutationQueue = (async () => {
      try {
        await result;
      } catch {
        /* Keep admission queue usable after failure. */
      }
    })();
    return result;
  }
}

function configuredTimeout(config: LocalMcpServerConfig): number {
  return config.timeout && config.timeout > 0 ? config.timeout : MCP_DEFAULTS.timeout;
}
function matrixTokenOverrides(
  dataDir: string,
  base: McpConnectionTokenOverrides | undefined,
  context?: LocalMcpRuntimeContext,
): McpConnectionTokenOverrides {
  const matrixOverrides = buildBuiltinMatrixTokenOverrides({
    ...(context ?? {}),
    dataDir,
  });
  return {
    ...(base ?? {}),
    connectionKey: matrixOverrides.connectionKey,
    env: {
      ...(base?.env ?? {}),
      ...matrixOverrides.env,
    },
    ...(base?.headers ? { headers: base.headers } : {}),
  };
}
