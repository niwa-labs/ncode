import {
  isTurnCompactionMessage,
  responseUsageFromMessage,
  sumResponseUsage,
  upsertResponseUsage,
} from "../application/response-usage.js";
import type { TuiTurnRunOutcome } from "../application/turn-run-outcome.js";
import type {
  TuiConfigurationPort,
  TuiInspectionPort,
  TuiSession,
  TuiSessionPort,
} from "../runtime/port.js";
import type { TuiModel, TuiSessionUsageRow } from "../types/runtime-models.js";
import type {
  ExecModelIdentity,
  ExecModelReplacement,
  ExecResult,
  ExecTokenUsage,
} from "./contract.js";
import { loadTurnHistory } from "../application/turn-execution-facts.js";

/** What reading a Turn's model and usage needs from the Runtime. */
export type ExecutionFactsRuntime = Pick<TuiSessionPort, "listMessagePage"> &
  Pick<TuiInspectionPort, "getSessionUsage"> &
  Pick<TuiConfigurationPort, "listModels">;

export type ModelReplacementFactsRuntime = Pick<TuiInspectionPort, "getSessionUsage"> &
  Pick<TuiConfigurationPort, "listModels">;

export interface RequestedModelReference {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
}

export type ExecutionFacts = Pick<
  ExecResult,
  | "model"
  | "requestedModel"
  | "modelReplacement"
  | "usage"
  | "usageSource"
  | "usageIncomplete"
>;

export type ModelReplacementFacts = Pick<
  ExecResult,
  "requestedModel" | "modelReplacement"
>;

export function sessionExplicitModel(
  session: Pick<TuiSession, "model"> | undefined,
): RequestedModelReference | undefined {
  const providerId = session?.model?.providerId?.trim();
  const modelId = session?.model?.modelId?.trim();
  if (!providerId || !modelId) return undefined;
  const variant = session?.model?.variant;
  return {
    providerId,
    modelId,
    ...(variant !== undefined ? { variant } : {}),
  };
}

/**
 * The model that answered and the token usage of one Turn, read from the
 * Runtime within a one second budget. Shared by `exec` and the ACP prompt
 * response so both report the same numbers.
 */
export async function resolveExecutionFacts(
  runtime: ExecutionFactsRuntime,
  sessionId: string,
  turnId: string,
  outcome: Pick<TuiTurnRunOutcome, "status" | "model" | "usage" | "usageResponses" | "usageIncomplete">,
  requestedModel?: RequestedModelReference,
): Promise<ExecutionFacts> {
  // Diagnostics must not hold the terminal result open when an inspection RPC stalls.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1_000);
  const [usage, models, history] = await Promise.all([
    readExecutionFact(
      () => runtime.getSessionUsage(sessionId),
      undefined,
      controller.signal,
    ),
    readExecutionFact(
      () => runtime.listModels(sessionId),
      [],
      controller.signal,
    ),
    readExecutionFact(
      () => loadTurnHistory(runtime, sessionId, turnId, controller.signal),
      undefined,
      controller.signal,
    ),
  ]).finally(() => clearTimeout(timer));
  const rows = selectMainTurnUsageRows(usage?.rows, turnId);
  const model = resolveActualModel(rows, models, outcome);
  const requestedIdentity = requestedModel
    ? resolveModelIdentity(
        `${requestedModel.providerId}/${requestedModel.modelId}`,
        models,
        requestedModel.variant,
      )
    : undefined;
  const modelReplacement =
    requestedModel && requestedIdentity && model
      ? buildModelReplacement(requestedModel, requestedIdentity, model, models)
      : undefined;
  const responses = [...(outcome.usageResponses ?? [])];
  const historyIds = new Set<string>();
  for (const message of history?.messages ?? []) {
    const response = responseUsageFromMessage(message, turnId);
    if (!response) continue;
    if (response.messageId) historyIds.add(response.messageId);
    // Unidentified history cannot be reconciled against stream delivery safely.
    if (response.messageId) upsertResponseUsage(responses, response);
  }
  const responseSummary = sumResponseUsage(responses);
  const responseUsage = toExecTokenUsage(
    responseSummary.usage ?? outcome.usage,
  );
  const tokenUsage = responseUsage ?? sumUsageRows(rows);
  const usageIncomplete =
    outcome.status !== "succeeded" ||
    outcome.usageIncomplete === true ||
    !history?.complete ||
    history.messages.some((message) =>
      isTurnCompactionMessage(message, turnId),
    ) ||
    responseSummary.usageIncomplete ||
    (responseUsage !== undefined && responseUsage.totalTokens === undefined) ||
    responses.length === 0 ||
    responses.some(
      (response) =>
        !response.messageId ||
        !historyIds.has(response.messageId) ||
        !toExecTokenUsage(response.usage) ||
        response.usageIncomplete,
    ) ||
    (history?.messages.some((message) => {
      const response = responseUsageFromMessage(message, turnId);
      return response !== undefined && !response.messageId;
    }) ??
      false);
  return {
    ...(model ? { model } : {}),
    ...(requestedIdentity ? { requestedModel: requestedIdentity } : {}),
    ...(modelReplacement ? { modelReplacement } : {}),
    ...(tokenUsage ? { usage: tokenUsage } : {}),
    usageSource: responseUsage
      ? "completed_responses"
      : tokenUsage
        ? "analytics_fallback"
        : "unavailable",
    usageIncomplete: !responseUsage || usageIncomplete,
  };
}

