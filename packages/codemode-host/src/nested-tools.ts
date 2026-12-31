/**
 * Out-of-context nested tool calls (W07 part B).
 *
 * A codemode script reaches tools ONLY through the injected invoker — the ONE
 * gateway `executeTool` (plan §2.4.5 :185: scripts "получают только
 * инжектированные tools/models/pages"; C :775: "Nested calls bounded (pi
 * defaults/oversized argument/result omissions)"). The gateway applies
 * validation, admission, permission and the tool_call/tool_result dispatcher
 * events exactly as for direct calls; nested results never reach the model —
 * only the script's own output and projected media attachments do.
 *
 * Script-value mapping: failed calls (`isError: true`) always reject with the
 * tool's error text even when `structuredContent` is present; otherwise a tool
 * that declares `outputSchema` resolves to its `structuredContent`, and any
 * other tool resolves to its text content.
 */

import type { ToolResult, ToolResultContent } from '@mavis/agent-core/tools';
import { renderToolSample, toCodemodeIdentifier } from '@earendil-works/pi-codemode/declarations';
import type { CodemodeJsonSchema, CodemodeTool } from '@earendil-works/pi-codemode';

/** pi default: argument previews in the nested-call record (execute.ts :40). */
export const ARGS_PREVIEW_CHARS = 200;
/** pi default: error previews in the nested-call record (execute.ts :41). */
export const ERROR_PREVIEW_CHARS = 500;

/** Status of one nested call, pi `CodemodeNestedCall` shape (:103–110). */
export type CodemodeNestedCallStatus = 'running' | 'ok' | 'error' | 'cancelled';

export interface CodemodeNestedCall {
  /** Tool call id of the nested call, `<parent id>/<n>` — assigned by the gateway. */
  id: string;
  name: string;
  /** Compact JSON of the arguments, truncated for display. */
  args: string;
  status: CodemodeNestedCallStatus;
  durationMs?: number;
  /** Error text, truncated for display. */
  error?: string;
  /** Normalized todo snapshot preserved for successful nested `todowrite` calls. */
  todos?: unknown;
}

/** One multimodal image/video block captured from a nested child tool before `toScriptValue` strips it. */
export interface CodemodeCapturedMedia {
  readonly childToolCallId: string;
  readonly toolName: string;
  readonly content: Extract<ToolResultContent, { type: 'image' | 'video' }>;
  /** Adjacent `[Image: original WxH, displayed at WxH...]` note emitted by image-processing hooks. */
  readonly dimensionNote?: string;
}

