import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runTuiAcpCommand } from '../../src/cli/run-acp-command.js';

let dataDir: string;
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ncode-acp-config-notice-'));
});
afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function runAcp(): Promise<{ stdout: string; stderr: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out: string[] = [];
  const err: string[] = [];
  stdout.on('data', (chunk: Buffer) => out.push(chunk.toString()));
  stderr.on('data', (chunk: Buffer) => err.push(chunk.toString()));
  await runTuiAcpCommand('test-version', {
    processRef: {
      stdin: new PassThrough(),
      stdout,
      stderr,
      once: vi.fn(),
      off: vi.fn(),
      exit: vi.fn(),
    },
    prepareDataDir: async () => dataDir,
    createRuntime: (async () => ({ adapter: {} })) as never,
    shutdownRuntime: async () => {},
    serve: (async () => {}) as never,
  });
  return { stdout: out.join(''), stderr: err.join('') };
}

describe('ACP configuration notice', () => {
  it('writes the notice to stderr, never to the protocol stream', async () => {
    fs.writeFileSync(path.join(dataDir, 'config.yaml'), 'plugins: nope\n');

    const { stdout, stderr } = await runAcp();

    expect(stderr).toContain('plugins could not be read');
    expect(stderr).toContain(`Fix ${path.join(dataDir, 'config.yaml')}`);
    expect(stderr.match(/Some settings in config\.yaml/g)).toHaveLength(1);
    expect(stdout).toBe('');
  });

  it('says the sandbox is off when the file cannot be read as a mapping', async () => {
    fs.writeFileSync(path.join(dataDir, 'config.yaml'), '- not\n- a mapping\n');

    const { stderr } = await runAcp();

    expect(stderr).toContain('the sandbox is off for this start');
  });

  it('stays silent for a valid or missing config', async () => {
    expect((await runAcp()).stderr).toBe('');
    fs.writeFileSync(path.join(dataDir, 'config.yaml'), 'logLevel: debug\n');
    expect((await runAcp()).stderr).toBe('');
  });

  it('reports and acknowledges an emptied config on stderr once', async () => {
    fs.writeFileSync(path.join(dataDir, 'config.yaml'), '');
    fs.writeFileSync(
      path.join(dataDir, '.config-state.json'),
      `${JSON.stringify({ hadUserSettings: true, lastUserSha256: 'abc' })}\n`,
    );

    const first = await runAcp();
    expect(first.stdout).toBe('');
    expect(first.stderr).toContain('The file is empty; all settings use defaults');

    const second = await runAcp();
    expect(second.stderr).toBe('');
  });
});
