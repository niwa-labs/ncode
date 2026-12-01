import { resolve } from "node:path";

import { createLogger } from "@mavis/logging";
import type { TuiAttachment } from "../application/invocation.js";
import { TuiRunCoordinator } from "../application/run-coordinator.js";
import type { TuiTurnRunOutcome } from "../application/turn-run-outcome.js";
import { createTuiTurnId } from "../application/turn-id.js";
import type {
  TuiBackgroundTaskCapability,
  TuiConfigurationPort,
  TuiConversationPort,
  TuiActiveRunControlPort,
  TuiInspectionPort,
  TuiInteractionPort,
  TuiSession,
  TuiSessionPort,
  TuiSessionTurnPort,
} from "../runtime/port.js";
import {
  BACKGROUND_DELIVERY_DRAIN_TIMEOUT_NOTE,
  waitForBackgroundDeliveryDrain,
  type PendingBackgroundWork,
} from "./background-drain.js";
import {
  exitCodeForExecError,
  exitCodeForExecResult,
  MINIMAX_CODE_EXEC_EXIT_CODES,
  TuiExecError,
} from "./exit-policy.js";
import {
  createHeadlessOutputEncoder,
  createNodeStreamWriter,
  writeHeadlessLastMessage,
  type TuiExecFormat,
  type TuiHeadlessOutputEncoder,
  type TuiOutputWrite,
} from "./output.js";
import type { TuiPermissionPolicy } from "./invocation.js";
import {
  ADVISOR_AUTO_ENABLE_NOTICE,
  parseHeadlessAdvisorOverride,
  parseHeadlessModelOverride,
  resolveHeadlessModelSelection,
} from "./model-selection.js";
import { TuiFailure } from "../failure.js";
import {
  formatTuiExecFailure,
  formatTuiExecResultFailure,
} from "./error-presentation.js";
import { MINIMAX_CODE_DEFAULT_AGENT_NAME } from "../product-context.js";
import { requireTuiAgentAccess } from "../application/login-gate.js";
import { formatTuiActionFailure } from "../user-facing-failure.js";
import { isTuiInternalSubagentSession } from "../runtime/delegation.js";
import { ExecRunSupervisor } from "./supervisor.js";
import {
  resolveExecutionFacts,
  resolveModelReplacementFacts,
  sessionExplicitModel,
} from "./execution-facts.js";
import {
  createExecResult,
  validateExecOutput,
  type ExecAdvisorCallRecord,
  type ExecAdvisorSummary,
  type ExecModelReplacement,
  type ExecResult,
} from "./contract.js";
import { ExecEventProjector } from "./events.js";
import {
  createPassingReviewResult,
  parseTuiReviewResult,
  renderReviewResultText,
  reviewOutcomeFromOrigin,
  type ReviewResultV1,
  type TuiReviewOutcome,
} from "../review/result.js";
import type { TuiStreamEvent } from "../runtime/stream-events.js";
import { ExecDiagnostics, outputSchemaHash } from "./diagnostics.js";
import { waitForExecSettlement } from "./settlement.js";
import { ExecProgress } from "./progress.js";

/**
 * mcode:tui lifecycle (spec §4: `mcode:<package>`): termination of the headless
 * exec process. The exit code is final only after the runtime shutdown settles,
 * so the event is emitted here — at the single point where the process result
 * exists — and nowhere else.
 */
const log = createLogger("mcode:tui");

/** §5.4 №20: how long exec stays alive for pending completion notices. */
const DEFAULT_BACKGROUND_DELIVERY_DRAIN_TIMEOUT_MS = 300_000;

