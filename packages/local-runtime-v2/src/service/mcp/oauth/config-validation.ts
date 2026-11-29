import { createHash } from 'node:crypto';
import type {
  McpOAuthBinding,
  McpOAuthConfig,
  McpOAuthTarget,
} from './types.js';

const USER_OAUTH_ALLOWED_KEYS = new Set([
  'clientId',
  'scopes',
  'callbackPort',
  'callbackHost',
  'authServerMetadataUrl',
]);

const PROJECT_OAUTH_ALLOWED_KEYS = new Set(['callbackPort']);

export function hasStaticAuthorizationHeader(headers?: Readonly<Record<string, string>>): boolean {
  if (!headers) return false;
  for (const [key, value] of Object.entries(headers)) {
    if (key.trim().toLowerCase() === 'authorization' && value.trim().length > 0) {
      return true;
    }
  }
  return false;
}

function readPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function validateCallbackPort(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1024 ||
    value > 65535
  ) {
    throw new Error('MCP oauth.callbackPort must be an integer between 1024 and 65535.');
  }
  return value;
}

function validateCallbackHost(value: unknown): 'localhost' | '127.0.0.1' {
  if (value !== 'localhost' && value !== '127.0.0.1') {
    throw new Error('MCP oauth.callbackHost must be "localhost" or "127.0.0.1".');
  }
  return value;
}

function validateAuthServerMetadataUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('MCP oauth.authServerMetadataUrl must be a valid HTTPS URL.');
  }
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new Error('MCP oauth.authServerMetadataUrl must be a valid HTTPS URL.');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error(
      'MCP oauth.authServerMetadataUrl must be a valid HTTPS URL without embedded credentials.',
    );
  }
  return parsed.toString();
}

function validateScopes(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== 'string' || item.trim().length === 0)
  ) {
    throw new Error('MCP oauth.scopes must be an array of non-empty strings.');
  }
  return value.map((item) => item.trim());
}

/**
 * Validate `oauth` in user `mcp.json`. Supports the 5 safe fields:
 * `clientId`, `scopes`, `callbackPort`, `callbackHost`, `authServerMetadataUrl`.
 */
export function validateUserMcpOAuthConfig(
  raw: unknown,
  headers?: Readonly<Record<string, string>>,
): McpOAuthConfig | undefined {
  if (raw === undefined) return undefined;
  const record = readPlainObject(raw);
  if (!record) {
    throw new Error('MCP oauth must be an object.');
  }
  const unknown = Object.keys(record).filter((key) => !USER_OAUTH_ALLOWED_KEYS.has(key));
  if (unknown.length > 0) {
    throw new Error(
      `Unsupported MCP oauth fields: ${unknown.join(', ')}. Client secrets are stored through the settings secret field.`,
    );
  }
  if (hasStaticAuthorizationHeader(headers)) {
    throw new Error('MCP oauth cannot be combined with a static Authorization header.');
  }
  const result: {
    clientId?: string;
    scopes?: string[];
    callbackPort?: number;
    callbackHost?: 'localhost' | '127.0.0.1';
    authServerMetadataUrl?: string;
  } = {};
  if (record['clientId'] !== undefined) {
    if (typeof record['clientId'] !== 'string' || !record['clientId'].trim()) {
      throw new Error('MCP oauth.clientId must be a non-empty string.');
    }
    result.clientId = record['clientId'].trim();
  }
  if (record['scopes'] !== undefined) {
    result.scopes = validateScopes(record['scopes']);
  }
  if (record['callbackPort'] !== undefined) {
    result.callbackPort = validateCallbackPort(record['callbackPort']);
  }
  if (record['callbackHost'] !== undefined) {
    result.callbackHost = validateCallbackHost(record['callbackHost']);
  }
  if (record['authServerMetadataUrl'] !== undefined) {
    result.authServerMetadataUrl = validateAuthServerMetadataUrl(record['authServerMetadataUrl']);
  }
  return result;
}

/**
 * Validate `oauth` in project `.mcp.json`: ONLY `callbackPort` is allowed.
 */
export function validateProjectMcpOAuthConfig(
  raw: unknown,
  headers?: Readonly<Record<string, string>>,
): McpOAuthConfig | undefined {
  if (raw === undefined) return undefined;
  const record = readPlainObject(raw);
  if (!record) {
    throw new Error('MCP oauth must be an object.');
  }
  const unknown = Object.keys(record).filter((key) => !PROJECT_OAUTH_ALLOWED_KEYS.has(key));
  if (unknown.length > 0) {
    throw new Error(
      `Project .mcp.json only supports oauth.callbackPort; remove: ${unknown.join(', ')}.`,
    );
  }
  if (hasStaticAuthorizationHeader(headers)) {
    throw new Error('MCP oauth cannot be combined with a static Authorization header.');
  }
  if (record['callbackPort'] === undefined) {
    return {};
  }
  return {
    callbackPort: validateCallbackPort(record['callbackPort']),
  };
}