/** The gateway surface a host injects. `invoker` IS the gateway executeTool. */
export interface NestedToolInvoker {
  invoke(
    name: string,
    args: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<{ toolCallId: string; result: ToolResult; isError: boolean }>;
}

/** A callable tool as the host exposes it to scripts (declaration + schema). */
export interface CallableToolDeclaration {
  name: string;
  description?: string;
  inputSchema?: CodemodeJsonSchema;
  outputSchema?: CodemodeJsonSchema;
  /** The script receives `{ isError, output, data }`, also for a failed call, instead of text. */
  returnsResultObject?: boolean;
}

export function truncateText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 3)}...` : text;
}

export function previewArgs(args: unknown): string {
  if (args === undefined) return '';
  try {
    return truncateText(JSON.stringify(args) ?? '', ARGS_PREVIEW_CHARS);
  } catch {
    return '';
  }
}

function textOf(result: ToolResult): string {
  return (result.content ?? [])
    .filter((block: { type: string }): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

const IMAGE_DIMENSION_NOTE_PATTERN = /^\[Image: original \d+x\d+, displayed at \d+x\d+\./u;

function readFollowingImageNote(next: unknown): string | undefined {
  if (!next || typeof next !== 'object' || Reflect.get(next, 'type') !== 'text') return undefined;
  const text = Reflect.get(next, 'text');
  return typeof text === 'string' && IMAGE_DIMENSION_NOTE_PATTERN.test(text) ? text : undefined;
}

/**
 * Extracts image/video blocks (and any adjacent image dimension note) from a
 * nested child result before `toScriptValue` reduces it to guest text/JSON.
 */
export function extractNestedResultMedia(
  childToolCallId: string,
  toolName: string,
  result: ToolResult,
): CodemodeCapturedMedia[] {
  const content = Array.isArray(result.content) ? result.content : [];
  const captured: CodemodeCapturedMedia[] = [];
  for (let index = 0; index < content.length; index += 1) {
    const block = content[index];
    if (!block || typeof block !== 'object') continue;
    if (block.type !== 'image' && block.type !== 'video') continue;
    if (typeof block.data !== 'string' || typeof block.mimeType !== 'string') continue;
    const dimensionNote =
      block.type === 'image' ? readFollowingImageNote(content[index + 1]) : undefined;
    captured.push({
      childToolCallId,
      toolName,
      content: block,
      ...(dimensionNote ? { dimensionNote } : {}),
    });
  }
  return captured;
}

/**
 * Typed error thrown inside `run_code` scripts when a nested tool call fails.
 * Preserves `.toolName` across the QuickJS bridge so scripts can `try/catch`
 * per-tool failures cleanly (`error instanceof ToolCallError`).
 */
export class ToolCallError extends Error {
  readonly toolName: string;

  constructor(toolName: string, message: string) {
    super(message);
    this.name = 'ToolCallError';
    this.toolName = toolName;
  }
}

/**
 * The value a script receives for a nested call — pinned `toScriptValue`
 * semantics against OUR ToolResult.
 */
export function toScriptValue(tool: CallableToolDeclaration, result: ToolResult, isError: boolean): unknown {
  const text = textOf(result);
  if (tool.returnsResultObject) {
    const data = result.programmatic?.data;
    return { isError, output: text, ...(data === undefined ? {} : { data }) };
  }
  if (isError) throw new ToolCallError(tool.name, text || `Tool "${tool.name}" failed`);
  const hasOutputSchema = tool.outputSchema !== undefined && tool.outputSchema !== false;
  if (hasOutputSchema && result.structuredContent !== undefined) return result.structuredContent;
  return text;
}

export interface CreateNestedToolsInput {
  readonly parentToolCallId: string;
  readonly tools: readonly CallableToolDeclaration[];
  readonly invoker: NestedToolInvoker;
  /** Appended on every record state change (host streams progress). */
  readonly onCallsChanged?: (calls: readonly CodemodeNestedCall[]) => void;
}

export interface NestedToolsResult {
  readonly sandboxTools: CodemodeTool[];
  readonly calls: readonly CodemodeNestedCall[];
  /** Multimodal blocks captured from nested tool results in execution order. */
  readonly capturedMedia: readonly CodemodeCapturedMedia[];
  /** Calls still `running` were cut off: script end, timeout, abort (pinned :534–537). */
  readonly settleCancelled: () => void;
}

/**
 * Build the sandbox tool set. Every sandbox `execute` routes through the
 * invoker — there is deliberately no direct-execution path.
 */
export function createNestedCodemodeTools(input: CreateNestedToolsInput): NestedToolsResult {
  const { parentToolCallId, invoker, onCallsChanged } = input;
  const calls: CodemodeNestedCall[] = [];
  const capturedMedia: CodemodeCapturedMedia[] = [];
  const publish = () => onCallsChanged?.(calls.map((call) => ({ ...call })));

  const sandboxTools: CodemodeTool[] = input.tools.map((tool) => ({
    name: tool.name,
    description: tool.description ? renderToolSample({ name: tool.name, description: tool.description }) : undefined,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    execute: async (args: unknown, context: { signal: AbortSignal }) => {
      const record: CodemodeNestedCall = {
        id: `${parentToolCallId}/?`,
        name: tool.name,
        args: previewArgs(args),
        status: 'running',
      };
      calls.push(record);
      publish();
      const startedAt = performance.now();
      try {
        const outcome = await invoker.invoke(tool.name, args, { signal: context.signal });
        record.id = outcome.toolCallId;
        record.durationMs = performance.now() - startedAt;
        if (outcome.isError) {
          record.status = context.signal.aborted ? 'cancelled' : 'error';
          record.error = truncateText(
            textOf(outcome.result) || `Tool "${tool.name}" failed`,
            ERROR_PREVIEW_CHARS,
          );
        } else {
          record.status = 'ok';
          const media = extractNestedResultMedia(outcome.toolCallId, tool.name, outcome.result);
          if (media.length > 0) {
            capturedMedia.push(...media);
          }
          if (
            tool.name.toLowerCase() === 'todowrite' &&
            outcome.result.details &&
            typeof outcome.result.details === 'object'
          ) {
            const todos = Reflect.get(outcome.result.details, 'todos');
            if (Array.isArray(todos)) {
              record.todos = todos;
            }
          }
        }
        publish();
        return toScriptValue(tool, outcome.result, outcome.isError);
      } catch (error) {
        // Invoker-thrown errors (blocked/permission) settle the record like a
        // failed call; the script sees the error text.
        if (record.status === 'running') {
          record.status = context.signal.aborted ? 'cancelled' : 'error';
          record.durationMs = performance.now() - startedAt;
          record.error = truncateText(
            error instanceof Error ? error.message : String(error),
            ERROR_PREVIEW_CHARS,
          );
          publish();
        }
        if (error instanceof ToolCallError) throw error;
        throw new ToolCallError(tool.name, error instanceof Error ? error.message : String(error));
      }
    },
  }));

  return {
    sandboxTools,
    calls,
    capturedMedia,
    settleCancelled: () => {
      for (const call of calls) {
        if (call.status === 'running') call.status = 'cancelled';
      }
      publish();
    },
  };
}

/** `searchTools`-style declaration list of every callable tool (`ALL_TOOLS`). */
export function toolCatalog(tools: readonly CallableToolDeclaration[]): Record<string, string> {
  return Object.fromEntries(
    tools.map((tool) => [toCodemodeIdentifier(tool.name), renderToolSample({ name: tool.name, description: tool.description })]),
  );
}
