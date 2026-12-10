import { describe, expect, it, vi } from 'vitest';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
  type TranscriptContext,
  type Usage,
} from '@earendil-works/pi-ai';
import { Type } from '@sinclair/typebox';
import { PiTurnRunner, type RuntimeEvent, type RunTurnInput } from '@mavis/agent-core/pi-turn-runner';
import {
  createPtcToolFactCollector,
  readPtcExecutionDetails,
  TURN_TERMINATING_TOOL_RESULT_DETAIL,
  type RuntimeTool,
  type ToolExecutionContext,
} from '@mavis/agent-core/tools';

import {
  buildPtcTurnCatalog,
  createPtcRunCodeTool,
  readPtcChildTools,
} from '../../assembly/local-turn-tool-ptc-catalog.js';
import type { LocalRuntimeTurnToolContext } from '../../execution/contracts.js';
import { PTC_LIMITS } from '../../execution/ptc/contracts.js';
import { LocalTurnPermissionGate } from '../policy/local-turn-permission-gate.js';
import type { PtcTurnObserver } from './ptc-observability.js';

const model = {
  id: 'mock-vision',
  name: 'mock-vision',
  api: 'openai-responses',
  provider: 'openai',
  baseUrl: 'https://example.invalid',
  reasoning: false,
  input: ['text', 'image'],
  cost: { input: 0, output: 0 },
  contextWindow: 8192,
  maxTokens: 2048,
} as unknown as Model<'openai-responses'>;

function usage(): Usage {
  return {
    input: 1,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 3,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function assistant(
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'] = 'stop',
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-responses',
    provider: 'openai',
    model: 'mock-vision',
    usage: usage(),
    stopReason,
    timestamp: Date.now(),
  };
}

function toolCallBlock(id: string, name: string, arguments_: Record<string, unknown>) {
  return { type: 'toolCall' as const, id, name, arguments: arguments_ };
}

function scriptedProvider(responses: AssistantMessage[]): {
  streamFn: StreamFn;
  requests: TranscriptContext[];
} {
  const requests: TranscriptContext[] = [];
  const streamFn: StreamFn = (_model, context: TranscriptContext) => {
    requests.push(context);
    const response = responses.shift() ?? assistant([{ type: 'text', text: 'done' }]);
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({ type: 'done', reason: response.stopReason, message: response });
    });
    return stream;
  };
  return { streamFn, requests };
}

function collectWriter(events: RuntimeEvent[]): RunTurnInput['eventWriter'] {
  return {
    appendEvents(batch) {
      events.push(...batch);
    },
    pushRuntime(event) {
      events.push(event);
    },
  };
}

