/**
 * Whether a Turn may use MiniMax services besides its model.
 *
 * The one rule: a Turn whose model MiniMax serves uses them as before; a Turn on any other model
 * uses them only after the user opted in. Every tool, prompt section, permission check and review
 * backed by a MiniMax server reads the decision made here.
 */

import type { ResolvedAgentCapabilities } from './agent-capabilities.js';
import { MANAGED_MINIMAX_PROVIDER_ID, MINIMAX_API_PROVIDER_ID } from './model-availability.js';

/** Opt-in for custom models; overrides `minimaxServices.enabled` in config.yaml. */
export const NCODE_MINIMAX_SERVICES_ENV = 'NCODE_MINIMAX_SERVICES';

export interface MinimaxServicesConfig {
  /** Absent: the user never chose, so only MiniMax models use the services. */
  enabled?: boolean;
}

/** What one Turn may reach on MiniMax servers. */
export interface MinimaxServicesAccess {
  /** Services of the signed-in account: permission check, reviews, site publishing, mcode-tools. */
  readonly account: boolean;
  /** Matrix tools: web search and media understanding. */
  readonly matrix: boolean;
}

export interface MinimaxServicesInput {
  /** Provider of the model the Turn calls. */
  readonly providerId: string | undefined;
  readonly config: { readonly minimaxServices?: MinimaxServicesConfig };
  /** The user configured a Matrix endpoint of their own with its own token. */
  readonly ownMatrixEndpoint?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const ON = new Set(['1', 'true', 'yes', 'on']);
const OFF = new Set(['0', 'false', 'no', 'off']);

export function resolveMinimaxServicesAccess(input: MinimaxServicesInput): MinimaxServicesAccess {
  const account =
    isMinimaxProviderId(input.providerId) ||
    (optInFromEnv(input.env ?? process.env) ?? input.config.minimaxServices?.enabled === true);
  return { account, matrix: account || input.ownMatrixEndpoint === true };
}

function isMinimaxProviderId(providerId: string | undefined): boolean {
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
  if (access.account && access.matrix) return capabilities;
  return {
    ...capabilities,
    ...(access.matrix ? {} : { builtinTools: [] }),
    features: {
      ...capabilities.features,
      webSearch: capabilities.features.webSearch && access.matrix,
    },
    minimaxServices: access,
  };
}

const ACCOUNT_SKILLS = new Set(['mcode-tools-master', 'deploy-website', 'edit-deployed-website']);

/** Whether a builtin Skill only describes services this Turn may use. */
export function isSkillWithinMinimaxServices(
  skillName: string,
  access: MinimaxServicesAccess | undefined,
): boolean {
  return access?.account !== false || !ACCOUNT_SKILLS.has(skillName);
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

interface DefaultModelConfig {
  readonly defaultModel?: string;
  readonly minimaxServices?: MinimaxServicesConfig;
}

/** Access outside any known Turn: the default model decides, which is MiniMax's when unset. */
export function resolveDefaultMinimaxServicesAccess(
  config: DefaultModelConfig,
): MinimaxServicesAccess {
  const providerId = config.defaultModel?.split('/', 1)[0]?.trim() || MANAGED_MINIMAX_PROVIDER_ID;
  return resolveMinimaxServicesAccess({ providerId, config });
}

/**
 * Whether a coordinator's records may be reviewed or summarized by MiniMax. They mix text from its
 * own conversation and from its tasks, so one Session without access keeps all of them local.
 */
export function coordinatorMayUseMinimaxAccount(config: DefaultModelConfig): boolean {
  if (coordinatedAccess.size === 0) return resolveDefaultMinimaxServicesAccess(config).account;
  return [...coordinatedAccess.values()].every(Boolean);
}
