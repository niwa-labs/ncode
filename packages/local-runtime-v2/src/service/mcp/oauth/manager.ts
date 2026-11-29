import { randomUUID } from 'node:crypto';
import {
  authorizeMcp,
  createMcpAuthProvider,
  discoverOAuthServerInfo,
  findMcpAuthRequiredError,
  listenForLoopbackSignIn,
  McpAuthRequiredError,
  McpOAuthAuthorizationRequiredError,
  McpOAuthProvider,
  McpRefreshLockBusyError,
  McpSignInCancelledError,
  OAuthError,
  OAuthInsecureEndpointError,
  OAuthIssuerMismatchError,
  OAuthRegistrationError,
  parseWwwAuthenticate,
  responseFromRedirectUrl,
  stepUpScope,
  type AuthProvider,
  type AuthorizationServerMetadata,
  type McpAuthorizationResponse,
  type McpFetch,
  type McpLoopbackCallback,
  type McpOAuthSettings,
  type McpSignInRedirect,
  type OAuthChallenge,
} from '@mavis/mcp/oauth';
import { mcpOAuthServerOrigin, mcpOAuthTargetKey } from './config-validation.js';
import {
  assertPublicOAuthUrl,
  createPrivateNetworkGuardedFetch,
  type DnsLookupFn,
} from './private-network.js';
import { McpOAuthFileStore } from './store.js';
import {
  MCP_OAUTH_ERROR_MESSAGES,
  McpOAuthError,
  type McpOAuthAuthState,
  type McpOAuthBinding,
  type McpOAuthCompleteResult,
  type McpOAuthConfirmation,
  type McpOAuthErrorCode,
  type McpOAuthEventPublisher,
  type McpOAuthStartResult,
  type McpOAuthTargetState,
  type McpOAuthTestResult,
} from './types.js';

const CLIENT_NAME = 'MiniMax Code';
const ATTEMPT_TTL_MS = 600_000;
const WATCH_POLL_MS = 15_000;
const OAUTH_REQUEST_TIMEOUT_MS = 15_000;
const REVOCATION_TIMEOUT_MS = 10_000;

interface ObservedTargetState {
  authState: McpOAuthAuthState;
  reason?: string;
  missingScopes?: readonly string[];
  lastChallenge?: OAuthChallenge;
  lastAttemptId?: string;
  lastAttemptOutcome?: 'authorized' | 'failed' | 'cancelled';
  lastAttemptErrorCode?: string;
}

interface ActiveAttempt {
  readonly attemptId: string;
  readonly targetKey: string;
  readonly binding: McpOAuthBinding;
  readonly loopback: McpLoopbackCallback;
  readonly settings: McpOAuthSettings;
  readonly authorization: McpSignInRedirect;
  readonly challenge?: OAuthChallenge;
  readonly abortController: AbortController;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  completing?: Promise<McpOAuthCompleteResult>;
  closed: boolean;
}

interface PendingConfirmation {
  readonly token: string;
  readonly targetKey: string;
  readonly credentialKey: string;
  readonly expiresAtMs: number;
}

export interface McpOAuthManagerOptions {
  readonly store: McpOAuthFileStore;
  readonly fetchImpl?: typeof fetch;
  readonly dnsLookup?: DnsLookupFn;
  readonly nowMs?: () => number;
  readonly publishGlobalEvent?: McpOAuthEventPublisher;
  readonly onCredentialsChanged?: (binding: McpOAuthBinding) => Promise<void> | void;
  readonly attemptTtlMs?: number;
  readonly watchPollMs?: number;
}

function withRequestTimeout(baseFetch: typeof fetch, timeoutMs: number): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return baseFetch(input, { ...init, signal });
  }) as typeof fetch;
}

function mergeScopes(...scopes: (string | undefined)[]): string | undefined {
  const merged = [
    ...new Set(scopes.flatMap((scope) => scope?.split(/\s+/u).filter(Boolean) ?? [])),
  ];
  return merged.length > 0 ? merged.join(' ') : undefined;
}

function parseScopeList(scope: string | undefined): string[] | undefined {
  if (!scope) return undefined;
  const list = scope.split(/\s+/u).filter(Boolean);
  return list.length > 0 ? list : undefined;
}