export interface TuiExecInput {
  prompt: string;
  workspaceDir: string;
  version: string;
  attachments?: readonly TuiAttachment[];
  format?: TuiExecFormat;
  model?: string;
  advisor?: string;
  effort?: string;
  sessionId?: string;
  continueSession?: boolean;
  permission?: TuiPermissionPolicy;
  timeoutMs?: number;
  maxSteps?: number;
  outputSchema?: Readonly<Record<string, unknown>>;
  outputLastMessagePath?: string;
  reviewRequest?: { readonly scope: "local_changes" };
  diagnosticsDir?: string;
  /**
   * Bound for the §5.4 №20 background-delivery drain after the Turn ends.
   * Defaults to five minutes; an expired bound exits with the explicit
   * daemon-mode policy note (never a silently dropped completion notice).
   */
  backgroundDeliveryDrainTimeoutMs?: number;
  /**
   * Whether THIS process hosts the runtime that owes the wake. Embedded exec
   * (the default) owns it and drains before exit; a daemon-mode thin client
   * does NOT — the mcoded daemon keeps running and performs the wake itself,
   * so the client must not wait for someone else's background work.
   */
  ownsBackgroundWake?: boolean;
}

export type TuiHeadlessRuntime = Pick<
  TuiSessionPort,
  "createSession" | "getSession" | "listSessionPage" | "listMessagePage"
> &
  TuiConversationPort &
  TuiSessionTurnPort &
  TuiActiveRunControlPort &
  Pick<TuiInspectionPort, "getSessionUsage"> &
  Pick<
    TuiInteractionPort,
    "getPendingQuestionnaire" | "listPendingPermissions"
  > &
  Pick<
    TuiConfigurationPort,
    | "getAccountStatus"
    | "listModels"
    | "selectSessionAdvisor"
    | "getAdvisorEnabled"
    | "setAdvisorEnabled"
  > &
  // Lifetime projection (§5.4 №20): the drain reads owned background work
  // (all kinds, subagents included) before the process may exit.
  Partial<Pick<TuiBackgroundTaskCapability, "listBackgroundTasks">>;

export interface TuiExecDependencies {
  runtime: TuiHeadlessRuntime;
  stdout?: TuiOutputWrite;
  stderr?: TuiOutputWrite;
  shutdown: () => Promise<void | boolean>;
  signal?: AbortSignal;
  processRef?: Pick<NodeJS.Process, "once" | "off">;
  createTurnId?: () => string;
}

