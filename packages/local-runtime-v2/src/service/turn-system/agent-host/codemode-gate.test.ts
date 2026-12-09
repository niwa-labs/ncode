import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Type } from '@sinclair/typebox';
import type { RuntimeTool } from '@mavis/agent-core/tools';

import {
  createSessionPtcModeFileStore,
  createSessionPtcModeRegistry,
  isPtcScriptsEnabled,
  isPtcStoreEnabled,
  isRunCodeEnabled,
  resolveSessionCodemodeBeta,
} from './codemode-gate.js';
import { buildLocalTurnToolCatalog } from '../../../../../harness/src/agent-host/assembly/local-turn-tool-catalog.js';
import { LocalAgentConfigBuilder } from './preparation/local-agent-config-builder.js';
import { createRuntimeAgentProduct } from '../../../application/agent/runtime-agent-product.js';
import { CliService } from '../../../local/cli-service.js';

describe('isRunCodeEnabled (the one run_code fact for a Turn)', () => {
  it('enables on explicit beta.runCode: true', () => {
    expect(isRunCodeEnabled({ runCode: true })).toBe(true);
  });

  it('stays off without beta and on an explicit false', () => {
    expect(isRunCodeEnabled(undefined)).toBe(false);
    expect(isRunCodeEnabled({})).toBe(false);
    // Default-off canon: the K1 acceptance matrix has not passed, so the
    // resolved default (and an explicit owner false) both keep it closed.
    // The MCODE_CODEMODE hatch materializes at config parse time, not here.
    expect(isRunCodeEnabled({ runCode: false })).toBe(false);
  });
});

