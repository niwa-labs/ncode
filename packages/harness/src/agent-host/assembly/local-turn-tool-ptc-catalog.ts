import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Type } from '@sinclair/typebox';
import type { RuntimeTool, ToolExecutionContext } from '@mavis/agent-core/tools';
import { isMcpInvokeTool } from '@mavis/agent-tools';
import {
  assertNoSymlinkBelow,
  createLocalBashToolDefinition,
  createSavePtcScriptTool,
  resolveLocalBashShell,
  resolvePtcScriptRoots,
  type PtcScriptDirectoryInput,
  type PtcScriptRoots,
} from '@mavis/agent-tools/desktop';
import { createCodemodeRuntimeTool, type NestedToolInvoker } from '@mavis/codemode-host';

import type { LocalTurnPtcScriptHost } from './local-turn-tool-ptc/local-turn-tool-ptc-scripts.js';
import {
  isPtcScriptsEnabled,
  isPtcStoreEnabled,
  type CodemodeBetaFlags,
} from '../codemode-gate.js';
import {
  readPtcChildTools,
  readPtcTurnReminder,
  registerPtcChildTools,
  registerPtcTurnReminder,
} from '../execution/ptc/catalog.js';
import type { PtcReturnArtifactWriter } from '../execution/ptc/return-spill.js';
import { WALL_CLOCK_HINT } from '../execution/ptc/run-code-description.js';
import type { PtcSessionStore } from '../execution/ptc/session-store/index.js';
import {
  evaluatePtcChildTargetPolicy,
  isPtcChildTool,
  isPtcDirectTool,
  PTC_MCP_INVOKE_REFUSAL_MESSAGE,
} from '../runner/policy/local-turn-tool-ptc-policy.js';

export {
  PTC_MCP_INVOKE_REFUSAL_MESSAGE,
  readPtcChildTools,
  readPtcTurnReminder,
  registerPtcChildTools,
  registerPtcTurnReminder,
};

/** Default `@mavis/codemode-host` worker entry beside this compiled module. */
export function defaultPtcWorkerUrl(): URL {
  return new URL('./codemode-worker.js', import.meta.url);
}

/**
 * Host-neutral options for `createPtcRunCodeTool`, powered by
 * `@mavis/codemode-host` (`quickjs-wasi` worker sandbox).
 */
export interface PtcRunCodeToolOptions {
  /** Host-selected Worker entry (`HarnessDependencies.ptc`); see `defaultPtcWorkerUrl`. */
  readonly workerUrl?: URL;
  /** Host calling conventions for the listed children placed in `run_code`'s description. */
  readonly runCodeParagraphs?: (childTools: readonly RuntimeTool[]) => readonly string[];
  /** Saves a return value over 64 KiB as a Session tool-output artifact. */
  readonly writeReturnArtifact?: PtcReturnArtifactWriter;
  /** Host wording of the `PTC_UNAVAILABLE` failure outside an active Turn. */
  readonly unavailableMessage?: string;
  /** Host override of the guest compute budget. */
  readonly maxComputeMs?: number;
  /** Directories the program's `import()` may read; absent means no loader. */
  readonly scriptRoots?: PtcScriptRoots;
  /** Session values `store` and `load` work on. */
  readonly sessionStore?: PtcSessionStore;
  /** This Turn's top-level direct-only tool names (refused inside `run_code`). */
  readonly directToolNames?: readonly string[];
  /** Callable tools omitted from `run_code`'s description and reminder (e.g. refusal stubs). */
  readonly hiddenChildTools?: readonly RuntimeTool[];
  /** Optional per-session live tool policy gate checked before each nested call. */
  readonly liveSessionToolPolicy?: (tool: RuntimeTool) => boolean;
}

/**
 * Creates the `@mavis/codemode-host`-backed `run_code` RuntimeTool for a PTC Turn
 * and registers its child catalog in `execution/ptc/catalog.ts`.
 */
