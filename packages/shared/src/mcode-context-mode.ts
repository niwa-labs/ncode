export const MCODE_CONTEXT_MODES = ['full', 'deep', 'core', 'mini'] as const;
export type McodeContextMode = (typeof MCODE_CONTEXT_MODES)[number];

/**
 * Immutable markers for explicitly created non-full root Sessions.
 *
 * Purpose is already persisted with Sessions and intentionally does not flow
 * into child Sessions, which have their own task/side-session purpose.
 */
export const DEEP_SESSION_PURPOSE = 'context-mode:deep';
export const CORE_SESSION_PURPOSE = 'context-mode:core';
export const MINI_SESSION_PURPOSE = 'context-mode:mini';
const LEGACY_LIGHTWEIGHT_SESSION_PURPOSE = 'context-mode:lightweight';

export function isMcodeContextMode(value: unknown): value is McodeContextMode {
  return (
    typeof value === 'string' && (MCODE_CONTEXT_MODES as readonly string[]).includes(value)
  );
}

/** Exact persisted Session `purpose` for non-full prompt tiers; `undefined` for `full`. */
export function sessionPurposeForContextMode(mode: McodeContextMode): string | undefined {
  switch (mode) {
    case 'deep':
      return DEEP_SESSION_PURPOSE;
    case 'core':
      return CORE_SESSION_PURPOSE;
    case 'mini':
      return MINI_SESSION_PURPOSE;
    case 'full':
      return undefined;
  }
}

/** Resolves an exact persisted root-Session `purpose` marker back to its `McodeContextMode`. */
export function contextModeFromSessionPurpose(purpose: string | undefined): McodeContextMode {
  switch (purpose) {
    case DEEP_SESSION_PURPOSE:
      return 'deep';
    case CORE_SESSION_PURPOSE:
      return 'core';
    case MINI_SESSION_PURPOSE:
      return 'mini';
    case LEGACY_LIGHTWEIGHT_SESSION_PURPOSE:
      // Silent persistence fallback so legacy saved sessions never fail on resume.
      return 'full';
    default:
      return 'full';
  }
}
