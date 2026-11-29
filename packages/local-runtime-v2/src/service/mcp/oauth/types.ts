export interface McpOAuthConfig {
  readonly clientId?: string;
  readonly scopes?: readonly string[];
  readonly callbackPort?: number;
  readonly callbackHost?: 'localhost' | '127.0.0.1';
  /** Allowed only for compatible Codex plugin MCP servers (loopback HTTP). */
  readonly callbackUrl?: string;
  readonly authServerMetadataUrl?: string;
}

export type McpOAuthErrorCode =
  | 'MCP_AUTH_REQUIRED'
  | 'MCP_OAUTH_DISCOVERY_FAILED'
  | 'MCP_OAUTH_METADATA_INVALID'
  | 'MCP_OAUTH_PKCE_UNSUPPORTED'
  | 'MCP_OAUTH_REGISTRATION_FAILED'
  | 'MCP_OAUTH_CALLBACK_PORT_IN_USE'
  | 'MCP_OAUTH_ISSUER_MISMATCH'
  | 'MCP_OAUTH_ACCESS_DENIED'
  | 'MCP_OAUTH_TOKEN_EXCHANGE_FAILED'
  | 'MCP_OAUTH_CLIENT_REJECTED'
  | 'MCP_OAUTH_ATTEMPT_NOT_FOUND'
  | 'MCP_OAUTH_STATIC_AUTHORIZATION'
  | 'MCP_OAUTH_TRANSPORT_UNSUPPORTED'
  | 'MCP_OAUTH_PRIVATE_NETWORK_BLOCKED'
  | 'MCP_OAUTH_TARGET_NOT_FOUND'
  | 'MCP_OAUTH_UNSUPPORTED';

export const MCP_OAUTH_ERROR_MESSAGES: Readonly<Record<McpOAuthErrorCode, string>> = Object.freeze({
  MCP_AUTH_REQUIRED: 'Authorization is required.',
  MCP_OAUTH_DISCOVERY_FAILED: "Couldn't discover this server's authorization settings.",
  MCP_OAUTH_METADATA_INVALID: 'The authorization server returned invalid or unsafe metadata.',
  MCP_OAUTH_PKCE_UNSUPPORTED: "The authorization server doesn't support PKCE (S256).",
  MCP_OAUTH_REGISTRATION_FAILED: "Couldn't register MiniMax Code with the authorization server.",
  MCP_OAUTH_CALLBACK_PORT_IN_USE:
    'The configured callback port is in use. Free the port or change oauth.callbackPort.',
  MCP_OAUTH_ISSUER_MISMATCH: 'The authorization response came from an unexpected issuer.',
  MCP_OAUTH_ACCESS_DENIED: 'Authorization was denied.',
  MCP_OAUTH_TOKEN_EXCHANGE_FAILED: "Couldn't exchange the authorization code for a token.",
  MCP_OAUTH_CLIENT_REJECTED: 'The authorization server rejected the configured client.',
  MCP_OAUTH_ATTEMPT_NOT_FOUND: 'This authorization attempt expired or was replaced. Start again.',
  MCP_OAUTH_STATIC_AUTHORIZATION:
    'This server uses a configured Authorization header, so OAuth is not used.',
  MCP_OAUTH_TRANSPORT_UNSUPPORTED: 'Only remote HTTP and SSE servers support OAuth.',
  MCP_OAUTH_PRIVATE_NETWORK_BLOCKED:
    'Authorization endpoints on private networks are blocked for this source.',
  MCP_OAUTH_TARGET_NOT_FOUND: 'MCP server not found.',
  MCP_OAUTH_UNSUPPORTED: "This server's OAuth configuration isn't supported.",
});

export class McpOAuthError extends Error {
  readonly code: McpOAuthErrorCode;
  readonly statusCode: number;

  constructor(
    code: McpOAuthErrorCode,
    message?: string,
    statusCode = 400,
    options?: ErrorOptions,
  ) {
    super(message ?? MCP_OAUTH_ERROR_MESSAGES[code], options);
    this.name = 'McpOAuthError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export type McpOAuthTarget =
  | {
      readonly kind: 'user';
      readonly serverName: string;
    }
  | {
      readonly kind: 'project';
      readonly serverName: string;
      readonly workspaceRoot: string;
    }
  | {
      readonly kind: 'plugin';
      readonly serverName: string;
      readonly pluginName: string;
      readonly pluginMarketplace?: string;
    };

export type McpOAuthAuthState =
  | 'unknown'
  | 'not_required'
  | 'static'
  | 'needs_auth'
  | 'needs_reauth'
  | 'authorizing'
  | 'authorized'
  | 'failed';

export type McpOAuthTrust = 'trusted' | 'confirm';
export type McpOAuthPrivateNetworkPolicy = 'allow' | 'deny';

export interface McpOAuthTargetState {
  readonly target: McpOAuthTarget;
  readonly authState: McpOAuthAuthState;
  readonly trust: McpOAuthTrust;
  readonly serverOrigin?: string;
  readonly reason?: string;
  readonly missingScopes?: readonly string[];
  readonly attemptId?: string;
  readonly lastAttemptId?: string;
  readonly lastAttemptOutcome?: 'authorized' | 'failed' | 'cancelled';
  readonly lastAttemptErrorCode?: string;
  readonly clientSecretConfigured?: boolean;
}

export interface McpOAuthBinding {
  readonly target: McpOAuthTarget;
  readonly namespace: string;
  readonly serverUrl: string;
  readonly canonicalServerUrl: string;
  readonly credentialKey: string;
  readonly oauth?: McpOAuthConfig;
  readonly hasStaticAuthorization: boolean;
  readonly trust: McpOAuthTrust;
  readonly privateNetwork: McpOAuthPrivateNetworkPolicy;
  readonly sourceLabel: string;
}

export interface McpOAuthConfirmation {
  readonly sourceLabel: string;
  readonly serverOrigin: string;
  readonly issuer: string;
  readonly authorizationHost?: string;
  readonly clientId: string;
  readonly confirmationToken: string;
}

export type McpOAuthStartResult =
  | {
      readonly status: 'authorized';
      readonly state: McpOAuthTargetState;
    }
  | {
      readonly status: 'confirm';
      readonly confirmation: McpOAuthConfirmation;
      readonly state: McpOAuthTargetState;
    }
  | {
      readonly status: 'pending';
      readonly attemptId: string;
      readonly authorizationUrl: string;
      readonly redirectUrl: string;
      readonly state: McpOAuthTargetState;
    };

export interface McpOAuthCompleteResult {
  readonly state: McpOAuthTargetState;
  readonly errorCode?: string;
}

export interface McpOAuthTestResult {
  readonly state: McpOAuthTargetState;
  readonly errorCode?: string;
}

export interface McpOAuthStartInput {
  readonly target: McpOAuthTarget;
  readonly forceReauth?: boolean;
  readonly confirmationToken?: string;
}

export interface McpOAuthEventPublisher {
  (type: 'mcp.auth_required' | 'mcp.auth_updated', payload: Record<string, unknown>): void;
}