export function createPtcRunCodeTool(
  childTools: readonly RuntimeTool[],
  options: PtcRunCodeToolOptions = {},
  trustedNativeTools: readonly RuntimeTool[] = [],
  onDemandTools: readonly RuntimeTool[] = [],
): RuntimeTool {
  const listedTools = onDemandTools.length > 0 ? [...childTools, ...onDemandTools] : [...childTools];
  const listedNames = new Set(listedTools.map((child) => child.def.name));
  const hiddenChildTools = (options.hiddenChildTools ?? []).filter(
    (tool) => !listedNames.has(tool.def.name),
  );
  const hasMcpInvokeHidden = hiddenChildTools.some((tool) => tool.def.name === 'mcp_invoke');
  const mcpInvokeRefusalStub = hasMcpInvokeHidden ? undefined : createPtcMcpInvokeRefusalTool();
  const callable: RuntimeTool[] = [
    ...listedTools,
    ...hiddenChildTools,
    ...(mcpInvokeRefusalStub ? [mcpInvokeRefusalStub] : []),
  ];
  const directToolNames = new Set<string>(['run_code', ...(options.directToolNames ?? [])]);
  const scriptRoots = options.scriptRoots;
  const ptcStore = options.sessionStore;
  const liveSessionToolPolicy = options.liveSessionToolPolicy;
  const extraParagraphs = options.runCodeParagraphs ? options.runCodeParagraphs(childTools) : [];

  const runCodeSchema = scriptRoots
    ? Type.Object(
        {
          code: Type.Optional(
            Type.String({
              description:
                'Raw JavaScript source (not JSON, no code fence). Omit when calling a saved script via path.',
            }),
          ),
          path: Type.Optional(
            Type.String({
              description:
                'Path to a saved run_code script (.mjs or .js) to execute instead of inline code.',
            }),
          ),
          args: Type.Optional(
            Type.Unknown({
              description:
                'JSON-serializable argument passed to the saved script default export when using path.',
            }),
          ),
          description: Type.Optional(
            Type.String({
              description: 'Short description of what this run_code call does.',
            }),
          ),
          timeout_ms: Type.Optional(
            Type.Number({
              description: 'Optional wall-clock timeout for this run_code call in milliseconds.',
            }),
          ),
        },
        { additionalProperties: false },
      )
    : Type.Object(
        {
          code: Type.String({
            description: 'Raw JavaScript source (not JSON, no code fence).',
          }),
          description: Type.Optional(
            Type.String({
              description: 'Short description of what this run_code call does.',
            }),
          ),
          timeout_ms: Type.Optional(
            Type.Number({
              description: 'Optional wall-clock timeout for this run_code call in milliseconds.',
            }),
          ),
        },
        { additionalProperties: false },
      );

  const prepareRunCodeArgs = (raw: unknown) => {
    const withDesc = withDefaultRunCodeDescription(raw);
    if (!scriptRoots) return withDesc;
    const expanded = expandRunCodeScriptArguments(withDesc);
    if (
      expanded &&
      typeof expanded === 'object' &&
      !Array.isArray(expanded) &&
      typeof (expanded as Record<string, unknown>).code !== 'string'
    ) {
      throw new Error('run_code requires either code or path.');
    }
    return expanded;
  };

  const baseDescription = buildPtcRunCodeDescription(childTools, {
    ptcStore: ptcStore !== undefined,
  });
  const runCodeDescription =
    extraParagraphs.length > 0 ? [baseDescription, ...extraParagraphs].join('\n\n') : baseDescription;

  const runCode: RuntimeTool<typeof runCodeSchema> = {
    def: {
      name: 'run_code',
      description: runCodeDescription,
      schema: runCodeSchema,
      prepareArguments: prepareRunCodeArgs as (args: unknown) => {
        code: string;
        description?: string;
        timeout_ms?: number;
      },
    },
    impl: {
      execute: async (
        ctx: ToolExecutionContext,
        rawInput: {
          code?: string;
          description?: string;
          path?: string;
          args?: unknown;
          timeout_ms?: number;
        },
        signal?: AbortSignal,
      ) => {
        const preparedInput =
          scriptRoots && rawInput && typeof rawInput === 'object' && 'path' in rawInput
            ? (expandRunCodeScriptArguments(rawInput) as {
                code: string;
                description?: string;
                timeout_ms?: number;
              })
            : (rawInput as { code: string; description?: string; timeout_ms?: number });
        let nestedIndex = 0;
        const invoker: NestedToolInvoker = {
          invoke: async (name, args, invokeOptions) => {
            nestedIndex += 1;
            const target = callable.find((tool) => tool.def.name === name);
            if (!target && directToolNames.has(name)) {
              throw new Error(`${name} 只能直接调用，不能在 run_code 里调用`);
            }
            const ptcPolicyDecision = evaluatePtcChildTargetPolicy({
              name,
              args,
              ...(target ? { tool: target } : {}),
            });
            if (ptcPolicyDecision) {
              throw new Error(ptcPolicyDecision.reason);
            }
            if (!target) throw new Error(`Tool "${name}" is not available to run_code`);
            if (
              target !== mcpInvokeRefusalStub &&
              !hiddenChildTools.includes(target) &&
              !isMcpInvokeTool(target) &&
              liveSessionToolPolicy &&
              !liveSessionToolPolicy(target)
            ) {
              throw new Error(`Tool "${name}" is not part of this session's tool policy`);
            }
            const parentToolCallId = ctx.toolCallId ?? ctx.turnId;
            const { nestedToolEvents: _nestedToolEvents, ...inheritedCtx } = ctx;
            const nestedCtx = {
              ...inheritedCtx,
              sessionId: ctx.sessionId,
              turnId: ctx.turnId,
              toolCallId: `${parentToolCallId}/${nestedIndex}`,
              parentToolCallId,
            };
            const startedMs = Date.now();
            ctx.nestedToolEvents?.start({
              toolCallId: nestedCtx.toolCallId,
              parentToolCallId,
              toolName: target.def.name,
              ...(args && typeof args === 'object' && !Array.isArray(args)
                ? { args: args as Record<string, unknown> }
                : {}),
            });
            let result;
            try {
              result = await target.impl.execute(nestedCtx, args as never, invokeOptions?.signal);
            } catch (error) {
              ctx.nestedToolEvents?.end({
                toolCallId: nestedCtx.toolCallId,
                parentToolCallId,
                toolName: target.def.name,
                error: invokeOptions?.signal?.aborted
                  ? `cancelled: ${error instanceof Error ? error.message : String(error)}`
                  : error instanceof Error
                    ? error.message
                    : String(error),
                durationMs: Date.now() - startedMs,
              });
              throw error;
            }
            ctx.nestedToolEvents?.end({
              toolCallId: nestedCtx.toolCallId,
              parentToolCallId,
              toolName: target.def.name,
              ...(result.details !== undefined
                ? { result: result.details }
                : {
                    result: {
                      text: (result.content ?? [])
                        .filter(
                          (block): block is { type: 'text'; text: string } => block.type === 'text',
                        )
                        .map((block) => block.text)
                        .join('\n'),
                    },
                  }),
              ...(result.isError
                ? {
                    error:
                      (result.content ?? [])
                        .filter(
                          (block): block is { type: 'text'; text: string } => block.type === 'text',
                        )
                        .map((block) => block.text)
                        .join('\n') || 'child call failed',
                  }
                : {}),
              durationMs: Date.now() - startedMs,
            });
            return {
              toolCallId: nestedCtx.toolCallId,
              result,
              isError: result.isError ?? false,
            };
          },
        };
        const entryDirectory = path.dirname(process.argv[1] ?? '');
        const bundledWorkerPath = path.join(entryDirectory, 'codemode-worker.js');
        const bundledWasmPath = path.join(entryDirectory, 'quickjs.wasm');
        const hasBundledWorker = existsSync(bundledWorkerPath) && existsSync(bundledWasmPath);
        const explicitWorkerUrl = options.workerUrl;
        const explicitWasmPath =
          explicitWorkerUrl?.protocol === 'file:'
            ? path.join(path.dirname(explicitWorkerUrl.pathname), 'quickjs.wasm')
            : undefined;
        const resolvedWorker = hasBundledWorker
          ? { workerUrl: pathToFileURL(bundledWorkerPath), wasmPath: bundledWasmPath }
          : explicitWorkerUrl
            ? {
                workerUrl: explicitWorkerUrl,
                ...(explicitWasmPath && existsSync(explicitWasmPath)
                  ? { wasmPath: explicitWasmPath }
                  : {}),
              }
            : {};
        const codemode = createCodemodeRuntimeTool({
          resolveCallableTools: () =>
            callable.map((tool) => ({
              name: tool.def.name,
              description: tool.def.description,
              inputSchema: tool.def.schema,
            })),
          invoker,
          sandboxMode: 'worker',
          ...(scriptRoots ? { scriptRoots } : {}),
          ...(ptcStore
            ? {
                readStore: (toolCtx) => ptcStore.snapshot(toolCtx.sessionId),
                onStoreWrites: (toolCtx, writes) =>
                  ptcStore.commitCodemodeWrites(toolCtx.sessionId, toolCtx.turnId, writes, {
                    isStillCommitted: () => !signal?.aborted,
                  }),
              }
            : {}),
          ...resolvedWorker,
        });
        return await codemode.impl.execute(ctx, preparedInput as never, signal);
      },
    },
    source: 'builtin',
  };

  registerPtcChildTools(runCode, listedTools, trustedNativeTools);
  return runCode;
}

