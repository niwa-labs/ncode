import { describe, expect, it } from 'vitest';

import type { Entry, Seq } from '../../../durable-backend-sqlite-zstd/src/types.js';
import {
	COMPACTION_KIND,
	CONTEXT_REWRITE_KIND,
	ProjectionService,
	buildProjection,
	type ContextRewritePayload,
} from '../../src/index.js';

function makeEntry(seq: number, ordinal: number, id: string, kind: string, payload: unknown): Entry {
	return {
		id,
		seq: seq as Seq,
		ordinal,
		kind,
		payload,
		createdAtMs: seq * 1000,
	};
}

describe('mcode.context_rewrite projection semantics', () => {
	it('keeps non-contiguous keptEntryIds + live tail after cursorEntryId and matches full replay', () => {
		const rewritePayload: ContextRewritePayload = {
			mode: 'living',
			topology: 'nested_graph',
			blocks: [
				{
					id: 'blk-1',
					title: 'Subtask Graph',
					content: '{"epics":[]}',
					stepRange: ['e2', 'e4'],
				},
			],
			subtasks: [
				{ id: 'T1', title: 'Inspect auth', status: 'done', files: ['src/auth.ts'] },
				{ id: 'T2', parentId: 'T1', title: 'Patch 401 regex', status: 'in_progress', dependsOn: ['T1'] },
			],
			keptEntryIds: ['e1', 'e3'], // e1 = anchored user msg, e3 = must_keep step; e2 & e4 dropped
			cursorEntryId: 'e4', // e5 arrived mid-flight while structurer ran -> kept as live tail!
			structurerSessionId: 'mvs_structurer_01',
			tokensBefore: 18_500,
			tokensAfter: 4_200,
			structurerUsedTokens: 19_000,
			structurerContextWindowTokens: 200_000,
			flushCount: 1,
			workerCompactionStrategy: 'structured_graph',
			thinkerCompactionStrategy: 'wire_verbatim',
			toolProtocol: 'unified_f3',
			createdAtMs: 6_000,
		};

		const entries: Entry[] = [
			makeEntry(1, 0, 'e1', 'user', { text: 'Fix 401 auth' }),
			makeEntry(2, 0, 'e2', 'tool_result', { text: 'large grep 1' }),
			makeEntry(3, 0, 'e3', 'tool_result', { text: 'critical errors.ts read' }),
			makeEntry(4, 0, 'e4', 'tool_result', { text: 'noisy build log' }),
			makeEntry(5, 0, 'e5', 'tool_result', { text: 'live tail tool after snapshot' }),
			makeEntry(6, 0, 'rw1', CONTEXT_REWRITE_KIND, rewritePayload),
			makeEntry(7, 0, 'e6', 'assistant', { text: 'applying edit now' }),
		];

		const full = buildProjection(entries);
		expect(full.segments.map((s) => s.entryId)).toEqual(['e1', 'e3', 'e5', 'e6']);
		expect(full.compaction).toBeUndefined();
		expect(full.contextRewrite?.entryId).toBe('rw1');
		expect(full.contextRewrite?.mode).toBe('living');
		expect(full.contextRewrite?.topology).toBe('nested_graph');
		expect(full.contextRewrite?.structurerSessionId).toBe('mvs_structurer_01');
		expect(full.contextRewrite?.subtasks).toHaveLength(2);
		expect(full.contextRewrite?.workerCompactionStrategy).toBe('structured_graph');
		expect(full.contextRewrite?.thinkerCompactionStrategy).toBe('wire_verbatim');
		expect(full.contextRewrite?.toolProtocol).toBe('unified_f3');

		// Incremental service must produce identical manifest to full replay
		const svc = new ProjectionService();
		for (const entry of entries) {
			const res = svc.apply({
				seq: entry.seq,
				head: entry.seq,
				entryCount: 1,
				entries: [entry],
			});
			if (entry.id === 'rw1') {
				expect(res.rebuilt).toBe(true);
			}
		}
		expect(svc.manifest()).toEqual(full);

		// Capsule preserves contextRewrite across restarts
		const cap = svc.capsule();
		expect(cap.contextRewrite?.entryId).toBe('rw1');
		expect(cap.contextRewrite?.structurerSessionId).toBe('mvs_structurer_01');
	});

	it('lets newer mcode.compaction supersede mcode.context_rewrite and vice versa', () => {
		const rewrite1: ContextRewritePayload = {
			mode: 'shelf',
			topology: 'dag',
			blocks: [{ id: 'ep1', content: 'block 1' }],
			subtasks: [{ id: 'T1', title: 'Step 1', status: 'done' }],
			keptEntryIds: ['e1'],
			cursorEntryId: 'e2',
			structurerSessionId: 'mvs_structurer_02',
		};
		const entries: Entry[] = [
			makeEntry(1, 0, 'e1', 'user', { text: 'u1' }),
			makeEntry(2, 0, 'e2', 'tool_result', { text: 't1' }),
			makeEntry(3, 0, 'rw1', CONTEXT_REWRITE_KIND, rewrite1),
			makeEntry(4, 0, 'e3', 'assistant', { text: 'a1' }),
			makeEntry(5, 0, 'cmp1', COMPACTION_KIND, { summary: 'emergency overflow summary', firstKeptEntryId: 'e3' }),
		];
		const m1 = buildProjection(entries);
		expect(m1.compaction?.summary).toBe('emergency overflow summary');
		expect(m1.contextRewrite).toBeUndefined();
		expect(m1.segments.map((s) => s.entryId)).toEqual(['e3']);

		// Later context_rewrite supersedes compaction cleanly
		const m2 = buildProjection([
			...entries,
			makeEntry(6, 0, 'e4', 'user', { text: 'follow up' }),
			makeEntry(7, 0, 'rw2', CONTEXT_REWRITE_KIND, {
				...rewrite1,
				mode: 'living',
				keptEntryIds: ['e4'],
				cursorEntryId: 'e3',
			}),
		]);
		expect(m2.compaction).toBeUndefined();
		expect(m2.contextRewrite?.entryId).toBe('rw2');
		expect(m2.segments.map((s) => s.entryId)).toEqual(['e4']);
	});
});
