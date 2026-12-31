import { homedir } from "node:os";
import path from "node:path";
import type { PiEventWriter } from "@mavis/agent-core/pi-turn-runner";
import type { RuntimeTool } from "@mavis/agent-core/tools";
import {
  buildLocalToolRegistry,
  restrictMavisToSessionHistory,
  createCasToolOutputSpill,
  withPrivateRuntimeRoots,
  LocalImagesUnderstandToolDef,
  LocalTodoWriteToolDef,
  type CasToolOutputSpill,
  type LocalAskUserAdapter,
  type LocalBashAdapter,
  type LocalCodeReviewAdapter,
  type LocalRuntimeTool,
  type LocalRuntimeToolContext,
  type LocalSandboxBashOperationsFactory,
  type LocalMavisAgentAdapter,
  type LocalMavisCronAdapter,
  type LocalMavisMcpAdapter,
  type LocalMavisSessionAdapter,
  type LocalTaskAdapter,
  type LocalTaskAppendAdapter,
  type LocalTaskControlAdapter,
  type LocalWebFetchAdapter,
  type LocalWebSearchAdapter,
  type ToolOutputSpill,
  WebSearchToolDef,
} from "@mavis/agent-tools/desktop";
import { MatrixWebSearchToolDef } from "@mavis/agent-tools";
import { openCas } from "@mavis/cas";
import {
  getConfig,
  isBunnyVerdictGateEnabledInConfig,
  resolveAgentCapabilities,
  resolveCasRootForDataDir,
  resolveNcodeHome,
  type AgentBuiltinMcpToolId,
  type AgentBuiltinSkillId,
  type ResolvedAgentCapabilities,
} from "@mavis/config";
import { resolveFeatureAwareBuiltinSkillNames } from "../agent/feature-owned-skills.js";
import type { ModuleMetricsReporter } from "../common/metrics.js";
import { CU_DESKTOP_SKILL_NAME } from "../cu/gate.js";
import type { LocalMemoryFacade } from "../memory/local-memory-facade.js";
import { executeLocalMemoryTool } from "../memory/local-memory-tool.js";
import type { DesktopTurnCapabilityView } from "../runtime/desktop-turn-capabilities.js";
import type { LocalRuntimeAuthContext } from "../runtime/model-resolver.js";
import type { LocalRuntimeRoutingContext } from "../runtime/routing-headers.js";
import { buildLocalHostTrashRuntime } from "../permissions/host-trash-runtime.js";
import { resolveAgentBashEnvPolicy } from "../infra/ensure-rm-shim.js";
import { getSkillService } from "../skills/skill-service.js";
import { emitLocalTodoUpdatedEvent } from "../turns/todo-event.js";
import { LocalWebFetchClient, type WebFetchNetworkGuard } from "../web-fetch/index.js";
import { createManagedLocalWebSearchClient } from "../web-search/index.js";
import { resolveLocalImagesUnderstand } from "../matrix/local-images-understand.js";
import { LocalWebsiteDeployClient } from "../website-deploy/index.js";
import { buildLocalAskUserAdapter } from "./local-ask-user-adapter.js";
import { mergeDesktopTurnTools } from "./local-desktop-tool-modes.js";
import { withLocalMemoryPolicyGuidance } from "./local-memory-policy-guidance.js";
import { withoutLocalMavisCronGuidance } from "./local-mavis-cron-guidance.js";
import {
  filterDisabledBuiltinSkillTools,
  filterLocalBuiltinCapabilityTools,
  isDesktopExtensionSkillSelected,
  normalizedSkillName,
} from "./local-native-tool-filter.js";
import type {
  LocalTurnToolSources,
  LocalTurnToolSourcesInput,
} from "./local-turn-tool-sources.types.js";

export type {
  LocalTurnToolSources,
  LocalTurnToolSourcesInput,
} from "./local-turn-tool-sources.types.js";

