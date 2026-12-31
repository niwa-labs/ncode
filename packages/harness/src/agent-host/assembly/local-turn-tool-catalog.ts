import type { AgentCoordinationConfig } from '@mavis/shared/agent-coordination';
import type { McodeContextMode } from '@mavis/shared/mcode-context-mode';
import {
  restoreManagedSkillReceiptsFromHistory,
  type ManagedSkillReceiptStore,
} from '@mavis/shared/local-runtime-managed-skills';
import { withRuntimeToolMcpServer, type RuntimeTool, type RuntimeToolSource } from '@mavis/agent-core/tools';
import type { PiTurnRunnerLogger } from '@mavis/agent-core/pi-turn-runner';
import { MAVIS_CAPABILITY_TOOL_NAMES } from '@mavis/agent-tools/cron';
// The host-neutral entry, not the package root: the root carries Node IO and
// product runtimes, which the architecture gate keeps out of Turn assembly.
import {
  BUILTIN_NAMESPACED_TOOL_NAMES,
  isNamespacedOnDemandToolDisabledBySkills,
} from '@mavis/agent-tools/namespaced-tools';
import {
  DEFAULT_PER_SERVER_MAX_INLINE_TOOLS,
  createMcpInvokeTool,
  modelInWhitelist,
  readToolSearchTurnFacts,
  renderMcpToolSearchHintBlock,
  resolveMcpDisclosureOptions,
  toolSearchTurnWiring,
  type McpDisclosureOptions,
  type McpDisclosurePlan,
  type McpServerDisclosureMode,
  type McpToolEntry,
  type McpToolSearchSettings,
} from '@mavis/agent-tools/mcp-disclosure';
import {
  filterCanonicalNativeToolCeiling,
  getSuppressedToolNamesForModelCapabilities,
  isCanonicalBuiltinTurn,
} from '@mavis/agent-tools/tool-policy';
import { AGENT_BUILTIN_MCP_TOOL_IDS, AGENT_BUILTIN_TOOL_IDS } from '@mavis/config';
import type { IModelCapabilities } from '@mavis/protocol';
import type { AgentHostTurnCapabilityView } from './turn-capability-lifecycle.js';
import {
  createSkillReceiptStore,
  isManagedTool,
  managedSkillToolsDeps,
  withManagedSkillTools,
} from './local-turn-tool-managed-skills.js';
import type { HostCapabilityResolver } from './host-capability/contracts.js';
import type { UserQuestionHost } from '../tools/user-question-tools.js';
import { mergeAgentHostTurnCapabilities } from './local-turn-plugin-capabilities.js';
import {
  DELEGATION_TOOL_NAMES,
  isAgentAuthorityToolAllowed,
  isTrustedCoordinator,
  keepsCoordinatorCliTool,
  shapeCoordinatorTools,
} from './local-turn-tool-authority.js';
import {
  isPtcScriptsEnabled,
  isPtcStoreEnabled,
  isRunCodeEnabled,
  type CodemodeBetaFlags,
} from '../codemode-gate.js';
import {
  adaptPtcScriptDirectoryHost,
  PTC_MCP_INVOKE_REFUSAL_MESSAGE,
  type PtcRunCodeToolOptions,
} from './local-turn-tool-ptc-catalog.js';
import type { LocalTurnPtcScriptHost } from './local-turn-tool-ptc/local-turn-tool-ptc-scripts.js';
import { isPtcTurnEnabled, resolvedTurnCatalog } from './local-turn-tool-ptc/index.js';
import type { PtcReturnArtifactWriter } from '../execution/ptc/return-spill.js';
import type { PtcSessionStore } from '../execution/ptc/session-store/index.js';
import {
  filterToolsForContextMode,
  isToolAllowedInContextMode,
} from '../execution/context-mode-policy.js';

export { PTC_MCP_INVOKE_REFUSAL_MESSAGE };
import type {
  LocalAgentCapabilityCeiling,
  LocalAgentConfigurationSelection,
  LocalAgentExecutionProfile,
} from '../preparation/contracts.js';

/** The zero-parameter tool that forwards the conversation to the Session's advisor model. */
export const ADVISOR_TOOL_NAME = 'advisor';

/** Opt-in read-only tool registered only when `--context-stubs` is enabled for the Session. */
export const EXPAND_EVIDENCE_TOOL_NAME = 'expand_evidence';

export interface LocalTurnRawToolSources {
  readonly nativeTools: readonly RuntimeTool[];
  readonly mcpEntries: readonly McpToolEntry[];
  readonly threadGoalTools: readonly RuntimeTool[];
  readonly cuRuntimeAvailable: boolean;
  /**
   * Present when this Turn may ask the user. `withUserQuestionTools` turns it
   * into ask_user and request_feature_enable before any catalog gate runs.
   */
  readonly questions?: UserQuestionHost;
  /** Host product rules the catalog applies to these sources; absent means none. */
  readonly catalog?: HostToolCatalogRules;
  /**
   * The `skill` tool's reader for this Turn, so preloading the Agent's
   * `skills` reads exactly what the tool can read. Absent without tool sources.
   */
  readonly readSkill?: LocalTurnSkillReader;
  /** Builtin Skill names disabled for this Turn, propagated from the Host Skill runtime. */
  readonly disabledBuiltinSkillNames?: readonly string[];
  /** External-tools-only mode: native sources and plugin tools stay off, configured MCP only. */
  readonly externalToolsOnly?: boolean;
}

export interface LocalMcpToolSearchConfig extends McpToolSearchSettings {
  readonly perServerMaxInlineTools?: number;
  readonly servers?: Readonly<Record<string, McpServerDisclosureMode>>;
  readonly deferExternalToolsOnly?: boolean;
}

/** Structural subset of desktop `PtcScriptDirectoryInput` accepted alongside `LocalTurnPtcScriptHost`. */
export interface PtcScriptDirectoryLike {
  readonly workspaceDir?: string;
  readonly dataDir: string;
  readonly homeDir?: string;
  readonly isDefaultWorkspace?: boolean;
}

/**
 * Host product rules for one Turn's catalog. They travel with the raw sources,
 * so Turn assembly and Task capture (filterLocalTurnCapabilityInventory) apply
 * the same rules.
 */
export interface HostToolCatalogRules {
  /**
   * Extra name an Agent selector may use for a native tool. Called only when
   * the Host provides a capability registry.
   */
  readonly selectorAlias?: (
    tool: RuntimeTool,
    facts: {
      readonly surface: LocalTurnAgentProfileFacts['surface'];
      readonly desktopCapabilities?: AgentHostTurnCapabilityView;
    },
  ) => string | undefined;
  /** Tools listed only while `cuRuntimeAvailable` is true. */
  readonly requiresComputerUseRuntime?: (tool: RuntimeTool) => boolean;
  /**
   * run_code child variants. A variant replaces its original in both lists,
   * so it keeps the original's builtin evidence and data type.
   */
  readonly ptcChildVariants?: (
    childTools: readonly RuntimeTool[],
    trustedNativeTools: readonly RuntimeTool[],
  ) => {
    readonly childTools: readonly RuntimeTool[];
    readonly trustedNativeTools: readonly RuntimeTool[];
  };
  readonly runCodeParagraphs?: PtcRunCodeToolOptions['runCodeParagraphs'];
  /**
   * The Host's own mavis split for a PTC Turn: the trimmed top-level mavis plus
   * one run_code tool per command the Host flattens. Absent keeps the Desktop
   * split (createPtcMavisTools), so a Host that provides none is unchanged.
   */
  readonly ptcMavisTools?: (
    mavis: RuntimeTool,
    facts: { readonly coordinator: boolean },
  ) => PtcMavisToolSplit;
  /**
   * Task authority (task, task_append, non-builtin task_query / task_output /
   * task_stop) for a Host without a Desktop Agent profile (cloud). When set it
   * replaces the trusted main-profile check; absent keeps that check. Profile
   * ceilings and task-child gates still apply.
   */
  readonly delegationAuthority?: boolean;
}

/** One Host's mavis split for a PTC Turn. */
export interface PtcMavisToolSplit {
  /** Top-level mavis: only the commands this Host keeps out of run_code. */
  readonly direct: RuntimeTool;
  /** run_code tools, one per command this Host flattens. */
  readonly children: readonly RuntimeTool[];
}

