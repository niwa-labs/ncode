import type { McpServerDisclosureMode, McpToolEntry } from '@mavis/agent-tools';
import type {
  LocalMavisMcpAdapter,
  ManagedBackendRoutingContext as LocalRuntimeRoutingContext,
} from '@mavis/agent-tools/desktop';
import type { McpConnectionPool } from '@mavis/mcp/runtime/connection-pool';
import type { McpConnectionTokenOverrides, McpToolCallResult } from '@mavis/mcp/runtime/types';
import type {
  McpOAuthCompleteResult,
  McpOAuthConfig,
  McpOAuthManager,
  McpOAuthStartInput,
  McpOAuthStartResult,
  McpOAuthTarget,
  McpOAuthTargetState,
  McpOAuthTestResult,
} from './oauth/index.js';

export type {
  McpOAuthCompleteResult,
  McpOAuthConfig,
  McpOAuthConfirmation,
  McpOAuthStartInput,
  McpOAuthStartResult,
  McpOAuthTarget,
  McpOAuthTargetState,
  McpOAuthTestResult,
} from './oauth/index.js';

export interface McpAuthService {
  list(options?: { readonly workspaceRoot?: string; readonly sessionId?: string }): Promise<
    readonly McpOAuthTargetState[]
  >;
  test(target: McpOAuthTarget): Promise<McpOAuthTestResult>;
  start(input: McpOAuthStartInput): Promise<McpOAuthStartResult>;
  cancel(attemptId: string): Promise<{ readonly cancelled: boolean }>;
  complete(attemptId: string, redirectUrl: string): Promise<McpOAuthCompleteResult>;
  clear(target: McpOAuthTarget): Promise<McpOAuthTargetState>;
  setUserClientSecret(
    serverName: string,
    secret: string | null,
  ): Promise<{ readonly configured: boolean }>;
}

type McpTransport = 'stdio' | 'http' | 'streamable-http' | 'sse';

export type McpServerConfig =
  | {
      readonly transport: 'stdio';
      readonly command: string;
      readonly args?: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
      readonly timeoutMs?: number;
      readonly description?: string;
    }
  | {
      readonly transport: Exclude<McpTransport, 'stdio'>;
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly oauth?: McpOAuthConfig;
      readonly timeoutMs?: number;
      readonly description?: string;
    };

export interface McpServerSummary {
  readonly name: string;
  readonly enabled: boolean;
  readonly transport: McpTransport;
  readonly description?: string;
  readonly endpoint?: string;
  readonly configJson: '{}';
}

export interface McpServerDetail {
  readonly name: string;
  readonly enabled: boolean;
  readonly config: McpServerConfig;
  readonly oauthClientSecretConfigured?: boolean;
}

