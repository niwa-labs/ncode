import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

declare const __MCODE_BASE_VERSION__: string | undefined;
declare const __PI_VENDOR_VERSION__: string | undefined;

function readJsonField(relativeUrl: string, field: string, fallbackField?: string): string {
  try {
    const parsed = JSON.parse(
      readFileSync(fileURLToPath(new URL(relativeUrl, import.meta.url)), 'utf8'),
    ) as Record<string, unknown>;
    const primary = parsed[field];
    if (typeof primary === 'string' && primary.trim()) return primary.trim();
    if (fallbackField) {
      const secondary = parsed[fallbackField];
      if (typeof secondary === 'string' && secondary.trim()) return secondary.trim();
    }
  } catch {
    // Bundled builds inject compile-time defines; fallback only runs in unbundled dev/test.
  }
  return 'unknown';
}

/** MiniMax Code source baseline, injected at build time from `release/extraction.json`. */
export const MCODE_BASE_VERSION: string =
  typeof __MCODE_BASE_VERSION__ === 'string' && __MCODE_BASE_VERSION__.length > 0
    ? __MCODE_BASE_VERSION__
    : readJsonField('../../../../release/extraction.json', 'mcodeBaseVersion', 'productBaseline');

/** Vendored Pi version, injected at build time from `third_party/pi-mono/packages/coding-agent/package.json`. */
export const PI_VENDOR_VERSION: string =
  typeof __PI_VENDOR_VERSION__ === 'string' && __PI_VENDOR_VERSION__.length > 0
    ? __PI_VENDOR_VERSION__
    : readJsonField(
        '../../../../third_party/pi-mono/packages/coding-agent/package.json',
        'version',
      );

export function formatComponentVersions(ncodeVersion: string): string {
  return `Ncode ${ncodeVersion}\nMCode ${MCODE_BASE_VERSION}\nPi ${PI_VENDOR_VERSION}`;
}

const FORK_BUILD_CHANNEL = 'chimera';

export function resolveBuildChannel(
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const channel =
    environment['NCODE_BUILD_CHANNEL']?.trim() || environment['MCODE_BUILD_CHANNEL']?.trim();
  return channel === FORK_BUILD_CHANNEL ? FORK_BUILD_CHANNEL : undefined;
}

export function buildChannelSuffix(
  environment: NodeJS.ProcessEnv = process.env,
): string {
  return resolveBuildChannel(environment)
    ? ` · ${FORK_BUILD_CHANNEL} build`
    : '';
}
