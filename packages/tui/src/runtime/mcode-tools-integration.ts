import path from 'node:path';

import type { MavisBuildEnv, MavisRegion } from '@mavis/config';
import {
  activateMcodeToolsHostEnvironment,
  classifyMcodeToolsReadinessFailure,
  ensureMcodeToolsPrivateDirectory,
  resolveBundledMcodeToolsCommandBinDir,
  resolveBundledMcodeToolsResourceDir,
  startMcodeToolsAuthLeaseBroker,
  validateMcodeToolsResource,
  type McodeToolsAuthLeaseBroker,
  type McodeToolsBuildEnv,
  type McodeToolsHostAuthSession,
  type McodeToolsHostEnvironmentActivation,
  type McodeToolsHostLogger,
  type McodeToolsReadinessCategory,
  type ValidatedMcodeToolsResource,
} from '@mavis/mcode-tools-host';
import { stableProcessNodeExecutable } from '../update/homebrew-node-path.js';

export type { McodeToolsReadinessCategory } from '@mavis/mcode-tools-host';

export interface McodeToolsReadiness {
  readonly requested: boolean;
  readonly ready: boolean;
  readonly category: McodeToolsReadinessCategory;
  readonly buildEnv: McodeToolsBuildEnv;
  readonly version?: string;
  ensureCommandPath(): void;
  dispose(): Promise<void>;
}

export interface PrepareTuiMcodeToolsIntegrationOptions {
  requested: boolean;
  dataDir: string;
  buildEnv: MavisBuildEnv;
  region: MavisRegion;
  session: McodeToolsHostAuthSession;
  entryUrl: string;
  bedrockLane?: string;
  environment?: Record<string, string | undefined>;
  logger?: McodeToolsHostLogger;
}

export interface PrepareTuiMcodeToolsIntegrationDependencies {
  validateResource?: typeof validateMcodeToolsResource;
  startBroker?: typeof startMcodeToolsAuthLeaseBroker;
  activateEnvironment?: typeof activateMcodeToolsHostEnvironment;
}

const NOOP_DISPOSE = async (): Promise<void> => undefined;
const NOOP = (): void => undefined;

export async function prepareTuiMcodeToolsIntegration(
  options: PrepareTuiMcodeToolsIntegrationOptions,
  dependencies: PrepareTuiMcodeToolsIntegrationDependencies = {},
): Promise<McodeToolsReadiness> {
  const buildEnv = normalizeMcodeToolsHostBuildEnv(options.buildEnv);
  if (!options.requested) return inactiveReadiness(false, 'disabled', buildEnv);

  const logger = options.logger ?? { info: () => undefined, warn: () => undefined };
  const environment = options.environment ?? process.env;
  let broker: McodeToolsAuthLeaseBroker | undefined;
  let activation: McodeToolsHostEnvironmentActivation | undefined;
  try {
    const resource = (dependencies.validateResource ?? validateMcodeToolsResource)({
      resourceDir: resolveBundledMcodeToolsResourceDir(options.entryUrl, environment),
      expectedBuildEnv: buildEnv,
    });
    broker = await (dependencies.startBroker ?? startMcodeToolsAuthLeaseBroker)({
      dataDir: options.dataDir,
      isolateInstance: true,
      session: options.session,
      logger,
    });
    const configDir = path.join(options.dataDir, 'integrations', 'mcode-tools', options.region);
    await ensureMcodeToolsPrivateDirectory(configDir);
    activation = (dependencies.activateEnvironment ?? activateMcodeToolsHostEnvironment)(
      environment,
      {
        // The broker environment lives as long as this process; brew upgrade may
        // delete the running keg meanwhile.
        runtimeExecutable: stableProcessNodeExecutable(),
        brokerEndpoint: broker.endpoint,
        brokerCapabilityFile: broker.capabilityFile,
        configDir,
        region: options.region,
        commandBinDir: resolveBundledMcodeToolsCommandBinDir(options.entryUrl),
        ...(options.bedrockLane ? { bedrockLane: options.bedrockLane } : {}),
      },
    );
    const readiness = activeReadiness({
      buildEnv,
      resource,
      broker,
      activation,
    });
    logger.info(
      `mcode-tools readiness category=${readiness.category} buildEnv=${buildEnv} region=${options.region} version=${resource.manifest.version}`,
    );
    return readiness;
  } catch (error) {
    activation?.restore();
    await broker?.dispose().catch(() => undefined);
    const category = classifyMcodeToolsReadinessFailure(error);
    logger.warn(
      `mcode-tools readiness category=${category} buildEnv=${buildEnv} region=${options.region}`,
    );
    return inactiveReadiness(true, category, buildEnv);
  }
}

export { resolveBundledMcodeToolsResourceDir, resolveBundledMcodeToolsCommandBinDir };

export function normalizeMcodeToolsHostBuildEnv(buildEnv: MavisBuildEnv): McodeToolsBuildEnv {
  return buildEnv === 'dev' ? 'test' : buildEnv;
}

function activeReadiness(options: {
  buildEnv: McodeToolsBuildEnv;
  resource: ValidatedMcodeToolsResource;
  broker: McodeToolsAuthLeaseBroker;
  activation: McodeToolsHostEnvironmentActivation;
}): McodeToolsReadiness {
  let disposed = false;
  return {
    requested: true,
    ready: true,
    category: 'ready',
    buildEnv: options.buildEnv,
    version: options.resource.manifest.version,
    ensureCommandPath: options.activation.ensureCommandPath,
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      options.activation.restore();
      await options.broker.dispose();
    },
  };
}

function inactiveReadiness(
  requested: boolean,
  category: Exclude<McodeToolsReadinessCategory, 'ready'>,
  buildEnv: McodeToolsBuildEnv,
): McodeToolsReadiness {
  return {
    requested,
    ready: false,
    category,
    buildEnv,
    ensureCommandPath: NOOP,
    dispose: NOOP_DISPOSE,
  };
}
