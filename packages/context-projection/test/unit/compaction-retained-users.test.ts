// Retained verbatim user messages on `mcode.compaction` checkpoints in the
// projection fold (`asCompactionPayload`, `foldEntry`, `buildProjection`, and
// `ProjectionService` / `ResumeCapsule`).

import { describe, expect, it } from 'vitest';

import {
	COMPACTION_KIND,
	ProjectionService,
	asCompactionPayload,
	buildProjection,
	readCompactionRetainedUserMessages,
} from '../../src/index.js';
import type { Entry, Seq } from '../../../durable-backend-sqlite-zstd/src/types.js';
import { commitOf, llmEntry } from './helpers.js';

function compactionWith(
	seq: number,
	ordinal: number,
	payload: Record<string, unknown>,
): Entry {
	return {
		id: `cp-${seq}-${ordinal}`,
		kind: COMPACTION_KIND,
		payload: payload as Entry['payload'],
		seq: seq as Seq,
		ordinal,
	};
}

describe('readCompactionRetainedUserMessages', () => {
	it('returns undefined without throwing on absent, null, empty, or malformed values', () => {
		for (const input of [
			undefined,
			null,
			'',
			'not-an-object',
			42,
			true,
			[],
			['   ', 123],
			{},
			{ head: [], tail: [], omittedCount: 0, omittedTokens: 0 },
			{ head: ['  '], tail: [null] },
		]) {
			expect(readCompactionRetainedUserMessages(input)).toBeUndefined();
		}
	});

	it('normalizes legacy flat string[] lists and un-elided objects (omittedCount === 0)', () => {
		expect(readCompactionRetainedUserMessages(['  first  ', 'second', ''])).toEqual({
			head: [],
			tail: ['first', 'second'],
			omittedCount: 0,
			omittedTokens: 0,
		});
		expect(
			readCompactionRetainedUserMessages({
				head: ['initial'],
				tail: ['recent'],
				omittedCount: 0,
				omittedTokens: 99,
			}),
		).toEqual({
			head: [],
			tail: ['initial', 'recent'],
			omittedCount: 0,
			omittedTokens: 0,
		});
	});

	it('preserves elided head+tail shape with floor-normalized positive omitted counts', () => {
		expect(
			readCompactionRetainedUserMessages({
				head: ['h1'],
				tail: ['t1', 't2'],
				omittedCount: 4.9,
				omittedTokens: 1200.7,
			}),
		).toEqual({
			head: ['h1'],
			tail: ['t1', 't2'],
			omittedCount: 4,
			omittedTokens: 1200,
		});
	});
});

describe('mcode.compaction retainedUserMessages in projection fold & capsule', () => {
	it('omits retainedUserMessages key when absent or malformed (backward-compatible shape)', () => {
		expect(asCompactionPayload({ summary: 's', firstKeptEntryId: 'e1' }, 'c1')).toEqual({
			summary: 's',
			firstKeptEntryId: 'e1',
		});
		expect(
			asCompactionPayload(
				{ summary: 's', firstKeptEntryId: 'e1', retainedUserMessages: 'foreign-noise' },
				'c1',
			),
		).toEqual({
			summary: 's',
			firstKeptEntryId: 'e1',
		});
		expect('retainedUserMessages' in asCompactionPayload({ summary: 's', firstKeptEntryId: 'e1' }, 'c1')).toBe(
			false,
		);
	});

	it('preserves retainedUserMessages identically across buildProjection, ProjectionService, and ResumeCapsule', () => {
		const retained = {
			head: ['Initial architecture rule'],
			tail: ['Latest constraint'],
			omittedCount: 2,
			omittedTokens: 450,
		};
		const u1 = llmEntry('pi.user', { text: 'cut' }, 1, 0);
		const u2 = llmEntry('pi.user', { text: 'kept' }, 2, 0);
		const cp = compactionWith(3, 0, {
			summary: 'Compacted summary',
			firstKeptEntryId: u2.id,
			retainedUserMessages: retained,
		});

		const oneShot = buildProjection([u1, u2, cp]);
		expect(oneShot.compaction).toEqual({
			summary: 'Compacted summary',
			firstKeptEntryId: u2.id,
			retainedUserMessages: retained,
		});

		const service = new ProjectionService();
		service.apply(commitOf(1, [u1]));
		service.apply(commitOf(2, [u2]));
		service.apply(commitOf(3, [cp]));
		expect(service.manifest()).toEqual(oneShot);

		const capsule = service.capsule();
		expect(capsule.compaction).toEqual(oneShot.compaction);

		const resumed = ProjectionService.fromCapsule(capsule, [u2, cp]);
		expect(resumed.manifest().compaction).toEqual(oneShot.compaction);
	});
});
