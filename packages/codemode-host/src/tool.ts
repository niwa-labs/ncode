/**
 * The `codemode` tool as a gateway `RuntimeTool` (W07 part B).
 *
 * This is an EXTENSION-registered orchestration tool, not a zone-A built-in:
 * its `def`/`impl` follow the W04 tool contract (`@mavis/agent-core` ToolResult
 * with structuredContent/usage/isError; durationMs stays the executor's
 * monotonic clock — this adapter never sets it). The tool declares no
 * outputSchema, so nothing structured leaks to the model; nested calls carry
 * `parentToolCallId`, so the gateway records them under the parent exactly like
 * the pinned session does.
 */

import { Type } from '@sinclair/typebox';
import type { CodemodeScriptRoots, CodemodeStoreWrites } from '@earendil-works/pi-codemode';
import type {
  RuntimeTool,
  ToolExecutionContext,
  ToolResult,
  ToolResultContent,
} from '@mavis/agent-core/tools';

import {
  executeCodemodeScript,
  type CodemodeSandboxMode,
  type CodemodeSpillWriter,
  type CodemodeToolOutput,
} from './host.js';
import type { CallableToolDeclaration, CodemodeNestedCall, NestedToolInvoker } from './nested-tools.js';

export const CODEMODE_TOOL_NAME = 'codemode';

const codemodeSchema = Type.Object({
  code: Type.String({ description: 'Raw JavaScript source (not JSON, no code fence).' }),
  timeout_ms: Type.Optional(
    Type.Number({
      description: 'Optional wall-clock timeout in milliseconds for this script execution.',
    }),
  ),
});

/** Host artifact writer contract matching `ToolOutputArtifactRepository.write` / `PtcReturnArtifactWriter`. */
export type CodemodeReturnArtifactWriter = (input: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly text: string;
  readonly originalBytes: number;
  readonly sensitive: boolean;
}) => Promise<{
  readonly reference: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}>;

export interface CodemodeRuntimeToolDeps {
  /** Override reported `tool_name` on returned results (defaults to `codemode`). */
  readonly toolName?: string;
  /** Resolves the callable nested tools for this turn (active `direct` + `codemode`/`deferred`). */
  readonly resolveCallableTools: () => readonly CallableToolDeclaration[];
  /** The gateway invoker — the ONE executeTool funnel. */
  readonly invoker: NestedToolInvoker;
  readonly sandboxMode?: CodemodeSandboxMode;
  /** Bundled-daemon support: explicit worker file URL (see host.ts). */
  readonly workerUrl?: string | URL;
  readonly wasmPath?: string;
  readonly timeoutMs?: number;
  /** Active guest JS compute budget in ms (excluding host tool/approval waits). */
  readonly maxComputeMs?: number;
  /** Optional live deadline reader (ms since epoch) for pausable/extensible wall clocks. */
  readonly readDeadlineAtMs?: (ctx: ToolExecutionContext, timeoutMs?: number) => number | undefined;
  /** Optional live pause predicate (true while child admission/approval is waiting). */
  readonly readDeadlinePaused?: (ctx: ToolExecutionContext) => boolean;
  /** Optional clock source (defaults to `Date.now`). */
  readonly nowMs?: () => number;
  readonly maxOutputTokens?: number;
  /** Optional UTF-8 byte cap for outer script output (e.g. 64 KiB for `run_code`). */
  readonly maxOutputBytes?: number;
  /** Persists oversized script output to session artifact storage instead of dropping it. */
  readonly writeReturnArtifact?: CodemodeReturnArtifactWriter;
  /** Allowed local directories for `await import(...)` inside scripts. */
  readonly scriptRoots?: CodemodeScriptRoots;
  /** Optional predicate to omit `store()` and `load()` globals from QuickJS completely. */
  readonly disableStore?: (ctx: ToolExecutionContext) => boolean;
  /** Session store for `load()`; `store()` writes are committed via `onStoreWrites`. */
  readonly readStore?: (
    ctx: ToolExecutionContext,
  ) =>
    | Readonly<Record<string, unknown>>
    | undefined
    | Promise<Readonly<Record<string, unknown>> | undefined>;
  /** Commits `store()` writes produced by a completed or guest-error execution. */
  readonly onStoreWrites?: (
    ctx: ToolExecutionContext,
    writes: CodemodeStoreWrites,
  ) => Promise<{ readonly keys: readonly string[]; readonly bytes: number } | undefined>;
  readonly onCallsChanged?: (calls: readonly CodemodeNestedCall[]) => void;
  /** Optional host hook to post-process the outer ToolResult (e.g. media budgeting, `details.ptc`). */
  readonly finalizeResult?: (
    ctx: ToolExecutionContext,
    input: { readonly code: string; readonly timeout_ms?: number },
    output: CodemodeToolOutput,
    baseResult: ToolResult,
  ) => Promise<ToolResult> | ToolResult;
}