/**
 * CAS-backed full-output spill over the durable data root (SE-F1-007).
 *
 * The store is opened lazily on the first spill — building the per-Turn tool
 * set must stay synchronous and must not touch the filesystem when no output
 * is ever truncated — and memoized per `buildLocalNativeRuntimeTools` call so
 * concurrent spills share one store handle. Non-fatal failures degrade to
 * `undefined` (a truncated result without a full-output reference), matching
 * the {@link ToolOutputSpill} contract; a FATAL store error (ENOSPC/
 * EDQUOT/EACCES/EPERM/EROFS/EIO — the `@mavis/cas` fatal family) propagates
 * from the spill entry points as `CasSpillFatalError`, so the history log is
 * never silently flooded with inline payloads on a broken volume. All three
 * entry points are forwarded so the bash route can hand the persisted
 * full-output file straight to the store's `putFile`, and the truncation seam
 * can externalize inline base64 images through the store's decoded-bytes
 * `putBase64`, without extra in-memory copies.
 */
function durableCasToolOutputSpill(dataDir?: string): CasToolOutputSpill {
  let spillPromise: Promise<CasToolOutputSpill | undefined> | undefined;
  const resolveSpill = (): Promise<CasToolOutputSpill | undefined> => {
    spillPromise ??= openCas(resolveCasRootForDataDir(dataDir))
      .then((store) => createCasToolOutputSpill(store))
      .catch(() => undefined);
    return spillPromise;
  };
  return {
    spill: async (payload) => (await resolveSpill())?.spill(payload),
    spillFile: async (sourcePath) => (await resolveSpill())?.spillFile(sourcePath),
    spillBase64: async (base64) => (await resolveSpill())?.spillBase64(base64),
  };
}

