import type { SessionBackgroundTaskWait } from '@mavis/shared/global-events';
import type { CloudSessionReader } from '@mavis/agent-tools/desktop';
import { isCloudSessionRead, readCloudSession } from './session-read-source.js';
import type {
  GetSessionReq,
  GetSessionResp,
  GetSessionTreeReq,
  GetSessionTreeResp,
  GetSidebarSessionTreeReq,
  GetSidebarSessionTreeResp,
  ListSessionsReq,
  ListSessionsResp,
  SearchSessionsReq,
  SearchSessionsResp,
} from '@mavis/protocol/local';

import { logger } from '@mavis/shared/local-runtime-logging';
import {
  SessionQueryServiceError,
  type SessionAuxiliaryUsageRegistry,
  type SessionQueryService,
  type SessionStatsSummary,
  type SessionRecord,
  type SessionSystemOwner,
} from '../../service/session-system/index.js';
import type { ApplicationContext } from '../context.js';
import { AppError } from '../errors.js';
import type { SessionStatsView } from './view-contract.js';
import {
  readSessionAssignments,
  toSessionInfoView,
  toSessionTreeChildView,
  type SessionAssignmentLookup,
  type SessionAssignmentMarks,
} from './wire.js';

export interface SessionQueryApplicationOptions {
  readonly backgroundTaskWait?: (sessionId: string) => SessionBackgroundTaskWait | undefined;
  readonly cloudReader?: Pick<CloudSessionReader, 'getSession'>;
  readonly service: Pick<SessionQueryService, 'list' | 'search' | 'tree' | 'sidebarTree' | 'get'>;
  readonly readStatsBatch?: (
    sessionIds: readonly string[],
  ) => Promise<ReadonlyMap<string, SessionStatsSummary>>;
  readonly auxiliaryUsage?: Pick<SessionAuxiliaryUsageRegistry, 'list'>;
  readonly sideChats: Pick<SessionSystemOwner['sideChats'], 'relation' | 'list'>;
  /** Task-graph projections shown on each Session view. */
  readonly assignments?: SessionAssignmentLookup;
}

/** Maps generated Session query contracts directly to the neutral Session read service. */
export class SessionQueryApplication {
  constructor(private readonly options: SessionQueryApplicationOptions) {}

