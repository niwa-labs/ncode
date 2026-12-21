import { createHash } from 'node:crypto';
import { DESKTOP_BASH_MAX_BYTES, limitDesktopHeadTailOutput } from '@mavis/agent-tools/desktop';
import {
  ConversationTurnRejectedError,
  type RuntimeConversation,
  type ConversationSteerInput,
} from '@mavis/conversation-contract';

import { makeId } from '../api/host-helpers.js';
import { observeSteerCompletion } from '../api/conversation-steer.js';
import type { LocalTaskRunnerHostWithSessionLookup } from '../api/local-task-host.js';
import type { BackgroundTask } from './domain.js';
import type { TaskDeliveryOutputBody } from './service.js';
import { reserveDeliveryActivationTurn } from './delivery-burst.js';

export const CANCELED_TASK_OUTPUT_MAX_BYTES = 4 * 1024;
export const MAX_DELIVERY_BATCH_BODY_BYTES = DESKTOP_BASH_MAX_BYTES * 2;
const MIN_BATCH_TASK_OUTPUT_BYTES = 1024;

export async function startConversationBackgroundTaskDeliveryTurn(input: {
  host: LocalTaskRunnerHostWithSessionLookup;
  conversation: RuntimeConversation;
  ownerSessionId: string;
  tasks: readonly BackgroundTask[];
  /** Unfiltered batch tasks for retry-stable idempotency keys; defaults to `tasks`. */
  batchTasks?: readonly BackgroundTask[];
  observedTerminalCount: number;
  holdAtAdmission?: (admission: {
    readonly mode: 'activated' | 'steered';
    readonly turnId: string;
  }) => 'busy' | 'skipped' | undefined | Promise<'busy' | 'skipped' | undefined>;
}): Promise<'delivered' | 'busy' | 'skipped' | 'failed' | 'deferred'> {
  const {
    host,
    conversation,
    ownerSessionId,
    tasks,
    batchTasks,
    observedTerminalCount,
    holdAtAdmission,
  } = input;
  const keyTasks = batchTasks ?? tasks;
  let held: 'busy' | 'skipped' | undefined;
  let burstDeferred = false;
  try {
    const requestedTurnId = makeId('turn_task_delivery');
    // Owner override of verdict 09 §3.1 (2026-11-06): the wake envelope carries
    // each task's full result body so the model can answer without spending an
    // extra turn on `task_output`. The read rides the SAME output store the
    // tool reads; a failed read only drops the body (the tool stays the
    // fallback), never the notification itself.
    const outputs = await readTaskOutputBodies(host, tasks);
    const steered = await conversation.ingress.steer({
      ...buildBackgroundTaskDeliveryInput({
        ownerSessionId,
        tasks,
        batchTasks: keyTasks,
        observedTerminalCount,
        requestedTurnId,
        outputs,
      }),
      // Compose final-admission user-stop checks with the autonomous-activation
      // burst budget (§3.3 item 3). User-stop hold runs first so a withheld
      // delivery never consumes a burst slot; then only `mode === 'activated'`
      // consumes the 3/60s storm guard, while joining an already-active owner
      // Turn is never rate-limited. Throwing inside `accept` rejects the
      // admission before delivery — the same rejection path `task_append` uses.
      preDelivery: {
        accept: (admission) => {
          const checkBurst = (): void => {
            if (admission.mode !== 'activated') return;
            if (reserveActivationTurn(host, ownerSessionId) === undefined) {
              burstDeferred = true;
              throw new LocalBackgroundDeliveryBurstDeferredError();
            }
          };
          if (holdAtAdmission) {
            const decision = holdAtAdmission(admission);
            if (typeof decision === 'object' && typeof decision.then === 'function') {
              return decision.then((resolved) => {
                if (resolved) {
                  held = resolved;
                  throw new BackgroundDeliveryWithheldError(resolved);
                }
                checkBurst();
              });
            }
            if (typeof decision === 'string') {
              held = decision;
              throw new BackgroundDeliveryWithheldError(decision);
            }
          }
          checkBurst();
        },
      },
    });
    // Delivery only needs the admission ACK; the owner Turn keeps running.
    observeSteerCompletion(steered, {
      sessionId: ownerSessionId,
      producer: 'Local background task delivery',
      ...(host.matrixLogger ? { matrixLogger: host.matrixLogger } : {}),
    });
    // A fail-closed activated ingress can resolve after its pre-delivery hook
    // withdrew the message, with a completion that later rejects. Observe it
    // before returning the held/deferred result so that rejection never leaks.
    if (held) return held;
    if (burstDeferred) return 'deferred';
    try {
      host.metricsClient?.counter('background_task_delivery_admitted_total', 1, {
        mode: steered.mode,
      });
    } catch {
      // Telemetry must not turn an admitted notification into a failure.
    }
    return 'delivered';
  } catch (error) {
    if (held) return held;
    if (burstDeferred || error instanceof LocalBackgroundDeliveryBurstDeferredError) {
      return 'deferred';
    }
    if (error instanceof ConversationTurnRejectedError) return 'busy';
    try {
      host.matrixLogger?.warn(
        { sessionId: ownerSessionId, turnId: batchDeliveryIdentity(keyTasks) },
        `Local background task delivery failed for ${keyTasks
          .map((task) => task.taskId)
          .join(', ')}: ${error instanceof Error ? error.message : String(error)}`,
      );
    } catch {
      // Diagnostic failures must not change the transport result or abandon retries.
    }
    return 'failed';
  }
}