/**
 * Adapts a legacy Ncode `PtcScriptDirectoryInput` into upstream's host-neutral
 * `LocalTurnPtcScriptHost` port so `buildLocalTurnToolCatalog` supports both.
 */
export function adaptPtcScriptDirectoryHost(
  dirInput: PtcScriptDirectoryInput,
): LocalTurnPtcScriptHost {
  return {
    resolve: () => resolvePtcScriptRoots(dirInput),
    importable: () => resolveSafeImportableScriptRoots(resolvePtcScriptRoots(dirInput), dirInput),
    createSaveTool: (environment) => createSavePtcScriptTool(environment),
    containingDirectory: () => dirInput.dataDir,
    assertNoSymlink: (targetPath, boundary) => assertNoSymlinkBelow(boundary, targetPath),
    refusedImport: findRefusedPtcScriptSpecifier,
  };
}

export interface PtcOnDemandSplit {
  /** Catalog with `mcp_invoke` unconditionally removed. */
  readonly tools: readonly RuntimeTool[];
  /** Deferred tools callable inside `run_code` without appearing in top-level or `run_code`'s SDK. */
  readonly callable: readonly RuntimeTool[];
  readonly droppedDirectTargets: number;
  readonly nameConflicts: number;
}

/**
 * Upstream mcode 0.7.10 `splitPtcOnDemandTools`:
 * In a PTC turn, `mcp_invoke` is removed from top-level unconditionally, and
 * non-direct deferred tools (from `mcp_invoke`'s registry and/or `plan.deferredRegistry`)
 * become callable inside `run_code` under their own names without bloating `run_code`'s
 * description.
 */
export function splitPtcOnDemandTools(
  tools: readonly RuntimeTool[],
  deferredRegistry?: ReadonlyMap<string, RuntimeTool>,
): PtcOnDemandSplit {
  const gateway = tools.find((tool) => tool.def.name === 'mcp_invoke');
  const remaining = gateway ? tools.filter((tool) => tool !== gateway) : [...tools];
  const listedNames = new Set(remaining.map((tool) => tool.def.name));
  const callable: RuntimeTool[] = [];
  let droppedDirectTargets = 0;
  let nameConflicts = 0;

  if (deferredRegistry) {
    for (const target of deferredRegistry.values()) {
      const name = target.def.name;
      if (isPtcDirectTool(target)) {
        droppedDirectTargets += 1;
        continue;
      }
      if (listedNames.has(name)) {
        nameConflicts += 1;
        continue;
      }
      listedNames.add(name);
      callable.push(target);
    }
  }

  return {
    tools: remaining,
    callable,
    droppedDirectTargets,
    nameConflicts,
  };
}

export interface BuildPtcTurnCatalogInput {
  readonly tools: readonly RuntimeTool[];
  readonly deferredRegistry?: ReadonlyMap<string, RuntimeTool>;
  readonly beta?: CodemodeBetaFlags;
  readonly ptcScripts?: PtcScriptDirectoryInput;
  readonly ptcSessionStore?: PtcSessionStore;
  readonly liveSessionToolPolicy?: (tool: RuntimeTool) => boolean;
  readonly isSaveScriptAllowed?: (saveTool: RuntimeTool) => boolean;
}

export interface PtcTurnCatalogResult {
  /** Top-level model tools: `[run_code, ...directTools]` ONLY. */
  readonly tools: readonly RuntimeTool[];
  /** Inline working tools callable ONLY inside `run_code`. */
  readonly childTools: readonly RuntimeTool[];
  /** Deferred tools callable inside `run_code` (not listed in `run_code`'s SDK). */
  readonly onDemandCallable: readonly RuntimeTool[];
  /** Upstream PTC turn reminder stored on `run_code`. */
  readonly reminder: string;
}

/**
 * Builds the pure upstream mcode 0.7.10 PTC turn catalog:
 * - Removes `mcp_invoke` from top-level and unpacks deferred MCP tools into `run_code`'s callable set.
 * - Moves all ordinary working tools (`isPtcChildTool`) into `run_code` and removes them from top-level.
 * - Keeps ONLY `[run_code, ...directTools]` in top-level model tools.
 * - Enforces mutual exclusion: direct-only tools are blocked inside `run_code`.
 */
