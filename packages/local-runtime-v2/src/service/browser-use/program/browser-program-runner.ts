import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

import type { ToolResult, ToolResultContent } from '@mavis/agent-core/tools';

export const BROWSER_PROGRAM_DEFAULT_TIMEOUT_MS = 120_000;
export const BROWSER_PROGRAM_MIN_TIMEOUT_MS = 1_000;
export const BROWSER_PROGRAM_MAX_TIMEOUT_MS = 600_000;
export const BROWSER_PROGRAM_MAX_CODE_CHARS = 200_000;
export const BROWSER_PROGRAM_MAX_OPS = 500;
export const BROWSER_PROGRAM_MAX_STATE_BYTES = 256 * 1024;
export const BROWSER_PROGRAM_STATE_IDLE_MS = 10 * 60_000;

const WORKER_FILENAME = 'browser-program-worker.js';
const WORKER_SOURCE_FILENAME = 'browser-program-worker.ts';
const MAX_HEAP_BYTES = 64 * 1024 * 1024;
const MAX_CONSOLE_BYTES = 16 * 1024;
const MAX_VALUE_JSON_BYTES = 64 * 1024;
const TIMEOUT_SLACK_MS = 1_000;
const SETTLE_OPS_BUDGET_MS = 1_500;
const MAX_REFUSALS = 20;

const IMMEDIATE_STOP_CODES: Readonly<Record<string, true>> = {
  BROWSER_CONTROL_DISABLED: true,
  BROWSER_SESSION_POISONED: true,
};

const WRITE_OPS: Readonly<Record<string, true>> = {
  goto: true,
  back: true,
  reload: true,
  click: true,
  dblclick: true,
  hover: true,
  check: true,
  uncheck: true,
  fill: true,
  type: true,
  press: true,
  selectOption: true,
  mouseClick: true,
  mouseMove: true,
  mouseWheel: true,
  newPage: true,
  selectTab: true,
  closeTab: true,
  keep: true,
  show: true,
  handleDialog: true,
};

export interface BrowserProgramError {
  readonly kind: 'timeout' | 'memory' | 'browser' | 'guest';
  readonly name: string;
  readonly message: string;
  readonly code?: string;
  readonly recovery?: string;
  readonly line?: number;
  readonly column?: number;
  readonly snippet?: string;
}

export interface BrowserProgramStepSummary {
  readonly op: string;
  readonly ok: boolean;
  readonly write: boolean;
  readonly durationMs: number;
  readonly tabId?: number;
  readonly target?: string;
  readonly code?: string;
  readonly outcome?: 'ok' | 'failed' | 'unknown';
}

export interface BrowserProgramOpExecutionResult {
  readonly result: {
    readonly ok: boolean;
    readonly value?: unknown;
    readonly url?: string;
    readonly tabId?: number;
    readonly openedInNewTab?: boolean;
    readonly durationMs?: number;
    readonly error?: {
      readonly code: string;
      readonly message: string;
      readonly retryable?: boolean;
      readonly recovery?: string;
      readonly details?: Record<string, unknown>;
      readonly writeOutcomeUnknown?: boolean;
    };
  };
  readonly media?: readonly ToolResultContent[];
}

export interface BrowserProgramRunRequest {
  readonly ctx: {
    readonly sessionId: string;
    readonly turnId?: string;
  };
  readonly code: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly runOp: (
    op: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<BrowserProgramOpExecutionResult>;
}

export interface BrowserProgramWorkerLike {
  on(event: 'message', listener: (message: WorkerInboundMessage) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  postMessage(message: unknown): void;
  terminate(): Promise<number>;
}

type WorkerInboundMessage =
  | { readonly type: 'op'; readonly id: number; readonly opJson: string }
  | { readonly type: 'console'; readonly line: string }
  | {
      readonly type: 'done';
      readonly ok: boolean;
      readonly valueJson?: string;
      readonly error?: BrowserProgramError;
      readonly state?: { readonly json?: string; readonly error?: string };
      readonly opRoundTripMs: number;
      readonly disposeFailure?: string;
    };

export interface BrowserProgramRunnerOptions {
  readonly stateStore: BrowserProgramStateStore;
  readonly maxOps?: number;
  readonly workerModulePath?: string;
  readonly createWorker?: () => BrowserProgramWorkerLike;
  readonly onDisposeFailure?: (info: {
    readonly sessionId: string;
    readonly turnId?: string;
    readonly message: string;
  }) => void;
}

export interface BrowserProgramRunner {
  run(request: BrowserProgramRunRequest): Promise<ToolResult>;
}

/** Per-session JSON state kept across Browser programs (256 KiB cap, 10-min idle TTL). */
export class BrowserProgramStateStore {
  private readonly entries = new Map<
    string,
    { readonly json: string; readonly timer: ReturnType<typeof setTimeout> }
  >();

