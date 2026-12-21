/**
 * Codemode script executor (W07 part B).
 *
 * Runs ONE script against the injected nested tools on `@earendil-works/pi-codemode`
 * — inline (same-thread QuickJS) or worker (fresh worker thread + fresh VM per
 * execution, pinned runtime/host.ts) sandboxes. QuickJS is a capability sandbox
 * parallel in purpose to the OS sandbox, never a replacement (U21): scripts get
 * no ambient Node, fetch, network, or timers — only injected tools.
 *
 * Result policy (C :775): a failed script keeps its partial output ("Script
 * failed" + "Script error:" block, pinned execute.ts :549–551); nested call
 * records are bounded previews; only the script's output and projected media
 * attachments reach the model.
 */

import {
  type CodemodeOutputItem,
  type CodemodeResult,
  CodemodeSandbox,
  InlineCodemodeSandbox,
  type CodemodeSandboxOptions,
  type CodemodeScriptRoots,
  type CodemodeStoreWrites,
  createPtcScriptModuleLoader,
  loadQuickJSWasm,
  parseCodemodeSource,
} from '@earendil-works/pi-codemode';

import {
  createNestedCodemodeTools,
  type CallableToolDeclaration,
  type CodemodeCapturedMedia,
  type CodemodeNestedCall,
  type NestedToolInvoker,
} from './nested-tools.js';

/** pi default: heap limit so a runaway script cannot take the host down (execute.ts :58). */
export const CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
/** pi default: token budget for script output (execute.ts :258). */
export const DEFAULT_MAX_OUTPUT_TOKENS = 10_000;
/** pi default: characters per token when estimating (:259). */
const CHARS_PER_TOKEN = 4;
/** Poll interval while the wall clock is paused for user approval. */
const WALL_CLOCK_PAUSE_POLL_MS = 250;
/** Space reserved for the truncation/spill notice when enforcing `maxOutputBytes`. */
const SPILL_NOTICE_RESERVE_BYTES = 1_024;

export type CodemodeSandboxMode = 'inline' | 'worker';

export type CodemodeSpillResult =
  | { readonly path: string; readonly chunked?: boolean }
  | { readonly error: string };

export type CodemodeSpillWriter = (input: {
  readonly text: string;
  readonly originalBytes: number;
}) => Promise<CodemodeSpillResult>;

export interface CodemodeExecuteInput {
  readonly code: string;
  readonly parentToolCallId: string;
  readonly callableTools: readonly CallableToolDeclaration[];
  readonly invoker: NestedToolInvoker;
  readonly signal?: AbortSignal;
  /** Values the script reads with `load(key)`. */
  readonly store?: Readonly<Record<string, unknown>>;
  /** When true, omits `store()` and `load()` globals from the QuickJS runtime completely. */
  readonly disableStore?: boolean;
  /** Allowed local directories for `await import(...)` inside the script. */
  readonly scriptRoots?: CodemodeScriptRoots;
  readonly sandboxMode?: CodemodeSandboxMode;
  readonly maxOutputTokens?: number;
  /** Optional UTF-8 byte budget for outer script output (e.g. 64 KiB for `run_code`). */
  readonly maxOutputBytes?: number;
  /** Optional host callback that persists oversized output to artifact storage. */
  readonly spillOutput?: CodemodeSpillWriter;
  readonly timeoutMs?: number;
  /** Active guest JS compute budget in ms (excluding host tool/approval waits). */
  readonly maxComputeMs?: number;
  /** Live deadline reader (ms since epoch) for pausable/extensible wall clocks. */
  readonly readDeadlineAtMs?: () => number | undefined;
  /** Live pause predicate; when true, the wall clock waits until admission resumes. */
  readonly readDeadlinePaused?: () => boolean;
  /** Clock source for wall-clock deadline checks (defaults to `Date.now`). */
  readonly nowMs?: () => number;
  readonly onCallsChanged?: (calls: readonly CodemodeNestedCall[]) => void;
  /**
   * Bundled-daemon support: explicit worker file URL. Source-tree runs resolve
   * pi-codemode's own worker automatically; a bundled host chunk cannot, so
   * the build emits dist/codemode-worker.js and the caller passes its URL.
   */
  readonly workerUrl?: string | URL;
  /** Path to the QuickJS module shipped with a bundled worker. */
  readonly wasmPath?: string;
}

