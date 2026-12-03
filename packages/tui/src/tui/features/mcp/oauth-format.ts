import type { TuiMcpAuthState, TuiMcpAuthTarget } from '../../../runtime/port.js';
import { sanitizeTerminalText } from '../../rendering/terminal-text.js';

export interface TuiMcpAuthTargetState {
  readonly target: TuiMcpAuthTarget;
  readonly authState: TuiMcpAuthState;
  readonly trust: 'trusted' | 'confirm';
  readonly serverOrigin?: string;
  readonly reason?: string;
  readonly missingScopes?: readonly string[];
  readonly attemptId?: string;
  readonly lastAttemptId?: string;
  readonly lastAttemptOutcome?: 'authorized' | 'failed' | 'cancelled';
  readonly lastAttemptErrorCode?: string;
  readonly clientSecretConfigured?: boolean;
}

export interface TuiMcpAuthPanelConfirmation {
  readonly sourceLabel: string;
  readonly serverOrigin: string;
  readonly issuer: string;
  readonly authorizationHost?: string;
  readonly clientId: string;
  readonly confirmationToken: string;
}

export interface TuiMcpAuthStartInput {
  readonly target: TuiMcpAuthTarget;
  readonly forceReauth?: boolean;
  readonly confirmationToken?: string;
}

export type TuiMcpAuthPanelStartResult =
  | { readonly status: 'authorized'; readonly state: TuiMcpAuthTargetState }
  | {
      readonly status: 'confirm';
      readonly confirmation: TuiMcpAuthPanelConfirmation;
      readonly state: TuiMcpAuthTargetState;
    }
  | {
      readonly status: 'pending';
      readonly attemptId: string;
      readonly authorizationUrl: string;
      readonly redirectUrl: string;
      readonly state: TuiMcpAuthTargetState;
    };

export interface TuiMcpAuthCompleteResult {
  readonly state: TuiMcpAuthTargetState;
  readonly errorCode?: string;
}

export const MCP_OAUTH_ERROR_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  MCP_AUTH_REQUIRED: 'Authorization is required.',
  MCP_OAUTH_DISCOVERY_FAILED: "Couldn't discover this server's authorization settings.",
  MCP_OAUTH_METADATA_INVALID: 'The authorization server returned invalid or unsafe metadata.',
  MCP_OAUTH_PKCE_UNSUPPORTED: "The authorization server doesn't support PKCE (S256).",
  MCP_OAUTH_REGISTRATION_FAILED: "Couldn't register NCode with the authorization server.",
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

const SAFE_LOOPBACK_HOSTS: Readonly<Record<string, true>> = Object.freeze({
  localhost: true,
  '127.0.0.1': true,
  '[::1]': true,
});

export function formatMcpOAuthError(code?: string): string {
  if (!code) return 'Authorization failed.';
  const mapped = MCP_OAUTH_ERROR_MESSAGES[code];
  if (mapped) return mapped;
  return /^[A-Z][A-Z0-9_]{0,63}$/u.test(code)
    ? `Authorization failed (${code}).`
    : 'Authorization failed.';
}

export function extractMcpOAuthErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && /^MCP_[A-Z0-9_]+$/u.test(code) ? code : undefined;
}

export function sameMcpOAuthTarget(left: TuiMcpAuthTarget, right: TuiMcpAuthTarget): boolean {
  if (left.kind !== right.kind || left.serverName !== right.serverName) return false;
  if (left.kind === 'plugin' && right.kind === 'plugin') {
    return (
      left.pluginName === right.pluginName &&
      left.pluginMarketplace === right.pluginMarketplace
    );
  }
  if (left.kind === 'project' && right.kind === 'project') {
    if (left.workspaceRoot && right.workspaceRoot) {
      return left.workspaceRoot === right.workspaceRoot;
    }
  }
  return true;
}

export function formatMcpOAuthTarget(target: TuiMcpAuthTarget): string {
  const name = sanitizeTerminalText(target.serverName);
  if (target.kind === 'project') return `${name} (project)`;
  if (target.kind === 'plugin' && target.pluginName) {
    const pluginLabel = target.pluginMarketplace
      ? `${target.pluginName}@${target.pluginMarketplace}`
      : target.pluginName;
    return `${name} (${sanitizeTerminalText(pluginLabel)})`;
  }
  return name;
}

export function isMcpAuthActionable(state: TuiMcpAuthState): boolean {
  return state === 'needs_auth' || state === 'needs_reauth';
}

