/** Screenshot automation settings for Browser tool calls. */
export interface BrowserScreenshotConfig {
  /** Whether post-action screenshots run automatically inside PTC (`run_code`) calls. Defaults to true. */
  ptcAuto?: boolean;
}

/** Headless Browser runtime configuration shared by local providers. */
export interface BrowserConfig {
  /** Optional Chrome executable path. Omit it to use Chrome for Testing / platform discovery. */
  chromePath?: string;
  /** Whether local Chrome launches headless (`--headless=new`). Defaults to true. */
  headless?: boolean;
  /** Screenshot settings for Browser tool calls. */
  screenshot?: BrowserScreenshotConfig;
  /** Whether `inspect` and semantic `query` use compact line format and short Browser texts. Defaults to true. */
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
  return readEnvBoolean(env, 'ARCHON_BETA_BROWSER_READ_V2') ?? betaValue === true;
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
  return readEnvBoolean(env, 'ARCHON_BROWSER_COMPACT_INSPECT') ?? compactInspect !== false;
}

export function parseBrowserConfig(raw: unknown): BrowserConfig {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...BROWSER_CONFIG_DEFAULTS };
  }
  const chromePath = Reflect.get(raw, 'chromePath');
  const headless = Reflect.get(raw, 'headless');
  const screenshot = Reflect.get(raw, 'screenshot');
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
