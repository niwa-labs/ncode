import { createAgentRuntime, type AgentExtension, type AgentRuntime } from '@mavis/agent-runtime';
import { getLocalBashEnvironment } from '@mavis/agent-tools';
import type { PtcScriptDirectoryInput } from '@mavis/agent-tools/desktop';
import type { ResolvedAgentCapabilities } from '@mavis/config';
import type { CodemodeBetaFlags } from './codemode-gate.js';
import type { PtcSessionStore } from './execution/ptc-session-store.js';

import type {
  LocalModelResolverLike,
  LocalModelResolverOptions,
} from '../../model-system/index.js';
import {
  buildLocalTurnToolCatalog,
  type LocalMcpToolSearchConfig,
  type LocalTurnRawToolSources,
} from './assembly/local-turn-tool-catalog.js';
import { readPtcChildTools } from './assembly/local-turn-tool-ptc-catalog.js';
import {
  renderTurnSkillPreload,
  type SkillPreloadReader,
} from './assembly/skill-preload.js';
import {
  SkillPreloadReceipts,
  type SkillPreloadReceiptsLogger,
} from './assembly/skill-preload-receipts.js';
import {
  createLocalTurnToolCatalogInput,
  type LocalTurnToolCatalogBuildInput,
  type LocalTurnToolCatalogSource,
} from './assembly/local-turn-tool-catalog-source.js';
import { NativeLocalTurnExecutionPreparationSource } from './assembly/local-turn-execution-preparation.js';
import {
  LocalTurnInputPreparer,
  type LocalTurnInputPreparerOptions,
} from './assembly/local-turn-input-preparation.js';
import type { AgentExecutionSnapshot, AgentHostDependencies } from './contracts.js';
import type { AgentHostTurnCapabilityView } from './assembly/turn-capability-lifecycle.js';
import type { HostCapabilityResolver } from './assembly/host-capability/contracts.js';
import {
  type LocalRuntimeTurnExecutorOptions,
  type LocalRuntimeTurnToolContext,
} from './execution/executor.js';
import type { LocalTurnToolPolicyGuard } from './runner/contracts.js';
import {
  sessionToolPolicyAllowsTool,
  type SessionToolPolicyEntry,
} from '../../permission/session-tool-policy.js';
import {
  LocalAgentConfigBuilder,
  LocalAgentPreparationService,
  type LocalAgentConfigBuilderOptions,
} from './preparation/index.js';
import { observeAgentTurnSetupStage } from './preparation/turn-preflight.js';
import {
  createAgentHostProductionDependencies,
  type AgentHostProductionDependenciesOptions,
} from './production-dependencies.js';
import {
  LocalAgentTurnRunner,
  LocalTurnPermissionGate,
  type LocalAgentTurnRunnerOptions,
  type LocalTurnPermissionGateOptions,
  type LocalTurnPermissionMutationOwner,
} from './runner/index.js';

