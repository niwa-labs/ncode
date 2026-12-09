/**
 * Pure beta-flag helpers for the codemode / PTC `run_code` gate.
 *
 * Host-neutral subset of `local-runtime-v2/src/service/turn-system/agent-host/codemode-gate.ts`
 * (which owns the file-backed per-session override registry).
 */
export interface CodemodeBetaFlags {
  readonly ptc?: boolean;
  readonly runCode?: boolean;
  readonly ptcScripts?: boolean;
  readonly ptcStore?: boolean;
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