  constructor(private readonly idleMs = BROWSER_PROGRAM_STATE_IDLE_MS) {}

  read(sessionId: string): string | undefined {
    const entry = this.entries.get(sessionId);
    if (!entry) return undefined;
    this.write(sessionId, entry.json);
    return entry.json;
  }

  write(sessionId: string, json: string): void {
    const existing = this.entries.get(sessionId);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => this.entries.delete(sessionId), this.idleMs);
    timer.unref?.();
    this.entries.set(sessionId, { json, timer });
  }

  clearSession(sessionId: string): void {
    const existing = this.entries.get(sessionId);
    if (existing) clearTimeout(existing.timer);
    this.entries.delete(sessionId);
  }

  clear(): void {
    for (const entry of this.entries.values()) clearTimeout(entry.timer);
    this.entries.clear();
  }
}

export type ParsedBrowserProgramInput =
  | { readonly code: string; readonly timeoutMs: number }
  | { readonly error: string };

/** Validate `run_script` input when Browser program mode is active. */
export function parseBrowserProgramInput(raw: unknown): ParsedBrowserProgramInput {
  const input =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  if (input.path !== undefined) {
    return { error: 'Browser programs take the program as input.code; path is not available.' };
  }
  if (typeof input.code !== 'string' || input.code.trim() === '') {
    return { error: 'run_script needs input.code: the program (an async function body).' };
  }
  if (input.code.length > BROWSER_PROGRAM_MAX_CODE_CHARS) {
    return {
      error: `input.code exceeds the ${BROWSER_PROGRAM_MAX_CODE_CHARS}-character limit.`,
    };
  }
  const timeout = input.timeout;
  if (
    timeout !== undefined &&
    (typeof timeout !== 'number' ||
      !Number.isInteger(timeout) ||
      timeout < BROWSER_PROGRAM_MIN_TIMEOUT_MS ||
      timeout > BROWSER_PROGRAM_MAX_TIMEOUT_MS)
  ) {
    return {
      error: `input.timeout must be an integer from ${BROWSER_PROGRAM_MIN_TIMEOUT_MS} to ${BROWSER_PROGRAM_MAX_TIMEOUT_MS} ms.`,
    };
  }
  return {
    code: input.code,
    timeoutMs: typeof timeout === 'number' ? timeout : BROWSER_PROGRAM_DEFAULT_TIMEOUT_MS,
  };
}

/** Resolve `browser-program-worker.js` beside the bundle root, or `.ts` when unbundled. */
export function resolveBrowserProgramWorkerPath(
  modulePath = fileURLToPath(import.meta.url),
  pathApi = path,
): string {
  let directory = pathApi.dirname(modulePath);
  if (pathApi.basename(directory) === 'chunks') {
    directory = pathApi.dirname(directory);
  }
  const bundledCandidate = pathApi.join(directory, WORKER_FILENAME);
  let cursor = directory;
  while (pathApi.dirname(cursor) !== cursor) {
    if (pathApi.basename(cursor) === 'app.asar') {
      return pathApi.join(`${cursor}.unpacked`, pathApi.relative(cursor, bundledCandidate));
    }
    cursor = pathApi.dirname(cursor);
  }
  if (existsSync(bundledCandidate)) return bundledCandidate;
  const sourceCandidate = pathApi.join(directory, WORKER_SOURCE_FILENAME);
  if (existsSync(sourceCandidate)) return sourceCandidate;
  return bundledCandidate;
}

export function createBrowserProgramRunner(
  options: BrowserProgramRunnerOptions,
): BrowserProgramRunner {
  const maxOps = options.maxOps ?? BROWSER_PROGRAM_MAX_OPS;
  const createWorker =
    options.createWorker ??
    (() => new Worker(resolveBrowserProgramWorkerPath(options.workerModulePath)));
  return {
    run: (request) =>
      new BrowserProgramRun(request, options.stateStore, {
        createWorker,
        maxOps,
        onDisposeFailure: options.onDisposeFailure,
      }).run(),
  };
}

function parseOpJson(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { ...(parsed as Record<string, unknown>) }
      : {};
  } catch {
    return {};
  }
}