export function mapToMcpOAuthError(error: unknown, fallback: McpOAuthErrorCode): McpOAuthError {
  if (error instanceof McpOAuthError) return error;
  if (error instanceof OAuthIssuerMismatchError) {
    return new McpOAuthError('MCP_OAUTH_ISSUER_MISMATCH', undefined, 400, { cause: error });
  }
  if (error instanceof OAuthInsecureEndpointError) {
    return new McpOAuthError('MCP_OAUTH_METADATA_INVALID', undefined, 400, { cause: error });
  }
  if (error instanceof OAuthRegistrationError) {
    return new McpOAuthError('MCP_OAUTH_REGISTRATION_FAILED', undefined, 502, { cause: error });
  }
  if (error instanceof OAuthError) {
    const code = error.code.toLowerCase();
    if (code === 'access_denied') {
      return new McpOAuthError('MCP_OAUTH_ACCESS_DENIED', undefined, 403, { cause: error });
    }
    if (code === 'invalid_client' || code === 'unauthorized_client') {
      return new McpOAuthError('MCP_OAUTH_CLIENT_REJECTED', undefined, 400, { cause: error });
    }
    if (code === 'invalid_grant' || code === 'invalid_request') {
      return new McpOAuthError('MCP_OAUTH_TOKEN_EXCHANGE_FAILED', undefined, 400, { cause: error });
    }
    return new McpOAuthError(fallback, undefined, 400, { cause: error });
  }
  const errno = (error as NodeJS.ErrnoException | undefined)?.code;
  if (errno === 'EADDRINUSE') {
    return new McpOAuthError('MCP_OAUTH_CALLBACK_PORT_IN_USE', undefined, 409, { cause: error });
  }
  if (error instanceof Error) {
    const message = error.message.toLowerCase();
    if (message.includes('pkce') || message.includes('s256')) {
      return new McpOAuthError('MCP_OAUTH_PKCE_UNSUPPORTED', undefined, 400, { cause: error });
    }
    if (message.includes('different sign-in') || message.includes('does not match')) {
      return new McpOAuthError('MCP_OAUTH_ATTEMPT_NOT_FOUND', undefined, 400, { cause: error });
    }
    if (message.includes('access_denied')) {
      return new McpOAuthError('MCP_OAUTH_ACCESS_DENIED', undefined, 403, { cause: error });
    }
    if (message.includes('metadata') || message.includes('discover')) {
      return new McpOAuthError('MCP_OAUTH_DISCOVERY_FAILED', undefined, 502, { cause: error });
    }
  }
  return new McpOAuthError(fallback, undefined, 502, { cause: error });
}

export class McpOAuthManager {
  private readonly store: McpOAuthFileStore;
  private readonly baseFetch: typeof fetch;
  private readonly dnsLookup?: DnsLookupFn;
  private readonly nowMs: () => number;
  private readonly publishGlobalEvent?: McpOAuthEventPublisher;
  private readonly onCredentialsChanged?: (binding: McpOAuthBinding) => Promise<void> | void;
  private readonly attemptTtlMs: number;
  private readonly watchTimer: ReturnType<typeof setInterval>;

  private readonly observed = new Map<string, ObservedTargetState>();
  private readonly attemptsById = new Map<string, ActiveAttempt>();
  private readonly attemptIdByTarget = new Map<string, string>();
  private readonly confirmations = new Map<string, PendingConfirmation>();
  private readonly authRequiredEmitted = new Set<string>();
  private closed = false;

  constructor(options: McpOAuthManagerOptions) {
    this.store = options.store;
    this.baseFetch = options.fetchImpl ?? globalThis.fetch;
    this.dnsLookup = options.dnsLookup;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.publishGlobalEvent = options.publishGlobalEvent;
    this.onCredentialsChanged = options.onCredentialsChanged;
    this.attemptTtlMs = options.attemptTtlMs ?? ATTEMPT_TTL_MS;
    const pollMs = options.watchPollMs ?? WATCH_POLL_MS;
    this.watchTimer = setInterval(() => {
      this.sweepExpired();
    }, pollMs);
    this.watchTimer.unref();
  }

  get fileStore(): McpOAuthFileStore {
    return this.store;
  }

  fetchForBinding(binding: McpOAuthBinding, timeoutMs = OAUTH_REQUEST_TIMEOUT_MS): typeof fetch {
    const guarded =
      binding.privateNetwork === 'deny'
        ? createPrivateNetworkGuardedFetch(this.baseFetch, this.dnsLookup)
        : this.baseFetch;
    return withRequestTimeout(guarded, timeoutMs);
  }

  private async resolveOAuthSettings(binding: McpOAuthBinding): Promise<McpOAuthSettings> {
    const oauth = binding.oauth;
    const clientSecret =
      binding.target.kind === 'user'
        ? await this.store.getUserClientSecret(binding.target.serverName)
        : undefined;
    let callbackUrl = oauth?.callbackUrl;
    if (!callbackUrl && oauth?.callbackHost) {
      callbackUrl = `http://${oauth.callbackHost}/callback`;
    }
    return {
      ...(oauth?.clientId ? { clientId: oauth.clientId } : {}),
      ...(clientSecret ? { clientSecret } : {}),
      ...(oauth?.callbackPort !== undefined ? { callbackPort: oauth.callbackPort } : {}),
      ...(callbackUrl ? { callbackUrl } : {}),
      ...(oauth?.scopes && oauth.scopes.length > 0 ? { scope: oauth.scopes.join(' ') } : {}),
      ...(oauth?.authServerMetadataUrl
        ? { authServerMetadataUrl: new URL(oauth.authServerMetadataUrl) }
        : {}),
      clientRegistration: 'dcr',
    };
  }

