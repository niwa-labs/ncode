import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runTuiExecCommand } from '../../src/cli/run-exec-command.js';

let dataDir: string;
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ncode-exec-config-notice-'));
});
afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function runExec(writeError: (value: string) => void): Promise<void> {
  await runTuiExecCommand('hello', {}, 'test', {
    resolveDataDir: async () => dataDir,
    createRuntime: vi.fn(async () => ({ adapter: {} })) as never,
    shutdownRuntime: vi.fn(async () => undefined) as never,
    runExec: vi.fn(async () => 0) as never,
    writeError,
  });
}

describe('exec configuration notice', () => {
  it('writes the notice to stderr when a section had to be reset', async () => {
    fs.writeFileSync(
      path.join(dataDir, 'config.yaml'),
      'sandbox:\n  enabled: false\n  filesystem:\n    policy:\n      mode: bogus\n',
    );
    const written: string[] = [];
    await runExec((value) => written.push(value));
    const output = written.join('');
    expect(output).toContain('the sandbox is off for this start');
    expect(output).toContain(`Fix ${path.join(dataDir, 'config.yaml')}`);
  });

  it('stays silent for a valid or missing config', async () => {
    const written: string[] = [];
    await runExec((value) => written.push(value));
    expect(written).toEqual([]);
  });
});