function readErrorMessage(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'message' in error) {
    const msg = (error as { message?: unknown }).message;
    return typeof msg === 'string' ? msg : undefined;
  }
  return undefined;
}

function describeTarget(op: Record<string, unknown>): string | undefined {
  if (typeof op.url === 'string' && op.url) return op.url.slice(0, 120);
  const target =
    op.target && typeof op.target === 'object' && !Array.isArray(op.target)
      ? (op.target as Record<string, unknown>)
      : undefined;
  if (Array.isArray(target?.chain) && target.chain.length > 0) {
    const first = target.chain[0] as Record<string, unknown> | undefined;
    if (first?.by === 'css' && typeof first.selector === 'string') return first.selector.slice(0, 80);
    if (first?.by === 'role' && typeof first.role === 'string') return `role=${first.role}`;
    if (first?.by === 'text' && typeof first.value === 'string') return `text=${first.value.slice(0, 60)}`;
    if (first?.by === 'ref' && typeof first.ref === 'string') return `ref=${first.ref}`;
  }
  return undefined;
}

function buildStepSummary(
  opName: string,
  result: BrowserProgramOpExecutionResult['result'],
  op: Record<string, unknown>,
  durationMs: number,
): BrowserProgramStepSummary {
  const write = WRITE_OPS[opName] === true;
  const target = describeTarget(op);
  const tabId =
    typeof result.tabId === 'number'
      ? result.tabId
      : typeof op.tabId === 'number'
        ? op.tabId
        : undefined;
  const code = result.ok ? undefined : result.error?.code;
  const outcome: BrowserProgramStepSummary['outcome'] = result.ok
    ? 'ok'
    : result.error?.writeOutcomeUnknown === true
      ? 'unknown'
      : 'failed';
  return {
    op: opName,
    ok: result.ok,
    write,
    durationMs: Math.round(result.durationMs ?? durationMs),
    ...(tabId === undefined ? {} : { tabId }),
    ...(target ? { target } : {}),
    ...(code ? { code } : {}),
    outcome,
  };
}

function checkImmediateStop(
  step: BrowserProgramStepSummary,
  result: BrowserProgramOpExecutionResult['result'],
): { readonly failure: BrowserProgramError; readonly note: string } | undefined {
  if (!step.code || IMMEDIATE_STOP_CODES[step.code] !== true) return undefined;
  const message = readErrorMessage(result.error) ?? step.code;
  return {
    failure: {
      kind: 'browser',
      name: 'BrowserError',
      code: step.code,
      message,
    },
    note: `The Browser program was stopped: ${message} What it knew about the page may be out of date, and its state was not saved. Read the page again in a new program before any write.`,
  };
}

function saveProgramState(
  stateStore: BrowserProgramStateStore,
  sessionId: string,
  done: Extract<WorkerInboundMessage, { type: 'done' }>,
  initialStateJson: string | undefined,
): string | undefined {
  const captured = done.state;
  if (!captured) return undefined;
  if (captured.error !== undefined) {
    return `state was not saved, the earlier state stays: ${captured.error}`;
  }
  if (captured.json === undefined || captured.json === (initialStateJson ?? '{}')) {
    return undefined;
  }
  const bytes = Buffer.byteLength(captured.json, 'utf8');
  if (bytes > BROWSER_PROGRAM_MAX_STATE_BYTES) {
    return `state was not saved, the earlier state stays: it is ${bytes} bytes, over the ${BROWSER_PROGRAM_MAX_STATE_BYTES}-byte limit. Keep only what the next program needs.`;
  }
  stateStore.write(sessionId, captured.json);
  return undefined;
}