  async getTargetState(binding: McpOAuthBinding): Promise<McpOAuthTargetState> {
    const targetKey = mcpOAuthTargetKey(binding.target);
    const serverOrigin = mcpOAuthServerOrigin(binding.serverUrl);
    const clientSecretConfigured =
      binding.target.kind === 'user'
        ? await this.store.hasUserClientSecret(binding.target.serverName)
        : undefined;

    if (binding.hasStaticAuthorization) {
      return {
        target: binding.target,
        authState: 'static',
        trust: binding.trust,
        ...(serverOrigin ? { serverOrigin } : {}),
        ...(clientSecretConfigured !== undefined ? { clientSecretConfigured } : {}),
      };
    }

    const activeId = this.attemptIdByTarget.get(targetKey);
    const active = activeId ? this.attemptsById.get(activeId) : undefined;
    const obs = this.observed.get(targetKey);

    if (active && !active.closed) {
      return {
        target: binding.target,
        authState: 'authorizing',
        trust: binding.trust,
        ...(serverOrigin ? { serverOrigin } : {}),
        attemptId: active.attemptId,
        ...(obs?.lastAttemptId ? { lastAttemptId: obs.lastAttemptId } : {}),
        ...(obs?.lastAttemptOutcome ? { lastAttemptOutcome: obs.lastAttemptOutcome } : {}),
        ...(obs?.lastAttemptErrorCode ? { lastAttemptErrorCode: obs.lastAttemptErrorCode } : {}),
        ...(clientSecretConfigured !== undefined ? { clientSecretConfigured } : {}),
      };
    }

    const stored = await this.store.readRecord(binding.credentialKey);
    if (stored?.needsReauth) {
      return {
        target: binding.target,
        authState: 'needs_reauth',
        trust: binding.trust,
        ...(serverOrigin ? { serverOrigin } : {}),
        ...(stored.reauthReason ? { reason: stored.reauthReason } : {}),
        ...(stored.missingScopes ? { missingScopes: stored.missingScopes } : {}),
        ...(obs?.lastAttemptId ? { lastAttemptId: obs.lastAttemptId } : {}),
        ...(obs?.lastAttemptOutcome ? { lastAttemptOutcome: obs.lastAttemptOutcome } : {}),
        ...(obs?.lastAttemptErrorCode ? { lastAttemptErrorCode: obs.lastAttemptErrorCode } : {}),
        ...(clientSecretConfigured !== undefined ? { clientSecretConfigured } : {}),
      };
    }

    if (stored?.state.tokens?.access_token) {
      return {
        target: binding.target,
        authState: 'authorized',
        trust: binding.trust,
        ...(serverOrigin ? { serverOrigin } : {}),
        ...(obs?.lastAttemptId ? { lastAttemptId: obs.lastAttemptId } : {}),
        ...(obs?.lastAttemptOutcome ? { lastAttemptOutcome: obs.lastAttemptOutcome } : {}),
        ...(obs?.lastAttemptErrorCode ? { lastAttemptErrorCode: obs.lastAttemptErrorCode } : {}),
        ...(clientSecretConfigured !== undefined ? { clientSecretConfigured } : {}),
      };
    }

    const authState: McpOAuthAuthState = obs?.authState ?? (binding.oauth ? 'needs_auth' : 'unknown');
    return {
      target: binding.target,
      authState,
      trust: binding.trust,
      ...(serverOrigin ? { serverOrigin } : {}),
      ...(obs?.reason ? { reason: obs.reason } : {}),
      ...(obs?.missingScopes ? { missingScopes: obs.missingScopes } : {}),
      ...(obs?.lastAttemptId ? { lastAttemptId: obs.lastAttemptId } : {}),
      ...(obs?.lastAttemptOutcome ? { lastAttemptOutcome: obs.lastAttemptOutcome } : {}),
      ...(obs?.lastAttemptErrorCode ? { lastAttemptErrorCode: obs.lastAttemptErrorCode } : {}),
      ...(clientSecretConfigured !== undefined ? { clientSecretConfigured } : {}),
    };
  }

  /**
   * Build a `pi-mcp` `AuthProvider` for connections to `binding`.
   * When `background: true`, skips connecting if already known to need auth/reauth,
   * never triggers interactive browser flows, and emits `mcp.auth_required` once per session/server.
   */
  async createAuthProvider(
    binding: McpOAuthBinding,
    options: {
      readonly background?: boolean;
      readonly sessionId?: string;
      readonly turnId?: string;
    } = {},
  ): Promise<AuthProvider | undefined> {
    if (binding.hasStaticAuthorization) return undefined;
    const targetKey = mcpOAuthTargetKey(binding.target);
    const stored = await this.store.readRecord(binding.credentialKey);
    const obs = this.observed.get(targetKey);

    if (options.background) {
      const needsReauth = stored?.needsReauth === true;
      const needsAuth =
        !stored?.state.tokens?.access_token &&
        (obs?.authState === 'needs_auth' || obs?.authState === 'needs_reauth');
      if (needsReauth || needsAuth) {
        const reason =
          stored?.reauthReason ??
          obs?.reason ??
          (needsReauth ? 'reauth_required' : 'auth_required');
        this.emitAuthRequiredOnce(binding, {
          reason,
          sessionId: options.sessionId,
          turnId: options.turnId,
        });
        throw new McpOAuthAuthorizationRequiredError();
      }
    }

    const serverStore = this.store.forCredentialKey(binding.credentialKey);
    const settings = await this.resolveOAuthSettings(binding);

    const inner = createMcpAuthProvider({
      serverUrl: binding.canonicalServerUrl,
      store: serverStore,
      clientName: CLIENT_NAME,
      settings: () => settings,
      onChallenge: (challenge) => {
        this.recordChallenge(binding, challenge);
      },
    });

    return {
      token: async () => {
        if (binding.privateNetwork === 'deny') {
          await assertPublicOAuthUrl(binding.serverUrl, this.dnsLookup);
          const currentRecord = await this.store.readRecord(binding.credentialKey);
          const tokenEndpoint =
            currentRecord?.state.discovery?.authorizationServerMetadata?.token_endpoint;
          if (tokenEndpoint) {
            await assertPublicOAuthUrl(tokenEndpoint, this.dnsLookup);
          }
          // Pre-refresh through our private-network-guarded fetch so pi-mcp's
          // inner.token() never invokes unguarded globalThis.fetch on a redirect.
          const expiresAt = currentRecord?.state.tokensExpireAt;
          if (
            expiresAt !== undefined &&
            expiresAt - 30_000 <= this.nowMs() &&
            currentRecord?.state.tokens?.refresh_token
          ) {
            await this.tryRefreshTokens(binding, settings, this.fetchForBinding(binding));
          }
        }
        const token = await inner.token();
        if (token) {
          void this.store.touchLastUsed(binding.credentialKey).catch(() => undefined);
        }
        return token;
      },
      onUnauthorized: async (context) => {
        const challenge = parseWwwAuthenticate(context.response.headers.get('www-authenticate'));
        this.recordChallenge(binding, challenge);
        try {
          const guardedFetch = this.fetchForBinding(binding);
          await inner.onUnauthorized?.({
            ...context,
            fetch: guardedFetch,
          });
        } catch (error) {
          if (findMcpAuthRequiredError(error)) {
            await this.recordAuthRequired(binding, {
              reason: challenge.error ?? 'auth_required',
              missingScopes: parseScopeList(challenge.scope),
              sessionId: options.sessionId,
              turnId: options.turnId,
            });
          }
          throw error;
        }
      },
    };
  }

