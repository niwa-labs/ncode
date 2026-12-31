import { join } from 'node:path';
import {
  ConfigFileError,
  getRuntimeRegion,
  getRuntimeBuildEnv,
  readExplicitBetaFeatureFromFile,
  resolveBetaFeature,
} from '@mavis/config';
import {
  TuiMatrixAccountClient,
  subscriptionQuotaResetAtMs,
} from '../account/matrix-account-client.js';
import { createLocalRuntimeHostV2, getDefaultLocalRuntimeConfig } from '@mavis/local-runtime-v2';
import type {
  CreateLocalRuntimeHostOptions,
  CreatedLocalRuntimeHost,
} from '@mavis/local-runtime-v2/process-local';
import type { CliService } from '@mavis/local-runtime-v2/cli-service';
import { MINIMAX_CODE_VERSION } from '../build-info.js';
import { guardTuiRuntimeOwner } from './owner-guard.js';
import { resolveTuiReviewPromptDir } from './review-assets.js';
import type { ProductBuildIdentity } from '@mavis/shared/product-build-identity';
import { isMcodeAdvisorAvailable, resolveMcodeBuildIdentity } from '../auth/environment.js';
import { BUNNY_TUI_AGENT_NAME } from '../product-context.js';

export { getTuiRuntimeOwnerConflict, type TuiRuntimeOwnerConflict } from './owner-guard.js';

export type EmbeddedRuntimeHostOptions = Omit<
  CreateLocalRuntimeHostOptions,
  | 'runtimeOwnerKind'
  | 'runtimeMode'
  | 'legacyOpencodeEnabled'
  | 'enableLiveMcp'
  | 'capabilityProfile'
  | 'isContextWindowUsageEnabled'
> & {
  buildIdentity?: McodeBuildIdentity;
  productCapabilities?: {
    mcodeTools: boolean;
  };
  /** Launch-only default agent (e.g. `bunny`); enables Bunny in memory without mutating config.yaml. */
  defaultAgentName?: string;
  /** Process-only Bunny override; merges `bunny.enabled = true` in memory without writing config.yaml. */
  enableBunny?: boolean;
  /** Default PTC (`beta.ptc`, `ptcScripts`, `ptcStore`) on when unset in config.yaml (matches TUI/exec/ACP). */
  ptcDefaultOn?: boolean;
  /** Allow waiting inside a turn after a confirmed subscription usage limit (disabled in ACP). */
  subscriptionWait?: boolean;
  /** Standalone protocol servers own an embedded Runtime lease. */
  runtimeOwnerKind?: 'tui' | 'cli' | 'app-server';
};

const SUBSCRIPTION_QUOTA_PROBE_TIMEOUT_MS = 3_000;

export function toSubscriptionQuotaResult(
  status: {
    readonly quotaState?: 'available' | 'not-subscribed' | 'unavailable';
    readonly quota?: Parameters<typeof subscriptionQuotaResetAtMs>[0];
  },
  options: { readonly allowWait: boolean },
): { resetAtMs?: number; wait?: boolean } | undefined {
  if (status.quotaState !== 'available') return undefined;
  const resetAtMs = subscriptionQuotaResetAtMs(status.quota);
  if (!options.allowWait) {
    return resetAtMs !== undefined ? { resetAtMs, wait: false } : { wait: false };
  }
  return resetAtMs !== undefined ? { resetAtMs } : {};
}

/**
 * `beta.ptcScripts` and `beta.ptcStore` for a surface that defaults PTC on: on unless config.yaml
 * sets them. A missing config.yaml means unset; an unreadable or invalid one keeps the build
 * default, and startup rejects that config anyway.
 */