export function buildLocalNativeRuntimeTools(input: {
  dataDir?: string;
  configGetter?: LocalTurnToolSourcesInput['configGetter'];
  workspaceRoot: string;
  agentName: string;
  /**
   * Session classification of the Turn these tools are built for.
   *
   * `'task'` marks an unattended sub-agent Session. The destructive-delete
   * guard consults it so the main window can relax deletes for itself while
   * every sub-agent keeps the recoverable-delete `rm` shim on its PATH.
   * Absent is treated as a sub-agent for the same reason the permission layer
   * treats an unknown scope as one: an unidentified origin must not inherit
   * the main window's relaxed guard.
   */
  sessionKind?: string;
  excludeAgentResources?: boolean;
  expectedAgentInstanceId?: string;
  skipAgentResolution?: boolean;
  eventWriter?: PiEventWriter;
  askUserAdapter?: LocalAskUserAdapter;
  bashAdapter?: LocalBashAdapter;
  sandboxOperationsFactory?: LocalSandboxBashOperationsFactory;
  authContext?: LocalRuntimeAuthContext;
  /** Live host auth read per request; preferred over the `authContext` snapshot. */
  authContextGetter?: () => LocalRuntimeAuthContext | undefined;
  /** Host recovery for a rejected managed access token; enables one retry after a 401. */
  authContextInvalidator?: (
    rejectedAccessToken?: string,
    loginEpoch?: string,
  ) => void | Promise<void>;
  routingContextGetter?: () => LocalRuntimeRoutingContext | undefined;
  fetchImpl?: typeof fetch;
  webFetchAdapter?: LocalWebFetchAdapter;
  webFetchGuard?: WebFetchNetworkGuard;
  isLearnedIntranetHost?: (hostname: string) => boolean;
  /** Local product gate for native web_search. */
  webSearchEnabled?: boolean;
  webSearchAdapter?: LocalWebSearchAdapter;
  /** Local product gate for native images_understand; it also needs a signed-in account. */
  imagesUnderstandEnabled?: boolean;
  taskAdapter?: LocalTaskAdapter;
  taskAppendAdapter?: LocalTaskAppendAdapter;
  taskControlAdapter?: LocalTaskControlAdapter;
  /**
   * Owner-input release availability on this runtime (§5.4 №19): `false`
   * swaps the task description to the honest non-reactive contract. Absent
   * keeps the legacy (reactive) description.
   */
  taskToolReactive?: boolean;
  memoryFacade?: LocalMemoryFacade;
  mavisAgentAdapter?: LocalMavisAgentAdapter;
  mavisCronAdapter?: LocalMavisCronAdapter;
  mavisMcpAdapter?: LocalMavisMcpAdapter;
  mavisSessionAdapter?: LocalMavisSessionAdapter;
  mavisHistoryOnly?: boolean;
  emitBusEvent?: (type: string, payload: Record<string, unknown>) => void;
  /** Optional metrics reporter injected by the host. Absent → noop. */
  metrics?: ModuleMetricsReporter;
  /** Frozen CU active snapshot, resolved once by hosted turn assembly. */
  cuModeActive?: boolean;
  /** Host-owned Mini App Tool is present for this exact execution surface. */
  miniappAvailable?: boolean;
  codeReviewAdapter?: LocalCodeReviewAdapter;
  desktopCapabilities?: DesktopTurnCapabilityView;
  builtinCapabilities?: ResolvedAgentCapabilities;
  memoryEnabled?: boolean;
  memoryReadEnabled?: boolean;
  memoryWriteEnabled?: boolean;
  /** Per-Turn Agent profile gate; user/global Memory remains available. */
  memoryAgentScopeEnabled?: boolean;
  /** Canonical-first Runtime Memory aliases from the rendered Agent profile. */
  memoryReadAgentNames?: readonly string[];
  /** Frozen canonical standalone Skill selector for this Turn. */
  allowedSkillNames?: readonly string[];
  /** Frozen extension Skill selector for this Turn. */
  allowedExtensionSkillNames?: readonly string[];
  disabledBuiltinSkillNames?: readonly AgentBuiltinSkillId[];
  resumeCodexAvailable?: boolean;
}): LocalRuntimeTool[] {
  const capabilities = input.builtinCapabilities ?? resolveAgentCapabilities();
  const webFetchAdapter =
    input.webFetchAdapter ??
    new LocalWebFetchClient({
      fetchImpl: input.fetchImpl,
      ...(input.webFetchGuard ? { guard: input.webFetchGuard } : {}),
      ...(input.isLearnedIntranetHost
        ? { isLearnedIntranetHost: input.isLearnedIntranetHost }
        : {}),
    });
  const privateRuntimeRoots = [
    ...(input.dataDir ? [input.dataDir] : []),
    resolveNcodeHome(),
    path.join(homedir(), ".minimax"),
  ];
  const webSearchAdapter =
    input.webSearchEnabled === true
      ? (input.webSearchAdapter ?? createManagedLocalWebSearchClient(input))
      : undefined;
  const builtinSkillNames = resolveFeatureAwareBuiltinSkillNames(capabilities, {
    cuModeActive: input.cuModeActive === true,
    ...(input.miniappAvailable === true ? { miniappAvailable: true } : {}),
    disabledSkillNames: input.disabledBuiltinSkillNames,
    resumeCodexAvailable: input.resumeCodexAvailable === true,
  });
  const skillReader = createSkillReaderForTurn(input, builtinSkillNames);
  const nativeTools = [
    ...buildLocalToolRegistry({
      workspaceRoot: input.workspaceRoot,
      skillReader,
      todoEventSink: {
        emitTodoUpdated: (ctx, todos, signal) =>
          emitLocalTodoUpdatedEvent({
            ctx,
            todos,
            signal,
            emitBusEvent: input.emitBusEvent,
          }),
      },
      askUserAdapter: input.askUserAdapter,
      bashAdapter: input.bashAdapter,
      sandboxOperationsFactory: input.sandboxOperationsFactory,
      hostTrashRuntime: buildLocalHostTrashRuntime(input),
      bashEnvPolicy: (plan) =>
        resolveAgentBashEnvPolicy(
          input.dataDir,
          undefined,
          // The shim is the PATH half of the destructive-delete guard. When the
          // permission layer attached an execution plan, follow its decision-time
          // `nativeDelete` flag so hosted decisions and shell execution never
          // disagree for the same invocation. Without a plan, fall back to the
          // live session-scoped config check, keeping sub-agent ('task') and
          // unidentified (undefined) sessions guarded.
          () =>
            plan?.nativeDelete !== undefined
              ? !plan.nativeDelete
              : input.sessionKind === undefined ||
                input.sessionKind === 'task' ||
                (input.configGetter ?? getConfig)().permission?.dangerousCommandGateEnabled !==
                  false,
          capabilities.minimaxServices?.account !== false,
        ),
      webFetchAdapter,
      webSearchAdapter,
      imagesUnderstand:
        input.imagesUnderstandEnabled === true ? resolveLocalImagesUnderstand(input) : undefined,
      taskAdapter: input.taskAdapter,
      taskAppendAdapter: input.taskAppendAdapter,
      taskControlAdapter: input.taskControlAdapter,
      taskToolReactive: input.taskToolReactive,
      memoryAdapter:
        input.memoryFacade &&
        input.memoryEnabled !== false &&
        !input.excludeAgentResources &&
        input.memoryAgentScopeEnabled === true &&
        (input.memoryReadEnabled !== false ||
          input.memoryWriteEnabled !== false)
          ? {
              execute: (ctx, toolInput) =>
                executeLocalMemoryTool(
                  input.memoryFacade!,
                  ctx,
                  toolInput,
                  input.emitBusEvent,
                  input.metrics,
                  input.memoryReadAgentNames,
                  {
                    readEnabled: input.memoryReadEnabled !== false,
                    writeEnabled: input.memoryWriteEnabled !== false,
                    agentScopeEnabled: input.memoryAgentScopeEnabled,
                  },
                ),
            }
          : undefined,
      mavisAgentAdapter: input.mavisAgentAdapter,
      mavisCronAdapter: input.mavisCronAdapter,
      mavisMcpAdapter: input.mavisMcpAdapter,
      mavisSessionAdapter: input.mavisSessionAdapter,
      bunnyVerdictGate: input.mavisSessionAdapter
        ? isBunnyVerdictGateEnabledInConfig(
            (input.configGetter ?? getConfig)() as { bunny?: { verdictGate?: boolean } } | undefined,
          )
        : false,
      websiteDeployAdapter: new LocalWebsiteDeployClient({
        ...(input.authContext ? { authContext: input.authContext } : {}),
        ...(input.dataDir ? { dataDir: input.dataDir } : {}),
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        routingContextGetter: input.routingContextGetter,
      }),
      codeReviewAdapter: input.codeReviewAdapter,
      // Full-output spill for truncated tool results (SE-F1-007): the CAS
      // store under the durable root (never the legacy `~/.minimax` family)
      // backs the `cas://` references the bash tool and skill tool surface.
      toolOutputSpill: durableCasToolOutputSpill(input.dataDir),
    }).values(),
  ].map((tool) =>
    tool.def.name === "grep" || tool.def.name === "glob"
      ? withPrivateRuntimeRoots(tool, privateRuntimeRoots)
      : tool,
  );
  const modelVisibleNativeTools = input.mavisCronAdapter
    ? nativeTools
    : nativeTools.map(withoutLocalMavisCronGuidance);
  return filterDisabledBuiltinSkillTools(
    filterLocalBuiltinCapabilityTools(
      modelVisibleNativeTools
        .map((tool) =>
          input.mavisHistoryOnly && tool.def.name === 'mavis'
            ? restrictMavisToSessionHistory(tool)
            : tool,
        )
        .map((tool) =>
          withLocalMemoryPolicyGuidance(tool, {
            readEnabled: input.memoryReadEnabled !== false,
            writeEnabled: input.memoryWriteEnabled !== false,
          }),
        ),
      capabilities,
    ),
    {
      disabledBuiltinSkillNames: input.disabledBuiltinSkillNames,
      coordinator: input.agentName === "bunny",
    },
  );
}

