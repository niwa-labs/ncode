/**
 * The one `run_code` fact for a Turn (K2). The tool catalog appends the tool
 * and the V2 prompts render the "Tool calls in this turn" section from THIS
 * decision, so a turn never sees the tool without its prompt or the reverse.
 *
 * The resolved `beta` is the whole gate: `beta.runCode: true` enables,
 * `false` disables. The MCODE_CODEMODE=1 dev/probe hatch lives at config
 * parse time (configuredBetaValue in @mavis/config), where "absent" is still
 * distinguishable from an owner's explicit `false`.
 */
export interface CodemodeBetaFlags {
  readonly ptc?: boolean;
  readonly runCode?: boolean;
  readonly ptcScripts?: boolean;
  readonly ptcStore?: boolean;
}

/**
 * In-memory per-session PTC override registry owned by the runtime process.
 * Sessions without an entry inherit the process/config `beta` flags so `--ptc`
 * and `/ptc` on one daemon client never leak `run_code` to sibling sessions.
 */
export interface SessionPtcModeRegistry {
  get(sessionId: string): boolean | undefined;
  set(sessionId: string, enabled: boolean | undefined): void;
  inherit(childSessionId: string, parentSessionId: string): void;
  release(sessionId: string): void;
}

export function createSessionPtcModeRegistry(): SessionPtcModeRegistry {
  const entries = new Map<string, boolean>();
  return {
    get: (sessionId) => entries.get(sessionId),
    set: (sessionId, enabled) => {
      if (enabled === undefined) {
        entries.delete(sessionId);
        return;
      }
      entries.set(sessionId, enabled);
    },
    inherit: (childSessionId, parentSessionId) => {
      const parent = entries.get(parentSessionId);
      if (parent === undefined) return;
      entries.set(childSessionId, parent);
    },
    release: (sessionId) => {
      entries.delete(sessionId);
    },
  };
}

export function resolveSessionCodemodeBeta(
  beta: CodemodeBetaFlags | undefined,
  override: boolean | undefined,
): CodemodeBetaFlags | undefined {
  if (override === undefined) return beta;
  return {
    ...beta,
    ptc: override,
    runCode: override,
  };
}

export function isRunCodeEnabled(beta: CodemodeBetaFlags | undefined): boolean {
  return beta?.runCode === true;
}

export function isPtcScriptsEnabled(beta: CodemodeBetaFlags | undefined): boolean {
  return isRunCodeEnabled(beta) && beta?.ptcScripts === true;
}

export function isPtcStoreEnabled(beta: CodemodeBetaFlags | undefined): boolean {
  return isRunCodeEnabled(beta) && beta?.ptcStore === true;
}
