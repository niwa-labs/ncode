/**
 * The time one MCP server gets to connect and list its tools while a Turn is
 * being assembled. A server that misses it contributes no tools for that Turn
 * and is tried again on the next one.
 */

export const DEFAULT_MCP_DISCOVERY_BUDGET_MS = 30_000;
export const MCP_STDIO_DISCOVERY_TIMEOUT_ENV = 'MCODE_MCP_STDIO_DISCOVERY_TIMEOUT_MS';
export const MCP_REMOTE_DISCOVERY_TIMEOUT_ENV = 'MCODE_MCP_REMOTE_DISCOVERY_TIMEOUT_MS';

/** Largest delay a timer accepts. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * A positive whole number of milliseconds up to the timer limit, or the
 * default. Anything else (unset, empty, zero, negative, fractional, text,
 * too large) falls back, so a typo can never switch the budget off.
 */
export function readDiscoveryBudgetMs(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[name]?.trim() ?? '';
  const value = Number(raw);
  return /^\d+$/.test(raw) && Number.isSafeInteger(value) && value > 0 && value <= MAX_TIMER_MS
    ? value
    : DEFAULT_MCP_DISCOVERY_BUDGET_MS;
}

export interface DiscoveryBudgetOptions {
  readonly transportType: string;
  /** The server's own timeout; the budget never exceeds it. */
  readonly serverTimeoutMs: number;
  /** Programmatic overrides win over the environment. */
  readonly turnDiscoveryTimeoutMs?: number;
  readonly turnStdioDiscoveryTimeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export function resolveTurnDiscoveryTimeoutMs(options: DiscoveryBudgetOptions): number {
  const budget =
    options.transportType === 'stdio'
      ? (options.turnStdioDiscoveryTimeoutMs ??
        options.turnDiscoveryTimeoutMs ??
        readDiscoveryBudgetMs(MCP_STDIO_DISCOVERY_TIMEOUT_ENV, options.env))
      : (options.turnDiscoveryTimeoutMs ??
        readDiscoveryBudgetMs(MCP_REMOTE_DISCOVERY_TIMEOUT_ENV, options.env));
  return Math.min(options.serverTimeoutMs, budget);
}
