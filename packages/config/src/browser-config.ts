import { readEnvSwitch } from './browser-beta-flags.js';

/** Screenshot automation settings for Browser tool calls. */
export interface BrowserScreenshotConfig {
  /** Whether post-action screenshots run automatically inside PTC (`run_code`) calls. Defaults to true. */
  ptcAuto?: boolean;
}

/** Browser configuration shared by local providers (`browser:` in config.yaml). */
export interface BrowserConfig {
  /** Optional Chrome executable path. Omit it to use Chrome for Testing / platform discovery. */
  chromePath?: string;
  /** `false` shows the Chrome window; omitted or `true` keeps Chrome headless. */
  headless?: boolean;
  /** Automatic post-action screenshots. */
  screenshot?: BrowserScreenshotConfig;
  /**
   * The model reads `inspect` and semantic `query` pages as one line per
   * element (`ref role name [state]`), and gets the short Browser description
   * and the short builtin Skill. Omitted: on. Resolved by
   * `resolveBrowserCompactInspect`, where `ARCHON_BROWSER_COMPACT_INSPECT`
   * overrides this value.
   */
  compactInspect?: boolean;
}

export const BROWSER_CONFIG_DEFAULTS: BrowserConfig = {};

function readEnvBoolean(env: NodeJS.ProcessEnv, name: string): boolean | undefined {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === '1' || raw === 'true' || raw === 'on') return true;
  if (raw === '0' || raw === 'false' || raw === 'off') return false;
  return undefined;
}

export function resolveBrowserReadV2(
  betaValue: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    readEnvBoolean(env, 'NCODE_BETA_BROWSER_READ_V2') ??
    readEnvBoolean(env, 'ARCHON_BETA_BROWSER_READ_V2') ??
    betaValue === true
  );
}

export function resolveBrowserScreenshotPtcAuto(
  screenshot: BrowserScreenshotConfig | undefined,
): boolean {
  return screenshot?.ptcAuto ?? true;
}

export function resolveCompactInspect(
  compactInspect: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    readEnvBoolean(env, 'NCODE_BROWSER_COMPACT_INSPECT') ??
    readEnvBoolean(env, 'ARCHON_BROWSER_COMPACT_INSPECT') ??
    compactInspect !== false
  );
}

export function parseBrowserConfig(raw: unknown): BrowserConfig {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...BROWSER_CONFIG_DEFAULTS };
  }
  const chromePath = Reflect.get(raw, 'chromePath');
  const headless = Reflect.get(raw, 'headless');
  const screenshot: unknown = Reflect.get(raw, 'screenshot');
  const ptcAuto =
    screenshot !== null && typeof screenshot === 'object' && !Array.isArray(screenshot)
      ? Reflect.get(screenshot, 'ptcAuto')
      : undefined;
  const compactInspect = Reflect.get(raw, 'compactInspect');
  return {
    ...BROWSER_CONFIG_DEFAULTS,
    ...(typeof chromePath === 'string' && chromePath.trim()
      ? { chromePath: chromePath.trim() }
      : {}),
    ...(typeof headless === 'boolean' ? { headless } : {}),
    ...(typeof ptcAuto === 'boolean' ? { screenshot: { ptcAuto } } : {}),
    ...(typeof compactInspect === 'boolean' ? { compactInspect } : {}),
  };
}

/**
 * `browser.compactInspect`: compact `inspect`/semantic `query` text for the
 * model plus the short Browser description and builtin Skill. On unless
 * config.yaml says `browser.compactInspect: false`; a set
 * `ARCHON_BROWSER_COMPACT_INSPECT` wins over config.yaml (`1`/`true`/`on`
 * enables, `0`/`false`/`off` disables; any other value keeps config.yaml).
 */
export function resolveBrowserCompactInspect(
  configured: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    readEnvSwitch(env, 'NCODE_BROWSER_COMPACT_INSPECT') ??
    readEnvSwitch(env, 'ARCHON_BROWSER_COMPACT_INSPECT') ??
    configured !== false
  );
}