  private recordChallenge(binding: McpOAuthBinding, challenge: OAuthChallenge): void {
    const targetKey = mcpOAuthTargetKey(binding.target);
    const current = this.observed.get(targetKey);
    this.observed.set(targetKey, {
      authState: current?.authState ?? 'unknown',
      ...current,
      lastChallenge: challenge,
    });
  }

  async recordAuthRequired(
    binding: McpOAuthBinding,
    context: {
      readonly reason?: string;
      readonly missingScopes?: readonly string[];
      readonly sessionId?: string;
      readonly turnId?: string;
    } = {},
  ): Promise<void> {
    if (binding.hasStaticAuthorization) return;
    const targetKey = mcpOAuthTargetKey(binding.target);
    const stored = await this.store.readRecord(binding.credentialKey);
    const hasExistingTokens = Boolean(stored?.state.tokens?.access_token);
    const nextState: McpOAuthAuthState = hasExistingTokens ? 'needs_reauth' : 'needs_auth';
    if (hasExistingTokens) {
      await this.store.markNeedsReauth(
        binding.credentialKey,
        context.reason,
        context.missingScopes,
      );
    }
    const prior = this.observed.get(targetKey);
    this.observed.set(targetKey, {
      ...prior,
      authState: nextState,
      ...(context.reason ? { reason: context.reason } : {}),
      ...(context.missingScopes ? { missingScopes: context.missingScopes } : {}),
    });
    this.emitAuthRequiredOnce(binding, {
      reason: context.reason ?? (hasExistingTokens ? 'reauth_required' : 'auth_required'),
      sessionId: context.sessionId,
      turnId: context.turnId,
    });
    await this.emitAuthUpdated(binding);
  }

  recordConnectionSuccess(binding: McpOAuthBinding): void {
    if (binding.hasStaticAuthorization) return;
    const targetKey = mcpOAuthTargetKey(binding.target);
    void this.store.readRecord(binding.credentialKey).then((stored) => {
      const prior = this.observed.get(targetKey);
      const authState: McpOAuthAuthState = stored?.state.tokens?.access_token
        ? 'authorized'
        : 'not_required';
      if (prior?.authState !== authState) {
        this.observed.set(targetKey, {
          ...prior,
          authState,
          reason: undefined,
          missingScopes: undefined,
        });
      }
    });
  }

  async test(
    binding: McpOAuthBinding,
    probe: (binding: McpOAuthBinding) => Promise<void>,
  ): Promise<McpOAuthTestResult> {
    if (binding.hasStaticAuthorization) {
      return { state: await this.getTargetState(binding) };
    }
    const targetKey = mcpOAuthTargetKey(binding.target);
    try {
      if (binding.privateNetwork === 'deny') {
        await assertPublicOAuthUrl(binding.serverUrl, this.dnsLookup);
      }
      await probe(binding);
      const stored = await this.store.readRecord(binding.credentialKey);
      const authState: McpOAuthAuthState = stored?.state.tokens?.access_token
        ? 'authorized'
        : 'not_required';
      const prior = this.observed.get(targetKey);
      this.observed.set(targetKey, {
        ...prior,
        authState,
        reason: undefined,
        missingScopes: undefined,
      });
      const state = await this.getTargetState(binding);
      this.publishGlobalEvent?.('mcp.auth_updated', { target: binding.target, state });
      return { state };
    } catch (error) {
      const authError = findMcpAuthRequiredError(error);
      if (authError) {
        let challenge: OAuthChallenge | undefined;
        if (authError instanceof McpAuthRequiredError) {
          challenge = parseWwwAuthenticate(authError.wwwAuthenticate);
          this.recordChallenge(binding, challenge);
        }
        await this.recordAuthRequired(binding, {
          reason: challenge?.error ?? 'auth_required',
          missingScopes: parseScopeList(challenge?.scope),
        });
        return {
          state: await this.getTargetState(binding),
          errorCode: 'MCP_AUTH_REQUIRED',
        };
      }
      const mapped = mapToMcpOAuthError(error, 'MCP_OAUTH_DISCOVERY_FAILED');
      const prior = this.observed.get(targetKey);
      this.observed.set(targetKey, {
        ...prior,
        authState: 'failed',
        reason: mapped.code,
      });
      const state = await this.getTargetState(binding);
      this.publishGlobalEvent?.('mcp.auth_updated', { target: binding.target, state });
      return { state, errorCode: mapped.code };
    }
  }

