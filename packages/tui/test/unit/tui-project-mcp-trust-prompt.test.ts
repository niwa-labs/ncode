import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { TuiProjectMcpTrustPrompt } from '../../src/tui/features/mcp/project-trust-prompt.js';
import type { TuiProjectMcpPreview } from '../../src/runtime/port.js';
import { TuiFeatureFlow } from '../../src/tui/controller/product/feature-flow.js';

const pendingPreview: TuiProjectMcpPreview = {
  root: '/workspace/demo',
  path: '/workspace/demo/.mcp.json',
  digest: 'd1',
  servers: [
    {
      name: 'repo-tools',
      transport: 'stdio',
      target: 'node',
      status: 'pending_approval',
      referencedEnvVars: ['REPO_TOKEN'],
      entryDigest: 'a'.repeat(64),
    },
    {
      name: 'docs',
      transport: 'http',
      target: 'https://docs.example.test',
      status: 'pending_approval',
      referencedEnvVars: [],
      entryDigest: 'b'.repeat(64),
      configChanged: true,
    },
  ],
};

function renderPrompt(prompt: TuiProjectMcpTrustPrompt): string {
  return stripVTControlCharacters(prompt.render(100).join('\n'));
}

describe('TuiProjectMcpTrustPrompt', () => {
  it('displays project path, pending servers, referenced env vars, and changed marker', () => {
    const prompt = new TuiProjectMcpTrustPrompt({
      projectPath: '/workspace/demo',
      configPath: '/workspace/demo/.mcp.json',
      pendingServers: pendingPreview.servers.map((s) => ({ ...s, entryDigest: s.entryDigest! })),
      onTrust: vi.fn(async () => undefined),
      onSkip: vi.fn(),
      requestRender: vi.fn(),
      maxRows: () => 40,
    });
    const text = renderPrompt(prompt);
    expect(text).toContain('Trust project MCP servers?');
    expect(text).toContain('2 PENDING');
    expect(text).toContain('/workspace/demo');
    expect(text).toContain('repo-tools');
    expect(text).toContain('REPO_TOKEN');
    expect(text).toContain('docs');
    expect(text).toContain('[changed]');
    expect(text).toContain('Trust & remember');
    expect(text).toContain('Skip for now');
  });

  it('supports Trust & remember (Enter/Y) and Skip for now (Down+Enter/N/Esc)', async () => {
    const onTrust = vi.fn(async () => undefined);
    const onSkip = vi.fn();
    const prompt = new TuiProjectMcpTrustPrompt({
      projectPath: '/workspace/demo',
      configPath: '/workspace/demo/.mcp.json',
      pendingServers: pendingPreview.servers.map((s) => ({ ...s, entryDigest: s.entryDigest! })),
      onTrust,
      onSkip,
      requestRender: vi.fn(),
      maxRows: () => 40,
    });
    prompt.handleInput('y');
    await vi.waitFor(() => expect(onTrust).toHaveBeenCalledTimes(1));
    expect(onTrust.mock.calls[0]?.[0]).toHaveLength(2);

    const skipPrompt = new TuiProjectMcpTrustPrompt({
      projectPath: '/workspace/demo',
      configPath: '/workspace/demo/.mcp.json',
      pendingServers: pendingPreview.servers.map((s) => ({ ...s, entryDigest: s.entryDigest! })),
      onTrust,
      onSkip,
      requestRender: vi.fn(),
      maxRows: () => 40,
    });
    skipPrompt.handleInput('\x1b[B');
    skipPrompt.handleInput('\r');
    expect(onSkip).toHaveBeenCalledTimes(1);

    skipPrompt.handleInput('\x1b');
    expect(onSkip).toHaveBeenCalledTimes(2);
  });
});