export function buildPtcTurnCatalog(input: BuildPtcTurnCatalogInput): PtcTurnCatalogResult {
  const onDemand = splitPtcOnDemandTools(input.tools, input.deferredRegistry);
  const directTools = onDemand.tools.filter(isPtcDirectTool);
  const rawChildTools = onDemand.tools.filter(isPtcChildTool);
  const canConsumeBackgroundBashOutput = rawChildTools.some(
    (tool) =>
      tool.def.name === 'task_output' && (tool.source === undefined || tool.source === 'builtin'),
  );
  const childTools: RuntimeTool[] = prepareBashChildTools(
    rawChildTools,
    canConsumeBackgroundBashOutput,
  );

  const rawScriptRoots =
    isPtcScriptsEnabled(input.beta) && input.ptcScripts
      ? resolvePtcScriptRoots(input.ptcScripts)
      : undefined;
  const scriptRoots =
    rawScriptRoots && input.ptcScripts
      ? resolveSafeImportableScriptRoots(rawScriptRoots, input.ptcScripts)
      : undefined;
  const ptcStore =
    isPtcStoreEnabled(input.beta) && input.ptcSessionStore
      ? input.ptcSessionStore
      : undefined;

  if (rawScriptRoots && input.ptcScripts) {
    const saveTool = createSavePtcScriptTool({
      ...(rawScriptRoots.project
        ? { project: { directory: rawScriptRoots.project, boundary: rawScriptRoots.workspaceDir } }
        : {}),
      user: { directory: rawScriptRoots.user, boundary: input.ptcScripts.dataDir },
      assertNoSymlink: (targetPath, boundary) => assertNoSymlinkBelow(boundary, targetPath),
      refusedImport: findRefusedPtcScriptSpecifier,
    });
    const saveAllowed = input.isSaveScriptAllowed ? input.isSaveScriptAllowed(saveTool) : true;
    if (saveAllowed && !childTools.some((tool) => tool.def.name === saveTool.def.name)) {
      childTools.push(saveTool);
    }
  }

  const mcpInvokeRefusalStub = createPtcMcpInvokeRefusalTool();
  const callable: RuntimeTool[] = [...childTools, ...onDemand.callable, mcpInvokeRefusalStub];

  const runCodeSchema = scriptRoots
    ? Type.Object(
        {
          code: Type.Optional(
            Type.String({
              description:
                'Raw JavaScript source (not JSON, no code fence). Omit when calling a saved script via path.',
            }),
          ),
          path: Type.Optional(
            Type.String({
              description:
                'Path to a saved run_code script (.mjs or .js) to execute instead of inline code.',
            }),
          ),
          args: Type.Optional(
            Type.Unknown({
              description:
                'JSON-serializable argument passed to the saved script default export when using path.',
            }),
          ),
          description: Type.Optional(
            Type.String({
              description: 'Short description of what this run_code call does.',
            }),
          ),
        },
        { additionalProperties: false },
      )
    : Type.Object(
        {
          code: Type.String({
            description: 'Raw JavaScript source (not JSON, no code fence).',
          }),
          description: Type.Optional(
            Type.String({
              description: 'Short description of what this run_code call does.',
            }),
          ),
        },
        { additionalProperties: false },
      );

  const prepareRunCodeArgs = (raw: unknown) => {
    const withDesc = withDefaultRunCodeDescription(raw);
    if (!scriptRoots) return withDesc;
    const expanded = expandRunCodeScriptArguments(withDesc);
    if (
      expanded &&
      typeof expanded === 'object' &&
      !Array.isArray(expanded) &&
      typeof (expanded as Record<string, unknown>).code !== 'string'
    ) {
      throw new Error('run_code requires either code or path.');
    }
    return expanded;
  };

  const runCodeDescription = buildPtcRunCodeDescription(childTools, {
    ptcStore: ptcStore !== undefined,
  });

  const liveSessionToolPolicy = input.liveSessionToolPolicy;
  const runCode: RuntimeTool<typeof runCodeSchema> = {
    def: {
      name: 'run_code',
      description: runCodeDescription,
      schema: runCodeSchema,
      prepareArguments: prepareRunCodeArgs as (args: unknown) => {
        code: string;
        description?: string;
      },
    },
    impl: {
      execute: async (
        ctx: ToolExecutionContext,
        rawInput: { code?: string; description?: string; path?: string; args?: unknown },
        signal?: AbortSignal,
      ) => {
        const preparedInput =
          scriptRoots && rawInput && typeof rawInput === 'object' && 'path' in rawInput
            ? (expandRunCodeScriptArguments(rawInput) as { code: string; description?: string })
            : (rawInput as { code: string; description?: string });
        let nestedIndex = 0;
        const invoker: NestedToolInvoker = {
          invoke: async (name, args, options) => {
            nestedIndex += 1;
            const target = callable.find((tool) => tool.def.name === name);
            const ptcPolicyDecision = evaluatePtcChildTargetPolicy({
              name,
              args,
              ...(target ? { tool: target } : {}),
            });
            if (ptcPolicyDecision) {
              throw new Error(ptcPolicyDecision.reason);
            }
            if (!target) throw new Error(`Tool "${name}" is not available to run_code`);
            if (
              target !== mcpInvokeRefusalStub &&
              !isMcpInvokeTool(target) &&
              liveSessionToolPolicy &&
              !liveSessionToolPolicy(target)
            ) {
              throw new Error(`Tool "${name}" is not part of this session's tool policy`);
            }
            const parentToolCallId = ctx.toolCallId ?? ctx.turnId;
            const { nestedToolEvents: _nestedToolEvents, ...inheritedCtx } = ctx;
            const nestedCtx = {
              ...inheritedCtx,
              sessionId: ctx.sessionId,
              turnId: ctx.turnId,
              toolCallId: `${parentToolCallId}/${nestedIndex}`,
              parentToolCallId,
            };
            const startedMs = Date.now();
            ctx.nestedToolEvents?.start({
              toolCallId: nestedCtx.toolCallId,
              parentToolCallId,
              toolName: target.def.name,
              ...(args && typeof args === 'object' && !Array.isArray(args)
                ? { args: args as Record<string, unknown> }
                : {}),
            });
            let result;
            try {
              result = await target.impl.execute(nestedCtx, args as never, options?.signal);
            } catch (error) {
              ctx.nestedToolEvents?.end({
                toolCallId: nestedCtx.toolCallId,
                parentToolCallId,
                toolName: target.def.name,
                error: options?.signal?.aborted
                  ? `cancelled: ${error instanceof Error ? error.message : String(error)}`
                  : error instanceof Error
                    ? error.message
                    : String(error),
                durationMs: Date.now() - startedMs,
              });
              throw error;
            }
            ctx.nestedToolEvents?.end({
              toolCallId: nestedCtx.toolCallId,
              parentToolCallId,
              toolName: target.def.name,
              ...(result.details !== undefined
                ? { result: result.details }
                : {
                    result: {
                      text: (result.content ?? [])
                        .filter(
                          (block): block is { type: 'text'; text: string } => block.type === 'text',
                        )
                        .map((block) => block.text)
                        .join('\n'),
                    },
                  }),
              ...(result.isError
                ? {
                    error:
                      (result.content ?? [])
                        .filter(
                          (block): block is { type: 'text'; text: string } => block.type === 'text',
                        )
                        .map((block) => block.text)
                        .join('\n') || 'child call failed',
                  }
                : {}),
              durationMs: Date.now() - startedMs,
            });
            return {
              toolCallId: nestedCtx.toolCallId,
              result,
              isError: result.isError ?? false,
            };
          },
        };
        const entryDirectory = path.dirname(process.argv[1] ?? '');
        const bundledWorkerPath = path.join(entryDirectory, 'codemode-worker.js');
        const bundledWasmPath = path.join(entryDirectory, 'quickjs.wasm');
        const hasBundledWorker = existsSync(bundledWorkerPath) && existsSync(bundledWasmPath);
        const codemode = createCodemodeRuntimeTool({
          resolveCallableTools: () =>
            callable.map((tool) => ({
              name: tool.def.name,
              description: tool.def.description,
              inputSchema: tool.def.schema,
            })),
          invoker,
          sandboxMode: 'worker',
          ...(scriptRoots ? { scriptRoots } : {}),
          ...(ptcStore
            ? {
                readStore: (toolCtx) => ptcStore.snapshot(toolCtx.sessionId),
                onStoreWrites: (toolCtx, writes) =>
                  ptcStore.commitCodemodeWrites(toolCtx.sessionId, toolCtx.turnId, writes, {
                    isStillCommitted: () => !signal?.aborted,
                  }),
              }
            : {}),
          ...(hasBundledWorker
            ? {
                workerUrl: pathToFileURL(bundledWorkerPath),
                wasmPath: bundledWasmPath,
              }
            : {}),
        });
        return await codemode.impl.execute(ctx, preparedInput as never, signal);
      },
    },
    source: 'builtin',
  };

  const hiddenOnlyToolNames = childTools
    .filter((tool) => !isPtcDirectTool(tool))
    .map((tool) => tool.def.name);
  const reminder = [
    'PTC is enabled for this turn. Use run_code with await tools.<name>(args) for eligible ordinary tools and explicitly return a JSON result. Keep the visible control tools as direct calls. Do not call run_code from inside run_code.',
    ...(hiddenOnlyToolNames.length > 0
      ? [
          `These tools are only callable inside run_code in this turn: ${hiddenOnlyToolNames.join(', ')}.`,
        ]
      : []),
  ].join(' ');

  registerPtcChildTools(runCode, childTools);
  registerPtcTurnReminder(runCode, reminder);

  return {
    tools: [runCode, ...directTools],
    childTools,
    onDemandCallable: onDemand.callable,
    reminder,
  };
}