export async function runTuiExec(
  input: TuiExecInput,
  dependencies: TuiExecDependencies,
): Promise<number> {
  const stdout = dependencies.stdout ?? createNodeStreamWriter(process.stdout);
  const stderr = dependencies.stderr ?? createNodeStreamWriter(process.stderr);
  const processRef = dependencies.processRef ?? process;
  const createTurnId = dependencies.createTurnId ?? createTuiTurnId;
  let exitCode: number = MINIMAX_CODE_EXEC_EXIT_CODES.internal;
  let streamOutputFailure: unknown;
  let terminal:
    | {
        readonly encoder: TuiHeadlessOutputEncoder;
        result: ExecResult;
        readonly lastMessage?: {
          readonly filePath: string;
          readonly answer: string;
        };
      }
    | undefined;
  const diagnostics: string[] = [];
  let evidence: ExecDiagnostics | undefined;
  let answerSelection: Readonly<Record<string, unknown>> = {};
  let executionMetadata: Readonly<Record<string, unknown>> = {};
  let stoppedForRecovery = false;
  let originalAnswer: string | null | undefined;
  const progress = input.diagnosticsDir
    ? new ExecProgress((event) =>
        evidence?.record({ ...executionMetadata, ...event }),
      )
    : undefined;
  const startedAt = Date.now();
  const supervisor = new ExecRunSupervisor(dependencies.runtime);
  const coordinator = new TuiRunCoordinator(supervisor.conversationPort(), {
    ...(input.diagnosticsDir
      ? {
          onAnswerSelection: (event: Readonly<Record<string, unknown>>) => {
            answerSelection = event;
            evidence?.record(event);
          },
        }
      : {}),
  });
  let reviewTerminal:
    | { readonly outcome: TuiReviewOutcome; readonly content: string }
    | undefined;

  let cancelled = dependencies.signal?.aborted ?? false;
  const cancel = () => {
    cancelled = true;
    void coordinator.abort();
  };
  const assertNotCancelled = () => {
    if (cancelled)
      throw new TuiExecError("cancelled", "Execution was cancelled.");
  };
  dependencies.signal?.addEventListener("abort", cancel, { once: true });
  processRef.once("SIGINT", cancel);
  processRef.once("SIGTERM", cancel);
  processRef.once("SIGHUP", cancel);
  try {
    assertNotCancelled();
    if (input.diagnosticsDir) {
      evidence = await ExecDiagnostics.create(input.diagnosticsDir, (warning) =>
        diagnostics.push(warning),
      );
      assertNotCancelled();
    }
    const loginModel = input.model ? parseHeadlessModelOverride(input.model) : undefined;
    await requireTuiAgentAccess(
      dependencies.runtime, input.sessionId, undefined, undefined,
      loginModel ? { model: loginModel } : undefined,
    );
    assertNotCancelled();
    const session = await resolveSession(
      input,
      dependencies.runtime,
      assertNotCancelled,
    );
    assertNotCancelled();
    await assertSessionHasNoPendingInteraction(dependencies.runtime, session);
    assertNotCancelled();
    const model = await resolveHeadlessModelSelection({
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      session,
      runtime: dependencies.runtime,
    });
    const requestedModel = model
      ? {
          providerId: model.providerId,
          modelId: model.modelId,
          ...(model.variant !== undefined ? { variant: model.variant } : {}),
        }
      : sessionExplicitModel(session);
    assertNotCancelled();
    if (input.advisor !== undefined) {
      await applyHeadlessAdvisorSelection({
        advisor: input.advisor,
        sessionId: session.sessionId,
        runtime: dependencies.runtime,
        stderr,
      });
      assertNotCancelled();
    }
    const advisorTracker = new ExecAdvisorTracker();
    const turnId = createTurnId();
    const runId = `exec_${turnId}`;
    executionMetadata = {
      version: input.version,
      sessionId: session.sessionId,
      turnId,
      runId,
      startedAt,
      schemaHash: outputSchemaHash(input.outputSchema),
    };
    evidence?.execution(executionMetadata);
    evidence?.record({
      kind: "execution_started",
      sessionId: session.sessionId,
      turnId,
    });
    const encoder = createHeadlessOutputEncoder(
      input.format ?? "text",
      stdout,
      {
        ...(input.format === "stream-json"
          ? {
              eventProjector: new ExecEventProjector({
                runId,
                sessionId: session.sessionId,
                turnId,
                resumed: Boolean(input.sessionId || input.continueSession),
              }),
            }
          : {}),
      },
    );
    const execution = await coordinator.execute(
      {
        turnId,
        session: Promise.resolve(session),
        content: input.prompt,
        workspace: input.workspaceDir,
        version: input.version,
        ...(evidence ? { executionDiagnostics: true } : {}),
        ...(input.attachments && input.attachments.length > 0
          ? { attachments: input.attachments }
          : {}),
        ...(model ? { model } : {}),
        ...(input.reviewRequest ? { reviewRequest: input.reviewRequest } : {}),
        ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
        ...(input.timeoutMs !== undefined || input.maxSteps !== undefined
          ? {
              policy: {
                ...(input.timeoutMs !== undefined
                  ? { timeoutMs: input.timeoutMs }
                  : {}),
                ...(input.maxSteps !== undefined
                  ? { maxSteps: input.maxSteps }
                  : {}),
                requireAnswer: true,
              },
            }
          : { policy: { requireAnswer: true } }),
      },
      async (event) => {
        let reviewOutcome: TuiReviewOutcome | undefined;
        if (event.type === "message") {
          reviewOutcome = reviewOutcomeFromOrigin(event.message.origin);
          if (reviewOutcome) {
            reviewTerminal = {
              outcome: reviewOutcome,
              content: event.message.content ?? "",
            };
          }
        }
        progress?.observe(event);
        advisorTracker.observe(event);
        if (event.type === "session-status") {
          evidence?.record({ kind: "session_status", status: event.status });
        } else if (
          event.type === "message" &&
          event.message.role === "assistant"
        ) {
          evidence?.record({
            kind: "assistant_completed",
            messageId: event.message.id,
            finishReason: event.message.finishReason,
            requestDurationMs: event.message.usage?.requestDurationMs,
          });
        }
        try {
          await encoder.event(
            projectHeadlessReviewStreamEvent(event, reviewOutcome),
          );
        } catch (error) {
          streamOutputFailure ??= error;
          void coordinator.abort();
          throw error;
        }
      },
    );
    if (streamOutputFailure) throw streamOutputFailure;
    let outcome = toHeadlessOutcome(execution.outcome);
    let reviewResult: ReviewResultV1 | undefined;
    if (input.reviewRequest && outcome.status === "succeeded") {
      const projected = projectHeadlessReviewResult(reviewTerminal);
      if ("error" in projected) {
        outcome = {
          ...outcome,
          status: "failed",
          answer: null,
          error: projected.error,
        };
      } else {
        reviewResult = projected.result;
      }
    }
    originalAnswer = outcome.answer;
    const validation =
      outcome.status === "succeeded"
        ? validateExecOutput(outcome.answer, input.outputSchema)
        : undefined;
    const collectFullFacts = isMachineFormat(input.format) || Boolean(evidence);
    const facts = collectFullFacts
      ? await resolveExecutionFacts(
          dependencies.runtime,
          session.sessionId,
          turnId,
          outcome,
          requestedModel,
        )
      : {};
    const modelReplacement =
      facts.modelReplacement ??
      (!collectFullFacts && requestedModel
        ? (
            await resolveModelReplacementFacts(
              dependencies.runtime,
              session.sessionId,
              turnId,
              outcome,
              requestedModel,
            )
          ).modelReplacement
        : undefined);
    if (modelReplacement) {
      diagnostics.push(formatModelReplacementWarning(modelReplacement));
    }
    const resultOptions = {
      runId,
      ...(validation ? { validation } : {}),
      ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
      ...(facts.model
        ? {
            model: {
              ...facts.model,
              ...(input.outputSchema && outcome.status === "succeeded"
                ? { structuredOutputMode: "native_strict" as const }
                : {}),
            },
          }
        : {}),
      ...(facts.requestedModel ? { requestedModel: facts.requestedModel } : {}),
      ...(modelReplacement ? { modelReplacement } : {}),
      ...(facts.usage
        ? { usage: facts.usage, usageTotalIncludesCacheRead: true as const }
        : {}),
      ...("usageSource" in facts
        ? {
            usageSource: facts.usageSource,
            usageIncomplete: facts.usageIncomplete,
          }
        : {}),
      ...(advisorTracker.summary() ? { advisor: advisorTracker.summary() } : {}),
    };
    const execResult = createExecResult(outcome, resultOptions);
    const result: ExecResult = reviewResult
      ? { ...execResult, output: reviewResult }
      : execResult;
    if (evidence && result.status === "timeout") {
      stoppedForRecovery = await waitForExecSettlement(
        dependencies.runtime,
        session.sessionId,
      );
      evidence.record({ kind: "stop_confirmed", stopped: stoppedForRecovery });
    }
    executionMetadata = {
      ...executionMetadata,
      model: facts.model,
      status: result.status,
      durationMs: result.durationMs,
    };
    if (result.status !== "succeeded") {
      evidence?.failure(outcome.answer, {
        ...progress?.summary(),
        ...answerSelection,
        error: result.error,
        status: result.status,
        ...(validation && !validation.ok
          ? { validationKind: validation.kind }
          : {}),
      });
    }
    terminal = {
      encoder,
      result,
      ...(result.status === "succeeded" && input.outputLastMessagePath
        ? {
            lastMessage: {
              filePath: input.outputLastMessagePath,
              answer: reviewResult
                ? renderReviewResultText(reviewResult)
                : (outcome.answer ?? ""),
            },
          }
        : {}),
    };
    // §5.4 №20 (headless lifetime): the Turn ended while the session may own
    // background work whose automatic completion notice was promised. The
    // process stays alive until that notice is delivered and the wake Turn it
    // activated has finished; an expired bound leaves an explicit policy note
    // instead of a silently dropped promise.
    if (!cancelled && input.ownsBackgroundWake !== false) {
      const drain = await waitForBackgroundDeliveryDrain({
        runtime: dependencies.runtime,
        sessionId: session.sessionId,
        timeoutMs:
          input.backgroundDeliveryDrainTimeoutMs ??
          DEFAULT_BACKGROUND_DELIVERY_DRAIN_TIMEOUT_MS,
        signal: dependencies.signal,
        onPending: (pending: PendingBackgroundWork) => {
          evidence?.record({ kind: "background_delivery_drain_started", ...pending });
        },
      });
      if (drain === "timeout" || drain === "unreadable") {
        diagnostics.push(`${BACKGROUND_DELIVERY_DRAIN_TIMEOUT_NOTE}\n`);
      }
    }
  } catch (error) {
    const normalized = normalizeRunError(error);
    evidence?.failure(undefined, {
      error: { message: normalized.message },
      phase: "execution",
    });
    exitCode = exitCodeForExecError(normalized);
    if (exitCode !== MINIMAX_CODE_EXEC_EXIT_CODES.brokenPipe) {
      diagnostics.push(
        `ncode exec failed: ${formatTuiExecFailure(normalized)}\n`,
      );
    }
  } finally {
    dependencies.signal?.removeEventListener("abort", cancel);
    processRef.off("SIGINT", cancel);
    processRef.off("SIGTERM", cancel);
    processRef.off("SIGHUP", cancel);
    let shutdownFailure: string | undefined;
    let shutdownFailurePublished = false;
    try {
      const shutdownFailed = await dependencies.shutdown();
      if (shutdownFailed === true)
        shutdownFailure = "Runtime shutdown did not complete cleanly.";
    } catch (error) {
      shutdownFailure = formatTuiActionFailure(error, {
        summary: "ncode exec shutdown failed.",
        nextStep: "Verify no process is still running.",
      });
    }

    if (terminal) {
      if (shutdownFailure && terminal.result.status === "succeeded") {
        terminal.result = internalFailureResult(
          terminal.result,
          "RUNTIME_SHUTDOWN_FAILED",
          shutdownFailure,
        );
        shutdownFailurePublished = true;
      }
      if (terminal.result.status === "succeeded" && terminal.lastMessage) {
        try {
          await writeHeadlessLastMessage(
            terminal.lastMessage.filePath,
            terminal.lastMessage.answer,
          );
        } catch (error) {
          terminal.result = internalFailureResult(
            terminal.result,
            "OUTPUT_LAST_MESSAGE_WRITE_FAILED",
            error instanceof Error ? error.message : String(error),
          );
        }
      }
      try {
        if (
          terminal.result.status !== "succeeded" &&
          terminal.result.error?.category === "internal"
        ) {
          evidence?.failure(originalAnswer, {
            ...answerSelection,
            status: terminal.result.status,
            error: terminal.result.error,
          });
        }
        await terminal.encoder.result(terminal.result);
        exitCode = exitCodeForExecResult(terminal.result);
        if (terminal.result.status !== "succeeded") {
          diagnostics.push(
            `ncode exec ${terminal.result.status}: ${formatTuiExecResultFailure(terminal.result)}\n`,
          );
        }
      } catch (error) {
        const normalized = normalizeRunError(error);
        exitCode = exitCodeForExecError(normalized);
        if (exitCode !== MINIMAX_CODE_EXEC_EXIT_CODES.brokenPipe) {
          diagnostics.push(
            `ncode exec failed: ${formatTuiExecFailure(normalized)}\n`,
          );
        }
      }
    } else if (
      shutdownFailure &&
      exitCode !== MINIMAX_CODE_EXEC_EXIT_CODES.brokenPipe
    ) {
      exitCode = MINIMAX_CODE_EXEC_EXIT_CODES.internal;
    }
    if (shutdownFailure && !shutdownFailurePublished)
      diagnostics.push(`${shutdownFailure}\n`);
    evidence?.execution({
      ...executionMetadata,
      endedAt: Date.now(),
      shutdownComplete: !shutdownFailure,
      exitCode,
    });
    evidence?.record({
      kind: "execution_finished",
      ...executionMetadata,
      exitCode,
      shutdownComplete: !shutdownFailure,
    });
    await evidence?.flush({
      version: input.version,
      runId: executionMetadata.runId,
      sessionId: executionMetadata.sessionId,
      turnId: executionMetadata.turnId,
      ...progress?.summary(),
      exitCode,
      shutdownComplete: !shutdownFailure,
      recoveryReady: stoppedForRecovery && !shutdownFailure,
    });
    // Process result is final here (spec §6): log once, right after the run.
    log.info("exec exit", {
      ...(typeof executionMetadata["runId"] === "string"
        ? { runId: executionMetadata["runId"] }
        : {}),
      ...(typeof executionMetadata["sessionId"] === "string"
        ? { sessionId: executionMetadata["sessionId"] }
        : {}),
      ...(typeof executionMetadata["turnId"] === "string"
        ? { turnId: executionMetadata["turnId"] }
        : {}),
      exitCode,
      durationMs: Date.now() - startedAt,
      shutdownComplete: !shutdownFailure,
    });
    if (exitCode !== MINIMAX_CODE_EXEC_EXIT_CODES.brokenPipe) {
      for (const diagnostic of diagnostics)
        await writeDiagnostic(stderr, diagnostic);
    }
  }
  return exitCode;
}