describe('sessionPtcModes registry and per-session beta overlay (DMN-5)', () => {
  it('tracks independent overrides, inherits parent entries, and releases on delete', () => {
    const registry = createSessionPtcModeRegistry();
    expect(registry.get('s-a')).toBeUndefined();

    registry.set('s-a', true);
    expect(registry.get('s-a')).toBe(true);
    expect(registry.get('s-b')).toBeUndefined();

    registry.inherit('s-a-child', 's-a');
    registry.inherit('s-b-child', 's-b');
    expect(registry.get('s-a-child')).toBe(true);
    expect(registry.get('s-b-child')).toBeUndefined();

    registry.set('s-a', false);
    expect(registry.get('s-a')).toBe(false);
    expect(registry.get('s-a-child')).toBe(true);

    registry.set('s-a', undefined);
    expect(registry.get('s-a')).toBeUndefined();

    registry.release('s-a-child');
    expect(registry.get('s-a-child')).toBeUndefined();
  });

  it('overlays ptc and runCode without losing ptcScripts/ptcStore or leaking to unset sessions', () => {
    const baseOff = { ptc: false, runCode: false, ptcScripts: true, ptcStore: true };
    const overriddenOn = resolveSessionCodemodeBeta(baseOff, true);
    expect(overriddenOn).toEqual({ ptc: true, runCode: true, ptcScripts: true, ptcStore: true });
    expect(isRunCodeEnabled(overriddenOn)).toBe(true);
    expect(isPtcScriptsEnabled(overriddenOn)).toBe(true);
    expect(isPtcStoreEnabled(overriddenOn)).toBe(true);

    const untouched = resolveSessionCodemodeBeta(baseOff, undefined);
    expect(untouched).toBe(baseOff);
    expect(isRunCodeEnabled(untouched)).toBe(false);
    expect(isPtcScriptsEnabled(untouched)).toBe(false);
    expect(isPtcStoreEnabled(untouched)).toBe(false);

    const baseOn = { ptc: true, runCode: true, ptcScripts: true, ptcStore: true };
    const overriddenOff = resolveSessionCodemodeBeta(baseOn, false);
    expect(overriddenOff).toEqual({ ptc: false, runCode: false, ptcScripts: true, ptcStore: true });
    expect(isRunCodeEnabled(overriddenOff)).toBe(false);
    expect(isPtcScriptsEnabled(overriddenOff)).toBe(false);
    expect(isPtcStoreEnabled(overriddenOff)).toBe(false);
  });

  it('CliService getSessionPtcMode/setSessionPtcMode scopes overrides per session and clears on null/undefined', async () => {
    const sessionPtcModes = createSessionPtcModeRegistry();
    let globalEnabled = false;
    const cli = new CliService({
      applications: {} as never,
      application: {} as never,
      conversation: {} as never,
      sessionPtcModes,
      ptcMode: {
        getPtcMode: () => ({ enabled: globalEnabled, launchOverride: false }),
        setPtcMode: (enabled) => {
          globalEnabled = enabled;
          return enabled;
        },
      },
    });

    expect(await cli.getSessionPtcMode('s-a')).toBeUndefined();
    expect(await cli.setSessionPtcMode('s-a', true)).toBe(true);
    expect(await cli.getSessionPtcMode('s-a')).toBe(true);
    expect(await cli.getSessionPtcMode('s-b')).toBeUndefined();
    // Daemon-wide default remains untouched.
    expect(await cli.getPtcMode()).toEqual({ enabled: false, launchOverride: false });

    // Positional undefined arrives as null over JSON-RPC.
    globalEnabled = true;
    expect(await cli.setSessionPtcMode('s-a', null as unknown as undefined)).toBe(true);
    expect(await cli.getSessionPtcMode('s-a')).toBeUndefined();

    expect(await cli.setSessionPtcMode('s-a', false)).toBe(false);
    expect(await cli.getSessionPtcMode('s-a')).toBe(false);
    expect(await cli.setSessionPtcMode('s-a', undefined)).toBe(true);
    expect(await cli.getSessionPtcMode('s-a')).toBeUndefined();
  });

  it('keeps run_code isolated in tool catalog, browser-use resolution, and profile prompt rendering', async () => {
    const sessionPtcModes = createSessionPtcModeRegistry();
    sessionPtcModes.set('session-ptc', true);
    const baseBeta = { ptc: false, runCode: false, ptcScripts: true, ptcStore: true };

    // 1. Tool catalog isolation
    const echoTool: RuntimeTool = {
      def: { name: 'read', description: 'Read file.', schema: Type.Object({}) },
      impl: { execute: async () => ({ tool_name: 'read', text: 'ok', content: [] }) },
    };
    const buildFor = (sessionId: string) =>
      buildLocalTurnToolCatalog({
        sessionId,
        sources: {
          nativeTools: [echoTool],
          mcpEntries: [],
          threadGoalTools: [],
          cuRuntimeAvailable: false,
        },
        llmModel: { provider: 'minimax', id: 'MiniMax-M3.1-Flash', contextWindow: 128_000 } as never,
        beta: resolveSessionCodemodeBeta(baseBeta, sessionPtcModes.get(sessionId)),
      });
    expect(buildFor('session-ptc').tools.some((t) => t.def.name === 'run_code')).toBe(true);
    expect(buildFor('session-plain').tools.some((t) => t.def.name === 'run_code')).toBe(false);

    // 2. RuntimeAgentProduct browserUse ptc gate isolation
    const resolveTurnCapability = vi.fn(({ baseTools }) => ({ tools: baseTools }));
    const product = createRuntimeAgentProduct({
      baseProduct: {
        toolSources: {
          resolve: async () => ({
            nativeTools: [echoTool],
            mcpEntries: [],
            threadGoalTools: [],
            cuRuntimeAvailable: false,
          }),
        },
        inputPreparation: { reminders: { buildSystem: async () => ({ content: '' }) } },
        preparation: { configBuilder: { skills: {} } },
      } as never,
      agentService: {} as never,
      ensureSessionAgentDefinition: async () => undefined,
      modelConfig: { read: () => ({ beta: baseBeta }) as never },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
      nowMs: () => 0,
      runtimeOwnerKind: 'tui',
      capabilityProfile: 'cli',
      miniappAvailable: false,
      implicitCustomProviderThinking: true,
      agentReferenceProjection: {} as never,
      internalTurnPromptReads: {} as never,
      browserUse: { resolveTurnCapability, reminders: { buildTurnReminder: vi.fn() } } as never,
      globalInstructions: { readForPrompt: async () => undefined },
      sessionPtcModes,
    });
    await product.toolSources.resolve({
      session: { sessionId: 'session-ptc', workspaceDir: '/tmp/ws' },
      turnId: 't1',
    } as never);
    await product.toolSources.resolve({
      session: { sessionId: 'session-plain', workspaceDir: '/tmp/ws' },
      turnId: 't2',
    } as never);
    expect(resolveTurnCapability).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ sessionId: 'session-ptc', ptc: true }),
    );
    expect(resolveTurnCapability).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ sessionId: 'session-plain', ptc: false }),
    );

    // 3. LocalAgentConfigBuilder prompt profile render gate isolation
    const render = vi.fn(async () => ({
      systemPrompt: 'prompt',
      surface: 'interactive' as const,
      allowedTools: [],
      disallowedTools: [],
      promptBlocks: [],
    }));
    const builder = new LocalAgentConfigBuilder({
      config: () => ({ beta: baseBeta, dataDir: '' }) as never,
      skills: {
        listRuntimeSkills: async () => ({ skills: [] }),
        listCatalogEntries: async () => [],
      },
      profile: { render } as never,
      sessionPtcModes,
    });
    const renderProfile = (
      builder as unknown as {
        renderProfileForTurn(input: {
          session: { sessionId: string; sessionKind: string };
          agent: Record<string, unknown>;
          isSessionFirstTurn: boolean;
        }): Promise<unknown>;
      }
    ).renderProfileForTurn.bind(builder);
    await renderProfile({
      session: { sessionId: 'session-ptc', sessionKind: 'primary' },
      agent: {},
      isSessionFirstTurn: true,
    });
    await renderProfile({
      session: { sessionId: 'session-plain', sessionKind: 'primary' },
      agent: {},
      isSessionFirstTurn: true,
    });
    expect(render).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ ptcRequested: true, ptcStoreRequested: true }),
    );
    expect(render.mock.calls[1]?.[0]).not.toHaveProperty('ptcRequested');
    expect(render.mock.calls[1]?.[0]).not.toHaveProperty('ptcStoreRequested');
  });

  it('persists true/false overrides across restarts via file store and cleans up on clear/release', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'session-ptc-mode-'));
    try {
      const first = createSessionPtcModeRegistry({
        store: createSessionPtcModeFileStore(dataDir),
      });
      first.set('s-on', true);
      first.set('s-off', false);

      const second = createSessionPtcModeRegistry({
        store: createSessionPtcModeFileStore(dataDir),
      });
      expect(second.get('s-on')).toBe(true);
      expect(second.get('s-off')).toBe(false);
      expect(second.get('s-unset')).toBeUndefined();

      second.inherit('s-on-child', 's-on');
      second.inherit('s-off-child', 's-off');
      const third = createSessionPtcModeRegistry({
        store: createSessionPtcModeFileStore(dataDir),
      });
      expect(third.get('s-on-child')).toBe(true);
      expect(third.get('s-off-child')).toBe(false);

      third.set('s-on', undefined);
      third.release('s-off');
      const sidecar = (id: string) =>
        join(dataDir, 'v2', 'session-ptc-mode', `${Buffer.from(id, 'utf8').toString('base64url')}.json`);
      expect(existsSync(sidecar('s-on'))).toBe(false);
      expect(existsSync(sidecar('s-off'))).toBe(false);

      const fourth = createSessionPtcModeRegistry({
        store: createSessionPtcModeFileStore(dataDir),
      });
      expect(fourth.get('s-on')).toBeUndefined();
      expect(fourth.get('s-off')).toBeUndefined();

      mkdirSync(join(dataDir, 'v2', 'session-ptc-mode'), { recursive: true });
      writeFileSync(sidecar('s-bad'), '{corrupt', 'utf8');
      expect(fourth.get('s-bad')).toBeUndefined();
      writeFileSync(sidecar('s-bad'), JSON.stringify({ schemaVersion: 2, enabled: true }), 'utf8');
      expect(fourth.get('s-bad')).toBeUndefined();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
