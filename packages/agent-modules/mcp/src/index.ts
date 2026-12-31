export {
  McpConnectionPool,
  McpToolCallNotDispatchedError,
  McpToolCallTimeoutError,
  type McpConnectionPoolOptions,
  type McpServerLookup,
} from './runtime/connection-pool.js';
export { describeMcpCallError, type McpCallErrorRaw } from './runtime/call-error.js';
export {
  type McpAuthChallenge,
  type McpAuthRequiredListener,
  type McpAuthRequiredReason,
  type McpChallengeInput,
  type McpRequestAuthorizer,
} from './runtime/auth.js';
export {
  MCP_DEFAULTS,
  NOOP_MCP_RUNTIME_LOGGER,
  toMcpToolInfo,
  type HttpTransportConfig,
  type McpCallOptions,
  type McpConnection,
  type McpConnectionKey,
  type McpConnectionState,
  type McpConnectionTokenOverrides,
  type McpPoolMetrics,
  type McpReadResourceResult,
  type McpResourceInfo,
  type McpResourceTemplateInfo,
  type McpRuntimeLogger,
  type McpTokenProvider,
  type McpToolCallResult,
  type McpToolInfo,
  type ResolvedMcpServer,
  type SseTransportConfig,
  type StderrLineObserver,
  type StdioEnvPolicy,
  type StdioTransportConfig,
  type TransportConfig,
} from './runtime/types.js';
export { createTransport, type McpTransportFactoryOptions } from './runtime/transport/factory.js';
export { createHttpTransport } from './runtime/transport/http.js';
export { buildProcessEnv, createStdioTransport } from './runtime/transport/stdio.js';
export {
  McpPrivateNetworkError,
  assertMcpTransportUrlAllowed,
  isBlockedPrivateDestination,
  isLoopbackHost,
  isPrivateAddress,
  isUnspecifiedIpAddress,
  stripHostBrackets,
  type McpHostResolver,
  type McpPrivateNetworkPolicy,
} from './runtime/transport/network-guard.js';
export {
  createBearerAuthProvider,
  type BearerAuthProviderOptions,
} from './runtime/transport/auth.js';
export {
  MCP_RUNTIME_TOOL_NAME_MAX_LENGTH,
  buildMcpServerRuntimeName,
  buildMcpToolRuntimeName,
} from './runtime/tool-name.js';

export {
  McpNameRegistry,
  configuredMcpNameKey,
  pluginMcpNameKey,
  type McpNameAssignments,
} from './runtime/name-registry.js';

// Re-export the pinned pi-mcp protocol surface the product facade bridges to
// (§4 :504 — @mavis/mcp remains the facade over pi-mcp). Consumers get the
// protocol types/errors from one specifier instead of importing the vendored
// package directly.
export { findMcpAuthRequiredError, isMcpAuthRequiredError } from './oauth.js';

export {
  type AuthProvider,
  McpAuthRequiredError,
  McpClient,
  type McpClientOptions,
  McpError,
  McpHttpError,
  type McpRequestOptions,
  McpSessionExpiredError,
  type McpTransport,
} from '@earendil-works/pi-mcp';