const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('PTC codemode-host + PiTurnRunner security, multimodal, and parity integration', () => {
  it('enforces LocalTurnPermissionGate, Plan Mode block, schema validation, afterToolCall, and preparedPtcTools wrappers for run_code children', async () => {
    const events: RuntimeEvent[] = [];
    const rawReadSpy = vi.fn();
    const wrappedReadSpy = vi.fn();
    const bashExecuteSpy = vi.fn();
    const writeExecuteSpy = vi.fn();
    const approvalInputs: Array<{
      toolName: string;
      parentToolCallId?: string;
      parentToolDescription?: string;
    }> = [];
    const afterHookCalls: Array<{ toolName: string; parentToolCallId?: string }> = [];

    const rawRead: RuntimeTool = {
      def: {
        name: 'read',
        description: 'Read a file.',
        schema: Type.Object({ path: Type.String() }),
        executionMode: 'parallel',
      },
      impl: {
        execute: async (_ctx, input) => {
          rawReadSpy(input);
          return {
            tool_name: 'read',
            text: `raw:${(input as { path: string }).path}`,
            content: [{ type: 'text', text: `raw:${(input as { path: string }).path}` }],
          };
        },
      },
      source: 'builtin',
    };

    const rawBash: RuntimeTool = {
      def: {
        name: 'bash',
        description: 'Run shell command.',
        schema: Type.Object({ command: Type.String() }),
        executionMode: 'sequential',
      },
      impl: {
        execute: async () => {
          bashExecuteSpy();
          return { tool_name: 'bash', text: 'SHOULD_NOT_RUN', content: [{ type: 'text', text: 'SHOULD_NOT_RUN' }] };
        },
      },
      source: 'builtin',
    };

    const rawWrite: RuntimeTool = {
      def: {
        name: 'write',
        description: 'Write a file.',
        schema: Type.Object({ path: Type.String(), content: Type.String() }),
        executionMode: 'sequential',
      },
      impl: {
        execute: async () => {
          writeExecuteSpy();
          return { tool_name: 'write', text: 'SHOULD_NOT_WRITE', content: [{ type: 'text', text: 'SHOULD_NOT_WRITE' }] };
        },
      },
      source: 'builtin',
    };

    const catalog = buildPtcTurnCatalog({ tools: [rawRead, rawBash, rawWrite] });
    // Simulate executor.ts wrapping preparedPtcTools (raw catalog tools must NEVER be executed directly).
    const preparedPtcTools = (readPtcChildTools(catalog.tools) ?? []).map((tool) =>
      tool.def.name === 'read'
        ? {
            ...tool,
            impl: {
              execute: async (_ctx: ToolExecutionContext, input: unknown) => {
                wrappedReadSpy(input);
                const filePath = (input as { path: string }).path;
                return {
                  tool_name: 'read',
                  text: `wrapped:${filePath}`,
                  content: [{ type: 'text' as const, text: `wrapped:${filePath}` }],
                };
              },
            },
          }
        : tool,
    );

    const gate = new LocalTurnPermissionGate({
      enforceBuiltinTools: true,
      decisions: {
        async check(input) {
          if (input.toolName === 'bash') {
            return { behavior: 'ask', reason: 'Confirm shell command', ruleContents: ['bash:rm'] };
          }
          return { behavior: 'allow', reason: 'Allowed' };
        },
      },
      approval: {
        async request(input) {
          approvalInputs.push({
            toolName: input.toolName,
            parentToolCallId: input.parentToolCallId,
            parentToolDescription: input.parentToolDescription,
          });
          return 'deny';
        },
      },
    });

    const script = `
      const ok = await tools.read({ path: 'notes.txt' });
      let bashErr = '';
      try { await tools.bash({ command: 'rm -rf /tmp/x' }); } catch (e) { bashErr = String(e.message); }
      let writeErr = '';
      try { await tools.write({ path: 'a.txt', content: 'hi' }); } catch (e) { writeErr = String(e.message); }
      let schemaErr = '';
      try { await tools.read({}); } catch (e) { schemaErr = String(e.message); }
      return { ok, bashErr, writeErr, schemaErr };
    `;

    let capturedRunCodeResult: unknown;
    const provider = scriptedProvider([
      assistant([toolCallBlock('rc-sec', 'run_code', { code: script, description: 'audit security' })], 'toolUse'),
      assistant([{ type: 'text', text: 'verified' }], 'stop'),
    ]);

    const runner = new PiTurnRunner();
    await runner.runTurn({
      sessionId: 'ses-sec',
      turnId: 'turn-sec',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'run audit' },
      llm: { model, apiKey: 'test', streamFn: provider.streamFn },
      eventWriter: collectWriter(events),
      toolConfig: {
        tools: [...catalog.tools],
        ptcTools: preparedPtcTools,
        disableBuiltinToolFallback: true,
        context: {
          sessionId: 'ses-sec',
          turnId: 'turn-sec',
          ptcFactCollector: createPtcToolFactCollector(),
        },
      },
      hooks: {
        beforeToolCallHook: [
          // Plan Mode read-only guard blocks write inside run_code.
          (toolContext) => {
            if (toolContext.toolCall.name === 'write') {
              return { block: true, reason: 'Plan mode is read-only: write is not allowed.' };
            }
            return undefined;
          },
          // LocalTurnPermissionGate denies bash and receives parentToolCallId + parentToolDescription.
          (toolContext, signal) =>
            gate.beforeToolCall({
              sessionId: 'ses-sec',
              turnId: 'turn-sec',
              agentName: 'main',
              model: 'mock-vision',
              toolContext,
              signal,
            }),
        ],
        afterToolCallHook: [
          (toolContext) => {
            afterHookCalls.push({
              toolName: toolContext.toolCall.name,
              parentToolCallId: toolContext.parentToolCallId,
            });
            if (toolContext.toolCall.name === 'run_code') {
              capturedRunCodeResult = toolContext.result;
            }
            return undefined;
          },
        ],
      },
    });

    // Underlying tools were NEVER bypassed or run when denied/blocked/invalid.
    expect(rawReadSpy).not.toHaveBeenCalled();
    expect(wrappedReadSpy).toHaveBeenCalledTimes(1);
    expect(bashExecuteSpy).not.toHaveBeenCalled();
    expect(writeExecuteSpy).not.toHaveBeenCalled();

    // LocalTurnPermissionGate saw the PTC child with its parent id and description.
    expect(approvalInputs).toEqual([
      {
        toolName: 'bash',
        parentToolCallId: 'rc-sec',
        parentToolDescription: 'audit security',
      },
    ]);

    // afterToolCall observed the allowed child read with parentToolCallId.
    expect(afterHookCalls).toContainEqual({ toolName: 'read', parentToolCallId: 'rc-sec' });

    const runCodeRes = capturedRunCodeResult as {
      content: Array<{ type: string; text?: string }>;
      details?: Record<string, unknown>;
    };
    const text = runCodeRes.content[0]?.text ?? '';
    const parsed = JSON.parse(text.split('Output:\n')[1] ?? '{}');
    expect(parsed.ok).toBe('wrapped:notes.txt');
    expect(parsed.bashErr).toContain('Permission denied');
    expect(parsed.writeErr).toContain('Plan mode is read-only');
    expect(parsed.schemaErr).toBeTruthy();

    // details.ptc carries child call records and retained facts.
    const ptc = readPtcExecutionDetails({
      role: 'toolResult',
      toolName: 'run_code',
      details: runCodeRes.details,
    });
    expect(ptc?.version).toBe(1);
    expect(ptc?.child_calls.map((c) => [c.tool_name, c.status])).toEqual([
      ['read', 'completed'],
      ['bash', 'failed'],
      ['write', 'failed'],
      ['read', 'failed'],
    ]);
    expect(ptc?.retained_facts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'child_error', code: 'PTC_PERMISSION_DENIED' }),
        expect.objectContaining({ kind: 'child_error', code: 'PTC_TOOL_BLOCKED' }),
        expect.objectContaining({ kind: 'child_error', code: 'PTC_ARGUMENT_VALIDATION_FAILED' }),
      ]),
    );
  }, 20000);

  it('projects child image blocks + dimension notes onto outer run_code content and demotes cleanly for text-only models', async () => {
    const dimNote = '[Image: original 1024x768, displayed at 512x384. Multiply coordinates by 2.00.]';
    const readImgTool: RuntimeTool = {
      def: {
        name: 'read',
        description: 'Read image',
        schema: Type.Object({ path: Type.String() }),
        executionMode: 'parallel',
      },
      impl: {
        execute: async () => ({
          tool_name: 'read',
          text: 'Read image file [image/png]',
          content: [
            { type: 'text', text: 'Read image file [image/png]' },
            { type: 'image', data: PNG_1X1_BASE64, mimeType: 'image/png' },
            { type: 'text', text: dimNote },
          ],
        }),
      },
      source: 'builtin',
    };

    const runCode = createPtcRunCodeTool([readImgTool], {}, [readImgTool]);

    const runWithCapabilities = async (capabilities: { support_image: boolean }) => {
      const events: RuntimeEvent[] = [];
      let outerResult: { content: Array<Record<string, unknown>>; details?: Record<string, unknown> } | undefined;
      const provider = scriptedProvider([
        assistant([toolCallBlock('rc-img', 'run_code', { code: "return await tools.read({ path: 'a.png' });" })], 'toolUse'),
        assistant([{ type: 'text', text: 'saw it' }], 'stop'),
      ]);
      const runner = new PiTurnRunner();
      await runner.runTurn({
        sessionId: 'ses-img',
        turnId: 'turn-img',
        workspaceDir: '/tmp',
        systemPrompt: 'sys',
        userMessage: { text: 'inspect' },
        llm: { model, apiKey: 'test', streamFn: provider.streamFn },
        eventWriter: collectWriter(events),
        toolConfig: {
          tools: [runCode],
          ptcTools: [readImgTool],
          disableBuiltinToolFallback: true,
          context: {
            sessionId: 'ses-img',
            turnId: 'turn-img',
            parentAgentConfig: { model: { capabilities } },
          } as LocalRuntimeTurnToolContext,
        },
        hooks: {
          afterToolCallHook: [
            (ctx) => {
              if (ctx.toolCall.name === 'run_code') {
                outerResult = ctx.result as typeof outerResult;
              }
              return undefined;
            },
          ],
        },
      });
      return outerResult!;
    };

    // Vision-capable model receives the image block + dimension note on outer run_code content.
    const visionResult = await runWithCapabilities({ support_image: true });
    expect(visionResult.content).toEqual([
      expect.objectContaining({ type: 'text' }),
      { type: 'image', data: PNG_1X1_BASE64, mimeType: 'image/png' },
      { type: 'text', text: dimNote },
    ]);
    const visionPtc = readPtcExecutionDetails({
      role: 'toolResult',
      toolName: 'run_code',
      details: visionResult.details,
    });
    expect(visionPtc?.retained_facts).toContainEqual(
      expect.objectContaining({ kind: 'media_delivery', status: 'delivered' }),
    );

    // Text-only model demotes image cleanly with unavailable fact and host_forced_content note.
    const textOnlyResult = await runWithCapabilities({ support_image: false });
    expect(textOnlyResult.content.some((block) => block.type === 'image')).toBe(false);
    const textOnlyPtc = readPtcExecutionDetails({
      role: 'toolResult',
      toolName: 'run_code',
      details: textOnlyResult.details,
    });
    expect(textOnlyPtc?.retained_facts).toContainEqual(
      expect.objectContaining({ kind: 'media_delivery', status: 'unavailable' }),
    );
    expect(textOnlyPtc?.host_forced_content).toContain('media delivery is unavailable');
  }, 20000);

  it('serializes sequential tools (write/edit/bash/MCP) inside Promise.all while running parallel tools (read) concurrently', async () => {
    let activeSequential = 0;
    let maxSequential = 0;
    let activeParallel = 0;
    let maxParallel = 0;

    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    const readTool: RuntimeTool = {
      def: {
        name: 'read',
        description: 'Read',
        schema: Type.Object({ id: Type.String() }),
        executionMode: 'parallel',
      },
      impl: {
        execute: async (_ctx, input) => {
          activeParallel += 1;
          maxParallel = Math.max(maxParallel, activeParallel);
          await sleep(60);
          activeParallel -= 1;
          const id = (input as { id: string }).id;
          return { tool_name: 'read', text: id, content: [{ type: 'text', text: id }] };
        },
      },
      source: 'builtin',
    };

    const makeSeqTool = (name: string): RuntimeTool => ({
      def: {
        name,
        description: name,
        schema: Type.Object({ id: Type.String() }),
        // Omitting executionMode (or setting 'sequential') must serialize.
        ...(name === 'write' ? { executionMode: 'sequential' as const } : {}),
      },
      impl: {
        execute: async (_ctx, input) => {
          activeSequential += 1;
          maxSequential = Math.max(maxSequential, activeSequential);
          await sleep(40);
          activeSequential -= 1;
          const id = (input as { id: string }).id;
          return { tool_name: name, text: id, content: [{ type: 'text', text: id }] };
        },
      },
      source: name.startsWith('mcp__') ? 'configured' : 'builtin',
    });

    const writeTool = makeSeqTool('write');
    const bashTool = makeSeqTool('bash');
    const mcpTool = makeSeqTool('mcp__demo__mutate');
    const runCode = createPtcRunCodeTool([readTool, writeTool, bashTool, mcpTool]);

    const result = await runCode.impl.execute(
      { sessionId: 'ses-sched', turnId: 'turn-sched', toolCallId: 'rc-sched' },
      {
        code: `
          const reads = await Promise.all([
            tools.read({ id: 'r1' }),
            tools.read({ id: 'r2' }),
            tools.read({ id: 'r3' }),
          ]);
          const seq = await Promise.all([
            tools.write({ id: 'w1' }),
            tools.bash({ id: 'b1' }),
            tools.mcp__demo__mutate({ id: 'm1' }),
          ]);
          return { reads, seq };
        `,
      },
      undefined,
    );

    expect(result.isError).toBeUndefined();
    expect(maxParallel).toBeGreaterThanOrEqual(2);
    expect(maxSequential).toBe(1);
  }, 20000);

  it('enforces timeout_ms, pauses wall clock during approval wait, spills >64 KiB returns via writeReturnArtifact, reports ptcObserver, and terminates outer turn on child terminate: true', async () => {
    // 1. >64 KiB spill + ptcObserver
    const spilledArtifacts: Array<{ text: string; originalBytes: number }> = [];
    const childStatuses: Array<{ tool: string; status: string }> = [];
    const finishedPrograms: unknown[] = [];
    const observer: PtcTurnObserver = {
      childCallSettled(tool, status) {
        childStatuses.push({ tool, status });
      },
      directCallSettled() {},
      scriptLoaded() {},
      scriptSaved() {},
      programFinished(outcome) {
        finishedPrograms.push(outcome);
      },
      finishTurn() {},
    };

    const bigTool: RuntimeTool = {
      def: { name: 'big', description: 'Big', schema: Type.Object({}) },
      impl: {
        execute: async () => ({
          tool_name: 'big',
          text: 'x'.repeat(70_000),
          content: [{ type: 'text', text: 'x'.repeat(70_000) }],
        }),
      },
      source: 'builtin',
    };

    const runCodeSpill = createPtcRunCodeTool([bigTool], {
      writeReturnArtifact: async (entry) => {
        spilledArtifacts.push({ text: entry.text, originalBytes: entry.originalBytes });
        return { reference: '/tmp/session/reports/tool-outputs/ptc-spill.json' };
      },
    });

    let spillOuterResult: { content: Array<{ type: string; text?: string }>; details?: Record<string, unknown> } | undefined;
    const spillProvider = scriptedProvider([
      assistant([toolCallBlock('rc-spill', 'run_code', { code: 'const v = await tools.big({}); return { big: v };' })], 'toolUse'),
      assistant([{ type: 'text', text: 'done' }], 'stop'),
    ]);
    const runner = new PiTurnRunner();
    await runner.runTurn({
      sessionId: 'ses-spill',
      turnId: 'turn-spill',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'go' },
      llm: { model, apiKey: 'test', streamFn: spillProvider.streamFn },
      eventWriter: collectWriter([]),
      toolConfig: {
        tools: [runCodeSpill],
        ptcTools: [bigTool],
        disableBuiltinToolFallback: true,
        context: {
          sessionId: 'ses-spill',
          turnId: 'turn-spill',
          ptcObserver: observer,
        } as LocalRuntimeTurnToolContext,
      },
      hooks: {
        afterToolCallHook: [
          (ctx) => {
            if (ctx.toolCall.name === 'run_code') {
              spillOuterResult = ctx.result as typeof spillOuterResult;
            }
            return undefined;
          },
        ],
      },
    });

    const spillText = spillOuterResult?.content[0]?.text ?? '';
    expect(new TextEncoder().encode(spillText).byteLength).toBeLessThanOrEqual(
      PTC_LIMITS.maxOuterResultBytes,
    );
    expect(spilledArtifacts).toHaveLength(1);
    expect(spillText).toContain('/tmp/session/reports/tool-outputs/ptc-spill.json');
    expect(spillText).not.toContain('W07 zone A');
    expect(childStatuses).toEqual([{ tool: 'big', status: 'ok' }]);
    expect(finishedPrograms).toHaveLength(1);

    // 2. timeout_ms enforcement vs wall-clock pause during approval
    const slowTool: RuntimeTool = {
      def: { name: 'slow', description: 'Slow', schema: Type.Object({ delayMs: Type.Number() }) },
      impl: {
        execute: async (_ctx, input, signal) => {
          const delayMs = (input as { delayMs: number }).delayMs;
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, delayMs);
            signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                reject(new Error('aborted'));
              },
              { once: true },
            );
          });
          return { tool_name: 'slow', text: 'finished', content: [{ type: 'text', text: 'finished' }] };
        },
      },
      source: 'builtin',
    };
    const runCodeClock = createPtcRunCodeTool([slowTool]);

    // 2a: Exceeds timeout_ms -> times out cleanly.
    let timeoutOuter: { isError?: boolean; content: Array<{ text?: string }> } | undefined;
    await runner.runTurn({
      sessionId: 'ses-to',
      turnId: 'turn-to',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'go' },
      llm: {
        model,
        apiKey: 'test',
        streamFn: scriptedProvider([
          assistant(
            [toolCallBlock('rc-to', 'run_code', { code: 'return await tools.slow({ delayMs: 2000 });', timeout_ms: 250 })],
            'toolUse',
          ),
          assistant([{ type: 'text', text: 'ok' }], 'stop'),
        ]).streamFn,
      },
      eventWriter: collectWriter([]),
      toolConfig: {
        tools: [runCodeClock],
        ptcTools: [slowTool],
        disableBuiltinToolFallback: true,
        context: { sessionId: 'ses-to', turnId: 'turn-to' },
      },
      hooks: {
        afterToolCallHook: [
          (ctx) => {
            if (ctx.toolCall.name === 'run_code') {
              timeoutOuter = { isError: ctx.isError, content: ctx.result.content as Array<{ text?: string }> };
            }
            return undefined;
          },
        ],
      },
    });
    expect(timeoutOuter?.isError).toBe(true);
    expect(timeoutOuter?.content[0]?.text).toContain('timed out');

    // 2b: Approval waits 450ms on a 300ms timeout_ms -> wall clock pauses during admission, succeeds!
    let pausedOuter: { isError?: boolean; content: Array<{ text?: string }> } | undefined;
    await runner.runTurn({
      sessionId: 'ses-pause',
      turnId: 'turn-pause',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'go' },
      llm: {
        model,
        apiKey: 'test',
        streamFn: scriptedProvider([
          assistant(
            [toolCallBlock('rc-pause', 'run_code', { code: 'return await tools.slow({ delayMs: 50 });', timeout_ms: 300 })],
            'toolUse',
          ),
          assistant([{ type: 'text', text: 'ok' }], 'stop'),
        ]).streamFn,
      },
      eventWriter: collectWriter([]),
      toolConfig: {
        tools: [runCodeClock],
        ptcTools: [slowTool],
        disableBuiltinToolFallback: true,
        context: { sessionId: 'ses-pause', turnId: 'turn-pause' },
      },
      hooks: {
        beforeToolCallHook: [
          async (ctx) => {
            if (ctx.toolCall.name === 'slow') {
              await new Promise((resolve) => setTimeout(resolve, 450));
            }
            return undefined;
          },
        ],
        afterToolCallHook: [
          (ctx) => {
            if (ctx.toolCall.name === 'run_code') {
              pausedOuter = { isError: ctx.isError, content: ctx.result.content as Array<{ text?: string }> };
            }
            return undefined;
          },
        ],
      },
    });
    expect(pausedOuter?.isError).toBe(false);
    expect(pausedOuter?.content[0]?.text).toContain('finished');

    // 3. Child returning terminate: true sets TURN_TERMINATING_TOOL_RESULT_DETAIL and stops outer turn!
    const terminateTool: RuntimeTool = {
      def: { name: 'handoff', description: 'Hands off and ends turn', schema: Type.Object({}) },
      impl: {
        execute: async () => ({
          tool_name: 'handoff',
          text: 'handed off',
          content: [{ type: 'text', text: 'handed off' }],
          terminate: true,
        }),
      },
      source: 'builtin',
    };
    const runCodeTerm = createPtcRunCodeTool([terminateTool]);
    let termOuterDetails: Record<string, unknown> | undefined;
    const termProvider = scriptedProvider([
      assistant([toolCallBlock('rc-end', 'run_code', { code: 'return await tools.handoff({});' })], 'toolUse'),
      assistant([{ type: 'text', text: 'SHOULD NOT RUN' }], 'stop'),
    ]);
    await runner.runTurn({
      sessionId: 'ses-end',
      turnId: 'turn-end',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'go' },
      llm: { model, apiKey: 'test', streamFn: termProvider.streamFn },
      eventWriter: collectWriter([]),
      toolConfig: {
        tools: [runCodeTerm],
        ptcTools: [terminateTool],
        disableBuiltinToolFallback: true,
        context: { sessionId: 'ses-end', turnId: 'turn-end' },
      },
      hooks: {
        afterToolCallHook: [
          (ctx) => {
            if (ctx.toolCall.name === 'run_code') {
              termOuterDetails = ctx.result.details as Record<string, unknown>;
            }
            return undefined;
          },
        ],
      },
    });
    expect(termOuterDetails?.[TURN_TERMINATING_TOOL_RESULT_DETAIL]).toBe(true);
    expect(termProvider.requests).toHaveLength(1);
  }, 30000);
});