function projectHeadlessReviewResult(
  terminal:
    | { readonly outcome: TuiReviewOutcome; readonly content: string }
    | undefined,
):
  | { readonly result: ReviewResultV1 }
  | { readonly error: NonNullable<TuiTurnRunOutcome["error"]> } {
  if (!terminal) {
    return {
      error: {
        category: "runtime",
        code: "REVIEW_RESULT_MISSING",
        message: "Runtime completed without a validated code review result.",
        retryable: true,
      },
    };
  }
  if (terminal.outcome === "failed") {
    return {
      error: {
        category: "runtime",
        code: "REVIEW_RESULT_INVALID",
        message:
          terminal.content.trim() ||
          "Runtime rejected an invalid code review result.",
        retryable: true,
      },
    };
  }
  const result =
    terminal.outcome === "pass"
      ? createPassingReviewResult(terminal.content)
      : parseTuiReviewResult(terminal.content);
  return result
    ? { result }
    : {
        error: {
          category: "runtime",
          code: "REVIEW_RESULT_INVALID",
          message: "Runtime returned an invalid code review result.",
          retryable: true,
        },
      };
}

function projectHeadlessReviewStreamEvent(
  event: TuiStreamEvent,
  outcome: TuiReviewOutcome | undefined,
): TuiStreamEvent {
  if (event.type !== "message" || outcome !== "needs_changes") return event;
  const result = parseTuiReviewResult(event.message.content ?? "");
  return {
    ...event,
    message: {
      ...event.message,
      content: result
        ? renderReviewResultText(result)
        : "Runtime returned an invalid code review result.",
    },
  };
}