class BackgroundDeliveryWithheldError extends Error {
  override readonly name = 'AbortError';

  constructor(readonly result: 'busy' | 'skipped') {
    super('Background task delivery was withheld at final admission');
  }
}

/**
 * Deliberate, bounded suppression of an idle wake (§3.3 item 4): the session's
 * autonomous-activation storm guard is exhausted for the current 60s window.
 * Never a transport failure — the scheduler trails the batch to the exact
 * window release and delivers every accumulated terminal there.
 */
export class LocalBackgroundDeliveryBurstDeferredError extends Error {
  constructor() {
    super('Local background delivery exceeded the autonomous activation storm guard');
    this.name = 'LocalBackgroundDeliveryBurstDeferredError';
  }
}

function reserveActivationTurn(
  host: LocalTaskRunnerHostWithSessionLookup,
  ownerSessionId: string,
): { windowStartedAt: number; delivered: number } | undefined {
  return reserveDeliveryActivationTurn(host, ownerSessionId);
}

export function backgroundTaskNotificationReceiptId(taskId: string): string {
  return `background-task-notification:${taskId}`;
}

export function buildBackgroundTaskDeliveryInput(input: {
  ownerSessionId: string;
  tasks: readonly BackgroundTask[];
  /** Unfiltered batch tasks for retry-stable idempotency keys; defaults to `tasks`. */
  batchTasks?: readonly BackgroundTask[];
  observedTerminalCount: number;
  requestedTurnId: string;
  /** Result bodies keyed by taskId; the batch byte bounds still measure the metadata envelope only. */
  outputs?: ReadonlyMap<string, string | TaskDeliveryOutputBody>;
}): ConversationSteerInput {
  return {
    sessionId: input.ownerSessionId,
    source: 'background-task',
    requestedTurnId: input.requestedTurnId,
    producerId: 'background-task-delivery',
    idempotencyKey: batchDeliveryIdentity(input.batchTasks ?? input.tasks),
    receiptAliases: input.tasks.map((task) => backgroundTaskNotificationReceiptId(task.taskId)),
    message: {
      content: buildBackgroundTaskDeliveryPrompt(input.tasks, input.outputs),
      attachments: [],
      hideUserMessage: true,
      origin: {
        kind: 'background-task-terminal',
        taskIds: input.tasks.map((task) => task.taskId),
        observedTerminalCount: input.observedTerminalCount,
      },
    },
  };
}