/** Host user-prompt blocks computed from this Turn's final catalog. */
export type HostPromptBlocks = (catalog: {
  readonly tools: readonly RuntimeTool[];
  /** run_code's listed children on a PTC Turn; empty otherwise. */
  readonly childTools: readonly RuntimeTool[];
}) => readonly string[];

export type LocalTurnSkillReader = (
  name: string,
) => Promise<{ readonly content: string; readonly location?: string } | undefined>;

export interface LocalTurnToolCatalog {
  readonly tools: readonly RuntimeTool[];
  /**
   * The native tools this Turn registered, after every gate and the managed
   * Skill wrappers. `tools` is the model-facing list, which a PTC Turn
   * replaces with `run_code` plus its top-level tools, so a caller that needs
   * the tools behind a namespace reads this instead.
   */
  readonly gatedNativeTools: readonly RuntimeTool[];
  readonly userPromptPrefix: string;
}

export interface LocalTurnAgentProfileFacts {
  readonly excludeAgentResources?: boolean;
  readonly skipAgentResolution?: boolean;
  readonly expectedAgentInstanceId?: string;
  readonly capabilityCeiling: LocalAgentCapabilityCeiling;
  readonly canonicalRole?: string;
  readonly trustedBuiltin: boolean;
  /**
   * Bundled coordinator capabilities. Honoured only together with
   * `trustedBuiltin`; absent means an ordinary Agent.
   */
  readonly coordination?: AgentCoordinationConfig;
  readonly surface: LocalAgentExecutionProfile['surface'];
  /** True for warm-cache forked task children that retain parent tool declarations. */
  readonly isForkedTask?: boolean;
  /** Explicitly false disables all agent-scoped Memory operations for this Turn. */
  readonly agentMemoryEnabled?: boolean;
  /** Canonical-first Runtime Memory aliases, valid only when agent Memory is enabled. */
  readonly agentMemoryReadNames?: readonly string[];
  /**
   * Raw Agent selectors; every tool selector is intersected with this Turn's
   * inventory. `skills` lists the Skills preloaded on the Session's first Turn
   * and does not limit Skills.
   */
  readonly configSelection?: Pick<
    LocalAgentConfigurationSelection,
    'tools' | 'disallowedTools' | 'mcpServers' | 'skills' | 'extensionSkills' | 'frozenSelectorVersion'
  >;
  /**
   * Whether `configSelection.tools` also limits MCP and Plugin tools
   * (`isAgentSelectorMcpToolName`). Omitted: decided from `tools`
   * (`resolveToolsAllowlistScope`). Only Task capture sets it, in memory, to
   * the scope of the list the author wrote, because Plugin alias rebinding can
   * drop the `mcp__*` names that decide it.
   */
  readonly toolsAllowlistScope?: LocalAgentToolsAllowlistScope;
}

/**
 * How `tools` treats MCP tools (`isAgentSelectorMcpToolName`). `native`: the
 * list does not limit them. `all`: the list names `mcp__*` tools, so it
 * limits every tool.
 */
type LocalAgentToolsAllowlistScope = 'native' | 'all';

export interface BuildLocalTurnToolCatalogInput {
  readonly sessionId: string;
  /** Log correlation only. */
  readonly turnId?: string;
  /** Log correlation only. */
  readonly agentName?: string;
  readonly sources: LocalTurnRawToolSources;
  readonly llmModel: {
    readonly provider: string;
    readonly id: string;
    readonly contextWindow: number;
  };
  readonly modelCapabilities?: IModelCapabilities;
  readonly agentProfile?: LocalTurnAgentProfileFacts;
  readonly config?: LocalMcpToolSearchConfig;
  /** Resolved `beta` of the owning conversation config (`runCode`, `ptcScripts`, `ptcStore`). */
  readonly beta?: CodemodeBetaFlags;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly emitDiagnostic?: (type: string, payload: Readonly<Record<string, unknown>>) => void;
  /** Structured log sink; PTC Turns record how Tool Search's long tail was made callable. */
  readonly logger?: Pick<PiTurnRunnerLogger, 'info' | 'error'>;
  readonly desktopCapabilities?: AgentHostTurnCapabilityView;
  readonly hostCapabilityRegistry?: HostCapabilityResolver;
  readonly effectivePluginSkills?: readonly {
    readonly pluginName: string;
    readonly name: string;
  }[];
  readonly userText?: string;
  /** See `LocalTurnToolCatalogBuildInput.hostCapabilityNeedsTools`. */
  readonly hostCapabilityNeedsTools?: boolean;
  /** See `LocalTurnToolCatalogBuildInput.computerUseGrantable`. */
  readonly computerUseGrantable?: boolean;
  /** Trusted local top-level provenance and beta state, frozen before assembly. */
  readonly ptcEnabled?: boolean;
  /** Host PTC Worker entry and unavailable-call wording passed to run_code. */
  readonly ptc?: Pick<PtcRunCodeToolOptions, 'workerUrl' | 'unavailableMessage' | 'maxComputeMs'>;
  /** Host blocks appended to the user prompt prefix after the catalog reminders. */
  readonly promptBlocks?: HostPromptBlocks;
  /** Where run_code saves a return value over 64 KiB (Session tool-output artifacts). */
  readonly writePtcReturnArtifact?: PtcReturnArtifactWriter;
  /** Session values PTC programs `store` and `load`; see PtcSessionStore. */
  readonly ptcSessionStore?: PtcSessionStore;
  /** This Turn's workspace; the project-level PTC script directory hangs off it. */
  readonly workspaceDir?: string;
  /** The Session runs in the default workspace, which has no project-level scripts. */
  readonly isDefaultWorkspace?: boolean;
  /** Resolves the PTC script directories and owns the save tool; absent means no script support. */
  readonly ptcScripts?: LocalTurnPtcScriptHost | PtcScriptDirectoryLike;
  /**
   * Exposure-side session tool policy: the exact built-in tool names the
   * Session's ACP policy keeps. `undefined` = legacy mode (no filtering).
   */
  readonly builtinToolAllowlist?: ReadonlySet<string>;
  /**
   * The MCP server names the Session's client supplied (session/new|load
   * `mcpServers`). Under an exact policy only those servers' tools stay
   * reachable. `undefined` = legacy mode (no server filtering).
   */
  readonly builtinToolServers?: ReadonlySet<string>;
  /**
   * LIVE policy check for composite execution paths that outlive the catalog
   * snapshot. The code runner and deferred gateway re-read it immediately
   * before executing each concrete target.
   */
  readonly liveSessionToolPolicy?: (tool: RuntimeTool) => boolean;
  /** This Turn's preparation bound an advisor model (LocalTurnPreparation.advisor). */
  readonly advisorBound?: boolean;
  /**
   * Reminder sources a development prompt override leaves out: `deferred-tool-catalog`
   * drops the deferred-tool catalog and its per-turn hint, `plugin-agents` the roster.
   */
  readonly remindersOff?: readonly string[];
  /** Host metrics sink for the managed tool counters. Absent -> noop. */
  readonly metricsClient?: ManagedTurnMetricsClient;
  /**
   * Which managed Skills this conversation already read. Optional for callers
   * and tests that do not wire a shared store (defaults to an ephemeral store).
   */
  readonly skillReceipts?: ManagedSkillReceiptStore;
  /**
   * The conversation's history as this Turn sees it. A restarted process lost
   * the in-memory receipts while that history still holds every Skill body, so
   * the gate reads the store after the receipts are re-derived from it.
   */
  readonly history?: readonly unknown[];
  /**
   * False: reuse the Session's Tool Search prefix window without starting one or
   * recording a notice to announce; for catalogs that never reach a user message (a
   * standalone compaction's model context).
   * See `ToolSearchWiringInput.commitWindow`.
   */
  readonly commitWindow?: boolean;
  /**
   * Top-level tools the caller adds after this catalog (product memory tools).
   * run_code names them as direct-only, like the catalog's own direct tools.
   */
  readonly appendedDirectToolNames?: readonly string[];
  /** Non-full root Session context mode (`deep`, `core`, or `mini`). */
  readonly rootContextMode?: McodeContextMode;
}