  async start(
    binding: McpOAuthBinding,
    options: { readonly forceReauth?: boolean; readonly confirmationToken?: string } = {},
  ): Promise<McpOAuthStartResult> {
    this.assertOpen();
    if (binding.hasStaticAuthorization) {
      throw new McpOAuthError('MCP_OAUTH_STATIC_AUTHORIZATION', undefined, 409);
    }

    const targetKey = mcpOAuthTargetKey(binding.target);
    const fetchFn = this.fetchForBinding(binding);

    if (binding.privateNetwork === 'deny') {
      await assertPublicOAuthUrl(binding.serverUrl, this.dnsLookup);
      if (binding.oauth?.authServerMetadataUrl) {
        await assertPublicOAuthUrl(binding.oauth.authServerMetadataUrl, this.dnsLookup);
      }
    }

    const challenge = this.observed.get(targetKey)?.lastChallenge;

    // Project and local plugin servers require explicit user confirmation of the OAuth endpoints.
    if (binding.trust === 'confirm') {
      const confirmed = options.confirmationToken
        ? this.consumeConfirmation(options.confirmationToken, targetKey, binding.credentialKey)
        : false;
      if (!confirmed) {
        const confirmation = await this.buildConfirmation(binding, fetchFn, challenge);
        const state = await this.getTargetState(binding);
        return { status: 'confirm', confirmation, state };
      }
    }

    // Cancel any previous in-flight attempt for this target.
    const existingAttemptId = this.attemptIdByTarget.get(targetKey);
    if (existingAttemptId) {
      await this.cancel(existingAttemptId);
    }

    const serverStore = this.store.forCredentialKey(binding.credentialKey);
    const settings = await this.resolveOAuthSettings(binding);
    const stepUp = challenge?.error === 'insufficient_scope';

    // Try silent refresh first unless forceReauth or step-up scope was requested.
    if (!options.forceReauth && !stepUp) {
      const refreshed = await this.tryRefreshTokens(binding, settings, fetchFn, challenge);
      if (refreshed) {
        const state = await this.getTargetState(binding);
        this.publishGlobalEvent?.('mcp.auth_updated', { target: binding.target, state });
        return { status: 'authorized', state };
      }
    }

    // Start loopback callback listener.
    let loopback: McpLoopbackCallback;
    try {
      loopback = await listenForLoopbackSignIn({
        serverUrl: binding.canonicalServerUrl,
        store: serverStore,
        settings,
      });
    } catch (error) {
      throw mapToMcpOAuthError(error, 'MCP_OAUTH_CALLBACK_PORT_IN_USE');
    }

    const abortController = new AbortController();
    let authorizationUrl: URL | undefined;
    try {
      const storedRecord = await this.store.readRecord(binding.credentialKey);
      const storedState = storedRecord?.state;
      // Clear stale oauthState / incompatible client registration when redirecting to a new URI.
      if (storedState) {
        const registeredUris =
          storedState.clientInformation && 'redirect_uris' in storedState.clientInformation
            ? storedState.clientInformation.redirect_uris
            : [];
        const keepClient =
          Boolean(settings.clientId) ||
          (storedState.clientInformation !== undefined &&
            registeredUris.includes(loopback.redirectUrl));
        const nextState = { ...storedState };
        delete nextState.oauthState;
        if (!keepClient) {
          delete nextState.clientInformation;
          delete nextState.tokens;
          delete nextState.tokensExpireAt;
        }
        await serverStore.save(nextState);
      }

      const provider = new McpOAuthProvider({
        serverUrl: binding.canonicalServerUrl,
        redirectUrl: loopback.redirectUrl,
        clientMetadata: { client_name: CLIENT_NAME },
        clientId: settings.clientId,
        clientSecret: settings.clientSecret,
        store: serverStore,
        onRedirect: (url) => {
          authorizationUrl = url;
        },
      });

      const scope = mergeScopes(
        settings.scope,
        stepUp ? stepUpScope(storedState?.tokens?.scope, challenge?.scope) : challenge?.scope,
      );

      await authorizeMcp(provider, {
        serverUrl: binding.canonicalServerUrl,
        fetch: fetchFn,
        signal: abortController.signal,
        resourceMetadataUrl: challenge?.resourceMetadataUrl,
        authorizationServerMetadataUrl: settings.authServerMetadataUrl,
        scope,
        skipRefresh: true,
      });

      if (!authorizationUrl) {
        throw new McpOAuthError('MCP_OAUTH_DISCOVERY_FAILED', undefined, 502);
      }

      if (binding.privateNetwork === 'deny') {
        await assertPublicOAuthUrl(authorizationUrl, this.dnsLookup);
      }

      const requestedScope = authorizationUrl.searchParams.get('scope') ?? undefined;
      const authorization: McpSignInRedirect = {
        kind: 'redirect',
        authorizationUrl: authorizationUrl.href,
        redirectUrl: authorizationUrl.searchParams.get('redirect_uri') ?? loopback.redirectUrl,
        state: await provider.state(),
        ...(requestedScope ? { scope: requestedScope } : {}),
      };

      const attemptId = randomUUID();
      const now = this.nowMs();
      const attempt: ActiveAttempt = {
        attemptId,
        targetKey,
        binding,
        loopback,
        settings,
        authorization,
        challenge,
        abortController,
        createdAtMs: now,
        expiresAtMs: now + this.attemptTtlMs,
        closed: false,
      };
      this.attemptsById.set(attemptId, attempt);
      this.attemptIdByTarget.set(targetKey, attemptId);

      // Listen for loopback browser callback in the background.
      const callbackPath = new URL(authorization.redirectUrl).pathname;
      void loopback.callback
        .waitForCallback(authorization.state, callbackPath)
        .then(async (response) => {
          if (attempt.closed) return;
          await this.finishAttempt(attempt, response);
        })
        .catch(async (error) => {
          if (attempt.closed) return;
          await this.failAttempt(attempt, error);
        });

      const state = await this.getTargetState(binding);
      this.publishGlobalEvent?.('mcp.auth_updated', { target: binding.target, state });
      return {
        status: 'pending',
        attemptId,
        authorizationUrl: authorization.authorizationUrl,
        redirectUrl: authorization.redirectUrl,
        state,
      };
    } catch (error) {
      await loopback.callback.close().catch(() => undefined);
      const mapped = mapToMcpOAuthError(error, 'MCP_OAUTH_DISCOVERY_FAILED');
      const prior = this.observed.get(targetKey);
      this.observed.set(targetKey, {
        ...prior,
        authState: 'failed',
        reason: mapped.code,
      });
      await this.emitAuthUpdated(binding);
      throw mapped;
    }
  }

