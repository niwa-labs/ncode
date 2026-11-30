import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Type } from '@sinclair/typebox';
import type { RuntimeTool, ToolExecutionContext } from '@mavis/agent-core/tools';
import { isMcpInvokeTool } from '@mavis/agent-tools';
import {
  createLocalBashToolDefinition,
  createPtcScriptSaveSupport,
  createSaveRunCodeScriptTool,
  expandRunCodeScriptArguments,
  resolveImportablePtcScriptRoots,
  resolveLocalBashShell,
  withDefaultRunCodeDescription,
  type BuildPtcScriptRootsInput,
} from '@mavis/agent-tools/desktop';
import { createCodemodeRuntimeTool, type NestedToolInvoker } from '@mavis/codemode-host';

import {
  isPtcScriptsEnabled,
  isPtcStoreEnabled,
  type CodemodeBetaFlags,
} from '../codemode-gate.js';
import type { PtcSessionStore } from '../execution/ptc-session-store.js';
import {
  evaluatePtcChildTargetPolicy,
  isPtcChildTool,
  isPtcDirectTool,
  PTC_MCP_INVOKE_REFUSAL_MESSAGE,
} from '../runner/policy/local-turn-tool-ptc-policy.js';

export { PTC_MCP_INVOKE_REFUSAL_MESSAGE };

const ptcChildToolsByRunCode = new WeakMap<RuntimeTool, readonly RuntimeTool[]>();
const ptcReminderByRunCode = new WeakMap<RuntimeTool, string>();

export function registerPtcChildTools(
  runCode: RuntimeTool,
  childTools: readonly RuntimeTool[],
): RuntimeTool {
  ptcChildToolsByRunCode.set(runCode, childTools);
  return runCode;
}

export function readPtcChildTools(
  tools: readonly RuntimeTool[] | undefined,
): readonly RuntimeTool[] | undefined {
  if (!tools) return undefined;
  for (const tool of tools) {
    const children = ptcChildToolsByRunCode.get(tool);
    if (children !== undefined) return children;
  }
  return undefined;
}

export function registerPtcTurnReminder(runCode: RuntimeTool, reminder: string): RuntimeTool {
  ptcReminderByRunCode.set(runCode, reminder);
  return runCode;
}

export function readPtcTurnReminder(
  tools: readonly RuntimeTool[] | undefined,
): string | undefined {
  if (!tools) return undefined;
  for (const tool of tools) {
    const reminder = ptcReminderByRunCode.get(tool);
    if (reminder !== undefined) return reminder;
  }
  return undefined;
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
  readonly ptcScripts?: BuildPtcScriptRootsInput;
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

  const scriptRoots =
    isPtcScriptsEnabled(input.beta) && input.ptcScripts
      ? resolveImportablePtcScriptRoots(input.ptcScripts)
      : undefined;
  const ptcStore =
    isPtcStoreEnabled(input.beta) && input.ptcSessionStore
      ? input.ptcSessionStore
      : undefined;

  if (scriptRoots && input.ptcScripts) {
    const saveTool = createSaveRunCodeScriptTool(createPtcScriptSaveSupport(input.ptcScripts));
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