/** The MetricsClient methods Turn assembly reports through. */
interface ManagedTurnMetricsClient {
  counter(name: string, value: number, labels?: Record<string, string>): void;
  histogram(name: string, value: number, labels?: Record<string, string>): void;
}

/** The already-gated inventory shared by Turn assembly and Task capture. */
export interface FilteredLocalTurnCapabilityInventory {
  readonly selector: LocalAgentCapabilitySelector;
  readonly nativeTools: readonly RuntimeTool[];
  readonly mcpEntries: readonly McpToolEntry[];
  readonly threadGoalTools: readonly RuntimeTool[];
  readonly desktopCapabilities?: AgentHostTurnCapabilityView;
  /** Present only when the Agent declares a `tools` allowlist; counts only. */
  readonly selectorSummary?: LocalAgentToolSelectorSummary;
}

/**
 * How the Agent selectors treated MCP tools (`isAgentSelectorMcpToolName`) and
 * Plugin App tools (Plugin tools without an `mcp__` name) this Turn.
 */
interface LocalAgentToolSelectorSummary {
  readonly toolsAllowlistSize: number;
  readonly toolsAllowlistScope: LocalAgentToolsAllowlistScope;
  /** The Task snapshot's `selectorVersion` (`legacy` without one); absent off a snapshot. */
  readonly frozenSelectorVersion?: 2 | 'legacy';
  readonly mcpTotal: number;
  readonly mcpKept: number;
  readonly mcpBlockedByServerSelector: number;
  readonly mcpBlockedByDisallowed: number;
  readonly mcpBlockedByToolsAllowlist: number;
  readonly pluginAppTotal: number;
  readonly pluginAppKept: number;
}

type LocalAgentMcpOutcome =
  | 'mcpKept'
  | 'mcpBlockedByServerSelector'
  | 'mcpBlockedByDisallowed'
  | 'mcpBlockedByToolsAllowlist';

/**
 * Applies only present-turn gates and Agent selectors to ready capability
 * inventories. It intentionally does not create disclosure tools, so a Task
 * capture can freeze the same allowed IDs without owning a second catalog.
 */
export function filterLocalTurnCapabilityInventory(input: {
  readonly sources: LocalTurnRawToolSources;
  readonly modelCapabilities?: IModelCapabilities;
  readonly agentProfile?: LocalTurnAgentProfileFacts;
  readonly desktopCapabilities?: AgentHostTurnCapabilityView;
  readonly hostCapabilityRegistry?: HostCapabilityResolver;
  readonly builtinToolAllowlist?: ReadonlySet<string>;
  readonly builtinToolServers?: ReadonlySet<string>;
  readonly advisorBound?: boolean;
}): FilteredLocalTurnCapabilityInventory {
  const excludedNames = getSuppressedToolNamesForModelCapabilities(input.modelCapabilities);
  const profile = input.agentProfile;
  const selector = createLocalAgentCapabilitySelector(
    profile?.configSelection,
    profile?.toolsAllowlistScope,
  );
  // Stamp trusted MCP server provenance onto shallow copies before any
  // filtering so frozen plugin snapshots are never mutated and every
  // downstream reference check (`selectorSummaryFor`, `runtimeToolBindings`
  // <-> `runtimeTools`, live policy dispatch) sees one consistent tool object.
  const rawMcpEntries = input.sources.mcpEntries.map((entry) =>
    entry.source !== 'builtin-matrix' && entry.serverName
      ? { ...entry, tool: withRuntimeToolMcpServer(entry.tool, entry.serverName) }
      : entry,
  );
  const rawDesktopCapabilities = stampDesktopCapabilitiesMcpProvenance(input.desktopCapabilities);
  const rules = input.sources.catalog;
  const selectorAlias = (tool: RuntimeTool) =>
    input.hostCapabilityRegistry
      ? rules?.selectorAlias?.(tool, {
          surface: profile?.surface ?? 'interactive',
          ...(rawDesktopCapabilities ? { desktopCapabilities: rawDesktopCapabilities } : {}),
        })
      : undefined;
  const keep = (
    tool: RuntimeTool,
    source: RuntimeToolSource,
    options: LocalTurnToolKeepOptions = {},
  ): boolean =>
    isReadyTurnToolAllowed({
      tool,
      source,
      options,
      excludedNames,
      cuRuntimeAvailable: input.sources.cuRuntimeAvailable,
      requiresComputerUseRuntime: rules?.requiresComputerUseRuntime,
      delegationAuthority: rules?.delegationAuthority,
      selector,
      profile,
    });
  const filteredNativeTools = filterCanonicalNativeToolCeiling(
    input.sources.nativeTools.filter((tool) => {
      if (tool.def.name === ADVISOR_TOOL_NAME && input.advisorBound === false) return false;
      if (!sessionPolicyAllows(input.builtinToolAllowlist, tool.def.name)) return false;
      const alias = selectorAlias(tool);
      return keep(tool, 'builtin', alias ? { selectorAlias: alias } : {});
    }),
    profile?.canonicalRole,
    profile?.trustedBuiltin === true,
  );
  // `apply_patch` follows `edit`: omit it whenever `edit` was filtered out unless
  // the agent or session policy explicitly requested `apply_patch`.
  const hasEditTool = filteredNativeTools.some((tool) => tool.def.name === 'edit');
  const explicitApplyPatch =
    selectsToolExplicitly(profile?.configSelection, 'apply_patch') ||
    input.builtinToolAllowlist?.has('apply_patch') === true;
  const nativeTools =
    hasEditTool || explicitApplyPatch
      ? filteredNativeTools
      : filteredNativeTools.filter((tool) => tool.def.name !== 'apply_patch');
  // Selected by name like every tool (`isAgentSelectorMcpToolName`), with no
  // role-specific MCP filter: explore / verifier get MCP tools on the same
  // terms as other Agents. Matrix tools (no `mcp__` prefix) are ordinary tools,
  // still limited by `tools` and the `builtinTools` / `features` ceiling.
  // A session tool policy gates bundled Builtin Matrix tools by catalog name
  // and configured servers by provenance (client-supplied servers only).
  const mcpEntries = rawMcpEntries.filter(
    ({ tool, source, serverName }) =>
      (source === 'builtin-matrix'
        ? sessionPolicyAllows(input.builtinToolAllowlist, tool.def.name)
        : sessionPolicyServerAllows(input.builtinToolServers, serverName)) &&
      keep(tool, source, serverName ? { serverName } : {}),
  );
  const threadGoalTools = resolveThreadGoalTools(
    profile,
    input.sources.threadGoalTools.filter(
      (tool) =>
        sessionPolicyAllows(input.builtinToolAllowlist, tool.def.name) && keep(tool, 'builtin'),
    ),
  );
  const desktopCapabilities =
    rawDesktopCapabilities && input.sources.externalToolsOnly !== true
      ? filterDesktopCapabilities(rawDesktopCapabilities, keep, input.builtinToolServers)
      : undefined;
  return {
    selector,
    nativeTools,
    mcpEntries,
    threadGoalTools,
    ...(desktopCapabilities ? { desktopCapabilities } : {}),
    ...selectorSummaryFor({
      profile,
      selector,
      raw: [...rawMcpEntries, ...desktopToolServers(rawDesktopCapabilities)],
      kept: [...mcpEntries.map(({ tool }) => tool), ...(desktopCapabilities?.runtimeTools ?? [])],
      rawPluginTools: rawDesktopCapabilities?.runtimeTools ?? [],
    }),
  };
}

interface LocalTurnToolKeepOptions {
  /** The MCP server an `mcp__*` tool belongs to, checked against `mcpServers`. */
  readonly serverName?: string;
  readonly selectorAlias?: string;
  /** A Plugin tool; see `LocalAgentCapabilitySelector.allowsTool`. */
  readonly pluginTool?: boolean;
}

interface LocalTurnToolWithServer {
  readonly tool: RuntimeTool;
  readonly serverName?: string;
}