/**
 * Lenient normalization for reading existing `mcp.json` entries without crashing non-failClosed loads.
 */
export function normalizeMcpOAuthConfigLenient(raw: unknown): McpOAuthConfig | undefined {
  const record = readPlainObject(raw);
  if (!record) return undefined;
  try {
    return validateUserMcpOAuthConfig(record);
  } catch {
    return undefined;
  }
}

export function canonicalizeMcpServerUrl(url: string): string {
  const parsed = new URL(url.trim());
  parsed.hash = '';
  return parsed.toString();
}

export function mcpOAuthFingerprint(oauth?: McpOAuthConfig): Record<string, unknown> {
  if (!oauth) return {};
  return {
    ...(oauth.clientId ? { clientId: oauth.clientId } : {}),
    ...(oauth.scopes && oauth.scopes.length > 0 ? { scopes: [...oauth.scopes] } : {}),
    ...(oauth.callbackPort !== undefined ? { callbackPort: oauth.callbackPort } : {}),
    ...(oauth.callbackHost ? { callbackHost: oauth.callbackHost } : {}),
    ...(oauth.callbackUrl ? { callbackUrl: oauth.callbackUrl } : {}),
    ...(oauth.authServerMetadataUrl ? { authServerMetadataUrl: oauth.authServerMetadataUrl } : {}),
  };
}

export function computeMcpOAuthCredentialKey(
  namespace: string,
  canonicalServerUrl: string,
  oauth?: McpOAuthConfig,
): string {
  return createHash('sha256')
    .update(JSON.stringify([namespace, canonicalServerUrl, mcpOAuthFingerprint(oauth)]))
    .digest('hex');
}

export function resolveMcpOAuthBinding(input: {
  readonly target: McpOAuthTarget;
  readonly serverUrl: string;
  readonly oauth?: McpOAuthConfig;
  readonly headers?: Readonly<Record<string, string>>;
}): McpOAuthBinding {
  const canonicalServerUrl = canonicalizeMcpServerUrl(input.serverUrl);
  const hasStaticAuthorization = hasStaticAuthorizationHeader(input.headers);
  if (input.target.kind === 'user') {
    const namespace = 'user';
    return {
      target: input.target,
      namespace,
      serverUrl: input.serverUrl,
      canonicalServerUrl,
      credentialKey: computeMcpOAuthCredentialKey(namespace, canonicalServerUrl, input.oauth),
      ...(input.oauth ? { oauth: input.oauth } : {}),
      hasStaticAuthorization,
      trust: 'trusted',
      privateNetwork: 'allow',
      sourceLabel: 'User settings',
    };
  }
  if (input.target.kind === 'project') {
    const namespace = `project:${input.target.workspaceRoot}`;
    return {
      target: input.target,
      namespace,
      serverUrl: input.serverUrl,
      canonicalServerUrl,
      credentialKey: computeMcpOAuthCredentialKey(namespace, canonicalServerUrl, input.oauth),
      ...(input.oauth ? { oauth: input.oauth } : {}),
      hasStaticAuthorization,
      trust: 'confirm',
      privateNetwork: 'deny',
      sourceLabel: `Project .mcp.json (${input.target.workspaceRoot})`,
    };
  }
  const pluginId = input.target.pluginMarketplace
    ? `${input.target.pluginName}@${input.target.pluginMarketplace}`
    : input.target.pluginName;
  const namespace = `plugin-local:${pluginId}`;
  return {
    target: input.target,
    namespace,
    serverUrl: input.serverUrl,
    canonicalServerUrl,
    credentialKey: computeMcpOAuthCredentialKey(namespace, canonicalServerUrl, input.oauth),
    ...(input.oauth ? { oauth: input.oauth } : {}),
    hasStaticAuthorization,
    trust: 'confirm',
    privateNetwork: 'deny',
    sourceLabel: `Local plugin (${pluginId})`,
  };
}

export function mcpOAuthTargetKey(target: McpOAuthTarget): string {
  switch (target.kind) {
    case 'user':
      return `user\0${target.serverName}`;
    case 'project':
      return `project\0${target.workspaceRoot}\0${target.serverName}`;
    case 'plugin':
      return `plugin\0${target.pluginName}\0${target.pluginMarketplace ?? ''}\0${target.serverName}`;
  }
}

export function mcpOAuthServerOrigin(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}
