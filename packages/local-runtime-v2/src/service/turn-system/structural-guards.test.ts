import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { describe, expect, it } from 'vitest';

import {
  DENIED_REPEAT_BLOCKED_CODE,
  LOOP_STREAK_CROP_CUSTOM_TYPE,
  LOOP_STREAK_CROP_STRATEGY_VERSION,
  REPEAT_CALL_BLOCKED_CODE,
  STRUCTURAL_GUARD_NOTICE_CUSTOM_TYPE,
  StructuralGuardTracker,
  computeNormalizedToolOutputId,
  computeToolCallSignature,
  createStructuralGuardsExtension,
  isStructuralGuardsEnabled,
  planLoopStreakCrop,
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

  describe('generalized finalizeBatch cycle detection (k = 1..5)', () => {
    const runBatch = (tracker: StructuralGuardTracker, sessionId: string, label: string) => {
      tracker.recordAssistantStep(sessionId);
      tracker.afterToolCall(sessionId, {
        toolName: 'read',
        args: { path: `${label}.ts` },
        result: { content: [{ type: 'text', text: `body-${label}` }] },
        isError: false,
      });
      return tracker.finalizeBatch(sessionId);
    };

    it('triggers k=1 batch_repeat only at 3 consecutive identical batches and skips duplicate same-step notices', () => {
      const tracker = new StructuralGuardTracker();
      const multiBatch = (sessionId: string) => {
        tracker.recordAssistantStep(sessionId);
        // Two alternating calls in one batch avoid afterToolCall single-call repeat notice on step 3?
        // Actually afterToolCall notices individual call+output at 3, so test batch_repeat skipping duplicate.
        tracker.afterToolCall(sessionId, {
          toolName: 'read',
          args: { path: 'x.ts' },
          result: { content: [{ type: 'text', text: 'x' }] },
          isError: false,
        });
        return tracker.finalizeBatch(sessionId);
      };

      expect(multiBatch('k1')?.notice).toBeUndefined(); // A
      expect(multiBatch('k1')?.notice).toBeUndefined(); // A -> A (no false positive)
      const third = multiBatch('k1'); // A -> A -> A (afterToolCall already noticed this step)
      expect(third?.period).toBe(1);
      expect(third?.notice).toBeUndefined();
      // A 4th identical batch does not masquerade as a k=2 oscillation.
      const fourth = multiBatch('k1');
      expect(fourth?.period).toBe(1);
      expect(fourth?.stallEvent?.kind).not.toBe('oscillation');
    });

    it('deduplicates shifted rotations of an active k=2 cycle and re-arms after a break', () => {
      const stalls: StructuralStallEvent[] = [];
      const tracker = new StructuralGuardTracker({ onStructuralStall: (ev) => stalls.push(ev) });

      expect(runBatch(tracker, 'k2', 'a')?.notice).toBeUndefined();
      expect(runBatch(tracker, 'k2', 'b')?.notice).toBeUndefined();
      expect(runBatch(tracker, 'k2', 'a')?.notice).toBeUndefined();
      const hit1 = runBatch(tracker, 'k2', 'b');
      expect(hit1?.period).toBe(2);
      expect(hit1?.notice).toContain('A->B->A->B');
      expect(hit1?.notice).toContain('k=2');

      // Rotated shift B->A->B->A is the same cycle episode: deduplicated.
      expect(runBatch(tracker, 'k2', 'a')?.notice).toBeUndefined();
      expect(runBatch(tracker, 'k2', 'b')?.notice).toBeUndefined();
      expect(stalls.filter((s) => s.kind === 'oscillation')).toHaveLength(1);

      // Genuine break clears activeCycleKey and allows a new k=2 episode.
      expect(runBatch(tracker, 'k2', 'c')?.notice).toBeUndefined();
      expect(runBatch(tracker, 'k2', 'a')?.notice).toBeUndefined();
      expect(runBatch(tracker, 'k2', 'b')?.notice).toBeUndefined();
      expect(runBatch(tracker, 'k2', 'a')?.notice).toBeUndefined();
      const hit2 = runBatch(tracker, 'k2', 'b');
      expect(hit2?.period).toBe(2);
      expect(stalls.filter((s) => s.kind === 'oscillation')).toHaveLength(2);
    });

    it.each([
      [3, ['a', 'b', 'c'], 'A->B->C->A->B->C'],
      [3, ['a', 'a', 'b'], 'A->A->B->A->A->B'],
      [4, ['a', 'b', 'c', 'd'], 'A->B->C->D->A->B->C->D'],
      [5, ['a', 'b', 'c', 'd', 'e'], 'A->B->C->D->E->A->B->C->D->E'],
    ] as const)('detects primitive k=%i cycle %j', (expectedPeriod, pattern, expectedLabel) => {
      const tracker = new StructuralGuardTracker();
      const sequence = [...pattern, ...pattern];
      let last: ReturnType<StructuralGuardTracker['finalizeBatch']>;
      for (const [idx, item] of sequence.entries()) {
        last = runBatch(tracker, `cycle-${expectedPeriod}-${expectedLabel}`, item);
        if (idx < sequence.length - 1) {
          expect(last?.notice).toBeUndefined();
        }
      }
      expect(last?.period).toBe(expectedPeriod);
      expect(last?.stallEvent?.kind).toBe('oscillation');
      expect(last?.notice).toContain(`k=${expectedPeriod}`);
      expect(last?.notice).toContain(expectedLabel);
    });

    it('reports minimal period k=2 (not k=4) for A->B->A->B->A->B->A->B', () => {
      const tracker = new StructuralGuardTracker();
      const seq = ['a', 'b', 'a', 'b', 'a', 'b', 'a', 'b'];
      const results = seq.map((item) => runBatch(tracker, 'min-p', item));
      expect(results[3]?.period).toBe(2);
      expect(results[3]?.notice).toContain('k=2');
      // Steps 5..8 must not emit a bogus k=4 oscillation.
      for (let i = 4; i < results.length; i += 1) {
        expect(results[i]?.notice).toBeUndefined();
        expect(results[i]?.period).toBe(2);
      }
    });

    it('does not detect k=6 cycles outside the 10-batch sliding window', () => {
      const tracker = new StructuralGuardTracker();
      const seq = ['a', 'b', 'c', 'd', 'e', 'f', 'a', 'b', 'c', 'd', 'e', 'f'];
      for (const item of seq) {
        const res = runBatch(tracker, 'k6', item);
        expect(res?.stallEvent?.kind).not.toBe('oscillation');
        expect(res?.notice).toBeUndefined();
      }
    });
  });

  describe('dedicated denied-repeat breaker', () => {
    it('blocks the 3rd identical call after 2 trusted blockedBy=permission denials and resets on a new turn', async () => {
      const stalls: StructuralStallEvent[] = [];
      const tracker = new StructuralGuardTracker({ onStructuralStall: (ev) => stalls.push(ev) });
      const handlers = new Map<string, (...args: unknown[]) => unknown>();
      const ext = createStructuralGuardsExtension({
        tracker,
        getSessionStrategyOverride: () => ({ structuralGuards: true }),
        env: {},
      });
      ext.init({
        on: (event: string, fn: (...args: unknown[]) => unknown) => handlers.set(event, fn),
      } as never);

      const beforeTool = handlers.get('before_tool_call')!;
      const onStepEnd = handlers.get('on_step_end')!;
      const turnEnd = handlers.get('turn_end')!;
      const ctx1 = { sessionId: 's-perm', turnId: 'turn-1', workspaceDir: '/repo' };

      // Attempt 1: allowed by structural-guards, blocked by permission gate.
      expect(
        await beforeTool(
          { toolCall: { id: 'c1', name: 'bash' }, args: { command: 'rm -rf /x' } },
          undefined,
          ctx1,
        ),
      ).toBeUndefined();
      await onStepEnd(
        {
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'rm -rf /x' } }],
          },
          toolResults: [],
          blockedToolCalls: [{ toolCallId: 'c1', blockedBy: 'permission' }],
        },
        ctx1,
      );

      // Attempt 2: still allowed once, then denied by permission gate -> threshold reached.
      expect(
        await beforeTool(
          { toolCall: { id: 'c2', name: 'bash' }, args: { command: 'rm -rf /x' } },
          undefined,
          ctx1,
        ),
      ).toBeUndefined();
      await onStepEnd(
        {
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'rm -rf /x' } }],
          },
          toolResults: [],
          blockedToolCalls: [{ toolCallId: 'c2', blockedBy: 'permission' }],
        },
        ctx1,
      );
      expect(stalls.at(-1)?.kind).toBe('denied_repeat');

      // Attempt 3: short-circuited in before_tool_call with DENIED_REPEAT_BLOCKED (no blockedBy='permission').
      const verdict3 = (await beforeTool(
        { toolCall: { id: 'c3', name: 'bash' }, args: { command: 'rm -rf /x' } },
        undefined,
        ctx1,
      )) as { block?: boolean; reason?: string; blockedBy?: string };
      expect(verdict3.block).toBe(true);
      expect(verdict3.reason).toContain(DENIED_REPEAT_BLOCKED_CODE);
      expect(verdict3.blockedBy).toBeUndefined();

      // Different args remain unblocked.
      expect(
        await beforeTool(
          { toolCall: { id: 'c4', name: 'bash' }, args: { command: 'ls' } },
          undefined,
          ctx1,
        ),
      ).toBeUndefined();

      // Turn end clears per-turn denied streak so user can reconsider in turn 2.
      await turnEnd({}, ctx1);
      const ctx2 = { sessionId: 's-perm', turnId: 'turn-2', workspaceDir: '/repo' };
      expect(
        await beforeTool(
          { toolCall: { id: 'c5', name: 'bash' }, args: { command: 'rm -rf /x' } },
          undefined,
          ctx2,
        ),
      ).toBeUndefined();
    });

    it('breaks repeated typed denial codes even when output text/metadata varies and ignores spoofed/text denials', () => {
      const tracker = new StructuralGuardTracker();

      // Structured EACCES with changing text still triggers DENIED_REPEAT_BLOCKED on 3rd attempt.
      const r1 = tracker.afterToolCall('s-code', {
        toolName: 'read',
        args: { path: '/root/secret' },
        result: { content: [{ type: 'text', text: 'err 1' }], details: { errorCode: 'EACCES' } },
        isError: true,
        turnId: 't1',
      });
      expect(r1.deniedNotice).toBeUndefined();
      const r2 = tracker.afterToolCall('s-code', {
        toolName: 'read',
        args: { path: '/root/secret' },
        result: { content: [{ type: 'text', text: 'err 2' }], details: { errorCode: 'EACCES' } },
        isError: true,
        turnId: 't1',
      });
      expect(r2.deniedNotice).toContain(DENIED_REPEAT_BLOCKED_CODE);
      const b3 = tracker.beforeToolCall('s-code', {
        toolName: 'read',
        args: { path: '/root/secret' },
        turnId: 't1',
      });
      expect(b3.blocked).toBe(true);
      expect(b3.errorCode).toBe(DENIED_REPEAT_BLOCKED_CODE);

      // HTTP 403 also triggers.
      for (const n of [1, 2]) {
        tracker.afterToolCall('s-403', {
          toolName: 'web_fetch',
          args: { url: 'https://example.invalid/private' },
          result: { content: [{ type: 'text', text: `fail-${n}` }], details: { status: 403 } },
          isError: true,
          turnId: 't1',
        });
      }
      expect(
        tracker.beforeToolCall('s-403', {
          toolName: 'web_fetch',
          args: { url: 'https://example.invalid/private' },
          turnId: 't1',
        }).blocked,
      ).toBe(true);

      // False positives: plain text "Permission denied", spoofed details.blockedBy, or ENOENT/EXIT_1.
      for (let i = 0; i < 3; i += 1) {
        tracker.afterToolCall('s-fp', {
          toolName: 'bash',
          args: { command: 'cat x' },
          result: {
            content: [{ type: 'text', text: `Permission denied attempt ${i}` }],
            details: { blockedBy: 'permission', errorCode: 'ENOENT' },
          },
          isError: true,
          turnId: 't1',
        });
      }
      expect(
        tracker.beforeToolCall('s-fp', {
          toolName: 'bash',
          args: { command: 'cat x' },
          turnId: 't1',
        }).blocked,
      ).toBe(false);

      // Success clears prior denial streak for that exact call.
      tracker.recordDeniedCall('s-reset', { toolName: 'read', args: { path: 'a' }, blockedBy: 'permission', turnId: 't1' });
      tracker.afterToolCall('s-reset', {
        toolName: 'read',
        args: { path: 'a' },
        result: { content: [{ type: 'text', text: 'ok' }] },
        isError: false,
        turnId: 't1',
      });
      tracker.recordDeniedCall('s-reset', { toolName: 'read', args: { path: 'a' }, blockedBy: 'permission', turnId: 't1' });
      expect(
        tracker.beforeToolCall('s-reset', { toolName: 'read', args: { path: 'a' }, turnId: 't1' }).blocked,
      ).toBe(false);

      // Workspace mutation does NOT clear permission denials in the same turn.
      tracker.recordDeniedCall('s-mut', { toolName: 'bash', args: { command: 'sudo id' }, blockedBy: 'permission', turnId: 't1' });
      tracker.recordDeniedCall('s-mut', { toolName: 'bash', args: { command: 'sudo id' }, blockedBy: 'permission', turnId: 't1' });
      tracker.afterToolCall('s-mut', {
        toolName: 'edit',
        args: { file_path: '/repo/a.ts' },
        result: { content: [{ type: 'text', text: 'edited' }] },
        isError: false,
        workspaceDir: '/repo',
        turnId: 't1',
      });
      expect(
        tracker.beforeToolCall('s-mut', { toolName: 'bash', args: { command: 'sudo id' }, turnId: 't1' }).blocked,
      ).toBe(true);

      // Exempt polling tool IS still blocked when explicitly denied by permission.
      tracker.recordDeniedCall('s-poll-deny', { toolName: 'task_output', args: { task_id: 't1' }, blockedBy: 'permission', turnId: 't1' });
      tracker.recordDeniedCall('s-poll-deny', { toolName: 'task_output', args: { task_id: 't1' }, blockedBy: 'permission', turnId: 't1' });
      expect(
        tracker.beforeToolCall('s-poll-deny', { toolName: 'task_output', args: { task_id: 't1' }, turnId: 't1' }),
      ).toMatchObject({ blocked: true, errorCode: DENIED_REPEAT_BLOCKED_CODE });

      // Invalid threshold throws.
      expect(() => new StructuralGuardTracker({ deniedRepeatThreshold: 0 })).toThrow();
      expect(() => new StructuralGuardTracker({ deniedRepeatThreshold: 1.5 })).toThrow();
    });
  });

  describe('persistent loop_streak_crop', () => {
    const userMsg = (text: string): AgentMessage =>
      ({ role: 'user', content: [{ type: 'text', text }], timestamp: 0 }) as unknown as AgentMessage;

    const toolStep = (id: string, toolName: string, path: string, output: string, isError = false): AgentMessage[] => [
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id, name: toolName, arguments: { path } }],
        timestamp: 0,
      } as unknown as AgentMessage,
      {
        role: 'toolResult',
        toolCallId: id,
        toolName,
        content: [{ type: 'text', text: output }],
        details: { durationMs: id.length * 10 },
        isError,
        timestamp: 0,
      } as unknown as AgentMessage,
    ];

    const noticeMsg = (text = 'notice'): AgentMessage =>
      ({
        role: 'custom',
        customType: STRUCTURAL_GUARD_NOTICE_CUSTOM_TYPE,
        content: text,
        display: false,
        timestamp: 0,
      }) as unknown as AgentMessage;

    const assertValidPairing = (messages: readonly AgentMessage[]) => {
      for (let i = 0; i < messages.length; i += 1) {
        const msg = messages[i]!;
        if (msg.role === 'assistant' && Array.isArray(msg.content)) {
          const ids = msg.content
            .filter((b): b is { type: 'toolCall'; id: string } => (b as { type?: string }).type === 'toolCall')
            .map((b) => b.id);
          for (let j = 0; j < ids.length; j += 1) {
            const res = messages[i + 1 + j] as { role?: string; toolCallId?: string } | undefined;
            expect(res?.role).toBe('toolResult');
            expect(res?.toolCallId).toBe(ids[j]);
          }
        }
      }
    };

    it('crops k=1 runaway span at >=4 repeats, keeps first and latest step, skips transparent notices, and is idempotent', () => {
      const three: AgentMessage[] = [
        userMsg('investigate'),
        ...toolStep('c1', 'read', 'a.ts', 'same'),
        ...toolStep('c2', 'read', 'a.ts', 'same'),
        ...toolStep('c3', 'read', 'a.ts', 'same'),
      ];
      expect(planLoopStreakCrop(three, { timestamp: 100 })).toBeUndefined();

      const four: AgentMessage[] = [
        ...three,
        noticeMsg('[runtime-observation] repeated 3x'),
        ...toolStep('c4', 'read', 'a.ts', 'same'),
      ];
      const plan = planLoopStreakCrop(four, { timestamp: 1234 });
      expect(plan).toBeDefined();
      expect(plan!.period).toBe(1);
      expect(plan!.cycleCount).toBe(4);
      expect(plan!.croppedStepCount).toBe(2);
      expect(plan!.marker).toMatchObject({
        role: 'custom',
        customType: LOOP_STREAK_CROP_CUSTOM_TYPE,
        display: false,
        timestamp: 1234,
      });
      expect(plan!.metadata).toMatchObject({
        replacementId: plan!.replacementId,
        compactionMethod: 'tool_trim',
        strategyVersion: LOOP_STREAK_CROP_STRATEGY_VERSION,
        messagesBefore: four.length,
        messagesAfter: plan!.messages.length,
      });
      expect(Object.hasOwn(plan!.metadata, 'currentUserSourceIndex')).toBe(false);
      expect(Object.hasOwn(plan!.metadata, 'placedMarkerCount')).toBe(false);
      expect(plan!.messages[0]!.role).toBe('user');
      assertValidPairing(plan!.messages);
      // Idempotent on already-cropped canonical history (even with no prior tracker state).
      expect(planLoopStreakCrop(plan!.messages, { timestamp: 2000 })).toBeUndefined();
    });

    it.each([
      [2, ['a', 'b']],
      [3, ['a', 'b', 'c']],
      [4, ['a', 'b', 'c', 'd']],
      [5, ['a', 'b', 'c', 'd', 'e']],
    ] as const)('crops k=%i cycles at 3 full cycles and rejects 2 cycles', (k, pattern) => {
      const build = (cycles: number): AgentMessage[] => {
        const msgs: AgentMessage[] = [userMsg('start')];
        for (let c = 0; c < cycles; c += 1) {
          for (const [i, item] of pattern.entries()) {
            msgs.push(...toolStep(`c-${c}-${i}`, 'read', `${item}.ts`, `out-${item}`));
          }
        }
        return msgs;
      };

      expect(planLoopStreakCrop(build(2))).toBeUndefined();
      const threeCycles = build(3);
      const plan = planLoopStreakCrop(threeCycles, { timestamp: 999 });
      expect(plan).toBeDefined();
      expect(plan!.period).toBe(k);
      expect(plan!.cycleCount).toBe(3);
      expect(plan!.croppedStepCount).toBe(k);
      assertValidPairing(plan!.messages);
      expect(planLoopStreakCrop(plan!.messages)).toBeUndefined();
    });

    it('rejects k=6, changing outputs, exempt polling tools, user/non-loop boundaries, and incomplete tool pairs', () => {
      const k6: AgentMessage[] = [userMsg('start')];
      for (let c = 0; c < 3; c += 1) {
        for (const item of ['a', 'b', 'c', 'd', 'e', 'f']) {
          k6.push(...toolStep(`k6-${c}-${item}`, 'read', `${item}.ts`, item));
        }
      }
      expect(planLoopStreakCrop(k6)).toBeUndefined();

      const changingOutputs: AgentMessage[] = [
        userMsg('start'),
        ...toolStep('o1', 'read', 'a.ts', 'v1'),
        ...toolStep('o2', 'read', 'a.ts', 'v2'),
        ...toolStep('o3', 'read', 'a.ts', 'v3'),
        ...toolStep('o4', 'read', 'a.ts', 'v4'),
      ];
      expect(planLoopStreakCrop(changingOutputs)).toBeUndefined();

      const pollingOnly: AgentMessage[] = [
        userMsg('start'),
        ...toolStep('p1', 'task_output', 't1', 'running'),
        ...toolStep('p2', 'task_output', 't1', 'running'),
        ...toolStep('p3', 'task_output', 't1', 'running'),
        ...toolStep('p4', 'task_output', 't1', 'running'),
      ];
      expect(planLoopStreakCrop(pollingOnly)).toBeUndefined();

      const acrossUser: AgentMessage[] = [
        userMsg('start'),
        ...toolStep('u1', 'read', 'a.ts', 'same'),
        ...toolStep('u2', 'read', 'a.ts', 'same'),
        userMsg('try again'),
        ...toolStep('u3', 'read', 'a.ts', 'same'),
        ...toolStep('u4', 'read', 'a.ts', 'same'),
      ];
      expect(planLoopStreakCrop(acrossUser)).toBeUndefined();

      const incompletePair: AgentMessage[] = [
        userMsg('start'),
        ...toolStep('i1', 'read', 'a.ts', 'same'),
        ...toolStep('i2', 'read', 'a.ts', 'same'),
        ...toolStep('i3', 'read', 'a.ts', 'same'),
        {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'i4', name: 'read', arguments: { path: 'a.ts' } }],
          timestamp: 0,
        } as unknown as AgentMessage,
      ];
      expect(planLoopStreakCrop(incompletePair)).toBeUndefined();
    });

    it('emits durable replaceMessages in before_llm_call and supports fresh tracker persistence', async () => {
      const tracker = new StructuralGuardTracker();
      const handlers = new Map<string, (...args: unknown[]) => unknown>();
      const ext = createStructuralGuardsExtension({
        tracker,
        getSessionStrategyOverride: () => ({ structuralGuards: true }),
        env: {},
      });
      ext.init({
        on: (event: string, fn: (...args: unknown[]) => unknown) => handlers.set(event, fn),
      } as never);

      const canonical: AgentMessage[] = [
        userMsg('fix'),
        ...toolStep('e1', 'read', 'a.ts', 'same'),
        ...toolStep('e2', 'read', 'a.ts', 'same'),
        ...toolStep('e3', 'read', 'a.ts', 'same'),
        ...toolStep('e4', 'read', 'a.ts', 'same'),
      ];
      const decision = (await handlers.get('before_llm_call')!({
        sessionId: 's-crop',
        turnId: 't1',
        canonicalMessages: canonical,
        messages: canonical,
      })) as {
        type: string;
        messages?: AgentMessage[];
        metadata?: { compactionMethod?: string; strategyVersion?: string; replacementId?: string };
      };

      expect(decision.type).toBe('replaceMessages');
      expect(decision.metadata?.compactionMethod).toBe('tool_trim');
      expect(decision.metadata?.strategyVersion).toBe(LOOP_STREAK_CROP_STRATEGY_VERSION);
      expect(tracker.getSessionSnapshot('s-crop').cropCount).toBe(1);
      assertValidPairing(decision.messages!);

      // Calling again on the persisted cropped canonicalMessages is a no-op, even on a restarted tracker.
      const restartedHandlers = new Map<string, (...args: unknown[]) => unknown>();
      const restartedExt = createStructuralGuardsExtension({
        tracker: new StructuralGuardTracker(),
        getSessionStrategyOverride: () => ({ structuralGuards: true }),
        env: {},
      });
      restartedExt.init({
        on: (event: string, fn: (...args: unknown[]) => unknown) => restartedHandlers.set(event, fn),
      } as never);
      expect(
        await restartedHandlers.get('before_llm_call')!({
          sessionId: 's-crop',
          turnId: 't2',
          canonicalMessages: decision.messages,
          messages: decision.messages,
        }),
      ).toEqual({ type: 'continue' });

      // A brand-new 4-step runaway span after the crop marker triggers a second crop without dropping the first marker.
      const afterSecondLoop: AgentMessage[] = [
        ...decision.messages!,
        ...toolStep('e5', 'read', 'b.ts', 'same-b'),
        ...toolStep('e6', 'read', 'b.ts', 'same-b'),
        ...toolStep('e7', 'read', 'b.ts', 'same-b'),
        ...toolStep('e8', 'read', 'b.ts', 'same-b'),
      ];
      const second = (await restartedHandlers.get('before_llm_call')!({
        sessionId: 's-crop',
        turnId: 't2',
        canonicalMessages: afterSecondLoop,
        messages: afterSecondLoop,
      })) as { type: string; messages?: AgentMessage[] };
      expect(second.type).toBe('replaceMessages');
      const cropMarkers = (second.messages ?? []).filter(
        (m) =>
          m.role === 'custom' &&
          (m as { customType?: string }).customType === LOOP_STREAK_CROP_CUSTOM_TYPE,
      );
      expect(cropMarkers).toHaveLength(2);
      assertValidPairing(second.messages!);
    });
  });
});