function selectorSummaryFor(input: {
  readonly profile: LocalTurnAgentProfileFacts | undefined;
  readonly selector: LocalAgentCapabilitySelector;
  readonly raw: readonly LocalTurnToolWithServer[];
  readonly kept: readonly RuntimeTool[];
  readonly rawPluginTools: readonly RuntimeTool[];
}): { readonly selectorSummary?: LocalAgentToolSelectorSummary } {
  const allowlist = input.profile?.configSelection?.tools;
  if (allowlist === undefined) return {};
  const kept = new Set(input.kept);
  const mcpTools = input.raw.filter(({ tool }) => isAgentSelectorMcpToolName(tool.def.name));
  const counts: Record<LocalAgentMcpOutcome, number> = {
    mcpKept: 0,
    mcpBlockedByServerSelector: 0,
    mcpBlockedByDisallowed: 0,
    mcpBlockedByToolsAllowlist: 0,
  };
  for (const entry of mcpTools) {
    const outcome = kept.has(entry.tool) ? 'mcpKept' : mcpBlockReason(input.selector, entry);
    if (outcome) counts[outcome] += 1;
  }
  const pluginApps = input.rawPluginTools.filter(
    (tool) => !isAgentSelectorMcpToolName(tool.def.name),
  );
  return {
    selectorSummary: {
      toolsAllowlistSize: new Set(allowlist.map(normalizedSelectorName).filter(Boolean)).size,
      toolsAllowlistScope:
        input.profile?.toolsAllowlistScope ?? resolveToolsAllowlistScope(allowlist),
      ...(input.profile?.configSelection?.frozenSelectorVersion === undefined
        ? {}
        : { frozenSelectorVersion: input.profile.configSelection.frozenSelectorVersion }),
      mcpTotal: mcpTools.length,
      ...counts,
      pluginAppTotal: pluginApps.length,
      pluginAppKept: pluginApps.filter((tool) => kept.has(tool)).length,
    },
  };
}

/** The selector that removed an MCP tool; undefined when a model, ceiling or surface gate did. */
function mcpBlockReason(
  selector: LocalAgentCapabilitySelector,
  { tool, serverName }: LocalTurnToolWithServer,
): LocalAgentMcpOutcome | undefined {
  // `featureOwned` skips only the `tools` allowlist: this is `disallowedTools` alone.
  if (!selector.allowsTool(tool.def.name, undefined, { featureOwned: true }))
    return 'mcpBlockedByDisallowed';
  if (!selector.allowsTool(tool.def.name)) return 'mcpBlockedByToolsAllowlist';
  if (!selector.allowsMcpServer(serverName)) return 'mcpBlockedByServerSelector';
  return undefined;
}

/** Plugin tools with the MCP server only an MCP binding can prove. */
function desktopToolServers(
  capabilities: AgentHostTurnCapabilityView | undefined,
): readonly LocalTurnToolWithServer[] {
  if (!capabilities) return [];
  const bindings = new Map(
    capabilities.runtimeToolBindings.map((binding) => [binding.tool, binding]),
  );
  return capabilities.runtimeTools.map((tool) => {
    const binding = bindings.get(tool);
    return binding?.kind === 'mcp' ? { tool, serverName: binding.source } : { tool };
  });
}

/**
 * V2-owned final catalog policy used by the local AgentRuntime extension.
 * Product domains provide raw tools only; model gates, MCP disclosure and the
 * prompt hint are decided here from the frozen turn/model facts.
 */
/**
 * Re-derives the conversation's receipts from the Turn's own history, so a
 * restarted process opens the gate for the Skills the model still holds. A
 * Turn assembled without history carries nothing to restore.
 *
 * A Turn with no gated tool reads no receipt at all, so it writes none either:
 * a Host whose catalog holds no on-demand namespaced tool — the cloud harness
 * server — shares one process-wide store across every session, and restoring
 * unconditionally grew it for a gate that never runs.
 */
function restoreTurnSkillReceipts(
  input: BuildLocalTurnToolCatalogInput,
  skillReceipts: ManagedSkillReceiptStore,
  nativeTools: readonly RuntimeTool[],
): void {
  if (input.history === undefined) return;
  if (!nativeTools.some(isManagedTool)) return;
  restoreManagedSkillReceiptsFromHistory(skillReceipts, {
    sessionId: input.sessionId,
    messages: input.history,
    ...(input.logger ? { logger: input.logger } : {}),
  });
}

