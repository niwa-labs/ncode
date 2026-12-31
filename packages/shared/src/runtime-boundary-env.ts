/**
 * Child-process environment builder — prevents runtime boundary state from
 * leaking across process generations.
 *
 * Modes:
 *   - `spawn-daemon`: starting a new daemon instance; daemon identity must come
 *                     from args/files, never inherited env.
 *   - `agent-runtime`: daemon starts an agent framework child; parent hints are
 *                      injected per spawn and must not be mistaken for child
 *                      daemon identity.
 *
 * @module
 */

/**
 * Runtime-injected env vars that must NOT leak into repo/worktree daemon children.
 * These describe "who the parent runtime is", not "what the child should be".
 *
 * `MAVIS_ACCESS_TOKEN` is included as a defensive fallback: the supported entry
 * point for the user identity token is `__MAVIS_PARENT_ACCESS_TOKEN`
 * (see {@link PARENT_HINT_KEYS}). Stripping the unprefixed name here ensures
 * stale env vars from older Electron builds, manual exports, or grandchild
 * inheritance never silently take effect inside a fresh daemon.
 */
export const MANAGED_RUNTIME_KEYS = [
  'NCODE_ACCESS_TOKEN',
  'NCODE_REGION',
  'NCODE_BUILD_ENV',
  'NCODE_SQLITE3_MODULE_PATH',
  'MAVIS_ACCESS_TOKEN',
  'MAVIS_REGION',
  'MAVIS_BUILD_ENV',
  '__MAVIS_DISABLE_SAFETY',
  'MAVIS_SQLITE3_MODULE_PATH',
  // Desktop App-owned mcode-tools launcher directory: valid only for the Runtime that App forked.
  'MAVIS_MCODE_TOOLS_HOST_BIN_DIR',
  'ELECTRON_RUN_AS_NODE',
] as const;

/**
 * Runtime identity vars that must not leak across child-process generations.
 *
 * The public selectors `NCODE_DATA_DIR`, `NCODE_PROFILE`, `MINIMAX_DATA_DIR`
 * and `MINIMAX_PROFILE` describe which runtime *this* generation belongs to,
 * and a child must be told its own identity rather than inherit one. A parent
 * running `ncode --profile work` therefore passes `--profile` through args,
 * and an `ncode` invoked from a shell inside a profile session starts on the
 * default profile instead of silently joining the parent's credentials.
 *
 * `NCODE_HOME` is intentionally NOT stripped here: like `HOME`, it selects the
 * root directory holding all profiles rather than pinning a single profile.
 */
export const LEGACY_RUNTIME_ENV_KEYS = [
  '__MAVIS_RUNTIME_PORT',
  '__MAVIS_RUNTIME_DATA_DIR',
  '__MAVIS_RUNTIME_PROFILE',
  '__MAVIS_RUNTIME_DISABLE_GIT_AUTO_CONFIG',
  '__MAVIS_RUNTIME_SKIP_PID_PORT',
  '__MAVIS_RUNTIME_MANAGED',
  '__MAVIS_RUNTIME_AGENT_NAME',
  '__MAVIS_RUNTIME_SESSION_ID',
  '__MAVIS_RUNTIME_DAEMON_URL',
  'NCODE_DATA_DIR',
  'NCODE_PROFILE',
  'MAVIS_PORT',
  'MINIMAX_DATA_DIR',
  'MINIMAX_PROFILE',
  'MAVIS_DATA_DIR',
  'MAVIS_PROFILE',
  'MAVIS_SKIP_PID_PORT',
  'MAVIS_MANAGED_RUNTIME',
  'AGENTARCHON_PORT',
  'AGENTARCHON_DATA_DIR',
  'AGENTARCHON_PROFILE',
] as const;

/** @deprecated Use LEGACY_RUNTIME_ENV_KEYS. Kept for test compatibility. */
export const RUNTIME_IDENTITY_KEYS = LEGACY_RUNTIME_ENV_KEYS;

/** Parent → direct-child hints. Strip before spawning a new daemon. */
export const PARENT_HINT_KEYS = [
  '__MAVIS_PARENT_DAEMON_URL',
  '__MAVIS_PARENT_DATA_DIR',
  '__MAVIS_PARENT_SESSION_ID',
  '__MAVIS_PARENT_AGENT_NAME',
  '__MAVIS_PARENT_MANAGED',
  '__MAVIS_PARENT_ACCESS_TOKEN',
  '__MAVIS_PARENT_REAL_USER_ID',
  '__MAVIS_PARENT_USER_EMAIL',
  '__MAVIS_PARENT_USER_NAME',
  '__MAVIS_PARENT_SUB_USER_NAME',
  '__MAVIS_PARENT_AUTH_SECRET',
] as const;

/**
 * ASR proxy auth env vars must not reach agent children. JWT vars are
 * legacy and ignored. Kept for defense-in-depth even though Seed / Qwen
 * providers were retired and the daemon no longer speaks to the shared
 * asr-proxy: an upgrading user's shell profile may still export these,
 * and stripping them before they reach agent-runtime children costs
 * nothing.
 */
