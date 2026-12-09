import { describe, expect, it, vi } from 'vitest';

import { LocalPermissionApprovalService } from '../approval.service.js';
import type { LocalPermissionRuleStore } from '../rules/rules.js';
import type { LocalPermissionRequestInput } from './permission-request-helpers.js';

function createDeferred(): { promise: Promise<void>; resolve: () => void; reject: (err: unknown) => void } {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function askInput(
  id: string,
  overrides: Partial<LocalPermissionRequestInput> = {},
): LocalPermissionRequestInput {
  return {
    sessionId: 'sess-1',
    agentName: 'ncode',
    turnId: `turn-${id}`,
    toolName: 'bash',
    ruleContents: [`echo ${id}`],
    reason: `Approval needed for ${id}`,
    ...overrides,
  };
}

describe('LocalPermissionApprovalService batch reply concurrency guard', () => {
  it('claims overlapping batch request ids atomically so concurrent replies claim each id at most once', async () => {
    const firstPersistGate = createDeferred();
    const persistedUpdates: Array<{ behavior: string; rule: string }> = [];
    let persistCount = 0;

    const permissionRules = {
      applyUpdate: vi.fn(async (update: { behavior?: string; rules?: Array<{ rule_content?: string }> }) => {
        persistCount += 1;
        const callIndex = persistCount;
        persistedUpdates.push({
          behavior: String(update.behavior ?? ''),
          rule: String(update.rules?.[0]?.rule_content ?? ''),
        });
        if (callIndex === 1) {
          await firstPersistGate.promise;
        }
      }),
    } as unknown as LocalPermissionRuleStore;

    const service = new LocalPermissionApprovalService({
      agentName: 'ncode',
      nowMs: () => 1_000,
      permissionRules,
      publishGlobalEvent: vi.fn(),
    });

    const reqA = service.begin(askInput('a'));
    const reqB = service.begin(askInput('b'));
    const reqC = service.begin(askInput('c'));

    // Client 1 starts replying to [A, B] and suspends on A's rule persistence.
    const batch1Promise = service.reply([reqA.requestId, reqB.requestId], 'allowOnce');

    // Before batch 1 finishes A, B must already be owned by batch 1 and hidden from listPending.
    expect(service.listPending().map((item) => item.requestId)).toEqual([reqC.requestId]);

    // Client 2 concurrently replies to [B, C] (overlapping B, distinct C) and Client 3 repeats [A, B].
    const batch2Promise = service.reply([reqB.requestId, reqC.requestId], 'deny');
    const batch3Promise = service.reply([reqA.requestId, reqB.requestId], 'allowAlways');

    // Dismissing B while owned by batch 1 must not steal it.
    expect(service.dismiss(reqB.requestId)).toBe(false);

    firstPersistGate.resolve();
    const [batch1, batch2, batch3] = await Promise.all([batch1Promise, batch2Promise, batch3Promise]);

    expect(batch1).toEqual({
      processed: [reqA.requestId, reqB.requestId],
      skipped: [],
    });
    expect(batch2).toEqual({
      processed: [reqC.requestId],
      skipped: [reqB.requestId],
    });
    expect(batch3).toEqual({
      processed: [],
      skipped: [reqA.requestId, reqB.requestId],
    });

    await expect(reqA.promise).resolves.toBe('allowOnce');
    await expect(reqB.promise).resolves.toBe('allowOnce');
    await expect(reqC.promise).resolves.toBe('deny');

    // Each request id was persisted exactly once.
    expect(persistedUpdates).toHaveLength(3);
    expect(persistedUpdates).toEqual([
      { behavior: 'allow', rule: 'echo a' },
      { behavior: 'deny', rule: 'echo c' },
      { behavior: 'allow', rule: 'echo b' },
    ]);
    expect(service.listPending()).toEqual([]);
  });

  it('deduplicates repeated request ids within the same batch reply', async () => {
    const applyUpdate = vi.fn(async () => {});
    const service = new LocalPermissionApprovalService({
      agentName: 'ncode',
      nowMs: () => 1_000,
      permissionRules: { applyUpdate } as unknown as LocalPermissionRuleStore,
      publishGlobalEvent: vi.fn(),
    });

    const reqA = service.begin(askInput('dup'));
    const result = await service.reply([reqA.requestId, reqA.requestId], 'allowAlways');

    expect(result).toEqual({
      processed: [reqA.requestId],
      skipped: [reqA.requestId],
    });
    await expect(reqA.promise).resolves.toBe('allowAlways');
    expect(applyUpdate).toHaveBeenCalledTimes(1);
  });

  it('continues settling remaining claimed requests when persistence fails on an earlier item', async () => {
    let calls = 0;
    const applyUpdate = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('disk full');
    });
    const service = new LocalPermissionApprovalService({
      agentName: 'ncode',
      nowMs: () => 1_000,
      permissionRules: { applyUpdate } as unknown as LocalPermissionRuleStore,
      publishGlobalEvent: vi.fn(),
    });

    const reqA = service.begin(askInput('fail-first'));
    const reqB = service.begin(askInput('succeed-second'));

    const result = await service.reply([reqA.requestId, reqB.requestId], 'allowOnce');

    expect(result).toEqual({
      processed: [reqB.requestId],
      skipped: [],
    });
    await expect(reqA.promise).resolves.toBe('deny');
    await expect(reqB.promise).resolves.toBe('allowOnce');
    expect(service.listPending()).toEqual([]);
  });
});
