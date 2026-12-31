import type { LocalTurnPermissionDecision } from '../../permission-decision-contract.js';

/**
 * Side-Session tool policy for Desktop Peek Sessions and `/btw` (`peek_btw_session`).
 *
 * Desktop Peek Sessions (`peek_one_shot`) keep tools available under the ordinary
 * permission model, requiring one explicit user approval for every tool that is
 * not a trusted read-only built-in.
 *
 * `/btw` side Sessions (`peek_btw_session`) are mechanically read-only at execution:
 * every tool that is not a trusted read-only built-in (or the outer trusted
 * `run_code` container whose children are gated individually) is denied
 * unconditionally before permission rules, bypass modes, or approval prompts run.
 *
 * The exemption is an allowlist, not a denylist: a tool nobody has classified
 * yet is blocked in `/btw` and prompted in Desktop Peek instead of silently
 * running unattended. Provenance is catalog-owned (`builtin` / `builtin-matrix`),
 * so a configured/MCP tool that merely reuses a built-in name is still blocked/prompted.
 */
export const BTW_SIDE_SESSION_PURPOSE = 'peek_btw_session';

const SIDE_SESSION_PROMPT_EXEMPT_TOOLS: ReadonlySet<string> = new Set(['read', 'grep', 'glob']);

/**
 * The trusted run_code itself does nothing: every child it calls reaches this
 * gate on its own (run_code children go through the same beforeToolCall chain
 * with their own name and source), so read, grep and glob children run
 * unprompted and every other child is still blocked (`/btw`) or asked once
 * (Desktop Peek). Prompting or blocking the outer call would either add a
 * confirmation the native catalog never asks for or break PTC-mode read calls.
 */
const SIDE_SESSION_PTC_PROGRAM_TOOL = 'run_code';

export const SIDE_SESSION_APPROVAL_REASON =
  'This tool runs inside a temporary side conversation while the main task may still be working; confirm before running it here.';

export const BTW_READ_ONLY_DENY_REASON =
  'This tool is blocked inside a /btw side conversation because /btw is strictly read-only. Ask the main session to make changes.';

/** True when the Session is a `/btw` side conversation (`purpose === 'peek_btw_session'`). */
export function isBtwSideSession(
  session: { readonly purpose?: string | null; readonly sessionKind?: string | null } | undefined,
): boolean {
  if (!session) return false;
  if (session.sessionKind !== undefined && session.sessionKind !== 'peek') return false;
  return session.purpose === BTW_SIDE_SESSION_PURPOSE;
}

/** True when the tool must be confirmed by the user before running in a side Session. */
export function sideSessionRequiresApproval(input: {
  readonly toolName: string;
  readonly toolSource: string;
}): boolean {
  const normalized = input.toolName.trim().toLowerCase();
  if (input.toolSource === 'builtin' && input.toolName === SIDE_SESSION_PTC_PROGRAM_TOOL) {
    return false;
  }
  const trustedBuiltin = input.toolSource === 'builtin' || input.toolSource === 'builtin-matrix';
  return !(trustedBuiltin && SIDE_SESSION_PROMPT_EXEMPT_TOOLS.has(normalized));
}

/** True when the tool must be denied unconditionally in a `/btw` read-only side Session. */
export function btwSideSessionDeniesTool(input: {
  readonly toolName: string;
  readonly toolSource: string;
}): boolean {
  return sideSessionRequiresApproval(input);
}
/**
 * Reapplies the mandatory side-session user confirmation whenever policy
 * evaluation (initial check or post-rewrite recheck) resolves to `allow`.
 * Hook auto-approval eligibility is deliberately omitted.
 */
export function applySideSessionApprovalRequirement(
  decision: LocalTurnPermissionDecision,
  sideApprovalRequired: boolean,
): LocalTurnPermissionDecision {
  if (!sideApprovalRequired || decision.behavior !== 'allow') return decision;
  return {
    behavior: 'ask',
    reason: SIDE_SESSION_APPROVAL_REASON,
    askSource: 'side_session',
    ...(decision.executionPlan ? { executionPlan: decision.executionPlan } : {}),
  };
}