/**
 * Returns still-unmigrated product-domain tool sources before the v2
 * AgentRuntime applies model gates, MCP disclosure and final catalog ordering.
 */
export async function buildLocalTurnToolSources(
  input: LocalTurnToolSourcesInput,
): Promise<LocalTurnToolSources> {
  if (input.toolsDisabled) {
    return {
      nativeTools: [],
      mcpEntries: [],
      threadGoalTools: [],
      cuRuntimeAvailable: false,
      // Combining restrictions must never widen the result: the marker keeps
      // the final catalog from re-adding run_code or host/plugin tools.
      ...(input.noBuiltinTools === true ? { externalToolsOnly: true } : {}),
    };
  }
  if (input.noBuiltinTools === true) {
    // External-tools-only mode keeps the configured MCP servers (session
    // or data dir) and drops every native source by construction — builtin
    // tools, the bundled Matrix server, thread-goal tools and the codemode
    // runtime — so built-ins added by later versions cannot leak through.
    const allEntries = await input.mcpService.listToolEntriesForTurn({
      sessionId: input.sessionId,
      workspaceRoot: input.workspaceRoot,
      ...(input.authContext ? { authContext: input.authContext } : {}),
      routingContextGetter: input.routingContextGetter,
      emitBusEvent: input.emitBusEvent,
    });
    return {
      nativeTools: [],
      mcpEntries: allEntries.filter((entry) => entry.source === "configured"),
      threadGoalTools: [],
      cuRuntimeAvailable: false,
      externalToolsOnly: true,
    };
  }
  const cuRuntimeAvailable = input.cuModeActive === true;
  const builtinCapabilities =
    input.builtinCapabilities ?? resolveAgentCapabilities();
  const matrixAllowed = builtinCapabilities.minimaxServices?.matrix !== false;
  const enableTaskControlTools =
    input.enableTaskControlTools ?? !!input.taskControlAdapter;
  // `task` and `task_append` are the same delegation entry point: a surface
  // that may not start a task may not continue one either.
  const delegationEntryPointsEnabled =
    input.enableTaskTool !== false && builtinCapabilities.features.delegation;
  const nativeTools = buildLocalNativeRuntimeTools({
    dataDir: input.dataDir,
    configGetter: input.configGetter,
    workspaceRoot: input.workspaceRoot,
    agentName: input.agentName,
    sessionKind: input.sessionKind,
    ...(input.excludeAgentResources ? { excludeAgentResources: true } : {}),
    ...(input.expectedAgentInstanceId
      ? { expectedAgentInstanceId: input.expectedAgentInstanceId }
      : {}),
    ...(input.skipAgentResolution ? { skipAgentResolution: true } : {}),
    eventWriter: input.eventWriter,
    askUserAdapter: buildLocalAskUserAdapter(input.questionnaireContext),
    bashAdapter: input.bashAdapter,
    sandboxOperationsFactory: input.sandboxOperationsFactory,
    authContext: input.authContext,
    ...(input.authContextGetter ? { authContextGetter: input.authContextGetter } : {}),
    ...(input.authContextInvalidator
      ? { authContextInvalidator: input.authContextInvalidator }
      : {}),
    routingContextGetter: input.routingContextGetter,
    fetchImpl: input.fetchImpl,
    webSearchEnabled: input.nativeWebSearchEnabled === true && matrixAllowed,
    imagesUnderstandEnabled: input.nativeImagesUnderstandEnabled === true && matrixAllowed,
    taskAdapter: delegationEntryPointsEnabled ? input.taskAdapter : undefined,
    taskAppendAdapter: delegationEntryPointsEnabled
      ? input.taskAppendAdapter
      : undefined,
    taskToolReactive: input.taskToolReactive,
    taskControlAdapter: enableTaskControlTools
      ? input.taskControlAdapter
      : undefined,
    memoryFacade: input.memoryFacade,
    mavisAgentAdapter: input.mavisAgentAdapter,
    mavisCronAdapter: input.mavisCronAdapter,
    mavisMcpAdapter: input.mcpService.createMavisAdapter(input.emitBusEvent),
    mavisSessionAdapter: input.mavisSessionAdapter,
    mavisHistoryOnly: input.mavisHistoryOnly,
    codeReviewAdapter: input.codeReviewAdapter,
    emitBusEvent: input.emitBusEvent,
    metrics: input.metrics,
    cuModeActive: cuRuntimeAvailable,
    ...(input.miniappAvailable === true ? { miniappAvailable: true } : {}),
    desktopCapabilities: input.desktopCapabilities,
    builtinCapabilities,
    memoryEnabled: input.memoryEnabled,
    memoryReadEnabled: input.memoryReadEnabled,
    memoryWriteEnabled: input.memoryWriteEnabled,
    memoryAgentScopeEnabled: input.memoryAgentScopeEnabled,
    memoryReadAgentNames: input.memoryReadAgentNames,
    ...(input.allowedSkillNames === undefined
      ? {}
      : { allowedSkillNames: input.allowedSkillNames }),
    ...(input.allowedExtensionSkillNames === undefined
      ? {}
      : { allowedExtensionSkillNames: input.allowedExtensionSkillNames }),
    disabledBuiltinSkillNames: input.disabledBuiltinSkillNames,
    resumeCodexAvailable: input.resumeCodexAvailable,
  });
  const gatedNativeTools =
    input.enableTodoWriteTool === false
      ? nativeTools.filter(
          (tool) => tool.def.name !== LocalTodoWriteToolDef.name,
        )
      : nativeTools;
  const listedEntries = await input.mcpService.listToolEntriesForTurn({
    sessionId: input.sessionId,
    workspaceRoot: input.workspaceRoot,
    ...(input.authContext ? { authContext: input.authContext } : {}),
    routingContextGetter: input.routingContextGetter,
    emitBusEvent: input.emitBusEvent,
  });
  const allEntries = matrixAllowed
    ? listedEntries
    : listedEntries.filter((entry) => entry.source !== "builtin-matrix");
  const selectedBuiltinMcpEntries =
    builtinCapabilities.builtinTools === undefined
      ? allEntries
      : allEntries.filter(
          (entry) =>
            entry.source !== "builtin-matrix" ||
            entry.tool.def.name === MatrixWebSearchToolDef.name ||
            builtinCapabilities.builtinTools!.includes(
              entry.tool.def.name as AgentBuiltinMcpToolId,
            ),
        );
  const selectedMcpEntries = builtinCapabilities.features.webSearch
    ? selectedBuiltinMcpEntries
    : selectedBuiltinMcpEntries.filter(
        (entry) =>
          !(
            entry.source === "builtin-matrix" &&
            entry.tool.def.name === MatrixWebSearchToolDef.name
          ),
      );
  // The native tool replaces its Matrix twin: two tools of one name cannot coexist.
  const hasNativeImagesUnderstand = nativeTools.some(
    (tool) => tool.def.name === LocalImagesUnderstandToolDef.name,
  );
  const mcpEntries = hasNativeImagesUnderstand
    ? selectedMcpEntries.filter(
        (entry) =>
          entry.source !== "builtin-matrix" ||
          entry.tool.def.name !== LocalImagesUnderstandToolDef.name,
      )
    : selectedMcpEntries;
  const threadGoalTools = (await input.threadGoal.runtimeToolsFor(
    false,
    input.sessionId,
  )) as RuntimeTool[];
  const builtinSkillNamesForPreload = resolveFeatureAwareBuiltinSkillNames(builtinCapabilities, {
    cuModeActive: cuRuntimeAvailable,
    ...(input.miniappAvailable === true ? { miniappAvailable: true } : {}),
    disabledSkillNames: input.disabledBuiltinSkillNames,
    resumeCodexAvailable: input.resumeCodexAvailable === true,
  });
  const preloadSkillReader = createSkillReaderForTurn(
    {
      workspaceRoot: input.workspaceRoot,
      agentName: input.agentName,
      ...(input.excludeAgentResources ? { excludeAgentResources: true } : {}),
      ...(input.expectedAgentInstanceId
        ? { expectedAgentInstanceId: input.expectedAgentInstanceId }
        : {}),
      ...(input.skipAgentResolution ? { skipAgentResolution: true } : {}),
      cuModeActive: cuRuntimeAvailable,
      desktopCapabilities: input.desktopCapabilities,
      ...(input.allowedSkillNames === undefined
        ? {}
        : { allowedSkillNames: input.allowedSkillNames }),
      ...(input.allowedExtensionSkillNames === undefined
        ? {}
        : { allowedExtensionSkillNames: input.allowedExtensionSkillNames }),
    },
    builtinSkillNamesForPreload,
  );
  return {
    nativeTools: gatedNativeTools as RuntimeTool[],
    mcpEntries,
    threadGoalTools,
    cuRuntimeAvailable,
    readSkill: (name: string) => preloadSkillReader.readSkill(name, input.agentName),
  };
}

