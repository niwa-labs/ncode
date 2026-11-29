import { describe, expect, it, vi } from 'vitest';
import type { CanonicalHistoryEnvelope } from '../sessions/representation/canonical-history-contract.js';
import { toCanonicalHistorySnapshotEntry } from '../messages/history/mutation/canonical-history-scanner.js';
import { resolveSideHistoryBoundary } from './side-history-boundary.js';

const user: CanonicalHistoryEnvelope = {
  message_id: 'msg-user',
  turn_id: 'turn',
  message: { role: 'user', content: 'question', timestamp: 1 },
};
const call: CanonicalHistoryEnvelope = {
  message_id: 'msg-call',
  turn_id: 'turn',
  message: {
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'tool', name: 'task_output', arguments: {} }],
    timestamp: 2,
  },
};
const result: CanonicalHistoryEnvelope = {
  message_id: 'msg-result',
  turn_id: 'turn',
  message: {
    role: 'toolResult',
    toolCallId: 'tool',
    toolName: 'task_output',
    content: [{ type: 'text', text: 'done' }],
    isError: false,
    timestamp: 3,
  },
};
function history(active: readonly CanonicalHistoryEnvelope[]) {
  return { active, activeGeneration: 0, snapshots: [], revision: 'r', activeSettled: false };
}

describe('side conversation history boundary', () => {
  it('exposes no boundary for an empty source', async () => {
    expect(await resolveSideHistoryBoundary(history([]))).toBeUndefined();
  });
  it('keeps a pinned prefix when later tool results arrive', async () => {
    expect(await resolveSideHistoryBoundary(history([user, call]))).toBe(user.message_id);
    expect(await resolveSideHistoryBoundary(history([user, call, result]), user.message_id)).toBe(
      user.message_id,
    );
    expect(await resolveSideHistoryBoundary(history([user, call, result]))).toBe(result.message_id);
  });
  it('rejects a pinned incomplete or missing boundary instead of choosing another', async () => {
    expect(
      await resolveSideHistoryBoundary(history([user, call, result]), call.message_id),
    ).toBeUndefined();
    expect(
      await resolveSideHistoryBoundary(history([user, call, result]), 'missing'),
    ).toBeUndefined();
  });
  it('finds the pinned prefix after compaction moves it to an archive without reading unrelated snapshots', async () => {
    const otherUser: CanonicalHistoryEnvelope = {
      message_id: 'msg-older',
      turn_id: 'turn-0',
      message: { role: 'user', content: 'older', timestamp: 0 },
    };
    const archived = {
      ...history([]),
      activeGeneration: 2,
      snapshots: [
        {
          generation: 0,
          fileName: 'g000000000000--older.jsonl',
          revision: 'r0',
          entries: [toCanonicalHistorySnapshotEntry(otherUser)],
        },
        {
          generation: 1,
          fileName: 'g000000000001--before.jsonl',
          revision: 'r1',
          entries: [user, call, result].map(toCanonicalHistorySnapshotEntry),
        },
      ],
    };
    const reader = vi.fn(async (snapshot: { fileName: string }) => {
      if (snapshot.fileName === 'g000000000001--before.jsonl') return [user, call, result];
      throw new Error(`unexpected read of ${snapshot.fileName}`);
    });
    expect(await resolveSideHistoryBoundary(archived, result.message_id, reader)).toBe(
      result.message_id,
    );
    expect(reader).toHaveBeenCalledTimes(1);
  });
  it('does not hide corrupt history by falling back to an older prefix', async () => {
    await expect(resolveSideHistoryBoundary(history([user, result]))).rejects.toThrow();
  });
});