function buildSpillWriter(
  ctx: ToolExecutionContext,
  toolName: string,
  writeReturnArtifact: CodemodeReturnArtifactWriter,
): CodemodeSpillWriter {
  return async ({ text, originalBytes }) => {
    let payload = text;
    try {
      payload = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      // Non-JSON script output: persist verbatim.
    }
    try {
      const artifact = await writeReturnArtifact({
        sessionId: ctx.sessionId,
        turnId: ctx.turnId,
        toolCallId: ctx.toolCallId ?? 'unknown',
        toolName,
        text: payload,
        originalBytes: Math.max(originalBytes, new TextEncoder().encode(payload).byteLength),
        sensitive: false,
      });
      return {
        path: artifact.reference,
        chunked: artifact.metadata?.read_format === 'chunked_jsonl_v1',
      };
    } catch (error) {
      const code = (error as { readonly code?: unknown } | undefined)?.code;
      return { error: typeof code === 'string' ? code : 'write_failed' };
    }
  };
}

function buildDefaultMediaBlocks(output: CodemodeToolOutput): ToolResultContent[] {
  const blocks: ToolResultContent[] = [];
  for (const media of output.capturedMedia) {
    blocks.push(media.content);
    if (media.dimensionNote) {
      blocks.push({ type: 'text', text: media.dimensionNote });
    }
  }
  for (const image of output.scriptImages) {
    blocks.push({ type: 'image', data: image.data, mimeType: image.mimeType });
  }
  return blocks;
}

export function createCodemodeRuntimeTool(deps: CodemodeRuntimeToolDeps): RuntimeTool<typeof codemodeSchema> {
  const toolName = deps.toolName ?? CODEMODE_TOOL_NAME;
  return {
    def: {
      name: CODEMODE_TOOL_NAME,
      label: CODEMODE_TOOL_NAME,
      description:
        'Run JavaScript that calls other tools. The input is raw JavaScript run as an async function body in a ' +
        'QuickJS sandbox: top-level await and return work. No Node, file system, network, or timers; only the ' +
        'injected tools are callable via `tools.<name>({...})`. Only the script output reaches the model.',
      schema: codemodeSchema,
    },
    impl: {
      async execute(ctx, input, signal): Promise<ToolResult> {
        const storeSnapshot = deps.readStore ? await deps.readStore(ctx) : undefined;
        const disableStore =
          deps.disableStore?.(ctx) === true ||
          (deps.readStore !== undefined && storeSnapshot === undefined);
        const effectiveTimeoutMs = input.timeout_ms ?? deps.timeoutMs;
        const spillOutput = deps.writeReturnArtifact
          ? buildSpillWriter(ctx, toolName, deps.writeReturnArtifact)
          : undefined;
        const output = await executeCodemodeScript({
          code: input.code,
          parentToolCallId: ctx.toolCallId ?? ctx.turnId,
          callableTools: deps.resolveCallableTools(),
          invoker: deps.invoker,
          signal,
          ...(storeSnapshot !== undefined ? { store: storeSnapshot } : {}),
          ...(disableStore ? { disableStore: true } : {}),
          ...(deps.scriptRoots ? { scriptRoots: deps.scriptRoots } : {}),
          ...(deps.sandboxMode !== undefined ? { sandboxMode: deps.sandboxMode } : {}),
          ...(deps.workerUrl !== undefined ? { workerUrl: deps.workerUrl } : {}),
          ...(deps.wasmPath !== undefined ? { wasmPath: deps.wasmPath } : {}),
          ...(effectiveTimeoutMs !== undefined ? { timeoutMs: effectiveTimeoutMs } : {}),
          ...(deps.maxComputeMs !== undefined ? { maxComputeMs: deps.maxComputeMs } : {}),
          ...(deps.readDeadlineAtMs
            ? { readDeadlineAtMs: () => deps.readDeadlineAtMs!(ctx, effectiveTimeoutMs) }
            : {}),
          ...(deps.readDeadlinePaused
            ? { readDeadlinePaused: () => deps.readDeadlinePaused!(ctx) }
            : {}),
          ...(deps.nowMs !== undefined ? { nowMs: deps.nowMs } : {}),
          ...(deps.maxOutputTokens !== undefined ? { maxOutputTokens: deps.maxOutputTokens } : {}),
          ...(deps.maxOutputBytes !== undefined ? { maxOutputBytes: deps.maxOutputBytes } : {}),
          ...(spillOutput ? { spillOutput } : {}),
          ...(deps.onCallsChanged !== undefined ? { onCallsChanged: deps.onCallsChanged } : {}),
        });
        const committedStore =
          !disableStore && output.storeWrites && deps.onStoreWrites
            ? await deps.onStoreWrites(ctx, output.storeWrites)
            : undefined;
        const mediaBlocks = buildDefaultMediaBlocks(output);
        const baseResult: ToolResult = {
          tool_name: toolName,
          text: output.text,
          content: [{ type: 'text', text: output.text }, ...mediaBlocks],
          details: {
            calls: output.calls,
            ...(output.spill ? { spill: output.spill } : {}),
            ...(committedStore && committedStore.keys.length > 0
              ? {
                  ptc_store: {
                    keys: [...committedStore.keys],
                    bytes: committedStore.bytes,
                  },
                }
              : {}),
          },
          ...(output.isError ? { isError: true } : {}),
        };
        if (deps.finalizeResult) {
          return deps.finalizeResult(ctx, input, output, baseResult);
        }
        return baseResult;
      },
    },
    source: 'configured',
  };
}