interface McpConnectionTestResult {
  readonly success: boolean;
  readonly toolCount?: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface McpSettingsService {
  list(keyword?: string): Promise<readonly McpServerSummary[]>;
  get(name: string): Promise<McpServerDetail | undefined>;
  create(name: string, config: McpServerConfig, enabled?: boolean): Promise<McpServerDetail>;
  update(name: string, config: McpServerConfig): Promise<McpServerDetail>;
  delete(name: string): Promise<boolean>;
  setEnabled(name: string, enabled: boolean): Promise<McpServerSummary>;
  test(name: string): Promise<McpConnectionTestResult>;
}

export interface LocalMcpToolInfo {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface LocalMcpNativeToolInfo extends LocalMcpToolInfo {
  server: string;
  toolName: string;
  nativeName: string;
  transport: string;
  builtin: boolean;
  configured: boolean;
  source: 'builtin-matrix' | 'builtin' | 'configured';
  disclosure?: McpServerDisclosureMode;
}

export interface LocalMcpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  type?: 'stdio' | 'http' | 'sse' | 'streamable-http';
  auth?: Record<string, unknown>;
  oauth?: McpOAuthConfig;
  enabled?: boolean;
  configured?: boolean;
  builtin?: boolean;
  defer?: boolean;
  disclosure?: McpServerDisclosureMode;
  description?: string;
  timeout?: number;
  metadata?: Record<string, unknown>;
  headers?: Record<string, string>;
  tools?: LocalMcpToolInfo[];
}

export interface LocalMcpManagedServerSummary {
  name: string;
  enabled: boolean;
  transport?: string;
  description?: string;
  configJson: string;
}

type ConfiguredMcpTransport = 'stdio' | 'http' | 'streamable-http' | 'sse';

export type ConfiguredMcpServerInput =
  | {
      transport: 'stdio';
      command: string;
      args?: string[];
      env?: Record<string, string>;
      timeoutMs?: number;
      description?: string;
    }
  | {
      transport: Exclude<ConfiguredMcpTransport, 'stdio'>;
      url: string;
      headers?: Record<string, string>;
      oauth?: McpOAuthConfig;
      timeoutMs?: number;
      description?: string;
    };

export interface ConfiguredMcpServerSummary {
  name: string;
  enabled: boolean;
  transport: ConfiguredMcpTransport;
  description?: string;
  endpoint?: string;
  /** Retained for wire compatibility; list responses never expose configuration secrets. */
  configJson: '{}';
}

export interface ConfiguredMcpServerDetail {
  name: string;
  enabled: boolean;
  config: ConfiguredMcpServerInput;
  oauthClientSecretConfigured?: boolean;
}

export interface ConfiguredMcpConnectionTestResult {
  success: boolean;
  toolCount?: number;
  errorCode?:
    | 'MCP_SERVER_DISABLED'
    | 'MCP_CONNECTION_UNAVAILABLE'
    | 'MCP_CONNECTION_TIMEOUT'
    | 'MCP_COMMAND_NOT_FOUND'
    | 'MCP_HANDSHAKE_FAILED'
    | 'MCP_CONNECTION_FAILED';
  errorMessage?: string;
}

type LocalMcpPublicStatus = 'available' | 'configured' | 'disabled' | 'error' | 'unavailable';

export interface LocalMcpPublicServerStatus {
  name: string;
  enabled: boolean;
  transport: 'stdio' | 'http' | 'sse' | 'none';
  description?: string;
  status: LocalMcpPublicStatus;
  available: boolean;
  error?: string;
}

export interface LocalMcpPublicServerCapability extends LocalMcpPublicServerStatus {
  sourceKind: 'builtin' | 'configured';
  sourceScope?: 'project' | 'session';
  managed: boolean;
  tools: Array<{ name: string; description?: string }>;
}

/** Public alias retained for local-runtime callers; MCP owns the wire shape. */
export type LocalMcpCallResult = McpToolCallResult;

export interface LocalMcpAuthContext {
  accessToken?: string;
  realUserID?: string;
  userEmail?: string;
  userName?: string;
  subUserName?: string;
}

export interface LocalMcpRuntimeContext {
  /** Runtime Session whose ephemeral MCP overlay should be used for this turn. */
  sessionId?: string;
  workspaceRoot?: string;
  /** local-runtime dataDir; builtin matrix derives its assets input root from it. */
  dataDir?: string;
  authContext?: LocalMcpAuthContext;
  routingContext?: LocalRuntimeRoutingContext;
}

interface LocalMcpBuiltinMatrixOptions {
  enabled?: boolean;
  /**
   * When true, the built-in Matrix MCP server exposes only `web_search`. Used
   * when mcode-tools owns the Matrix media/generation tools but does NOT
   * provide web search, so the Matrix stdio child must stay alive to keep
   * `web_search` available while the redundant media tools are hidden.
   */
  webSearchOnly?: boolean;
}

export interface LocalMcpServiceOptions {
  nowMs?: () => number;
  /**
   * Live MCP connection pool. When provided, `LocalMcpService.call()` and
   * `.listTools()` will spawn the configured stdio/http transport and route
   * through it. When omitted, the service falls back to `metadata.mockResponses`
   * (the legacy clean-runtime path used by host-side tests).
   *
   * `resolveTokenOverrides` is invoked per-call so the caller can inject
   * identity headers / env at spawn time (e.g. archon parent user id).
   */
  connectionPool?: McpConnectionPool;
  /**
   * Discovery budget for remote servers (and for stdio when no stdio budget is
   * set) during turn assembly. Overrides MCODE_MCP_REMOTE_DISCOVERY_TIMEOUT_MS;
   * the default is 30 s.
   */
  turnDiscoveryTimeoutMs?: number;
  /**
   * Discovery budget for stdio servers, which may cold-start through npx/uvx.
   * Overrides MCODE_MCP_STDIO_DISCOVERY_TIMEOUT_MS; the default is 30 s.
   */
  turnStdioDiscoveryTimeoutMs?: number;
  builtinMatrix?: LocalMcpBuiltinMatrixOptions;
  oauthManager?: McpOAuthManager;
  resolveTokenOverrides?: (
    serverName: string,
    config?: LocalMcpServerConfig,
    context?: LocalMcpRuntimeContext,
  ) => McpConnectionTokenOverrides | undefined | Promise<McpConnectionTokenOverrides | undefined>;
}

export interface LocalMcpSessionServer {
  readonly name: string;
  readonly config: LocalMcpServerConfig;
  /** Absolute stdio cwd supplied by the local host. ACP clients do not set this field. */
  readonly cwd?: string;
}

type Emit = (type: string, payload: Record<string, unknown>) => void;

/** Capabilities consumed by turn assembly and the not-yet-migrated standalone Skill registry. */
export interface McpRuntimeCapability {
  isBuiltinMatrixAvailable(): boolean;
  readConfiguredServerNames(): Promise<Set<string>>;
  createMavisAdapter(emit: Emit): LocalMavisMcpAdapter;
  listToolEntriesForTurn(input: {
    sessionId: string;
    workspaceRoot: string;
    authContext?: LocalMcpRuntimeContext['authContext'];
    routingContextGetter?: () => LocalMcpRuntimeContext['routingContext'];
    emitBusEvent: Emit;
  }): Promise<McpToolEntry[]>;
}

/** Process-local project configuration inspection; never includes credentials. */
export interface ProjectMcpPreview {
  path: string;
  digest: string;
  error?: string;
  servers: Array<{
    name: string;
    transport: string;
    target: string;
    status: 'configured' | 'available' | 'disabled' | 'error';
    error?: string;
  }>;
}