export interface CodemodeToolOutput {
  readonly text: string;
  readonly header: string;
  readonly rawOutput: string;
  readonly truncated: boolean;
  readonly isError: boolean;
  readonly errorKind?: 'script' | 'timeout' | 'aborted' | 'sandbox';
  readonly errorBudget?: 'compute';
  readonly errorMessage?: string;
  readonly wallTimeMs: number;
  readonly calls: readonly CodemodeNestedCall[];
  /** Multimodal blocks captured from nested tool calls before `toScriptValue` reduced them. */
  readonly capturedMedia: readonly CodemodeCapturedMedia[];
  /** Images emitted directly via the script's `image()` helper. */
  readonly scriptImages: readonly { readonly data: string; readonly mimeType: string }[];
  /** Artifact spill receipt when oversized output was persisted by `spillOutput`. */
  readonly spill?: CodemodeSpillResult;
  /** `store()` writes of a completed or guest-error script; persisting them is the host's job. */
  readonly storeWrites?: CodemodeStoreWrites;
}

function valueText(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Pinned `formatOutput` (:262–295): multi-text layout + one console block. */
function formatOutput(output: readonly CodemodeOutputItem[]): {
  texts: string[];
  scriptImages: { readonly data: string; readonly mimeType: string }[];
} {
  const total = output.filter((item) => item.type === 'text' && !item.console).length;
  const texts: string[] = [];
  const consoleLines: string[] = [];
  const scriptImages: { readonly data: string; readonly mimeType: string }[] = [];
  let index = 0;
  for (const item of output) {
    if (item.type === 'image') {
      texts.push(`[image ${item.mimeType}]`);
      scriptImages.push({ data: item.data, mimeType: item.mimeType });
    } else if (item.console) {
      consoleLines.push(item.text);
    } else {
      index++;
      texts.push(total > 1 ? `==> text ${index}/${total} <==\n${item.text}` : item.text);
    }
  }
  if (consoleLines.length > 0) {
    texts.push(`<console_output>\n${consoleLines.join('\n')}\n</console_output>`);
  }
  return { texts, scriptImages };
}

/** Pinned `truncateOutput` head/tail split (:427–456), text-only (no temp spill here). */
export function truncateScriptOutput(text: string, maxTokens: number): { text: string; truncated: boolean } {
  const budget = maxTokens * CHARS_PER_TOKEN;
  if (text.length <= budget) return { text, truncated: false };
  const headChars = Math.floor(budget / 2);
  const tailChars = budget - headChars;
  const removed = text.length - headChars - tailChars;
  const head = text.slice(0, headChars);
  const tail = tailChars > 0 ? text.slice(-tailChars) : '';
  return {
    text:
      `Warning: truncated output (original token count: ${Math.ceil(text.length / CHARS_PER_TOKEN)})\n` +
      `Total output lines: ${text.split('\n').length}\n\n` +
      `${head}…${Math.ceil(removed / CHARS_PER_TOKEN)} tokens truncated…${tail}`,
    truncated: true,
  };
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function truncateUtf8(value: string, maximumBytes: number): string {
  const bytes = new TextEncoder().encode(value);
  if (bytes.byteLength <= maximumBytes) return value;
  return new TextDecoder().decode(bytes.slice(0, Math.max(0, maximumBytes)), { stream: true });
}

function formatSpillNote(
  shownBytes: number,
  totalBytes: number,
  spill: CodemodeSpillResult | undefined,
): string {
  const head = `[Output truncated: showing ${shownBytes} of ${totalBytes} bytes.`;
  if (spill && 'path' in spill) {
    const chunked = spill.chunked
      ? " Artifact format: chunked JSONL; concatenate each chunk row's text field in index order."
      : '';
    return `${head} The full output is saved at ${spill.path}; read it with the read tool and continue with offset, or return a smaller value.${chunked}]`;
  }
  const lost = spill ? ` The full output could not be saved (${spill.error}) and is unavailable.` : '';
  return `${head} Return a smaller value or aggregate inside the script.${lost}]`;
}

function formatCallSummary(calls: readonly CodemodeNestedCall[]): string {
  if (calls.length === 0) return 'No tool calls were made.';
  return `Tool calls made before the failure (they are not undone): ${calls
    .map((call) => `${call.name} (${call.status})`)
    .join(', ')}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function findHyphenatedToolAccessHint(
  code: string,
  callableTools: readonly CallableToolDeclaration[],
): string | undefined {
  for (const tool of callableTools) {
    if (!tool.name.includes('-')) continue;
    const pattern = new RegExp(`\\btools\\.${escapeRegExp(tool.name)}(?![A-Za-z0-9_$])`, 'u');
    if (pattern.test(code)) {
      return `A tool name containing "-" needs bracket access: JavaScript reads tools.${tool.name} as a subtraction. Write tools[${JSON.stringify(tool.name)}] instead.`;
    }
  }
  return undefined;
}

function formatError(
  result: Extract<CodemodeResult, { ok: false }>,
  calls: readonly CodemodeNestedCall[],
  code: string,
  callableTools: readonly CallableToolDeclaration[],
): string {
  const { error } = result;
  const head =
    error.kind === 'script'
      ? (error.stack ?? `${error.name ?? 'Error'}: ${error.message}`)
      : error.kind === 'timeout'
        ? `Script timed out: ${error.message}`
        : error.kind === 'aborted'
          ? `Script aborted: ${error.message}`
          : `Script sandbox failed: ${error.message}`;
  const hint =
    error.kind === 'script' ? findHyphenatedToolAccessHint(code, callableTools) : undefined;
  return hint
    ? `${head}\n\n${hint}\n\n${formatCallSummary(calls)}`
    : `${head}\n\n${formatCallSummary(calls)}`;
}

interface DynamicWallClock {
  readonly signal: AbortSignal | undefined;
  readonly didExpire: () => boolean;
  readonly dispose: () => void;
}

/**
 * Arms a pausable, extensible wall-clock controller when the host provides a
 * live deadline reader (`readDeadlineAtMs`). While `readDeadlinePaused()` is
 * true (e.g. a child tool is waiting for user approval), the timer rechecks
 * instead of aborting the script; when a foreground Bash child extends the
 * batch deadline, the timer reschedules to the extended deadline.
 */
function createDynamicWallClock(input: CodemodeExecuteInput): DynamicWallClock {
  if (!input.readDeadlineAtMs) {
    return {
      signal: input.signal,
      didExpire: () => false,
      dispose: () => {},
    };
  }
  const nowMs = input.nowMs ?? Date.now;
  const readDeadlineAtMs = input.readDeadlineAtMs;
  const readDeadlinePaused = input.readDeadlinePaused;
  const controller = new AbortController();
  let expired = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const onExternalAbort = () => {
    clearTimer();
    if (!controller.signal.aborted) {
      controller.abort(input.signal?.reason);
    }
  };

  if (input.signal) {
    if (input.signal.aborted) {
      controller.abort(input.signal.reason);
    } else {
      input.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const arm = () => {
    clearTimer();
    if (disposed || controller.signal.aborted) return;
    if (readDeadlinePaused?.() === true) {
      timer = setTimeout(arm, WALL_CLOCK_PAUSE_POLL_MS);
      timer.unref?.();
      return;
    }
    const deadline = readDeadlineAtMs();
    if (deadline === undefined || !Number.isFinite(deadline)) return;
    const remaining = deadline - nowMs();
    if (remaining <= 0) {
      expired = true;
      controller.abort(new Error('Script exceeded wall-clock deadline'));
      return;
    }
    timer = setTimeout(arm, Math.min(remaining, 2_147_483_647));
    timer.unref?.();
  };

  arm();

  return {
    signal: controller.signal,
    didExpire: () => expired,
    dispose: () => {
      disposed = true;
      clearTimer();
      input.signal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

/**
 * Execute one script. The sandbox sees ONLY the injected tools; every nested
 * call goes through `invoker.invoke` (the gateway).
 */
export async function executeCodemodeScript(input: CodemodeExecuteInput): Promise<CodemodeToolOutput> {
  const startedAt = performance.now();
  const { code, options: sourceOptions } = parseCodemodeSource(input.code);

  const nested = createNestedCodemodeTools({
    parentToolCallId: input.parentToolCallId,
    tools: input.callableTools,
    invoker: input.invoker,
    onCallsChanged: input.onCallsChanged,
  });

  const wallClock = createDynamicWallClock(input);
  // When a live pausable wall clock owns the deadline, disable the sandbox's
  // static timeout so approvals and Bash extensions cannot be cut short.
  const staticTimeoutMs = input.readDeadlineAtMs
    ? Number.POSITIVE_INFINITY
    : (sourceOptions.timeoutMs ?? input.timeoutMs ?? Number.POSITIVE_INFINITY);

  const sandboxOptions: CodemodeSandboxOptions = {
    tools: nested.sandboxTools,
    timeoutMs: staticTimeoutMs,
    ...(input.maxComputeMs !== undefined ? { maxComputeMs: input.maxComputeMs } : {}),
    memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
    ...(input.scriptRoots ? { scriptRoots: input.scriptRoots } : {}),
    // Bundled-daemon support: the worker file must exist beside the host chunk
    // (the source tree resolves it next to pi-codemode's dist automatically).
    ...(input.workerUrl ? { workerUrl: input.workerUrl } : {}),
    ...(input.wasmPath ? { wasm: loadQuickJSWasm(input.wasmPath) } : {}),
  };

  let result: CodemodeResult;
  try {
    if (input.sandboxMode === 'inline') {
      const sandbox = new InlineCodemodeSandbox({
        ...sandboxOptions,
        wasm: sandboxOptions.wasm ?? loadQuickJSWasm(),
        ...(input.scriptRoots ? { moduleLoader: createPtcScriptModuleLoader(input.scriptRoots) } : {}),
      });
      try {
        result = await sandbox.execute(code, {
          signal: wallClock.signal,
          store: input.store,
          ...(input.disableStore ? { disableStore: true } : {}),
        });
      } finally {
        await sandbox.close();
      }
    } else {
      const sandbox = new CodemodeSandbox(sandboxOptions);
      try {
        result = await sandbox.execute(code, {
          signal: wallClock.signal,
          store: input.store,
          ...(input.disableStore ? { disableStore: true } : {}),
        });
      } finally {
        await sandbox.close();
      }
    }
  } finally {
    wallClock.dispose();
  }

  if (!result.ok && wallClock.didExpire() && result.error.budget !== 'compute') {
    const budgetLabel =
      input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs)
        ? ` (${Math.round(input.timeoutMs)} ms)`
        : '';
    result = {
      ok: false,
      error: {
        kind: 'timeout',
        message: `Execution exceeded wall-clock timeout${budgetLabel}`,
      },
      output: result.output,
      calls: result.calls,
      storeWrites: undefined,
    };
  }

  // Calls still marked running were cut off by script end, timeout, or abort.
  nested.settleCancelled();

  const { texts: scriptTexts, scriptImages } = formatOutput(result.output);
  if (result.ok && result.value !== undefined) {
    // A returned value is appended like text() (pinned execute.ts :545–547).
    scriptTexts.push(valueText(result.value));
  }
  if (!result.ok) {
    scriptTexts.push(`Script error:\n${formatError(result, nested.calls, code, input.callableTools)}`);
  }
  const joined = scriptTexts.join('\n');
  const wallTimeMs = performance.now() - startedAt;
  const wallTime = (wallTimeMs / 1000).toFixed(1);
  const header = `${result.ok ? 'Script completed' : 'Script failed'}\nWall time ${wallTime} seconds\nOutput:\n`;

  const rawBytes = utf8Bytes(joined);
  const headerBytes = utf8Bytes(header);
  let text: string;
  let truncated = false;
  let spill: CodemodeSpillResult | undefined;

  if (input.maxOutputBytes !== undefined && headerBytes + rawBytes > input.maxOutputBytes) {
    truncated = true;
    if (input.spillOutput) {
      spill = await input.spillOutput({ text: joined, originalBytes: rawBytes });
    }
    const available = Math.max(
      0,
      input.maxOutputBytes - headerBytes - SPILL_NOTICE_RESERVE_BYTES,
    );
    const shown = truncateUtf8(joined, available);
    const shownBytes = utf8Bytes(shown);
    const note = formatSpillNote(shownBytes, rawBytes, spill);
    text = `${header}${shown}\n${note}`;
  } else {
    const budgeted = truncateScriptOutput(joined, input.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS);
    truncated = budgeted.truncated;
    if (budgeted.truncated) {
      if (input.spillOutput) {
        spill = await input.spillOutput({ text: joined, originalBytes: rawBytes });
      }
      const shownBytes = utf8Bytes(budgeted.text);
      const note = formatSpillNote(shownBytes, rawBytes, spill);
      text = `${header}${budgeted.text}\n\n${note}`;
    } else {
      text = `${header}${budgeted.text}`;
    }
  }

  const storeWrites = result.ok
    ? result.storeWrites
    : result.error.kind === 'script'
      ? result.storeWrites
      : undefined;
  return {
    text,
    header,
    rawOutput: joined,
    truncated,
    isError: !result.ok,
    ...(!result.ok
      ? {
          errorKind: result.error.kind,
          ...(result.error.budget ? { errorBudget: result.error.budget } : {}),
          errorMessage: result.error.message,
        }
      : {}),
    wallTimeMs,
    calls: nested.calls,
    capturedMedia: nested.capturedMedia,
    scriptImages,
    ...(spill ? { spill } : {}),
    ...(storeWrites ? { storeWrites } : {}),
  };
}