export function buildLocalTurnToolCatalog(
  rawInput: BuildLocalTurnToolCatalogInput,
): LocalTurnToolCatalog {
  const rootContextMode = rawInput.rootContextMode ?? 'full';
  const leanCodingMode =
    rootContextMode === 'mini' || rootContextMode === 'core' || rootContextMode === 'deep';
  const input: BuildLocalTurnToolCatalogInput = leanCodingMode
    ? {
        ...rawInput,
        sources: {
          ...rawInput.sources,
          nativeTools: filterToolsForContextMode(rootContextMode, rawInput.sources.nativeTools),
          mcpEntries: [],
          threadGoalTools: [],
        },
        desktopCapabilities: undefined,
        hostCapabilityRegistry: undefined,
        effectivePluginSkills: [],
        promptBlocks: undefined,
        commitWindow: false,
      }
    : rawInput;
  const options = withoutOverriddenCatalog(
    resolveLocalMcpDisclosureOptions(input.config, input.env),
    input.remindersOff,
  );
  const externalOnly = input.sources.externalToolsOnly === true;
  // Decided before disclosure: it picks the call wording and the deferral threshold
  // (PTC Turns keep `thresholdPct`; non-PTC Turns use `deferBudgetTokens`).
  const ptc =
    !externalOnly &&
    sessionPolicyAllows(input.builtinToolAllowlist, 'run_code') &&
    (rootContextMode === 'mini'
      ? isPtcTurnEnabled(input.ptcEnabled === true)
      : isPtcTurnEnabled(input.ptcEnabled === true) || isRunCodeEnabled(input.beta));
  const skillReceipts = input.skillReceipts ?? createSkillReceiptStore();
  const excludedNames = getSuppressedToolNamesForModelCapabilities(input.modelCapabilities);
  const inventory = filterLocalTurnCapabilityInventory(input);
  logAgentToolSelectorSummary(input, inventory.selectorSummary);
  const shaped = shapeCoordinatorTools(input.agentProfile, inventory, {
    hostMavisSplit: typeof input.sources.catalog?.ptcMavisTools === 'function',
  });
  const { mcpEntries } = shaped;
  const coordinator = isTrustedCoordinator(input.agentProfile);
  const disabledSkillNames = input.sources.disabledBuiltinSkillNames;
  const enabledNativeTools = withoutDisabledSkillTools(
    shaped.nativeTools,
    coordinator,
    disabledSkillNames,
  );
  // Before the gate reads the store, which a restart emptied while the
  // conversation still holds the Skill bodies that justify these receipts.
  restoreTurnSkillReceipts(input, skillReceipts, enabledNativeTools);
  // Gated before disclosure, so run_code's trusted set and the mcp_invoke
  // registry both hold the wrapped objects and no path reaches the raw impl.
  const nativeTools = withManagedSkillTools(
    withoutUnboundAdvisor(enabledNativeTools, input.advisorBound === true),
    managedSkillToolsDeps({ ...input, skillReceipts, coordinator, disabledSkillNames }, ptc),
  );
  const { threadGoalTools } = inventory;
  const model = input.llmModel;
  const tools = [
    ...nativeTools,
    ...mcpEntries.map(({ tool }) => tool),
    ...(externalOnly ? [] : createInlineHostGateway(input)),
    ...threadGoalTools,
  ];

  if (excludedNames.size > 0) {
    input.emitDiagnostic?.('mcp.tools_suppressed_by_model_capability', {
      sessionId: input.sessionId,
      suppressedToolNames: [...excludedNames],
      supportImage: input.modelCapabilities?.support_image === true,
      supportVideo: input.modelCapabilities?.support_video === true,
    });
  }
  const desktopCapabilities = inventory.desktopCapabilities;
  const effectiveOptions: McpDisclosureOptions =
    externalOnly && !options.deferExternalToolsOnly
      ? {
          ...options,
          thresholdPct: Number.POSITIVE_INFINITY,
          deferBudgetTokens: undefined,
        }
      : options;
  const alwaysExposeToolSearch =
    !leanCodingMode &&
    !externalOnly &&
    input.builtinToolAllowlist === undefined &&
    effectiveOptions.enabled &&
    modelInWhitelist(model.provider, model.id, effectiveOptions.modelWhitelist);
  const effectivePluginSkills = (input.effectivePluginSkills ?? []).filter((skill) =>
    inventory.selector.allowsExtensionSkill(skill.pluginName, skill.name),
  );
  const toolSearch = toolSearchTurnWiring(input, effectiveOptions, ptc);
  const merged = mergeAgentHostTurnCapabilities({
    tools,
    mcpEntries,
    model,
    options: effectiveOptions,
    effectivePluginSkills,
    surface: input.agentProfile?.surface ?? 'interactive',
    ...(input.hostCapabilityRegistry && !externalOnly
      ? { hostCapabilityRegistry: input.hostCapabilityRegistry }
      : {}),
    ...(input.userText !== undefined ? { userText: input.userText } : {}),
    hostCapabilityNeedsTools: input.hostCapabilityNeedsTools === true,
    computerUseGrantable: input.computerUseGrantable === true,
    ...(desktopCapabilities ? { capabilities: desktopCapabilities } : {}),
    ...(ptc ? { ptc: true } : {}),
    ...(input.liveSessionToolPolicy ? { allowsDeferredTool: input.liveSessionToolPolicy } : {}),
    ...(!alwaysExposeToolSearch ? { alwaysExposeToolSearch: false } : {}),
    ...pluginAgentRosterField(input.remindersOff),
    disabledSkillNames,
    metricsClient: input.metricsClient,
    ...toolSearch.mergeInput,
  });
  toolSearch.settle(merged, model);
  // When a Plugin declares an App, Attribution wraps bash (App calls go through
  // it); the wrapper runs the same native implementation, so it is the native
  // tool run_code lists and must keep its builtin evidence and data type.
  const trustedNativeTools = merged.attributed
    ? nativeTools.map((tool) => merged.attributed?.get(tool) ?? tool)
    : nativeTools;
  const rules = input.sources.catalog;
  const resolvedPtcScripts = resolvePtcScriptHostInput(input.ptcScripts, input.beta);
  const resolvedPtcSessionStore =
    input.beta === undefined || isPtcStoreEnabled(input.beta) ? input.ptcSessionStore : undefined;
  const catalog = resolvedTurnCatalog(merged.tools, ptc, {
    trustedNativeTools,
    input: {
      ...input,
      ...(resolvedPtcScripts ? { ptcScripts: resolvedPtcScripts } : { ptcScripts: undefined }),
      ...(resolvedPtcSessionStore
        ? { ptcSessionStore: resolvedPtcSessionStore }
        : { ptcSessionStore: undefined }),
    },
    coordinator,
    rules,
    gates: {
      isSaveScriptAllowedByTurn: (candidate) =>
        isToolAllowedInContextMode(rootContextMode, candidate) &&
        sessionPolicyAllows(input.builtinToolAllowlist, candidate.def.name) &&
        isReadyTurnToolAllowed({
          tool: candidate,
          source: 'builtin',
          options: {},
          excludedNames,
          cuRuntimeAvailable: input.sources.cuRuntimeAvailable,
          requiresComputerUseRuntime: rules?.requiresComputerUseRuntime,
          delegationAuthority: rules?.delegationAuthority,
          selector: inventory.selector,
          profile: input.agentProfile,
        }),
    },
  });
  return {
    tools: catalog.tools,
    gatedNativeTools: nativeTools,
    userPromptPrefix: renderUserPromptPrefix(
      [
        merged.reminder,
        catalog.reminder,
        ...hostPromptBlocks(input.promptBlocks, catalog),
        // Tool changes within the prefix window: announced here, appended to history.
        input.commitWindow === false
          ? undefined
          : readToolSearchTurnFacts(merged.tools)?.windowUpdate,
      ]
        .filter(Boolean)
        .join('\n\n'),
      merged.plan,
      effectiveOptions,
      {
        ptc,
        builtinToolNames: deferredBuiltinToolNames(merged.plan),
        ...(merged.plan.deferred && merged.plan.deferredServers?.length
          ? { deferredServers: merged.plan.deferredServers }
          : {}),
      },
    ),
  };
}

function resolvePtcScriptHostInput(
  ptcScripts: LocalTurnPtcScriptHost | PtcScriptDirectoryLike | undefined,
  beta: CodemodeBetaFlags | undefined,
): LocalTurnPtcScriptHost | undefined {
  if (!ptcScripts) return undefined;
  if (beta !== undefined && !isPtcScriptsEnabled(beta)) return undefined;
  if ('createSaveTool' in ptcScripts) return ptcScripts;
  return adaptPtcScriptDirectoryHost({
    ...ptcScripts,
    workspaceDir: ptcScripts.workspaceDir ?? '',
    homeDir: ptcScripts.homeDir ?? '',
  });
}

function hostPromptBlocks(
  promptBlocks: HostPromptBlocks | undefined,
  catalog: Parameters<HostPromptBlocks>[0],
): readonly string[] {
  return promptBlocks?.({ tools: catalog.tools, childTools: catalog.childTools }) ?? [];
}

/**
 * A development prompt override that leaves `deferred-tool-catalog` out sends
 * neither the catalog nor the per-turn hint that replaces it; deferral itself
 * and `tool_search` stay as configured.
 */
function withoutOverriddenCatalog(
  options: McpDisclosureOptions,
  remindersOff: readonly string[] | undefined,
): McpDisclosureOptions {
  if (!remindersOff?.includes('deferred-tool-catalog')) return options;
  return { ...options, catalog: false, systemHint: false };
}

/** A development prompt override that leaves `plugin-agents` out drops the roster. */
function pluginAgentRosterField(remindersOff: readonly string[] | undefined): {
  readonly pluginAgentRoster?: false;
} {
  return remindersOff?.includes('plugin-agents') ? { pluginAgentRoster: false } : {};
}

/** Native tools that load on demand and survived this Turn's capability filters. */
function deferredBuiltinToolNames(
  plan: ReturnType<typeof mergeAgentHostTurnCapabilities>['plan'],
): string[] {
  if (!plan.deferred) return [];
  return [...plan.deferredRegistry.values()]
    .filter((tool) => tool.def.loading === 'on_demand' && tool.source === undefined)
    .map((tool) => tool.def.name);
}

/**
 * Joins the plugin reminder with the MCP tool-search hint when it applies. On
 * a PTC Turn the hint names the run_code call form, because there the hidden
 * tools are run_code children and mcp_invoke does not route them. The hint
 * names this Turn's on-demand built-ins so the model knows they exist.
 *
 * `tool_search` stays registered for a stable tool list, but with an empty
 * index every search misses, so the hint would only invite those wasted calls;
 * the catalog, inserted into every request, announces deferred tools instead of the per-turn hint.
 */
function renderUserPromptPrefix(
  reminder: string | undefined,
  plan: McpDisclosurePlan,
  options: McpDisclosureOptions,
  hintOptions: Parameters<typeof renderMcpToolSearchHintBlock>[0],
): string {
  const hint =
    options.systemHint &&
    plan.deferred &&
    plan.deferredRegistry.size > 0 &&
    (!options.catalog || (plan.deferredServers?.length ?? 0) > 0);
  return [reminder, hint ? renderMcpToolSearchHintBlock(hintOptions) : '']
    .filter(Boolean)
    .join('\n\n');
}

/**
 * One line per catalog build for an Agent with a `tools` allowlist, so a
 * Session can show whether its MCP tools (`isAgentSelectorMcpToolName`)
 * reached the model and which selector removed the rest. Counts only: no tool
 * names or arguments.
 */
