export const MCODE_CONTEXT_MODES = ['standard', 'coder', 'mini', 'lightweight'] as const;
export type McodeContextMode = (typeof MCODE_CONTEXT_MODES)[number];

/**
 * Immutable markers for explicitly created non-standard root Sessions.
 *
 * Purpose is already persisted with Sessions and intentionally does not flow
 * into child Sessions, which have their own task/side-session purpose.
 */
export const CODER_SESSION_PURPOSE = 'context-mode:coder';
export const MINI_SESSION_PURPOSE = 'context-mode:mini';
export const LIGHTWEIGHT_SESSION_PURPOSE = 'context-mode:lightweight';

export function isMcodeContextMode(value: unknown): value is McodeContextMode {
  return (
    typeof value === 'string' && (MCODE_CONTEXT_MODES as readonly string[]).includes(value)
  );
}

/** Exact persisted Session `purpose` for non-standard context modes; `undefined` for `standard`. */
export function sessionPurposeForContextMode(mode: McodeContextMode): string | undefined {
  switch (mode) {
    case 'coder':
      return CODER_SESSION_PURPOSE;
    case 'mini':
      return MINI_SESSION_PURPOSE;
    case 'lightweight':
      return LIGHTWEIGHT_SESSION_PURPOSE;
    case 'standard':
      return undefined;
  }
}

/** Resolves an exact persisted root-Session `purpose` marker back to its `McodeContextMode`. */
export function contextModeFromSessionPurpose(purpose: string | undefined): McodeContextMode {
  switch (purpose) {
    case CODER_SESSION_PURPOSE:
      return 'coder';
    case MINI_SESSION_PURPOSE:
      return 'mini';
    case LIGHTWEIGHT_SESSION_PURPOSE:
      return 'lightweight';
    default:
      return 'standard';
  }
}
