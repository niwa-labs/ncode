import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai/compat';
import { filterLocalTurnCapabilityInventory } from '@mavis/harness';
import { describe, expect, it, vi } from 'vitest';

import { createSessionAuxiliaryUsageRegistry } from '../../session-system/usage/auxiliary-usage.js';
import {
  recordAssistantUsageToAuxLedger,
  runIsolatedAuxTextCall,
} from '../aux-llm.js';
import { createSessionContextStrategyRegistry } from '../context-structurer/session-strategy.js';
import {
  CONTEXT_STUB_HEAD_MAX_BYTES,
  CONTEXT_STUB_JSON_MAX_BYTES,
  CONTEXT_STUB_TAIL_MAX_BYTES,
  ContextStubStore,
  DEFAULT_TOOL_OUTPUT_FILTER_EFFORT,
  DEFAULT_TOOL_OUTPUT_FILTER_MIN_BYTES,
  DEFAULT_TOOL_OUTPUT_FILTER_MODEL,
  DEFAULT_TOOL_OUTPUT_STUB_MIN_BYTES,
  EXPAND_EVIDENCE_MAX_BYTES,
  EXPAND_EVIDENCE_TOOL_NAME,
  INPUT_FILTER_ASSISTANT_INTENT_MAX_BYTES,
  INPUT_FILTER_DISTILLED_MAX_BYTES,
  INPUT_FILTER_RAW_OUTPUT_MAX_BYTES,
  INPUT_FILTER_REASON,
  INPUT_FILTER_STAGE_FOCUS_MAX_BYTES,
  INPUT_FILTER_TOOL_CALL_MAX_BYTES,
  INPUT_FILTER_USER_TASK_MAX_BYTES,
  ToolAdmissionController,
  analyzeBashCommand,
  appendExpandEvidenceToolIfEnabled,
  buildInputFilterPacket,
  classifyToolOutput,
  computeBlobThresholdBytes,
  computeEffectiveThreshold,
  createExpandEvidenceTool,
  createToolOutputAdmissionExtension,
  expandContextStubRecord,
  extractRecentAssistantIntent,
  formatFilteredInputAdmission,
  formatImmutableContextStub,
  formatNumberedRawToolOutput,
  formatStructurerStageFocus,
  getFamilyBudget,
  isStructuralBlob,
  measureToolOutput,
  resolveToolOutputAdmissionConfig,
  shouldRegisterExpandEvidenceTool,
  type ToolOutputFilterUsageEvent,
} from './index.js';

function makeUserMessage(text: string): AgentMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    timestamp: Date.now(),
    genuineUserQueryText: text,
  } as AgentMessage;
}

function makeAssistantMessage(input: {
  readonly text?: string;
  readonly thinking?: string;
  readonly stopReason?: AssistantMessage['stopReason'];
  readonly usage?: Partial<AssistantMessage['usage']>;
}): AssistantMessage {
  const content: AssistantMessage['content'] = [];
  if (input.thinking !== undefined) {
    content.push({ type: 'thinking', thinking: input.thinking });
  }
  if (input.text !== undefined) {
    content.push({ type: 'text', text: input.text });
  }
  return {
    role: 'assistant',
    content,
    api: 'anthropic-messages',
    provider: 'minimax',
    model: 'DeepSeek-Flash',
    stopReason: input.stopReason ?? 'stop',
    timestamp: Date.now(),
    usage: {
      input: input.usage?.input ?? 1_200,
      output: input.usage?.output ?? 180,
      cacheRead: input.usage?.cacheRead ?? 100,
      cacheWrite: input.usage?.cacheWrite ?? 50,
      totalTokens: input.usage?.totalTokens ?? 1_530,
      cost: input.usage?.cost ?? {
        input: 0.0005,
        output: 0.0004,
        cacheRead: 0.00002,
        cacheWrite: 0.00003,
        total: 0.00095,
      },
    },
  };
}

function makeNumberedPayload(lineCount: number, prefix = 'payload-line'): string {
  const lines: string[] = [];
  for (let i = 1; i <= lineCount; i += 1) {
    lines.push(`${prefix}-${String(i).padStart(4, '0')}: ${'x'.repeat(60)}`);
  }
  return lines.join('\n');
}

function makeLargeLog(lineCount: number, targetLineNo = 140): string {
  const lines: string[] = [];
  for (let i = 1; i <= lineCount; i += 1) {
    if (i === targetLineNo) {
      lines.push('ERROR: wal_checksum_mismatch at page=42 expected=0x9f1a actual=0x0000');
    } else if (i === targetLineNo + 1) {
      lines.push('  at recoverWal (src/storage/wal.ts:418:11)');
    } else {
      lines.push(`log-entry-${String(i).padStart(5, '0')}: passing check payload ${'a'.repeat(55)}`);
    }
  }
  return lines.join('\n');
}