export const ASR_PROXY_AUTH_ENV_KEYS = [
  'ASR_PROXY_JWT_SECRET',
  'ASR_PROXY_TOKEN',
  'ASR_TENANT_ID',
] as const;

export type BuildChildEnvMode = 'spawn-daemon' | 'agent-runtime';

const RUNTIME_BOUNDARY_KEY_NAMES = new Set<string>([
  ...MANAGED_RUNTIME_KEYS,
  ...LEGACY_RUNTIME_ENV_KEYS,
  ...PARENT_HINT_KEYS,
]);
const AGENT_RUNTIME_BOUNDARY_KEY_NAMES = new Set<string>(ASR_PROXY_AUTH_ENV_KEYS);

function stripRuntimeBoundaryKeys(env: NodeJS.ProcessEnv, mode: BuildChildEnvMode): void {
  for (const key of Object.keys(env)) {
    // Windows environment names are case-insensitive. Normalize here as well so copied
    // plain objects cannot bypass the same boundary with differently-cased keys.
    const normalizedKey = key.toUpperCase();
    if (
      normalizedKey.startsWith('__MAVIS_RUNTIME_') ||
      normalizedKey.startsWith('__MAVIS_PARENT_') ||
      normalizedKey.startsWith('__MAVIS_ORIGIN_XDG_') ||
      normalizedKey.startsWith('AGENTARCHON_') ||
      normalizedKey.startsWith('AGENT_ARCHON_') ||
      normalizedKey === 'MAVIS_AGENT' ||
      normalizedKey === 'MAVIS_SESSION' ||
      RUNTIME_BOUNDARY_KEY_NAMES.has(normalizedKey) ||
      (mode === 'agent-runtime' && AGENT_RUNTIME_BOUNDARY_KEY_NAMES.has(normalizedKey))
    ) {
      delete env[key];
    }
  }
}

/**
 * Build env for a child process.
 *
 * @param mode
 *   - `'spawn-daemon'` — strip runtime and parent boundary keys before starting
 *     a new daemon. Daemon identity must be passed through args and files.
 *   - `'agent-runtime'` — strip inherited boundary keys before starting an
 *     agent framework child; callers may explicitly inject one-hop parent hints.
 *
 * @param overrides — explicit env vars to set (override inherited values).
 *   Set a key to `undefined` to remove it from the result.
 */
export function buildChildEnv(
  mode: BuildChildEnvMode,
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = { ...process.env };

  stripRuntimeBoundaryKeys(base, mode);

  return { ...base, ...overrides };
}

/**
 * Strip runtime-boundary env vars from `process.env` in-place.
 *
 * Call at daemon startup once explicit args have been consumed. This removes
 * inherited legacy runtime identity and one-hop parent hints so they cannot
 * affect the daemon's own behavior or leak to grandchildren.
 */
export function stripManagedRuntimeEnv(): void {
  stripRuntimeBoundaryKeys(process.env, 'agent-runtime');
}

/**
 * Strip runtime-boundary env vars from the given env object in place and
 * report which keys were removed.
 *
 * Same semantics as the internal boundary strip used by {@link buildChildEnv};
 * exported so other spawn boundaries (e.g. the bash tool subprocess sanitizer
 * in `bash-subprocess-env.ts`) can reuse the exact same key lists instead of
 * forking them. Only keys that were present with a defined value are reported.
 */
export function stripRuntimeBoundaryKeysFrom(
  env: NodeJS.ProcessEnv,
  mode: BuildChildEnvMode,
): string[] {
  const present = Object.keys(env).filter((key) => env[key] !== undefined);
  stripRuntimeBoundaryKeys(env, mode);
  return present.filter((key) => !(key in env));
}

/**
 * Shared host-only credentials (provider, OTLP exporter bearer headers, cloud
 * provider credentials, CI OIDC/runtime tokens, and host integration tokens)
 * that subprocess boundaries (Bash scrub mode, MCP stdio transport) strip from
 * inherited parent environments.
 */
export const SHARED_HOST_CREDENTIAL_SCRUB_KEYS = [
  'OPENAI_API_KEY',
  // OTLP exporter headers — documented to carry Authorization bearer tokens
  'OTEL_EXPORTER_OTLP_HEADERS',
  'OTEL_EXPORTER_OTLP_LOGS_HEADERS',
  'OTEL_EXPORTER_OTLP_METRICS_HEADERS',
  'OTEL_EXPORTER_OTLP_TRACES_HEADERS',
  // Cloud provider creds — lazy SDK reads in the parent only
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'AZURE_CLIENT_SECRET',
  'AZURE_CLIENT_CERTIFICATE_PATH',
  // GitHub Actions OIDC + artifact/cache API — repo-takeover / supply-chain pivots
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_URL',
  'ACTIONS_RUNTIME_TOKEN',
  'ACTIONS_RUNTIME_URL',
  // Runtime-only integration tokens, no subprocess use
  'FIGMA_API_TOKEN',
  'FIGMA_TOKEN',
  'E2E_AUTH_TOKEN',
] as const;

