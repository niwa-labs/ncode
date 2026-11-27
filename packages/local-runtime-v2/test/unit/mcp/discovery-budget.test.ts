import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MCP_DISCOVERY_BUDGET_MS,
  MCP_REMOTE_DISCOVERY_TIMEOUT_ENV,
  MCP_STDIO_DISCOVERY_TIMEOUT_ENV,
  readDiscoveryBudgetMs,
  resolveTurnDiscoveryTimeoutMs,
} from '../../../src/service/mcp/runtime/discovery-budget.js';

const NAME = MCP_STDIO_DISCOVERY_TIMEOUT_ENV;

describe('readDiscoveryBudgetMs', () => {
  it('defaults to thirty seconds when the variable is unset', () => {
    expect(DEFAULT_MCP_DISCOVERY_BUDGET_MS).toBe(30_000);
    expect(readDiscoveryBudgetMs(NAME, {})).toBe(30_000);
  });

  it('accepts a positive whole number of milliseconds, trimmed', () => {
    expect(readDiscoveryBudgetMs(NAME, { [NAME]: '45000' })).toBe(45_000);
    expect(readDiscoveryBudgetMs(NAME, { [NAME]: ' 1500 ' })).toBe(1_500);
    expect(readDiscoveryBudgetMs(NAME, { [NAME]: '2147483647' })).toBe(2_147_483_647);
  });

  it.each(['', '  ', '0', '-5', '1.5', '1e3', '0x10', 'soon', '2147483648', '99999999999999999999'])(
    'falls back for %j so the budget cannot be switched off',
    (value) => {
      expect(readDiscoveryBudgetMs(NAME, { [NAME]: value })).toBe(30_000);
    },
  );
});

describe('resolveTurnDiscoveryTimeoutMs', () => {
  const server = 120_000;

  it('uses thirty seconds for stdio and for remote servers', () => {
    expect(
      resolveTurnDiscoveryTimeoutMs({ transportType: 'stdio', serverTimeoutMs: server, env: {} }),
    ).toBe(30_000);
    expect(
      resolveTurnDiscoveryTimeoutMs({ transportType: 'http', serverTimeoutMs: server, env: {} }),
    ).toBe(30_000);
    expect(
      resolveTurnDiscoveryTimeoutMs({ transportType: 'sse', serverTimeoutMs: server, env: {} }),
    ).toBe(30_000);
  });

  it('reads one variable per transport kind', () => {
    const env = { [MCP_STDIO_DISCOVERY_TIMEOUT_ENV]: '5000', [MCP_REMOTE_DISCOVERY_TIMEOUT_ENV]: '9000' };
    expect(resolveTurnDiscoveryTimeoutMs({ transportType: 'stdio', serverTimeoutMs: server, env })).toBe(5_000);
    expect(resolveTurnDiscoveryTimeoutMs({ transportType: 'http', serverTimeoutMs: server, env })).toBe(9_000);
  });

  it('never exceeds the server timeout', () => {
    const env = { [MCP_STDIO_DISCOVERY_TIMEOUT_ENV]: '600000' };
    expect(resolveTurnDiscoveryTimeoutMs({ transportType: 'stdio', serverTimeoutMs: 8_000, env })).toBe(8_000);
    expect(resolveTurnDiscoveryTimeoutMs({ transportType: 'http', serverTimeoutMs: 8_000, env: {} })).toBe(8_000);
  });

  it('lets programmatic options win over the environment', () => {
    const env = { [MCP_STDIO_DISCOVERY_TIMEOUT_ENV]: '5000', [MCP_REMOTE_DISCOVERY_TIMEOUT_ENV]: '9000' };
    expect(
      resolveTurnDiscoveryTimeoutMs({
        transportType: 'stdio',
        serverTimeoutMs: server,
        turnStdioDiscoveryTimeoutMs: 1_000,
        turnDiscoveryTimeoutMs: 2_000,
        env,
      }),
    ).toBe(1_000);
    // Without a stdio-specific option, stdio falls back to the general one.
    expect(
      resolveTurnDiscoveryTimeoutMs({
        transportType: 'stdio',
        serverTimeoutMs: server,
        turnDiscoveryTimeoutMs: 2_000,
        env,
      }),
    ).toBe(2_000);
    expect(
      resolveTurnDiscoveryTimeoutMs({
        transportType: 'http',
        serverTimeoutMs: server,
        turnDiscoveryTimeoutMs: 2_000,
        turnStdioDiscoveryTimeoutMs: 1_000,
        env,
      }),
    ).toBe(2_000);
  });
});