export interface NativeLocalTurnToolCatalogOptions {
  readonly resolveSources: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly agentName: string;
    readonly resourceAgentName: string;
    readonly builtinCapabilities?: ResolvedAgentCapabilities;
    readonly cuModeActive: boolean;
    readonly workspaceDir: string;
    readonly excludeAgentResources?: boolean;
    readonly skipAgentResolution?: boolean;
    readonly expectedAgentInstanceId?: string;
    readonly agentMemoryEnabled?: boolean;
    readonly agentMemoryReadNames?: readonly string[];
    readonly allowedSkillNames?: readonly string[];
    readonly allowedExtensionSkillNames?: readonly string[];
    readonly desktopCapabilities?: AgentHostTurnCapabilityView;
  }) => Promise<LocalTurnRawToolSources>;
  readonly config?: LocalMcpToolSearchConfig;
  /** Resolved `beta` of the owning conversation config, read per catalog build. */
  readonly beta?: (sessionId?: string) => CodemodeBetaFlags | undefined;
  /** Optional PTC script root context resolver for `beta.ptcScripts`. */
  readonly resolvePtcScripts?: (
    input: LocalTurnToolCatalogBuildInput,
  ) => PtcScriptDirectoryInput | undefined;
  /** Optional persistent session store for `beta.ptcStore`. */
  readonly ptcSessionStore?: PtcSessionStore;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly emitDiagnostic?: (type: string, payload: Readonly<Record<string, unknown>>) => void;
  readonly hostCapabilityRegistry?: HostCapabilityResolver;
  /**
   * Per-session built-in tool policy, read at each catalog build so a policy
   * bound after the Session existed applies from the next Turn. Absent in
   * embeddings/tests: the legacy all-tools mode.
   */
  readonly sessionToolPolicy?: {
    get(sessionId: string): SessionToolPolicyEntry | undefined;
  };
  readonly skillReceipts?: SkillPreloadReceipts;
  readonly readSkill?: SkillPreloadReader;
  readonly logger?: SkillPreloadReceiptsLogger;
}

export interface NativeAgentPreparationOptions {
  readonly configBuilder: LocalAgentConfigBuilderOptions;
  readonly modelResolver: LocalModelResolverOptions;
}

export interface NativeLocalAgentPreparationOptions {
  readonly configBuilder: LocalAgentConfigBuilderOptions;
  readonly modelResolver: LocalModelResolverLike;
  readonly logger?: LocalAgentPreparationService['options'] extends never ? never : { warn(fields: Readonly<Record<string, unknown>>, message: string): void };
}

export interface NativeAgentHostProductionDependenciesOptions<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> extends Omit<
  AgentHostProductionDependenciesOptions<TAgent, LocalRuntimeTurnToolContext>,
  'agentRuntimes' | 'preparation' | 'executor'
> {
  readonly preparation: AgentHostProductionDependenciesOptions<
    TAgent,
    LocalRuntimeTurnToolContext
  >['preparation'];
  readonly toolCatalog: NativeLocalTurnToolCatalogOptions;
  readonly inputPreparation: LocalTurnInputPreparerOptions;
  readonly permission: LocalTurnPermissionGateOptions;
  readonly runner: LocalAgentTurnRunnerOptions;
  readonly toolPolicyGuard?: LocalTurnToolPolicyGuard;
  readonly executor: Omit<
    LocalRuntimeTurnExecutorOptions<TAgent, LocalRuntimeTurnToolContext>,
    'runtime' | 'executionPreparation' | 'toolPolicyGuard'
  >;
  /**
   * Explicitly configured normal-turn extensions. The seven built-in
   * `@mavis/agent-extension` adapters are not enabled by this factory.
   */
  readonly normalExtensions?: readonly AgentExtension[];
}

export interface AgentHostRuntimeLifecycle {
  /** Clears Session-scoped extension state in the Agent Turn runtime. */
  disposeSession(sessionId: string): Promise<void>;
}

export type NativeAgentHostProductionDependencies<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> = AgentHostDependencies<TAgent> & {
  readonly lifecycle: AgentHostRuntimeLifecycle;
};

/**
 * Composes the v2-owned conversation core without attaching it to
 * `services.ts`, Dispatcher, HTTP, or v1 compatibility.
 */
