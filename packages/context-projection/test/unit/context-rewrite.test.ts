import { describe, expect, it } from 'vitest';

import type { Entry, Seq } from '../../../durable-backend-sqlite-zstd/src/types.js';
import {
	COMPACTION_KIND,
	CONTEXT_REWRITE_KIND,
	ProjectionService,
	buildProjection,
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

describe('legacy mcode.context_rewrite entries', () => {
	it('are safely ignored during full and incremental projection without throwing or dropping segments', () => {
		const entries: Entry[] = [
			makeEntry(1, 0, 'e1', 'user', { text: 'Fix 401 auth' }),
			makeEntry(2, 0, 'e2', 'tool_result', { text: 'large grep 1' }),
			makeEntry(3, 0, 'rw1', CONTEXT_REWRITE_KIND, {
				mode: 'living',
				topology: 'nested_graph',
				blocks: [{ id: 'blk-1', content: 'legacy block' }],
				subtasks: [],
				keptEntryIds: ['e1'],
				cursorEntryId: 'e2',
				structurerSessionId: 'mvs_structurer_01',
			}),
			makeEntry(4, 0, 'e3', 'assistant', { text: 'continuing normally' }),
		];

		const full = buildProjection(entries);
		expect(full.segments.map((s) => s.entryId)).toEqual(['e1', 'e2', 'e3']);
		expect(full.compaction).toBeUndefined();
		expect(full.head).toBe(4);
		expect(full.usageAnchor).toBe('e3');

		const svc = new ProjectionService();
		for (const entry of entries) {
			const res = svc.apply({
				seq: entry.seq,
				head: entry.seq,
				entryCount: 1,
				entries: [entry],
			});
			if (entry.id === 'rw1') {
				expect(res.rebuilt).toBe(false);
				expect(res.delta).toEqual([]);
			}
		}
		expect(svc.manifest()).toEqual(full);
	});

	it('tolerates malformed legacy payloads and coexists safely with mcode.compaction', () => {
		const entries: Entry[] = [
			makeEntry(1, 0, 'e1', 'user', { text: 'u1' }),
			makeEntry(2, 0, 'rw_bad', CONTEXT_REWRITE_KIND, 'corrupt-legacy-payload'),
			makeEntry(3, 0, 'e2', 'assistant', { text: 'a1' }),
			makeEntry(4, 0, 'cmp1', COMPACTION_KIND, { summary: 'checkpoint', firstKeptEntryId: 'e2' }),
		];
		const manifest = buildProjection(entries);
		expect(manifest.compaction?.summary).toBe('checkpoint');
		expect(manifest.segments.map((s) => s.entryId)).toEqual(['e2']);
	});
});