export function buildPtcRunCodeDescription(
  childTools: readonly RuntimeTool[],
  options: { readonly ptcStore?: boolean } = {},
): string {
  const parts: string[] = [
    ...hiddenToolsParagraph(childTools),
    'Execute a JavaScript async function body, not TypeScript. Use `await tools.<name>(args)` (or `await tools["<name>"](args)` when a tool name contains characters such as `-`) for the eligible tools below, await every foreground call, and return a JSON-serializable result. Put independent calls in one `Promise.all`: file reads, file searches, and web page fetches run concurrently, while shell commands, edits, writes, and MCP tools run sequentially. Do not call `run_code` or top-level control tools from inside `run_code`.',
    'Each tool call resolves to the tool output text (a string) and throws on failure — wrap calls whose failure is expected in `try`/`catch`. Only the script return value and console output reach the model.',
    options.ptcStore
      ? 'No Node, file system, network, or timers. Variables do not persist between run_code calls; store(key, value, desc) keeps a JSON-serializable value for later run_code calls in this session, with an optional one-line desc of what it is for, and load(key) returns a copy, or undefined if missing. Values stored in a call are saved when it finishes, including when it throws; if it is stopped or times out they are discarded. Stored values last until the app restarts.'
      : 'No Node, file system, network, timers, or persistent state between launches.',
    ...(childTools.some((tool) => tool.def.name === 'bash') ? [WALL_CLOCK_HINT] : []),
  ];
  if (childTools.length > 0) {
    parts.push(renderPtcChildToolSdk(childTools));
  }
  return parts.join('\n\n');
}

function hiddenToolsParagraph(childTools: readonly RuntimeTool[]): readonly string[] {
  const names = childTools.filter((tool) => !isPtcDirectTool(tool)).map((tool) => tool.def.name);
  if (names.length === 0) return [];
  const one = names.length === 1;
  return [
    `In this turn ${names.join(', ')} ${one ? 'is not a top-level tool' : 'are not top-level tools'}; calling ${one ? 'it' : 'them'} directly is rejected. Call ${one ? 'it' : 'them'} only inside run_code as await tools.<name>(args).`,
  ];
}

