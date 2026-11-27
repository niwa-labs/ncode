import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { readConfigNotice } from '../src/config-notice.js';

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function dataDirWith(config?: string): string {
	const dir = mkdtempSync(join(tmpdir(), 'mcoded-config-notice-'));
	roots.push(dir);
	if (config !== undefined) writeFileSync(join(dir, 'config.yaml'), config);
	return dir;
}

describe('daemon configuration notice', () => {
	it('describes a reset section, so the daemon log shows it', () => {
		const dir = dataDirWith('sandbox:\n  enabled: false\n  bogusKey: 1\nplugins: nope\n');

		const notice = readConfigNotice(dir);

		expect(notice).toContain('sandbox settings were invalid');
		expect(notice).toContain('plugins could not be read');
		expect(notice).toContain(join(dir, 'config.yaml'));
	});

	it('has nothing to say for a valid or missing config', () => {
		expect(readConfigNotice(dataDirWith('logLevel: debug\n'))).toBeUndefined();
		expect(readConfigNotice(dataDirWith())).toBeUndefined();
	});

	it('never throws', () => {
		expect(
			readConfigNotice('/anywhere', () => {
				throw new Error('boom');
			}),
		).toBeUndefined();
	});
});