export function readPtcSubfeatureDefaults(
  configPath: string,
  readFeature: typeof readExplicitBetaFeatureFromFile = readExplicitBetaFeatureFromFile,
): { ptcScripts?: true; ptcStore?: true } {
  const defaults: { ptcScripts?: true; ptcStore?: true } = {};
  for (const feature of ['ptcScripts', 'ptcStore'] as const) {
    try {
      if (readFeature(configPath, feature) === undefined) defaults[feature] = true;
    } catch (error) {
      if (
        error instanceof ConfigFileError &&
        (error.cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
      ) {
        defaults[feature] = true;
      }
    }
  }
  return defaults;
}

export type EmbeddedRuntimeHostFactory = (
  options: CreateLocalRuntimeHostOptions,
) => CreatedLocalRuntimeHost | Promise<CreatedLocalRuntimeHost>;

export type EmbeddedRuntimeHost = CreatedLocalRuntimeHost & {
  cliService: CliService;
};

type EmbeddedRuntimeConfig = ReturnType<NonNullable<CreateLocalRuntimeHostOptions['configGetter']>>;
type McodeBuildIdentity = Pick<ProductBuildIdentity, 'isInternalBuild'> &
  Partial<Pick<ProductBuildIdentity, 'buildEnv'>>;

/**
 * Agent model access ships in dev, test and preview (staging) packages only. The
 * `prod:internal` package talks to the production backend, where model access is
 * never delivered, so the internal variant alone does not turn it on.
 */
function resolveMcodeModelAccess(buildIdentity: McodeBuildIdentity): boolean {
  if (buildIdentity.buildEnv === 'prod') return false;
  return resolveBetaFeature('modelAccess', undefined, {
    ...(buildIdentity.buildEnv ? { buildEnv: buildIdentity.buildEnv } : {}),
    internalBuild: buildIdentity.isInternalBuild,
  });
}

export function projectEmbeddedRuntimeConfig(
  config: EmbeddedRuntimeConfig,
  buildIdentity: McodeBuildIdentity = resolveMcodeBuildIdentity(),
  mcodeToolsEnabled = false,
  enableBunny = false,
  ptcDefaultOn = false,
  ptcSubfeatureDefaults?: { ptcScripts?: true; ptcStore?: true },
): EmbeddedRuntimeConfig {
  return {
    ...config,
    ...(ptcDefaultOn ? { ptcSurfaceDefault: true } : {}),
    ...(enableBunny ? { bunny: { ...config.bunny, enabled: true } } : {}),
    review: {
      ...config.review,
      mode:
        !config.review || config.review.modeSource === 'default'
          ? ('inline' as const)
          : config.review.mode,
    },
    beta: {
      ...config.beta,
      ...(ptcDefaultOn && config.explicitPtc === undefined ? { ptc: true } : {}),
      ...ptcSubfeatureDefaults,
      codexOAuth: buildIdentity.isInternalBuild,
      mcodeTools: mcodeToolsEnabled && config.beta?.mcodeTools === true,
      modelAccess: resolveMcodeModelAccess(buildIdentity),
      advisor: isMcodeAdvisorAvailable(config.beta?.advisor, buildIdentity),
    },
    memory: {
      ...config.memory,
      enabled: false,
    },
  };
}

/**
 * The app-server branch of the embedded config, so the Runtime an app-server host runs resolves the
 * advisor exactly as the CLI projection does: the package rollout is the ceiling and an explicit
 * `beta.advisor: false` turns it off. The `session.advisor` declaration is computed separately in
 * run-app-server-command from the same rule.
 */
export function projectAppServerRuntimeConfig(
  config: EmbeddedRuntimeConfig,
  buildIdentity: McodeBuildIdentity = resolveMcodeBuildIdentity(),
  mcodeToolsEnabled = false,
): EmbeddedRuntimeConfig {
  return {
    ...config,
    beta: {
      ...config.beta,
      mcodeTools: mcodeToolsEnabled && config.beta?.mcodeTools === true,
      advisor: isMcodeAdvisorAvailable(config.beta?.advisor, buildIdentity),
    },
  };
}

const INTERNAL_DEFAULT_MARKETPLACE_SOURCES: readonly string[] = [];

export async function createEmbeddedRuntimeHost(
  options: EmbeddedRuntimeHostOptions,
  factory: EmbeddedRuntimeHostFactory = createLocalRuntimeHostV2,
): Promise<EmbeddedRuntimeHost> {
  if (
    (process.env.NCODE_LOCAL_RUNTIME_V2_FORCE_LEGACY ??
      process.env.MAVIS_LOCAL_RUNTIME_V2_FORCE_LEGACY) === '1'
  ) {
    throw new Error(
      'NCode embedded Runtime requires the local-runtime-v2 front door; legacy fallback is disabled.',
    );
  }
  // Runs before `factory(...)` so this process has not written its own Runtime owner lease
  // yet and the scan only sees leases belonging to other processes. It reports a live foreign
  // owner only with explicit `MCODE_TUI_RUNTIME_OWNER_GUARD=warn|strict`; default startup skips it.
  await guardTuiRuntimeOwner({ dataDir: options.dataDir });
  const {
    buildIdentity: buildIdentityOverride,
    productCapabilities,
    defaultAgentName,
    enableBunny,
    ptcDefaultOn,
    subscriptionWait,
    ...runtimeOptions
  } = options;
  const allowSubscriptionWait = subscriptionWait !== false;
  const forceBunnyInMemory = enableBunny === true || defaultAgentName === BUNNY_TUI_AGENT_NAME;
  const ptcSubfeatureDefaults = ptcDefaultOn
    ? readPtcSubfeatureDefaults(join(options.dataDir, 'config.yaml'))
    : undefined;
  const resolveIdentity = () => buildIdentityOverride ?? resolveMcodeBuildIdentity();
  const buildIdentity = resolveIdentity();
  const configGetter = runtimeOptions.configGetter ?? getDefaultLocalRuntimeConfig;
  const quotaClient = new TuiMatrixAccountClient({
    authContextGetter: options.authContextGetter ?? (() => undefined),
    region: getRuntimeRegion(),
    buildEnv: getRuntimeBuildEnv(),
    ...(options.routingContextGetter ? { routingContextGetter: options.routingContextGetter } : {}),
  });
  const rawSubscriptionQuota: NonNullable<CreateLocalRuntimeHostOptions['subscriptionQuota']> =
    options.subscriptionQuota ??
    (async ({ provider, signal }) => {
      if (provider !== 'minimax') return undefined;
      const status = await quotaClient.getTokenPlanAccountStatus(signal, { forceRefresh: true });
      return toSubscriptionQuotaResult(status, { allowWait: allowSubscriptionWait });
    });
  const subscriptionQuota: NonNullable<CreateLocalRuntimeHostOptions['subscriptionQuota']> =
    allowSubscriptionWait
      ? rawSubscriptionQuota
      : async (input) => {
          const probeSignal = input.signal
            ? AbortSignal.any([
                input.signal,
                AbortSignal.timeout(SUBSCRIPTION_QUOTA_PROBE_TIMEOUT_MS),
              ])
            : AbortSignal.timeout(SUBSCRIPTION_QUOTA_PROBE_TIMEOUT_MS);
          try {
            const quota = await rawSubscriptionQuota({ ...input, signal: probeSignal });
            if (!quota) return undefined;
            return quota.resetAtMs !== undefined
              ? { resetAtMs: quota.resetAtMs, wait: false }
              : { wait: false };
          } catch (error) {
            if (input.signal?.aborted) throw error;
            return undefined;
          }
        };
  const runtimeOwnerKind = options.runtimeOwnerKind ?? 'tui';
  const host = await factory({
    // The process env carries no package flags here, so the Bunny default reads
    // the embedded package variant; npm packages have no inside variant.
    bunnyBuildVariant: {
      internalBuild: buildIdentity.isInternalBuild,
      insideBuild: false,
    },
    ...(buildIdentity.isInternalBuild
      ? { internalDefaultMarketplaceSources: INTERNAL_DEFAULT_MARKETPLACE_SOURCES }
      : {}),
    workspaceEvalTurnCaptures: buildIdentity.isInternalBuild && runtimeOwnerKind === 'tui',
    ...runtimeOptions,
    appVersion: runtimeOptions.appVersion ?? MINIMAX_CODE_VERSION,
    subscriptionQuota,
    reviewPromptDir: runtimeOptions.reviewPromptDir ?? resolveTuiReviewPromptDir(),
    configGetter: () => {
      const config = configGetter();
      if (runtimeOwnerKind === 'app-server') {
        return projectAppServerRuntimeConfig(
          config,
          resolveIdentity(),
          productCapabilities?.mcodeTools === true,
        );
      }
      return projectEmbeddedRuntimeConfig(
        config,
        resolveIdentity(),
        productCapabilities?.mcodeTools === true,
        forceBunnyInMemory,
        ptcDefaultOn === true,
        ptcSubfeatureDefaults,
      );
    },
    runtimeOwnerKind,
    runtimeMode: 'clean',
    legacyOpencodeEnabled: false,
    enableLiveMcp: true,
    ...(runtimeOwnerKind === 'app-server' ? {} : { capabilityProfile: 'cli' as const }),
    isContextWindowUsageEnabled: () => true,
    capabilities: {
      ...runtimeOptions.capabilities,
      cliEmbedded: true,
    },
  });

  try {
    await host.ready;
    if (!host.cliService) {
      throw new Error('NCode embedded Runtime does not expose CliService.');
    }
    await host.apiHost.ensureBuiltinAgents();
    return host as EmbeddedRuntimeHost;
  } catch (error) {
    try {
      await host.apiHost.close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Embedded Runtime startup cleanup failed.');
    }
    throw error;
  }
}
