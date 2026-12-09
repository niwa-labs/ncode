import { describe, expect, it, vi } from 'vitest';

import type { CliService } from '@mavis/local-runtime-v2/cli-service';

import { createTuiProgram } from '../../src/cli/program.js';
import { TuiRuntimeAdapter } from '../../src/runtime/adapter.js';

describe('CLI & daemon forwarding for --context-mode and --stages', () => {
  it('forwards --context-mode and --stages from interactive, exec, and acp CLI commands', async () => {
    const launchTui = vi.fn(async () => undefined);
    const runExec = vi.fn(async () => undefined);
    const runAcp = vi.fn(async () => undefined);
    const program = createTuiProgram({
      version: '0.2.0',
      launchTui,
      runExec,
      runAcp,
      runLogin: vi.fn(async () => undefined),
      runLogout: vi.fn(async () => undefined),
      runUpdate: vi.fn(async () => undefined),
    });

    await program.parseAsync(['node', 'ncode', '--context-mode', 'fold', '--stages', 'track', 'fix bug']);
    expect(launchTui).toHaveBeenCalledWith(
      expect.objectContaining({
        initialPrompt: 'fix bug',
        contextStrategy: 'fold',
        stages: 'track',
      }),
    );

    await program.parseAsync(['node', 'ncode', 'exec', '--context-mode', 'raw', '--stages', 'off', 'do work']);
    expect(runExec).toHaveBeenCalledWith(
      'do work',
      expect.objectContaining({
        contextMode: 'raw',
        stages: 'off',
      }),
    );

    await program.parseAsync(['node', 'ncode', 'acp', '--context-mode', 'fold', '--stages', 'track']);
    expect(runAcp).toHaveBeenCalledWith(
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      false,
      false,
      'fold',
      'track',
    );
  });

  it('forwards contextStrategy and stages through TuiRuntimeAdapter.createSession and sendMessage', async () => {
    const createSession = vi.fn(async (req: Record<string, unknown>) => ({
      sessionId: 'sess-rpc-1',
      session: {
        sessionId: 'sess-rpc-1',
        agentName: 'minimax',
        workspaceDir: req.workspaceDir as string,
      },
    }));
    const sendMessage = vi.fn(async () => ({
      ok: true as const,
      source: (async function* () {})(),
    }));
    const listModels = vi.fn(async () => ({ models: [] }));
    const cliService = {
      createSession,
      sendMessage,
      listModels,
    } as unknown as CliService;

    const adapter = new TuiRuntimeAdapter(cliService, {
      contextStrategy: 'fold',
      stages: 'track',
    });

    await adapter.createSession({ workspaceDir: '/tmp/ws' });
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceDir: '/tmp/ws',
        contextMode: 'fold',
        stages: 'track',
      }),
    );

    for await (const _ of adapter.sendMessage({ id: 'sess-rpc-1', content: 'hi' })) {
      // drain
    }
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'sess-rpc-1',
        content: 'hi',
        contextMode: 'fold',
        stages: 'track',
      }),
      expect.anything(),
    );
  });
});