export async function createNativeAgentHostProductionDependencies<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
>(
  options: NativeAgentHostProductionDependenciesOptions<TAgent>,
): Promise<NativeAgentHostProductionDependencies<TAgent>> {
  const skillReceipts = options.toolCatalog.skillReceipts ?? new SkillPreloadReceipts();
  const toolCatalog = createToolCatalogSource({
    ...options.toolCatalog,
    skillReceipts,
    ...(options.toolCatalog.logger ?? options.runner.logger
      ? { logger: options.toolCatalog.logger ?? options.runner.logger }
      : {}),
  });
  const normalRuntime = await createAgentRuntime({
    base: configuredNormalExtensions(options.normalExtensions),
  });
  const normal: AgentHostDependencies['agentRuntimes']['normal'] = {
    async assembleModelContext(context, desktopCapabilities) {
      const seed = await toolCatalog.build(
        createLocalTurnToolCatalogInput(context, desktopCapabilities),
      );
      return normalRuntime.assembleModelContext(context, seed);
    },
    async assembleTurn(context, desktopCapabilities) {
      const logContext = { sessionId: context.sessionId, turnId: context.turnId };
      const seed = await observeAgentTurnSetupStage(
        options.runner.logger,
        logContext,
        'tool_catalog_build',
        () => toolCatalog.build(createLocalTurnToolCatalogInput(context, desktopCapabilities)),
      );
      return observeAgentTurnSetupStage(
        options.runner.logger,
        logContext,
        'agent_runtime_assembly',
        () => normalRuntime.assembleTurn(context, seed),
      );
    },
  };
  const runtime = new LocalAgentTurnRunner(options.runner);
  const executionPreparation = new NativeLocalTurnExecutionPreparationSource<TAgent>(
    new LocalTurnInputPreparer(options.inputPreparation),
    new LocalTurnPermissionGate(createPermissionGateOptions(options)),
  );
  const dependencies = createNativeAgentHostDependencies(
    options,
    normal,
    runtime,
    executionPreparation,
    skillReceipts,
  );
  return {
    ...dependencies,
    backgroundTaskReads: {
      confirm: async (input) =>
        await options.inputPreparation.reminders.confirmBackgroundTaskReads(input),
    },
    lifecycle: createAgentHostRuntimeLifecycle(
      normalRuntime,
      options.permission.mutations,
      skillReceipts,
    ),
  };
}

function createNativeAgentHostDependencies<TAgent extends AgentExecutionSnapshot>(
  options: NativeAgentHostProductionDependenciesOptions<TAgent>,
  normal: AgentHostDependencies['agentRuntimes']['normal'],
  runtime: LocalAgentTurnRunner,
  executionPreparation: NativeLocalTurnExecutionPreparationSource<TAgent>,
  skillReceipts: SkillPreloadReceipts,
): AgentHostDependencies<TAgent> {
  const permissionMutations = options.permission.mutations;
  return createAgentHostProductionDependencies({
    sessions: options.sessions,
    ...(options.planDocuments ? { planDocuments: options.planDocuments } : {}),
    agentRuntimes: { normal },
    agents: options.agents,
    promptSnapshots: options.promptSnapshots,
    ...(options.internalTurnPromptReads
      ? { internalTurnPromptReads: options.internalTurnPromptReads }
      : {}),
    ...withTurnRuntimeFacts(options.turnRuntimeFacts),
    preparation: options.preparation,
    compaction: options.compaction,
    turnControl: options.turnControl,
    ...(options.turnCapabilities ? { turnCapabilities: options.turnCapabilities } : {}),
    // The liveness port rides the top-level options into the host AND the
    // executor (createAgentHostProductionDependencies forwards it into the
    // executor's own options).
    ...(options.promptSuggestion ? { promptSuggestion: options.promptSuggestion } : {}),
    ...(options.assemblyObserver ? { assemblyObserver: options.assemblyObserver } : {}),
    canonicalHistory: options.canonicalHistory,
    ...(options.runner.logger ? { logger: options.runner.logger } : {}),
    ...(options.usage ? { usage: options.usage } : {}),
    events: options.events,
    executor: {
      ...options.executor,
      runtime,
      executionPreparation,
      skillReceipts,
      ...(permissionMutations
        ? {
            clearPluginHookSessionPermissions: (sessionId: string) =>
              permissionMutations.clearSession(sessionId),
          }
        : {}),
      ...(options.toolPolicyGuard ? { toolPolicyGuard: options.toolPolicyGuard } : {}),
    },
    ...(options.isRuntimeErrorRetryable
      ? { isRuntimeErrorRetryable: options.isRuntimeErrorRetryable }
      : {}),
  });
}