export function formatMcpAuthStateLabel(state: TuiMcpAuthTargetState): string {
  switch (state.authState) {
    case 'authorized':
      return 'Authorized';
    case 'authorizing':
      return 'Authorizing…';
    case 'needs_auth':
      return 'Needs authorization';
    case 'needs_reauth':
      return state.reason === 'insufficient_scope'
        ? 'Needs more permissions'
        : 'Authorization expired';
    case 'failed':
      return 'Authorization failed';
    case 'static':
      return 'Configured credentials';
    case 'not_required':
      return 'No authorization required';
    default:
      return 'Not checked';
  }
}

export function formatMcpAuthStateDetail(state: TuiMcpAuthTargetState): string | undefined {
  if (state.authState === 'failed') return formatMcpOAuthError(state.reason);
  if (state.authState === 'needs_reauth' && state.missingScopes?.length) {
    return `Missing scopes: ${sanitizeTerminalText(state.missingScopes.join(' '))}`;
  }
  return undefined;
}

export function isMcpAuthDisconnectable(state: TuiMcpAuthState): boolean {
  return state === 'authorized' || state === 'needs_reauth' || state === 'failed';
}

export function isSafeAuthorizationUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === 'https:') return true;
  return parsed.protocol === 'http:' && Object.hasOwn(SAFE_LOOPBACK_HOSTS, parsed.hostname);
}

export function formatMcpConfirmationLines(confirmation: TuiMcpAuthPanelConfirmation): string[] {
  return [
    `Source: ${sanitizeTerminalText(confirmation.sourceLabel)}`,
    `MCP server: ${sanitizeTerminalText(confirmation.serverOrigin)}`,
    `Authorization server: ${sanitizeTerminalText(confirmation.issuer)}`,
    ...(confirmation.authorizationHost
      ? [`Sign-in page host: ${sanitizeTerminalText(confirmation.authorizationHost)}`]
      : []),
    `Client ID: ${sanitizeTerminalText(confirmation.clientId)}`,
  ];
}

export function formatMcpManualRedirectRetryMessage(errorCode?: string): string {
  if (!errorCode || errorCode === 'MCP_OAUTH_ATTEMPT_NOT_FOUND') {
    return "The redirect address doesn't match this authorization. Paste it again.";
  }
  return `${formatMcpOAuthError(errorCode)} Paste the full address again.`;
}

export type McpAttemptOutcome =
  | { readonly status: 'pending' }
  | { readonly status: 'authorized' }
  | { readonly status: 'failed'; readonly errorCode?: string }
  | { readonly status: 'incomplete' };

export function evaluateMcpAttemptStatus(
  state: TuiMcpAuthTargetState,
  attemptId: string,
): McpAttemptOutcome {
  if (state.lastAttemptId === attemptId && state.lastAttemptOutcome) {
    if (state.lastAttemptOutcome === 'authorized' && !state.lastAttemptErrorCode) {
      return { status: 'authorized' };
    }
    if (state.lastAttemptOutcome === 'failed' || state.lastAttemptErrorCode) {
      return state.lastAttemptErrorCode
        ? { status: 'failed', errorCode: state.lastAttemptErrorCode }
        : { status: 'failed' };
    }
    return { status: 'incomplete' };
  }
  if (state.attemptId === attemptId || state.authState === 'authorizing') {
    return { status: 'pending' };
  }
  return { status: 'incomplete' };
}

export function evaluateMcpCompleteStatus(result: TuiMcpAuthCompleteResult): McpAttemptOutcome {
  const { state, errorCode } = result;
  if (state.authState === 'authorizing') return { status: 'pending' };
  if (errorCode) return { status: 'failed', errorCode };
  if (state.authState === 'authorized') return { status: 'authorized' };
  if (state.authState === 'failed') {
    return state.reason ? { status: 'failed', errorCode: state.reason } : { status: 'failed' };
  }
  return { status: 'incomplete' };
}

export function summarizeMcpAuthRequired(
  states: readonly TuiMcpAuthTargetState[],
): string | undefined {
  const actionable = states.filter((item) => isMcpAuthActionable(item.authState));
  if (actionable.length === 0) return undefined;
  const shown = actionable.slice(0, 3).map((item) => formatMcpOAuthTarget(item.target));
  const suffix = actionable.length > shown.length ? `, +${actionable.length - shown.length} more` : '';
  const prefix =
    actionable.length === 1
      ? 'An MCP server needs'
      : `${actionable.length} MCP servers need`;
  return `${prefix} authorization: ${shown.join(', ')}${suffix}. Run /mcp to authorize.`;
}