export async function resolveModelReplacementFacts(
  runtime: ModelReplacementFactsRuntime,
  sessionId: string,
  turnId: string,
  outcome: Pick<TuiTurnRunOutcome, "model">,
  requestedModel?: RequestedModelReference,
): Promise<ModelReplacementFacts> {
  if (!requestedModel) return {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1_000);
  const [usage, models] = await Promise.all([
    readExecutionFact(
      () => runtime.getSessionUsage(sessionId),
      undefined,
      controller.signal,
    ),
    readExecutionFact(
      () => runtime.listModels(sessionId),
      [],
      controller.signal,
    ),
  ]).finally(() => clearTimeout(timer));
  const rows = selectMainTurnUsageRows(usage?.rows, turnId);
  const actual = resolveActualModel(rows, models, outcome);
  const requestedIdentity = resolveModelIdentity(
    `${requestedModel.providerId}/${requestedModel.modelId}`,
    models,
    requestedModel.variant,
  );
  if (!actual || !requestedIdentity) {
    return requestedIdentity ? { requestedModel: requestedIdentity } : {};
  }
  const modelReplacement = buildModelReplacement(
    requestedModel,
    requestedIdentity,
    actual,
    models,
  );
  return {
    requestedModel: requestedIdentity,
    ...(modelReplacement ? { modelReplacement } : {}),
  };
}

function selectMainTurnUsageRows(
  rows: readonly TuiSessionUsageRow[] | undefined,
  turnId: string,
): TuiSessionUsageRow[] {
  return (rows ?? []).filter((row) => row.turnId === turnId && !isAuxiliaryUsageRow(row));
}

function isAuxiliaryUsageRow(row: TuiSessionUsageRow): boolean {
  const framework = row.frameworkType?.trim().toLowerCase();
  if (framework === "advisor") return true;
  if (row.turnId?.endsWith(":advisor")) return true;
  return false;
}

function resolveActualModel(
  rows: readonly TuiSessionUsageRow[],
  models: readonly TuiModel[],
  outcome: Pick<TuiTurnRunOutcome, "model">,
): ExecModelIdentity | undefined {
  const actualModel = [...rows]
    .reverse()
    .find((row) => row.model?.trim())
    ?.model?.trim();
  const fallbackModel = outcome.model
    ? `${outcome.model.providerId}/${outcome.model.modelId}`
    : undefined;
  const selectedModel = models.find((candidate) => candidate.selected === true);
  const selectedReference = selectedModel
    ? `${selectedModel.providerId}/${selectedModel.modelId}`
    : undefined;
  return resolveModelIdentity(
    actualModel ?? fallbackModel ?? selectedReference,
    models,
    outcome.model?.variant,
  );
}