/**
 * Compact TypeScript SDK listing ONLY the inline `childTools` of this PTC turn
 * (matching upstream `renderPtcToolSdk`). Deferred MCP tools from `tool_search`
 * are deliberately excluded so `run_code`'s description stays compact.
 */
export function renderPtcChildToolSdk(tools: readonly RuntimeTool[]): string {
  return [
    'declare const tools: {',
    ...tools.flatMap((tool) => [
      ...tool.def.description.split('\n').map((line) => `  // ${line}`),
      ...toolSignature(tool.def.name, tool.def.schema),
    ]),
    '};',
    "// Arguments are validated against each tool's schema when called; an invalid argument throws.",
  ].join('\n');
}

function toolSignature(name: string, schema: unknown): readonly string[] {
  const members = topLevelMembers(schema);
  if (!members) {
    return [`  ${JSON.stringify(name)}: (args: ${schemaType(schema)}) => Promise<string>;`];
  }
  return [
    `  ${JSON.stringify(name)}: (args: {`,
    ...members.map(
      ({ text, description }) => `    ${text}${description ? ` // ${description}` : ''}`,
    ),
    '  }) => Promise<string>;',
  ];
}

interface ObjectMember {
  readonly text: string;
  readonly description?: string;
}

function topLevelMembers(schema: unknown): readonly ObjectMember[] | undefined {
  if (!isRecord(schema) || '$ref' in schema || 'const' in schema || schema.type !== 'object') {
    return undefined;
  }
  if (compositeSchemaType(schema, 0) !== undefined) return undefined;
  const members = objectMembers(schema, 0);
  return members.length > 0 ? members : undefined;
}

function schemaDescription(schema: unknown): string | undefined {
  if (!isRecord(schema) || typeof schema.description !== 'string') return undefined;
  return schema.description.trim().replace(/\r\n?|[\n\u2028\u2029]/gu, ' ') || undefined;
}

function schemaType(value: unknown, depth = 0): string {
  if (value === false) return 'never';
  if (!isRecord(value) || depth > 12 || '$ref' in value) return 'unknown';
  if ('const' in value) return literalType(value.const);
  return compositeSchemaType(value, depth) ?? typedSchemaType(value, depth);
}

function compositeSchemaType(value: Record<string, unknown>, depth: number): string | undefined {
  if (Array.isArray(value.enum)) return value.enum.map(literalType).join(' | ') || 'never';
  const union = value.anyOf ?? value.oneOf;
  if (Array.isArray(union)) {
    return union.map((entry) => `(${schemaType(entry, depth + 1)})`).join(' | ') || 'never';
  }
  if (Array.isArray(value.allOf)) {
    return value.allOf.map((entry) => `(${schemaType(entry, depth + 1)})`).join(' & ') || 'unknown';
  }
  if (Array.isArray(value.type)) {
    return value.type.map((type) => schemaType({ ...value, type }, depth + 1)).join(' | ');
  }
  return undefined;
}

function typedSchemaType(value: Record<string, unknown>, depth: number): string {
  switch (value.type) {
    case 'null':
      return 'null';
    case 'boolean':
    case 'string':
      return value.type;
    case 'number':
    case 'integer':
      return 'number';
    case 'array':
      return `Array<${schemaType(value.items, depth + 1)}>`;
    case 'object':
      return objectSchemaType(value, depth);
    default:
      return 'unknown';
  }
}

function objectMembers(value: Record<string, unknown>, depth: number): ObjectMember[] {
  const properties = isRecord(value.properties) ? value.properties : {};
  const required = new Set(Array.isArray(value.required) ? value.required : []);
  const members: ObjectMember[] = Object.entries(properties).map(([key, schema]) => ({
    text: `${JSON.stringify(key)}${required.has(key) ? '' : '?'}: ${schemaType(schema, depth + 1)};`,
    description: schemaDescription(schema),
  }));
  if (members.length > 0 && value.additionalProperties !== false) {
    members.push({ text: '[key: string]: unknown;' });
  }
  return members;
}

function objectSchemaType(value: Record<string, unknown>, depth: number): string {
  const members = objectMembers(value, depth);
  if (members.length === 0) {
    return value.additionalProperties === false ? '{}' : 'Record<string, unknown>';
  }
  return `{ ${members.map((member) => member.text).join(' ')} }`;
}

