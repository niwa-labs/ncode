import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  PermissionEngine,
  createToolPermissionContext,
  registerDefaultCheckers,
} from '@mavis/permission';

import type { SessionAgentDefinition } from '../../../src/service/session-system/index.js';
import {
  AgentHostTurnCapabilityLifecycle,
  pluginAgentKey,
  type AgentHostTurnCapabilityView,
  type AgentHostTurnPluginAgent,
} from '@mavis/harness';
import { LocalTurnPermissionGate } from '../../../../harness/src/agent-host/runner/policy/local-turn-permission-gate.js';
import { pluginReadGrantSources } from '../../../src/service/turn-system/runtime/plugin-grant-sources.js';
import {
  MAX_LINEAGE_DEPTH,
  backgroundTaskOutputGrantSource,
  compactionSnapshotGrantSource,
  createSessionReadableGrantResolver,
  pluginAgentPackageGrantSource,
  pluginSkillGrantSource,
  runtimeWorkspaceGrantSource,
  toolOutputGrantSource,
  type SessionReadableGrantSessionView,
} from '../../../src/service/turn-system/runtime/session-readable-grants.js';

function capabilityView(
  overrides: Partial<AgentHostTurnCapabilityView> = {},
): AgentHostTurnCapabilityView {
  return {
    revision: 'rev-1',
    plugins: [],
    skills: [],
    runtimeTools: [],
    runtimeToolBindings: [],
    ...overrides,
  };
}

function pluginAgent(overrides: Partial<AgentHostTurnPluginAgent> = {}): AgentHostTurnPluginAgent {
  return {
    name: 'acme:reviewer',
    sourceKind: 'local',
    scopedName: 'acme:reviewer',
    pluginName: 'acme',
    agentName: 'reviewer',
    sourceFormat: 'minimax',
    origin: 'local',
    packageDigest: 'digest-1',
    pluginRoot: '/data/v2/plugins/acme',
    description: 'Reviewer',
    systemPrompt: 'Review code',
    ...overrides,
  };
}

