import type { LocalImagesUnderstandDeps } from '@mavis/agent-tools/desktop';
import { resolveV2DirectoryContract } from '@mavis/shared/local-runtime-paths';

import { LocalMatrixClient, type LocalMatrixClientOptions } from './local-matrix-client.js';
import { getLocalMatrixEndpoint } from './matrix-env.js';

/**
 * What images_understand needs, or `undefined` when nobody is signed in: the
 * tool is offered only when it can work. The client keeps the host's live auth
 * and refreshes a rejected token once, like native web_search.
 */
export function resolveLocalImagesUnderstand(
  options: Pick<
    LocalMatrixClientOptions,
    | 'authContext'
    | 'authContextGetter'
    | 'authContextInvalidator'
    | 'fetchImpl'
    | 'routingContextGetter'
  > & { readonly dataDir?: string },
): LocalImagesUnderstandDeps | undefined {
  const endpoint = getLocalMatrixEndpoint();
  const auth = options.authContextGetter ? options.authContextGetter() : options.authContext;
  const token = endpoint.managed ? auth?.accessToken?.trim() : endpoint.explicitToken;
  if (!token) return undefined;
  return {
    client: new LocalMatrixClient({
      ...(options.authContext ? { authContext: options.authContext } : {}),
      ...(options.authContextGetter ? { authContextGetter: options.authContextGetter } : {}),
      ...(options.authContextInvalidator
        ? { authContextInvalidator: options.authContextInvalidator }
        : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      routingContextGetter: options.routingContextGetter,
    }),
    // User attachments are stored here, outside every workspace.
    ...(options.dataDir
      ? { extraInputRoots: [resolveV2DirectoryContract(options.dataDir).assets] }
      : {}),
  };
}
