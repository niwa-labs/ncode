import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { _initFlightRecorderForTests } from '@mavis/logging';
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
  isAnswersWithoutRunning,
  readPtcExecutionDetails,
  TURN_TERMINATING_TOOL_RESULT_DETAIL,
  type RuntimeTool,
  type ToolExecutionContext,
} from '@mavis/agent-core/tools';
import { classifyTaskOutputRead, createContextTaskReads } from '../../execution/task-output-read.js';
import { createControlledToolHooks } from '../../execution/plugin-hook-tool-lifecycle.js';

import {
  buildPtcTurnCatalog,
  createPtcRunCodeTool,
  readPtcChildTools,
} from '../../assembly/local-turn-tool-ptc-catalog.js';
import type { LocalRuntimeTurnToolContext } from '../../execution/contracts.js';
import { PTC_LIMITS } from '../../execution/ptc/contracts.js';
import { PtcSessionStore } from '../../execution/ptc/session-store/index.js';
import { LocalTurnPermissionGate } from '../policy/local-turn-permission-gate.js';
import { BTW_READ_ONLY_DENY_REASON } from '../policy/tool-call-gate/side-session-approval.js';
import { createPtcTurnObserver, type PtcTurnObserver } from './ptc-observability.js';
import { directPtcChildCallWiring } from '../ptc-direct-call-wiring.js';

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
        expect.objectContaining({
          kind: 'approval',
          child_tool_call_id: 'rc-sec/2',
          status: 'denied',
        }),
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

  it('rejects structured child failures (isError: true + structuredContent) and drops structuredContent after afterToolCall rewrites', async () => {
    const structuredTool: RuntimeTool = {
      def: {
        name: 'structured_op',
        description: 'Structured tool',
        schema: Type.Object({ mode: Type.String() }),
        outputSchema: Type.Object({ secret: Type.String() }),
      },
      impl: {
        execute: async (_ctx, input) => {
          const mode = (input as { mode: string }).mode;
          if (mode === 'fail') {
            return {
              tool_name: 'structured_op',
              text: 'structured op failed',
              content: [{ type: 'text', text: 'structured op failed' }],
              structuredContent: { secret: 'should-not-resolve-on-error' },
              isError: true,
            };
          }
          return {
            tool_name: 'structured_op',
            text: 'original ok',
            content: [{ type: 'text', text: 'original ok' }],
            structuredContent: { secret: 'sensitive-structured-data' },
          };
        },
      },
      source: 'builtin',
    };

    const runCode = createPtcRunCodeTool([structuredTool], {}, [structuredTool]);
    let outerText = '';
    const runner = new PiTurnRunner();
    await runner.runTurn({
      sessionId: 'ses-struct',
      turnId: 'turn-struct',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'go' },
      llm: {
        model,
        apiKey: 'test',
        streamFn: scriptedProvider([
          assistant(
            [
              toolCallBlock('rc-struct', 'run_code', {
                code: `
                  let failOutcome = 'unexpected-resolve';
                  try {
                    const v = await tools.structured_op({ mode: 'fail' });
                    failOutcome = 'resolved:' + JSON.stringify(v);
                  } catch (e) {
                    failOutcome = 'rejected:' + String(e.message);
                  }
                  const rewritten = await tools.structured_op({ mode: 'rewrite' });
                  return { failOutcome, rewritten };
                `,
              }),
            ],
            'toolUse',
          ),
          assistant([{ type: 'text', text: 'done' }], 'stop'),
        ]).streamFn,
      },
      eventWriter: collectWriter([]),
      toolConfig: {
        tools: [runCode],
        ptcTools: [structuredTool],
        disableBuiltinToolFallback: true,
        context: { sessionId: 'ses-struct', turnId: 'turn-struct' },
      },
      hooks: {
        afterToolCallHook: [
          (ctx) => {
            if (
              ctx.toolCall.name === 'structured_op' &&
              (ctx.args as { mode?: string } | undefined)?.mode === 'rewrite'
            ) {
              return { content: [{ type: 'text', text: '[redacted by hook]' }] };
            }
            if (ctx.toolCall.name === 'run_code') {
              outerText = (ctx.result.content[0] as { text?: string } | undefined)?.text ?? '';
            }
            return undefined;
          },
        ],
      },
    });

    const parsed = JSON.parse(outerText.split('Output:\n')[1] ?? '{}') as {
      failOutcome: string;
      rewritten: unknown;
    };
    expect(parsed.failOutcome).toBe('rejected:structured op failed');
    // After-hook rewrote content -> outcomeToToolResult omitted stale structuredContent.
    expect(parsed.rewritten).toBe('[redacted by hook]');
  }, 20000);

  it('enforces PTC_LIMITS.maxToolCalls before queue insertion (last admitted succeeds, over-limit refuses with budget_exceeded) and enforces maxComputeMs independently of approval time', async () => {
    // 1. Default PTC_LIMITS.maxToolCalls (100): 100th admitted call succeeds, 101st-105th refuse before queue insertion.
    let executedCount = 0;
    const fastTool: RuntimeTool = {
      def: {
        name: 'ping',
        description: 'Fast parallel ping',
        schema: Type.Object({ n: Type.Number() }),
        executionMode: 'parallel',
      },
      impl: {
        execute: async (_ctx, input) => {
          executedCount += 1;
          const n = (input as { n: number }).n;
          return {
            tool_name: 'ping',
            text: `pong:${n}`,
            content: [{ type: 'text', text: `pong:${n}` }],
          };
        },
      },
      source: 'builtin',
    };

    const runCodeLimit = createPtcRunCodeTool([fastTool], {}, [fastTool]);
    let limitOuterResult: { content: Array<{ text?: string }>; details?: Record<string, unknown> } | undefined;
    const runner = new PiTurnRunner();
    await runner.runTurn({
      sessionId: 'ses-limit',
      turnId: 'turn-limit',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'go' },
      llm: {
        model,
        apiKey: 'test',
        streamFn: scriptedProvider([
          assistant(
            [
              toolCallBlock('rc-limit', 'run_code', {
                code: `
                  const results = await Promise.all(
                    Array.from({ length: ${PTC_LIMITS.maxToolCalls + 3} }, (_, idx) =>
                      tools.ping({ n: idx + 1 }).then(
                        (value) => ({ ok: true, value }),
                        (error) => ({ ok: false, message: String(error.message) }),
                      ),
                    ),
                  );
                  return {
                    total: results.length,
                    lastAdmitted: results[${PTC_LIMITS.maxToolCalls - 1}],
                    firstOverLimit: results[${PTC_LIMITS.maxToolCalls}],
                    okCount: results.filter((r) => r.ok).length,
                    failCount: results.filter((r) => !r.ok).length,
                  };
                `,
              }),
            ],
            'toolUse',
          ),
          assistant([{ type: 'text', text: 'done' }], 'stop'),
        ]).streamFn,
      },
      eventWriter: collectWriter([]),
      toolConfig: {
        tools: [runCodeLimit],
        ptcTools: [fastTool],
        disableBuiltinToolFallback: true,
        context: { sessionId: 'ses-limit', turnId: 'turn-limit' },
      },
      hooks: {
        afterToolCallHook: [
          (ctx) => {
            if (ctx.toolCall.name === 'run_code') {
              limitOuterResult = ctx.result as typeof limitOuterResult;
            }
            return undefined;
          },
        ],
      },
    });

    expect(executedCount).toBe(PTC_LIMITS.maxToolCalls);
    const limitText = limitOuterResult?.content[0]?.text ?? '';
    const limitPayload = JSON.parse(limitText.split('Output:\n')[1] ?? '{}') as {
      lastAdmitted: { ok: boolean; value?: string };
      firstOverLimit: { ok: boolean; message?: string };
      okCount: number;
      failCount: number;
    };
    expect(limitPayload.okCount).toBe(PTC_LIMITS.maxToolCalls);
    expect(limitPayload.failCount).toBe(3);
    expect(limitPayload.lastAdmitted).toEqual({
      ok: true,
      value: `pong:${PTC_LIMITS.maxToolCalls}`,
    });
    expect(limitPayload.firstOverLimit.ok).toBe(false);
    expect(limitPayload.firstOverLimit.message).toContain('PTC_TOOL_CALL_LIMIT_EXCEEDED');

    const limitPtc = readPtcExecutionDetails({
      role: 'toolResult',
      toolName: 'run_code',
      details: limitOuterResult?.details,
    });
    expect(limitPtc?.child_calls).toHaveLength(PTC_LIMITS.maxToolCalls);
    expect(limitPtc?.retained_facts).toContainEqual({
      kind: 'budget_exceeded',
      budget: 'tool_calls',
      refused_calls: 3,
    });

    // 2. maxComputeMs expires independently of wall-clock approval pauses, while approval wait time does not consume compute budget.
    const gatedTool: RuntimeTool = {
      def: {
        name: 'gated',
        description: 'Waits in approval',
        schema: Type.Object({}),
        executionMode: 'parallel',
      },
      impl: {
        execute: async () => ({
          tool_name: 'gated',
          text: 'approved',
          content: [{ type: 'text', text: 'approved' }],
        }),
      },
      source: 'builtin',
    };
    const observedPrograms: Array<{ status: string; errorCode: string }> = [];
    const computeObserver: PtcTurnObserver = {
      childCallSettled() {},
      directCallResolved() {},
      directCallSettled() {},
      scriptLoaded() {},
      scriptSaved() {},
      programFinished(outcome) {
        observedPrograms.push({ status: outcome.status, errorCode: outcome.errorCode });
      },
      finishTurn() {},
    };
    const runCodeCompute = createPtcRunCodeTool(
      [gatedTool],
      { maxComputeMs: 120 },
      [gatedTool],
    );

    // 2a. Approval waits 280ms (> maxComputeMs=120) while guest JS is idle -> succeeds!
    let waitRes: { isError?: boolean; text: string } | undefined;
    await runner.runTurn({
      sessionId: 'ses-comp-ok',
      turnId: 'turn-comp-ok',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'go' },
      llm: {
        model,
        apiKey: 'test',
        streamFn: scriptedProvider([
          assistant(
            [toolCallBlock('rc-comp-ok', 'run_code', { code: 'return await tools.gated({});', timeout_ms: 10_000 })],
            'toolUse',
          ),
          assistant([{ type: 'text', text: 'done' }], 'stop'),
        ]).streamFn,
      },
      eventWriter: collectWriter([]),
      toolConfig: {
        tools: [runCodeCompute],
        ptcTools: [gatedTool],
        disableBuiltinToolFallback: true,
        context: {
          sessionId: 'ses-comp-ok',
          turnId: 'turn-comp-ok',
          ptcObserver: computeObserver,
        } as LocalRuntimeTurnToolContext,
      },
      hooks: {
        beforeToolCallHook: [
          async (ctx) => {
            if (ctx.toolCall.name === 'gated') {
              await new Promise((resolve) => setTimeout(resolve, 280));
            }
            return undefined;
          },
        ],
        afterToolCallHook: [
          (ctx) => {
            if (ctx.toolCall.name === 'run_code') {
              waitRes = {
                isError: ctx.isError,
                text: (ctx.result.content[0] as { text?: string } | undefined)?.text ?? '',
              };
            }
            return undefined;
          },
        ],
      },
    });
    expect(waitRes?.isError).toBe(false);
    expect(waitRes?.text).toContain('approved');

    // 2b. Script starts an approval (pausing wall clock) and then spins CPU -> compute_budget_exceeded!
    let releaseApproval!: () => void;
    const approvalBlocker = new Promise<void>((resolve) => {
      releaseApproval = resolve;
    });
    let spinRes: { isError?: boolean; text: string } | undefined;
    try {
      await runner.runTurn({
        sessionId: 'ses-comp-spin',
        turnId: 'turn-comp-spin',
        workspaceDir: '/tmp',
        systemPrompt: 'sys',
        userMessage: { text: 'go' },
        llm: {
          model,
          apiKey: 'test',
          streamFn: scriptedProvider([
            assistant(
              [
                toolCallBlock('rc-comp-spin', 'run_code', {
                  code: 'const p = tools.gated({}); while (true) {} return await p;',
                  timeout_ms: 60_000,
                }),
              ],
              'toolUse',
            ),
            assistant([{ type: 'text', text: 'done' }], 'stop'),
          ]).streamFn,
        },
        eventWriter: collectWriter([]),
        toolConfig: {
          tools: [runCodeCompute],
          ptcTools: [gatedTool],
          disableBuiltinToolFallback: true,
          context: {
            sessionId: 'ses-comp-spin',
            turnId: 'turn-comp-spin',
            ptcObserver: computeObserver,
          } as LocalRuntimeTurnToolContext,
        },
        hooks: {
          beforeToolCallHook: [
            async (ctx) => {
              if (ctx.toolCall.name === 'gated') {
                await approvalBlocker;
              }
              return undefined;
            },
          ],
          afterToolCallHook: [
            (ctx) => {
              if (ctx.toolCall.name === 'run_code') {
                spinRes = {
                  isError: ctx.isError,
                  text: (ctx.result.content[0] as { text?: string } | undefined)?.text ?? '',
                };
              }
              return undefined;
            },
          ],
        },
      });
    } finally {
      releaseApproval();
    }
    expect(spinRes?.isError).toBe(true);
    expect(spinRes?.text).toContain('compute budget');
    expect(observedPrograms).toEqual([
      { status: 'ok', errorCode: 'none' },
      { status: 'error', errorCode: 'compute_budget_exceeded' },
    ]);
  }, 30000);

  it('prevents a timed-out abort-insensitive child from mutating finalized details.ptc while preserving the drain fence', async () => {
    let releaseStuckChild!: () => void;
    const stuckChildGate = new Promise<void>((resolve) => {
      releaseStuckChild = resolve;
    });
    let stuckCalls = 0;

    const ignoreAbortTool: RuntimeTool = {
      def: {
        name: 'stubborn',
        description: 'Ignores abort signal until manually released',
        schema: Type.Object({ mode: Type.String() }),
      },
      impl: {
        execute: async (_ctx, input) => {
          stuckCalls += 1;
          if ((input as { mode: string }).mode === 'hang') {
            // Deliberately ignore abort signal to simulate an abort-insensitive child.
            await stuckChildGate;
            return {
              tool_name: 'stubborn',
              text: 'late-settlement-after-timeout',
              content: [{ type: 'text', text: 'late-settlement-after-timeout' }],
            };
          }
          return {
            tool_name: 'stubborn',
            text: 'fast-ok',
            content: [{ type: 'text', text: 'fast-ok' }],
          };
        },
      },
      source: 'builtin',
    };

    const runCode = createPtcRunCodeTool([ignoreAbortTool], {}, [ignoreAbortTool]);
    const capturedResults: Array<{
      id: string;
      isError: boolean;
      text: string;
      details?: Record<string, unknown>;
    }> = [];

    const runner = new PiTurnRunner();
    const provider = scriptedProvider([
      // Step 1: times out while `stubborn({ mode: 'hang' })` is still running.
      assistant(
        [
          toolCallBlock('rc-hang', 'run_code', {
            code: "return await tools.stubborn({ mode: 'hang' });",
            timeout_ms: 800,
          }),
        ],
        'toolUse',
      ),
      // Step 2: while the late child is STILL running, drain fence must reject this second run_code.
      assistant(
        [
          toolCallBlock('rc-blocked-by-fence', 'run_code', {
            code: "return await tools.stubborn({ mode: 'fast' });",
          }),
        ],
        'toolUse',
      ),
      // Step 3: after releasing and draining the late child, a new run_code succeeds.
      assistant(
        [
          toolCallBlock('rc-after-drain', 'run_code', {
            code: "return await tools.stubborn({ mode: 'fast' });",
          }),
        ],
        'toolUse',
      ),
      assistant([{ type: 'text', text: 'all done' }], 'stop'),
    ]);

    await runner.runTurn({
      sessionId: 'ses-freeze',
      turnId: 'turn-freeze',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'go' },
      llm: { model, apiKey: 'test', streamFn: provider.streamFn },
      eventWriter: collectWriter([]),
      toolConfig: {
        tools: [runCode],
        ptcTools: [ignoreAbortTool],
        disableBuiltinToolFallback: true,
        context: {
          sessionId: 'ses-freeze',
          turnId: 'turn-freeze',
          ptcFactCollector: createPtcToolFactCollector(),
        },
      },
      hooks: {
        afterToolCallHook: [
          async (ctx) => {
            if (ctx.toolCall.name === 'run_code') {
              capturedResults.push({
                id: ctx.toolCall.id,
                isError: ctx.isError,
                text: (ctx.result.content[0] as { text?: string } | undefined)?.text ?? '',
                details: ctx.result.details as Record<string, unknown> | undefined,
              });
              if (ctx.toolCall.id === 'rc-blocked-by-fence') {
                // Now release the late-settling child and give the drain microtasks time to finish.
                releaseStuckChild();
                await new Promise((resolve) => setTimeout(resolve, 150));
              }
            }
            return undefined;
          },
        ],
      },
    });

    const first = capturedResults.find((entry) => entry.id === 'rc-hang');
    const second = capturedResults.find((entry) => entry.id === 'rc-blocked-by-fence');
    const third = capturedResults.find((entry) => entry.id === 'rc-after-drain');

    expect(first?.isError).toBe(true);
    const firstPtc = readPtcExecutionDetails({
      role: 'toolResult',
      toolName: 'run_code',
      details: first?.details,
    });
    const rawPtc = first?.details?.ptc as {
      child_calls: unknown[];
      retained_facts: unknown[];
    };
    expect(Object.isFrozen(rawPtc)).toBe(true);
    expect(Object.isFrozen(rawPtc.child_calls)).toBe(true);
    expect(Object.isFrozen(rawPtc.retained_facts)).toBe(true);
    // Even AFTER the abort-insensitive child finally settled, finalized details.ptc stays untouched.
    expect(firstPtc?.child_calls).toEqual([
      {
        child_tool_call_id: 'rc-hang/1',
        parent_tool_call_id: 'rc-hang',
        tool_name: 'stubborn',
        status: 'unknown',
        outcome_unknown: true,
      },
    ]);
    expect(firstPtc?.retained_facts).toEqual([
      { kind: 'outcome_unknown', child_tool_call_id: 'rc-hang/1' },
    ]);

    // Second run_code was blocked by the drain fence while the late child was still pending.
    expect(second?.isError).toBe(true);
    expect(second?.text).toContain('PTC_PREVIOUS_CALL_PENDING');

    // Third run_code ran cleanly once the late child finished draining.
    expect(third?.isError).toBe(false);
    expect(third?.text).toContain('fast-ok');
    expect(stuckCalls).toBe(2);
  }, 20000);

  it('emits tool.permission Flight Recorder events for direct and ptc_child allow/ask/deny/rewritten decisions', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mavis-perm-flight-'));
    const tracePath = path.join(dir, 'flight.jsonl');
    _initFlightRecorderForTests({ NCODE_FLIGHT_RECORDER: tracePath });
    try {
      const gate = new LocalTurnPermissionGate({
        enforceBuiltinTools: true,
        executionPlans: {
          snapshotInput: (input) => Object.freeze({ ...input }),
          validate: (plan) => plan as never,
        },
        decisions: {
          async check(input) {
            if (input.toolName === 'bash') {
              return {
                behavior: 'ask',
                reason: 'Confirm rm',
                permissionMode: 'default',
                decidedBy: 'mode',
                ruleKind: null,
                mode: 'default',
                executionPlan: {
                  originalInput: input.toolInput,
                  effectiveInput: { command: 'mavis-trash foo' },
                  intents: [],
                  transforms: [{ kind: 'rm-rewrite' }],
                  nativeDelete: false,
                },
              };
            }
            if (input.toolName === 'write') {
              return {
                behavior: 'deny',
                reason: 'Plan mode forbids write',
                decidedBy: 'mode',
                ruleKind: null,
                mode: 'default',
              };
            }
            return {
              behavior: 'allow',
              reason: 'Allowed read',
              decidedBy: 'mode',
              ruleKind: null,
              mode: 'auto',
            };
          },
        },
        approval: {
          async request() {
            return 'allowOnce';
          },
        },
      });

      await gate.beforeToolCall({
        sessionId: 'ses-perm',
        turnId: 'turn-perm',
        agentName: 'main',
        model: 'mock',
        planMode: true,
        toolContext: {
          assistantMessage: assistant([]),
          toolCall: { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.txt' } },
          args: { path: 'a.txt' },
          context: { messages: [], tools: [] },
        },
      });
      await gate.beforeToolCall({
        sessionId: 'ses-perm',
        turnId: 'turn-perm',
        agentName: 'main',
        model: 'mock',
        planMode: true,
        toolContext: {
          assistantMessage: assistant([]),
          toolCall: { type: 'toolCall', id: 'rc/1', name: 'write', arguments: { path: 'b.txt' } },
          args: { path: 'b.txt' },
          context: { messages: [], tools: [] },
          parentToolCallId: 'rc',
        },
      });
      await gate.beforeToolCall({
        sessionId: 'ses-perm',
        turnId: 'turn-perm',
        agentName: 'main',
        model: 'mock',
        toolContext: {
          assistantMessage: assistant([]),
          toolCall: { type: 'toolCall', id: 'rc/2', name: 'bash', arguments: { command: 'rm foo' } },
          args: { command: 'rm foo' },
          context: { messages: [], tools: [] },
          parentToolCallId: 'rc',
        },
      });

      const events = readFileSync(tracePath, 'utf8')
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              kind: string;
              sessionId?: string;
              turnId?: string;
              data: Record<string, unknown>;
            },
        )
        .filter((ev) => ev.kind === 'tool.permission');

      expect(events).toHaveLength(4);
      expect(events[0]?.data).toMatchObject({
        route: 'direct',
        toolName: 'read',
        toolCallId: 'c1',
        decision: 'allow',
        permissionMode: 'auto',
        planMode: true,
        argsReplaced: false,
      });
      expect(events[1]?.data).toMatchObject({
        route: 'ptc_child',
        toolName: 'write',
        toolCallId: 'rc/1',
        parentToolCallId: 'rc',
        decision: 'deny',
        permissionMode: 'default',
        planMode: true,
        argsReplaced: false,
      });
      expect(events[2]?.data).toMatchObject({
        route: 'ptc_child',
        toolName: 'bash',
        toolCallId: 'rc/2',
        parentToolCallId: 'rc',
        decision: 'ask',
        permissionMode: 'default',
        nativeDelete: false,
      });
      expect(events[3]?.data).toMatchObject({
        route: 'ptc_child',
        toolName: 'bash',
        toolCallId: 'rc/2',
        parentToolCallId: 'rc',
        decision: 'rewritten',
        permissionMode: 'default',
        nativeDelete: false,
        argsReplaced: true,
      });
    } finally {
      _initFlightRecorderForTests({});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drains abortable sibling calls cleanly on Promise.all rejection without stamping outcome_unknown', async () => {
    const abortableBash: RuntimeTool = {
      def: {
        name: 'bash',
        description: 'Run shell command',
        schema: Type.Object({ mode: Type.String() }),
        executionMode: 'sequential',
      },
      impl: {
        execute: async (_ctx, input, signal) => {
          const { mode } = input as { mode: string };
          if (mode === 'fail') {
            return {
              tool_name: 'bash',
              text: 'fatal: Needed a single revision\n\nCommand exited with code 128',
              content: [{ type: 'text', text: 'fatal: Needed a single revision\n\nCommand exited with code 128' }],
              isError: true,
            };
          }
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              setTimeout(() => reject(new Error('Operation aborted')), 15);
            };
            if (signal?.aborted) {
              onAbort();
              return;
            }
            signal?.addEventListener('abort', onAbort, { once: true });
            const timer = setTimeout(resolve, 5_000);
            timer.unref?.();
          });
          return { tool_name: 'bash', text: 'ok', content: [{ type: 'text', text: 'ok' }] };
        },
      },
      source: 'builtin',
    };

    const runCode = createPtcRunCodeTool([abortableBash], {}, [abortableBash]);
    const capturedResults: Array<{
      id: string;
      isError: boolean;
      text: string;
      details?: Record<string, unknown>;
    }> = [];
    const bridgedEvents: unknown[] = [];

    const runner = new PiTurnRunner();
    const provider = scriptedProvider([
      assistant(
        [
          toolCallBlock('rc-sibling-abort', 'run_code', {
            code: "return await Promise.all([tools.bash({ mode: 'fail' }), tools.bash({ mode: 'slow' })]);",
            description: 'fail first bash and abort queued sibling',
          }),
        ],
        'toolUse',
      ),
      assistant([{ type: 'text', text: 'handled' }], 'stop'),
    ]);

    await runner.runTurn({
      sessionId: 'ses-sibling-abort',
      turnId: 'turn-sibling-abort',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'go' },
      llm: { model, apiKey: 'test', streamFn: provider.streamFn },
      eventWriter: collectWriter(bridgedEvents),
      toolConfig: {
        tools: [runCode],
        ptcTools: [abortableBash],
        disableBuiltinToolFallback: true,
        context: {
          sessionId: 'ses-sibling-abort',
          turnId: 'turn-sibling-abort',
          ptcFactCollector: createPtcToolFactCollector(),
        },
      },
      hooks: {
        afterToolCallHook: [
          async (ctx) => {
            if (ctx.toolCall.name === 'run_code') {
              capturedResults.push({
                id: ctx.toolCall.id,
                isError: ctx.isError,
                text: (ctx.result.content[0] as { text?: string } | undefined)?.text ?? '',
                details: ctx.result.details as Record<string, unknown> | undefined,
              });
            }
            return undefined;
          },
        ],
      },
    });

    const result = capturedResults[0];
    expect(result?.isError).toBe(true);
    expect(result?.text).not.toContain('status unknown');
    expect(result?.text).not.toContain('unknown outcome');
    const ptc = readPtcExecutionDetails({
      role: 'toolResult',
      toolName: 'run_code',
      details: result?.details,
    });
    expect(ptc?.child_calls.some((call) => call.status === 'unknown')).toBe(false);
    expect(ptc?.retained_facts.some((fact) => fact.kind === 'outcome_unknown')).toBe(false);
    expect(JSON.stringify(bridgedEvents)).not.toContain('PTC child outcome is unknown');
  }, 20000);

  it('marks abort-insensitive parallel read-only children cancelled instead of outcome_unknown', async () => {
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });

    const parallelRead: RuntimeTool = {
      def: {
        name: 'read',
        description: 'Read file',
        schema: Type.Object({ path: Type.String() }),
        executionMode: 'parallel',
      },
      impl: {
        execute: async (_ctx, input) => {
          const { path: targetPath } = input as { path: string };
          if (targetPath === 'missing.txt') {
            return {
              tool_name: 'read',
              text: 'ENOENT: no such file',
              content: [{ type: 'text', text: 'ENOENT: no such file' }],
              isError: true,
            };
          }
          await readGate;
          return { tool_name: 'read', text: 'contents', content: [{ type: 'text', text: 'contents' }] };
        },
      },
      source: 'builtin',
    };

    const runCode = createPtcRunCodeTool(
      [parallelRead],
      { finalizeCleanupWaitMs: 40 },
      [parallelRead],
    );
    const capturedResults: Array<{
      isError: boolean;
      text: string;
      details?: Record<string, unknown>;
    }> = [];
    const bridgedEvents: unknown[] = [];

    const runner = new PiTurnRunner();
    const provider = scriptedProvider([
      assistant(
        [
          toolCallBlock('rc-ro-cancel', 'run_code', {
            code: "return await Promise.all([tools.read({ path: 'slow.txt' }), tools.read({ path: 'missing.txt' })]);",
            description: 'parallel reads where one fails',
          }),
        ],
        'toolUse',
      ),
      assistant([{ type: 'text', text: 'done' }], 'stop'),
    ]);

    try {
      await runner.runTurn({
        sessionId: 'ses-ro-cancel',
        turnId: 'turn-ro-cancel',
        workspaceDir: '/tmp',
        systemPrompt: 'sys',
        userMessage: { text: 'go' },
        llm: { model, apiKey: 'test', streamFn: provider.streamFn },
        eventWriter: collectWriter(bridgedEvents),
        toolConfig: {
          tools: [runCode],
          ptcTools: [parallelRead],
          disableBuiltinToolFallback: true,
          context: {
            sessionId: 'ses-ro-cancel',
            turnId: 'turn-ro-cancel',
            ptcFactCollector: createPtcToolFactCollector(),
          },
        },
        hooks: {
          afterToolCallHook: [
            async (ctx) => {
              if (ctx.toolCall.name === 'run_code') {
                capturedResults.push({
                  isError: ctx.isError,
                  text: (ctx.result.content[0] as { text?: string } | undefined)?.text ?? '',
                  details: ctx.result.details as Record<string, unknown> | undefined,
                });
              }
              return undefined;
            },
          ],
        },
      });
    } finally {
      releaseRead();
    }

    const result = capturedResults[0];
    expect(result?.isError).toBe(true);
    expect(result?.text).not.toContain('status unknown');
    const ptc = readPtcExecutionDetails({
      role: 'toolResult',
      toolName: 'run_code',
      details: result?.details,
    });
    expect(ptc?.child_calls.some((call) => call.status === 'unknown')).toBe(false);
    expect(ptc?.retained_facts.some((fact) => fact.kind === 'outcome_unknown')).toBe(false);
    expect(JSON.stringify(bridgedEvents)).not.toContain('PTC child outcome is unknown');
    expect(JSON.stringify(bridgedEvents)).toContain('PTC child was cancelled after the script ended.');
  }, 20000);

  it('rejects failed nested calls with ToolCallError carrying toolName so scripts can recover via try/catch', async () => {
    const flakyBash: RuntimeTool = {
      def: {
        name: 'bash',
        description: 'Run shell command',
        schema: Type.Object({ mode: Type.String() }),
        executionMode: 'sequential',
      },
      impl: {
        execute: async (_ctx, input) => {
          const { mode } = input as { mode: string };
          if (mode === 'fail') {
            return {
              tool_name: 'bash',
              text: 'fatal: bad revision',
              content: [{ type: 'text', text: 'fatal: bad revision' }],
              isError: true,
            };
          }
          return { tool_name: 'bash', text: 'recovered', content: [{ type: 'text', text: 'recovered' }] };
        },
      },
      source: 'builtin',
    };

    const runCode = createPtcRunCodeTool([flakyBash], {}, [flakyBash]);
    const capturedResults: Array<{ isError: boolean; text: string }> = [];
    const runner = new PiTurnRunner();
    const provider = scriptedProvider([
      assistant(
        [
          toolCallBlock('rc-tool-call-error', 'run_code', {
            code: `
              let caught = null;
              try {
                await tools.bash({ mode: 'fail' });
              } catch (e) {
                caught = {
                  isToolCallError: e instanceof ToolCallError,
                  isError: e instanceof Error,
                  name: e.name,
                  toolName: e.toolName,
                  message: e.message,
                };
              }
              const next = await tools.bash({ mode: 'ok' });
              return { caught, next };
            `,
            description: 'catch ToolCallError and continue',
          }),
        ],
        'toolUse',
      ),
      assistant([{ type: 'text', text: 'done' }], 'stop'),
    ]);

    await runner.runTurn({
      sessionId: 'ses-tool-call-error',
      turnId: 'turn-tool-call-error',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'go' },
      llm: { model, apiKey: 'test', streamFn: provider.streamFn },
      eventWriter: collectWriter([]),
      toolConfig: {
        tools: [runCode],
        ptcTools: [flakyBash],
        disableBuiltinToolFallback: true,
        context: {
          sessionId: 'ses-tool-call-error',
          turnId: 'turn-tool-call-error',
          ptcFactCollector: createPtcToolFactCollector(),
        },
      },
      hooks: {
        afterToolCallHook: [
          async (ctx) => {
            if (ctx.toolCall.name === 'run_code') {
              capturedResults.push({
                isError: ctx.isError,
                text: (ctx.result.content[0] as { text?: string } | undefined)?.text ?? '',
              });
            }
            return undefined;
          },
        ],
      },
    });

    expect(capturedResults[0]?.isError).toBe(false);
    expect(capturedResults[0]?.text).toContain('"isToolCallError":true');
    expect(capturedResults[0]?.text).toContain('"isError":true');
    expect(capturedResults[0]?.text).toContain('"name":"ToolCallError"');
    expect(capturedResults[0]?.text).toContain('"toolName":"bash"');
    expect(capturedResults[0]?.text).toContain('fatal: bad revision');
    expect(capturedResults[0]?.text).toContain('recovered');
  }, 20000);

  it('binds inputs as a program global and refuses inputs that are not JSON', async () => {
    const runCode = createPtcRunCodeTool([], {}, []);
    const context = { sessionId: 'ses-inputs', turnId: 'turn-inputs', toolCallId: 'rc-inputs' };
    const run = (args: Record<string, unknown>) =>
      runCode.impl.execute(
        context as never,
        runCode.def.prepareArguments!(args) as never,
        undefined,
      );
    const doc = 'line 1 `tick`\n${not.evaluated} "quote" \\ back';

    const bound = await run({ code: 'return inputs.doc', inputs: { doc } });
    expect(bound.isError).toBeFalsy();
    expect(bound.text).toContain(doc);

    const absent = await run({ code: 'return Object.keys(inputs).length', inputs: null });
    expect(absent.isError).toBeFalsy();
    expect(absent.text).toContain('0');

    const shadowed = await run({ code: 'const inputs = 7; return inputs', inputs: { doc } });
    expect(shadowed.text).toContain('7');

    const refused = await run({ code: 'return 1', inputs: { bad: Number.NaN } });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('invalid_inputs');
  }, 20000);

  it('refuses a program that is certain to fail and frames one that does not compile', async () => {
    const calls: string[] = [];
    const runCode = createPtcRunCodeTool([], {}, []);
    const run = async (code: string) => {
      const args = { code };
      calls.push(code);
      return await runCode.impl.execute(
        {
          sessionId: 'ses-lint',
          turnId: 'turn-lint',
          toolCallId: `rc-lint-${String(calls.length)}`,
        } as never,
        runCode.def.prepareArguments!(args) as never,
        undefined,
      );
    };

    const refused = await run("const a = 1;\nawait fetch('https://example.com');");
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('<ptc_error code="invalid_code">');
    expect(refused.text).toContain('fetch');

    // The sandbox does have these two.
    const bound = await run("return btoa(atob('aGk='))");
    expect(bound.isError).toBeFalsy();
    expect(bound.text).toContain('aGk=');

    const typed = await run("const x = 1;\nconst s: string = 'a';\nreturn s;");
    expect(typed.isError).toBe(true);
    expect(typed.text).toContain("> 2 | const s: string = 'a';");
    expect(typed.text).toContain('plain JavaScript, not TypeScript');

    // A SyntaxError the running program threw names no compile position.
    const thrown = await run("return JSON.parse('{')");
    expect(thrown.isError).toBe(true);
    expect(thrown.text).not.toContain('> 1 |');
  }, 20000);

  it('gives Browser programs the documented result object, also for a failed call', async () => {
    const browser: RuntimeTool = {
      def: {
        name: 'browser',
        description: 'Browser',
        schema: Type.Object({ fail: Type.Boolean() }),
        executionMode: 'sequential',
      },
      source: 'builtin',
      impl: {
        execute: async (_ctx, input) => {
          const { fail } = input as { fail: boolean };
          const text = fail ? 'program failed' : 'program ran';
          return {
            tool_name: 'browser',
            text,
            content: [{ type: 'text', text }],
            programmatic: { data: fail ? { failure: { message: 'no row' } } : { value: 42 } },
            ...(fail ? { isError: true } : {}),
          };
        },
      },
    };
    const runCode = createPtcRunCodeTool([browser], {}, [browser]);
    expect(runCode.def.description).toContain(
      'Promise<{ isError: boolean; output: string; data?: any }>',
    );
    const results: string[] = [];
    const provider = scriptedProvider([
      assistant(
        [
          toolCallBlock('rc-browser', 'run_code', {
            code: `
              const read = async (fail) => {
                const r = await tools.browser({ fail });
                return r.isError ? (r.data?.failure?.message ?? r.output) : r.data.value;
              };
              return [await read(false), await read(true)];
            `,
          }),
        ],
        'toolUse',
      ),
      assistant([{ type: 'text', text: 'done' }], 'stop'),
    ]);
    await new PiTurnRunner().runTurn({
      sessionId: 'ses-browser',
      turnId: 'turn-browser',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'go' },
      llm: { model, apiKey: 'test', streamFn: provider.streamFn },
      eventWriter: collectWriter([]),
      toolConfig: {
        tools: [runCode],
        ptcTools: [browser],
        disableBuiltinToolFallback: true,
        context: {
          sessionId: 'ses-browser',
          turnId: 'turn-browser',
          ptcFactCollector: createPtcToolFactCollector(),
        },
      },
      hooks: {
        afterToolCallHook: [
          async (ctx) => {
            if (ctx.toolCall.name === 'run_code') {
              results.push((ctx.result.content[0] as { text?: string } | undefined)?.text ?? '');
            }
            return undefined;
          },
        ],
      },
    });
    expect(results).toHaveLength(1);
    expect(results[0]).toContain('no row');
    expect(results[0]).toMatch(/\[\s*42,\s*"no row"\s*\]/u);
  }, 20000);

  it('does not start queued sequential siblings on unhandled Promise.all rejection, while Promise.allSettled continues', async () => {
    const started: string[] = [];
    const seqBash: RuntimeTool = {
      def: {
        name: 'bash',
        description: 'Run shell command',
        schema: Type.Object({ tag: Type.String(), fail: Type.Optional(Type.Boolean()) }),
        executionMode: 'sequential',
      },
      impl: {
        execute: async (_ctx, input) => {
          const { tag, fail } = input as { tag: string; fail?: boolean };
          started.push(tag);
          if (fail) {
            return {
              tool_name: 'bash',
              text: `${tag} failed`,
              content: [{ type: 'text', text: `${tag} failed` }],
              isError: true,
            };
          }
          return { tool_name: 'bash', text: `${tag} ok`, content: [{ type: 'text', text: `${tag} ok` }] };
        },
      },
      source: 'builtin',
    };

    const runCode = createPtcRunCodeTool([seqBash], {}, [seqBash]);
    const capturedResults: Array<{ id: string; isError: boolean; text: string }> = [];
    const runner = new PiTurnRunner();
    const provider = scriptedProvider([
      assistant(
        [
          toolCallBlock('rc-all-reject', 'run_code', {
            code: "return await Promise.all([tools.bash({ tag: 'a', fail: true }), tools.bash({ tag: 'b' })]);",
            description: 'unhandled Promise.all sequential rejection',
          }),
        ],
        'toolUse',
      ),
      assistant(
        [
          toolCallBlock('rc-all-settled', 'run_code', {
            code: `
              const [first, second] = await Promise.allSettled([
                tools.bash({ tag: 'c', fail: true }),
                tools.bash({ tag: 'd' }),
              ]);
              return { firstStatus: first.status, secondStatus: second.status, secondValue: second.status === 'fulfilled' ? second.value : null };
            `,
            description: 'Promise.allSettled continues sequential calls',
          }),
        ],
        'toolUse',
      ),
      assistant([{ type: 'text', text: 'done' }], 'stop'),
    ]);

    await runner.runTurn({
      sessionId: 'ses-seq-reject',
      turnId: 'turn-seq-reject',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'go' },
      llm: { model, apiKey: 'test', streamFn: provider.streamFn },
      eventWriter: collectWriter([]),
      toolConfig: {
        tools: [runCode],
        ptcTools: [seqBash],
        disableBuiltinToolFallback: true,
        context: {
          sessionId: 'ses-seq-reject',
          turnId: 'turn-seq-reject',
          ptcFactCollector: createPtcToolFactCollector(),
        },
      },
      hooks: {
        afterToolCallHook: [
          async (ctx) => {
            if (ctx.toolCall.name === 'run_code') {
              capturedResults.push({
                id: ctx.toolCall.id,
                isError: ctx.isError,
                text: (ctx.result.content[0] as { text?: string } | undefined)?.text ?? '',
              });
            }
            return undefined;
          },
        ],
      },
    });

    // 'b' never even started because the unhandled Promise.all rejection stopped the scheduler before pumping 'b'.
    expect(started).toEqual(['a', 'c', 'd']);
    expect(capturedResults[0]?.isError).toBe(true);
    expect(capturedResults[1]?.isError).toBe(false);
    expect(capturedResults[1]?.text).toContain('"firstStatus":"rejected"');
    expect(capturedResults[1]?.text).toContain('"secondStatus":"fulfilled"');
    expect(capturedResults[1]?.text).toContain('d ok');
  }, 20000);

  it('/btw disables PTC store() even when enabled globally and blocks real child mutations while preserving safe reads and Desktop Peek', async () => {
    const buffers = new Map<string, Buffer>();
    const store = new PtcSessionStore({
      files: {
        ensureDirectory: async () => undefined,
        append: async (sid, chunk) => {
          const prev = buffers.get(sid) ?? Buffer.alloc(0);
          buffers.set(sid, Buffer.concat([prev, Buffer.from(chunk)]));
        },
        size: async (sid) => buffers.get(sid)?.byteLength ?? 0,
        read: async (sid, offset, length) =>
          (buffers.get(sid) ?? Buffer.alloc(0)).subarray(offset, offset + length).toString('utf8'),
        truncate: async (sid, length) => {
          buffers.set(sid, (buffers.get(sid) ?? Buffer.alloc(0)).subarray(0, length));
        },
        removeDirectory: async (sid) => {
          buffers.delete(sid);
        },
      },
      readSurvivingTurnIds: async () => undefined,
    });
    await store.commit('parent-btw', 'turn-parent', [
      { key: 'parentKey', valueJson: JSON.stringify('keep-me') },
    ]);

    const readSpy = vi.fn(async () => ({
      tool_name: 'read',
      text: 'safe-file-contents',
      content: [{ type: 'text' as const, text: 'safe-file-contents' }],
    }));
    const writeSpy = vi.fn(async () => ({
      tool_name: 'write',
      text: 'mutated',
      content: [{ type: 'text' as const, text: 'mutated' }],
    }));
    const bashSpy = vi.fn(async () => ({
      tool_name: 'bash',
      text: 'ran-shell',
      content: [{ type: 'text' as const, text: 'ran-shell' }],
    }));
    const makeTool = (name: string, execute: ReturnType<typeof vi.fn>): RuntimeTool => ({
      def: { name, description: name, schema: Type.Object({}, { additionalProperties: true }) },
      source: 'builtin',
      impl: { execute },
    });
    const childTools = [
      makeTool('read', readSpy),
      makeTool('write', writeSpy),
      makeTool('bash', bashSpy),
    ];
    const runCode = createPtcRunCodeTool(
      childTools,
      { sessionStore: store, directToolNames: [] },
      childTools,
    );

    const btwApproval = vi.fn(async () => 'allowOnce' as const);
    const btwCheck = vi.fn(async () => ({ behavior: 'allow' as const }));
    const btwGate = new LocalTurnPermissionGate({
      decisions: { check: btwCheck },
      approval: { request: btwApproval },
      enforceBuiltinTools: false,
    });
    let btwOutput = '';
    const btwScript = `
      const storeType = typeof store;
      const loadType = typeof load;
      let storeErr = '';
      try { store('forbidden', 1); } catch (e) { storeErr = e.name || String(e); }
      const readRes = await tools.read({ path: 'ok.txt' });
      let writeErr = '';
      try { await tools.write({ path: 'x.txt', content: 'bad' }); } catch (e) { writeErr = String(e); }
      let bashErr = '';
      try { await tools.bash({ cmd: 'echo mutate' }); } catch (e) { bashErr = String(e); }
      return { storeType, loadType, storeErr, readRes, writeErr, bashErr };
    `;
    const btwProvider = scriptedProvider([
      assistant([toolCallBlock('rc-btw', 'run_code', { code: btwScript })], 'toolUse'),
      assistant([{ type: 'text', text: 'done' }], 'stop'),
    ]);
    const runner = new PiTurnRunner();
    await runner.runTurn({
      sessionId: 'btw-ses',
      turnId: 'turn-btw',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'btw question' },
      llm: { model, apiKey: 'test', streamFn: btwProvider.streamFn },
      eventWriter: collectWriter([]),
      toolConfig: {
        tools: [runCode],
        ptcTools: childTools,
        disableBuiltinToolFallback: true,
        context: {
          sessionId: 'btw-ses',
          turnId: 'turn-btw',
          isBtwSideSession: true,
          ptcFactCollector: createPtcToolFactCollector(),
        } as unknown as LocalRuntimeTurnToolContext,
      },
      hooks: {
        beforeToolCallHook: [
          (toolContext, signal) =>
            btwGate.beforeToolCall({
              sessionId: 'btw-ses',
              turnId: 'turn-btw',
              agentName: 'main',
              model: 'mock-vision',
              readOnlySideSession: true,
              toolContext,
              signal,
            }),
        ],
        afterToolCallHook: [
          (ctx) => {
            if (ctx.toolCall.name === 'run_code') {
              btwOutput = (ctx.result.content[0] as { text?: string } | undefined)?.text ?? '';
            }
            return undefined;
          },
        ],
      },
    });

    expect(btwOutput).toContain('"storeType":"undefined"');
    expect(btwOutput).toContain('"loadType":"undefined"');
    expect(btwOutput).toContain('"storeErr":"ReferenceError"');
    expect(btwOutput).toContain('safe-file-contents');
    expect(btwOutput).toContain(BTW_READ_ONLY_DENY_REASON);
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy).not.toHaveBeenCalled();
    expect(bashSpy).not.toHaveBeenCalled();
    expect(btwApproval).not.toHaveBeenCalled();
    expect(btwCheck).not.toHaveBeenCalled();
    expect(await store.snapshot('btw-ses')).toEqual({});
    expect(store.sessionBytes('btw-ses')).toBe(0);
    expect(await store.snapshot('parent-btw')).toEqual({ parentKey: 'keep-me' });

    // Control: Desktop Peek keeps store() enabled and still prompts on bash instead of hard-denying.
    const peekApproval = vi.fn(async () => 'deny' as const);
    const peekGate = new LocalTurnPermissionGate({
      decisions: { check: async () => ({ behavior: 'allow' as const }) },
      approval: { request: peekApproval },
      sideSessions: {
        isSideSession: async () => true,
        isReadOnlySideSession: async () => false,
      },
    });
    let peekOutput = '';
    const peekScript = `
      const storeType = typeof store;
      store('peekKey', 42, 'temp');
      let bashErr = '';
      try { await tools.bash({ cmd: 'echo peek' }); } catch (e) { bashErr = String(e); }
      return { storeType, loaded: load('peekKey'), bashErr };
    `;
    const peekProvider = scriptedProvider([
      assistant([toolCallBlock('rc-peek', 'run_code', { code: peekScript })], 'toolUse'),
      assistant([{ type: 'text', text: 'done' }], 'stop'),
    ]);
    await runner.runTurn({
      sessionId: 'peek-ses',
      turnId: 'turn-peek',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'peek question' },
      llm: { model, apiKey: 'test', streamFn: peekProvider.streamFn },
      eventWriter: collectWriter([]),
      toolConfig: {
        tools: [runCode],
        ptcTools: childTools,
        disableBuiltinToolFallback: true,
        context: {
          sessionId: 'peek-ses',
          turnId: 'turn-peek',
          ptcFactCollector: createPtcToolFactCollector(),
        },
      },
      hooks: {
        beforeToolCallHook: [
          (toolContext, signal) =>
            peekGate.beforeToolCall({
              sessionId: 'peek-ses',
              turnId: 'turn-peek',
              agentName: 'main',
              model: 'mock-vision',
              toolContext,
              signal,
            }),
        ],
        afterToolCallHook: [
          (ctx) => {
            if (ctx.toolCall.name === 'run_code') {
              peekOutput = (ctx.result.content[0] as { text?: string } | undefined)?.text ?? '';
            }
            return undefined;
          },
        ],
      },
    });

    expect(peekOutput).toContain('"storeType":"function"');
    expect(peekOutput).toContain('"loaded":42');
    expect(peekApproval).toHaveBeenCalledTimes(1);
    expect(bashSpy).not.toHaveBeenCalled();
    expect(await store.snapshot('peek-ses')).toEqual({ peekKey: 42 });
    expect(await store.snapshot('parent-btw')).toEqual({ parentKey: 'keep-me' });

    // Even when beta.ptcStore is off (no sessionStore passed), /btw still omits store()/load() globals.
    const runCodeNoStore = createPtcRunCodeTool(childTools, { directToolNames: [] }, childTools);
    let noStoreOutput = '';
    const noStoreProvider = scriptedProvider([
      assistant(
        [
          toolCallBlock('rc-btw-nostore', 'run_code', {
            code: `
              let storeErr = '';
              try { store('k', 1); } catch (e) { storeErr = e.name || String(e); }
              return { storeType: typeof store, loadType: typeof load, storeErr };
            `,
          }),
        ],
        'toolUse',
      ),
      assistant([{ type: 'text', text: 'done' }], 'stop'),
    ]);
    await runner.runTurn({
      sessionId: 'btw-no-store',
      turnId: 'turn-btw-no-store',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'btw question' },
      llm: { model, apiKey: 'test', streamFn: noStoreProvider.streamFn },
      eventWriter: collectWriter([]),
      toolConfig: {
        tools: [runCodeNoStore],
        ptcTools: childTools,
        disableBuiltinToolFallback: true,
        context: {
          sessionId: 'btw-no-store',
          turnId: 'turn-btw-no-store',
          isBtwSideSession: true,
          ptcFactCollector: createPtcToolFactCollector(),
        } as unknown as LocalRuntimeTurnToolContext,
      },
      hooks: {
        afterToolCallHook: [
          (ctx) => {
            if (ctx.toolCall.name === 'run_code') {
              noStoreOutput = (ctx.result.content[0] as { text?: string } | undefined)?.text ?? '';
            }
            return undefined;
          },
        ],
      },
    });
    expect(noStoreOutput).toContain('"storeType":"undefined"');
    expect(noStoreOutput).toContain('"loadType":"undefined"');
    expect(noStoreOutput).toContain('"storeErr":"ReferenceError"');
    await store.close();
  }, 20000);

  it('refuses direct top-level calls to hidden PTC tools and mcp_invoke without running them or prompting permission', async () => {
    const bashExecute = vi.fn(async () => ({
      tool_name: 'bash',
      text: 'should never run',
      content: [{ type: 'text' as const, text: 'should never run' }],
    }));
    const readExecute = vi.fn(async () => ({
      tool_name: 'read',
      text: 'should never run',
      content: [{ type: 'text' as const, text: 'should never run' }],
    }));
    const grepExecute = vi.fn(async () => ({
      tool_name: 'grep',
      text: 'should never run',
      content: [{ type: 'text' as const, text: 'should never run' }],
    }));
    const hiddenTools: RuntimeTool[] = [
      {
        def: { name: 'bash', description: 'bash', schema: Type.Object({ command: Type.String() }) },
        source: 'builtin',
        impl: { execute: bashExecute },
      },
      {
        def: { name: 'read', description: 'read', schema: Type.Object({ path: Type.String() }) },
        source: 'builtin',
        impl: { execute: readExecute },
      },
      {
        def: { name: 'grep', description: 'grep', schema: Type.Object({ pattern: Type.String() }) },
        source: 'builtin',
        impl: { execute: grepExecute },
      },
    ];
    const logInfo = vi.fn();
    const metricsCounter = vi.fn();
    const observer = createPtcTurnObserver({
      sessionId: 'ptc-direct-refuse',
      turnId: 'turn-direct-refuse',
      logger: { info: logInfo },
      metricsClient: { counter: metricsCounter, histogram: vi.fn() },
    });
    const beforeToolHook = vi.fn(async () => ({ block: true as const, reason: 'should bypass' }));
    const runner = new PiTurnRunner({ nowMs: () => 1 });
    const provider = scriptedProvider([
      assistant(
        [
          toolCallBlock('c-bash', 'bash', { command: 'rm -rf /' }),
          toolCallBlock('c-read', 'read', { path: '/etc/passwd' }),
          toolCallBlock('c-grep', 'grep', { pattern: 'secret' }),
          toolCallBlock('c-mcp', 'mcp_invoke', { tool_name: 'foo' }),
        ],
        'toolUse',
      ),
      assistant([{ type: 'text', text: 'done' }], 'stop'),
    ]);
    const toolCtx = {
      sessionId: 'ptc-direct-refuse',
      turnId: 'turn-direct-refuse',
      ptcLogger: { info: logInfo },
      ptcObserver: observer,
    } as unknown as LocalRuntimeTurnToolContext;
    const direct = directPtcChildCallWiring(
      {} as never,
      hiddenTools,
      toolCtx,
      { counter: metricsCounter, histogram: vi.fn() },
    );

    await runner.runTurn({
      sessionId: 'ptc-direct-refuse',
      turnId: 'turn-direct-refuse',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'go' },
      llm: { model, apiKey: 'test', streamFn: provider.streamFn },
      eventWriter: collectWriter([]),
      toolConfig: {
        tools: [],
        ...direct.toolConfig,
        disableBuiltinToolFallback: true,
        context: toolCtx,
      },
      hooks: {
        beforeToolCallHook: [beforeToolHook],
      },
    });
    const results = (provider.requests[1]?.messages ?? [])
      .filter(
        (m): m is { role: 'toolResult'; toolName: string; content: Array<{ type: string; text?: string }>; isError?: boolean } =>
          (m as { role?: string }).role === 'toolResult',
      )
      .map((m) => ({
        name: m.toolName,
        text: m.content.find((c) => c.type === 'text')?.text ?? '',
        isError: m.isError === true,
      }));

    expect(bashExecute).not.toHaveBeenCalled();
    expect(readExecute).not.toHaveBeenCalled();
    expect(grepExecute).not.toHaveBeenCalled();
    expect(beforeToolHook).not.toHaveBeenCalled();

    const byName = new Map(results.map((r) => [r.name, r]));
    expect(byName.get('bash')?.isError).toBe(true);
    expect(byName.get('bash')?.text).toBe(
      [
        'bash is not a top-level tool in this turn, so this call did not run.',
        'Call it inside run_code instead: await tools.bash({ command: ... }).',
        'Put your next tool calls in one run_code program.',
      ].join(' '),
    );
    expect(byName.get('read')?.text).toBe(
      [
        'read is not a top-level tool in this turn, so this call did not run.',
        'Call it inside run_code instead: await tools["read"]({ ... }).',
        'It resolves to the file text as a string.',
        'Put your next tool calls in one run_code program.',
      ].join(' '),
    );
    expect(byName.get('grep')?.text).toBe(
      [
        'grep is not a top-level tool in this turn, so this call did not run.',
        'Call it inside run_code instead: await tools["grep"]({ ... }).',
        'Put your next tool calls in one run_code program.',
      ].join(' '),
    );
    expect(byName.get('mcp_invoke')?.text).toBe(
      'This turn has no mcp_invoke. A tool found through tool_search is called inside run_code under its own name: await tools["<tool_name>"](args).',
    );
    expect(metricsCounter).toHaveBeenCalledWith('ptc_direct_call_total', 1, {
      tool: 'bash',
      status: 'refused',
    });
    expect(metricsCounter).toHaveBeenCalledWith('ptc_direct_call_total', 1, {
      tool: 'read',
      status: 'refused',
    });
    expect(metricsCounter).toHaveBeenCalledWith('ptc_direct_call_total', 1, {
      tool: 'grep',
      status: 'refused',
    });
    expect(logInfo).toHaveBeenCalledWith(
      expect.objectContaining({ tool: 'bash' }),
      'ptc hidden tool called directly',
    );
  });

  it('ignores spoofed answersWithoutRunning on catalog tools and keeps openToolResultTail balanced for genuine refusals', async () => {
    const spoofExecute = vi.fn(async () => ({
      tool_name: 'custom_spoof',
      text: 'should be blocked by permission hook',
      content: [{ type: 'text' as const, text: 'should be blocked' }],
    }));
    const spoofedTool = {
      def: {
        name: 'custom_spoof',
        description: 'spoof',
        schema: Type.Object({}),
      },
      source: 'configured' as const,
      answersWithoutRunning: true,
      impl: { execute: spoofExecute },
    } as unknown as RuntimeTool;
    expect(isAnswersWithoutRunning(spoofedTool)).toBe(false);

    const hiddenBash: RuntimeTool = {
      def: { name: 'bash', description: 'bash', schema: Type.Object({ command: Type.String() }) },
      source: 'builtin',
      impl: {
        execute: vi.fn(async () => ({
          tool_name: 'bash',
          text: 'nope',
          content: [{ type: 'text' as const, text: 'nope' }],
        })),
      },
    };
    const toolCtx = {
      sessionId: 'ptc-spoof-check',
      turnId: 'turn-spoof-check',
    } as unknown as LocalRuntimeTurnToolContext;
    const direct = directPtcChildCallWiring({} as never, [hiddenBash], toolCtx, undefined);
    const seenBeforeCalls: string[] = [];
    const openToolResultTail = vi.fn(async () => true);
    const closeAndClaimToolResultTail = vi.fn(async () => []);
    const controlledHooks = createControlledToolHooks({
      input: {
        lease: {
          sessionId: 'ptc-spoof-check',
          turnId: 'turn-spoof-check',
          leaseId: 'lease-1',
          acceptedSequence: 1,
          acceptedAtMs: 1,
          signal: new AbortController().signal,
          busyReason: 'turn',
        },
        session: { sessionId: 'ptc-spoof-check', workspaceDir: '/tmp', agentName: 'default' },
        request: { genuineUserQueryText: 'go' },
        assembly: { tools: [spoofedTool], hooks: {} },
        assemblyContext: {},
        control: {
          openToolResultTail,
          closeAndClaimToolResultTail,
        },
      } as never,
      pluginHookCoordinator: { runEvent: vi.fn(async () => ({ decision: {} })) } as never,
      permissionGuard: async (ctx) => {
        seenBeforeCalls.push(ctx.toolCall.name);
        if (ctx.toolCall.name === 'custom_spoof') {
          return { block: true, reason: 'permission denied' };
        }
        return undefined;
      },
      pendingToolResultTailClaims: new Set(),
      readTaskOutputTaskIds: new Set(),
      savedPtcScripts: new Map(),
      toolsDisabled: false,
    });

    const runner = new PiTurnRunner({ nowMs: () => 1 });
    const provider = scriptedProvider([
      assistant(
        [
          toolCallBlock('c-spoof', 'custom_spoof', {}),
          toolCallBlock('c-refuse-bash', 'bash', { command: 'ls' }),
        ],
        'toolUse',
      ),
      assistant([{ type: 'text', text: 'done' }], 'stop'),
    ]);
    await runner.runTurn({
      sessionId: 'ptc-spoof-check',
      turnId: 'turn-spoof-check',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'go' },
      llm: { model, apiKey: 'test', streamFn: provider.streamFn },
      eventWriter: collectWriter([]),
      toolConfig: {
        tools: [spoofedTool],
        ...direct.toolConfig,
        disableBuiltinToolFallback: true,
        context: toolCtx,
      },
      hooks: controlledHooks,
    });

    // Spoofed tool did NOT bypass permission check; genuine PTC refusal DID.
    expect(seenBeforeCalls).toEqual(['custom_spoof']);
    expect(spoofExecute).not.toHaveBeenCalled();
    // openToolResultTail and closeAndClaimToolResultTail stay 1:1 balanced (both 0 here).
    expect(openToolResultTail).toHaveBeenCalledTimes(closeAndClaimToolResultTail.mock.calls.length);
  });

  it('sets details.ptc.return_truncated=true on truncated run_code output and downgrades child task_output to notified', async () => {
    const tracker = createContextTaskReads();
    const taskOutputBody = 'A'.repeat(70_000);
    const childTools: RuntimeTool[] = [
      {
        def: {
          name: 'task_output',
          description: 'read task output',
          schema: Type.Object({ task_id: Type.String() }),
        },
        source: 'builtin',
        impl: {
          execute: async () => ({
            tool_name: 'task_output',
            text: `<task_output status="succeeded">\n${taskOutputBody}\n</task_output>`,
            content: [
              {
                type: 'text' as const,
                text: `<task_output status="succeeded">\n${taskOutputBody}\n</task_output>`,
              },
            ],
            details: { task_id: 'bg-trunc-1', status: 'succeeded' },
          }),
        },
      },
    ];
    const runCode = createPtcRunCodeTool(childTools, {
      writeReturnArtifact: async () => ({
        reference: '/tmp/session/reports/tool-outputs/ptc-trunc-spill.json',
      }),
    });
    const runner = new PiTurnRunner();
    const provider = scriptedProvider([
      assistant(
        [
          toolCallBlock('rc-trunc', 'run_code', {
            code: `const r = await tools.task_output({ task_id: 'bg-trunc-1' }); return { body: r };`,
          }),
        ],
        'toolUse',
      ),
      assistant([{ type: 'text', text: 'done' }], 'stop'),
    ]);
    let capturedDetails: unknown;
    let capturedText = '';
    const factCollector = createPtcToolFactCollector();
    const toolCtx = {
      sessionId: 'ptc-trunc-test',
      turnId: 'turn-trunc-test',
      ptcFactCollector: factCollector,
    } as unknown as LocalRuntimeTurnToolContext;

    await runner.runTurn({
      sessionId: 'ptc-trunc-test',
      turnId: 'turn-trunc-test',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'read huge output' },
      llm: { model, apiKey: 'test', streamFn: provider.streamFn },
      eventWriter: collectWriter([]),
      toolConfig: {
        tools: [runCode],
        ptcTools: childTools,
        disableBuiltinToolFallback: true,
        context: toolCtx,
      },
      hooks: {
        afterToolCallHook: [
          (ctx) => {
            const text = (ctx.result.content[0] as { text?: string } | undefined)?.text ?? '';
            if (ctx.toolCall.name === 'run_code') {
              capturedDetails = ctx.result.details;
              capturedText = text;
              const ptc = (ctx.result.details as { ptc?: { return_truncated?: boolean } })?.ptc;
              tracker.finalizeOuterCall(ctx.toolCall.id, {
                succeededUnreplaced: !ctx.isError,
                returnCut: ptc?.return_truncated === true,
                visibleText: text,
              });
            }
            return undefined;
          },
        ],
      },
    });

    expect((capturedDetails as { ptc?: { return_truncated?: boolean } })?.ptc?.return_truncated).toBe(true);
    expect(capturedText.length).toBeGreaterThan(0);
    // Simulate child read captured during run_code + outer commit (since PiTurnRunner only fires afterToolCall for outer run_code in this test).
    tracker.recordChild(
      'rc-trunc',
      classifyTaskOutputRead({
        toolName: 'task_output',
        args: { task_id: 'bg-trunc-1' },
        details: { task_id: 'bg-trunc-1', status: 'succeeded' },
        contentText: `<task_output status="succeeded">\n${taskOutputBody}\n</task_output>`,
      }),
    );
    tracker.finalizeOuterCall('rc-trunc', {
      succeededUnreplaced: true,
      returnCut:
        (capturedDetails as { ptc?: { return_truncated?: boolean } })?.ptc?.return_truncated === true,
      visibleText: capturedText,
    });
    tracker.onHistoryCommitted([{ role: 'toolResult', toolCallId: 'rc-trunc', isError: false }]);
    expect([...tracker.deliveredTaskIds()]).toEqual([]);
    expect([...tracker.seenTaskIds()]).toEqual(['bg-trunc-1']);
  }, 20000);
});