function decodeProgramValue(
  valueJson: string | undefined,
): { readonly value?: unknown; readonly valueCut?: true } | undefined {
  if (valueJson === undefined) return undefined;
  if (Buffer.byteLength(valueJson, 'utf8') > MAX_VALUE_JSON_BYTES) {
    return { valueCut: true };
  }
  try {
    return { value: JSON.parse(valueJson) as unknown };
  } catch {
    return undefined;
  }
}

interface ProgramReportInput {
  readonly ok: boolean;
  readonly valueJson?: string;
  readonly failure?: BrowserProgramError;
  readonly stopNote?: string;
  readonly steps: readonly BrowserProgramStepSummary[];
  readonly unfinishedOps: readonly string[];
  readonly refusedOps: number;
  readonly opLimit: number;
  readonly timeoutMs: number;
  readonly wallMs: number;
  readonly opMs: number;
  readonly opRoundTripMs: number;
  readonly console: string;
  readonly consoleTruncated: boolean;
  readonly stateNote?: string;
  readonly media: readonly ToolResultContent[];
}

function formatFailureSummary(report: ProgramReportInput): string {
  const f = report.failure;
  if (!f) return 'Browser program failed.';
  const loc =
    f.line !== undefined
      ? ` (line ${f.line}${f.column !== undefined ? `:${f.column}` : ''})`
      : '';
  const code = f.code ? `[${f.code}] ` : '';
  const snippet = f.snippet ? `\n${f.snippet}` : '';
  const recovery = f.recovery ? `\nNext: ${f.recovery}` : '';
  return `${code}${f.name}${loc}: ${f.message}${snippet}${recovery}`;
}

function formatProgramReportText(
  report: ProgramReportInput,
  writes: readonly BrowserProgramStepSummary[],
  unfinishedWrites: readonly string[],
): string {
  const sections: string[] = [];
  if (report.ok) {
    sections.push(
      report.valueJson !== undefined
        ? `Browser program returned:\n${report.valueJson}`
        : 'Browser program finished (returned undefined).',
    );
  } else {
    sections.push(`Browser program failed:\n${formatFailureSummary(report)}`);
  }
  if (report.stopNote) sections.push(`Stop note: ${report.stopNote}`);
  if (report.stateNote) sections.push(`State note: ${report.stateNote}`);
  if (writes.length > 0 || unfinishedWrites.length > 0) {
    const lines = [
      ...writes.map(
        (w) =>
          `- ${w.op}${w.target ? ` (${w.target})` : ''}${w.tabId !== undefined ? ` [tab ${w.tabId}]` : ''}: ${w.outcome ?? 'ok'}`,
      ),
      ...unfinishedWrites.map((op) => `- ${op}: outcome unknown (unfinished)`),
    ];
    sections.push(`Page writes (${writes.length + unfinishedWrites.length}):\n${lines.join('\n')}`);
  }
  if (report.console) {
    sections.push(
      `Console${report.consoleTruncated ? ' (truncated)' : ''}:\n${report.console}`,
    );
  }
  sections.push(
    `Summary: ${report.steps.length} ops in ${Math.round(report.wallMs)}ms (page ${Math.round(report.opMs)}ms).`,
  );
  return sections.join('\n\n');
}

