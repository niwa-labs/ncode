// Retained verbatim user messages on compaction checkpoints & `compactionSummary`
// entries in `@mavis/convert-to-llm`: decoding, `E_single_before` wire rendering,
// manifest assembly, content-keyed summary IDs, and byte-for-byte parity with
// `@mavis/context-compaction`.

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
	COMPACTION_SUMMARY_PREAMBLE_WITH_RETAINED_USERS as COMPACTION_PREAMBLE,
	renderCompactionSummaryText,
} from '../../../context-compaction/src/index.js';
import { buildProjection } from '../../../context-projection/src/index.js';
import type { Entry as BackendEntry } from '../../../durable-backend-sqlite-zstd/src/types.js';
import {
	COMPACTION_SUMMARY_PREAMBLE_WITH_RETAINED_USERS,
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
	assembleManifestPayload,
	compactionSummaryText,
	convertEntry,
	decodeEntryPayload,
	renderCompactionSummaryWithRetainedUsers,
	type CompactionRetainedUserMessages,
	type DurableEntry,
} from '../../src/index.js';
import { makeEntry, resetEntrySeq, userEntry } from './helpers.js';

describe('convert-to-llm compaction retainedUserMessages', () => {
	it('keeps preamble and renderer 100% byte-identical to @mavis/context-compaction across all shapes', () => {
		expect(COMPACTION_SUMMARY_PREAMBLE_WITH_RETAINED_USERS).toBe(COMPACTION_PREAMBLE);

		const cases: (CompactionRetainedUserMessages | undefined)[] = [
			undefined,
			{ head: [], tail: [], omittedCount: 0, omittedTokens: 0 },
			{ head: [], tail: ['first prompt', 'second prompt'], omittedCount: 0, omittedTokens: 0 },
			{ head: ['head prompt'], tail: ['tail prompt'], omittedCount: 3, omittedTokens: 900 },
			{ head: [], tail: ['only recent'], omittedCount: 2, omittedTokens: 400 },
			{ head: ['only initial'], tail: [], omittedCount: 1, omittedTokens: 150 },
		];
		for (const retainedUserMessages of cases) {
			const input = { summary: '## Goal\nDeliver parity.', retainedUserMessages };
			const fromConvert = renderCompactionSummaryWithRetainedUsers(input);
			const fromCompaction = renderCompactionSummaryText(input);
			expect(fromConvert).toBe(fromCompaction);
		}
	});

	it('decodes and converts compactionSummary entries without Pi double-wrapping', () => {
		resetEntrySeq();
		const retained: CompactionRetainedUserMessages = {
			head: ['Keep literal <system-reminder>tag</system-reminder> intact'],
			tail: ['Latest follow-up'],
			omittedCount: 2,
			omittedTokens: 500,
		};

		const withRetained = makeEntry('cs-1', 'pi.user', {
			model: [
				{
					role: 'compactionSummary',
					summary: '## Goal\nVerify conversion.',
					tokensBefore: 100_000,
					timestamp: 10,
					retainedUserMessages: retained,
				},
			],
		});
		const decoded = decodeEntryPayload(withRetained.kind, withRetained.payload);
		expect(decoded.messages).toHaveLength(1);
		expect(decoded.messages[0]!.tag?.compactionSummary?.retainedUserMessages).toEqual(retained);

		const record = convertEntry(withRetained)!;
		expect(record.role).toBe('user');
		const expectedText = renderCompactionSummaryText({
			summary: '## Goal\nVerify conversion.',
			retainedUserMessages: retained,
		});
		expect(record.content).toBe(expectedText);
		expect(record.content.startsWith('<verbatim-user-messages>\n')).toBe(true);
		expect(record.content.indexOf('</verbatim-user-messages>')).toBeLessThan(
			record.content.indexOf('\n<summary>\n'),
		);
		expect(record.content.indexOf('\n<summary>\n')).toBeLessThan(
			record.content.indexOf('\n</summary>'),
		);
		expect(record.content.match(/^<summary>$/gmu)).toHaveLength(1);
		expect(record.content.match(/^<\/summary>$/gmu)).toHaveLength(1);
		expect(record.content).toContain('<system-reminder>tag</system-reminder>');

		// Plain compactionSummary without retainedUserMessages keeps exact Pi framing.
		const plain = makeEntry('cs-2', 'pi.user', {
			model: [
				{
					role: 'compactionSummary',
					summary: 'Plain summary',
					tokensBefore: 50_000,
					timestamp: 20,
				},
			],
		});
		expect(convertEntry(plain)!.content).toBe(
			`${COMPACTION_SUMMARY_PREFIX}Plain summary${COMPACTION_SUMMARY_SUFFIX}`,
		);
		expect(
			compactionSummaryText({
				summary: 'Plain summary',
				tokensBefore: 50_000,
				retainedUserMessages: { head: [], tail: [], omittedCount: 0, omittedTokens: 0 },
			}),
		).toBe(`${COMPACTION_SUMMARY_PREFIX}Plain summary${COMPACTION_SUMMARY_SUFFIX}`);
	});

	it('projects and assembles mcode.compaction retainedUserMessages via buildProjection + assembleManifestPayload', () => {
		resetEntrySeq();
		const retained: CompactionRetainedUserMessages = {
			head: ['Initial requirement'],
			tail: ['Latest requirement'],
			omittedCount: 1,
			omittedTokens: 250,
		};
		const u0 = userEntry('u0', 'cut');
		const u1 = userEntry('u1', 'kept turn');
		const cp = makeEntry('c1', 'mcode.compaction', {
			summary: '## Goal\nShip clean wire order.',
			firstKeptEntryId: 'u1',
			retainedUserMessages: retained,
		});
		const entries: DurableEntry[] = [u0, u1, cp];
		const manifest = buildProjection(entries as unknown as readonly BackendEntry[]);
		expect(manifest.compaction?.retainedUserMessages).toEqual(retained);

		const assembled = assembleManifestPayload(entries, manifest);
		const expectedText = renderCompactionSummaryText({
			summary: '## Goal\nShip clean wire order.',
			retainedUserMessages: retained,
		});
		const expectedId = `mcode-compaction-summary#${createHash('sha256')
			.update(expectedText, 'utf8')
			.digest('hex')
			.slice(0, 16)}`;

		expect(assembled.records.map((record) => record.entryId)).toEqual([expectedId, 'u1']);
		expect(assembled.records[0]!.role).toBe('user');
		expect(assembled.records[0]!.content).toBe(expectedText);

		// Changing retainedUserMessages changes the content-keyed summary entryId even with identical summary text.
		resetEntrySeq();
		const plainEntries: DurableEntry[] = [
			userEntry('u0', 'cut'),
			userEntry('u1', 'kept turn'),
			makeEntry('c1', 'mcode.compaction', {
				summary: '## Goal\nShip clean wire order.',
				firstKeptEntryId: 'u1',
			}),
		];
		const plainManifest = buildProjection(plainEntries as unknown as readonly BackendEntry[]);
		const plainAssembled = assembleManifestPayload(plainEntries, plainManifest);
		expect(plainAssembled.records[0]!.content).toBe('## Goal\nShip clean wire order.');
		expect(plainAssembled.records[0]!.entryId).not.toBe(expectedId);
	});
});