export function buildModelReplacement(
  requested: RequestedModelReference,
  requestedIdentity: ExecModelIdentity,
  actual: ExecModelIdentity,
  models: readonly TuiModel[],
): ExecModelReplacement | undefined {
  if (
    requested.providerId === actual.providerId &&
    requested.modelId === actual.modelId
  ) {
    return undefined;
  }
  const inCatalog = models.some(
    (candidate) =>
      candidate.providerId === requested.providerId &&
      candidate.modelId === requested.modelId,
  );
  return {
    requestedModel: requestedIdentity,
    actualModel: actual,
    tier: inCatalog ? "runtime_selection" : "runtime_fallback",
    reason: inCatalog
      ? "runtime_selected_different_effective_model"
      : "requested_model_not_in_runtime_catalog",
  };
}

function readExecutionFact<T>(
  read: () => Promise<T>,
  fallback: T,
  signal: AbortSignal,
): Promise<T> {
  return new Promise((resolveFact) => {
    const finish = (value: T) => {
      signal.removeEventListener("abort", abort);
      resolveFact(value);
    };
    const abort = () => finish(fallback);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) return abort();
    void Promise.resolve()
      .then(read)
      .then(finish, () => finish(fallback));
  });
}

function resolveModelIdentity(
  reference: string | undefined,
  models: readonly TuiModel[],
  requestedVariant: string | undefined,
): ExecModelIdentity | undefined {
  const separator = reference?.indexOf("/") ?? -1;
  if (!reference || separator <= 0 || separator === reference.length - 1)
    return undefined;
  const providerId = reference.slice(0, separator);
  const modelId = reference.slice(separator + 1);
  const catalog = models.find(
    (candidate) =>
      candidate.providerId === providerId && candidate.modelId === modelId,
  );
  return {
    providerId,
    modelId,
    ...(catalog?.variant !== undefined
      ? { variant: catalog.variant }
      : requestedVariant !== undefined
        ? { variant: requestedVariant }
        : {}),
    ...(catalog?.providerSource
      ? { providerSource: catalog.providerSource }
      : {}),
    ...(catalog?.providerKind ? { providerKind: catalog.providerKind } : {}),
    ...(catalog?.apiFormat ? { protocol: catalog.apiFormat } : {}),
  };
}

function sumUsageRows(
  rows: readonly TuiSessionUsageRow[],
): ExecTokenUsage | undefined {
  // Analytics has row identity, not response identity: it is only a partial fallback.
  const identified = new Map<number, TuiSessionUsageRow>();
  const anonymous: TuiSessionUsageRow[] = [];
  for (const row of rows) {
    if (row.id === undefined) anonymous.push(row);
    else identified.set(row.id, row);
  }
  const uniqueRows = [...identified.values(), ...anonymous];
  const usage = {
    ...sumUsageField(uniqueRows, "inputTokens"),
    ...sumUsageField(uniqueRows, "outputTokens"),
    ...sumUsageField(uniqueRows, "reasoningTokens"),
    ...sumUsageField(uniqueRows, "cacheReadTokens"),
    ...sumUsageField(uniqueRows, "cacheWriteTokens"),
  };
  return toExecTokenUsage(usage);
}

export function toExecTokenUsage(
  value: ExecTokenUsage | undefined,
): ExecTokenUsage | undefined {
  if (!value) return undefined;
  const usage = { ...value };
  delete usage.totalTokens;
  const input = usage.inputTokens;
  const output = usage.outputTokens;
  // Cache reads and writes are billed tokens the model processed, so they count.
  // Reasoning is not added: it is already part of the output bucket.
  const total =
    (input ?? 0) + (output ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  return Object.keys(usage).length === 0
    ? undefined
    : {
        ...usage,
        ...((input !== undefined || output !== undefined) &&
        Number.isFinite(total)
          ? { totalTokens: total }
          : {}),
      };
}

function sumUsageField(
  rows: readonly TuiSessionUsageRow[],
  key: keyof ExecTokenUsage,
): Partial<ExecTokenUsage> {
  const values = rows
    .map((row) => row[key as keyof TuiSessionUsageRow])
    .filter(
      (value): value is number =>
        typeof value === "number" && Number.isFinite(value) && value >= 0,
    );
  const sum = values.reduce((accumulated, value) => accumulated + value, 0);
  return values.length > 0 && Number.isFinite(sum) ? { [key]: sum } : {};
}
