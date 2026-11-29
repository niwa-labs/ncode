import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runTuiExecCommand } from '../../src/cli/run-exec-command.js';
import { loadTuiRuntimeConfig } from '../../src/headless/config.js';
import { TuiExecError } from '../../src/headless/exit-policy.js';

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

  it('reports and acknowledges a pending config reset once across consecutive exec runs', async () => {
    fs.writeFileSync(
      path.join(dataDir, '.config-state.json'),
      `${JSON.stringify({ hadUserSettings: true, lastUserSha256: 'abc' })}\n`,
    );
    fs.writeFileSync(path.join(dataDir, '.config-reset-pending'), 'reset-tok-1\n');

    const first: string[] = [];
    await runExec((value) => first.push(value));
    expect(first.join('')).toContain('Settings in config.yaml were lost.');

    const second: string[] = [];
    await runExec((value) => second.push(value));
    expect(second).toEqual([]);
  });
});

describe('explicit exec --config', () => {
  it('rejects a section it cannot use instead of running with defaults', async () => {
    const file = path.join(dataDir, 'ci.yaml');
    fs.writeFileSync(file, 'plugins: nope\n');

    const failure = await loadTuiRuntimeConfig(file, { dataDir }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(TuiExecError);
    expect(failure).toMatchObject({
      kind: 'config',
      message: expect.stringContaining('Config has invalid settings'),
      cause: { code: 'CONFIG_SECTION_INVALID' },
    });
  });

  it('stops for an invalid sandbox section even when it asks for the sandbox', async () => {
    const file = path.join(dataDir, 'ci.yaml');
    fs.writeFileSync(file, 'sandbox:\n  enabled: true\n  bogusKey: 1\n');

    await expect(loadTuiRuntimeConfig(file, { dataDir })).rejects.toMatchObject({
      kind: 'config',
      message: expect.stringContaining('Invalid sandbox settings'),
    });
  });

  it('still loads a valid file', async () => {
    const file = path.join(dataDir, 'ci.yaml');
    fs.writeFileSync(file, 'logLevel: debug\n');

    await expect(loadTuiRuntimeConfig(file, { dataDir })).resolves.toMatchObject({
      logLevel: 'debug',
      configIssues: [],
    });
  });
});