function createSkillReaderForTurn(
  input: {
    readonly workspaceRoot: string;
    readonly agentName: string;
    readonly excludeAgentResources?: boolean;
    readonly expectedAgentInstanceId?: string;
    readonly skipAgentResolution?: boolean;
    readonly cuModeActive?: boolean;
    readonly desktopCapabilities?: {
      readonly skills: ReadonlyArray<{
        readonly pluginName: string;
        readonly name: string;
        readonly content: string;
        readonly location?: string;
        readonly sourceKind?: string;
      }>;
    };
    readonly allowedSkillNames?: readonly string[];
    readonly allowedExtensionSkillNames?: readonly string[];
  },
  builtinSkillNames: readonly string[] | undefined,
) {
  return {
    readSkill: async (name: string, agentName?: string) => {
      if (name === CU_DESKTOP_SKILL_NAME && input.cuModeActive !== true) {
        return undefined;
      }
      const resolvedAgentName = agentName ?? input.agentName;
      const skill = await getSkillService().readSkillByName(name, {
        agentName: resolvedAgentName,
        ...(input.excludeAgentResources ? { excludeAgentResources: true } : {}),
        ...(input.expectedAgentInstanceId
          ? { expectedAgentInstanceId: input.expectedAgentInstanceId }
          : {}),
        ...(input.skipAgentResolution ? { skipAgentResolution: true } : {}),
        workspaceDir: input.workspaceRoot,
        ...(builtinSkillNames !== undefined ? { builtinSkillNames } : {}),
        ...(input.allowedSkillNames === undefined
          ? {}
          : { allowedSkillNames: input.allowedSkillNames }),
        ...(input.allowedExtensionSkillNames === undefined
          ? {}
          : {
              allowedExtensionSkillNames: input.allowedExtensionSkillNames,
            }),
      });
      if (skill) {
        return {
          content: skill.content,
          location: skill.locationUri,
          sourceKind: skill.sourceKind,
        };
      }
      const desktopSkill = input.desktopCapabilities?.skills.find(
        (candidate) =>
          normalizedSkillName(candidate.name) === normalizedSkillName(name) &&
          isDesktopExtensionSkillSelected(
            input.allowedSkillNames,
            input.allowedExtensionSkillNames,
            candidate.pluginName,
            candidate.name,
          ),
      );
      return desktopSkill
        ? {
            content: desktopSkill.content,
            location: desktopSkill.location,
            sourceKind: desktopSkill.sourceKind,
          }
        : undefined;
    },
  };
}
