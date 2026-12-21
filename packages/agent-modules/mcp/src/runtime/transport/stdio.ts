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
 *   * `env` constructed via `buildProcessEnv(config.env, options?.env)`:
 *     inherits `process.env`, strips runtime boundary keys and sensitive parent
 *     secrets (explicit denylist + `INPUT_*` + secret-name pattern), then layers
 *     `config.env` and `injected.env` on top (names compared case-insensitively
 *     on Windows) so explicitly configured MCP server env vars are ALWAYS
 *     preserved. `inheritEnv: false` is passed to pi's `StdioTransport` so the
 *     scrubbed parent secrets are not re-merged from `process.env` at spawn.
 *   * `maxMessageBytes: MCP_STDIO_MAX_MESSAGE_BYTES` (64 MiB) — prevents the
 *     transport from dropping connections on large single JSON-RPC responses
 *     such as full-resolution images (oversized images are re-encoded later
 *     before reaching a model request).
 *   * pi transport adds process-group kill for wrapper children (npx/uvx) and
 *     an exit hook — strictly stronger cleanup than the old SDK transport.
 */
import { homedir } from 'node:os';
import { StdioTransport } from '@earendil-works/pi-mcp';
import {
  stripRuntimeBoundaryKeysFrom,
  stripSubprocessSecretKeysFrom,
} from '@mavis/shared/runtime-boundary-env';
import type { StdioTransportConfig } from '../types.js';

export const MCP_STDIO_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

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
    env:
      config.envPolicy === 'minimal'
        ? buildMinimalProcessEnv(config.env, options?.env)
        : buildProcessEnv(config.env, options?.env),
    inheritEnv: false,
    stderr: 'pipe',
    maxMessageBytes: MCP_STDIO_MAX_MESSAGE_BYTES,
    ...(options?.onStderrChunk ? { onStderr: options.onStderrChunk } : {}),
  });
}

const MINIMAL_ENV_KEYS: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'COLORTERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'WINDIR',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
]);

/**
 * Minimal environment for untrusted project `.mcp.json` stdio children: keeps
 * only baseline OS/runtime variables from `base`, then overlays explicit server
 * config env and injected env.
 */
export function buildMinimalProcessEnv(
  configEnv?: Readonly<Record<string, string>>,
  injectedEnv?: Readonly<Record<string, string>>,
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  let env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value === 'string' && MINIMAL_ENV_KEYS.has(key.toUpperCase())) {
      env[key] = value;
    }
  }
  stripRuntimeBoundaryKeysFrom(env, 'agent-runtime');
  stripSubprocessSecretKeysFrom(env, { includeSensitivePattern: true });
  for (const layer of [configEnv, injectedEnv]) {
    if (layer) env = overlayEnv(env, layer, platform);
  }
  return env;
}

/**
 * Environment of a stdio MCP child: starts from `base` (the Host process env),
 * strips runtime boundary keys and sensitive inherited secrets, then overlays
 * the server's explicit config env and injected env; later layers win and are
 * never scrubbed. Windows names are case-insensitive, so a layer's `PATH`
 * replaces the Host's `Path` instead of sitting next to it.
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
  stripRuntimeBoundaryKeysFrom(env, 'agent-runtime');
  stripSubprocessSecretKeysFrom(env, { includeSensitivePattern: true });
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
