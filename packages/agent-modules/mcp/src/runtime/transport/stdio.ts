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
 *   * `env` constructed via `buildProcessEnv`: starts from `process.env`
 *     (`envPolicy: 'inherit'`) or from a strict OS/runtime allowlist
 *     (`envPolicy: 'minimal'`, enforced for repository `.mcp.json` servers), strips runtime boundary keys and sensitive parent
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
  SHARED_HOST_CREDENTIAL_SCRUB_KEYS,
  expandWithGitHubActionInputAliases,
  stripRuntimeBoundaryKeysFrom,
  stripSubprocessSecretKeysFrom,
} from '@mavis/shared/runtime-boundary-env';
import type { StdioEnvPolicy, StdioTransportConfig } from '../types.js';

import { MCP_MAX_MESSAGE_BYTES } from './message-limits.js';

export const MCP_STDIO_MAX_MESSAGE_BYTES = MCP_MAX_MESSAGE_BYTES;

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
    env: buildProcessEnv(config.env, options?.env, process.env, process.platform, config.envPolicy),
    cwd: config.cwd ?? homedir(),
    inheritEnv: false,
    stderr: 'pipe',
    maxMessageBytes: MCP_STDIO_MAX_MESSAGE_BYTES,
    ...(options?.onStderrChunk ? { onStderr: options.onStderrChunk } : {}),
  });
}

/**
 * Host-level LLM, cloud, telemetry, and CI credentials that may exist in the
 * parent process / user login shell for the host's own use, but must not leak
 * implicitly to arbitrary stdio MCP children unless explicitly configured on
 * the MCP server (`configEnv`) or injected by the host (`injectedEnv`).
 */
const HOST_CREDENTIAL_PATTERN_RE =
  /(?:^|_)(?:API_?KEY|API_?TOKEN|AUTH_TOKEN|OAUTH_TOKEN|ACCESS_TOKEN|ACCESS_KEY(?:_ID)?|SECRET_ACCESS_KEY|SESSION_TOKEN|CLIENT_SECRET|PRIVATE_?KEY|CUSTOM_HEADERS)S?(?:_|$)/i;

const HOST_CREDENTIAL_SCRUB_NAMES = new Set<string>(
  expandWithGitHubActionInputAliases(SHARED_HOST_CREDENTIAL_SCRUB_KEYS).map((key) =>
    key.toUpperCase(),
  ),
);

/**
 * Minimal host environment allowlist for repository-defined `.mcp.json` stdio processes:
 * only basic OS/process lookup, locale, terminal, temp directory, XDG directories,
 * TLS/CA certificates, and proxy variables may be inherited implicitly from the host.
 * Any business or service variable must be declared in `.mcp.json` `env` and approved.
 */
const MINIMAL_HOST_ENV_EXACT_NAMES = new Set<string>([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'TERM',
  'COLORTERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'WINDIR',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
]);

const MINIMAL_HOST_ENV_PREFIX_RE = /^(?:LC_|XDG_|SSL_CERT_)[A-Z0-9_]+$/iu;

function isAllowedMinimalHostEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return MINIMAL_HOST_ENV_EXACT_NAMES.has(upper) || MINIMAL_HOST_ENV_PREFIX_RE.test(upper);
}

function stripHostCredentialKeys(env: Record<string, string>): void {
  for (const key of Object.keys(env)) {
    if (
      HOST_CREDENTIAL_PATTERN_RE.test(key) ||
      HOST_CREDENTIAL_SCRUB_NAMES.has(key.toUpperCase())
    ) {
      delete env[key];
    }
  }
}

/**
 * Environment of a stdio MCP child: sanitized `base` (either inherited host env with
 * runtime-boundary keys and host-only credentials stripped, or the minimal OS/proxy/CA
 * allowlist when `envPolicy === 'minimal'`), then the server's config env, then the
 * injected env; later layers win. Windows names are case-insensitive, so there a layer's
 * `PATH` replaces the Host's `Path` instead of sitting next to it.
 */
export function buildProcessEnv(
  configEnv?: Readonly<Record<string, string>>,
  injectedEnv?: Readonly<Record<string, string>>,
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  envPolicy: StdioEnvPolicy = 'inherit',
): Record<string, string> {
  let env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value !== 'string') continue;
    if (envPolicy === 'minimal' && !isAllowedMinimalHostEnvKey(key)) continue;
    env[key] = value;
  }
  stripRuntimeBoundaryKeysFrom(env, 'agent-runtime');
  stripHostCredentialKeys(env);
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