function literalType(value: unknown): string {
  return JSON.stringify(value) ?? 'unknown';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function prepareBashChildTools(
  childTools: readonly RuntimeTool[],
  background: boolean,
): RuntimeTool[] {
  const hasNativeBash = childTools.some(
    (tool) => tool.def.name === 'bash' && (tool.source === undefined || tool.source === 'builtin'),
  );
  if (!hasNativeBash) return [...childTools];
  const definition = createLocalBashToolDefinition({
    background,
    shell: resolveLocalBashShell(),
  });
  return childTools.map((tool) => {
    if (tool.def.name !== 'bash' || (tool.source !== undefined && tool.source !== 'builtin')) {
      return tool;
    }
    return {
      ...tool,
      def: { ...tool.def, schema: definition.schema, description: definition.description },
    };
  });
}

function createPtcMcpInvokeRefusalTool(): RuntimeTool {
  return {
    def: {
      name: 'mcp_invoke',
      description: PTC_MCP_INVOKE_REFUSAL_MESSAGE,
      schema: Type.Record(Type.String(), Type.Unknown()),
    },
    impl: {
      execute: async () => ({
        tool_name: 'mcp_invoke',
        text: PTC_MCP_INVOKE_REFUSAL_MESSAGE,
        content: [{ type: 'text', text: PTC_MCP_INVOKE_REFUSAL_MESSAGE }],
        isError: true,
        details: { ok: false, errorCode: 'INVALID_ARGUMENT' },
      }),
    },
  };
}

function resolveSafeImportableScriptRoots(
  rawRoots: PtcScriptRoots,
  input: PtcScriptDirectoryInput,
): PtcScriptRoots {
  let project = rawRoots.project;
  if (project) {
    try {
      assertNoSymlinkBelow(rawRoots.workspaceDir, project);
    } catch {
      project = undefined;
    }
  }
  const userOwnedSkillRoots = new Set(
    (input.skillRoots ?? [])
      .filter((root) => root.workspaceBoundary === undefined)
      .map((root) => path.resolve(root.rootPath)),
  );
  const droppedSkills = new Set(
    (input.skillRoots ?? []).flatMap((root) => {
      if (root.workspaceBoundary === undefined) return [];
      const resolved = path.resolve(root.rootPath);
      if (userOwnedSkillRoots.has(resolved)) return [];
      try {
        assertNoSymlinkBelow(root.workspaceBoundary, root.rootPath);
        return [];
      } catch {
        return [resolved];
      }
    }),
  );
  const skills =
    droppedSkills.size === 0
      ? rawRoots.skills
      : rawRoots.skills.filter((skill) => !droppedSkills.has(skill));
  return {
    ...(project !== undefined ? { project } : {}),
    user: rawRoots.user,
    skills,
    homeDir: rawRoots.homeDir,
    workspaceDir: rawRoots.workspaceDir,
  };
}

export const RUN_CODE_DESCRIPTION_DEFAULTS = {
  missing: 'run_code call without a description',
  blank: 'run_code call with a blank description',
  non_string: 'run_code call with a non-string description',
} as const;

export type RunCodeDescriptionDefaultReason = keyof typeof RUN_CODE_DESCRIPTION_DEFAULTS;

export function runCodeDescriptionDefaultReason(
  description: unknown,
): RunCodeDescriptionDefaultReason | undefined {
  if (description === undefined) return 'missing';
  if (typeof description !== 'string') return 'non_string';
  return description.trim() ? undefined : 'blank';
}

export function withDefaultRunCodeDescription<T>(input: T): T {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const record = input as Record<string, unknown>;
  const reason = runCodeDescriptionDefaultReason(record.description);
  if (!reason) return input;
  return { ...record, description: RUN_CODE_DESCRIPTION_DEFAULTS[reason] } as T;
}

export function buildRunCodeScriptProgram(scriptPath: string, argsJson: string): string {
  const quotedPath = JSON.stringify(scriptPath);
  return [
    `const __m = await import(${quotedPath});`,
    `if (typeof __m.default !== "function") throw new TypeError("run_code script needs a default export function: " + ${quotedPath});`,
    `return await __m.default(JSON.parse(${JSON.stringify(argsJson)}));`,
  ].join('\n');
}

function serializeScriptArgs(args: unknown): string {
  if (args === undefined) return 'null';
  try {
    const json = JSON.stringify(args);
    if (json === undefined) {
      throw new Error('run_code args must be JSON-serializable.');
    }
    return json;
  } catch (error) {
    if (error instanceof Error && error.message === 'run_code args must be JSON-serializable.') {
      throw error;
    }
    throw new Error('run_code args must be JSON-serializable.');
  }
}

function hasInlineCode(value: unknown): boolean {
  return typeof value === 'string' ? value.trim().length > 0 : value !== undefined && value !== null;
}

export function expandRunCodeScriptArguments(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const record = input as Record<string, unknown>;
  if (record.path === undefined || record.path === null) return input;
  if (typeof record.path !== 'string') {
    throw new Error('run_code path must be a non-empty string.');
  }
  const trimmedPath = record.path.trim();
  if (!trimmedPath) {
    const { path: _ignoredPath, args: _ignoredArgs, ...rest } = record;
    return rest;
  }
  if (hasInlineCode(record.code)) {
    throw new Error('run_code takes either code or path, not both.');
  }
  const argsJson = serializeScriptArgs(record.args);
  const { path: _path, args: _args, ...rest } = record;
  return {
    ...rest,
    code: buildRunCodeScriptProgram(trimmedPath, argsJson),
  };
}

const WIN_DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const URL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const JS_MODULE_EXT = /\.(?:mjs|js)$/i;

function isSpecifierRefusedForSave(specifier: string): boolean {
  const trimmed = specifier.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) return true;
  if (WIN_DRIVE_PATH.test(trimmed)) return false;
  if (URL_SCHEME.test(trimmed)) return true;
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return false;
  if (path.isAbsolute(trimmed)) return false;
  if (!/[\\/]/.test(trimmed) && !JS_MODULE_EXT.test(trimmed)) return true;
  return false;
}

/**
 * Scan ES module source for static (`import ... from "..."`, `import "..."`,
 * `export ... from "..."`) and dynamic (`import("...")`) string-literal
 * specifiers while skipping comments, strings, and template literals.
 */
