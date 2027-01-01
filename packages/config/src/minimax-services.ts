/**
 * Whether a Turn may use MiniMax services besides its model.
 *
 * The one rule: a Turn whose model MiniMax serves uses them as before; a Turn on any other model
 * uses them only after the user opted in. Every tool, prompt section, permission check and review
 * backed by a MiniMax server reads the decision made here.
 */

import type { ResolvedAgentCapabilities } from './agent-capabilities.js';
import { MANAGED_MINIMAX_PROVIDER_ID, MINIMAX_API_PROVIDER_ID } from './model-availability.js';
import {
  resolveDisabledToolGroups,
  TOOL_GROUP_IDS,
  type ToolGroupId,
  type ToolGroupsConfig,
} from './tool-groups.js';

/** Opt-in for custom models; overrides `minimaxServices.enabled` in config.yaml. */
export const NCODE_MINIMAX_SERVICES_ENV = 'NCODE_MINIMAX_SERVICES';

export interface MinimaxServicesConfig {
  /** Absent: the user never chose, so only MiniMax models use the services. */
  enabled?: boolean;
}

/** What one Turn may reach on MiniMax servers, and the tool groups the user switched off. */
export interface MinimaxServicesAccess {
  /** Services of the signed-in account: permission check, reviews, site publishing, mcode-tools. */
  readonly account: boolean;
  /** Matrix tools: web search and media understanding. */
  readonly matrix: boolean;
  /** Absent when every group is on. */
  readonly disabledGroups?: readonly ToolGroupId[];
}

interface MinimaxServicesChoices {
  readonly minimaxServices?: MinimaxServicesConfig;
  readonly toolGroups?: ToolGroupsConfig;
}

