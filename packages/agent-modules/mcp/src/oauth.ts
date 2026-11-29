export {
  createMcpAuthProvider,
  type McpAuthProvider,
  type OAuthCallback,
  type OAuthCallbackPage,
  OAuthCallbackServer,
  type OAuthCallbackServerOptions,
  type McpClientMetadataDocuments,
  type McpOAuthClientOptions,
  type McpOAuthServerStore,
  type McpOAuthSettings,
  buildAuthorizationServerDiscoveryUrls,
  discoverAuthorizationServerMetadata,
  discoverOAuthServerInfo,
  discoverProtectedResourceMetadata,
  parseWwwAuthenticate,
  resourceUrlFromServerUrl,
  selectResource,
  McpOAuthAuthorizationRequiredError,
  McpRefreshLockBusyError,
  OAuthError,
  OAuthInsecureEndpointError,
  OAuthIssuerMismatchError,
  OAuthRegistrationError,
  type AddClientAuthentication,
  adaptOAuthProvider,
  authorizeMcp,
  exchangeAuthorizationCode,
  type OAuthClientMetadataDocument,
  type OAuthClientProvider,
  type OAuthFlowOptions,
  type OAuthFlowResult,
  refreshAuthorization,
  registerClient,
  startAuthorization,
  stepUpScope,
  type TokenRequestOptions,
  listenForLoopbackSignIn,
  type McpLoopbackCallback,
  responseFromRedirectUrl,
  waitForLoopbackSignIn,
  McpOAuthProvider,
  type McpOAuthProviderOptions,
  type McpOAuthState,
  type McpOAuthStateStore,
  MemoryOAuthStateStore,
  completeMcpSignIn,
  type McpAuthorizationResponse,
  McpSignInCancelledError,
  type McpSignInOptions,
  type McpSignInRedirect,
  type McpSignInStart,
  startMcpSignIn,
  type AuthorizationServerMetadata,
  type OAuthChallenge,
  type OAuthClientInformation,
  type OAuthClientInformationFull,
  type OAuthClientInformationMixed,
  type OAuthClientMetadata,
  type OAuthDiscoveryState,
  type OAuthProtectedResourceMetadata,
  type OAuthServerInfo,
  type OAuthTokens,
} from '@earendil-works/pi-mcp/oauth';

export {
  McpAuthRequiredError,
  type AuthProvider,
  type McpFetch,
} from '@earendil-works/pi-mcp';

import { McpAuthRequiredError } from '@earendil-works/pi-mcp';
import { McpOAuthAuthorizationRequiredError } from '@earendil-works/pi-mcp/oauth';

/**
 * Walk an error's cause chain and return the underlying auth-required error
 * (`McpAuthRequiredError` or `McpOAuthAuthorizationRequiredError`), if any.
 */
export function findMcpAuthRequiredError(
  error: unknown,
): McpAuthRequiredError | McpOAuthAuthorizationRequiredError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth += 1) {
    if (
      current instanceof McpAuthRequiredError ||
      current instanceof McpOAuthAuthorizationRequiredError
    ) {
      return current;
    }
    if (
      current instanceof Error &&
      (current.name === 'McpAuthRequiredError' ||
        current.name === 'McpOAuthAuthorizationRequiredError')
    ) {
      return current as McpAuthRequiredError | McpOAuthAuthorizationRequiredError;
    }
    if (typeof current === 'object' && 'cause' in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return undefined;
}

export function isMcpAuthRequiredError(error: unknown): boolean {
  return findMcpAuthRequiredError(error) !== undefined;
}
