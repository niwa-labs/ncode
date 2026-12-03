/**
 * Re-exports the single canonical BYOK key pool owned by `resolution/byok-key-pool.ts`
 * so runtime routing and provider management share the same class and process singleton.
 */
export {
  ByokKeyPool,
  defaultByokKeyPool as sharedByokKeyPool,
  type ApiKeyProbeResult as ApiKeyProbeView,
  type ApiKeyRestReason,
  type ApiKeyRestState as ApiKeyRestView,
} from '../resolution/byok-key-pool.js';