function buildProgramToolResult(report: ProgramReportInput): ToolResult {
  const writes = report.steps.filter((step) => step.write === true);
  const unfinishedWrites = report.unfinishedOps.filter((op) => WRITE_OPS[op] === true);
  const failed = !report.ok;
  const text = formatProgramReportText(report, writes, unfinishedWrites);
  const failure = report.failure;
  const valueData = failed ? undefined : decodeProgramValue(report.valueJson);
  const content: ToolResultContent[] = failed
    ? [{ type: 'text', text }]
    : [{ type: 'text', text }, ...report.media];

  return {
    tool_name: 'browser',
    text,
    content,
    ...(failed ? { isError: true } : {}),
    details: {
      action: 'run_script',
      browserProgram: {
        ok: report.ok,
        ops: report.steps.length,
        refusedOps: report.refusedOps,
        wallMs: Math.round(report.wallMs),
        opMs: Math.round(report.opMs),
        opRoundTripMs: Math.round(report.opRoundTripMs),
        writes: writes.length,
        ...(failure ? { failure } : {}),
        ...(report.unfinishedOps.length > 0 ? { unfinishedOps: report.unfinishedOps } : {}),
        steps: report.steps,
      },
    },
    programmatic: {
      data: {
        action: 'run_script',
        ok: report.ok,
        ...(valueData ?? {}),
        ops: report.steps.length,
        writes: [
          ...writes.map((w) => ({
            op: w.op,
            ...(w.target ? { target: w.target } : {}),
            ...(w.tabId === undefined ? {} : { tabId: w.tabId }),
            outcome: w.outcome ?? 'ok',
          })),
          ...unfinishedWrites.map((op) => ({
            op,
            outcome: 'unknown',
          })),
        ],
        ...(failure
          ? {
              failure: {
                ...failure,
                message: formatFailureSummary(report),
              },
            }
          : {}),
        ...(report.stopNote ? { stopNote: report.stopNote } : {}),
        ...(report.stateNote ? { stateNote: report.stateNote } : {}),
      },
    },
  };
}

class BrowserProgramRun {
  private readonly startedAt = performance.now();
  private readonly steps: BrowserProgramStepSummary[] = [];
  private readonly media: ToolResultContent[] = [];
  private readonly opController = new AbortController();
  private readonly initialStateJson: string | undefined;
  private readonly worker: BrowserProgramWorkerLike;
  private opMs = 0;
  private opsStarted = 0;
  private readonly unfinishedOps = new Set<{ readonly op: string }>();
  private readonly opTasks = new Set<Promise<void>>();
  private refusedOps = 0;
  private takeover: { readonly message: string; refused: number } | undefined;
  private consoleText = '';
  private consoleBytes = 0;
  private consoleTruncated = false;
  private stopNote: string | undefined;
  private hostFailure: BrowserProgramError | undefined;
  private settled = false;
  private resolveDone:
    | ((done: Extract<WorkerInboundMessage, { type: 'done' }> | undefined) => void)
    | undefined;
  private readonly done: Promise<Extract<WorkerInboundMessage, { type: 'done' }> | undefined>;

  constructor(
    private readonly request: BrowserProgramRunRequest,
    private readonly stateStore: BrowserProgramStateStore,
    private readonly limits: {
      readonly createWorker: () => BrowserProgramWorkerLike;
      readonly maxOps: number;
      readonly onDisposeFailure?: BrowserProgramRunnerOptions['onDisposeFailure'];
    },
  ) {
    this.initialStateJson = stateStore.read(request.ctx.sessionId);
    this.worker = limits.createWorker();
    this.done = new Promise((resolve) => {
      this.resolveDone = resolve;
    });
  }