/**
 * Retry-stable idempotency key of one delivery batch (§3.1): the identity of
 * the terminal RUNS, not just their task rows. Each entry is
 * `taskId` plus the terminal child-turn generation (`metadata.subTurnId`)
 * when the row records one — repeated `task_append` work creates new rows/runs
 * under the same conversation, and each generation must be deliverable even
 * though an earlier run of the same conversation already delivered. Rows
 * without a recorded generation keep the legacy key shape, so retries of
 * one-shot tasks stay byte-identical.
 */
export function batchDeliveryIdentity(tasks: readonly BackgroundTask[]): string {
  const keys = tasks.map((task) => deliveryRunKey(task));
  if (keys.length === 1 && keys[0]) return keys[0];
  const digest = createHash('sha256')
    .update(JSON.stringify(keys.sort()))
    .digest('hex');
  return `background-task-batch:${digest}`;
}

/** The terminal-run identity of one task row: `taskId` + its terminal child turn, if recorded. */
function deliveryRunKey(task: BackgroundTask): string {
  const generation = task.metadata?.['subTurnId'];
  return typeof generation === 'string' && generation !== ''
    ? `${task.taskId}@${generation}`
    : task.taskId;
}

export function buildBackgroundTaskDeliveryPrompt(
  tasks: readonly BackgroundTask[],
  outputs?: ReadonlyMap<string, string | TaskDeliveryOutputBody>,
): string {
  const normalized = tasks.map((task) => normalizeDeliveryOutputBody(outputs?.get(task.taskId)));
  const baseCaps = tasks.map((task, index) =>
    normalized[index] === undefined
      ? 0
      : task.status === 'canceled'
        ? CANCELED_TASK_OUTPUT_MAX_BYTES
        : DESKTOP_BASH_MAX_BYTES,
  );
  const taskBudgets = allocateBatchOutputBudgets(
    baseCaps,
    MAX_DELIVERY_BATCH_BODY_BYTES,
    MIN_BATCH_TASK_OUTPUT_BYTES,
  );

  let anyTruncated = false;
  const bodies = tasks.map((task, index) => {
    const body = normalized[index];
    if (body === undefined) return null;
    const rendered = buildDeliveryTaskElement(task, body, taskBudgets[index]!);
    if (rendered.truncated) anyTruncated = true;
    return rendered.xml;
  });
  const anyBody = bodies.some((body) => body !== null);
  const instruction = anyTruncated
    ? 'Large task outputs were truncated to a head+tail preview; use task_output with task_id and offset (or read/grep on the saved output path shown in the notice) if you need omitted output, then report the relevant results to the user as a normal assistant reply in this conversation.'
    : anyBody
      ? 'Each task\'s full output is included in its <task_output> section; use task_output with a task_id only if you need output beyond what is included, then report the relevant results to the user as a normal assistant reply in this conversation.'
      : 'Use task_output with each task_id to read the results, then report the relevant results to the user as a normal assistant reply in this conversation.';
  return [
    '<background-task-finished>',
    'Local background tasks have finished in this conversation.',
    ...bodies.map((body, index) => body ?? selfClosingTaskElement(tasks[index]!)),
    instruction,
    'Do not mention this internal notice unless it is necessary to explain the results.',
    '</background-task-finished>',
  ].join('\n');
}

function normalizeDeliveryOutputBody(
  output: string | TaskDeliveryOutputBody | undefined,
): TaskDeliveryOutputBody | undefined {
  if (output === undefined) return undefined;
  if (typeof output === 'string') {
    if (output === '') return undefined;
    return { content: output, rawBytes: Buffer.byteLength(output, 'utf8') };
  }
  if (output.content === '') return undefined;
  return output;
}

