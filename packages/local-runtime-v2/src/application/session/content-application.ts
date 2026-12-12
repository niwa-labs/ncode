import { deriveMediaKind, inferAssetMimeType } from "@mavis/shared";
import {
  getCloudDriveNodeId,
  isCommitIdTransportId,
} from "@mavis/shared/asset-markup";
import {
  DriveNodeSource,
  DriveNodeType,
  InstalledPluginSource,
  PluginCapabilityType,
  type AttachmentView,
  type GetMessagesInput as GetMessagesReq,
  type GetMessagesResult as GetMessagesResp,
  type GetSessionSourceDetailInput as GetSessionSourceDetailReq,
  type GetSessionSourceDetailResult as GetSessionSourceDetailResp,
  type GetPeekContextInput as GetPeekContextReq,
  type GetPeekContextResult as GetPeekContextResp,
  type GetSessionUsageInput as GetSessionUsageReq,
  type GetSessionUsageResult as GetSessionUsageResp,
  type ListSessionFilesInput as ListSessionFilesReq,
  type ListSessionFilesResult as ListSessionFilesResp,
  type ListSessionInputSummariesInput as ListSessionInputSummariesReq,
  type ListSessionInputSummariesResult as ListSessionInputSummariesResp,
  type ListSessionSourceHistoryInput as ListSessionSourceHistoryReq,
  type ListSessionSourceHistoryResult as ListSessionSourceHistoryResp,
  type QueryCollapseView,
  type PluginCapabilityProvenance,
  type SessionMessageUsageView,
  type SessionMessageView,
  type SessionTokenUsageSourceView,
  type SessionTokenUsageSummaryView,
  type SessionTokenUsageRowView,
  type SessionToolCallView,
  type SessionUsageSourceRole,
} from "@mavis/protocol/local";

import {
  MessageQueryServiceError,
  PeekContextServiceError,
  SessionInputSummaryServiceError,
  SessionUsageServiceError,
  SessionSourceQueryServiceError,
  type ConversationActionProjectionService,
  isInlineDisplayDataUrl,
  type DisplayMessageRecord,
  type MessageQueryInput,
  type MessageQueryPage,
  type MessageQueryService,
  type PeekContextService,
  type QueryCollapseState,
  type QueryCollapseViewState,
  type SessionAuxiliaryUsageRegistry,
  type SessionFileAsset,
  type SessionFilesService,
  type SessionMaintenanceService,
  type SessionInputSummaryService,
  type SessionUsageRow,
  type SessionUsageService,
  type SessionSourceQueryService,
  type StaleCompactionMessageRepair,
} from "../../service/session-system/index.js";
import { STRUCTURER_SESSION_PURPOSE } from "../../service/turn-system/index.js";
import type { ApplicationContext } from "../context.js";
import { AppError } from "../errors.js";
import { queryCollapseSteeringProjection } from "../conversation/query-collapse-identity.js";

export interface SessionContentApplicationOptions {
  readonly messages: Pick<MessageQueryService, "list">;
  readonly sources: Pick<SessionSourceQueryService, "list" | "getToolDetail">;
  readonly maintenance: Pick<SessionMaintenanceService, "tryRunExclusive">;
  readonly staleCompactionRepair: Pick<StaleCompactionMessageRepair, "repair">;
  readonly files: SessionFilesService;
  readonly inputSummaries: Pick<SessionInputSummaryService, "list">;
  readonly usage: SessionUsageService;
  readonly peekContext: PeekContextService;
  readonly queryCollapse: Pick<QueryCollapseState, "listByKeys">;
  readonly conversationActions: Pick<
    ConversationActionProjectionService,
    "project"
  >;
  readonly conversationMutation: {
    readonly isActive: (sessionId: string) => boolean;
  };
  readonly forkOriginSessions?: {
    getMany(
      sessionIds: readonly string[],
    ): Promise<
      readonly (
        | { readonly sessionId: string; readonly title?: string | null }
        | undefined
      )[]
    >;
  };
  readonly auxiliaryUsage?: Pick<SessionAuxiliaryUsageRegistry, "list">;
  readonly childSessions?: {
    listChildren(
      parentSessionId: string,
    ): Promise<
      readonly {
        readonly sessionId: string;
        readonly title?: string | null;
        readonly purpose?: string | null;
      }[]
    >;
  };
}

/** Owns generated Session content mapping and the message repair-fence workflow. */
export class SessionContentApplication {
  constructor(private readonly options: SessionContentApplicationOptions) {}

  async getMessages(
    _context: ApplicationContext,
    request: GetMessagesReq,
  ): Promise<GetMessagesResp> {
    try {
      const page = await this.readMessages({
        sessionId: request.id,
        ...(request.limit !== undefined ? { limit: request.limit } : {}),
        ...(request.before ? { before: request.before } : {}),
      });
      const messages = await this.toSessionMessageViews(
        request.id,
        page.messages,
      );
      // The wire page must fit the daemon RPC frame (see the constants): trim
      // the chronological page from its OLDEST end so the newest entries —
      // where every history reader starts — always survive, then scope the
      // query-collapse projection to what we actually serve.
      const { views, droppedCount } = fitSessionMessageViewsToWireBudget(messages);
      const servedRecords =
        droppedCount > 0 ? page.messages.slice(droppedCount) : page.messages;
      const queryCollapseViews = await this.readQueryCollapseViews(
        request.id,
        servedRecords,
      );
      const lastMsgId = views.at(-1)?.msgId;
      const nextCursor = servedNextCursor(page, droppedCount, views);
      return {
        messages: views,
        ...(nextCursor ? { nextCursor } : {}),
        ...(lastMsgId ? { lastMsgId } : {}),
        hasMore: servedHasMore(page, droppedCount),
        queryCollapseViews: queryCollapseViews.map(toQueryCollapseView),
      };
    } catch (error) {
      if (error instanceof MessageQueryServiceError)
        throw messageApplicationError(error);
      throw error;
    }
  }