  async run(): Promise<ToolResult> {
    const { request, worker } = this;
    const timeoutTimer = setTimeout(
      () =>
        this.stop({
          kind: 'timeout',
          name: 'TimeoutError',
          message: 'time limit',
        }),
      request.timeoutMs + TIMEOUT_SLACK_MS,
    );
    timeoutTimer.unref?.();
    const onAbort = () =>
      this.stop(
        {
          kind: 'guest',
          name: 'AbortError',
          message: 'The program was cancelled.',
        },
        'The program was cancelled.',
      );
    request.signal?.addEventListener('abort', onAbort, { once: true });
    if (request.signal?.aborted) onAbort();

    worker.on('message', (msg) => this.onMessage(msg));
    worker.on('error', (error) =>
      this.stop({
        kind: 'guest',
        name: 'Error',
        message: `The program runtime crashed: ${error.message}`,
      }),
    );
    worker.on('exit', () =>
      this.stop({
        kind: 'guest',
        name: 'Error',
        message: 'The program runtime exited unexpectedly.',
      }),
    );

    worker.postMessage({
      type: 'start',
      code: request.code,
      ...(this.initialStateJson === undefined ? {} : { initialStateJson: this.initialStateJson }),
      maxHeapBytes: MAX_HEAP_BYTES,
      deadlineAt: Date.now() + request.timeoutMs,
    });

    const outcome = await this.done;
    if (outcome?.disposeFailure !== undefined) {
      this.limits.onDisposeFailure?.({
        sessionId: request.ctx.sessionId,
        ...(request.ctx.turnId ? { turnId: request.ctx.turnId } : {}),
        message: outcome.disposeFailure,
      });
    }
    clearTimeout(timeoutTimer);
    request.signal?.removeEventListener('abort', onAbort);
    this.opController.abort();
    try {
      await worker.terminate();
    } catch {
      // Worker may already have exited.
    }
    await this.settleRunningOps();
    return this.report(outcome);
  }

  private async settleRunningOps(): Promise<void> {
    if (this.opTasks.size === 0) return;
    let release = () => {};
    const budget = new Promise<void>((resolve) => {
      release = resolve;
    });
    const timer = setTimeout(release, SETTLE_OPS_BUDGET_MS);
    timer.unref?.();
    await Promise.race([Promise.all([...this.opTasks]), budget]);
    clearTimeout(timer);
  }

  private finish(done: Extract<WorkerInboundMessage, { type: 'done' }> | undefined): void {
    if (this.settled) return;
    this.settled = true;
    this.resolveDone?.(done);
  }

  private stop(failure: BrowserProgramError, note?: string): void {
    if (this.settled) return;
    this.hostFailure ??= failure;
    this.stopNote ??= note;
    this.opController.abort();
    this.finish(undefined);
  }

  private onMessage(message: WorkerInboundMessage): void {
    if (message.type === 'op') {
      const task = this.handleOp(message.id, message.opJson);
      this.opTasks.add(task);
      void task.finally(() => this.opTasks.delete(task));
      return;
    }
    if (message.type === 'console') {
      this.appendConsole(message.line);
      return;
    }
    this.finish(message);
  }

  private appendConsole(line: string): void {
    if (this.consoleTruncated) return;
    const chunk = `${line}\n`;
    const bytes = Buffer.byteLength(chunk, 'utf8');
    if (this.consoleBytes + bytes > MAX_CONSOLE_BYTES) {
      this.consoleTruncated = true;
      return;
    }
    this.consoleBytes += bytes;
    this.consoleText += chunk;
  }

