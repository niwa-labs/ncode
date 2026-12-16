import type { LocalBrowserAdapter } from '@mavis/agent-tools/desktop';
import { resolveBrowserReadV2, type BrowserConfig, type Config } from '@mavis/config';
// The headless Chrome provider is runtime infrastructure (any process hosting
// the runtime composes it — the mcoded daemon included), so it lives in
// @mavis/local-runtime-v2 next to the Browser Use service that consumes it.
import type { HeadlessChromeBrowserProviderOptions } from '@mavis/local-runtime-v2';

export type TuiBrowserProvider = LocalBrowserAdapter & {
  close(): Promise<void>;
};

export interface TuiBrowserProviderConfig {
  readonly beta?: Partial<Pick<Config['beta'], 'browserUseTooling' | 'browserReadV2'>>;
  readonly browser?: BrowserConfig;
}

export type TuiBrowserProviderFactory = (
  options: HeadlessChromeBrowserProviderOptions,
) => TuiBrowserProvider;

export function resolveTuiBrowserProviderOptions(
  dataDir: string,
  config: TuiBrowserProviderConfig,
  env: NodeJS.ProcessEnv = process.env,
): HeadlessChromeBrowserProviderOptions | undefined {
  if (config.beta?.browserUseTooling !== true) return undefined;
  const chromePath =
    env.NCODE_CHROME_PATH?.trim() ||
    env.MCODE_CHROME_PATH?.trim() ||
    config.browser?.chromePath?.trim();
  const useSwiftShader =
    (env.NCODE_BROWSER_USE_SWIFTSHADER ?? env.MCODE_BROWSER_USE_SWIFTSHADER)
      ?.trim()
      .toLowerCase() === 'true';
  // NCODE_BROWSER_HEADLESS / MCODE_BROWSER_HEADLESS (true/false) overrides browser.headless for one launch.
  const headlessEnv = (env.NCODE_BROWSER_HEADLESS ?? env.MCODE_BROWSER_HEADLESS)
    ?.trim()
    .toLowerCase();
  const headless =
    headlessEnv === 'true' || headlessEnv === 'false'
      ? headlessEnv === 'true'
      : config.browser?.headless;
  return {
    dataDir,
    ...(chromePath ? { chromePath } : {}),
    // Read once at startup like every other Browser option; restart NCode to change it.
    // ARCHON_BETA_BROWSER_READ_V2 overrides config.yaml.
    ...(resolveBrowserReadV2(config.beta?.browserReadV2, env) ? { browserReadV2: true } : {}),
    ...(headless === false ? { headless: false } : {}),
    // CPU rendering is an explicit opt-in for trusted local tests on GPU-less hosts.
    ...(useSwiftShader
      ? {
          extraArgs: [
            '--use-gl=angle',
            '--use-angle=swiftshader',
            '--enable-unsafe-swiftshader',
          ],
        }
      : {}),
  };
}

export async function createTuiBrowserProvider(
  dataDir: string,
  config: TuiBrowserProviderConfig,
  env: NodeJS.ProcessEnv = process.env,
  factory?: TuiBrowserProviderFactory,
): Promise<TuiBrowserProvider | undefined> {
  const options = resolveTuiBrowserProviderOptions(dataDir, config, env);
  if (!options) return undefined;
  if (factory) return factory(options);
  const { HeadlessChromeBrowserProvider } = await import('@mavis/local-runtime-v2');
  return new HeadlessChromeBrowserProvider(options);
}

/** Cleanup remains available after a restart where the Browser backend is not enabled. */
export async function disposeTuiBrowserSessionStorage(
  dataDir: string,
  sessionId: string,
): Promise<void> {
  const { disposeHeadlessSessionStorage } = await import('@mavis/local-runtime-v2');
  return disposeHeadlessSessionStorage({ dataDir }, sessionId);
}