export interface MinimaxServicesInput {
  /** Provider of the model the Turn calls. */
  readonly providerId: string | undefined;
  readonly config: MinimaxServicesChoices;
  /** Session of the Turn; its launch choice and its parent's come before the environment. */
  readonly sessionId?: string;
  /** The user configured a Matrix endpoint of their own with its own token. */
  readonly ownMatrixEndpoint?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const ON = new Set(['1', 'true', 'yes', 'on']);
const OFF = new Set(['0', 'false', 'no', 'off']);

export function resolveMinimaxServicesAccess(input: MinimaxServicesInput): MinimaxServicesAccess {
  const account = isMinimaxProviderId(input.providerId) || customModelOptIn(input).enabled;
  const disabledGroups = resolveDisabledToolGroups(input.config.toolGroups);
  return {
    account,
    matrix: account || input.ownMatrixEndpoint === true,
    ...(disabledGroups.length > 0 ? { disabledGroups } : {}),
  };
}

/** The choice for custom models and where it comes from; the first source that has one wins. */
function customModelOptIn(input: Omit<MinimaxServicesInput, 'providerId'>): {
  readonly enabled: boolean;
  readonly source: ToolSettings['minimaxServices']['source'];
} {
  const session = readSessionOverride(input.sessionId);
  if (session !== undefined) return { enabled: session, source: 'session' };
  const environment = optInFromEnv(input.env ?? process.env);
  if (environment !== undefined) return { enabled: environment, source: 'environment' };
  return { enabled: input.config.minimaxServices?.enabled === true, source: 'config' };
}

/** What the `/tools` menu shows. */
export interface ToolSettings {
  readonly minimaxServices: {
    /** In effect for a custom model in the given Session. */
    readonly enabled: boolean;
    /** What config.yaml says. */
    readonly saved: boolean;
    readonly source: 'session' | 'environment' | 'config';
  };
  readonly groups: Readonly<Record<ToolGroupId, boolean>>;
}

export type ToolSettingId = 'minimaxServices' | ToolGroupId;

export function toolSettingConfigField(id: ToolSettingId): string {
  return id === 'minimaxServices' ? 'minimaxServices.enabled' : `toolGroups.${id}`;
}

/** The boolean config.yaml fields the `/tools` menu writes, one at a time. */
export const TOOL_SETTING_CONFIG_FIELDS: readonly string[] = (
  ['minimaxServices', ...TOOL_GROUP_IDS] as const
).map(toolSettingConfigField);

export function readToolSettings(
  config: MinimaxServicesChoices,
  sessionId?: string,
  env?: MinimaxServicesInput['env'],
): ToolSettings {
  const disabled = new Set(resolveDisabledToolGroups(config.toolGroups));
  return {
    minimaxServices: {
      ...customModelOptIn({ config, sessionId, env }),
      saved: config.minimaxServices?.enabled === true,
    },
    groups: Object.fromEntries(
      TOOL_GROUP_IDS.map((id) => [id, !disabled.has(id)]),
    ) as Record<ToolGroupId, boolean>,
  };
}

/** Launch choices of Sessions, for this process only. `null`: the client opened it without one. */
const sessionOverrides = new Map<string, boolean | null>();
const parentSessions = new Map<string, string>();

/**
 * A client states its choice for a Session it sends to. Kept in memory: a one-time flag must not
 * stay on when the Session is resumed without it.
 */
export function setSessionMinimaxServicesOverride(
  sessionId: string,
  enabled: boolean | undefined,
): void {
  sessionOverrides.set(sessionId, enabled ?? null);
}

/** A sub-agent's Session follows the choice made for the Session that started it. */
export function linkSessionMinimaxServices(
  sessionId: string,
  parentSessionId: string | null | undefined,
): void {
  if (parentSessionId && parentSessionId !== sessionId) {
    parentSessions.set(sessionId, parentSessionId);
  }
}

function readSessionOverride(sessionId: string | undefined): boolean | undefined {
  const visited = new Set<string>();
  for (
    let current = sessionId;
    current !== undefined && !visited.has(current);
    current = parentSessions.get(current)
  ) {
    visited.add(current);
    const override = sessionOverrides.get(current);
    if (override !== undefined) return override ?? undefined;
  }
  return undefined;
}

/** Forgets a deleted Session. */
export function releaseSessionMinimaxServices(sessionId: string): void {
  sessionOverrides.delete(sessionId);
  parentSessions.delete(sessionId);
}

export function isMinimaxProviderId(providerId: string | undefined): boolean {
  return providerId === MANAGED_MINIMAX_PROVIDER_ID || providerId === MINIMAX_API_PROVIDER_ID;
}

/** Any other value is no choice, so a typo leaves the config key in charge. */
function optInFromEnv(env: Readonly<Record<string, string | undefined>>): boolean | undefined {
  const value = env[NCODE_MINIMAX_SERVICES_ENV]?.trim().toLowerCase();
  if (value && ON.has(value)) return true;
  if (value && OFF.has(value)) return false;
  return undefined;
}

/**
 * Agent capabilities without what the Turn may not reach. Full access returns the same object, so
 * a Turn on a MiniMax model is built exactly as before.
 */
export function withMinimaxServicesAccess(
  capabilities: ResolvedAgentCapabilities,
  access: MinimaxServicesAccess,
): ResolvedAgentCapabilities {
  if (!isRestrictedAccess(access)) return capabilities;
  return {
    ...capabilities,
    ...(access.matrix && isToolGroupOn(access, 'media') ? {} : { builtinTools: [] }),
    features: {
      ...capabilities.features,
      webSearch:
        capabilities.features.webSearch && access.matrix && isToolGroupOn(access, 'webSearch'),
      delegation: capabilities.features.delegation && isToolGroupOn(access, 'subagents'),
    },
    minimaxServices: access,
  };
}

/** Whether anything is off limits or switched off for the Turn. */
export function isRestrictedAccess(access: MinimaxServicesAccess): boolean {
  return !access.account || !access.matrix || (access.disabledGroups?.length ?? 0) > 0;
}

export function isToolGroupOn(
  access: MinimaxServicesAccess | undefined,
  group: ToolGroupId,
): boolean {
  return access?.disabledGroups?.includes(group) !== true;
}

/** Site publishing, plugin connectors and mcode-tools: the account services that are tools. */
export function mayUseAccountTools(access: MinimaxServicesAccess | undefined): boolean {
  return access?.account !== false && isToolGroupOn(access, 'cloudTools');
}

const ACCOUNT_SKILLS = new Set(['mcode-tools-master', 'deploy-website', 'edit-deployed-website']);

/** Whether a builtin Skill only describes services and tools this Turn may use. */
export function isSkillWithinMinimaxServices(
  skillName: string,
  access: MinimaxServicesAccess | undefined,
): boolean {
  if (ACCOUNT_SKILLS.has(skillName)) return mayUseAccountTools(access);
  return skillName !== 'x-link-reader' || isToolGroupOn(access, 'webFetch');
}

const sessionAccess = new Map<string, MinimaxServicesAccess>();
/** Account access of a coordinator's own Sessions and the tasks it assigned. */
const coordinatedAccess = new Map<string, boolean>();

/**
 * Records the access of the Turn a Session is starting. Bash processes, permission checks and
 * reviews know their Session but not its Turn, and a Session runs one Turn at a time.
 */
export function recordSessionMinimaxServices(
  sessionId: string,
  access: MinimaxServicesAccess,
  coordinated = false,
): void {
  sessionAccess.set(sessionId, access);
  if (coordinated) coordinatedAccess.set(sessionId, access.account);
}

/** Access of the Session's current Turn, or `undefined` before its first Turn in this process. */
export function readSessionMinimaxServices(
  sessionId: string | undefined,
): MinimaxServicesAccess | undefined {
  return sessionId === undefined ? undefined : sessionAccess.get(sessionId);
}

interface DefaultModelConfig extends MinimaxServicesChoices {
  readonly defaultModel?: string;
}

/** Access outside any known Turn: the default model decides, which is MiniMax's when unset. */
export function resolveDefaultMinimaxServicesAccess(
  config: DefaultModelConfig,
  sessionId?: string,
): MinimaxServicesAccess {
  const providerId = config.defaultModel?.split('/', 1)[0]?.trim() || MANAGED_MINIMAX_PROVIDER_ID;
  return resolveMinimaxServicesAccess({ providerId, config, sessionId });
}

/**
 * Whether a coordinator's records may be reviewed or summarized by MiniMax. They mix text from its
 * own conversation and from its tasks, so one Session without access keeps all of them local.
 */
export function coordinatorMayUseMinimaxAccount(config: DefaultModelConfig): boolean {
  if (coordinatedAccess.size === 0) return resolveDefaultMinimaxServicesAccess(config).account;
  return [...coordinatedAccess.values()].every(Boolean);
}