describe('Unified Tool-Output Admission (raw | stub | filter) & ContextStubStore', () => {
  it('resolves unified config with session -> env -> mode-default precedence and strategy registry persistence', () => {
    expect(resolveToolOutputAdmissionConfig(undefined, {})).toEqual({
      mode: 'raw',
      minBytes: DEFAULT_TOOL_OUTPUT_STUB_MIN_BYTES,
      filterModel: DEFAULT_TOOL_OUTPUT_FILTER_MODEL,
      filterEffort: DEFAULT_TOOL_OUTPUT_FILTER_EFFORT,
    });
    expect(shouldRegisterExpandEvidenceTool(undefined, {})).toBe(false);

    // Mode-specific minBytes defaults: 6_144 for stub, 12_288 for filter.
    expect(resolveToolOutputAdmissionConfig({ toolOutputMode: 'stub' }, {})).toMatchObject({
      mode: 'stub',
      minBytes: 6_144,
    });
    expect(resolveToolOutputAdmissionConfig({ toolOutputMode: 'filter' }, {})).toMatchObject({
      mode: 'filter',
      minBytes: 12_288,
      filterModel: DEFAULT_TOOL_OUTPUT_FILTER_MODEL,
      filterEffort: 'low',
    });
    expect(shouldRegisterExpandEvidenceTool({ toolOutputMode: 'stub' }, {})).toBe(true);
    expect(shouldRegisterExpandEvidenceTool({ toolOutputMode: 'filter' }, {})).toBe(true);
    expect(
      shouldRegisterExpandEvidenceTool(
        { toolOutputMode: 'raw' },
        { NCODE_TOOL_OUTPUT_MODE: 'filter' },
      ),
    ).toBe(false);

    // Env overrides when session override is absent.
    expect(
      resolveToolOutputAdmissionConfig(undefined, {
        NCODE_TOOL_OUTPUT_MODE: 'filter',
        NCODE_TOOL_OUTPUT_MIN_BYTES: '16384',
        NCODE_TOOL_OUTPUT_FILTER_MODEL: 'openai/gpt-5-mini',
        NCODE_TOOL_OUTPUT_FILTER_EFFORT: 'medium',
      }),
    ).toEqual({
      mode: 'filter',
      minBytes: 16_384,
      filterModel: 'openai/gpt-5-mini',
      filterEffort: 'medium',
    });

    // Session strategy overrides env vars; invalid effort degrades cleanly to default 'low'.
    expect(
      resolveToolOutputAdmissionConfig(
        {
          toolOutputMode: 'filter',
          toolOutputMinBytes: 8_192,
          toolOutputFilterModel: 'minimax/DeepSeek-Flash',
          toolOutputFilterEffort: 'invalid_effort',
        },
        {
          NCODE_TOOL_OUTPUT_MODE: 'stub',
          NCODE_TOOL_OUTPUT_MIN_BYTES: '32768',
          NCODE_TOOL_OUTPUT_FILTER_MODEL: 'openai/gpt-5-mini',
          NCODE_TOOL_OUTPUT_FILTER_EFFORT: 'high',
        },
      ),
    ).toEqual({
      mode: 'filter',
      minBytes: 8_192,
      filterModel: 'minimax/DeepSeek-Flash',
      filterEffort: 'low',
    });

    // Strategy registry normalizes and persists unified toolOutput* fields.
    const registry = createSessionContextStrategyRegistry();
    const saved = registry.set('sess-toa-1', {
      toolOutputMode: 'filter',
      toolOutputMinBytes: 24_576,
      toolOutputFilterModel: 'minimax/DeepSeek-Flash',
      toolOutputFilterEffort: 'minimal',
    });
    expect(saved).toEqual({
      toolOutputMode: 'filter',
      toolOutputMinBytes: 24_576,
      toolOutputFilterModel: 'minimax/DeepSeek-Flash',
      toolOutputFilterEffort: 'minimal',
    });

    // appendExpandEvidenceToolIfEnabled registers expand_evidence at most once.
    const store = new ContextStubStore();
    expect(appendExpandEvidenceToolIfEnabled([], store, { toolOutputMode: 'raw' }, {})).toEqual([]);
    const once = appendExpandEvidenceToolIfEnabled([], store, { toolOutputMode: 'stub' }, {});
    expect(once.filter((t) => t.def.name === EXPAND_EVIDENCE_TOOL_NAME)).toHaveLength(1);
    const twice = appendExpandEvidenceToolIfEnabled(once, store, { toolOutputMode: 'filter' }, {});
    expect(twice.filter((t) => t.def.name === EXPAND_EVIDENCE_TOOL_NAME)).toHaveLength(1);
  });

  it('persists verbatim payloads immutably in CAS, reloads across restarts, and inherits handles for warm-cache forks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ncode-context-stubs-'));
    try {
      const store1 = new ContextStubStore({ stateDir: dir });
      const text = makeNumberedPayload(150);
      const rec1 = store1.store('sess-parent', {
        toolName: 'bash',
        toolCallId: 'tc-1',
        text,
      });
      expect(rec1.handle).toBe('S1');
      expect(rec1.totalLines).toBe(150);
      expect(rec1.bytes).toBe(Buffer.byteLength(text, 'utf8'));
      expect(rec1.sha256Prefix).toBe(rec1.sha256.slice(0, 12));

      // CAS dedup: identical (toolName, sha256) reuses exact immutable handle S1.
      const rec1Dup = store1.store('sess-parent', {
        toolName: 'bash',
        toolCallId: 'tc-2',
        text,
      });
      expect(rec1Dup.handle).toBe('S1');

      const rec2 = store1.store('sess-parent', {
        toolName: 'read',
        toolCallId: 'tc-3',
        text: `${text}\nextra-line`,
      });
      expect(rec2.handle).toBe('S2');

      // Warm-cache fork inheritance: child gets exact parent S1 & S2 handles without duplicating blobs,
      // and new child stubs start at S3 without colliding with parent handles!
      store1.inherit('sess-child', 'sess-parent');
      expect(store1.listHandles('sess-child')).toEqual(['S1', 'S2']);
      expect(store1.get('sess-child', 'S1')?.text).toBe(text);
      expect(store1.get('sess-child', 'S2')?.totalLines).toBe(151);

      const recChild3 = store1.store('sess-child', {
        toolName: 'bash',
        toolCallId: 'tc-child-1',
        text: 'child-only output',
      });
      expect(recChild3.handle).toBe('S3');
      // Parent stays isolated from child additions.
      expect(store1.listHandles('sess-parent')).toEqual(['S1', 'S2']);

      // Fresh store instance reloads BOTH parent and inherited child handles from disk CAS.
      const store2 = new ContextStubStore({ stateDir: dir });
      expect(store2.listHandles('sess-parent')).toEqual(['S1', 'S2']);
      expect(store2.get('sess-parent', 's1')?.text).toBe(text);
      expect(store2.listHandles('sess-child')).toEqual(['S1', 'S2', 'S3']);
      expect(store2.get('sess-child', 'S1')?.text).toBe(text);
      expect(store2.get('sess-child', 'S3')?.text).toBe('child-only output');

      // Clearing child session leaves parent handles and shared blobs intact!
      store2.clearSession('sess-child');
      expect(store2.get('sess-child', 'S1')).toBeUndefined();
      expect(store2.get('sess-parent', 'S1')?.text).toBe(text);

      store2.clearSession('sess-parent');
      expect(store2.get('sess-parent', 'S1')).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('in stub mode: admits immutable stub above minBytes, skips below minBytes/PTC/expand_evidence, preserves media, and stays deterministic', async () => {
    const store = new ContextStubStore();
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const ext = createToolOutputAdmissionExtension({
      store,
      getSessionStrategyOverride: (sessionId) =>
        sessionId === 's-on' ? { toolOutputMode: 'stub', toolOutputMinBytes: 6_144 } : undefined,
      env: {},
    });
    expect(ext.id).toBe('tool-output-admission');
    ext.init({
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        handlers.set(event, fn);
      },
    } as never);
    // Append-only guarantee: never hooks before_llm_call history rewrites.
    expect(handlers.has('before_llm_call')).toBe(false);
    const afterTool = handlers.get('after_tool_call')!;

    const bigPayload = makeNumberedPayload(180);
    expect(Buffer.byteLength(bigPayload, 'utf8')).toBeGreaterThan(6_144);

    // 1. Disabled (raw) session -> instant no-op.
    expect(
      await afterTool(
        {
          toolCall: { id: 'tc-off', name: 'bash' },
          args: { command: 'cat big.log' },
          result: { content: [{ type: 'text', text: bigPayload }] },
          isError: false,
        },
        undefined,
        { sessionId: 's-off', turnId: 't1', workspaceDir: '/repo' },
      ),
    ).toBeUndefined();

    // 2. Below threshold -> bypass.
    expect(
      await afterTool(
        {
          toolCall: { id: 'tc-small', name: 'read' },
          args: { file_path: 'small.ts' },
          result: { content: [{ type: 'text', text: 'short output' }] },
          isError: false,
        },
        undefined,
        { sessionId: 's-on', turnId: 't1', workspaceDir: '/repo' },
      ),
    ).toBeUndefined();

    // 3. expand_evidence itself -> bypass (never re-stubbed).
    expect(
      await afterTool(
        {
          toolCall: { id: 'tc-expand', name: EXPAND_EVIDENCE_TOOL_NAME },
          args: { handle: 'S1', offset: 1, limit: 150 },
          result: { content: [{ type: 'text', text: bigPayload }] },
          isError: false,
        },
        undefined,
        { sessionId: 's-on', turnId: 't1', workspaceDir: '/repo' },
      ),
    ).toBeUndefined();

    // 4. PTC child call -> bypass.
    expect(
      await afterTool(
        {
          parentToolCallId: 'ptc-outer-1',
          toolCall: { id: 'tc-child', name: 'bash' },
          args: { command: 'cat big.log' },
          result: { content: [{ type: 'text', text: bigPayload }] },
          isError: false,
        },
        undefined,
        { sessionId: 's-on', turnId: 't1', workspaceDir: '/repo' },
      ),
    ).toBeUndefined();
    expect(store.listHandles('s-on')).toEqual([]);

    // 5. Above threshold with multimodal block -> admits immutable stub and preserves image block.
    const imageBlock = { type: 'image', data: 'abc', mimeType: 'image/png' };
    const patch = (await afterTool(
      {
        toolCall: { id: 'tc-big', name: 'bash' },
        args: { command: 'pytest -vv' },
        result: {
          content: [{ type: 'text', text: bigPayload }, imageBlock],
          details: { exitCode: 1 },
        },
        isError: true,
      },
      undefined,
      { sessionId: 's-on', turnId: 't1', workspaceDir: '/repo' },
    )) as {
      content: readonly { type: string; text?: string }[];
      details: Record<string, unknown>;
    };

    expect(patch.content).toHaveLength(2);
    expect(patch.content[1]).toEqual(imageBlock);
    const stubText = patch.content[0]!.text!;
    const rec = store.get('s-on', 'S1')!;
    expect(rec.text).toBe(bigPayload);
    expect(stubText).toContain(
      `[context-stub handle=S1 tool=bash bytes=${rec.bytes} lines=180 sha256=${rec.sha256Prefix} isError=true]`,
    );
    expect(stubText).toContain('--- head (L1-L');
    expect(stubText).toContain('--- tail (L');
    expect(stubText).toContain('Suggested chunks');
    expect(stubText).toContain('expand_evidence(handle="S1"');
    expect(Buffer.byteLength(stubText, 'utf8')).toBeLessThan(
      CONTEXT_STUB_HEAD_MAX_BYTES + CONTEXT_STUB_TAIL_MAX_BYTES + 1_200,
    );
    expect(patch.details.exitCode).toBe(1);
    expect(patch.details.context_stub).toMatchObject({
      mode: 'stub',
      stubbed: true,
      handle: 'S1',
    });

    // Re-observing identical output yields byte-identical stub.
    const patchRepeat = (await afterTool(
      {
        toolCall: { id: 'tc-big-2', name: 'bash' },
        args: { command: 'pytest -vv' },
        result: { content: [{ type: 'text', text: bigPayload }] },
        isError: true,
      },
      undefined,
      { sessionId: 's-on', turnId: 't1', workspaceDir: '/repo' },
    )) as { content: readonly { type: string; text?: string }[] };
    expect(patchRepeat.content[0]!.text).toBe(stubText);
  });

  it('builds bounded 4-part filter lens packets (skipping <advisor-review> injections) and samples >96 KiB raw output as head + middle + tail', () => {
    const longPrompt = `Fix WAL checksum mismatch. ${'P'.repeat(6_000)}`;
    const recentMessages: AgentMessage[] = [
      {
        role: 'user',
        content: [{ type: 'text', text: '<advisor-review>injected review</advisor-review>' }],
        timestamp: 1,
      } as AgentMessage,
      makeUserMessage(longPrompt),
      makeAssistantMessage({ text: 'First step: read wal.ts to inspect header parsing.' }),
      makeAssistantMessage({ thinking: 'Second step: check recovery loop in wal.ts:410.' }),
      makeAssistantMessage({
        text: 'Running full WAL test suite to capture exact failing page checksum.',
        thinking: 'Look for page 42 mismatch in stdout.',
      }),
      makeAssistantMessage({ text: 'Newest assistant step 4.' }),
    ];

    const stageFocus = formatStructurerStageFocus({
      subtasks: [
        { id: 'S1', title: 'Reproduce WAL failure', status: 'done', progressPct: 100, isStage: true },
        { id: 'S2', title: 'Fix checksum replay', status: 'in_progress', progressPct: 50, isStage: true },
      ],
      stageGuidance: 'Inspect failing test trace and patch src/storage/wal.ts.',
      openNext: ['Run vitest on wal.test.ts'],
      openQuestions: ['Does page 42 wrap around segment boundary?'],
    } as never);
    expect(stageFocus).toBeDefined();
    expect(stageFocus).toContain('S2 Fix checksum replay (in_progress 50%)');
    expect(Buffer.byteLength(stageFocus!, 'utf8')).toBeLessThanOrEqual(
      INPUT_FILTER_STAGE_FOCUS_MAX_BYTES,
    );
    expect(formatStructurerStageFocus(undefined)).toBeUndefined();

    const hugeRaw = makeLargeLog(2_500, 1_250);
    expect(Buffer.byteLength(hugeRaw, 'utf8')).toBeGreaterThan(INPUT_FILTER_RAW_OUTPUT_MAX_BYTES);

    const packet = buildInputFilterPacket({
      messages: recentMessages,
      toolName: 'bash',
      toolArgs: { command: `pytest -vv ${'x'.repeat(2_000)}` },
      rawText: hugeRaw,
      originalBytes: Buffer.byteLength(hugeRaw, 'utf8'),
      totalLines: 2_500,
      isError: true,
      stageFocus,
    });

    expect(packet.userTaskSection).toContain('Fix WAL checksum mismatch.');
    expect(packet.userTaskSection).not.toContain('<advisor-review>');
    expect(Buffer.byteLength(packet.userTaskSection, 'utf8')).toBeLessThanOrEqual(
      INPUT_FILTER_USER_TASK_MAX_BYTES,
    );
    expect(Buffer.byteLength(packet.recentAssistantSection, 'utf8')).toBeLessThanOrEqual(
      INPUT_FILTER_ASSISTANT_INTENT_MAX_BYTES,
    );
    expect(packet.recentAssistantSection).toContain('Newest assistant step 4.');
    expect(packet.recentAssistantSection).not.toContain('First step: read wal.ts');
    expect(packet.currentToolCallSection).toContain('Tool: bash (isError=true)');
    expect(Buffer.byteLength(packet.currentToolCallSection, 'utf8')).toBeLessThanOrEqual(
      INPUT_FILTER_TOOL_CALL_MAX_BYTES,
    );
    expect(Buffer.byteLength(packet.numberedRawOutputSection, 'utf8')).toBeLessThanOrEqual(
      INPUT_FILTER_RAW_OUTPUT_MAX_BYTES,
    );
    expect(packet.numberedRawOutputSection).toContain('1: log-entry-00001:');
    expect(packet.numberedRawOutputSection).toContain('2500: log-entry-02500:');
    expect(packet.numberedRawOutputSection).toContain('1250: ERROR: wal_checksum_mismatch at page=42');
    expect(packet.numberedRawOutputSection).toContain('[... omitted L');

    // Single gigantic minified line >96 KiB is safely bounded without splitting UTF-8.
    const hugeSingleLine = `HEAD_${'Z'.repeat(140_000)}_TAIL`;
    const sampledSingle = formatNumberedRawToolOutput(
      hugeSingleLine,
      INPUT_FILTER_RAW_OUTPUT_MAX_BYTES,
    );
    expect(Buffer.byteLength(sampledSingle, 'utf8')).toBeLessThanOrEqual(
      INPUT_FILTER_RAW_OUTPUT_MAX_BYTES,
    );
    expect(sampledSingle).toContain('1: HEAD_');
    expect(sampledSingle).toContain('_TAIL');
    expect(extractRecentAssistantIntent([])).toContain('No prior assistant');
  });

  it('in filter mode: stores verbatim in CAS, runs isolated aux LLM (tools:[]), preserves non-text blocks, records aux usage + advisor-lab telemetry, and expands via expand_evidence', async () => {
    const store = new ContextStubStore();
    const auxUsage = createSessionAuxiliaryUsageRegistry();
    const recordedUsage: ToolOutputFilterUsageEvent[] = [];
    const observedContexts: Array<{
      systemPrompt?: string;
      tools?: unknown[];
      messages?: unknown[];
    }> = [];
    const stderrLines: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
      stderrLines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);

    try {
      const fakeModel = {
        id: 'DeepSeek-Flash',
        provider: 'minimax',
        api: 'anthropic-messages',
        contextWindow: 128_000,
        maxTokens: 8_192,
        input: ['text'],
      } as unknown as Model<Api>;

      const streamFn: StreamFn = ((_model, context) => {
        const ctxObj = context as {
          systemPrompt?: string;
          tools?: unknown[];
          messages?: unknown[];
        };
        observedContexts.push({
          systemPrompt: ctxObj.systemPrompt,
          tools: ctxObj.tools,
          messages: ctxObj.messages,
        });
        const finalMsg = makeAssistantMessage({
          text:
            '- L140-L141: `ERROR: wal_checksum_mismatch at page=42 expected=0x9f1a actual=0x0000` at `recoverWal (src/storage/wal.ts:418:11)`.\n' +
            '- Omitted: L1-L139 and L142-L300 are repetitive passing log entries.',
          usage: {
            input: 4_200,
            output: 95,
            cacheRead: 300,
            cacheWrite: 120,
            totalTokens: 4_715,
            cost: {
              input: 0.0004,
              output: 0.0002,
              cacheRead: 0.00001,
              cacheWrite: 0.00002,
              total: 0.00063,
            },
          },
        });
        return {
          result: async () => finalMsg,
          [Symbol.asyncIterator]: async function* () {},
        } as never;
      }) as StreamFn;

      const handlers = new Map<string, (...args: unknown[]) => unknown>();
      const ext = createToolOutputAdmissionExtension({
        store,
        getSessionStrategyOverride: () => ({
          toolOutputMode: 'filter',
          toolOutputFilterModel: 'minimax/DeepSeek-Flash',
          toolOutputFilterEffort: 'low',
          toolOutputMinBytes: 12_288,
        }),
        getStageFocusSnapshot: () => 'Stages: S2 Fix WAL checksum replay (in_progress 50%)',
        env: { NCODE_ADVISOR_LAB_LOG: '1' },
        resolveFilterModel: async () => ({
          model: fakeModel,
          modelKey: 'minimax/DeepSeek-Flash',
          thinkingLevel: 'low',
          streamFn,
        }),
        onFilterUsage: (event) => {
          recordedUsage.push(event);
          recordAssistantUsageToAuxLedger(auxUsage, {
            sessionId: event.sessionId,
            source: 'advisor',
            label: event.label,
            model: event.model,
            usage: event.usage,
          });
        },
      });
      ext.init({
        on: (event: string, fn: (...args: unknown[]) => unknown) => {
          handlers.set(event, fn);
        },
      } as never);

      const turnCtx = {
        sessionId: 's-filter-1',
        turnId: 't-filter-1',
        workspaceDir: '/repo',
        history: [],
        userInput: { text: 'Fix the WAL checksum mismatch on page 42 in src/storage/wal.ts.' },
      };

      handlers.get('turn_start')!(
        {
          sessionId: turnCtx.sessionId,
          turnId: turnCtx.turnId,
          history: [],
          userInput: turnCtx.userInput,
        },
        turnCtx,
      );

      const transcript: AgentMessage[] = [
        makeUserMessage('Fix the WAL checksum mismatch on page 42 in src/storage/wal.ts.'),
        makeAssistantMessage({ text: 'Inspecting src/storage/wal.ts first.' }),
        makeAssistantMessage({
          thinking: 'Now run vitest on wal.test.ts to reproduce exact page=42 error.',
        }),
      ];
      expect(
        handlers.get('after_llm_call')!({ message: transcript[2], messages: transcript }, turnCtx),
      ).toEqual({ type: 'continue' });

      const rawOutput = makeLargeLog(300, 140);
      expect(Buffer.byteLength(rawOutput, 'utf8')).toBeGreaterThanOrEqual(12_288);
      const imageBlock = { type: 'image', data: 'base64png', mimeType: 'image/png' };

      const patch = (await handlers.get('after_tool_call')!(
        {
          toolCall: { id: 'tc-bash-1', name: 'bash', arguments: { command: 'pnpm vitest wal.test.ts' } },
          args: { command: 'pnpm vitest wal.test.ts' },
          result: {
            content: [{ type: 'text', text: rawOutput }, imageBlock],
            details: { exitCode: 1 },
          },
          isError: true,
        },
        undefined,
        turnCtx,
      )) as {
        content: readonly { type: string; text?: string }[];
        details: Record<string, unknown>;
      };

      // 1. Isolated LLM call has physically empty tools: [] and full 4-part relevance lens.
      expect(observedContexts).toHaveLength(1);
      expect(observedContexts[0]!.tools ?? []).toEqual([]);
      const sentText = JSON.stringify(observedContexts[0]!.messages);
      expect(sentText).toContain('Fix the WAL checksum mismatch on page 42');
      expect(sentText).toContain('Inspecting src/storage/wal.ts first.');
      expect(sentText).toContain('pnpm vitest wal.test.ts');
      expect(sentText).toContain('S2 Fix WAL checksum replay');
      expect(sentText).toContain('140: ERROR: wal_checksum_mismatch at page=42');

      // 2. Multimodal block preserved alongside distilled text; unified details.context_stub populated.
      expect(patch.content).toHaveLength(2);
      expect(patch.content[1]).toEqual(imageBlock);
      const admittedText = patch.content[0]!.text!;
      const rec = store.get('s-filter-1', 'S1')!;
      expect(rec.text).toBe(rawOutput);
      expect(admittedText).toContain(
        `[filtered-input handle=S1 tool=bash original_bytes=${rec.bytes} lines=300 filter_model=minimax/DeepSeek-Flash isError=true]`,
      );
      expect(admittedText).toContain('L140-L141');
      expect(patch.details.exitCode).toBe(1);
      expect(patch.details.context_stub).toMatchObject({
        mode: 'filter',
        stubbed: true,
        filtered: true,
        fallbackStub: false,
        outcome: 'filtered',
        handle: 'S1',
      });

      // 3. Exact aux usage accounting under source: 'advisor', label: 'input_filter'.
      expect(recordedUsage).toHaveLength(1);
      expect(recordedUsage[0]!.label).toBe(INPUT_FILTER_REASON);
      const auxRows = auxUsage.list('s-filter-1');
      expect(auxRows).toHaveLength(1);
      expect(auxRows[0]).toMatchObject({
        source: 'advisor',
        label: 'input_filter',
        model: 'minimax/DeepSeek-Flash',
        inputTokens: 4_200,
        outputTokens: 95,
        cacheReadTokens: 300,
        cacheWriteTokens: 120,
      });
      expect(auxRows[0]!.costUsd).toBeCloseTo(0.00063);

      // 4. [advisor-lab] JSON telemetry emitted to stderr.
      const labLine = stderrLines.find((line) => line.startsWith('[advisor-lab] '));
      expect(labLine).toBeDefined();
      const parsedLab = JSON.parse(labLine!.slice('[advisor-lab] '.length)) as Record<
        string,
        unknown
      >;
      expect(parsedLab).toMatchObject({
        event: 'input_filter_settled',
        session_id: 's-filter-1',
        tool_name: 'bash',
        handle: 'S1',
        model: 'minimax/DeepSeek-Flash',
        effort: 'low',
        outcome: 'filtered',
        input_tokens: 4_200,
        output_tokens: 95,
      });

      // 5. expand_evidence retrieves exact verbatim lines from S1.
      const expandTool = createExpandEvidenceTool(store);
      const expanded = await expandTool.impl.execute(turnCtx as never, {
        handle: 'S1',
        offset: 139,
        limit: 4,
      });
      expect(expanded.isError).not.toBe(true);
      expect(expanded.text).toContain('140: ERROR: wal_checksum_mismatch at page=42');

      handlers.get('turn_end')!({ sessionId: turnCtx.sessionId, turnId: turnCtx.turnId }, turnCtx);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('caps distilled body at 3 KiB and fails open deterministically to formatImmutableContextStub on error, empty response, or timeout', async () => {
    const store = new ContextStubStore();
    const rawOutput = makeLargeLog(260, 95);

    const recCap = store.store('s-cap', { toolName: 'bash', toolCallId: 'tc0', text: rawOutput });
    const admitted = formatFilteredInputAdmission(
      recCap,
      `SUMMARY: ${'K'.repeat(8_000)}`,
      'minimax/DeepSeek-Flash',
    );
    expect(admitted).toContain('[... distilled output truncated at 3 KiB]');
    expect(Buffer.byteLength(admitted, 'utf8')).toBeLessThan(
      INPUT_FILTER_DISTILLED_MAX_BYTES + 600,
    );

    const turnCtx = {
      sessionId: 's-fail',
      turnId: 't-fail',
      workspaceDir: '/repo',
      history: [makeUserMessage('Diagnose crash')],
    };

    // A. Thrown error -> deterministic formatImmutableContextStub fallback.
    const handlersErr = new Map<string, (...args: unknown[]) => unknown>();
    createToolOutputAdmissionExtension({
      store,
      getSessionStrategyOverride: () => ({ toolOutputMode: 'filter', toolOutputMinBytes: 4_096 }),
      env: {},
      evaluateFilter: async () => {
        throw new Error('upstream 503 overloaded');
      },
    }).init({
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        handlersErr.set(event, fn);
      },
    } as never);

    const errPatch = (await handlersErr.get('after_tool_call')!(
      {
        toolCall: { id: 'tc-err', name: 'bash' },
        args: { command: 'npm test' },
        result: { content: [{ type: 'text', text: rawOutput }] },
        isError: false,
      },
      undefined,
      turnCtx,
    )) as {
      content: readonly { type: string; text?: string }[];
      details: Record<string, unknown>;
    };

    const rec1 = store.get('s-fail', 'S1')!;
    expect(errPatch.content[0]!.text).toBe(
      formatImmutableContextStub(rec1, { isError: false, previewStrategy: 'tail_heavy' }),
    );
    expect(errPatch.details.context_stub).toMatchObject({
      mode: 'filter',
      filtered: false,
      fallbackStub: true,
      outcome: 'fallback_stub',
      previewStrategy: 'tail_heavy',
    });

    // B. Real timeout inside runIsolatedAuxTextCall -> returns error='timeout'.
    const fakeModel = {
      id: 'DeepSeek-Flash',
      provider: 'minimax',
      api: 'anthropic-messages',
      contextWindow: 128_000,
      maxTokens: 8_192,
      input: ['text'],
    } as unknown as Model<Api>;
    const neverResolvingStream: StreamFn = (() => ({
      result: () => new Promise<AssistantMessage>(() => {}),
      [Symbol.asyncIterator]: async function* () {},
    })) as unknown as StreamFn;

    const timeoutRes = await runIsolatedAuxTextCall(
      {
        timeoutMs: 25,
        resolveModel: async () => ({
          model: fakeModel,
          modelKey: 'minimax/DeepSeek-Flash',
          streamFn: neverResolvingStream,
        }),
      },
      {
        sessionId: 's-timeout',
        turnId: 't-timeout',
        reason: INPUT_FILTER_REASON,
        modelSpec: 'minimax/DeepSeek-Flash',
        effort: 'low',
        systemPrompt: 'Extract.',
        userText: 'packet',
      },
    );
    expect(timeoutRes.error).toBe('timeout');
    expect(timeoutRes.text).toBe('');

    // C. Empty response -> deterministic fallback stub, handle still expandable.
    const handlersEmpty = new Map<string, (...args: unknown[]) => unknown>();
    createToolOutputAdmissionExtension({
      store,
      getSessionStrategyOverride: () => ({ toolOutputMode: 'filter', toolOutputMinBytes: 4_096 }),
      env: {},
      evaluateFilter: async () => ({ text: '   ' }),
    }).init({
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        handlersEmpty.set(event, fn);
      },
    } as never);
    const emptyPatch = (await handlersEmpty.get('after_tool_call')!(
      {
        toolCall: { id: 'tc-empty', name: 'read' },
        args: { file_path: 'huge.log' },
        result: { content: [{ type: 'text', text: `${rawOutput}\nextra` }] },
        isError: false,
      },
      undefined,
      turnCtx,
    )) as { content: readonly { type: string; text?: string }[] };
    const rec2 = store.get('s-fail', 'S2')!;
    expect(emptyPatch.content[0]!.text).toBe(
      formatImmutableContextStub(rec2, { isError: false, previewStrategy: 'head_heavy' }),
    );

    const expandTool = createExpandEvidenceTool(store);
    const queryRes = await expandTool.impl.execute(turnCtx as never, {
      handle: 'S1',
      query: 'wal_checksum_mismatch',
    });
    expect(queryRes.isError).not.toBe(true);
    expect(queryRes.text).toContain('95: ERROR: wal_checksum_mismatch');
  });

  it('expand_evidence retrieves exact slices, literal/case-insensitive queries bounded to 12 KiB, and stays exempt from native tools allowlist', async () => {
    const store = new ContextStubStore();
    const lines: string[] = [];
    for (let i = 1; i <= 300; i += 1) {
      if (i === 120) {
        lines.push('CRITICAL_INVARIANT_FAILURE: wal_checksum_mismatch at page 42');
      } else {
        lines.push(`line-${String(i).padStart(3, '0')}: ${'a'.repeat(80)}`);
      }
    }
    store.store('s-expand', { toolName: 'bash', toolCallId: 'tc1', text: lines.join('\n') });
    const tool = createExpandEvidenceTool(store);
    const ctx = { sessionId: 's-expand', turnId: 't1', workspaceDir: '/repo' } as never;

    const sliceRes = await tool.impl.execute(ctx, { handle: 'S1', offset: 118, limit: 5 });
    expect(sliceRes.isError).not.toBe(true);
    expect(sliceRes.text).toContain('120: CRITICAL_INVARIANT_FAILURE');
    expect(Buffer.byteLength(sliceRes.text, 'utf8')).toBeLessThanOrEqual(EXPAND_EVIDENCE_MAX_BYTES);

    const hugeSliceRes = await tool.impl.execute(ctx, { handle: 'S1', offset: 1, limit: 300 });
    expect(Buffer.byteLength(hugeSliceRes.text, 'utf8')).toBeLessThanOrEqual(
      EXPAND_EVIDENCE_MAX_BYTES,
    );
    expect(hugeSliceRes.text).toContain('lines remaining');

    const ciRes = await tool.impl.execute(ctx, {
      handle: 'S1',
      query: 'wal_checksum_mismatch'.toUpperCase(),
    });
    expect(ciRes.text).toContain('mode=case_insensitive');
    expect(ciRes.text).toContain('120: CRITICAL_INVARIANT_FAILURE');

    const singleHuge = store.store('s-expand', {
      toolName: 'read',
      toolCallId: 'tc2',
      text: `HEAD_MARKER_${'z'.repeat(24_000)}_TAIL_MARKER`,
    });
    const hugeExpand = expandContextStubRecord(singleHuge, { offset: 1, limit: 10 });
    expect(Buffer.byteLength(hugeExpand.text, 'utf8')).toBeLessThanOrEqual(
      EXPAND_EVIDENCE_MAX_BYTES,
    );
    expect(hugeExpand.text).toContain('HEAD_MARKER_');

    const missingRes = await tool.impl.execute(ctx, { handle: 'S99' });
    expect(missingRes.isError).toBe(true);
    expect(missingRes.text).toContain('S1');

    const agentProfile = {
      trustedBuiltin: true,
      surface: 'cli' as const,
      capabilityCeiling: {
        personaEnabled: false,
        features: { mavis: false, delegation: false, webSearch: false },
      },
      configSelection: {
        tools: ['read', 'edit', 'bash'],
      },
    };
    const withTool = filterLocalTurnCapabilityInventory({
      sources: {
        nativeTools: [tool],
        mcpEntries: [],
        threadGoalTools: [],
        cuRuntimeAvailable: false,
      },
      agentProfile,
    });
    expect(withTool.nativeTools.map((t) => t.def.name)).toEqual([EXPAND_EVIDENCE_TOOL_NAME]);
  });

  it('classifies bash ASTs (wrappers, zsh -lc, git flags, pipelines, toolchains, JSON) and 3-level limitHint accurately', () => {
    // Exempt tools are NEVER stubbed.
    expect(classifyToolOutput({ toolName: 'expand_evidence' }).family).toBe('exempt');
    expect(classifyToolOutput({ toolName: 'tool_search' }).family).toBe('exempt');

    // read_file explicit range -> generous, head_heavy (or json_structure for valid JSON).
    const plainGeom = measureToolOutput(makeNumberedPayload(80));
    expect(
      classifyToolOutput({
        toolName: 'read',
        toolArgs: { path: 'src/app.ts', offset: 100, limit: 200 },
        geometry: plainGeom,
      }),
    ).toMatchObject({
      family: 'read_file',
      previewStrategy: 'head_heavy',
      limitHint: 'generous',
      limitReason: 'explicit_range',
    });
    expect(
      classifyToolOutput({
        toolName: 'read',
        toolArgs: { path: 'src/app.ts' },
        geometry: plainGeom,
      }),
    ).toMatchObject({
      family: 'read_file',
      previewStrategy: 'head_heavy',
      limitHint: 'normal',
      limitReason: 'default',
    });

    // Wrapper unwrapping: timeout + env + nohup + nice + setsid + failing vs passing pytest.
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: 'timeout 60 env FOO=1 nohup nice setsid pytest -vv tests/' },
        isError: true,
        geometry: plainGeom,
      }),
    ).toMatchObject({
      family: 'bash_shell',
      bashIntent: 'test_build',
      previewStrategy: 'tail_heavy',
      limitHint: 'generous',
      limitReason: 'failed_test_build',
    });
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: 'timeout 60 env FOO=1 nohup pytest -vv tests/' },
        isError: false,
        geometry: plainGeom,
      }),
    ).toMatchObject({
      family: 'bash_shell',
      bashIntent: 'test_build',
      previewStrategy: 'tail_heavy',
      limitHint: 'tight',
      limitReason: 'passing_verbose_build',
    });

    // Codex-style /bin/zsh -lc with dynamic $HOME/$PATH and leading cd/export/set boilerplate.
    expect(
      classifyToolOutput({
        toolName: 'exec_command',
        toolArgs: {
          command:
            '/bin/zsh -lc "set -o pipefail; cd /repo && export PATH=\\"$HOME/.cargo/bin:$PATH\\" && pnpm --filter @mavis/local-runtime-v2 run typecheck:packages"',
        },
        isError: true,
        geometry: plainGeom,
      }),
    ).toMatchObject({
      family: 'bash_shell',
      bashIntent: 'test_build',
      previewStrategy: 'tail_heavy',
      limitHint: 'generous',
      limitReason: 'failed_test_build',
    });

    // Modern toolchains: lake build, bun test, uv run pytest, python3 -m mypy, cargo clippy, go test.
    for (const cmd of [
      'lake build',
      'bun test src/',
      'bun run build',
      'uv run --extra dev pytest -q',
      'python3 -m mypy src',
      'cargo clippy --all-targets',
      'go test ./...',
      'npx vitest run',
      'cmake --build build',
    ]) {
      const c = classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: cmd },
        isError: false,
        geometry: plainGeom,
      });
      expect(c.bashIntent, cmd).toBe('test_build');
      expect(c.limitHint, cmd).toBe('tight');
      expect(c.limitReason, cmd).toBe('passing_verbose_build');
      expect(c.previewStrategy, cmd).toBe('tail_heavy');
    }

    // Package installs (passing -> tight + tail_heavy).
    for (const cmd of ['pnpm install', 'uv sync', 'pip install -r req.txt', 'npm ci']) {
      expect(
        classifyToolOutput({
          toolName: 'bash',
          toolArgs: { command: cmd },
          isError: false,
          geometry: plainGeom,
        }),
      ).toMatchObject({
        family: 'bash_shell',
        bashIntent: 'package_install',
        limitHint: 'tight',
        limitReason: 'passing_verbose_build',
        previewStrategy: 'tail_heavy',
      });
    }

    // Pipeline-bounded commands are NOT punished (generous/pipeline_bounded).
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: 'timeout 590 make check 2>&1 | tail -100' },
        isError: false,
        geometry: plainGeom,
      }),
    ).toMatchObject({
      family: 'bash_shell',
      bashIntent: 'test_build',
      limitHint: 'generous',
      limitReason: 'pipeline_bounded',
      previewStrategy: 'tail_heavy',
    });
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: 'rg -n foo src | head -n 50' },
        isError: false,
        geometry: plainGeom,
      }),
    ).toMatchObject({
      family: 'bash_shell',
      bashIntent: 'search_list',
      limitHint: 'generous',
      limitReason: 'pipeline_bounded',
      previewStrategy: 'head_heavy',
    });
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: "nl -ba src/app.ts | sed -n '1,240p'" },
        isError: false,
        geometry: plainGeom,
      }),
    ).toMatchObject({
      family: 'bash_shell',
      bashIntent: 'read_diff',
      limitHint: 'generous',
      limitReason: 'pipeline_bounded',
      previewStrategy: 'head_heavy',
    });
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: "sed -n '1,120p' a.ts; echo '==='; sed -n '1,120p' b.ts" },
        isError: false,
        geometry: plainGeom,
      }),
    ).toMatchObject({
      family: 'bash_shell',
      bashIntent: 'read_diff',
      limitHint: 'generous',
      limitReason: 'explicit_range',
      previewStrategy: 'head_heavy',
    });

    // tail -n +100 is NOT bounded; loop around sed -n is NOT bounded.
    expect(analyzeBashCommand('tail -n +100 huge.log')).toMatchObject({
      bounded: false,
      preferTail: true,
    });
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: 'tail -n +100 huge.log' },
        geometry: plainGeom,
      }),
    ).toMatchObject({
      previewStrategy: 'tail_heavy',
      limitHint: 'normal',
    });
    expect(
      analyzeBashCommand('for f in *.ts; do sed -n "1,40p" "$f"; done').bounded,
    ).toBe(false);

    // Git global flags (-C, --no-pager) via findGitSubcommand + jj diff.
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: 'git -C repo --no-pager diff HEAD~1' },
        geometry: plainGeom,
      }),
    ).toMatchObject({
      family: 'bash_shell',
      bashIntent: 'read_diff',
      limitHint: 'generous',
      limitReason: 'cohesive_diff',
      previewStrategy: 'head_heavy',
    });
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: 'git -C repo diff --stat' },
        geometry: plainGeom,
      }),
    ).toMatchObject({
      family: 'bash_shell',
      bashIntent: 'read_diff',
      limitHint: 'normal',
    });
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: 'jj show @' },
        geometry: plainGeom,
      }),
    ).toMatchObject({
      bashIntent: 'read_diff',
      limitHint: 'generous',
      limitReason: 'cohesive_diff',
    });
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: 'git -C repo status' },
        geometry: plainGeom,
      }),
    ).toMatchObject({
      family: 'search_grep_glob',
      bashIntent: 'search_list',
      limitHint: 'tight',
      limitReason: 'unbounded_listing',
      previewStrategy: 'head_heavy',
    });
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: 'git log --oneline' },
        geometry: plainGeom,
      }),
    ).toMatchObject({
      family: 'search_grep_glob',
      limitHint: 'tight',
      limitReason: 'unbounded_listing',
    });
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: 'git log -n 20 --oneline' },
        geometry: plainGeom,
      }),
    ).toMatchObject({
      family: 'bash_shell',
      limitHint: 'generous',
      limitReason: 'explicit_range',
    });

    // Unbounded search/listing routing to search_grep_glob + tight.
    for (const cmd of ['rg -n foo src', 'find . -name "*.ts"', 'tree', 'ls -laR', 'ps aux', 'env']) {
      expect(
        classifyToolOutput({
          toolName: 'bash',
          toolArgs: { command: cmd },
          geometry: plainGeom,
        }),
        cmd,
      ).toMatchObject({
        family: 'search_grep_glob',
        bashIntent: 'search_list',
        limitHint: 'tight',
        previewStrategy: 'head_heavy',
      });
    }
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: 'find . -name "*.ts" | xargs grep -n foo' },
        geometry: plainGeom,
      }),
    ).toMatchObject({
      family: 'search_grep_glob',
      bashIntent: 'search_list',
      limitHint: 'tight',
      limitReason: 'broad_search',
    });

    // API / JSON routing: valid JSON routes to mcp_web + json_structure; non-JSON stays bash_shell.
    const jsonGeom = measureToolOutput(JSON.stringify({ items: [{ id: 1 }], total: 1 }));
    for (const cmd of [
      'curl -s https://api.example.com/v1/items | jq .',
      'gh api /repos/org/repo/issues',
      'kubectl get pods -o json',
      'docker inspect web-1',
    ]) {
      expect(
        classifyToolOutput({
          toolName: 'bash',
          toolArgs: { command: cmd },
          geometry: jsonGeom,
        }),
        cmd,
      ).toMatchObject({
        family: 'mcp_web',
        bashIntent: 'api_json',
        previewStrategy: 'json_structure',
      });
    }
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: 'curl -s https://example.com' },
        geometry: plainGeom,
      }),
    ).toMatchObject({
      family: 'bash_shell',
      bashIntent: 'api_json',
      previewStrategy: 'head_tail',
    });

    // Help / schema inspection & remote ssh / adb logcat.
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: 'rg --help' },
        geometry: plainGeom,
      }),
    ).toMatchObject({ limitHint: 'generous', limitReason: 'help_or_schema' });
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: 'sqlite3 app.db ".schema"' },
        geometry: plainGeom,
      }),
    ).toMatchObject({ limitHint: 'generous', limitReason: 'help_or_schema' });
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: 'adb logcat -d' },
        geometry: plainGeom,
      }),
    ).toMatchObject({ previewStrategy: 'tail_heavy' });
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: 'ssh host "pytest -q"' },
        isError: true,
        geometry: plainGeom,
      }),
    ).toMatchObject({
      bashIntent: 'test_build',
      limitHint: 'generous',
      limitReason: 'failed_test_build',
      previewStrategy: 'tail_heavy',
    });

    // Native glob/grep hints.
    expect(
      classifyToolOutput({ toolName: 'glob', toolArgs: { pattern: '**/*.ts' }, geometry: plainGeom }),
    ).toMatchObject({
      family: 'search_grep_glob',
      limitHint: 'tight',
      limitReason: 'broad_search',
    });
    expect(
      classifyToolOutput({
        toolName: 'grep',
        toolArgs: { pattern: 'foo', path: 'src/app.ts' },
        geometry: plainGeom,
      }),
    ).toMatchObject({
      family: 'search_grep_glob',
      limitHint: 'normal',
    });

    // Regression C07: stdout-redirected cargo test followed by wc + diff | head -80 classifies
    // the emitting diff pipeline (read_diff, pipeline_bounded/generous, head_heavy), NOT tight build!
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: {
          command:
            'cd /repo && cargo test -p szd -- --nocapture 2>&1 | grep -E "^CASE" > /tmp/ct_after.txt; wc -l /tmp/ct_after.txt; echo "=== DIFF ==="; diff /tmp/ct_before.txt /tmp/ct_after.txt | head -80',
        },
        isError: false,
        geometry: plainGeom,
      }),
    ).toMatchObject({
      family: 'bash_shell',
      bashIntent: 'read_diff',
      program: 'diff',
      limitHint: 'generous',
      limitReason: 'pipeline_bounded',
      previewStrategy: 'head_heavy',
    });
    // When the redirected cargo test FAILS (isError: true), keep failed_test_build + tail_heavy!
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: { command: 'cargo test > /tmp/ct.txt; diff a b | head -80' },
        isError: true,
        geometry: plainGeom,
      }),
    ).toMatchObject({
      bashIntent: 'test_build',
      limitHint: 'generous',
      limitReason: 'failed_test_build',
      previewStrategy: 'tail_heavy',
    });

    // Regression C27: node node_modules/vitest/vitest.mjs inside zsh -lc classifies as test_build.
    expect(
      classifyToolOutput({
        toolName: 'bash',
        toolArgs: {
          command:
            "/bin/zsh -lc 'ln -sfn /src/node_modules node_modules\nnode node_modules/vitest/vitest.mjs run --config vitest.oss.config.mjs test/a.test.ts'",
        },
        isError: true,
        geometry: plainGeom,
      }),
    ).toMatchObject({
      family: 'bash_shell',
      bashIntent: 'test_build',
      program: 'node vitest',
      limitHint: 'generous',
      limitReason: 'failed_test_build',
      previewStrategy: 'tail_heavy',
    });

    // Regression C33 & bun -e: shell assignments inside loops and `bun -e` never pollute `program`.
    const loopRes = classifyToolOutput({
      toolName: 'run_shell_command',
      toolArgs: {
        command:
          'cd /repo && for d in /tmp/a /tmp/b; do if [ -d "$d" ]; then t=$(du -sh "$d/target" 2>/dev/null | cut -f1); echo "$d | $t"; fi; done 2>/dev/null',
      },
      isError: false,
      geometry: plainGeom,
    });
    expect(loopRes.bashIntent).toBe('generic');
    expect(loopRes.program ?? '').not.toContain('null');
    expect(loopRes.program ?? '').not.toContain(')');

    const bunEval = classifyToolOutput({
      toolName: 'bash',
      toolArgs: { command: 'bun -e "import ts from \'typescript\'; console.log(1);"' },
      isError: false,
      geometry: plainGeom,
    });
    expect(bunEval).toMatchObject({
      family: 'bash_shell',
      bashIntent: 'generic',
      program: 'bun -e',
    });
  });

  it('renders all 4 preview strategies (head_heavy, tail_heavy, head_tail, json_structure + fallback) and centers single-line expandByQuery on the match', () => {
    const store = new ContextStubStore();
    const lines: string[] = [];
    for (let i = 1; i <= 200; i += 1) {
      if (i === 30) {
        lines.push('HEAD_SIGNAL_LINE_30: important top match');
      } else if (i === 175) {
        lines.push('TAIL_SIGNAL_LINE_175: FAIL src/auth.test.ts > token expired');
      } else {
        lines.push(`line-${String(i).padStart(3, '0')}: ${'v'.repeat(48)}`);
      }
    }
    const textRec = store.store('s-strat', {
      toolName: 'bash',
      toolCallId: 'tc-strat-1',
      text: lines.join('\n'),
    });

    const headHeavy = formatImmutableContextStub(textRec, { previewStrategy: 'head_heavy' });
    expect(headHeavy).toContain('30: HEAD_SIGNAL_LINE_30');
    expect(headHeavy).not.toContain('175: TAIL_SIGNAL_LINE_175');

    const tailHeavy = formatImmutableContextStub(textRec, {
      isError: true,
      previewStrategy: 'tail_heavy',
    });
    expect(tailHeavy).toContain('175: TAIL_SIGNAL_LINE_175');
    expect(tailHeavy).not.toContain('30: HEAD_SIGNAL_LINE_30');
    expect(tailHeavy).toContain('isError=true');

    const headTail = formatImmutableContextStub(textRec, { previewStrategy: 'head_tail' });
    expect(headTail).toContain('--- head (L1-L');
    expect(headTail).toContain('--- tail (L');

    // Root JSON object outline capped cleanly (~2.8 KiB body) exposing all top-level keys + array shape.
    const bigObj = {
      status: 'ok',
      total: 42,
      nextCursor: 'cur_999',
      items: Array.from({ length: 42 }, (_, idx) => ({
        id: `item-${idx}`,
        title: `Issue #${idx} ${'x'.repeat(200)}`,
        state: idx === 41 ? 'closed' : 'open',
      })),
      metadata: { region: 'us-east', version: 3, extraA: 1, extraB: 2, extraC: 3 },
    };
    const objRec = store.store('s-strat', {
      toolName: 'mcp__jira__search',
      toolCallId: 'tc-strat-2',
      text: JSON.stringify(bigObj),
    });
    const objStub = formatImmutableContextStub(objRec, { previewStrategy: 'json_structure' });
    expect(objStub).toContain('--- json outline (object, 5 keys) ---');
    expect(objStub).toContain('"status": "ok"');
    expect(objStub).toContain('"total": 42');
    expect(objStub).toContain('"nextCursor": "cur_999"');
    expect(objStub).toContain('"items": array[42] of objects {id, title, state}');
    expect(objStub).toContain('item-41');
    expect(Buffer.byteLength(objStub, 'utf8')).toBeLessThan(CONTEXT_STUB_JSON_MAX_BYTES + 700);

    // Root JSON array outline exposing item count, keys, [0], [1], and [last].
    const bigArr = Array.from({ length: 80 }, (_, idx) => ({
      id: idx,
      name: `pod-${idx}`,
      payload: 'p'.repeat(250),
    }));
    const arrRec = store.store('s-strat', {
      toolName: 'bash',
      toolCallId: 'tc-strat-3',
      text: JSON.stringify(bigArr),
    });
    const arrStub = formatImmutableContextStub(arrRec, { previewStrategy: 'json_structure' });
    expect(arrStub).toContain('--- json outline (array, 80 items) ---');
    expect(arrStub).toContain('item keys: id, name, payload');
    expect(arrStub).toContain('[0]: object (3 keys)');
    expect(arrStub).toContain('[79] (last, 3 keys):');
    expect(arrStub).toContain('pod-79');

    // Invalid JSON falls back seamlessly to head_tail.
    const badJsonRec = store.store('s-strat', {
      toolName: 'bash',
      toolCallId: 'tc-strat-4',
      text: `{not valid json\n${makeNumberedPayload(80)}`,
    });
    const fallbackStub = formatImmutableContextStub(badJsonRec, {
      previewStrategy: 'json_structure',
    });
    expect(fallbackStub).toContain('--- head (L1-L');
    expect(fallbackStub).toContain('--- tail (L');

    // Single-line 50 KiB JSON with multi-byte UTF-8 and match at byte ~25,000:
    // expandByQuery MUST center the 12 KiB window on the actual match (not byte 0!).
    const singleLineJson = JSON.stringify({
      prefix: `${'🚀'.repeat(1_000)}${'a'.repeat(21_000)}`,
      targetKey: 'EXACT_NEEDLE_AT_25KB_OFFSET',
      suffix: 'b'.repeat(25_000),
    });
    expect(Buffer.byteLength(singleLineJson, 'utf8')).toBeGreaterThan(48_000);
    const giantRec = store.store('s-strat', {
      toolName: 'mcp__api__fetch',
      toolCallId: 'tc-strat-5',
      text: singleLineJson,
    });
    const queryHit = expandContextStubRecord(giantRec, { query: 'EXACT_NEEDLE_AT_25KB_OFFSET' });
    expect(queryHit.ok).toBe(true);
    expect(queryHit.matchCount).toBe(1);
    expect(Buffer.byteLength(queryHit.text, 'utf8')).toBeLessThanOrEqual(EXPAND_EVIDENCE_MAX_BYTES);
    expect(queryHit.text).toContain('EXACT_NEEDLE_AT_25KB_OFFSET');
    expect(queryHit.text).toContain('centered at byte');
    expect(queryHit.text).not.toContain('\uFFFD');

    // Giant non-matching context line before a giant matching line must NOT starve the match line.
    const twoGiantLines = `${'x'.repeat(30_000)}\n${'y'.repeat(15_000)}SECOND_LINE_NEEDLE${'z'.repeat(15_000)}`;
    const twoGiantRec = store.store('s-strat', {
      toolName: 'bash',
      toolCallId: 'tc-strat-6',
      text: twoGiantLines,
    });
    const secondHit = expandContextStubRecord(twoGiantRec, { query: 'SECOND_LINE_NEEDLE' });
    expect(secondHit.ok).toBe(true);
    expect(Buffer.byteLength(secondHit.text, 'utf8')).toBeLessThanOrEqual(EXPAND_EVIDENCE_MAX_BYTES);
    expect(secondHit.text).toContain('SECOND_LINE_NEEDLE');
  });

  it('adaptive controller enforces 8/12/24 KiB bases, limitHint bounds, blob fast-path, 1-shot friction bumps, non-friction guards, hysteresis decay, family isolation, and fork inheritance', async () => {
    // 1. Exact base/ceiling budgets for main vs subagent.
    expect(getFamilyBudget('read_file', 'main')).toEqual({ baseBytes: 24_576, ceilingBytes: 49_152 });
    expect(getFamilyBudget('read_file', 'subagent')).toEqual({ baseBytes: 24_576, ceilingBytes: 49_152 });
    expect(getFamilyBudget('task_subagent', 'main')).toEqual({ baseBytes: 24_576, ceilingBytes: 49_152 });
    expect(getFamilyBudget('task_subagent', 'subagent')).toEqual({ baseBytes: 16_384, ceilingBytes: 49_152 });
    expect(getFamilyBudget('bash_shell', 'main')).toEqual({ baseBytes: 12_288, ceilingBytes: 32_768 });
    expect(getFamilyBudget('bash_shell', 'subagent')).toEqual({ baseBytes: 8_192, ceilingBytes: 32_768 });
    expect(getFamilyBudget('mcp_web', 'main')).toEqual({ baseBytes: 12_288, ceilingBytes: 24_576 });
    expect(getFamilyBudget('mcp_web', 'subagent')).toEqual({ baseBytes: 8_192, ceilingBytes: 24_576 });
    expect(getFamilyBudget('search_grep_glob', 'main')).toEqual({ baseBytes: 8_192, ceilingBytes: 24_576 });
    expect(getFamilyBudget('other', 'main')).toEqual({ baseBytes: 12_288, ceilingBytes: 32_768 });

    // 2. limitHint multiplier clamping to [4 KiB, ceil].
    expect(computeEffectiveThreshold(12_288, 32_768, 'tight')).toBe(9_216);
    expect(computeEffectiveThreshold(12_288, 32_768, 'normal')).toBe(12_288);
    expect(computeEffectiveThreshold(12_288, 32_768, 'generous')).toBe(18_432);
    expect(computeEffectiveThreshold(4_096, 24_576, 'tight')).toBe(4_096);
    expect(computeEffectiveThreshold(40_000, 49_152, 'generous')).toBe(49_152);

    // 3. Pure geometric structural blob fast-path.
    expect(computeBlobThresholdBytes(24_576, 24_576)).toBe(8_192);
    expect(computeBlobThresholdBytes(49_152, 24_576)).toBe(Math.floor(8_192 * Math.sqrt(2)));
    expect(computeBlobThresholdBytes(49_152, 4_096)).toBe(16_384);
    const minifiedBlob = measureToolOutput(`{"data":"${'x'.repeat(9_000)}"}`);
    expect(isStructuralBlob(minifiedBlob, 24_576, 24_576)).toBe(true);
    const normalCode = measureToolOutput(makeNumberedPayload(180));
    expect(isStructuralBlob(normalCode, 24_576, 24_576)).toBe(false);

    // 4. Closed-loop feedback: 1-shot level=2 bump, family isolation, non-friction guards, decay.
    const ctrl = new ToolAdmissionController();
    const sid = 'sess-adapt';

    // 28 KiB read_file exceeds 24 KiB base -> stubbed.
    const read28k = 'r'.repeat(70) + ('\n' + 'r'.repeat(70)).repeat(399);
    const d1 = ctrl.decideAdmission({
      sessionId: sid,
      toolName: 'read',
      toolArgs: { path: 'src/core.ts' },
      text: read28k,
    });
    expect(d1.admitStub).toBe(true);
    expect(d1.reason).toBe('size');
    expect(d1.effectiveThresholdBytes).toBe(24_576);
    ctrl.recordStubAdmitted(sid, { handle: 'S1', decision: d1, admittedBytes: 3_000 });

    // Immediate sequential slice right after head preview (offset=26) -> level=2 bump!
    const fb1 = ctrl.observeExpandEvidence(sid, {
      handle: 'S1',
      mode: 'slice',
      offset: 26,
      limit: 250,
      returnedBytes: 11_000,
    });
    expect(fb1).toMatchObject({
      family: 'read_file',
      frictionLevel: 2,
      applied: true,
      thresholdBefore: 24_576,
    });
    // max(ceil(1.5 * 24576)=36864, ceil(1.2 * origBytes))
    expect(fb1!.thresholdAfter).toBe(36_864);
    // Strict per-family isolation: bash_shell stays untouched at 12_288.
    expect(ctrl.getSessionSnapshot(sid).thresholds.bash_shell).toBe(12_288);

    // Second slice on the SAME S1 is idempotent (already at maxFrictionApplied=2).
    const fb1Dup = ctrl.observeExpandEvidence(sid, {
      handle: 'S1',
      mode: 'slice',
      offset: 200,
      limit: 200,
      returnedBytes: 11_000,
    });
    expect(fb1Dup?.applied).toBe(false);
    expect(ctrl.getSessionSnapshot(sid).thresholds.read_file).toBe(36_864);

    // Very next 28 KiB read_file now passes raw in 1 shot!
    const d2 = ctrl.decideAdmission({
      sessionId: sid,
      toolName: 'read',
      toolArgs: { path: 'src/next.ts' },
      text: read28k,
    });
    expect(d2.admitStub).toBe(false);

    // Non-friction guard: 120 KiB bash log (> 32 KiB ceil) queried with surgical query -> ZERO bump.
    const hugeBash = makeNumberedPayload(1_700);
    const dBash = ctrl.decideAdmission({
      sessionId: sid,
      toolName: 'bash',
      toolArgs: { command: 'pytest -vv' },
      isError: true,
      text: hugeBash,
    });
    expect(dBash.admitStub).toBe(true);
    ctrl.recordStubAdmitted(sid, { handle: 'S2', decision: dBash, admittedBytes: 3_200 });
    const fbQuery = ctrl.observeExpandEvidence(sid, {
      handle: 'S2',
      mode: 'query',
      query: 'FAIL',
      returnedBytes: 1_200,
    });
    expect(fbQuery).toMatchObject({ frictionLevel: 0, applied: false });
    expect(ctrl.getSessionSnapshot(sid).thresholds.bash_shell).toBe(12_288);

    // Warm-cache fork inheritance: child inherits bumped T_read=36_864 & S1/S2 without mutating parent.
    ctrl.inherit('sess-child', sid);
    expect(ctrl.getSessionSnapshot('sess-child').thresholds.read_file).toBe(36_864);
    expect(ctrl.getSessionSnapshot('sess-child').thresholds.bash_shell).toBe(12_288);
    ctrl.clearSession('sess-child');
    expect(ctrl.getSessionSnapshot(sid).thresholds.read_file).toBe(36_864);

    // Conservative hysteresis decay: 4 consecutive matured clean wins (age >= 5) relax T_read
    // from 36_864 toward 24_576: floor(24576 + 0.75 * (36864 - 24576)) = 33_792, NEVER < B_c!
    const read50k = 'r'.repeat(70) + ('\n' + 'r'.repeat(70)).repeat(720);
    for (let i = 0; i < 4; i += 1) {
      const dec = ctrl.decideAdmission({
        sessionId: sid,
        toolName: 'read',
        toolArgs: { path: `src/huge-${i}.ts` },
        text: read50k,
      });
      expect(dec.admitStub).toBe(true);
      ctrl.recordStubAdmitted(sid, { handle: `S${10 + i}`, decision: dec, admittedBytes: 3_000 });
    }
    // Advance 5 steps so all 4 clean stubs mature (age >= 5).
    for (let k = 0; k < 5; k += 1) {
      ctrl.decideAdmission({
        sessionId: sid,
        toolName: 'read',
        toolArgs: { path: 'small.ts' },
        text: 'tiny',
      });
    }
    expect(ctrl.getSessionSnapshot(sid).thresholds.read_file).toBe(33_792);

    // 5. End-to-end extension test (adaptive mode without manual toolOutputMinBytes):
    //    tool_search stays exempt, subagent bash uses 8 KiB base, and expand_evidence callback bumps T_read.
    const store = new ContextStubStore();
    const extCtrl = new ToolAdmissionController();
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    createToolOutputAdmissionExtension({
      store,
      controller: extCtrl,
      resolveSessionKind: (id) => (id.startsWith('sub-') ? 'subagent' : 'main'),
      getSessionStrategyOverride: () => ({ toolOutputMode: 'stub' }),
      env: {},
    }).init({
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        handlers.set(event, fn);
      },
    } as never);
    const afterTool = handlers.get('after_tool_call')!;

    // tool_search (even 40 KiB) MUST stay exempt.
    expect(
      await afterTool(
        {
          toolCall: { id: 'tc-ts', name: 'tool_search' },
          args: { query: 'jira' },
          result: { content: [{ type: 'text', text: read50k }] },
          isError: false,
        },
        undefined,
        { sessionId: 'main-1', turnId: 't1', workspaceDir: '/repo' },
      ),
    ).toBeUndefined();

    // Subagent generic bash at 10 KiB (> 8 KiB subagent base, < 12 KiB main base) -> stubbed for sub-, raw for main-.
    const bash10k = makeNumberedPayload(135);
    expect(Buffer.byteLength(bash10k, 'utf8')).toBeGreaterThan(9_500);
    expect(Buffer.byteLength(bash10k, 'utf8')).toBeLessThan(11_500);
    expect(
      await afterTool(
        {
          toolCall: { id: 'tc-m-bash', name: 'bash' },
          args: { command: 'python3 script.py' },
          result: { content: [{ type: 'text', text: bash10k }] },
          isError: false,
        },
        undefined,
        { sessionId: 'main-1', turnId: 't1', workspaceDir: '/repo' },
      ),
    ).toBeUndefined();
    const subStub = await afterTool(
      {
        toolCall: { id: 'tc-s-bash', name: 'bash' },
        args: { command: 'python3 script.py' },
        result: { content: [{ type: 'text', text: bash10k }] },
        isError: false,
      },
      undefined,
      { sessionId: 'sub-1', turnId: 't1', workspaceDir: '/repo' },
    );
    expect(subStub).toBeDefined();

    // Main session 28 KiB read stubbed -> live expand_evidence in after_tool_call bumps T_read -> next 28 KiB read passes raw!
    const stubbedRead = (await afterTool(
      {
        toolCall: { id: 'tc-r1', name: 'read' },
        args: { path: 'src/big.ts' },
        result: { content: [{ type: 'text', text: read28k }] },
        isError: false,
      },
      undefined,
      { sessionId: 'main-1', turnId: 't1', workspaceDir: '/repo' },
    )) as { details: { context_stub: { handle: string } } };
    const handle = stubbedRead.details.context_stub.handle;
    expect(handle).toBe('S1');

    const expandTool = createExpandEvidenceTool(store);
    const expanded = await expandTool.impl.execute(
      { sessionId: 'main-1', turnId: 't1', workspaceDir: '/repo' } as never,
      { handle, offset: 26, limit: 250 },
    );
    await afterTool(
      {
        toolCall: { id: 'tc-exp1', name: EXPAND_EVIDENCE_TOOL_NAME },
        args: { handle, offset: 26, limit: 250 },
        result: expanded,
        isError: false,
      },
      undefined,
      { sessionId: 'main-1', turnId: 't1', workspaceDir: '/repo' },
    );
    expect(extCtrl.getSessionSnapshot('main-1').thresholds.read_file).toBeGreaterThan(24_576);
    expect(
      await afterTool(
        {
          toolCall: { id: 'tc-r2', name: 'read' },
          args: { path: 'src/big2.ts' },
          result: { content: [{ type: 'text', text: read28k }] },
          isError: false,
        },
        undefined,
        { sessionId: 'main-1', turnId: 't1', workspaceDir: '/repo' },
      ),
    ).toBeUndefined();
  });
});
