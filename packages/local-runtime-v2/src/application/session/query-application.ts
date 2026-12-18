import type {
  SessionLookupInput as GetSessionReq,
  SessionLookupResult as GetSessionResp,
  SessionTreeInput as GetSessionTreeReq,
  SessionTreePage as GetSessionTreeResp,
  ListSessionsInput as ListSessionsReq,
  SessionPage as ListSessionsResp,
  SearchSessionsInput as SearchSessionsReq,
  SessionPage as SearchSessionsResp,
} from "./query-contract.js";

import {
  SessionQueryServiceError,
  type SessionAuxiliaryUsageRegistry,
  type SessionQueryService,
  type SessionStatsSummary,
} from "../../service/session-system/index.js";
import type { ApplicationContext } from "../context.js";
import { AppError } from "../errors.js";
import type { SessionStatsView } from "./view-contract.js";
import { toSessionInfoView, toSessionTreeChildView } from "./wire.js";

export interface SessionQueryApplicationOptions {
  readonly service: Pick<
    SessionQueryService,
    "list" | "search" | "tree" | "get"
  >;
  readonly readStatsBatch?: (
    sessionIds: readonly string[],
  ) => Promise<ReadonlyMap<string, SessionStatsSummary>>;
  readonly auxiliaryUsage?: Pick<SessionAuxiliaryUsageRegistry, "list">;
}

/** Local Session query; parameters come from the service contract and results are built by local view converters. */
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
    return {
      sessions: page.sessions.map((session) =>
        toSessionInfoView(session, stats.get(session.sessionId)),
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
      }),
    );
    const stats = await this.loadStats(page.sessions.map((session) => session.sessionId));
    return {
      sessions: page.sessions.map((session) =>
        toSessionInfoView(session, stats.get(session.sessionId)),
      ),
      hasMore: page.hasMore,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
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
    return {
      sessions: page.sessions.map(({ session, children }) => ({
        session: toSessionInfoView(session, stats.get(session.sessionId)),
        childSessions: children.map((child) =>
          toSessionTreeChildView(child, stats.get(child.sessionId)),
        ),
      })),
      hasMore: page.hasMore,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }

  async getSession(
    _context: ApplicationContext,
    req: GetSessionReq,
  ): Promise<GetSessionResp> {
    const session = await this.invoke(() => this.options.service.get(req.id));
    const stats = await this.loadStats([session.sessionId]);
    return { session: toSessionInfoView(session, stats.get(session.sessionId)) };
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

function queryFailureMapping(reason: SessionQueryServiceError["reason"]): {
  readonly status: number;
  readonly key: string;
} {
  switch (reason) {
    case "session-not-found":
      return { status: 404, key: "SESSION_NOT_FOUND" };
  }
}
