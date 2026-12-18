import type { MavisBuildEnv, MavisRegion } from '@mavis/config';
import type { ManagedBackendRoutingContext } from '@mavis/agent-tools/desktop';
import type { SafetyScene, SafetyAttachment } from '@mavis/shared/local-runtime-safety';
import type { SafetyCheckV2RetryOptions } from '@mavis/shared/safety-check-v2';

export {
  SAFETY_SCENE,
  type SafetyCheckResult,
  type SafetyScene,
  type ContentSafetyReviewPort,
} from '@mavis/shared/local-runtime-safety';

export type { InputSafetyDecision } from '@mavis/harness';

export interface SafetyApiInput {
  content: string;
  scene: SafetyScene;
  attachments?: SafetyAttachment[];
  authContext?: { accessToken?: string };
  routingContext?: ManagedBackendRoutingContext;
  fetchImpl: typeof fetch;
  region?: () => MavisRegion;
  buildEnv?: () => MavisBuildEnv;
  /** Loopback-only endpoint used by deterministic external tests in test builds. */
  testBaseURL?: string;
  /** Turn/request abort signal; aborts the HTTP request promptly without being serialized. */
  signal?: AbortSignal;
  /** Injectable V2 transport retry options for fast tests. */
  retry?: SafetyCheckV2RetryOptions;
}