function createPermissionGateOptions<TAgent extends AgentExecutionSnapshot>(
  options: NativeAgentHostProductionDependenciesOptions<TAgent>,
): LocalTurnPermissionGateOptions {
  const logger = options.permission.logger ?? options.runner.logger;
  return {
    ...options.permission,
    ...(logger ? { logger } : {}),
    enforceBuiltinTools:
      options.executor.cliProductPolicy === true && options.executor.tuiProductPolicy !== true,
  };
}

/** Builds the shared native config/model preparation used by AgentHost and title calls. */
export function createNativeLocalAgentPreparation(
  options: NativeLocalAgentPreparationOptions,
): LocalAgentPreparationService {
  return new LocalAgentPreparationService({
    configBuilder: new LocalAgentConfigBuilder({
      ...options.configBuilder,
      environment: options.configBuilder.environment ?? getLocalBashEnvironment,
    }),
    modelResolver: options.modelResolver,
    ...(options.logger ? { logger: options.logger } : {}),
  });
}

export function createAgentHostRuntimeLifecycle(
  runtime: Pick<AgentRuntime, 'disposeSession'>,
  mutations?: Pick<LocalTurnPermissionMutationOwner, 'clearSession'>,
  skillReceipts?: SkillPreloadReceipts,
): AgentHostRuntimeLifecycle {
  return {
    async disposeSession(sessionId) {
      skillReceipts?.clearSession(sessionId);
      await Promise.all([
        disposeRuntimeSession(runtime, sessionId),
        mutations?.clearSession(sessionId) ?? Promise.resolve(),
      ]);
    },
  };
}

function configuredNormalExtensions(
  extensions: readonly AgentExtension[] | undefined,
): readonly AgentExtension[] {
  return extensions ?? [];
}

async function disposeRuntimeSession(
  runtime: Pick<AgentRuntime, 'disposeSession'>,
  sessionId: string,
): Promise<void> {
  runtime.disposeSession(sessionId);
}

function withTurnRuntimeFacts<TAgent extends AgentExecutionSnapshot>(
  turnRuntimeFacts: AgentHostDependencies<TAgent>['turnRuntimeFacts'],
): Pick<AgentHostDependencies<TAgent>, 'turnRuntimeFacts'> {
  return turnRuntimeFacts ? { turnRuntimeFacts } : {};
}

function createToolCatalogSource(
  options: NativeLocalTurnToolCatalogOptions,
): LocalTurnToolCatalogSource {
  return {
    build: (input) => buildToolCatalog(options, input),
  };
}

async function buildToolCatalog(
  options: NativeLocalTurnToolCatalogOptions,
  input: LocalTurnToolCatalogBuildInput,
) {
  const policyReader = options.sessionToolPolicy;
  const policy = policyReader?.get(input.sessionId);
  const ptcScripts = options.resolvePtcScripts?.(input);
  const sources = await options.resolveSources(toolCatalogSourceInput(input));
  const catalog = buildLocalTurnToolCatalog({
    sessionId: input.sessionId,
    sources,
    llmModel: input.llmModel,
    effectivePluginSkills: input.effectivePluginSkills,
    userText: input.userText,
    ...(options.beta ? { beta: options.beta(input.sessionId) } : {}),
    ...(ptcScripts ? { ptcScripts } : {}),
    ...(options.ptcSessionStore ? { ptcSessionStore: options.ptcSessionStore } : {}),
    ...(input.advisorBound && (!policy || policy.allow.has('advisor'))
      ? { advisorBound: true }
      : {}),
    ...toolCatalogBuildOptions(options, input),
    ...(policy ? { builtinToolAllowlist: policy.allow } : {}),
    ...(policy ? { builtinToolServers: policy.servers } : {}),
    // LIVE reader for composite paths (the run_code nested invoker): the
    // snapshots above are Turn-stable, the ceiling is not.
    ...(policyReader
      ? {
          liveSessionToolPolicy: (tool: import('@mavis/agent-core/tools').RuntimeTool) => {
            const live = policyReader.get(input.sessionId);
            return live === undefined || sessionToolPolicyAllowsTool(live, tool);
          },
        }
      : {}),
  });
  if (!options.skillReceipts) return catalog;
  const preloaded = await renderTurnSkillPreload({
    sessionId: input.sessionId,
    turnId: input.turnId,
    agentName: input.agentName,
    sessionFirstTurn: input.sessionFirstTurn === true,
    sendsUserMessage: input.sendsUserMessage,
    agentProfile: input.agentProfile,
    tools: [...catalog.tools, ...(readPtcChildTools(catalog.tools) ?? [])],
    receipts: options.skillReceipts,
    readSkill: options.readSkill ?? sources.readSkill,
    logger: options.logger,
  });
  return {
    tools: catalog.tools,
    userPromptPrefix: [preloaded, catalog.userPromptPrefix].filter(Boolean).join('\n\n'),
  };
}