describe('TuiFeatureFlow.promptProjectMcpTrustIfNeeded', () => {
  function createFlow(initialPreview: TuiProjectMcpPreview | undefined) {
    let preview = initialPreview;
    const shown: unknown[] = [];
    const closed: unknown[] = [];
    const approveProjectMcp = vi.fn(async ({ serverName, expectedEntryDigest }) => {
      if (preview) {
        preview = {
          ...preview,
          servers: preview.servers.map((server) =>
            server.name === serverName && server.entryDigest === expectedEntryDigest
              ? { ...server, status: 'configured' as const }
              : server,
          ),
        };
      }
      return preview!;
    });
    const flow = new TuiFeatureFlow({
      runtime: {
        inspectProjectMcp: vi.fn(async () => preview),
        approveProjectMcp,
        revokeProjectMcp: vi.fn(async () => preview!),
      } as never,
      controller: {
        snapshot: () => ({ session: { sessionId: 's1', workspaceDir: '/workspace/demo' } }),
      } as never,
      surface: {
        show: vi.fn((panel) => shown.push(panel)),
        close: vi.fn((panel) => closed.push(panel)),
      } as never,
      surfaceHost: {} as never,
      editor: {} as never,
      transcript: {} as never,
      transcriptView: {} as never,
      workspaceDir: '/workspace/demo',
      defaultAgentName: 'mavis',
      terminalRows: () => 40,
      append: vi.fn(),
      setCompacting: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
      onNewSession: vi.fn(),
      onOpenSession: vi.fn(async () => undefined),
      onArchivedCurrentSession: vi.fn(async () => undefined),
      refreshAutocomplete: vi.fn(),
    });
    return {
      flow,
      shown,
      closed,
      approveProjectMcp,
      setPreview: (next: TuiProjectMcpPreview | undefined) => {
        preview = next;
      },
    };
  }

  it('shows nothing when there is no .mcp.json or no pending entries', async () => {
    const empty = createFlow(undefined);
    expect(await empty.flow.promptProjectMcpTrustIfNeeded('s1')).toBe(false);
    expect(empty.shown).toHaveLength(0);

    const approved = createFlow({
      ...pendingPreview,
      servers: pendingPreview.servers.map((s) => ({ ...s, status: 'configured' })),
    });
    expect(await approved.flow.promptProjectMcpTrustIfNeeded('s1')).toBe(false);
    expect(approved.shown).toHaveLength(0);
  });

  it('approves all pending servers by digest, suppresses repeat prompts, and re-prompts on edit', async () => {
    const harness = createFlow(pendingPreview);
    expect(await harness.flow.promptProjectMcpTrustIfNeeded('s1')).toBe(true);
    const prompt = harness.shown[0] as TuiProjectMcpTrustPrompt;
    expect(prompt).toBeInstanceOf(TuiProjectMcpTrustPrompt);

    // Trust & remember approves every pending server pinned to its exact digest.
    prompt.handleInput('\r');
    await vi.waitFor(() => expect(harness.closed).toHaveLength(1));
    expect(harness.approveProjectMcp).toHaveBeenCalledTimes(2);
    expect(harness.approveProjectMcp).toHaveBeenCalledWith({
      sessionId: 's1',
      workspaceRoot: '/workspace/demo',
      serverName: 'repo-tools',
      expectedEntryDigest: 'a'.repeat(64),
    });
    expect(harness.approveProjectMcp).toHaveBeenCalledWith({
      sessionId: 's1',
      workspaceRoot: '/workspace/demo',
      serverName: 'docs',
      expectedEntryDigest: 'b'.repeat(64),
    });

    // Next check with matching approved digests shows NOTHING.
    expect(await harness.flow.promptProjectMcpTrustIfNeeded('s1')).toBe(false);
    expect(harness.shown).toHaveLength(1);

    // Changing .mcp.json (new digest) resets to pending_approval and re-prompts!
    harness.setPreview({
      ...pendingPreview,
      digest: 'd2',
      servers: [
        {
          name: 'repo-tools',
          transport: 'stdio',
          target: 'node',
          status: 'pending_approval',
          referencedEnvVars: ['REPO_TOKEN'],
          entryDigest: 'c'.repeat(64),
          configChanged: true,
        },
      ],
    });
    expect(await harness.flow.promptProjectMcpTrustIfNeeded('s1')).toBe(true);
    expect(harness.shown).toHaveLength(2);
  });

  it('skips without approving and does not re-nag for the same digest set in the same session', async () => {
    const harness = createFlow(pendingPreview);
    expect(await harness.flow.promptProjectMcpTrustIfNeeded('s1')).toBe(true);
    const prompt = harness.shown[0] as TuiProjectMcpTrustPrompt;
    prompt.handleInput('n');
    expect(harness.closed).toHaveLength(1);
    expect(harness.approveProjectMcp).not.toHaveBeenCalled();
    expect(await harness.flow.promptProjectMcpTrustIfNeeded('s1')).toBe(false);
  });

  it('suppresses prompt when another modal/surface is active, when a turn is running, or when session changed during inspect', async () => {
    // Active surface (e.g. permission/question prompt)
    const activeSurfaceFlow = new TuiFeatureFlow({
      runtime: {
        inspectProjectMcp: vi.fn(async () => pendingPreview),
        approveProjectMcp: vi.fn(async () => pendingPreview),
      } as never,
      controller: {
        snapshot: () => ({ session: { sessionId: 's1', workspaceDir: '/workspace/demo' } }),
      } as never,
      surface: {
        show: vi.fn(),
        close: vi.fn(),
        isActive: () => true,
      } as never,
      surfaceHost: {} as never,
      editor: {} as never,
      transcript: {} as never,
      transcriptView: {} as never,
      workspaceDir: '/workspace/demo',
      defaultAgentName: 'mavis',
      terminalRows: () => 40,
      append: vi.fn(),
      setCompacting: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
      onNewSession: vi.fn(),
      onOpenSession: vi.fn(async () => undefined),
      onArchivedCurrentSession: vi.fn(async () => undefined),
      refreshAutocomplete: vi.fn(),
    });
    expect(await activeSurfaceFlow.promptProjectMcpTrustIfNeeded('s1')).toBe(false);

    // Active turn
    const activeTurnFlow = new TuiFeatureFlow({
      runtime: {
        inspectProjectMcp: vi.fn(async () => pendingPreview),
        approveProjectMcp: vi.fn(async () => pendingPreview),
      } as never,
      controller: {
        snapshot: () => ({
          session: { sessionId: 's1', workspaceDir: '/workspace/demo' },
          activeTurnId: 'turn-1',
        }),
      } as never,
      surface: { show: vi.fn(), close: vi.fn(), isActive: () => false } as never,
      surfaceHost: {} as never,
      editor: {} as never,
      transcript: {} as never,
      transcriptView: {} as never,
      workspaceDir: '/workspace/demo',
      defaultAgentName: 'mavis',
      terminalRows: () => 40,
      append: vi.fn(),
      setCompacting: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
      onNewSession: vi.fn(),
      onOpenSession: vi.fn(async () => undefined),
      onArchivedCurrentSession: vi.fn(async () => undefined),
      refreshAutocomplete: vi.fn(),
    });
    expect(await activeTurnFlow.promptProjectMcpTrustIfNeeded('s1')).toBe(false);

    // Session switched during async inspect
    let currentSessionId = 's1';
    const shown: unknown[] = [];
    const raceFlow = new TuiFeatureFlow({
      runtime: {
        inspectProjectMcp: vi.fn(async () => {
          currentSessionId = 's2';
          return pendingPreview;
        }),
        approveProjectMcp: vi.fn(async () => pendingPreview),
      } as never,
      controller: {
        snapshot: () => ({ session: { sessionId: currentSessionId, workspaceDir: '/workspace/demo' } }),
      } as never,
      surface: {
        show: vi.fn((p) => shown.push(p)),
        close: vi.fn(),
        isActive: () => false,
      } as never,
      surfaceHost: {} as never,
      editor: {} as never,
      transcript: {} as never,
      transcriptView: {} as never,
      workspaceDir: '/workspace/demo',
      defaultAgentName: 'mavis',
      terminalRows: () => 40,
      append: vi.fn(),
      setCompacting: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
      onNewSession: vi.fn(),
      onOpenSession: vi.fn(async () => undefined),
      onArchivedCurrentSession: vi.fn(async () => undefined),
      refreshAutocomplete: vi.fn(),
    });
    expect(await raceFlow.promptProjectMcpTrustIfNeeded('s1')).toBe(false);
    expect(shown).toHaveLength(0);
  });

  it('shows clean recovery message on daemon-wrapped MCP_PROJECT_CONFIG_CHANGED error', async () => {
    const prompt = new TuiProjectMcpTrustPrompt({
      projectPath: '/workspace/demo',
      configPath: '/workspace/demo/.mcp.json',
      pendingServers: pendingPreview.servers.map((s) => ({ ...s, entryDigest: s.entryDigest! })),
      onTrust: vi.fn(async () => {
        throw Object.assign(new Error('rejected'), {
          code: 'RUNTIME_REJECTED',
          data: { code: 'MCP_PROJECT_CONFIG_CHANGED', status: 409 },
        });
      }),
      onSkip: vi.fn(),
      requestRender: vi.fn(),
      maxRows: () => 40,
    });
    prompt.handleInput('y');
    await vi.waitFor(() =>
      expect(renderPrompt(prompt)).toContain('.mcp.json changed on disk'),
    );
  });
});