function logAgentToolSelectorSummary(
  input: Pick<
    BuildLocalTurnToolCatalogInput,
    'sessionId' | 'turnId' | 'agentName' | 'agentProfile' | 'logger'
  >,
  summary: LocalAgentToolSelectorSummary | undefined,
): void {
  if (!summary) return;
  const profile = input.agentProfile;
  try {
    input.logger?.info?.(
      {
        event: 'agent_tool_selector_summary',
        session_id: input.sessionId,
        ...(input.turnId ? { turn_id: input.turnId } : {}),
        ...(input.agentName ? { agent_name: input.agentName } : {}),
        ...(profile?.canonicalRole ? { canonical_role: profile.canonicalRole } : {}),
        trusted_builtin: profile?.trustedBuiltin === true,
        surface: profile?.surface ?? 'interactive',
        tools_allowlist_size: summary.toolsAllowlistSize,
        tools_allowlist_scope: summary.toolsAllowlistScope,
        ...(summary.frozenSelectorVersion === undefined
          ? {}
          : { frozen_selector_version: summary.frozenSelectorVersion }),
        mcp_total: summary.mcpTotal,
        mcp_kept: summary.mcpKept,
        mcp_blocked_by_server_selector: summary.mcpBlockedByServerSelector,
        mcp_blocked_by_disallowed: summary.mcpBlockedByDisallowed,
        mcp_blocked_by_tools_allowlist: summary.mcpBlockedByToolsAllowlist,
        plugin_app_total: summary.pluginAppTotal,
        plugin_app_kept: summary.pluginAppKept,
      },
      '[local-runtime-v2] agent tool selector summary',
    );
  } catch {
    // Diagnostics must not affect the Turn.
  }
}

function createInlineHostGateway(input: BuildLocalTurnToolCatalogInput): readonly RuntimeTool[] {
  return reservesInlineGateway(input) ? [createMcpInvokeTool(new Map())] : [];
}

/** Preserve Desktop's gateway; CLI and its children add it only for real refs/deferred tools. */
function reservesInlineGateway(
  input: Pick<BuildLocalTurnToolCatalogInput, 'hostCapabilityRegistry' | 'agentProfile'>,
): boolean {
  if (input.hostCapabilityRegistry === undefined) return false;
  // A coordinator lists one tool catalog on Desktop and TUI (Bunny P0 section 6): the
  // CLI keeps its gateway, and an unroutable call answers with mcp_invoke's own error.
  if (isTrustedCoordinator(input.agentProfile)) return true;
  return input.hostCapabilityRegistry.reserveInlineGateway !== false;
}

export interface LocalAgentCapabilitySelector {
  /**
   * `featureOwned`: a builtin Tool its Feature alone gates for this Agent
   * (`web_search` under `features.webSearch` on a trusted builtin role). Its
   * `tools` allowlist cannot name it, so only `disallowedTools` applies here.
   *
   * `pluginTool`: a Plugin (App or MCP) tool. A `native`-scope `tools` list
   * limits neither Plugin tools nor MCP tools (`isAgentSelectorMcpToolName`);
   * an MCP tool's server is checked separately by `allowsMcpServer`.
   */
  allowsTool(
    name: string,
    hostAlias?: string,
    options?: { featureOwned?: boolean; pluginTool?: boolean },
  ): boolean;
  allowsMcpServer(serverName: string | undefined): boolean;
  allowsSkill(name: string): boolean;
  allowsExtensionSkill(pluginName: string, name: string): boolean;
}

function isReadyTurnToolAllowed(input: {
  readonly tool: RuntimeTool;
  readonly source: RuntimeToolSource;
  readonly options: LocalTurnToolKeepOptions;
  readonly excludedNames: ReadonlySet<string>;
  readonly cuRuntimeAvailable: boolean;
  readonly requiresComputerUseRuntime: HostToolCatalogRules['requiresComputerUseRuntime'];
  readonly delegationAuthority: HostToolCatalogRules['delegationAuthority'];
  readonly selector: LocalAgentCapabilitySelector;
  readonly profile: LocalTurnAgentProfileFacts | undefined;
}): boolean {
  if (
    !isAgentAuthorityToolAllowed(
      input.profile,
      input.tool.def.name,
      input.source,
      input.delegationAuthority,
    )
  )
    return false;
  if (input.excludedNames.has(input.tool.def.name)) return false;
  if (!isComputerToolAvailable(input)) return false;
  if (
    !input.selector.allowsTool(input.tool.def.name, input.options.selectorAlias, {
      featureOwned: isAllowlistExempt(input.profile, input.tool.def.name, input.source),
      pluginTool: input.options.pluginTool === true,
    })
  )
    return false;
  if (!isMcpServerAllowed(input.selector, input.tool.def.name, input.options.serverName))
    return false;
  if (!input.profile) return true;
  return isProfileToolAllowed(input.profile, input.tool, input.source);
}

/**
 * Builtin `web_search` (native or Matrix) is owned by `features.webSearch` on a
 * trusted builtin role, whose `agent.md` `tools` can only name native tools.
 * `images_understand` is owned by the model instead: only one that cannot take
 * images keeps it. Custom and Plugin Agents may name either in `tools`, so
 * their allowlist still decides it.
 */
function isFeatureOwnedBuiltinTool(
  profile: LocalTurnAgentProfileFacts | undefined,
  name: string,
  source: RuntimeToolSource,
): boolean {
  return (
    profile?.trustedBuiltin === true &&
    (name === 'web_search' || name === 'images_understand') &&
    (source === 'builtin' || source === 'builtin-matrix')
  );
}

/**
 * The advisor is the user's choice for the conversation: on any surface but a task child, an
 * Agent's `tools` allowlist and its capability tools do not drop it (`disallowedTools` still
 * does). A task child gets it only when its own definition names it.
 */
function isUserSelectedBuiltinTool(
  profile: LocalTurnAgentProfileFacts | undefined,
  name: string,
  source: RuntimeToolSource,
): boolean {
  return (
    name === ADVISOR_TOOL_NAME &&
    source === 'builtin' &&
    (profile?.surface !== 'task-child' || profile?.isForkedTask === true)
  );
}

/**
 * Session-scoped feature tools added to `nativeTools` only when the feature is explicitly enabled
 * for that Session (`--context-stubs` -> `expand_evidence`). Exempt from native `tools` allowlists
 * while still honoring `disallowedTools` and session tool policy.
 */
function isSessionFeatureBuiltinTool(name: string, source: RuntimeToolSource): boolean {
  return name === EXPAND_EVIDENCE_TOOL_NAME && source === 'builtin';
}

/** Tools an Agent's `tools` allowlist cannot name away; only `disallowedTools` applies to them. */
function isAllowlistExempt(
  profile: LocalTurnAgentProfileFacts | undefined,
  name: string,
  source: RuntimeToolSource,
): boolean {
  return (
    isFeatureOwnedBuiltinTool(profile, name, source) ||
    isUserSelectedBuiltinTool(profile, name, source) ||
    isSessionFeatureBuiltinTool(name, source)
  );
}

function isComputerToolAvailable(input: {
  readonly tool: RuntimeTool;
  readonly cuRuntimeAvailable: boolean;
  readonly requiresComputerUseRuntime: HostToolCatalogRules['requiresComputerUseRuntime'];
}): boolean {
  return input.cuRuntimeAvailable || input.requiresComputerUseRuntime?.(input.tool) !== true;
}

/** `mcpServers` applies to MCP tools only; without a server it fails closed. */
function isMcpServerAllowed(
  selector: LocalAgentCapabilitySelector,
  name: string,
  serverName: string | undefined,
): boolean {
  return !isAgentSelectorMcpToolName(name) || selector.allowsMcpServer(serverName);
}

function isProfileToolAllowed(
  profile: LocalTurnAgentProfileFacts,
  tool: RuntimeTool,
  source: RuntimeToolSource,
): boolean {
  const restrictedTaskChild = profile.surface === 'task-child' && profile.isForkedTask !== true;
  if (restrictedTaskChild && TASK_CHILD_BLOCKED_TOOL_NAMES.has(tool.def.name)) {
    return false;
  }
  if (
    restrictedTaskChild &&
    TASK_CHILD_EXPLICIT_TOOL_NAMES.has(tool.def.name) &&
    !selectsToolExplicitly(profile.configSelection, tool.def.name)
  ) {
    return false;
  }
  if (isBuiltinSubagentTaskChild(profile) && MAVIS_CAPABILITY_TOOL_NAMES.includes(tool.def.name))
    return false;
  if (keepsCoordinatorCliTool(profile, tool.def.name)) return true;
  if (isUserSelectedBuiltinTool(profile, tool.def.name, source)) return true;
  if (isSessionFeatureBuiltinTool(tool.def.name, source)) return true;
  return isProfileCapabilityEnabled(profile.capabilityCeiling, tool.def.name, source);
}