  async complete(attemptId: string, redirectUrlInput: string): Promise<McpOAuthCompleteResult> {
    const attempt = this.attemptsById.get(attemptId);
    if (!attempt || attempt.closed || attempt.expiresAtMs <= this.nowMs()) {
      if (attempt && !attempt.closed) {
        await this.closeAttempt(attempt);
      }
      throw new McpOAuthError('MCP_OAUTH_ATTEMPT_NOT_FOUND', undefined, 404);
    }

    let response: McpAuthorizationResponse;
    try {
      response = responseFromRedirectUrl(redirectUrlInput, attempt.authorization);
    } catch (error) {
      throw mapToMcpOAuthError(error, 'MCP_OAUTH_ATTEMPT_NOT_FOUND');
    }

    return this.finishAttempt(attempt, response);
  }

  async cancel(attemptId: string): Promise<boolean> {
    const attempt = this.attemptsById.get(attemptId);
    if (!attempt) return false;
    const targetKey = attempt.targetKey;
    const prior = this.observed.get(targetKey);
    this.observed.set(targetKey, {
      ...prior,
      authState: prior?.authState === 'authorizing' ? 'needs_auth' : (prior?.authState ?? 'unknown'),
      lastAttemptId: attemptId,
      lastAttemptOutcome: 'cancelled',
      lastAttemptErrorCode: undefined,
    });
    await this.closeAttempt(attempt);
    await this.emitAuthUpdated(attempt.binding);
    return true;
  }

  async clear(binding: McpOAuthBinding): Promise<McpOAuthTargetState> {
    const targetKey = mcpOAuthTargetKey(binding.target);
    const activeId = this.attemptIdByTarget.get(targetKey);
    if (activeId) {
      await this.cancel(activeId);
    }
    const stored = await this.store.readRecord(binding.credentialKey);
    if (stored) {
      await this.revokeTokensBestEffort(binding, stored.state);
      await this.store.deleteRecord(binding.credentialKey);
    }
    this.observed.delete(targetKey);
    this.clearAuthRequiredEmitted(binding);
    await this.onCredentialsChanged?.(binding);
    const state = await this.getTargetState(binding);
    this.publishGlobalEvent?.('mcp.auth_updated', { target: binding.target, state });
    return state;
  }