function internalFailureResult(
  result: ExecResult,
  code: string,
  message: string,
): ExecResult {
  return {
    ...result,
    status: "failed",
    output: undefined,
    error: { category: "internal", code, message, retryable: false },
  };
}

function toHeadlessOutcome(outcome: TuiTurnRunOutcome): TuiTurnRunOutcome {
  if (outcome.status !== "awaiting-user-continuation") return outcome;
  return {
    ...outcome,
    status: "failed",
    error: {
      category: "runtime",
      code: "INTERACTION_NOT_AVAILABLE",
      message:
        "The Runtime requested user interaction from a non-interactive Exec host.",
      retryable: false,
    },
  };
}

async function assertSessionHasNoPendingInteraction(
  runtime: TuiHeadlessRuntime,
  session: TuiSession,
): Promise<void> {
  const agentName = session.agentName ?? MINIMAX_CODE_DEFAULT_AGENT_NAME;
  const [questionnaire, permissions] = await Promise.all([
    runtime.getPendingQuestionnaire(agentName, session.sessionId),
    runtime.listPendingPermissions(),
  ]);
  const pendingPermission = permissions.some(
    (permission) => permission.sessionId === session.sessionId,
  );
  if (!questionnaire && !pendingPermission) return;
  const interaction = questionnaire
    ? "a pending questionnaire"
    : "a pending permission request";
  throw new TuiExecError(
    "runtime",
    `Session ${session.sessionId} has ${interaction} and requires an interactive host. Continue it in the TUI or ACP.`,
  );
}