function toolCatalogSourceInput(
  input: LocalTurnToolCatalogBuildInput,
): Parameters<NativeLocalTurnToolCatalogOptions['resolveSources']>[0] {
  return {
    ...input,
    ...agentProfileSourceOptions(input.agentProfile),
    ...runtimeSkillSelectorFacts(input.agentProfile),
  };
}

function agentProfileSourceOptions(
  profile: LocalTurnToolCatalogBuildInput['agentProfile'],
): Pick<
  Parameters<NativeLocalTurnToolCatalogOptions['resolveSources']>[0],
  | 'excludeAgentResources'
  | 'skipAgentResolution'
  | 'expectedAgentInstanceId'
  | 'agentMemoryEnabled'
  | 'agentMemoryReadNames'
> {
  return {
    ...(profile?.excludeAgentResources ? { excludeAgentResources: true } : {}),
    ...(profile?.skipAgentResolution ? { skipAgentResolution: true } : {}),
    ...(profile?.expectedAgentInstanceId
      ? { expectedAgentInstanceId: profile.expectedAgentInstanceId }
      : {}),
    ...(profile?.agentMemoryEnabled === undefined
      ? {}
      : { agentMemoryEnabled: profile.agentMemoryEnabled }),
    ...(profile?.agentMemoryReadNames === undefined
      ? {}
      : { agentMemoryReadNames: profile.agentMemoryReadNames }),
  };
}

function toolCatalogBuildOptions(
  options: NativeLocalTurnToolCatalogOptions,
  input: LocalTurnToolCatalogBuildInput,
) {
  return {
    ...(input.desktopCapabilities ? { desktopCapabilities: input.desktopCapabilities } : {}),
    ...(input.modelCapabilities ? { modelCapabilities: input.modelCapabilities } : {}),
    ...(input.agentProfile ? { agentProfile: input.agentProfile } : {}),
    ...(input.ptcEnabled ? { ptcEnabled: true } : {}),
    ...(input.advisorBound ? { advisorBound: true } : {}),
    ...(options.config ? { config: options.config } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.emitDiagnostic ? { emitDiagnostic: options.emitDiagnostic } : {}),
    ...(options.hostCapabilityRegistry
      ? { hostCapabilityRegistry: options.hostCapabilityRegistry }
      : {}),
  };
}

function runtimeSkillSelectorFacts(
  profile: LocalTurnToolCatalogBuildInput['agentProfile'],
): Pick<
  Parameters<NativeLocalTurnToolCatalogOptions['resolveSources']>[0],
  'allowedExtensionSkillNames'
> {
  const selection = profile?.configSelection;
  return {
    ...(selection?.extensionSkills === undefined
      ? {}
      : { allowedExtensionSkillNames: selection.extensionSkills }),
  };
}