  async setUserClientSecret(
    serverName: string,
    secret: string | null | undefined,
  ): Promise<{ configured: boolean }> {
    await this.store.setUserClientSecret(serverName, secret);
    const configured = await this.store.hasUserClientSecret(serverName);
    return { configured };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.watchTimer);
    const attempts = [...this.attemptsById.values()];
    await Promise.allSettled(attempts.map((attempt) => this.closeAttempt(attempt)));
    this.confirmations.clear();
  }

  private async tryRefreshTokens(
    binding: McpOAuthBinding,
    settings: McpOAuthSettings,
    fetchFn: McpFetch,
    challenge?: OAuthChallenge,
  ): Promise<boolean> {
    const serverStore = this.store.forCredentialKey(binding.credentialKey);
    try {
      const result = await serverStore.withRefreshLock(async () => {
        const state = await serverStore.load();
        if (!state?.tokens?.refresh_token) return 'REDIRECT';
        const registered =
          state.clientInformation && 'redirect_uris' in state.clientInformation
            ? state.clientInformation.redirect_uris[0]
            : undefined;
        const redirectUrl = registered ?? settings.callbackUrl ?? 'http://127.0.0.1/callback';
        const provider = new McpOAuthProvider({
          serverUrl: binding.canonicalServerUrl,
          redirectUrl,
          clientMetadata: { client_name: CLIENT_NAME },
          clientId: settings.clientId,
          clientSecret: settings.clientSecret,
          store: serverStore,
          onRedirect: () => {},
        });
        return authorizeMcp(provider, {
          serverUrl: binding.canonicalServerUrl,
          fetch: fetchFn,
          resourceMetadataUrl: challenge?.resourceMetadataUrl,
          authorizationServerMetadataUrl: settings.authServerMetadataUrl,
          refreshOnly: true,
        });
      });
      if (result === 'AUTHORIZED') {
        const targetKey = mcpOAuthTargetKey(binding.target);
        const prior = this.observed.get(targetKey);
        this.observed.set(targetKey, {
          ...prior,
          authState: 'authorized',
          reason: undefined,
          missingScopes: undefined,
        });
        this.clearAuthRequiredEmitted(binding);
        await this.onCredentialsChanged?.(binding);
        return true;
      }
      return false;
    } catch (error) {
      if (error instanceof McpRefreshLockBusyError) return false;
      return false;
    }
  }

  private async buildConfirmation(
    binding: McpOAuthBinding,
    fetchFn: McpFetch,
    challenge?: OAuthChallenge,
  ): Promise<McpOAuthConfirmation> {
    let metadata: AuthorizationServerMetadata | undefined;
    let issuer: string | undefined;
    try {
      const info = await discoverOAuthServerInfo(binding.canonicalServerUrl, {
        fetch: fetchFn,
        resourceMetadataUrl: challenge?.resourceMetadataUrl,
        authorizationServerMetadataUrl: binding.oauth?.authServerMetadataUrl
          ? new URL(binding.oauth.authServerMetadataUrl)
          : undefined,
      });
      metadata = info.authorizationServerMetadata;
      issuer = metadata?.issuer ?? info.authorizationServerUrl;
    } catch (error) {
      throw mapToMcpOAuthError(error, 'MCP_OAUTH_DISCOVERY_FAILED');
    }

    if (
      metadata?.code_challenge_methods_supported &&
      !metadata.code_challenge_methods_supported.includes('S256')
    ) {
      throw new McpOAuthError('MCP_OAUTH_PKCE_UNSUPPORTED', undefined, 400);
    }

    let authorizationHost: string | undefined;
    if (metadata?.authorization_endpoint) {
      if (binding.privateNetwork === 'deny') {
        await assertPublicOAuthUrl(metadata.authorization_endpoint, this.dnsLookup);
      }
      try {
        authorizationHost = new URL(metadata.authorization_endpoint).host;
      } catch {
        throw new McpOAuthError('MCP_OAUTH_METADATA_INVALID', undefined, 400);
      }
    }

    const token = randomUUID();
    const targetKey = mcpOAuthTargetKey(binding.target);
    this.confirmations.set(token, {
      token,
      targetKey,
      credentialKey: binding.credentialKey,
      expiresAtMs: this.nowMs() + this.attemptTtlMs,
    });

    return {
      sourceLabel: binding.sourceLabel,
      serverOrigin: mcpOAuthServerOrigin(binding.serverUrl) ?? binding.canonicalServerUrl,
      issuer: issuer ?? mcpOAuthServerOrigin(binding.serverUrl) ?? binding.canonicalServerUrl,
      ...(authorizationHost ? { authorizationHost } : {}),
      clientId: binding.oauth?.clientId ?? '(dynamic registration)',
      confirmationToken: token,
    };
  }

  private consumeConfirmation(token: string, targetKey: string, credentialKey: string): boolean {
    const entry = this.confirmations.get(token);
    if (!entry) return false;
    this.confirmations.delete(token);
    if (entry.expiresAtMs <= this.nowMs()) return false;
    return entry.targetKey === targetKey && entry.credentialKey === credentialKey;
  }

  private finishAttempt(
    attempt: ActiveAttempt,
    response: McpAuthorizationResponse,
  ): Promise<McpOAuthCompleteResult> {
    attempt.completing ??= this.runFinishAttempt(attempt, response);
    return attempt.completing;
  }

  private async runFinishAttempt(
    attempt: ActiveAttempt,
    response: McpAuthorizationResponse,
  ): Promise<McpOAuthCompleteResult> {
    const { binding, authorization, settings } = attempt;
    const targetKey = attempt.targetKey;
    const serverStore = this.store.forCredentialKey(binding.credentialKey);
    const fetchFn = this.fetchForBinding(binding);

    try {
      if (response.state !== authorization.state) {
        throw new McpOAuthError('MCP_OAUTH_ATTEMPT_NOT_FOUND', undefined, 400);
      }
      const storedState = await serverStore.load();
      if (storedState?.oauthState !== authorization.state) {
        throw new McpOAuthError('MCP_OAUTH_ATTEMPT_NOT_FOUND', undefined, 409);
      }

      const provider = new McpOAuthProvider({
        serverUrl: binding.canonicalServerUrl,
        redirectUrl: attempt.loopback.redirectUrl,
        clientMetadata: { client_name: CLIENT_NAME },
        clientId: settings.clientId,
        clientSecret: settings.clientSecret,
        store: serverStore,
        onRedirect: () => {},
      });

      await authorizeMcp(provider, {
        serverUrl: binding.canonicalServerUrl,
        fetch: fetchFn,
        signal: attempt.abortController.signal,
        resourceMetadataUrl: attempt.challenge?.resourceMetadataUrl,
        authorizationServerMetadataUrl: settings.authServerMetadataUrl,
        scope: authorization.scope,
        authorizationRedirectUrl: authorization.redirectUrl,
        authorizationCode: response.code,
        iss: response.iss,
      });

      this.observed.set(targetKey, {
        authState: 'authorized',
        lastAttemptId: attempt.attemptId,
        lastAttemptOutcome: 'authorized',
      });
      this.clearAuthRequiredEmitted(binding);
      await this.closeAttempt(attempt);
      await this.onCredentialsChanged?.(binding);
      const state = await this.getTargetState(binding);
      this.publishGlobalEvent?.('mcp.auth_updated', { target: binding.target, state });
      return { state };
    } catch (error) {
      return this.failAttempt(attempt, error);
    }
  }

  private async failAttempt(
    attempt: ActiveAttempt,
    error: unknown,
  ): Promise<McpOAuthCompleteResult> {
    if (error instanceof McpSignInCancelledError) {
      await this.closeAttempt(attempt);
      return { state: await this.getTargetState(attempt.binding) };
    }
    const mapped = mapToMcpOAuthError(error, 'MCP_OAUTH_TOKEN_EXCHANGE_FAILED');
    const prior = this.observed.get(attempt.targetKey);
    this.observed.set(attempt.targetKey, {
      ...prior,
      authState: 'failed',
      reason: mapped.code,
      lastAttemptId: attempt.attemptId,
      lastAttemptOutcome: 'failed',
      lastAttemptErrorCode: mapped.code,
    });
    await this.closeAttempt(attempt);
    const state = await this.getTargetState(attempt.binding);
    this.publishGlobalEvent?.('mcp.auth_updated', {
      target: attempt.binding.target,
      state,
      errorCode: mapped.code,
    });
    return { state, errorCode: mapped.code };
  }

  private async closeAttempt(attempt: ActiveAttempt): Promise<void> {
    if (attempt.closed) return;
    attempt.closed = true;
    attempt.abortController.abort();
    this.attemptsById.delete(attempt.attemptId);
    if (this.attemptIdByTarget.get(attempt.targetKey) === attempt.attemptId) {
      this.attemptIdByTarget.delete(attempt.targetKey);
    }
    await attempt.loopback.callback.close().catch(() => undefined);
  }

  private async revokeTokensBestEffort(
    binding: McpOAuthBinding,
    state: {
      readonly tokens?: { readonly access_token?: string; readonly refresh_token?: string };
      readonly clientInformation?: { readonly client_id?: string; readonly client_secret?: string };
      readonly discovery?: { readonly authorizationServerMetadata?: AuthorizationServerMetadata };
    },
  ): Promise<void> {
    const metadata = state.discovery?.authorizationServerMetadata as
      | (AuthorizationServerMetadata & { revocation_endpoint?: string })
      | undefined;
    const revocationEndpoint =
      typeof metadata?.revocation_endpoint === 'string'
        ? metadata.revocation_endpoint
        : undefined;
    if (!revocationEndpoint) return;
    const tokens = state.tokens;
    if (!tokens?.refresh_token && !tokens?.access_token) return;

    const fetchFn = this.fetchForBinding(binding, REVOCATION_TIMEOUT_MS);
    const clientId = binding.oauth?.clientId ?? state.clientInformation?.client_id;
    const clientSecret =
      binding.target.kind === 'user'
        ? ((await this.store.getUserClientSecret(binding.target.serverName)) ??
          state.clientInformation?.client_secret)
        : state.clientInformation?.client_secret;

    const candidates: Array<{ token: string; hint: 'refresh_token' | 'access_token' }> = [];
    if (tokens.refresh_token) {
      candidates.push({ token: tokens.refresh_token, hint: 'refresh_token' });
    }
    if (tokens.access_token) {
      candidates.push({ token: tokens.access_token, hint: 'access_token' });
    }

    for (const candidate of candidates) {
      try {
        const body = new URLSearchParams();
        body.set('token', candidate.token);
        body.set('token_type_hint', candidate.hint);
        if (clientId) body.set('client_id', clientId);
        if (clientSecret) body.set('client_secret', clientSecret);
        await fetchFn(revocationEndpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body,
        });
      } catch {
        // RFC 7009 revocation is strictly best-effort.
      }
    }
  }

  private clearAuthRequiredEmitted(binding: McpOAuthBinding): void {
    const suffix = `\0${binding.target.kind}\0${binding.target.serverName}`;
    for (const key of [...this.authRequiredEmitted]) {
      if (key.endsWith(suffix)) {
        this.authRequiredEmitted.delete(key);
      }
    }
  }

  private emitAuthRequiredOnce(
    binding: McpOAuthBinding,
    details: {
      readonly reason: string;
      readonly sessionId?: string;
      readonly turnId?: string;
    },
  ): void {
    if (!this.publishGlobalEvent) return;
    const dedupeKey = `${details.sessionId ?? ''}\0${binding.target.kind}\0${binding.target.serverName}`;
    if (this.authRequiredEmitted.has(dedupeKey)) return;
    this.authRequiredEmitted.add(dedupeKey);
    this.publishGlobalEvent('mcp.auth_required', {
      target: binding.target,
      reason: details.reason,
      ...(details.sessionId ? { sessionId: details.sessionId } : {}),
      ...(details.turnId ? { turnId: details.turnId } : {}),
    });
  }

  private async emitAuthUpdated(binding: McpOAuthBinding): Promise<void> {
    if (!this.publishGlobalEvent) return;
    const state = await this.getTargetState(binding);
    this.publishGlobalEvent('mcp.auth_updated', { target: binding.target, state });
  }

  private sweepExpired(): void {
    const now = this.nowMs();
    for (const [token, confirmation] of this.confirmations) {
      if (confirmation.expiresAtMs <= now) {
        this.confirmations.delete(token);
      }
    }
    for (const attempt of [...this.attemptsById.values()]) {
      if (!attempt.closed && attempt.expiresAtMs <= now) {
        void this.cancel(attempt.attemptId);
      }
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('MCP OAuth manager is closed.');
    }
  }
}

export { MCP_OAUTH_ERROR_MESSAGES };