function formatModelReplacementWarning(replacement: ExecModelReplacement): string {
  const requested = `${replacement.requestedModel.providerId}/${replacement.requestedModel.modelId}`;
  const actual = `${replacement.actualModel.providerId}/${replacement.actualModel.modelId}`;
  return `Warning: requested model ${requested} was replaced with ${actual} by tier ${replacement.tier} (${replacement.reason}).\n`;
}

function isMachineFormat(format: TuiExecFormat | undefined): boolean {
  return format === "json" || format === "stream-json";
}

function normalizeRunError(error: unknown): TuiExecError {
  if (error instanceof TuiExecError) return error;
  if (error instanceof TuiFailure) {
    const kind =
      error.category === "config" ||
      error.category === "invocation" ||
      error.category === "cancelled" ||
      error.category === "brokenPipe" ||
      error.category === "internal"
        ? error.category
        : "runtime";
    return new TuiExecError(kind, error.message, { cause: error });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new TuiExecError("runtime", message, { cause: error });
}

async function resolveSession(
  input: TuiExecInput,
  runtime: TuiHeadlessRuntime,
  assertNotCancelled: () => void,
): Promise<TuiSession> {
  if (input.sessionId) {
    const session = await runtime.getSession(input.sessionId);
    assertSessionUsable(session, input.workspaceDir);
    return session;
  }
  if (input.continueSession) {
    const session = await findLatestWorkspaceSession(
      runtime,
      input.workspaceDir,
      assertNotCancelled,
    );
    if (!session) {
      throw new TuiExecError(
        "runtime",
        `No active Session exists for workspace ${input.workspaceDir}.`,
      );
    }
    assertSessionUsable(session, input.workspaceDir);
    return session;
  }
  return runtime.createSession({
    workspaceDir: input.workspaceDir,
    title: summarizePrompt(input.prompt, input.attachments?.length ?? 0),
  });
}

async function findLatestWorkspaceSession(
  runtime: TuiHeadlessRuntime,
  workspaceDir: string,
  assertNotCancelled: () => void,
): Promise<TuiSession | undefined> {
  let cursor: string | undefined;
  do {
    const page = await runtime.listSessionPage({
      agentName: MINIMAX_CODE_DEFAULT_AGENT_NAME,
      cursor,
      limit: 50,
      includeArchived: false,
    });
    assertNotCancelled();
    const session = page.sessions.find(
      (candidate) =>
        candidate.archived !== true &&
        candidate.workspaceDir !== undefined &&
        sameWorkspace(candidate.workspaceDir, workspaceDir),
    );
    if (session) return session;
    cursor = page.hasMore ? page.nextCursor : undefined;
  } while (cursor);
  return undefined;
}

function assertSessionUsable(session: TuiSession, workspaceDir: string): void {
  if (isTuiInternalSubagentSession(session)) {
    throw new TuiExecError(
      "invocation",
      "Sub-agent Sessions are internal and cannot be opened.",
    );
  }
  if (session.archived) {
    throw new TuiExecError(
      "runtime",
      `Session is archived: ${session.sessionId}`,
    );
  }
  if (
    !session.workspaceDir ||
    !sameWorkspace(session.workspaceDir, workspaceDir)
  ) {
    throw new TuiExecError(
      "runtime",
      `Session workspace does not match --cwd: ${session.sessionId}`,
    );
  }
}

function sameWorkspace(left: string, right: string): boolean {
  const normalizedLeft = resolve(left);
  const normalizedRight = resolve(right);
  return process.platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

async function writeDiagnostic(
  write: TuiOutputWrite,
  value: string,
): Promise<void> {
  try {
    await write(value);
  } catch {
    // Diagnostics are best effort and must not shadow the primary exit contract.
  }
}

function summarizePrompt(prompt: string, attachmentCount: number): string {
  const normalized = prompt.replace(/\s+/g, " ").trim();
  if (!normalized)
    return attachmentCount === 1
      ? "Attachment run"
      : `${attachmentCount} attachments`;
  return normalized.length <= 80 ? normalized : `${normalized.slice(0, 77)}...`;
}

async function applyHeadlessAdvisorSelection(input: {
  readonly advisor: string;
  readonly sessionId: string;
  readonly runtime: TuiHeadlessRuntime;
  readonly stderr: TuiOutputWrite;
}): Promise<void> {
  const selection = parseHeadlessAdvisorOverride(input.advisor);
  if (!input.runtime.selectSessionAdvisor) {
    throw new TuiExecError(
      "config",
      `Could not select --advisor ${input.advisor.trim()}: this Runtime has no advisor.`,
    );
  }
  try {
    await input.runtime.selectSessionAdvisor(selection, input.sessionId);
  } catch (error) {
    throw new TuiExecError(
      "config",
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
  if (selection.enabled) {
    const enabled = await input.runtime.getAdvisorEnabled?.().catch(() => undefined);
    if (enabled === false) {
      try {
        await input.runtime.setAdvisorEnabled?.(true);
      } catch (error) {
        throw new TuiExecError(
          "config",
          error instanceof Error ? error.message : String(error),
          { cause: error },
        );
      }
      await writeDiagnostic(input.stderr, `${ADVISOR_AUTO_ENABLE_NOTICE}\n`);
    }
  }
}

class ExecAdvisorTracker {
  private stepCount = 0;
  private toolCallCount = 0;
  private readonly stepNumberByMessageId = new Map<string, number>();
  private readonly toolCallNumberByKey = new Map<string, number>();
  private readonly seenCalls = new Set<string>();
  private readonly calls: ExecAdvisorCallRecord[] = [];

  observe(event: TuiStreamEvent): void {
    let messageId: string | undefined;
    let toolCalls: readonly import("../runtime/stream-events.js").TuiToolCall[] | undefined;
    let countStep = false;
    if (event.type === "message" && event.message.role === "assistant") {
      messageId = event.message.id;
      toolCalls = event.message.toolCalls;
      countStep = true;
    } else if (
      event.type === "delta" &&
      event.role === "assistant" &&
      event.toolCalls?.length
    ) {
      messageId = event.messageId;
      toolCalls = event.toolCalls;
      countStep = Boolean(messageId);
    } else {
      return;
    }

    let stepNumber: number;
    if (messageId) {
      const existing = this.stepNumberByMessageId.get(messageId);
      if (existing !== undefined) {
        stepNumber = existing;
      } else {
        this.stepCount += 1;
        stepNumber = this.stepCount;
        this.stepNumberByMessageId.set(messageId, stepNumber);
      }
    } else if (countStep) {
      this.stepCount += 1;
      stepNumber = this.stepCount;
    } else {
      stepNumber = Math.max(1, this.stepCount);
    }

    for (let index = 0; index < (toolCalls?.length ?? 0); index += 1) {
      const toolCall = toolCalls![index]!;
      const toolKey = toolCall.id ?? `${stepNumber}:${index}`;
      let toolCallNumber = this.toolCallNumberByKey.get(toolKey);
      if (toolCallNumber === undefined) {
        this.toolCallCount += 1;
        toolCallNumber = this.toolCallCount;
        this.toolCallNumberByKey.set(toolKey, toolCallNumber);
      }
      if (toolCall.name !== "advisor" || !toolCall.advisor) continue;
      if (this.seenCalls.has(toolKey)) continue;
      this.seenCalls.add(toolKey);
      this.calls.push({
        ...(toolCall.id ? { toolCallId: toolCall.id } : {}),
        stepNumber,
        toolCallNumber,
        outcome: toolCall.advisor.outcome,
        ...(toolCall.advisor.providerId ? { providerId: toolCall.advisor.providerId } : {}),
        ...(toolCall.advisor.modelId ? { modelId: toolCall.advisor.modelId } : {}),
        inputTokens: toolCall.advisor.inputTokens,
        outputTokens: toolCall.advisor.outputTokens,
        durationMs: toolCall.advisor.durationMs,
        ...(toolCall.advisor.omittedMessages !== undefined
          ? { omittedMessages: toolCall.advisor.omittedMessages }
          : {}),
      });
    }
  }

  summary(): ExecAdvisorSummary | undefined {
    if (this.calls.length === 0) return undefined;
    return {
      stepCount: this.stepCount,
      toolCallCount: this.toolCallCount,
      calls: [...this.calls],
    };
  }
}