/** Expand each credential name with its GitHub Actions `INPUT_<NAME>` alias. */
export function expandWithGitHubActionInputAliases(keys: readonly string[]): string[] {
  return keys.flatMap((key) => [key, `INPUT_${key}`]);
}

export function findLegacyRuntimeEnvKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.keys(env).filter(
    (key) =>
      key.startsWith('__MAVIS_RUNTIME_') ||
      key === 'NCODE_DATA_DIR' ||
      key === 'NCODE_PROFILE' ||
      key === 'MAVIS_PORT' ||
      key === 'MINIMAX_DATA_DIR' ||
      key === 'MINIMAX_PROFILE' ||
      key === 'MAVIS_DATA_DIR' ||
      key === 'MAVIS_PROFILE' ||
      key === 'MAVIS_SKIP_PID_PORT' ||
      key === 'MAVIS_MANAGED_RUNTIME',
  );
}

/**
 * Shared subprocess secret scrub denylist used by both bash subprocess
 * sanitization (`scrub` mode) and stdio MCP child process env construction.
 *
 * Each entry strips both `<NAME>` and `INPUT_<NAME>` (GitHub Actions duplicates
 * `with:` inputs under `INPUT_`). Deliberately excludes `GH_TOKEN`,
 * `GITHUB_TOKEN`, and `NPM_TOKEN`, which subprocesses legitimately consume.
 */
export const SUBPROCESS_SECRET_SCRUB_KEYS = [
  // Provider / LLM auth — the runtime re-reads these per-request itself
  'NCODE_PROVIDER_API_KEY',
  'MCODE_PROVIDER_API_KEY',
  'MINIMAX_API_KEY',
  'MINIMAX_CN_API_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_BEDROCK_API_KEY',
  'ANTHROPIC_CUSTOM_HEADERS',
  'OPENAI_API_KEY',

  // OTLP exporter headers — documented to carry Authorization bearer tokens
  'OTEL_EXPORTER_OTLP_HEADERS',
  'OTEL_EXPORTER_OTLP_LOGS_HEADERS',
  'OTEL_EXPORTER_OTLP_METRICS_HEADERS',
  'OTEL_EXPORTER_OTLP_TRACES_HEADERS',

  // Cloud provider creds — lazy SDK reads in the parent only
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'AZURE_CLIENT_SECRET',
  'AZURE_CLIENT_CERTIFICATE_PATH',

  // GitHub Actions OIDC + artifact/cache API — repo-takeover / supply-chain pivots
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_URL',
  'ACTIONS_RUNTIME_TOKEN',
  'ACTIONS_RUNTIME_URL',

  // MCode-side additions — runtime-only integration tokens, no subprocess use
  'FIGMA_API_TOKEN',
  'FIGMA_TOKEN',
  'E2E_AUTH_TOKEN',
] as const;

export const SUBPROCESS_SECRET_SCRUB_KEY_NAMES: ReadonlySet<string> = new Set(
  SUBPROCESS_SECRET_SCRUB_KEYS.flatMap((key) => [key, `INPUT_${key}`]),
);

/**
 * Pattern for scrubbing sensitive inherited parent environment variables before
 * spawning stdio MCP servers. Intentionally preserves `GH_TOKEN`,
 * `GITHUB_TOKEN`, and `NPM_TOKEN` while catching provider/cloud/auth secrets.
 */
export const SENSITIVE_MCP_ENV_PATTERN =
  /(?:^|_)(?:API_?KEY|API_?TOKEN|AUTH_TOKEN|OAUTH_TOKEN|ACCESS_TOKEN|ACCESS_KEY(?:_ID)?|SECRET_ACCESS_KEY|SESSION_TOKEN|CLIENT_SECRET|PRIVATE_?KEY|CUSTOM_HEADERS)S?(?:_|$)/i;

export interface StripSubprocessSecretKeysOptions {
  /** Also scrub keys matching {@link SENSITIVE_MCP_ENV_PATTERN} (used for stdio MCP servers). */
  includeSensitivePattern?: boolean;
}

/**
 * Strip parent-only secret env vars from `env` in place and return the names
 * of keys that were present with a defined value.
 *
 * Matches both exact keys and `INPUT_<KEY>` variants case-insensitively (for
 * Windows env parity).
 */
export function stripSubprocessSecretKeysFrom(
  env: NodeJS.ProcessEnv,
  options: StripSubprocessSecretKeysOptions = {},
): string[] {
  const removed: string[] = [];
  for (const key of Object.keys(env)) {
    const normalized = key.toUpperCase();
    const matched =
      SUBPROCESS_SECRET_SCRUB_KEY_NAMES.has(normalized) ||
      (options.includeSensitivePattern === true && SENSITIVE_MCP_ENV_PATTERN.test(key));
    if (!matched) continue;
    if (env[key] !== undefined) removed.push(key);
    delete env[key];
  }
  return removed;
}