function allocateBatchOutputBudgets(
  baseCaps: readonly number[],
  maxTotalBytes: number,
  minTaskBytes: number,
): number[] {
  const result = baseCaps.map(() => 0);
  const active: number[] = [];
  let totalBase = 0;
  for (let i = 0; i < baseCaps.length; i += 1) {
    const cap = baseCaps[i]!;
    if (cap > 0) {
      active.push(i);
      totalBase += cap;
    }
  }
  if (totalBase <= maxTotalBytes) {
    for (const i of active) result[i] = baseCaps[i]!;
    return result;
  }

  // Iterative water-filling: pin tasks whose proportional share hits the floor
  // to `minTaskBytes`, deduct them from the remaining pool, and re-scale the
  // rest so sum(result) <= maxTotalBytes for every mix of task statuses.
  let remainingBudget = maxTotalBytes;
  let unpinned = active;
  while (unpinned.length > 0) {
    const unpinnedBaseSum = unpinned.reduce((sum, i) => sum + baseCaps[i]!, 0);
    if (unpinnedBaseSum <= 0) break;
    let pinnedAny = false;
    const nextUnpinned: number[] = [];
    for (const i of unpinned) {
      const share = Math.floor((baseCaps[i]! * remainingBudget) / unpinnedBaseSum);
      if (share <= minTaskBytes && baseCaps[i]! >= minTaskBytes) {
        result[i] = minTaskBytes;
        remainingBudget = Math.max(0, remainingBudget - minTaskBytes);
        pinnedAny = true;
      } else {
        nextUnpinned.push(i);
      }
    }
    if (!pinnedAny) {
      for (const i of nextUnpinned) {
        result[i] = Math.floor((baseCaps[i]! * remainingBudget) / unpinnedBaseSum);
      }
      break;
    }
    unpinned = nextUnpinned;
  }
  return result;
}

function buildDeliveryTaskElement(
  task: BackgroundTask,
  body: TaskDeliveryOutputBody,
  maxBytes: number,
): { readonly xml: string; readonly truncated: boolean } {
  const formatNotice = (info: {
    readonly originalBytes: number;
    readonly omittedStartLine?: number;
    readonly omittedEndLine?: number;
    readonly omittedLines?: number;
  }): string => {
    const linePart =
      !body.preSliced &&
      info.omittedLines !== undefined &&
      info.omittedLines > 0 &&
      info.omittedStartLine !== undefined &&
      info.omittedEndLine !== undefined
        ? `; lines ${info.omittedStartLine}–${info.omittedEndLine} omitted`
        : '';
    const filePart = body.outputUri
      ? ` Full output: ${body.outputUri} (inspect with read or grep).`
      : '';
    return `[task output truncated: original_bytes=${info.originalBytes}${linePart}; head+tail shown; use task_output with task_id="${task.taskId}" and offset to read omitted output.${filePart}]`;
  };

  const renderCandidate = (
    budget: number,
  ): { readonly text: string; readonly truncated: boolean; readonly originalBytes: number } => {
    const limited = limitDesktopHeadTailOutput(body.content, {
      maxBytes: budget,
      rawBytes: body.rawBytes,
      notice: formatNotice,
    });
    let text = limited.text;
    let truncated = limited.truncation !== undefined;
    let originalBytes = Math.max(body.rawBytes, limited.truncation?.original_bytes ?? 0);
    if (!truncated && body.preSliced) {
      truncated = true;
      const forcedNotice = formatNotice({ originalBytes });
      const withNotice = `${text}\n\n${forcedNotice}`;
      if (Buffer.byteLength(withNotice, 'utf8') <= budget) {
        text = withNotice;
      } else {
        // Re-fit `limited.text` (without `forcedNotice`) so only ONE truncation notice is emitted.
        const refitBudget = Math.max(1, Math.min(budget, Buffer.byteLength(text, 'utf8') - 1));
        const refit = limitDesktopHeadTailOutput(text, {
          maxBytes: refitBudget,
          rawBytes: originalBytes,
          notice: formatNotice,
        });
        text = refit.text;
        originalBytes = Math.max(originalBytes, refit.truncation?.original_bytes ?? 0);
      }
    }
    return { text, truncated, originalBytes };
  };

  let budget = maxBytes;
  let rendered = renderCandidate(budget);
  let escaped = escapeXmlText(rendered.text);
  let escapedBytes = Buffer.byteLength(escaped, 'utf8');
  for (let attempt = 0; attempt < 3 && escapedBytes > maxBytes; attempt += 1) {
    const rawBytesRendered = Math.max(1, Buffer.byteLength(rendered.text, 'utf8'));
    const effectiveRaw = Math.min(budget, rawBytesRendered);
    const nextBudget = Math.max(1, Math.floor((effectiveRaw * maxBytes) / escapedBytes) - 1);
    budget = nextBudget < effectiveRaw ? nextBudget : Math.max(1, Math.floor(effectiveRaw * 0.5));
    rendered = renderCandidate(budget);
    escaped = escapeXmlText(rendered.text);
    escapedBytes = Buffer.byteLength(escaped, 'utf8');
  }
  if (escapedBytes > maxBytes) {
    const minimalNotice = escapeXmlText(formatNotice({ originalBytes: rendered.originalBytes }));
    escaped =
      Buffer.byteLength(minimalNotice, 'utf8') <= maxBytes
        ? minimalNotice
        : fitUtf8PrefixSafe(minimalNotice, maxBytes);
    rendered = { ...rendered, truncated: true };
  }

  const openTag = rendered.truncated
    ? `    <task_output truncated="true" original_bytes="${rendered.originalBytes}">`
    : '    <task_output>';
  return {
    truncated: rendered.truncated,
    xml: [
      `  <task${taskElementAttributes(task)}>`,
      openTag,
      escaped,
      '    </task_output>',
      '  </task>',
    ].join('\n'),
  };
}