  private async handleOp(id: number, opJson: string): Promise<void> {
    try {
      await this.runOp(id, opJson);
    } catch (error) {
      this.stop({
        kind: 'guest',
        name: 'Error',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async runOp(id: number, opJson: string): Promise<void> {
    const op = parseOpJson(opJson);
    const opName = typeof op.op === 'string' ? op.op : 'unknown';
    if (this.takeover) {
      this.refuseAfterTakeover(id, this.takeover);
      return;
    }
    if (this.opsStarted >= this.limits.maxOps) {
      this.refusePastOpLimit(id);
      return;
    }
    if (this.settled) return;
    this.opsStarted += 1;
    const inflight = { op: opName };
    this.unfinishedOps.add(inflight);
    const opStartedAt = performance.now();
    const execution = await this.request.runOp(op, this.opController.signal);
    const elapsed = performance.now() - opStartedAt;
    this.unfinishedOps.delete(inflight);

    const step = buildStepSummary(opName, execution.result, op, elapsed);
    this.steps.push(step);
    this.opMs += step.durationMs;
    if (execution.media) this.media.push(...execution.media);

    const fatal = checkImmediateStop(step, execution.result);
    if (fatal) {
      this.stop(fatal.failure, fatal.note);
      return;
    }
    if (step.code === 'BROWSER_USER_TAKEOVER') {
      this.noteTakeover(execution.result);
    }
    if (!this.settled) {
      this.worker.postMessage({
        type: 'op_result',
        id,
        resultJson: JSON.stringify(execution.result),
      });
    }
  }

  private refuseAfterTakeover(
    id: number,
    takeover: { readonly message: string; refused: number },
  ): void {
    if (this.settled) return;
    takeover.refused += 1;
    const failure: BrowserProgramError = {
      kind: 'browser',
      name: 'BrowserError',
      code: 'BROWSER_USER_TAKEOVER',
      message: takeover.message,
    };
    if (takeover.refused > MAX_REFUSALS) {
      this.stop(
        this.hostFailure ?? failure,
        'The program kept calling the page after the user took over the Browser and was stopped; its state was not saved.',
      );
      return;
    }
    this.postRefusal(id, 'BROWSER_USER_TAKEOVER', takeover.message);
  }

  private refusePastOpLimit(id: number): void {
    if (this.settled) return;
    const { maxOps } = this.limits;
    this.refusedOps += 1;
    const message = `BROWSER_OP_LIMIT: the program ran ${maxOps} page operations; no more run in this program.`;
    this.hostFailure ??= {
      kind: 'browser',
      name: 'BrowserError',
      code: 'BROWSER_OP_LIMIT',
      message,
    };
    if (this.refusedOps > MAX_REFUSALS) {
      this.stop(
        this.hostFailure,
        `The program kept calling the page after its limit of ${maxOps} page operations and was stopped; its state was not saved.`,
      );
      return;
    }
    this.postRefusal(id, 'BROWSER_OP_LIMIT', message);
  }

  private postRefusal(id: number, code: string, message: string): void {
    this.worker.postMessage({
      type: 'op_result',
      id,
      resultJson: JSON.stringify({
        ok: false,
        error: { code, message },
      }),
    });
  }

  private noteTakeover(result: BrowserProgramOpExecutionResult['result']): void {
    if (this.takeover) return;
    const message = readErrorMessage(result.error) ?? 'BROWSER_USER_TAKEOVER';
    this.takeover = { message, refused: 0 };
    this.hostFailure ??= {
      kind: 'browser',
      name: 'BrowserError',
      code: 'BROWSER_USER_TAKEOVER',
      message,
    };
  }

  private report(
    outcome: Extract<WorkerInboundMessage, { type: 'done' }> | undefined,
  ): ToolResult {
    const workerSummary = outcome
      ? outcome.ok
        ? {
            ok: true as const,
            ...(outcome.valueJson === undefined ? {} : { valueJson: outcome.valueJson }),
            opRoundTripMs: outcome.opRoundTripMs,
          }
        : {
            ok: false as const,
            failure: outcome.error,
            opRoundTripMs: outcome.opRoundTripMs,
          }
      : { ok: false as const, opRoundTripMs: 0 };
    const stateNote =
      outcome && !this.stopNote
        ? saveProgramState(
            this.stateStore,
            this.request.ctx.sessionId,
            outcome,
            this.initialStateJson,
          )
        : undefined;
    const failure = this.hostFailure ?? (workerSummary.ok ? undefined : workerSummary.failure);
    return buildProgramToolResult({
      ok: this.hostFailure === undefined && workerSummary.ok,
      ...('valueJson' in workerSummary && workerSummary.valueJson !== undefined
        ? { valueJson: workerSummary.valueJson }
        : {}),
      ...(failure ? { failure } : {}),
      ...(this.stopNote ? { stopNote: this.stopNote } : {}),
      steps: [...this.steps],
      unfinishedOps: [...this.unfinishedOps].map(({ op }) => op),
      refusedOps: this.refusedOps,
      opLimit: this.limits.maxOps,
      timeoutMs: this.request.timeoutMs,
      wallMs: performance.now() - this.startedAt,
      opMs: this.opMs,
      opRoundTripMs: workerSummary.opRoundTripMs,
      console: this.consoleText.trimEnd(),
      consoleTruncated: this.consoleTruncated,
      ...(stateNote ? { stateNote } : {}),
      media: this.media,
    });
  }
}
