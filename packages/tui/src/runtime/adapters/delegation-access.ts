import type { AbortSessionReq } from '@mavis/local-runtime-v2/cli-service';
import type {
  ListTuiSessionPageInput,
  TuiDelegatedAgent,
  TuiDelegationSnapshot,
  TuiDelegationStopReceipt,
  TuiSessionPage,
  TuiStopDelegationOptions,
} from '../port.js';
import {
  collectTuiDelegatedSessions,
  isActiveTuiDelegatedAgent,
  toTuiDelegatedAgent,
} from '../delegation.js';

const DELEGATION_PAGE_SIZE = 200;
const MAX_DELEGATION_PAGES = 20;
const MAX_STOP_PASSES = 3;

export function collectDelegationSubtree(
  members: readonly TuiDelegatedAgent[],
  targetSessionId: string,
): TuiDelegatedAgent[] {
  const included = new Set<string>([targetSessionId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const member of members) {
      if (
        member.parentSessionId !== undefined &&
        included.has(member.parentSessionId) &&
        !included.has(member.sessionId)
      ) {
        included.add(member.sessionId);
        grew = true;
      }
    }
  }
  return members.filter((member) => included.has(member.sessionId));
}

export interface TuiDelegationAccessOptions {
  listSessionPage(input: ListTuiSessionPageInput): Promise<TuiSessionPage>;
  abortSession(req: AbortSessionReq): Promise<boolean>;
}

export class TuiDelegationAccess {
  constructor(private readonly options: TuiDelegationAccessOptions) {}

  async getSnapshot(rootSessionId: string): Promise<TuiDelegationSnapshot> {
    const sessions = await this.listAllSessions();
    const members = collectTuiDelegatedSessions(sessions, rootSessionId).map((session) =>
      toTuiDelegatedAgent(session),
    );
    return { schemaVersion: 1, rootSessionId, members };
  }

  async stop(
    rootSessionId: string,
    options: TuiStopDelegationOptions = {},
  ): Promise<TuiDelegationStopReceipt> {
    const { targetSessionId } = options;
    const failedSessionIds = new Set<string>();
    const inactiveSessionIds = new Set<string>();
    const stoppedSessionIds = new Set<string>();
    const scopedMembers = (snapshot: TuiDelegationSnapshot) =>
      targetSessionId === undefined
        ? snapshot.members
        : collectDelegationSubtree(snapshot.members, targetSessionId);

    let rootStopped = false;
    let initial: TuiDelegationSnapshot;
    if (targetSessionId === undefined) {
      rootStopped =
        (await this.abort(rootSessionId, failedSessionIds, inactiveSessionIds)) === 'stopped';
      initial = await this.getSnapshot(rootSessionId);
    } else {
      initial = await this.getSnapshot(rootSessionId);
      const target = initial.members.find(({ sessionId }) => sessionId === targetSessionId);
      if (!target) {
        throw new Error(
          `Session ${targetSessionId} is not a delegated agent of root Session ${rootSessionId}.`,
        );
      }
      if (
        isActiveTuiDelegatedAgent(target) &&
        (await this.abort(targetSessionId, failedSessionIds, inactiveSessionIds)) === 'stopped'
      ) {
        stoppedSessionIds.add(targetSessionId);
      }
    }
    let pending = scopedMembers(initial).filter(isActiveTuiDelegatedAgent);

    for (let pass = 0; pass < MAX_STOP_PASSES; pass += 1) {
      for (const member of pending) {
        if (stoppedSessionIds.has(member.sessionId)) continue;
        if (
          (await this.abort(member.sessionId, failedSessionIds, inactiveSessionIds)) === 'stopped'
        ) {
          stoppedSessionIds.add(member.sessionId);
        }
      }
      const refreshed = await this.getSnapshot(rootSessionId);
      pending = scopedMembers(refreshed).filter(
        (member) => isActiveTuiDelegatedAgent(member) && !stoppedSessionIds.has(member.sessionId),
      );
      if (pending.length === 0) break;
    }

    const final = await this.getSnapshot(rootSessionId);
    return {
      schemaVersion: 1,
      rootSessionId,
      ...(targetSessionId === undefined ? {} : { targetSessionId }),
      rootStopped,
      stoppedSessionIds: [...stoppedSessionIds],
      activeSessionIds: scopedMembers(final)
        .filter(isActiveTuiDelegatedAgent)
        .filter(
          ({ sessionId }) =>
            !stoppedSessionIds.has(sessionId) && !inactiveSessionIds.has(sessionId),
        )
        .map(({ sessionId }) => sessionId),
      failedSessionIds: [...failedSessionIds],
    };
  }

  private async listAllSessions() {
    const sessions = [];
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < MAX_DELEGATION_PAGES; pageIndex += 1) {
      const page = await this.options.listSessionPage({
        allAgents: true,
        includeArchived: true,
        includeHidden: true,
        limit: DELEGATION_PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      });
      sessions.push(...page.sessions);
      if (!page.hasMore || !page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return sessions;
  }

  private async abort(
    sessionId: string,
    failedSessionIds: Set<string>,
    inactiveSessionIds: Set<string>,
  ): Promise<'stopped' | 'inactive' | 'failed'> {
    try {
      if (await this.options.abortSession({ id: sessionId, reason: 'user_stop' })) {
        failedSessionIds.delete(sessionId);
        inactiveSessionIds.delete(sessionId);
        return 'stopped';
      }
      inactiveSessionIds.add(sessionId);
      return 'inactive';
    } catch {
      failedSessionIds.add(sessionId);
      return 'failed';
    }
  }
}
