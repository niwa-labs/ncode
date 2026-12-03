/**
 * Stdio MCP transport for Mavis runtimes — pi-mcp `StdioTransport` engine.
 *
 * W08 PORT-PI-1.3: the old `@modelcontextprotocol/sdk` StdioClientTransport
 * wrapper is ABSORBED by `@earendil-works/pi-mcp`. Mcode behaviors preserved
 * through this facade (the factory owns them, the pool stays transport-
 * agnostic):
 *
 *   * `cwd: homedir()` — never inherit launchd / Electron / systemd CWD (which
 *     can be `/`), so MCP children that write workspace-relative dirs
 *     (such as Playwright's `.playwright-mcp/`) don't ENOENT against `/`.
 *   * `stderr: 'pipe'` — pi buffers child stderr itself (`onStderr` /
 *     `.stderr`); the pool's line-buffered observers are fed from here.
 *   * `env` constructed as `{ ...process.env, ...config.env, ...injected.env }`
 *     (names compared case-insensitively on Windows, see `buildProcessEnv`)
 *     — injected env wins so host-provided identity or policy data can
 *     override any stale value baked into config or leaking from the parent
 *     process env. (pi `inheritEnv` stays at its default `true`; the merged
 *     map is passed explicitly so precedence is visible in one place.)
 *   * pi transport adds process-group kill for wrapper children (npx/uvx) and
 *     an exit hook — strictly stronger cleanup than the old SDK transport.
 */
import { homedir } from 'node:os';
import { StdioTransport } from '@earendil-works/pi-mcp';
import type { StdioTransportConfig } from '../types.js';

export interface McpStdioTransportOptions {
  env?: Record<string, string>;
  /** Raw stderr chunks from the child (pi transport callback). */
  onStderrChunk?: (chunk: string) => void;
}

export function createStdioTransport(
  config: StdioTransportConfig,
  options?: McpStdioTransportOptions,
): StdioTransport {
  return new StdioTransport({
    command: config.command,
    args: config.args,
    cwd: config.cwd ?? homedir(),
    env: buildProcessEnv(config.env, options?.env),
    stderr: 'pipe',
    ...(options?.onStderrChunk ? { onStderr: options.onStderrChunk } : {}),
  });
}

/**
 * Environment of a stdio MCP child: `base` (the Host process env), then the server's config env,
 * then the injected env; later layers win. Windows names are case-insensitive, so there a layer's
 * `PATH` replaces the Host's `Path` instead of sitting next to it.
 */
export function buildProcessEnv(
  configEnv?: Readonly<Record<string, string>>,
  injectedEnv?: Readonly<Record<string, string>>,
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  let env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value === 'string') env[key] = value;
  }
  for (const layer of [configEnv, injectedEnv]) {
    if (layer) env = overlayEnv(env, layer, platform);
  }
  return env;
}

function overlayEnv(
  base: Record<string, string>,
  overrides: Readonly<Record<string, string>>,
  platform: NodeJS.Platform,
): Record<string, string> {
  if (platform !== 'win32') return { ...base, ...overrides };
  const replaced = new Set(Object.keys(overrides).map((key) => key.toUpperCase()));
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (!replaced.has(key.toUpperCase())) merged[key] = value;
  }
  return { ...merged, ...overrides };
}
