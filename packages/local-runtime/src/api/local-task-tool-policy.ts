import { isForkedTaskSession } from '@mavis/shared';
import type { LocalSessionRecord } from '../sessions/controller.js';
import { isLocalChildWorkerSession } from '../sessions/session-policy.js';

export function shouldEnableLocalTaskTool(session: LocalSessionRecord): boolean {
  // Warm-cache forked task children keep `task` / `task_append` in their tool
  // declarations so the serialized `tools` JSON prefix stays byte-identical with
  // the parent; recursive delegation is enforced at call time (`FORK_RECURSION_BLOCKED`).
  return isForkedTaskSession(session) || !isLocalChildWorkerSession(session);
}