function fitUtf8PrefixSafe(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  let end = Math.min(Math.max(0, maxBytes), buf.length);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

function selfClosingTaskElement(task: BackgroundTask): string {
  return `  <task${taskElementAttributes(task)}/>`;
}

/** The shared `<task>` attributes: identity, status, and the terminal-run generation (§3.1). */
function taskElementAttributes(task: BackgroundTask): string {
  const description = task.description
    ? ` description="${escapeXmlAttribute(task.description)}"`
    : '';
  const endedAt = task.endedAt === undefined ? '' : ` ended_at_ms="${task.endedAt}"`;
  const generation = task.metadata?.['subTurnId'];
  const childTurn =
    typeof generation === 'string' && generation !== ''
      ? ` child_turn_id="${escapeXmlAttribute(generation)}"`
      : '';
  return ` task_id="${escapeXmlAttribute(task.taskId)}" status="${task.status}"${description}${endedAt}${childTurn}`;
}

/**
 * Reads every task's full output through the same store `task_output` reads.
 * Best-effort by design: a host or store that cannot serve the body (older
 * fakes, an unreadable sidecar) yields no body — the envelope keeps its
 * metadata and `task_output` remains the fallback.
 */
async function readTaskOutputBodies(
  host: LocalTaskRunnerHostWithSessionLookup,
  tasks: readonly BackgroundTask[],
): Promise<Map<string, TaskDeliveryOutputBody>> {
  const outputs = new Map<string, TaskDeliveryOutputBody>();
  const reader = host.backgroundTaskService as Partial<{
    readOutputForDelivery(taskId: string): Promise<TaskDeliveryOutputBody | undefined>;
    readFullOutput(taskId: string): Promise<string>;
  }>;
  const hasBoundedReader = typeof reader.readOutputForDelivery === 'function';
  if (!hasBoundedReader && typeof reader.readFullOutput !== 'function') return outputs;
  await Promise.all(
    tasks.map(async (task) => {
      try {
        const body = hasBoundedReader
          ? await reader.readOutputForDelivery!(task.taskId)
          : normalizeDeliveryOutputBody(await reader.readFullOutput!(task.taskId));
        if (body !== undefined && body.content !== '') outputs.set(task.taskId, body);
      } catch (error) {
        try {
          host.matrixLogger?.warn(
            { sessionId: 'local-background-task-delivery', turnId: task.taskId },
            `Background task output body could not be included in the wake notice: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        } catch {
          // A dropped body must never fail the delivery itself.
        }
      }
    }),
  );
  return outputs;
}

function escapeXmlAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/** Element-content escaping for an included output body: attribute quoting is meaningless there. */
function escapeXmlText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