/**
 * The one rule for an Agent's `tools`, `disallowedTools` and `mcpServers`,
 * the same for builtin, Custom and Plugin Agents and for every role (README
 * "Desktop Local Agent 定义"). A tool is an MCP tool when its name starts with
 * `mcp__`, whatever its source or Agent role.
 * - `disallowedTools` removes any tool it names.
 * - An MCP tool (user MCP, Plugin MCP, a builtin server with `mcp__` names)
 *   must belong to a server named by `mcpServers` when the Agent has one.
 * - A Plugin App tool (a Plugin tool without an `mcp__` name) is not limited
 *   by `tools`: Plugin tools are outside the native allowlist.
 * - Any other tool (native, Matrix such as `web_search`, thread goal) must be
 *   named by `tools` when the Agent has one.
 * - A `tools` list that names an `mcp__*` tool limits every tool, MCP and
 *   Plugin tools included (`resolveToolsAllowlistScope`).
 * Capability ceilings, the native role ceiling and surface gates apply on top.
 */
export function isAgentSelectorMcpToolName(name: string): boolean {
  return normalizedSelectorName(name).startsWith('mcp__');
}

/**
 * A `tools` list that names no MCP tool is a native list and limits neither
 * MCP tools (`isAgentSelectorMcpToolName`) nor Plugin tools; this is how builtin worker /
 * explore / verifier `agent.md` lists read. A list that names an `mcp__*`
 * tool keeps limiting every tool: its author picked MCP tools one by one
 * (compatible Plugin Agents, Task snapshots that froze concrete MCP names),
 * and dropping that limit would widen what they chose.
 */
export function resolveToolsAllowlistScope(
  tools: readonly string[] | undefined,
): LocalAgentToolsAllowlistScope {
  return tools?.some(isAgentSelectorMcpToolName) ? 'all' : 'native';
}

export function createLocalAgentCapabilitySelector(
  selection: LocalTurnAgentProfileFacts['configSelection'] | undefined,
  toolsAllowlistScope?: LocalAgentToolsAllowlistScope,
): LocalAgentCapabilitySelector {
  const allowedTools = normalizeSelector(selection?.tools);
  const allowlistIsNative =
    (toolsAllowlistScope ?? resolveToolsAllowlistScope(selection?.tools)) === 'native';
  const skipsAllowlist = (
    name: string,
    options?: { featureOwned?: boolean; pluginTool?: boolean },
  ) =>
    options?.featureOwned === true ||
    (allowlistIsNative && (options?.pluginTool === true || isAgentSelectorMcpToolName(name)));
  const blockedTools = normalizeSelector(selection?.disallowedTools) ?? new Set<string>();
  const allowedMcpServers = normalizeSelector(selection?.mcpServers);
  const allowedExtensionSkills = normalizeSelector(selection?.extensionSkills);
  // A namespaced tool runs only after its Skill was read, and `skill` is the one
  // tool that reads one. An Agent whose `tools` allowlist admits a namespaced
  // tool but not `skill` holds tools that answer `SKILL_REQUIRED` for ever, so
  // the allowlist admits `skill` together with them — the same `mavis` alias a
  // namespaced tool itself is admitted by. `disallowedTools` still removes it,
  // and an allowlist that grants no namespaced tool is untouched.
  const grantsNamespacedTool =
    allowedTools !== undefined &&
    BUILTIN_NAMESPACED_TOOL_NAMES.some((toolName) =>
      [toolName, ...(MAVIS_CAPABILITY_TOOL_NAMES.includes(toolName) ? ['mavis'] : [])].some(
        (candidate) => allowedTools.has(normalizedSelectorName(candidate)),
      ),
    );
  return {
    allowsTool(name, hostAlias, options) {
      const names = [
        name,
        ...(name !== 'mavis' && MAVIS_CAPABILITY_TOOL_NAMES.includes(name) ? ['mavis'] : []),
        ...(hostAlias ? [hostAlias] : []),
      ].map(normalizedSelectorName);
      return (
        !names.some((candidate) => blockedTools.has(candidate)) &&
        (skipsAllowlist(name, options) ||
          (name === 'skill' && grantsNamespacedTool) ||
          !allowedTools ||
          names.some((candidate) => allowedTools.has(candidate)))
      );
    },
    allowsMcpServer(serverName) {
      if (!allowedMcpServers) return true;
      return serverName ? allowedMcpServers.has(normalizedSelectorName(serverName)) : false;
    },
    allowsSkill(_name) {
      // `agent.md` `skills` is a preload list, not an exclusion filter.
      return true;
    },
    allowsExtensionSkill(pluginName, name) {
      if (!allowedExtensionSkills) return true;
      const normalizedName = normalizedSelectorName(name);
      return (
        allowedExtensionSkills.has(normalizedName) ||
        allowedExtensionSkills.has(`${normalizedSelectorName(pluginName)}:${normalizedName}`)
      );
    },
  };
}

function normalizeSelector(values: readonly string[] | undefined): ReadonlySet<string> | undefined {
  return values === undefined
    ? undefined
    : new Set(values.map(normalizedSelectorName).filter(Boolean));
}

function normalizedSelectorName(value: string): string {
  return value.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}

function stampDesktopCapabilitiesMcpProvenance(
  capabilities: AgentHostTurnCapabilityView | undefined,
): AgentHostTurnCapabilityView | undefined {
  if (!capabilities) return undefined;
  const stampedByOriginal = new Map<RuntimeTool, RuntimeTool>();
  const runtimeToolBindings = capabilities.runtimeToolBindings.map((binding) => {
    if (binding.kind !== 'mcp') return binding;
    let stamped = stampedByOriginal.get(binding.tool);
    if (!stamped) {
      stamped = withRuntimeToolMcpServer(binding.tool, binding.source);
      stampedByOriginal.set(binding.tool, stamped);
    }
    return { ...binding, tool: stamped };
  });
  if (stampedByOriginal.size === 0) return capabilities;
  return {
    ...capabilities,
    runtimeToolBindings,
    runtimeTools: capabilities.runtimeTools.map((tool) => stampedByOriginal.get(tool) ?? tool),
  };
}

function filterDesktopCapabilities(
  capabilities: AgentHostTurnCapabilityView | undefined,
  keep: (
    tool: RuntimeTool,
    source: RuntimeToolSource,
    options?: LocalTurnToolKeepOptions,
  ) => boolean,
  sessionToolServers?: ReadonlySet<string>,
): AgentHostTurnCapabilityView | undefined {
  if (!capabilities) return undefined;
  // Under a session tool policy the plugin host surface needs provenance an
  // app/native binding cannot give: only bindings of the Session's own MCP
  // servers survive; unbound direct tools are dropped (fail closed).
  const policyAllowsBinding = (
    binding: AgentHostTurnCapabilityView['runtimeToolBindings'][number],
  ): boolean =>
    sessionToolServers === undefined ||
    (binding.kind === 'mcp' && sessionToolServers.has(binding.source));
  // Plugin tools are outside a native `tools` list (`isAgentSelectorMcpToolName`):
  // App tools follow `disallowedTools` only, and `mcp__*` tools follow
  // `mcpServers` like every MCP tool, whose server only an MCP binding can prove.
  const bindings = capabilities.runtimeToolBindings
    .filter(policyAllowsBinding)
    .filter((binding) =>
      keep(binding.tool, 'configured', {
        pluginTool: true,
        ...(binding.kind === 'mcp' ? { serverName: binding.source } : {}),
      }),
    );
  const allowedBindingTools = new Set(bindings.map((binding) => binding.tool));
  const allBindingTools = new Set(capabilities.runtimeToolBindings.map((binding) => binding.tool));
  return {
    ...capabilities,
    runtimeToolBindings: bindings,
    runtimeTools: capabilities.runtimeTools.filter((tool) => {
      if (allBindingTools.has(tool)) return allowedBindingTools.has(tool);
      if (sessionToolServers !== undefined) return false;
      // Older/third-party capability providers can expose a direct RuntimeTool
      // without an owner binding. Keep that existing inventory under normal
      // gates. Without server provenance, an `mcp__*` tool cannot be proven to
      // belong to an allowed server, so a declared `mcpServers` fails it closed
      // (`isMcpServerAllowed`).
      return keep(tool, 'configured', { pluginTool: true });
    }),
  };
}