export function extractPtcScriptImports(source: string): readonly string[] {
  const specifiers: string[] = [];
  const len = source.length;
  let i = 0;

  const isIdentStart = (code: number) =>
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36;
  const isIdentPart = (code: number) => isIdentStart(code) || (code >= 48 && code <= 57);

  const skipWsAndComments = () => {
    while (i < len) {
      const ch = source.charCodeAt(i);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 11 || ch === 0xfeff) {
        i += 1;
        continue;
      }
      if (ch === 47 && i + 1 < len) {
        const next = source.charCodeAt(i + 1);
        if (next === 47) {
          i += 2;
          while (i < len && source.charCodeAt(i) !== 10) i += 1;
          continue;
        }
        if (next === 42) {
          i += 2;
          while (i + 1 < len && !(source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47)) {
            i += 1;
          }
          i = Math.min(len, i + 2);
          continue;
        }
      }
      break;
    }
  };

  const readStringLiteral = (): string | undefined => {
    const quote = source.charCodeAt(i);
    if (quote !== 34 && quote !== 39) return undefined;
    i += 1;
    let out = '';
    while (i < len) {
      const ch = source.charCodeAt(i);
      if (ch === quote) {
        i += 1;
        return out;
      }
      if (ch === 92 && i + 1 < len) {
        const esc = source[i + 1]!;
        if (esc === 'n') out += '\n';
        else if (esc === 'r') out += '\r';
        else if (esc === 't') out += '\t';
        else out += esc;
        i += 2;
        continue;
      }
      if (ch === 10 || ch === 13) return undefined;
      out += source[i]!;
      i += 1;
    }
    return undefined;
  };

  const readSimpleTemplateLiteral = (): string | undefined => {
    if (source.charCodeAt(i) !== 96) return undefined;
    i += 1;
    let out = '';
    let hasInterpolation = false;
    while (i < len) {
      const ch = source.charCodeAt(i);
      if (ch === 96) {
        i += 1;
        return hasInterpolation ? undefined : out;
      }
      if (ch === 92 && i + 1 < len) {
        out += source[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === 36 && i + 1 < len && source.charCodeAt(i + 1) === 123) {
        hasInterpolation = true;
        i += 2;
        let depth = 1;
        while (i < len && depth > 0) {
          const inner = source.charCodeAt(i);
          if (inner === 123) depth += 1;
          else if (inner === 125) depth -= 1;
          else if (inner === 34 || inner === 39) {
            readStringLiteral();
            continue;
          } else if (inner === 96) {
            readSimpleTemplateLiteral();
            continue;
          }
          i += 1;
        }
        continue;
      }
      out += source[i]!;
      i += 1;
    }
    return undefined;
  };

  let prevNonWsChar = '';

  while (i < len) {
    skipWsAndComments();
    if (i >= len) break;

    const ch = source.charCodeAt(i);
    if (ch === 34 || ch === 39) {
      readStringLiteral();
      prevNonWsChar = '"';
      continue;
    }
    if (ch === 96) {
      readSimpleTemplateLiteral();
      prevNonWsChar = '`';
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(source.charCodeAt(i))) i += 1;
      const word = source.slice(start, i);

      if (prevNonWsChar !== '.' && word === 'import') {
        skipWsAndComments();
        const nextChar = source[i];
        if (nextChar === '(') {
          i += 1;
          skipWsAndComments();
          const spec =
            source[i] === '"' || source[i] === "'"
              ? readStringLiteral()
              : source[i] === '`'
                ? readSimpleTemplateLiteral()
                : undefined;
          if (spec !== undefined) specifiers.push(spec);
          prevNonWsChar = '(';
          continue;
        }
        if (nextChar === '"' || nextChar === "'") {
          const spec = readStringLiteral();
          if (spec !== undefined) specifiers.push(spec);
          prevNonWsChar = '"';
          continue;
        }
        if (nextChar === '.') {
          prevNonWsChar = 'w';
          continue;
        }
        let braceDepth = 0;
        while (i < len) {
          skipWsAndComments();
          if (i >= len) break;
          const c = source[i]!;
          if (c === ';') break;
          if (c === '{') {
            braceDepth += 1;
            i += 1;
            continue;
          }
          if (c === '}') {
            braceDepth = Math.max(0, braceDepth - 1);
            i += 1;
            continue;
          }
          if (braceDepth === 0 && isIdentStart(source.charCodeAt(i))) {
            const wStart = i;
            i += 1;
            while (i < len && isIdentPart(source.charCodeAt(i))) i += 1;
            if (source.slice(wStart, i) === 'from') {
              skipWsAndComments();
              const spec = readStringLiteral();
              if (spec !== undefined) specifiers.push(spec);
              break;
            }
            continue;
          }
          i += 1;
        }
        prevNonWsChar = 'w';
        continue;
      }

      if (prevNonWsChar !== '.' && word === 'export') {
        const saved = i;
        skipWsAndComments();
        if (source[i] === '*' || source[i] === '{') {
          let braceDepth = 0;
          let foundFrom = false;
          while (i < len) {
            skipWsAndComments();
            if (i >= len) break;
            const c = source[i]!;
            if (c === ';') break;
            if (c === '{') {
              braceDepth += 1;
              i += 1;
              continue;
            }
            if (c === '}') {
              braceDepth = Math.max(0, braceDepth - 1);
              i += 1;
              continue;
            }
            if (braceDepth === 0 && isIdentStart(source.charCodeAt(i))) {
              const wStart = i;
              i += 1;
              while (i < len && isIdentPart(source.charCodeAt(i))) i += 1;
              if (source.slice(wStart, i) === 'from') {
                skipWsAndComments();
                const spec = readStringLiteral();
                if (spec !== undefined) {
                  specifiers.push(spec);
                  foundFrom = true;
                }
                break;
              }
              continue;
            }
            if (braceDepth === 0 && c === '\n') break;
            i += 1;
          }
          if (!foundFrom) i = saved;
        } else {
          i = saved;
        }
        prevNonWsChar = 'w';
        continue;
      }

      prevNonWsChar = 'w';
      continue;
    }

    prevNonWsChar = source[i]!;
    i += 1;
  }

  return specifiers;
}

function findRefusedPtcScriptSpecifier(source: string): string | undefined {
  for (const specifier of extractPtcScriptImports(source)) {
    if (isSpecifierRefusedForSave(specifier)) {
      return specifier.trim() || '""';
    }
  }
  return undefined;
}

export function findRefusedPtcScriptImport(source: string): string | undefined {
  const display = findRefusedPtcScriptSpecifier(source);
  if (display === undefined) return undefined;
  return (
    `Saved scripts run inside run_code, not Node.js, so they cannot import ${display}. ` +
    'Use tools.read, tools.write or tools.bash in the script instead, then save again.'
  );
}