  async listSessionSourceHistory(
    _context: ApplicationContext,
    request: ListSessionSourceHistoryReq,
  ): Promise<ListSessionSourceHistoryResp> {
    try {
      const page = await this.options.sources.list({
        sessionId: request.id,
        ...(request.limit !== undefined ? { limit: request.limit } : {}),
        ...(request.before ? { before: request.before } : {}),
      });
      return {
        sourcedTurnCount: page.sourcedTurnCount,
        sourceCount: page.sourceCount,
        recentSources: page.recentSources.map(toSessionSourceRecordView),
        turns: page.turns.map((turn) => ({
          turnId: turn.turnId,
          sourceStartedAt: turn.sourceStartedAtMs,
          sources: turn.sources.map(toSessionSourceRecordView),
        })),
        hasMore: page.hasMore,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
    } catch (error) {
      if (error instanceof SessionSourceQueryServiceError) {
        throw sourceHistoryApplicationError(error);
      }
      throw error;
    }
  }

  async getSessionSourceDetail(
    _context: ApplicationContext,
    request: GetSessionSourceDetailReq,
  ): Promise<GetSessionSourceDetailResp> {
    try {
      const detail = await this.options.sources.getToolDetail(
        request.id,
        request.msgId,
        request.toolCallId,
      );
      return detail
        ? {
            detail: {
              msgId: detail.messageId,
              toolCall: toSessionToolCallView(detail.toolCall),
            },
          }
        : {};
    } catch (error) {
      if (error instanceof SessionSourceQueryServiceError) {
        throw sourceHistoryApplicationError(error);
      }
      throw error;
    }
  }

  async listSessionFiles(
    _context: ApplicationContext,
    request: ListSessionFilesReq,
  ): Promise<ListSessionFilesResp> {
    const page = await this.options.files.listSessionFiles({
      sessionId: request.id,
      ...(request.limit !== undefined ? { limit: request.limit } : {}),
      ...(request.cursor ? { cursor: request.cursor } : {}),
    });
    return {
      nodes: page.files.map((file) => toDriveNode(request.id, file)),
      hasMore: page.hasMore,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }

  async listSessionInputSummaries(
    _context: ApplicationContext,
    request: ListSessionInputSummariesReq,
  ): Promise<ListSessionInputSummariesResp> {
    try {
      const page = await this.options.inputSummaries.list({
        sessionId: request.id,
        ...(request.limit !== undefined ? { limit: request.limit } : {}),
        ...(request.before !== undefined ? { before: request.before } : {}),
      });
      return {
        summaries: page.summaries.map((summary) => ({
          userInput: summary.userInput,
          ...(summary.assistantResponse
            ? { assistantResponse: summary.assistantResponse }
            : {}),
          ...(summary.artifacts.length > 0
            ? {
                artifacts: summary.artifacts.map((file) =>
                  toDriveNode(request.id, file),
                ),
              }
            : {}),
          fileChangeCount: summary.fileChangeCount,
        })),
        total: page.total,
        hasMore: page.hasMore,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
    } catch (error) {
      if (error instanceof SessionInputSummaryServiceError) {
        throw inputSummaryApplicationError(error);
      }
      throw error;
    }
  }

  async getSessionUsage(
    _context: ApplicationContext,
    request: GetSessionUsageReq,
  ): Promise<GetSessionUsageResp> {
    try {
      const range = {
        ...(request.fromMs !== undefined ? { from: request.fromMs } : {}),
        ...(request.toMs !== undefined ? { to: request.toMs } : {}),
      };
      const { summary, rows } = await this.options.usage.readSession({
        sessionId: request.id,
        ...range,
      });

      const buckets = new Map<string, SessionTokenUsageSourceView>();
      const addBucket = (entry: {
        readonly key: string;
        readonly source: SessionUsageSourceRole;
        readonly label: string;
        readonly model: string;
        readonly sessionId?: string;
        readonly inputTokens: number;
        readonly outputTokens: number;
        readonly reasoningTokens: number;
        readonly cacheReadTokens: number;
        readonly cacheWriteTokens: number;
        readonly totalTokens: number;
        readonly costUsd: number;
      }): void => {
        const existing = buckets.get(entry.key);
        if (existing) {
          existing.requests += 1;
          existing.inputTokens += entry.inputTokens;
          existing.outputTokens += entry.outputTokens;
          existing.reasoningTokens += entry.reasoningTokens;
          existing.cacheReadTokens += entry.cacheReadTokens;
          existing.cacheWriteTokens += entry.cacheWriteTokens;
          existing.totalTokens += entry.totalTokens;
          existing.costUsd += entry.costUsd;
          if (!existing.sessionId && entry.sessionId) {
            existing.sessionId = entry.sessionId;
          }
          return;
        }
        buckets.set(entry.key, {
          source: entry.source,
          label: entry.label,
          model: entry.model,
          ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
          requests: 1,
          inputTokens: entry.inputTokens,
          outputTokens: entry.outputTokens,
          reasoningTokens: entry.reasoningTokens,
          cacheReadTokens: entry.cacheReadTokens,
          cacheWriteTokens: entry.cacheWriteTokens,
          totalTokens: entry.totalTokens,
          costUsd: entry.costUsd,
        });
      };

      // 1. Worker rows grouped by model.
      for (const row of rows) {
        const model = row.model?.trim() || "unknown";
        const inputTokens = row.inputTokens ?? 0;
        const outputTokens = row.outputTokens ?? 0;
        const reasoningTokens = row.reasoningTokens ?? 0;
        addBucket({
          key: `worker\u0000worker\u0000${model}`,
          source: "worker",
          label: "worker",
          model,
          sessionId: request.id,
          inputTokens,
          outputTokens,
          reasoningTokens,
          cacheReadTokens: row.cacheReadTokens ?? 0,
          cacheWriteTokens: row.cacheWriteTokens ?? 0,
          totalTokens: inputTokens + outputTokens + reasoningTokens,
          costUsd: row.costUsd ?? 0,
        });
      }

      // 2. Auxiliary ledger rows (thinker, advisor, compaction) grouped by (source, label, model).
      const auxEntries = this.options.auxiliaryUsage?.list(request.id, range) ?? [];
      let hasAuxThinker = false;
      const countedChildIds = new Set<string>();
      for (const aux of auxEntries) {
        if (aux.source === "thinker") hasAuxThinker = true;
        if (aux.sessionId) countedChildIds.add(aux.sessionId);
        addBucket({
          key: `${aux.source}\u0000${aux.label}\u0000${aux.model}`,
          source: aux.source,
          label: aux.label,
          model: aux.model,
          ...(aux.sessionId ? { sessionId: aux.sessionId } : {}),
          inputTokens: aux.inputTokens,
          outputTokens: aux.outputTokens,
          reasoningTokens: aux.reasoningTokens,
          cacheReadTokens: aux.cacheReadTokens,
          cacheWriteTokens: aux.cacheWriteTokens,
          totalTokens: aux.totalTokens,
          costUsd: aux.costUsd,
        });
      }

      // 3. Child sessions (`parent_session_id === request.id`) from session/usage repo.
      const children =
        (await this.options.childSessions?.listChildren(request.id)) ?? [];
      for (const child of children) {
        if (!child.sessionId || child.sessionId === request.id) continue;
        if (countedChildIds.has(child.sessionId)) continue;
        const isThinkerChild = child.purpose === STRUCTURER_SESSION_PURPOSE;
        // Avoid double-counting Thinker when auxiliary ledger already recorded Thinker usage.
        if (isThinkerChild && hasAuxThinker) continue;
        let childRows: readonly SessionUsageRow[];
        try {
          const childUsage = await this.options.usage.readSession({
            sessionId: child.sessionId,
            ...range,
          });
          childRows = childUsage.rows;
        } catch {
          continue;
        }
        const source: SessionUsageSourceRole = isThinkerChild
          ? "thinker"
          : "subagent";
        const label = isThinkerChild
          ? "thinker"
          : child.title?.trim() || child.purpose?.trim() || "subagent";
        for (const row of childRows) {
          const model = row.model?.trim() || "unknown";
          const inputTokens = row.inputTokens ?? 0;
          const outputTokens = row.outputTokens ?? 0;
          const reasoningTokens = row.reasoningTokens ?? 0;
          addBucket({
            key: `${source}\u0000${child.sessionId}\u0000${label}\u0000${model}`,
            source,
            label,
            model,
            sessionId: child.sessionId,
            inputTokens,
            outputTokens,
            reasoningTokens,
            cacheReadTokens: row.cacheReadTokens ?? 0,
            cacheWriteTokens: row.cacheWriteTokens ?? 0,
            totalTokens: inputTokens + outputTokens + reasoningTokens,
            costUsd: row.costUsd ?? 0,
          });
        }
      }

      const roleRank: Readonly<Record<SessionUsageSourceRole, number>> = {
        worker: 0,
        thinker: 1,
        advisor: 2,
        compaction: 3,
        subagent: 4,
      };
      const bySource = [...buckets.values()].sort((a, b) => {
        const byRole = roleRank[a.source] - roleRank[b.source];
        if (byRole !== 0) return byRole;
        const byLabel = a.label.localeCompare(b.label);
        if (byLabel !== 0) return byLabel;
        return a.model.localeCompare(b.model);
      });

      const totalWithBuiltins: SessionTokenUsageSummaryView =
        bySource.length === 0
          ? {
              inputTokens: summary.inputTokens ?? 0,
              outputTokens: summary.outputTokens ?? 0,
              reasoningTokens: summary.reasoningTokens ?? 0,
              cacheReadTokens: summary.cacheReadTokens ?? 0,
              cacheWriteTokens: summary.cacheWriteTokens ?? 0,
              totalTokens: summary.totalTokens ?? 0,
              costUsd: summary.costUsd ?? 0,
              turns: summary.turns ?? 0,
            }
          : bySource.reduce<Required<SessionTokenUsageSummaryView>>(
              (acc, item) => ({
                inputTokens: acc.inputTokens + item.inputTokens,
                outputTokens: acc.outputTokens + item.outputTokens,
                reasoningTokens: acc.reasoningTokens + item.reasoningTokens,
                cacheReadTokens: acc.cacheReadTokens + item.cacheReadTokens,
                cacheWriteTokens: acc.cacheWriteTokens + item.cacheWriteTokens,
                totalTokens: acc.totalTokens + item.totalTokens,
                costUsd: acc.costUsd + item.costUsd,
                turns: acc.turns + item.requests,
              }),
              {
                inputTokens: 0,
                outputTokens: 0,
                reasoningTokens: 0,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                totalTokens: 0,
                costUsd: 0,
                turns: 0,
              },
            );

      return {
        summary,
        rows: rows.map(toUsageView),
        bySource,
        totalWithBuiltins,
      };
    } catch (error) {
      if (error instanceof SessionUsageServiceError) {
        throw new AppError(400, error.reason, error.message);
      }
      throw error;
    }
  }

  async getSessionUsageSummary(
    _context: ApplicationContext,
    request: GetSessionUsageReq,
  ): Promise<SessionTokenUsageSummaryView> {
    try {
      return await this.options.usage.summarizeSession({
        sessionId: request.id,
        ...(request.fromMs !== undefined ? { from: request.fromMs } : {}),
        ...(request.toMs !== undefined ? { to: request.toMs } : {}),
      });
    } catch (error) {
      if (error instanceof SessionUsageServiceError) {
        throw new AppError(400, error.reason, error.message);
      }
      throw error;
    }
  }

  async getPeekContext(
    _context: ApplicationContext,
    request: GetPeekContextReq,
  ): Promise<GetPeekContextResp> {
    try {
      return { context: await this.options.peekContext.getContext(request.id) };
    } catch (error) {
      if (error instanceof PeekContextServiceError) {
        throw new AppError(404, "SESSION_NOT_FOUND", error.message);
      }
      throw error;
    }
  }

  private async readMessages(
    input: MessageQueryInput,
  ): Promise<MessageQueryPage> {
    const repaired = await this.options.maintenance.tryRunExclusive(
      input.sessionId,
      async () => {
        const page = await this.options.messages.list(input);
        return {
          ...page,
          messages: await this.options.staleCompactionRepair.repair(
            input.sessionId,
            page.messages,
          ),
        };
      },
    );
    const page = repaired.acquired
      ? repaired.value
      : await this.options.messages.list(input);
    return {
      ...page,
      messages: await this.options.conversationActions.project({
        sessionId: input.sessionId,
        messages: page.messages,
        mutationActive: this.options.conversationMutation.isActive(
          input.sessionId,
        ),
      }),
    };
  }

  private async toSessionMessageViews(
    sessionId: string,
    messages: readonly DisplayMessageRecord[],
  ): Promise<SessionMessageView[]> {
    const sourceSessionIds = [
      ...new Set(
        messages.flatMap((message) => {
          const sourceSessionId = forkOriginSourceSessionId(message);
          return sourceSessionId ? [sourceSessionId] : [];
        }),
      ),
    ];
    const sourceSessions = this.options.forkOriginSessions
      ? await this.options.forkOriginSessions.getMany(sourceSessionIds)
      : [];
    const sourceTitles = new Map(
      sourceSessions.flatMap((session) =>
        session
          ? [[session.sessionId, session.title ?? session.sessionId] as const]
          : [],
      ),
    );
    return Promise.all(
      messages.map(async (message, index) => {
        const sourceSessionId = forkOriginSourceSessionId(message);
        if (!sourceSessionId) return toSessionMessageView(message);
        const sourceMessageId = await this.resolveForkSourceMessageId(
          sessionId,
          messages,
          index,
        );
        return toSessionMessageView(message, {
          sourceMessageId,
          sourceTitle: sourceTitles.get(sourceSessionId) ?? sourceSessionId,
        });
      }),
    );
  }

  private async resolveForkSourceMessageId(
    sessionId: string,
    messages: readonly DisplayMessageRecord[],
    originIndex: number,
  ): Promise<string> {
    const inPagePrevious = [...messages.slice(0, originIndex)]
      .reverse()
      .find((candidate) => !forkOriginSourceSessionId(candidate));
    const inPageMessageId = displayMessageId(inPagePrevious);
    if (inPageMessageId) return inPageMessageId;

    const originMessageId = displayMessageId(messages[originIndex]);
    if (!originMessageId) return "";
    const previousPage = await this.options.messages.list({
      sessionId,
      before: originMessageId,
      limit: 1,
    });
    return displayMessageId(previousPage.messages.at(-1)) ?? "";
  }

  private async readQueryCollapseViews(
    sessionId: string,
    messages: readonly DisplayMessageRecord[],
  ): Promise<readonly QueryCollapseViewState[]> {
    const queryKeys = queryKeysForMessages(messages);
    if (queryKeys.length === 0) return [];
    try {
      return await this.options.queryCollapse.listByKeys({
        sessionId,
        queryKeys,
      });
    } catch {
      return [];
    }
  }
}

function queryKeysForMessages(
  messages: readonly DisplayMessageRecord[],
): string[] {
  const queryKeys = new Set<string>();
  for (const message of messages) {
    const queryKey = nonEmptyString(
      firstDefined([message.queryKey, message.query_key]),
    );
    if (queryKey) queryKeys.add(queryKey);
  }
  return [...queryKeys];
}

/** Maps the compact persisted Fork relation and derives non-owned presentation fields. */
function forkOriginView(
  message: DisplayMessageRecord,
  derived?: { readonly sourceMessageId: string; readonly sourceTitle: string },
):
  | {
      readonly sourceSessionId: string;
      readonly sourceMessageId: string;
      readonly sourceTitle: string;
    }
  | undefined {
  if (message.kind !== "fork-origin" && message.displayKind !== "fork-origin")
    return undefined;
  const origin = message.forkOrigin;
  if (!isRecord(origin)) return undefined;
  const sourceSessionId = maybeString(
    firstDefined([origin.sourceSessionId, origin.source_session_id]),
  );
  const legacySourceMessageId = maybeString(
    firstDefined([
      origin.sourceDisplayMessageId,
      origin.source_display_message_id,
    ]),
  );
  if (!sourceSessionId) return undefined;
  return {
    sourceSessionId,
    sourceMessageId: derived?.sourceMessageId ?? legacySourceMessageId ?? "",
    sourceTitle:
      derived?.sourceTitle ??
      maybeString(
        firstDefined([
          origin.sourceTitleSnapshot,
          origin.source_title_snapshot,
        ]),
      ) ??
      sourceSessionId,
  };
}

function forkOriginSourceSessionId(
  message: DisplayMessageRecord,
): string | undefined {
  if (message.kind !== "fork-origin" && message.displayKind !== "fork-origin")
    return undefined;
  const origin = message.forkOrigin;
  if (!isRecord(origin)) return undefined;
  return maybeString(
    firstDefined([origin.sourceSessionId, origin.source_session_id]),
  );
}

function displayMessageId(
  message: DisplayMessageRecord | undefined,
): string | undefined {
  return message
    ? maybeString(firstDefined([message.msgId, message.msg_id]))
    : undefined;
}

/** Maps one persisted display message to the generated DesktopService view. */
export function toSessionMessageView(
  message: DisplayMessageRecord,
  forkOriginPresentation?: {
    readonly sourceMessageId: string;
    readonly sourceTitle: string;
  },
): SessionMessageView {
  const forkOrigin = forkOriginView(message, forkOriginPresentation);
  const queryKey = maybeString(
    firstDefined([message.queryKey, message.query_key]),
  );
  return {
    msgId: maybeString(firstDefined([message.msgId, message.msg_id])) ?? "",
    ...(typeof message.editContent === "string" ? { editContent: message.editContent } : {}),
    parentMsgId: maybeString(
      firstDefined([message.parentMsgId, message.parent_msg_id]),
    ),
    turnId: maybeString(firstDefined([message.turnId, message.turn_id])),
    queryKey,
    timestamp: maybeNumber(message.timestamp),
    msgContent: maybeString(
      firstDefined([message.msgContent, message.msg_content]),
    ),
    msgType: maybeNumber(
      firstDefined([
        message.msgType,
        message.msg_type,
        message.messageType,
        message.message_type,
      ]),
    ),
    role: maybeString(message.role),
    thinkingContent: maybeString(
      firstDefined([message.thinkingContent, message.thinking_content]),
    ),
    thinkingDurationMs: maybeNumber(
      firstDefined([message.thinkingDurationMs, message.thinking_duration_ms]),
    ),
    finishReason: maybeString(
      firstDefined([message.finishReason, message.finish_reason]),
    ),
    toolCalls: asArray(
      firstDefined([message.toolCalls, message.tool_calls]),
    ).map(toSessionToolCallView),
    attachments: asArray(message.attachments).map(toAttachmentView),
    usage: toSessionMessageUsageView(message.usage),
    source: maybeString(message.source),
    sourceMessageId: maybeString(
      firstDefined([message.sourceMessageId, message.source_message_id]),
    ),
    kind: maybeString(message.kind),
    ...(isRecord(message.actions)
      ? {
          actions: {
            fork: Boolean(message.actions.fork),
            rewind: Boolean(message.actions.rewind),
          },
        }
      : {}),
    ...(forkOrigin ? { forkOrigin } : {}),
    originJson: toSessionMessageOriginJson(message),
    communicationInfosJson: jsonStringOrString(
      firstDefined([
        message.communicationInfosJson,
        message.communication_infos_json,
        message.communication_infos,
        message.communicationInfos,
      ]),
    ),
    rawJson: toSessionMessageRawJson(message, queryKey),
  };
}

/**
 * The generated view has no slots for request timing, context usage or derived
 * steered provenance. Preserve those facts through the opaque rawJson channel.
 */
function toSessionMessageRawJson(
  message: DisplayMessageRecord,
  queryKey: string | undefined,
): string | undefined {
  const steering = queryCollapseSteeringProjection(queryKey);
  if (steering.steered) return jsonStringOrString({ ...message, ...steering });
  return isRecord(
    firstDefined([message.contextUsage, message.context_usage]),
  ) ||
    (isRecord(message.metadata) && isRecord(message.metadata.contextRewrite)) ||
    isRecord(message.contextRewrite) ||
    (isRecord(message.usage) &&
      (message.usage.request_duration_ms !== undefined ||
        message.usage.decode_duration_ms !== undefined))
    ? jsonStringOrString(message)
    : jsonStringOrString(firstDefined([message.rawJson, message.raw_json]));
}

function toQueryCollapseView(state: QueryCollapseViewState): QueryCollapseView {
  return {
    queryKey: state.queryKey,
    currentTurnId: state.currentTurnId,
    forceExpanded: state.forceExpanded,
    processingStartedAtMs: state.processingStartedAtMs,
    ...(state.processingFinishedAtMs !== undefined
      ? { processingFinishedAtMs: state.processingFinishedAtMs }
      : {}),
  };
}

/** Adapts v2 Cron provenance to the legacy UI origin contract without exposing routing context. */
function toSessionMessageOriginJson(
  message: DisplayMessageRecord,
): string | undefined {
  const explicitOrigin = firstDefined([
    message.originJson,
    message.origin_json,
    message.origin,
  ]);
  if (explicitOrigin !== undefined) return jsonStringOrString(explicitOrigin);
  if (maybeString(message.source) !== "cron") return undefined;

  const sourceContext = firstDefined([
    message.sourceContext,
    message.source_context,
  ]);
  if (!isRecord(sourceContext)) return undefined;
  const cronId = nonEmptyString(
    firstDefined([sourceContext.cronId, sourceContext.cron_id]),
  );
  if (!cronId) return undefined;
  const runId = nonEmptyString(
    firstDefined([sourceContext.runId, sourceContext.run_id]),
  );

  return jsonStringOrString({
    rawMeta: {
      cronId,
      ...(runId ? { runId } : {}),
    },
  });
}

function messageApplicationError(error: MessageQueryServiceError): AppError {
  switch (error.reason) {
    case "session-not-found":
      return new AppError(404, "SESSION_NOT_FOUND", error.message);
    case "cursor-not-found":
      return new AppError(400, "MESSAGE_CURSOR_NOT_FOUND", error.message);
    case "data-corrupt":
      return new AppError(500, "MESSAGE_DATA_CORRUPT", error.message);
  }
}

function inputSummaryApplicationError(
  error: SessionInputSummaryServiceError,
): AppError {
  return new AppError(
    error.reason === "session-not-found" ? 404 : 400,
    error.reason === "session-not-found"
      ? "SESSION_NOT_FOUND"
      : "INVALID_SESSION_INPUT_SUMMARY_PAGINATION",
    error.message,
  );
}

function sourceHistoryApplicationError(
  error: SessionSourceQueryServiceError,
): AppError {
  return new AppError(
    error.reason === "session-not-found" ? 404 : 400,
    error.reason === "session-not-found"
      ? "SESSION_NOT_FOUND"
      : "INVALID_SESSION_SOURCE_PAGINATION",
    error.message,
  );
}

function toSessionSourceRecordView(source: {
  readonly sourceId: string;
  readonly resourceType: string;
  readonly resourceDataJson: string;
  readonly resourceDataVersion: number;
  readonly messageId: string;
  readonly toolCallId: string;
  readonly resourceOrdinal: number;
  readonly createdAtMs: number;
}) {
  return {
    sourceId: source.sourceId,
    resourceType: source.resourceType,
    resourceDataJson: source.resourceDataJson,
    resourceDataVersion: source.resourceDataVersion,
    msgId: source.messageId,
    toolCallId: source.toolCallId,
    resourceOrdinal: source.resourceOrdinal,
    createdAt: source.createdAtMs,
  };
}

function toSessionToolCallView(value: unknown): SessionToolCallView {
  const toolCall = asRecord(value);
  const pluginProvenances = toPluginCapabilityProvenanceViews(
    firstDefined([toolCall.pluginProvenances, toolCall.plugin_provenances]),
  );
  return {
    toolName:
      maybeString(
        firstDefined([toolCall.toolName, toolCall.tool_name, toolCall.name]),
      ) ?? "",
    toolCallId:
      maybeString(
        firstDefined([toolCall.toolCallId, toolCall.tool_call_id, toolCall.id]),
      ) ?? "",
    toolCallStatus: maybeNumber(
      firstDefined([
        toolCall.toolCallStatus,
        toolCall.tool_call_status,
        toolCall.status,
      ]),
    ),
    toolCallArgs: jsonStringOrString(
      firstDefined([
        toolCall.toolCallArgsJson,
        toolCall.tool_call_args_json,
        toolCall.toolCallArgs,
        toolCall.tool_call_args,
        toolCall.input,
      ]),
    ),
    toolCallResultData: jsonStringOrString(
      firstDefined([
        toolCall.toolCallResultDataJson,
        toolCall.tool_call_result_data_json,
        toolCall.toolCallResultData,
        toolCall.tool_call_result_data,
        toolCall.result,
      ]),
    ),
    ...(pluginProvenances ? { pluginProvenances } : {}),
  };
}

function toPluginCapabilityProvenanceViews(
  value: unknown,
): PluginCapabilityProvenance[] | undefined {
  const provenances = asArray(value).flatMap((item) => {
    const provenance = toPluginCapabilityProvenanceView(item);
    return provenance ? [provenance] : [];
  });
  return provenances.length > 0 ? provenances : undefined;
}

function toPluginCapabilityProvenanceView(
  value: unknown,
): PluginCapabilityProvenance | undefined {
  if (!isRecord(value)) return undefined;
  const pluginName = nonEmptyString(
    firstDefined([value.pluginName, value.plugin_name]),
  );
  const pluginVersion = nonEmptyString(
    firstDefined([value.pluginVersion, value.plugin_version]),
  );
  const source = toInstalledPluginSource(value.source);
  const capabilityType = toPluginCapabilityType(
    firstDefined([value.capabilityType, value.capability_type]),
  );
  const capabilityName = nonEmptyString(
    firstDefined([value.capabilityName, value.capability_name]),
  );
  if (
    !pluginName ||
    source === undefined ||
    capabilityType === undefined ||
    !capabilityName
  ) {
    return undefined;
  }
  const iconUrl = nonEmptyString(firstDefined([value.iconUrl, value.icon_url]));
  const darkIconUrl = nonEmptyString(
    firstDefined([value.darkIconUrl, value.dark_icon_url]),
  );
  return {
    pluginName,
    ...(pluginVersion ? { pluginVersion } : {}),
    source,
    capabilityType,
    capabilityName,
    ...(iconUrl ? { iconUrl } : {}),
    ...(darkIconUrl ? { darkIconUrl } : {}),
  };
}

function toInstalledPluginSource(
  value: unknown,
): InstalledPluginSource | undefined {
  if (value === InstalledPluginSource.OFFICIAL || value === "OFFICIAL") {
    return InstalledPluginSource.OFFICIAL;
  }
  if (value === InstalledPluginSource.LOCAL || value === "LOCAL") {
    return InstalledPluginSource.LOCAL;
  }
  return undefined;
}

function toPluginCapabilityType(
  value: unknown,
): PluginCapabilityType | undefined {
  if (value === PluginCapabilityType.APP || value === "APP")
    return PluginCapabilityType.APP;
  if (value === PluginCapabilityType.MCP || value === "MCP")
    return PluginCapabilityType.MCP;
  if (value === PluginCapabilityType.SKILL || value === "SKILL")
    return PluginCapabilityType.SKILL;
  return undefined;
}

function toSessionMessageUsageView(
  value: unknown,
): SessionMessageUsageView | undefined {
  if (!isRecord(value)) return undefined;
  return {
    totalTokens: maybeNumber(
      firstDefined([value.totalTokens, value.total_tokens]),
    ),
    contextWindow: maybeNumber(
      firstDefined([value.contextWindow, value.context_window]),
    ),
    inputTokens: maybeNumber(
      firstDefined([value.inputTokens, value.input_tokens]),
    ),
    outputTokens: maybeNumber(
      firstDefined([value.outputTokens, value.output_tokens]),
    ),
    cacheRead: maybeNumber(firstDefined([value.cacheRead, value.cache_read])),
    cacheWrite: maybeNumber(
      firstDefined([value.cacheWrite, value.cache_write]),
    ),
  };
}

function toAttachmentView(value: unknown): AttachmentView {
  const attachment = asRecord(value);
  const meta = asRecord(attachment.meta);
  const local = asRecord(attachment.local);
  const cloud = asRecord(attachment.cloud);
  const filePath = firstDefined([
    attachment.filePath,
    attachment.file_path,
    local.filePath,
    local.file_path,
  ]);
  const dataUrl = firstDefined([
    attachment.dataUrl,
    attachment.data_url,
    local.dataUrl,
    local.data_url,
  ]);
  const assetId = firstDefined([
    attachment.assetId,
    attachment.asset_id,
    local.assetId,
    local.asset_id,
  ]);
  const desktopPath = firstDefined([
    attachment.desktopPath,
    attachment.desktop_path,
    local.desktopPath,
    local.desktop_path,
  ]);
  const fileName = firstDefined([
    attachment.fileName,
    attachment.file_name,
    meta.fileName,
    meta.file_name,
  ]);
  const mimeType = firstDefined([
    attachment.mimeType,
    attachment.mime_type,
    meta.mimeType,
    meta.mime_type,
  ]);
  return {
    meta: {
      attachmentType: maybeString(
        firstDefined([
          attachment.type,
          meta.attachmentType,
          meta.attachment_type,
        ]),
      ),
      fileName: maybeString(fileName),
      mimeType: maybeString(mimeType),
      sizeBytes: maybeNumber(firstDefined([meta.sizeBytes, meta.size_bytes])),
    },
    local: {
      assetId: maybeString(assetId),
      filePath: maybeString(filePath),
      desktopPath: maybeString(desktopPath),
      dataUrl: displayUrl(dataUrl),
    },
    cloud: {
      url: maybeString(cloud.url),
      dataUrl: displayUrl(firstDefined([cloud.dataUrl, cloud.data_url])),
    },
    previewUrl: displayUrl(
      firstDefined([attachment.previewUrl, attachment.preview_url]),
    ),
    status: maybeString(attachment.status),
  };
}

function displayUrl(value: unknown): string | undefined {
  const url = maybeString(value);
  return isInlineDisplayDataUrl(url) ? undefined : url;
}

function toDriveNode(sessionId: string, file: SessionFileAsset) {
  const metadata = parseAssetMetadata(file.dataJson);
  const driveNodeId = getCloudDriveNodeId({
    path: file.path,
    ...(metadata.driveNodeId ? { driveNodeId: metadata.driveNodeId } : {}),
    ...(metadata.artifactId ? { artifactId: metadata.artifactId } : {}),
  });
  const name = file.name?.trim() || fileBasename(file.path);
  const assetType = file.assetType ?? undefined;
  return {
    nodeId:
      driveNodeId ??
      (isCommitIdTransportId(file.path) ? file.path.slice(10) : ""),
    nodeType: DriveNodeType.File,
    parentId: "",
    name,
    fileExt: fileExtension(file.name || "") || fileExtension(file.path),
    category: deriveCategory({ path: file.path, name, type: assetType }),
    mimeType:
      inferAssetMimeType({ path: file.path, name, type: assetType }) ?? "",
    cdnUrl: "",
    source: DriveNodeSource.AgentDeliverable,
    sessionId,
    createdAt: file.messageCreatedAtMs,
    updatedAt: file.messageCreatedAtMs,
    path: file.path,
  };
}

function toUsageView(row: SessionUsageRow): SessionTokenUsageRowView {
  return {
    id: row.id,
    sessionId: row.sessionId,
    agentName: row.agentName,
    frameworkType: row.frameworkType,
    ...(row.turnId ? { turnId: row.turnId } : {}),
    ...(row.model ? { model: row.model } : {}),
    ts: row.ts,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    reasoningTokens: row.reasoningTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    ...(row.costUsd !== null ? { costUsd: row.costUsd } : {}),
    ...(row.raw !== null ? { rawJson: row.raw } : {}),
  };
}

function deriveCategory(input: {
  readonly path: string;
  readonly name: string;
  readonly type?: string;
}): string {
  const type = input.type?.trim().toLowerCase() ?? "";
  if (type === "website") return "website";
  const kind = deriveMediaKind(input);
  if (kind === "image") return "images";
  if (kind === "video") return "videos";
  if (kind === "audio") return "audio";
  const extension = fileExtension(input.name) || fileExtension(input.path);
  if (matchesFileCategory(PRESENTATION_TYPES, extension, type)) return "ppt";
  if (matchesFileCategory(SPREADSHEET_TYPES, extension, type)) return "excel";
  if (matchesFileCategory(DOCUMENT_TYPES, extension, type)) return "documents";
  return "";
}

function parseAssetMetadata(raw: string): {
  readonly driveNodeId?: string;
  readonly artifactId?: string;
} {
  try {
    const value = JSON.parse(raw) as unknown;
    if (!isRecord(value)) return {};
    const driveNodeId = maybeString(
      firstDefined([value.driveNodeId, value.drive_node_id]),
    );
    const artifactId = maybeString(
      firstDefined([value.artifactId, value.artifact_id]),
    );
    return {
      ...(driveNodeId ? { driveNodeId } : {}),
      ...(artifactId ? { artifactId } : {}),
    };
  } catch {
    return {};
  }
}

function fileBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/gu, "/");
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

function fileExtension(nameOrPath: string): string {
  const base = fileBasename(
    nameOrPath.split("#")[0]?.split("?")[0] ?? nameOrPath,
  );
  const dot = base.lastIndexOf(".");
  return dot > 0 && dot < base.length - 1
    ? base.slice(dot + 1).toLowerCase()
    : "";
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function firstDefined(values: readonly unknown[]): unknown {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

const PRESENTATION_TYPES = new Set(["ppt", "pptx", "key"]);
const SPREADSHEET_TYPES = new Set(["xls", "xlsx", "csv", "tsv"]);
const DOCUMENT_TYPES = new Set([
  "doc",
  "docx",
  "pdf",
  "txt",
  "md",
  "markdown",
  "html",
  "htm",
]);

function matchesFileCategory(
  values: ReadonlySet<string>,
  extension: string,
  type: string,
): boolean {
  return values.has(extension) || values.has(type);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function maybeString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  const stringValue = maybeString(value)?.trim();
  return stringValue || undefined;
}

function maybeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function jsonStringOrString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return undefined;
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/**
 * Wire bounds for Session history pages, derived from the daemon RPC
 * transport (`MAX_INBOUND_FRAME_BYTES`, mcoded protocol.ts = 8 MiB): a
 * serialized response crossing that limit is invisible to the client — the
 * inbound-frame guard destroys the connection, so a huge history read dies
 * as "connection lost"/"Internal error" instead of a diagnosable error.
 * Pages are therefore bounded HERE. This is a transport framing bound, not a
 * data policy: the durable history stays byte-complete, bounded views carry
 * explicit markers, and the full entry remains fetchable per id
 * (getSessionSourceDetail / getToolDetail).
 */
const HISTORY_PAGE_WIRE_BUDGET_BYTES = 6 * 1024 * 1024;
/** A single view above this is projected bounded; one bounded view always fits the page budget. */
const HISTORY_ENTRY_WIRE_CAP_BYTES = 1024 * 1024;
/** Strings above this inside a bounded view are replaced with markers. */
const HISTORY_STRING_WIRE_CAP_BYTES = 64 * 1024;
const HISTORY_STRING_PREVIEW_BYTES = 2 * 1024;

/**
 * Trim the chronological page to the wire budget, keeping the NEWEST entries
 * (history readers start at the newest; `before` paging walks backwards).
 * Returns the kept views and how many OLDEST records were dropped, so the
 * caller can align raw-record slices and recompute the cursor.
 */
export function fitSessionMessageViewsToWireBudget(views: SessionMessageView[]): {
  readonly views: SessionMessageView[];
  readonly droppedCount: number;
} {
  if (views.length === 0) return { views, droppedCount: 0 };
  const bounded = views.map((view) =>
    wireBytesOfSessionMessageView(view) > HISTORY_ENTRY_WIRE_CAP_BYTES
      ? (boundSessionMessageView(view) as SessionMessageView)
      : view,
  );
  let keptBytes = 0;
  let keepFrom = 0;
  // Walk newest-first (views are chronological, oldest first) and keep the
  // newest suffix that fits the budget.
  for (let index = bounded.length - 1; index >= 0; index -= 1) {
    const size = wireBytesOfSessionMessageView(bounded[index]!);
    if (keptBytes + size > HISTORY_PAGE_WIRE_BUDGET_BYTES && index < bounded.length - 1) {
      keepFrom = index + 1;
      break;
    }
    keptBytes += size;
    keepFrom = index;
  }
  return { views: bounded.slice(keepFrom), droppedCount: keepFrom };
}

function wireBytesOfSessionMessageView(view: SessionMessageView): number {
  return Buffer.byteLength(JSON.stringify(view), 'utf8');
}

/**
 * Bounded wire projection of one oversized view: every string over the
 * string cap becomes an explicit marker (JSON, so string-typed fields keep
 * parsing client-side). Called only for views already over the entry cap, so
 * ordinary history passes through byte-for-byte unchanged.
 */
function boundSessionMessageView(view: unknown): unknown {
  return boundWireStrings(view);
}

export function boundWireStrings(value: unknown): unknown {
  if (typeof value === 'string') {
    const bytes = Buffer.byteLength(value, 'utf8');
    if (bytes <= HISTORY_STRING_WIRE_CAP_BYTES) return value;
    return JSON.stringify({
      wire_truncated: true,
      bytes,
      preview: value.slice(0, HISTORY_STRING_PREVIEW_BYTES),
    });
  }
  if (Array.isArray(value)) return value.map((item) => boundWireStrings(item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        boundWireStrings(item),
      ]),
    );
  }
  return value;
}

/**
 * The served page's continuation cursor. When the budget dropped the oldest
 * records, the repository cursor (which anchors at the FULL read's oldest
 * message) would SKIP the dropped entries on the next request — recompute it
 * from the last kept view so paging continues coherently from what the
 * client actually received.
 */
export function servedNextCursor(
  page: MessageQueryPage,
  droppedCount: number,
  views: SessionMessageView[],
): string | undefined {
  if (droppedCount > 0) return views[0]?.msgId;
  return page.nextCursor;
}

function servedHasMore(page: MessageQueryPage, droppedCount: number): boolean {
  return droppedCount > 0 ? true : page.hasMore;
}