  async listSessions(
    _context: ApplicationContext,
    req: ListSessionsReq,
  ): Promise<ListSessionsResp> {
    const page = await this.invoke(() =>
      this.options.service.list({
        agentName: req.name,
        includeArchived: req.includeArchived,
        onlyArchived: req.onlyArchived,
        onlyCompressed: req.onlyCompressed,
        includeHidden: req.includeHidden,
        includePurposePrefix: req.includePurposePrefix,
        excludePurposePrefix: req.excludePurposePrefix,
        limit: req.limit,
        offset: req.offset,
        cursor: req.cursor,
      }),
    );
    const stats = await this.loadStats(page.sessions.map((session) => session.sessionId));
    const assignments = await readSessionAssignments(this.options.assignments, page.sessions);
    return {
      sessions: page.sessions.map((session) =>
        this.view(session, assignments, stats.get(session.sessionId)),
      ),
      hasMore: page.hasMore,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }

  async searchSessions(
    _context: ApplicationContext,
    req: SearchSessionsReq,
  ): Promise<SearchSessionsResp> {
    const page = await this.invoke(() =>
      this.options.service.search({
        keyword: req.keyword,
        agentName: req.agentName,
        limit: req.limit,
        cursor: req.cursor,
        // projectIds 是云端的项目筛选，本地和 SSH 按项目 key（旧调用方按工作目录）筛选，不读它。
        workspaceDirs: req.workspaceDirs,
        projectKeys: req.projectKeys,
        includeArchived: req.includeArchived,
      }),
    );
    const stats = await this.loadStats(page.sessions.map((session) => session.sessionId));
    const assignments = await readSessionAssignments(this.options.assignments, page.sessions);
    const sessionProjects = Object.entries(page.projectKeys ?? {}).map(
      ([sessionId, projectKey]) => ({ sessionId, projectKey }),
    );
    return {
      sessions: page.sessions.map((session) =>
        this.view(session, assignments, stats.get(session.sessionId)),
      ),
      hasMore: page.hasMore,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      ...(page.messageMatches?.length ? { messageMatches: [...page.messageMatches] } : {}),
      ...(sessionProjects.length ? { sessionProjects } : {}),
    };
  }

  async getSessionTree(
    _context: ApplicationContext,
    req: GetSessionTreeReq,
  ): Promise<GetSessionTreeResp> {
    const page = await this.invoke(() =>
      this.options.service.tree({
        agentName: req.name,
        includeArchived: req.includeArchived,
        onlyArchived: req.onlyArchived,
        onlyCompressed: req.onlyCompressed,
        includeHidden: req.includeHidden,
        includePurposePrefix: req.includePurposePrefix,
        excludePurposePrefix: req.excludePurposePrefix,
        limit: req.limit,
        cursor: req.cursor,
      }),
    );
    const ids = page.sessions.flatMap(({ session, children }) => [
      session.sessionId,
      ...children.map((child) => child.sessionId),
    ]);
    const stats = await this.loadStats(ids);
    const assignments = await readSessionAssignments(
      this.options.assignments,
      page.sessions.map(({ session }) => session),
    );
    return {
      sessions: page.sessions.map(({ session, children }) => ({
        session: this.view(session, assignments, stats.get(session.sessionId)),
        childSessions: children.map((child) =>
          toSessionTreeChildView(child, stats.get(child.sessionId)),
        ),
      })),
      hasMore: page.hasMore,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }

  async getSession(_context: ApplicationContext, req: GetSessionReq): Promise<GetSessionResp> {
    if (isCloudSessionRead(req.source))
      return readCloudSession(
        this.options.cloudReader
          ? () => this.options.cloudReader!.getSession(req.id, _context.signal)
          : undefined,
      );
    const session = await this.invoke(() => this.options.service.get(req.id));
    const page = req.includeSideChats
      ? this.options.sideChats.list(req.id, {
          limit: req.sideChatsLimit,
          cursor: req.sideChatsCursor,
        })
      : undefined;
    const assignments = await readSessionAssignments(this.options.assignments, [
      session,
      ...(page?.sessions ?? []),
    ]);
    const stats = await this.loadStats([
      session.sessionId,
      ...(page?.sessions ?? []).map((side) => side.sessionId),
    ]);
    const view = this.view(session, assignments, stats.get(session.sessionId));
    const wait = this.options.backgroundTaskWait?.(session.sessionId);
    if (view.status && wait) view.status.backgroundTaskWait = wait;
    return {
      session: view,
      ...(page
        ? {
            sideChats: {
              items: page.sessions.map((side) =>
                this.view(side, assignments, stats.get(side.sessionId)),
              ),
              hasMore: page.hasMore,
              ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
            },
          }
        : {}),
    };
  }

  private async loadStats(
    sessionIds: readonly string[],
  ): Promise<ReadonlyMap<string, SessionStatsView>> {
    if (!this.options.readStatsBatch || sessionIds.length === 0) {
      return new Map();
    }
    try {
      const base = await this.options.readStatsBatch(sessionIds);
      if (!this.options.auxiliaryUsage) return base;
      const merged = new Map<string, SessionStatsView>();
      for (const sessionId of sessionIds) {
        const current = base.get(sessionId);
        const auxRows = this.options.auxiliaryUsage.list(sessionId);
        if (!auxRows.length) {
          if (current) merged.set(sessionId, current);
          continue;
        }
        let auxTokens = 0;
        let auxCacheRead = 0;
        let auxCost = 0;
        for (const row of auxRows) {
          auxTokens += row.totalTokens ?? 0;
          auxCacheRead += row.cacheReadTokens ?? 0;
          auxCost += row.costUsd ?? 0;
        }
        const turns = current?.turns ?? 0;
        const totalTokens = (current?.totalTokens ?? 0) + auxTokens;
        const cacheReadTokens = (current?.cacheReadTokens ?? 0) + auxCacheRead;
        const costUsd = (current?.costUsd ?? 0) + auxCost;
        merged.set(sessionId, {
          turns,
          ...(current?.userTurns !== undefined ? { userTurns: current.userTurns } : {}),
          ...(current?.contextTokens !== undefined ? { contextTokens: current.contextTokens } : {}),
          ...(totalTokens > 0 ? { totalTokens } : {}),
          ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
          ...(current?.sizeBytes !== undefined ? { sizeBytes: current.sizeBytes } : {}),
          ...(turns > 0 || costUsd > 0 ? { costUsd } : {}),
        });
      }
      return merged;
    } catch {
      return new Map();
    }
  }

  /**
   * Serves the sidebar's cross-Agent Recents page for local(daemon).
   *
   * This used to throw NotImplemented because only Cloud (archon-biz) had an
   * all-Agent projection, which is why Desktop's sidebar only ever showed the
   * primary Agent's Sessions. The contract, HTTP route and generated client
   * already existed on both sides, so no IDL change was needed — only the
   * local implementation was missing.
   */
  async getSidebarSessionTree(
    _context: ApplicationContext,
    req: GetSidebarSessionTreeReq,
  ): Promise<GetSidebarSessionTreeResp> {
    if (req.projectId !== undefined) {
      // Cloud uses projectId to carve Project Sessions out of Recents
      // server-side. Local keeps Project membership in the client store and
      // filters there, so honouring it here would double-filter. Logged rather
      // than silently dropped so an unexpected caller is traceable.
      logger.info(
        { projectId: req.projectId },
        '[local-runtime-v2] sidebar tree ignoring projectId (local filters Project Sessions client-side)',
      );
    }
    const page = await this.invoke(() =>
      this.options.service.sidebarTree({
        limit: req.limit,
        cursor: req.cursor,
      }),
    );
    // Owner distribution is the whole point of this endpoint, so log it: a page
    // that collapses back to a single Agent means the cross-Agent predicate
    // regressed.
    logger.info(
      {
        limit: req.limit,
        cursor: req.cursor,
        returned: page.sessions.length,
        hasMore: page.hasMore,
        agentNames: [...new Set(page.sessions.map(({ session }) => session.agentName))],
      },
      '[local-runtime-v2] sidebar tree page served',
    );
    const assignments = await readSessionAssignments(
      this.options.assignments,
      page.sessions.map(({ session }) => session),
    );
    return {
      sessions: page.sessions.map(({ session, children }) => ({
        session: this.view(session, assignments),
        childSessions: children.map((child) => toSessionTreeChildView(child)),
      })),
      hasMore: page.hasMore,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }

  private view(
    session: SessionRecord,
    assignments: SessionAssignmentMarks,
    stats?: SessionStatsView,
  ) {
    return toSessionInfoView(
      session,
      this.options.sideChats.relation(session.sessionId),
      assignments.get(session.sessionId),
      stats,
    );
  }

  private async invoke<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof SessionQueryServiceError) {
        const mapping = queryFailureMapping(error.reason);
        throw new AppError(mapping.status, mapping.key, error.message);
      }
      throw error;
    }
  }
}

function queryFailureMapping(reason: SessionQueryServiceError['reason']): {
  readonly status: number;
  readonly key: string;
} {
  switch (reason) {
    case 'session-not-found':
      return { status: 404, key: 'SESSION_NOT_FOUND' };
  }
}