describe('session readable grants', () => {
  describe('lineage BFS', () => {
    it('walks parentSessionId up to MAX_LINEAGE_DEPTH (8) and stops before depth 9', async () => {
      // Build chain s0 -> s1 -> ... -> s10 (s8 is depth 8, s9 is depth 9).
      const nodes = new Map<string, SessionReadableGrantSessionView>();
      for (let i = 0; i < 10; i++) {
        nodes.set(`s${i}`, { parentSessionId: `s${i + 1}` });
      }
      const loadSession = vi.fn(async (id: string) => nodes.get(id));
      let seenLineage: readonly string[] = [];
      const resolve = createSessionReadableGrantResolver({
        loadSession,
        sources: [
          {
            kind: 'tool-outputs',
            resolve: ({ lineage }) => {
              seenLineage = lineage;
              return lineage.map((id) => `/grants/${id}`);
            },
          },
        ],
      });

      expect(MAX_LINEAGE_DEPTH).toBe(8);
      const granted = await resolve('s0');
      expect(seenLineage).toEqual(['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7', 's8']);
      expect(seenLineage).not.toContain('s9');
      expect(loadSession).not.toHaveBeenCalledWith('s8');
      expect(granted).toHaveLength(9);
    });

    it('guards against self-cycles, mutual cycles, and diamond graphs', async () => {
      const nodes = new Map<string, SessionReadableGrantSessionView>([
        ['child', { parentSessionId: 'mid-a', sideChatOrigin: { mainSessionId: 'mid-b' } }],
        ['mid-a', { parentSessionId: 'root', sideChatOrigin: { mainSessionId: 'child' } }],
        ['mid-b', { parentSessionId: 'root', sideChatOrigin: { mainSessionId: 'mid-b' } }],
        ['root', { parentSessionId: 'child' }],
      ]);
      const loadSession = vi.fn(async (id: string) => nodes.get(id));
      let seenLineage: readonly string[] = [];
      const resolve = createSessionReadableGrantResolver({
        loadSession,
        sources: [
          {
            kind: 'tool-outputs',
            resolve: ({ lineage }) => {
              seenLineage = lineage;
              return [];
            },
          },
        ],
      });

      await resolve('child');
      expect(seenLineage).toEqual(['child', 'mid-a', 'mid-b', 'root']);
      expect(loadSession).toHaveBeenCalledTimes(4);
    });

    it('follows sideChatOrigin.mainSessionId as part of the session lineage', async () => {
      const nodes = new Map<string, SessionReadableGrantSessionView>([
        ['side-1', { sideChatOrigin: { mainSessionId: 'main-1' } }],
        ['main-1', { parentSessionId: 'root-1' }],
      ]);
      const resolve = createSessionReadableGrantResolver({
        loadSession: async (id) => nodes.get(id),
        sources: [
          pluginSkillGrantSource({
            capturedSkills: (id) =>
              id === 'main-1'
                ? [{ location: '/data/v2/plugins/docs/skills/guide/SKILL.md' }]
                : [],
          }),
        ],
      });

      await expect(resolve('side-1')).resolves.toEqual(['/data/v2/plugins/docs/skills/guide']);
    });

    it('fails open with a warn log when a grant source throws and preserves other sources', async () => {
      const warn = vi.fn();
      const resolve = createSessionReadableGrantResolver({
        loadSession: async () => undefined,
        logger: { warn },
        sources: [
          {
            kind: 'session-attachments',
            resolve: async () => {
              throw new Error('storage timeout');
            },
          },
          {
            kind: 'tool-outputs',
            resolve: () => ['/data/v2/plugins/ok', '   ', '/data/v2/plugins/ok'],
          },
        ],
      });

      const granted = await resolve('sess-1');
      expect(granted).toEqual(['/data/v2/plugins/ok']);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          session_id: 'sess-1',
          grant_kind: 'session-attachments',
          error: 'storage timeout',
        }),
        'permission.session_readable_grant_source_failed',
      );
    });
  });

  describe('pluginSkillGrantSource', () => {
    it('maps each captured skill location to dirname(location) and skips blank locations', async () => {
      const skillFile = path.join('/data', 'v2', 'plugins', 'alpha', 'skills', 'lint', 'SKILL.md');
      const source = pluginSkillGrantSource({
        capturedSkills: (sessionId) =>
          sessionId === 'sess-1'
            ? [{ location: skillFile }, { location: '   ' }]
            : [],
      });

      expect(source.kind).toBe('plugin-skills');
      expect(
        await source.resolve({ sessionId: 'sess-1', lineage: ['sess-1', 'parent-1'] }),
      ).toEqual([path.dirname(skillFile)]);
    });
  });

  describe('pluginAgentPackageGrantSource', () => {
    it('grants pluginRoot only when both NFKC/case-normalized scopedName and packageDigest match', async () => {
      const source = pluginAgentPackageGrantSource({
        capturedAgents: (sessionId) =>
          sessionId === 'child'
            ? [
                pluginAgent({
                  scopedName: 'Acme:Reviewer',
                  packageDigest: 'sha256-abc',
                  pluginRoot: '/data/v2/plugins/acme-v1',
                }),
              ]
            : [],
        pluginAgentOf: async (sessionId) =>
          sessionId === 'child'
            ? {
                // Fullwidth + mixed case NFKC-equivalent of "acme:reviewer"
                scopedName: ' \uFF21CME:reviewer ',
                packageDigest: 'sha256-abc',
              }
            : undefined,
      });

      expect(source.kind).toBe('plugin-agent-package');
      expect(pluginAgentKey(' \uFF21CME:reviewer ')).toBe('acme:reviewer');
      await expect(source.resolve({ sessionId: 'child', lineage: ['child'] })).resolves.toEqual([
        '/data/v2/plugins/acme-v1',
      ]);
    });

    it('grants nothing when packageDigest differs, scopedName differs, or plugin is unloaded', async () => {
      const digestMismatch = pluginAgentPackageGrantSource({
        capturedAgents: () => [
          pluginAgent({
            scopedName: 'acme:reviewer',
            packageDigest: 'sha256-new',
            pluginRoot: '/data/v2/plugins/acme-new',
          }),
        ],
        pluginAgentOf: async () => ({ scopedName: 'acme:reviewer', packageDigest: 'sha256-old' }),
      });
      await expect(
        digestMismatch.resolve({ sessionId: 'child', lineage: ['child'] }),
      ).resolves.toEqual([]);

      const nameMismatch = pluginAgentPackageGrantSource({
        capturedAgents: () => [
          pluginAgent({
            scopedName: 'acme:other',
            packageDigest: 'sha256-same',
            pluginRoot: '/data/v2/plugins/acme',
          }),
        ],
        pluginAgentOf: async () => ({ scopedName: 'acme:reviewer', packageDigest: 'sha256-same' }),
      });
      await expect(
        nameMismatch.resolve({ sessionId: 'child', lineage: ['child'] }),
      ).resolves.toEqual([]);

      const unloaded = pluginAgentPackageGrantSource({
        capturedAgents: () => [],
        pluginAgentOf: async () => ({ scopedName: 'acme:reviewer', packageDigest: 'sha256-same' }),
      });
      await expect(unloaded.resolve({ sessionId: 'child', lineage: ['child'] })).resolves.toEqual(
        [],
      );
    });
  });

  describe('AgentHostTurnCapabilityLifecycle.capturedCapabilities & pluginReadGrantSources', () => {
    it('returns [] from pluginReadGrantSources when turnCapabilities is absent', () => {
      expect(
        pluginReadGrantSources(undefined, {
          getSessionAgentDefinition: async () => undefined,
        }),
      ).toEqual([]);
    });

    it('tracks in-flight captured capabilities per session and wires plugin skills and agent packages', async () => {
      const lifecycle = new AgentHostTurnCapabilityLifecycle();
      const view = capabilityView({
        skills: [
          {
            pluginName: 'acme',
            name: 'acme:lint',
            description: 'Lint skill',
            content: 'body',
            location: '/data/v2/plugins/acme/skills/lint/SKILL.md',
            sourceKind: 'desktop-plugin',
          },
        ],
        agents: [
          pluginAgent({
            scopedName: 'acme:reviewer',
            packageDigest: 'digest-1',
            pluginRoot: '/data/v2/plugins/acme',
          }),
        ],
      });
      lifecycle.attach({
        waitUntilReady: async () => undefined,
        captureTurnCapabilities: () => view,
        onHostIdle: () => undefined,
      });

      const childLease = await lifecycle.acquire({ sessionId: 'child-1', turnId: 'turn-1' });
      const nonCapturingLease = await lifecycle.acquire({
        sessionId: 'child-1',
        turnId: 'turn-2',
        captureCapabilities: false,
      });
      const otherLease = await lifecycle.acquire({ sessionId: 'other-1', turnId: 'turn-3' });

      expect(lifecycle.capturedCapabilities('child-1')).toEqual([view]);
      expect(lifecycle.capturedCapabilities('missing')).toEqual([]);

      const definition: SessionAgentDefinition = {
        sessionId: 'child-1',
        definition: {
          definitionVersion: 2,
          exactOwnerName: 'acme:reviewer',
          pluginSource: {
            kind: 'plugin',
            pluginName: 'acme',
            format: 'minimax',
            agentName: 'reviewer',
            scopedName: 'acme:reviewer',
            packageDigest: 'digest-1',
            origin: 'local',
          },
          systemPrompt: 'prompt',
          capabilities: { tools: ['read'], mcpServers: [], skills: [], extensionSkills: [] },
          model: { providerId: 'minimax', modelId: 'MiniMax-M3' },
          project: { workspaceDir: '/workspace', isDefaultWorkspace: false },
        },
      };
      const sources = pluginReadGrantSources(lifecycle, {
        getSessionAgentDefinition: async (id) => (id === 'child-1' ? definition : undefined),
      });
      const resolve = createSessionReadableGrantResolver({
        loadSession: async () => undefined,
        sources,
      });

      await expect(resolve('child-1')).resolves.toEqual([
        '/data/v2/plugins/acme/skills/lint',
        '/data/v2/plugins/acme',
      ]);

      childLease.release();
      nonCapturingLease.release();
      otherLease.release();

      expect(lifecycle.capturedCapabilities('child-1')).toEqual([]);
      await expect(resolve('child-1')).resolves.toEqual([]);
    });
  });

  describe('LocalTurnPermissionGate sessionOwnedReadablePaths forwarding', () => {
    it('forwards resolved sessionOwnedReadablePaths to decisions.check when non-empty', async () => {
      const check = vi.fn(async () => ({ behavior: 'allow' as const, reason: 'ok' }));
      const resolveSessionOwnedReadablePaths = vi.fn(async () => [
        '/data/v2/plugins/acme/skills/lint',
      ]);
      const gate = new LocalTurnPermissionGate({
        decisions: { check },
        enforceBuiltinTools: true,
        resolveSessionOwnedReadablePaths,
      });

      const result = await gate.beforeToolCall({
        sessionId: 'sess-1',
        turnId: 'turn-1',
        agentName: 'mcode',
        model: 'minimax/MiniMax-M3',
        toolContext: {
          toolCall: { id: 'call-1', name: 'read', source: 'builtin' },
          args: { path: '/data/v2/plugins/acme/skills/lint/guide.md' },
        } as never,
      });

      expect(result).toBeUndefined();
      expect(resolveSessionOwnedReadablePaths).toHaveBeenCalledWith('sess-1');
      expect(check).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'sess-1',
          sessionOwnedReadablePaths: ['/data/v2/plugins/acme/skills/lint'],
        }),
      );
    });

    it('omits sessionOwnedReadablePaths when resolver returns empty', async () => {
      const check = vi.fn(async () => ({ behavior: 'allow' as const, reason: 'ok' }));
      const gate = new LocalTurnPermissionGate({
        decisions: { check },
        enforceBuiltinTools: true,
        resolveSessionOwnedReadablePaths: async () => [],
      });

      await gate.beforeToolCall({
        sessionId: 'sess-1',
        turnId: 'turn-1',
        agentName: 'mcode',
        model: 'minimax/MiniMax-M3',
        toolContext: {
          toolCall: { id: 'call-1', name: 'read', source: 'builtin' },
          args: { path: '/workspace/file.txt' },
        } as never,
      });

      expect(check).toHaveBeenCalledTimes(1);
      expect(check.mock.calls[0]?.[0]).not.toHaveProperty('sessionOwnedReadablePaths');
    });

    it('fails open with a warn log when resolveSessionOwnedReadablePaths throws', async () => {
      const warn = vi.fn();
      const check = vi.fn(async () => ({ behavior: 'allow' as const, reason: 'ok' }));
      const gate = new LocalTurnPermissionGate({
        decisions: { check },
        enforceBuiltinTools: true,
        logger: { warn },
        resolveSessionOwnedReadablePaths: async () => {
          throw new Error('lineage read failed');
        },
      });

      const result = await gate.beforeToolCall({
        sessionId: 'sess-1',
        turnId: 'turn-1',
        agentName: 'mcode',
        model: 'minimax/MiniMax-M3',
        toolContext: {
          toolCall: { id: 'call-1', name: 'read', source: 'builtin' },
          args: { path: '/workspace/file.txt' },
        } as never,
      });

      expect(result).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          session_id: 'sess-1',
          turn_id: 'turn-1',
          error: 'lineage read failed',
        }),
        'permission.session_owned_readable_paths_unavailable',
      );
      expect(check).toHaveBeenCalledTimes(1);
      expect(check.mock.calls[0]?.[0]).not.toHaveProperty('sessionOwnedReadablePaths');
    });
  });

  describe('runtime artifact and workspace grant sources', () => {
    it('grants tool-outputs and compaction-snapshots for the active Session only', async () => {
      const readableDirectory = vi.fn(async (id: string) =>
        id === 'child' ? '/data/sessions/child/reports/tool-outputs' : undefined,
      );
      const inspectSnapshotsDirectory = vi.fn(async (id: string) =>
        id === 'child' ? '/data/sessions/child/snapshots' : undefined,
      );
      const resolve = createSessionReadableGrantResolver({
        loadSession: async (id) => (id === 'child' ? { parentSessionId: 'parent' } : {}),
        sources: [
          toolOutputGrantSource({ readableDirectory }),
          compactionSnapshotGrantSource({ inspectSnapshotsDirectory }),
        ],
      });

      const granted = await resolve('child');
      expect(readableDirectory).toHaveBeenCalledWith('child');
      expect(readableDirectory).toHaveBeenCalledTimes(1);
      expect(inspectSnapshotsDirectory).toHaveBeenCalledWith('child');
      expect(inspectSnapshotsDirectory).toHaveBeenCalledTimes(1);
      expect(granted).toEqual([
        '/data/sessions/child/reports/tool-outputs',
        '/data/sessions/child/snapshots',
      ]);
    });

    it('grants only runtime-allocated workspace directories below dataDir', async () => {
      const cases = [
        { workspaceDir: '/data/workspace', expected: ['/data/workspace'] },
        { workspaceDir: '/data/sessions/s1/workspace', expected: ['/data/sessions/s1/workspace'] },
        { workspaceDir: '/data/agents/mavis/workspace', expected: ['/data/agents/mavis/workspace'] },
        { workspaceDir: '/data', expected: [] },
        { workspaceDir: '/data/v2', expected: [] },
        { workspaceDir: '/data/auth', expected: [] },
        { workspaceDir: '/data/sessions/s1/other', expected: [] },
        { workspaceDir: '/Users/dev/project', expected: [] },
      ];
      for (const testCase of cases) {
        const resolve = createSessionReadableGrantResolver({
          loadSession: async () => ({ workspaceDir: testCase.workspaceDir }),
          sources: [
            runtimeWorkspaceGrantSource({ dataDir: () => '/data', platform: 'darwin' }),
          ],
        });
        await expect(resolve('s1')).resolves.toEqual(testCase.expected);
      }
    });

    it('grants exact background-tasks/<taskId>/output.log for lineage only and rejects invalid IDs (TLS-2)', async () => {
      const tasksBySession = new Map<string, readonly string[]>([
        ['parent', ['task_parent_1', '../auth', 'nested/id', '   ']],
        ['child', ['task-child-2']],
        ['other', ['task-other-9']],
      ]);
      const resolve = createSessionReadableGrantResolver({
        loadSession: async (id) =>
          id === 'child'
            ? { parentSessionId: 'parent' }
            : id === 'side'
              ? { sideChatOrigin: { mainSessionId: 'parent' } }
              : {},
        sources: [
          backgroundTaskOutputGrantSource({
            dataDir: () => '/data',
            listTaskIds: async (ownerSessionId) => tasksBySession.get(ownerSessionId) ?? [],
            platform: 'darwin',
          }),
        ],
      });

      await expect(resolve('parent')).resolves.toEqual([
        '/data/background-tasks/task_parent_1/output.log',
      ]);
      await expect(resolve('child')).resolves.toEqual([
        '/data/background-tasks/task-child-2/output.log',
        '/data/background-tasks/task_parent_1/output.log',
      ]);
      await expect(resolve('side')).resolves.toEqual([
        '/data/background-tasks/task_parent_1/output.log',
      ]);
      await expect(resolve('other')).resolves.toEqual([
        '/data/background-tasks/task-other-9/output.log',
      ]);

      // Relative or blank dataDir produces no grants.
      const relativeSource = backgroundTaskOutputGrantSource({
        dataDir: () => 'relative/data',
        listTaskIds: () => ['task_1'],
        platform: 'darwin',
      });
      await expect(
        relativeSource.resolve({ sessionId: 'parent', lineage: ['parent'] }),
      ).resolves.toEqual([]);
    });

    it('allows read/grep on own exact output.log across modes while keeping other sessions, siblings, symlinks, and auth blocked (TLS-2)', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tls2-grants-'));
      try {
        const dataDir = path.join(tmp, 'data');
        const workspace = path.join(tmp, 'workspace');
        const ownDir = path.join(dataDir, 'background-tasks', 'task_a');
        const otherDir = path.join(dataDir, 'background-tasks', 'task_b');
        const symDir = path.join(dataDir, 'background-tasks', 'task_sym');
        const authDir = path.join(dataDir, 'auth');
        fs.mkdirSync(workspace, { recursive: true });
        fs.mkdirSync(ownDir, { recursive: true });
        fs.mkdirSync(otherDir, { recursive: true });
        fs.mkdirSync(symDir, { recursive: true });
        fs.mkdirSync(authDir, { recursive: true });
        const ownLog = path.join(ownDir, 'output.log');
        const ownSummary = path.join(ownDir, 'summary.txt');
        const otherLog = path.join(otherDir, 'output.log');
        const authFile = path.join(authDir, 'auth.json');
        const symLog = path.join(symDir, 'output.log');
        fs.writeFileSync(ownLog, 'line1\nline2\n');
        fs.writeFileSync(ownSummary, 'summary');
        fs.writeFileSync(otherLog, 'secret-other');
        fs.writeFileSync(authFile, '{}');
        fs.symlinkSync(authFile, symLog);

        const resolve = createSessionReadableGrantResolver({
          loadSession: async (id) => (id === 'child-a' ? { parentSessionId: 'sess-a' } : {}),
          sources: [
            backgroundTaskOutputGrantSource({
              dataDir: () => dataDir,
              listTaskIds: (id) =>
                id === 'sess-a' ? ['task_a', 'task_sym'] : id === 'sess-b' ? ['task_b'] : [],
            }),
          ],
        });
        const ownGrants = await resolve('sess-a');
        const childGrants = await resolve('child-a');
        const otherGrants = await resolve('sess-b');

        const engine = new PermissionEngine();
        registerDefaultCheckers(engine);
        const makeCtx = (mode: 'default' | 'auto' | 'bypassPermissions', grants: readonly string[]) =>
          createToolPermissionContext({
            mode,
            workingDirectory: workspace,
            dataDir,
            homeDir: tmp,
            rules: [],
            sessionOwnedReadablePaths: grants,
          });

        for (const mode of ['default', 'auto', 'bypassPermissions'] as const) {
          expect(engine.checkPermission('read', { path: ownLog }, makeCtx(mode, ownGrants)).behavior).toBe('allow');
          expect(engine.checkPermission('grep', { path: ownLog, pattern: 'line1' }, makeCtx(mode, ownGrants)).behavior).toBe('allow');
          expect(engine.checkPermission('read', { path: ownLog }, makeCtx(mode, childGrants)).behavior).toBe('allow');

          for (const blockedPath of [ownSummary, otherLog, authFile, symLog]) {
            const decision = engine.checkPermission('read', { path: blockedPath }, makeCtx(mode, ownGrants));
            expect(decision.behavior, `${mode}:${blockedPath}`).toBe('ask');
            expect(decision.reason).toMatchObject({ category: 'privateRuntimeData' });
          }

          const crossSession = engine.checkPermission('read', { path: ownLog }, makeCtx(mode, otherGrants));
          expect(crossSession.behavior).toBe('ask');
          expect(crossSession.reason).toMatchObject({ category: 'privateRuntimeData' });
        }
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  });
});