/** A session policy keeps only the names it holds; `undefined` = legacy mode keeps all. */
function sessionPolicyAllows(
  allowlist: ReadonlySet<string> | undefined,
  name: string,
): boolean {
  return allowlist === undefined || allowlist.has(name);
}

/**
 * A session policy keeps only the servers its client supplied — an entry
 * without a server name has no provenance and is dropped (fail closed).
 * `undefined` = legacy mode keeps every server.
 */
function sessionPolicyServerAllows(
  servers: ReadonlySet<string> | undefined,
  serverName: string | undefined,
): boolean {
  if (servers === undefined) return true;
  return serverName !== undefined && servers.has(serverName);
}

/**
 * SessionSend is a sub-command of the composite `mavis` Tool, so it cannot be
 * removed from the catalog on its own. A builtin SubAgent running as a task
 * child therefore loses the whole `mavis` Tool. The Agent profile resolver
 * already forces `features.mavis` off for this surface; repeating the rule on
 * the final catalog keeps it fail closed if raw sources or assembly order ever
 * change. Custom Agents and direct/root builtin Sessions are untouched.
 */
function isBuiltinSubagentTaskChild(profile: LocalTurnAgentProfileFacts): boolean {
  return (
    profile.surface === 'task-child' &&
    profile.isForkedTask !== true &&
    isCanonicalBuiltinTurn(profile.canonicalRole, profile.trustedBuiltin)
  );
}

/** Thread goal tools are withheld from task children and canonical builtin turns. */
function resolveThreadGoalTools(
  profile: LocalTurnAgentProfileFacts | undefined,
  threadGoalTools: readonly RuntimeTool[],
): readonly RuntimeTool[] {
  if (profile?.surface === 'task-child' && profile?.isForkedTask !== true) return [];
  if (isCanonicalBuiltinTurn(profile?.canonicalRole, profile?.trustedBuiltin)) return [];
  return threadGoalTools;
}

const TASK_CHILD_BLOCKED_TOOL_NAMES = new Set([...DELEGATION_TOOL_NAMES, 'todowrite', 'ask_user']);
/**
 * A task child gets these only when its own Agent definition names them in `tools`; an Agent
 * without a `tools` list does not. The other capability gates still apply on top.
 */
const TASK_CHILD_EXPLICIT_TOOL_NAMES = new Set<string>([ADVISOR_TOOL_NAME]);
const BUILTIN_NATIVE_TOOL_NAMES = new Set<string>(AGENT_BUILTIN_TOOL_IDS);
const BUILTIN_MCP_TOOL_NAMES = new Set<string>(AGENT_BUILTIN_MCP_TOOL_IDS);

function selectsToolExplicitly(
  selection: LocalTurnAgentProfileFacts['configSelection'],
  name: string,
): boolean {
  const target = normalizedSelectorName(name);
  return selection?.tools?.some((entry) => normalizedSelectorName(entry) === target) === true;
}

function withoutDisabledSkillTools(
  tools: readonly RuntimeTool[],
  coordinator: boolean,
  disabledSkillNames: readonly string[] | undefined,
): readonly RuntimeTool[] {
  if (!disabledSkillNames?.length) return tools;
  return tools.filter(
    (tool) =>
      !isNamespacedOnDemandToolDisabledBySkills(tool.def, {
        coordinator,
        disabledSkillNames,
      }),
  );
}

/**
 * The advisor tool is in the raw inventory of every Turn so Task capture can freeze it, but a
 * Turn offers it only when its preparation bound an advisor model.
 */
function withoutUnboundAdvisor(
  tools: readonly RuntimeTool[],
  advisorBound: boolean,
): readonly RuntimeTool[] {
  if (advisorBound) return tools;
  return tools.filter((tool) => tool.def.name !== ADVISOR_TOOL_NAME);
}

/**
 * Whether a builtin native tool with this name passes the same Agent and surface gates
 * `filterLocalTurnCapabilityInventory` applies to the Turn's inventory. Preparation uses it to
 * decide, before assembly, whether this Turn will offer the tool.
 */
export function isLocalTurnBuiltinToolAllowed(
  name: string,
  agentProfile: LocalTurnAgentProfileFacts | undefined,
): boolean {
  const probe: RuntimeTool = {
    // Only the name and source are gated; the probe never reaches a model or runs.
    def: { name, description: '', schema: {} as RuntimeTool['def']['schema'] },
    impl: {
      execute: () => Promise.reject(new Error('Capability probe tools are never executed.')),
    },
    source: 'builtin',
  };
  return (
    filterLocalTurnCapabilityInventory({
      sources: {
        nativeTools: [probe],
        mcpEntries: [],
        threadGoalTools: [],
        cuRuntimeAvailable: false,
      },
      ...(agentProfile ? { agentProfile } : {}),
    }).nativeTools.length > 0
  );
}

function isProfileCapabilityEnabled(
  ceiling: LocalAgentCapabilityCeiling,
  toolName: string,
  source: RuntimeToolSource,
): boolean {
  if (!isFeatureEnabled(ceiling, toolName)) return false;
  if (source === 'builtin' && ceiling.tools && BUILTIN_NATIVE_TOOL_NAMES.has(toolName)) {
    return ceiling.tools.includes(toolName as (typeof ceiling.tools)[number]);
  }
  // `images_understand` also exists natively, under the same `builtinTools` switch.
  if (
    (source === 'builtin-matrix' || source === 'builtin') &&
    ceiling.builtinTools &&
    BUILTIN_MCP_TOOL_NAMES.has(toolName)
  ) {
    return ceiling.builtinTools.includes(toolName as (typeof ceiling.builtinTools)[number]);
  }
  return true;
}

function isFeatureEnabled(ceiling: LocalAgentCapabilityCeiling, toolName: string): boolean {
  if (MAVIS_CAPABILITY_TOOL_NAMES.includes(toolName)) return ceiling.features.mavis;
  if (DELEGATION_TOOL_NAMES.has(toolName)) return ceiling.features.delegation;
  if (toolName === 'web_search') return ceiling.features.webSearch;
  return true;
}

export function resolveLocalMcpDisclosureOptions(
  raw: LocalMcpToolSearchConfig | undefined,
  env: Readonly<Record<string, string | undefined>> = {},
): McpDisclosureOptions {
  const base = resolveMcpDisclosureOptions(raw, env);
  const serverDisclosure =
    raw?.servers && Object.keys(raw.servers).length > 0 ? { ...raw.servers } : undefined;
  const perServerMaxInlineTools =
    parseFiniteNumber(
      env.NCODE_MCP_TOOL_SEARCH_PER_SERVER_MAX_INLINE ??
        env.MAVIS_MCP_TOOL_SEARCH_PER_SERVER_MAX_INLINE,
    ) ??
    raw?.perServerMaxInlineTools ??
    DEFAULT_PER_SERVER_MAX_INLINE_TOOLS;
  const deferExternalToolsOnly =
    parseBooleanFlag(
      env.NCODE_MCP_TOOL_SEARCH_DEFER_EXTERNAL_TOOLS_ONLY ??
        env.NCODE_DEFER_MCP ??
        env.MAVIS_MCP_TOOL_SEARCH_DEFER_EXTERNAL_TOOLS_ONLY ??
        env.MCODE_DEFER_MCP,
    ) ??
    raw?.deferExternalToolsOnly ??
    false;
  return {
    ...base,
    perServerMaxInlineTools,
    deferExternalToolsOnly,
    ...(serverDisclosure ? { serverDisclosure } : {}),
  };
}

function parseBooleanFlag(value: string | undefined): boolean | undefined {
  const normalized = value?.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return undefined;
}

function parseFiniteNumber(value: string | undefined): number | undefined {
  if (!value?.trim()) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
