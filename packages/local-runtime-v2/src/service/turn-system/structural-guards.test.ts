import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  REPEAT_CALL_BLOCKED_CODE,
  STRUCTURAL_GUARD_NOTICE_CUSTOM_TYPE,
  StructuralGuardTracker,
  computeNormalizedToolOutputId,
  computeToolCallSignature,
  createStructuralGuardsExtension,
  isStructuralGuardsEnabled,
  stableJson,
  type StructuralStallEvent,
} from './structural-guards.js';

describe('Upgrade 2: Structural Guards & [budget] Footer', () => {
  it('is strictly opt-in behind --structural-guards or NCODE_STRUCTURAL_GUARDS=1', () => {
    expect(isStructuralGuardsEnabled(undefined, {})).toBe(false);
    expect(isStructuralGuardsEnabled({ contextMode: 'raw' }, {})).toBe(false);
    expect(isStructuralGuardsEnabled({ structuralGuards: true }, {})).toBe(true);
    expect(isStructuralGuardsEnabled(undefined, { NCODE_STRUCTURAL_GUARDS: '1' })).toBe(true);
    expect(isStructuralGuardsEnabled({ structuralGuards: false }, { NCODE_STRUCTURAL_GUARDS: '1' })).toBe(
      false,
    );
  });

  it('produces order-independent canonical call signatures and strips volatile result fields structurally', () => {
    const sig1 = computeToolCallSignature('read', { path: 'a.ts', start: 1, end: 50 });
    const sig2 = computeToolCallSignature('READ', { end: 50, path: 'a.ts', start: 1 });
    expect(sig1).toBe(sig2);
    expect(stableJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');

    const out1 = computeNormalizedToolOutputId({
      isError: false,
      content: [{ type: 'text', text: 'hello world' }],
      details: {
        durationMs: 12,
        pid: 1001,
        artifact: { path: '/tmp/spill-aaa.txt', size: 11 },
        exitCode: 0,
      },
    });
    const out2 = computeNormalizedToolOutputId({
      isError: false,
      content: [{ type: 'text', text: 'hello world' }],
      details: {
        durationMs: 987,
        pid: 9999,
        artifact: { path: '/tmp/spill-zzz.txt', size: 11 },
        exitCode: 0,
      },
    });
    const outDifferent = computeNormalizedToolOutputId({
      isError: true,
      content: [{ type: 'text', text: 'hello world' }],
      details: { exitCode: 1 },
    });
    expect(out1).toBe(out2);
    expect(out1).not.toBe(outDifferent);
  });

  it('emits positive observed-state notice on 3rd identical call+output and short-circuits 4th with REPEAT_CALL_BLOCKED', () => {
    const stalls: StructuralStallEvent[] = [];
    const tracker = new StructuralGuardTracker({
      onStructuralStall: (ev) => stalls.push(ev),
    });

    const args = { file_path: 'src/index.ts' };
    const result = { content: [{ type: 'text', text: 'const x = 1;' }], details: { durationMs: 5 } };

    // Steps 1 & 2: allowed without notice.
    for (let step = 1; step <= 2; step += 1) {
      tracker.recordAssistantStep('s1', { input: 1_000, cacheRead: 9_000 });
      expect(tracker.beforeToolCall('s1', { toolName: 'read', args }).blocked).toBe(false);
      const after = tracker.afterToolCall('s1', {
        toolName: 'read',
        args,
        result,
        isError: false,
        workspaceDir: '/repo',
        maxSteps: 60,
      });
      expect(after.notice).toBeUndefined();
      expect(after.budgetFooter).toBe(
        `[budget] step=${step}/60 edits=0 repeats=0 cache_hit=90%`,
      );
      tracker.finalizeBatch('s1');
    }

    // Step 3: 3rd identical (callId, outputId) -> notice injected!
    tracker.recordAssistantStep('s1', { input: 500, cacheRead: 9_500 });
    expect(tracker.beforeToolCall('s1', { toolName: 'read', args }).blocked).toBe(false);
    const after3 = tracker.afterToolCall('s1', {
      toolName: 'read',
      args,
      result,
      isError: false,
      workspaceDir: '/repo',
      maxSteps: 60,
    });
    expect(after3.notice).toContain('[runtime-observation]');
    expect(after3.notice).toContain('repeated 3x');
    expect(after3.notice).toContain('steps s1, s2, s3');
    expect(after3.budgetFooter).toBe('[budget] step=3/60 edits=0 repeats=1 cache_hit=95%');
    expect(stalls.at(-1)?.kind).toBe('repeat_notice');

    // Step 4: 4th unchanged callId -> short-circuited in beforeToolCall with REPEAT_CALL_BLOCKED!
    tracker.recordAssistantStep('s1');
    const before4 = tracker.beforeToolCall('s1', { toolName: 'read', args });
    expect(before4.blocked).toBe(true);
    expect(before4.errorCode).toBe(REPEAT_CALL_BLOCKED_CODE);
    expect(before4.reason).toContain(REPEAT_CALL_BLOCKED_CODE);
    expect(stalls.at(-1)?.kind).toBe('repeat_blocked');

    // Scratch /tmp write does NOT increment workspace edits or reset mutation epoch.
    tracker.afterToolCall('s1', {
      toolName: 'write',
      args: { file_path: '/tmp/scratch.py', content: 'print(1)' },
      result: { content: [{ type: 'text', text: 'ok' }] },
      isError: false,
      workspaceDir: '/repo',
    });
    expect(tracker.getSessionSnapshot('s1').repoMutationCount).toBe(0);
    expect(tracker.beforeToolCall('s1', { toolName: 'read', args }).blocked).toBe(true);

    // Real workspace edit advances mutation epoch -> subsequent re-read is allowed!
    tracker.afterToolCall('s1', {
      toolName: 'edit',
      args: { file_path: '/repo/src/index.ts', old_string: '1', new_string: '2' },
      result: { content: [{ type: 'text', text: 'edited' }] },
      isError: false,
      workspaceDir: '/repo',
    });
    expect(tracker.getSessionSnapshot('s1').repoMutationCount).toBe(1);
    expect(tracker.beforeToolCall('s1', { toolName: 'read', args }).blocked).toBe(false);
  });

  it('detects A -> B -> A -> B oscillation in the 10-batch sliding window', () => {
    const stalls: StructuralStallEvent[] = [];
    const tracker = new StructuralGuardTracker({
      onStructuralStall: (ev) => stalls.push(ev),
    });

    const runBatch = (toolName: string, path: string, output: string) => {
      tracker.recordAssistantStep('s-osc');
      tracker.afterToolCall('s-osc', {
        toolName,
        args: { path },
        result: { content: [{ type: 'text', text: output }] },
        isError: false,
      });
      return tracker.finalizeBatch('s-osc');
    };

    expect(runBatch('read', 'a.ts', 'A')?.notice).toBeUndefined(); // step 1: A
    expect(runBatch('grep', 'b.ts', 'B')?.notice).toBeUndefined(); // step 2: B
    expect(runBatch('read', 'a.ts', 'A')?.notice).toBeUndefined(); // step 3: A
    const fourth = runBatch('grep', 'b.ts', 'B'); // step 4: B -> A->B->A->B!
    expect(fourth?.notice).toContain('[runtime-observation]');
    expect(fourth?.notice).toContain('A->B->A->B');
    expect(fourth?.notice).toContain('s1, s2, s3, s4');
    expect(stalls.some((s) => s.kind === 'oscillation')).toBe(true);
  });

  it('exempts explicitly typed polling/status tools (task_output, wait, todo_read, todo_write)', () => {
    const tracker = new StructuralGuardTracker();
    for (const toolName of ['task_output', 'wait', 'todo_read', 'todo_write']) {
      for (let i = 1; i <= 6; i += 1) {
        tracker.recordAssistantStep('s-poll');
        expect(tracker.beforeToolCall('s-poll', { toolName, args: { id: 't1' } }).blocked).toBe(
          false,
        );
        const after = tracker.afterToolCall('s-poll', {
          toolName,
          args: { id: 't1' },
          result: { content: [{ type: 'text', text: 'running' }] },
          isError: false,
        });
        expect(after.exempt).toBe(true);
        expect(after.notice).toBeUndefined();
      }
    }
    expect(tracker.getSessionSnapshot('s-poll').repeatHits).toBe(0);
  });

  it('extension is a zero-overhead no-op when disabled and appends footer + notices when enabled', async () => {
    const handlersOff = new Map<string, (...args: unknown[]) => unknown>();
    const extOff = createStructuralGuardsExtension({
      getSessionStrategyOverride: () => ({ contextMode: 'raw' }),
      env: {},
    });
    extOff.init({
      on: (event: string, fn: (...args: unknown[]) => unknown) => handlersOff.set(event, fn),
    } as never);

    expect(
      await handlersOff.get('after_tool_call')!(
        {
          toolCall: { id: 'tc1', name: 'read' },
          args: { path: 'a.ts' },
          result: { content: [{ type: 'text', text: 'abc' }] },
          isError: false,
        },
        undefined,
        { sessionId: 's-off', turnId: 't1', workspaceDir: '/repo' },
      ),
    ).toBeUndefined();

    const handlersOn = new Map<string, (...args: unknown[]) => unknown>();
    const extOn = createStructuralGuardsExtension({
      getSessionStrategyOverride: () => ({ structuralGuards: true, maxSteps: 50 }),
      env: {},
    });
    extOn.init({
      on: (event: string, fn: (...args: unknown[]) => unknown) => handlersOn.set(event, fn),
    } as never);

    handlersOn.get('after_llm_call')!({
      sessionId: 's-on',
      turnId: 't1',
      message: { usage: { input: 2_000, cacheRead: 18_000 } },
    });
    const patch = (await handlersOn.get('after_tool_call')!(
      {
        toolCall: { id: 'tc1', name: 'read' },
        args: { path: 'a.ts' },
        result: { content: [{ type: 'text', text: 'file body' }] },
        isError: false,
      },
      undefined,
      { sessionId: 's-on', turnId: 't1', workspaceDir: '/repo' },
    )) as { content: { type: string; text: string }[] };

    expect(patch.content[0]!.text).toContain('file body');
    expect(patch.content[0]!.text).toContain('[budget] step=1/50 edits=0 repeats=0 cache_hit=90%');

    // Trigger oscillation via before_llm_call notice emission
    const beforeLlm = handlersOn.get('before_llm_call')!;
    const afterLlm = handlersOn.get('after_llm_call')!;
    const afterTool = handlersOn.get('after_tool_call')!;
    await beforeLlm({ sessionId: 's-on', turnId: 't1' }); // finalize batch 1 (A)

    const runStep = async (tool: string, path: string, out: string) => {
      afterLlm({ sessionId: 's-on', turnId: 't1', message: { usage: { input: 100, cacheRead: 900 } } });
      await afterTool(
        {
          toolCall: { id: `tc_${path}`, name: tool },
          args: { path },
          result: { content: [{ type: 'text', text: out }] },
          isError: false,
        },
        undefined,
        { sessionId: 's-on', turnId: 't1', workspaceDir: '/repo' },
      );
      return beforeLlm({ sessionId: 's-on', turnId: 't1' });
    };

    await runStep('grep', 'b.ts', 'B'); // batch 2 (B)
    await runStep('read', 'a.ts', 'file body'); // batch 3 (A)
    const oscDecision = (await runStep('grep', 'b.ts', 'B')) as {
      type: string;
      message?: { customType?: string; content?: string };
    };
    expect(oscDecision.type).toBe('appendMessage');
    expect(oscDecision.message?.customType).toBe(STRUCTURAL_GUARD_NOTICE_CUSTOM_TYPE);
    expect(oscDecision.message?.content).toContain('A->B->A->B');
  });

  it('recognizes edits inside symlinked workspaces as repo mutations (not scratch)', () => {
    const base = mkdtempSync(join(tmpdir(), 'ncode-symlink-ws-'));
    try {
      const realWorkspace = join(base, 'real-workspace');
      const linkWorkspace = join(base, 'link-workspace');
      mkdirSync(realWorkspace, { recursive: true });
      symlinkSync(realWorkspace, linkWorkspace, 'dir');

      const tracker = new StructuralGuardTracker();
      tracker.recordAssistantStep('s-sym');
      tracker.afterToolCall('s-sym', {
        toolName: 'edit',
        args: { path: join(linkWorkspace, 'src', 'add.mjs') },
        result: { content: [{ type: 'text', text: 'updated' }] },
        isError: false,
        workspaceDir: realWorkspace,
      });
      expect(tracker.getSessionSnapshot('s-sym').repoMutationCount).toBe(1);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
