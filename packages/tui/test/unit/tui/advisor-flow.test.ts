import { describe, expect, it, vi } from 'vitest';

import {
  createTuiCommandCatalog,
  type TuiCommandContext,
} from '../../../src/tui/commands/catalog.js';
import { TuiAdvisorFlow } from '../../../src/tui/controller/product/advisor-flow.js';
import { TuiActivityLine } from '../../../src/tui/shell/activity-line.js';
import { resolveTuiVisiblePresentation } from '../../../src/tui/controller/projection/visible-presentation.js';
import { TranscriptStore } from '../../../src/tui/transcript/store.js';
import { resolveTranscriptToolDefinition } from '../../../src/tui/transcript/tool-definitions.js';

const BASE_CONTEXT: TuiCommandContext = {
  hasSession: true,
  hasParentSession: false,
  managedTokenPresent: false,
  queueEnabled: true,
  hasLiveRun: false,
  queuedCount: 0,
  canRetry: false,
  advisorAvailable: true,
};

describe('TUI /advisor command, flow, transcript labels & activity line', () => {
  it('registers /advisor in catalog with visibility gating and on/off completions', () => {
    const catalog = createTuiCommandCatalog();
    const cmd = catalog.commands.find((item) => item.name === 'advisor');
    expect(cmd).toBeDefined();
    expect(cmd?.category).toBe('Runtime');
    expect(cmd?.argumentHint).toBe('[on | off]');
    expect(cmd?.visibleWhen?.({ ...BASE_CONTEXT, advisorAvailable: true })).toBe(true);
    expect(cmd?.visibleWhen?.({ ...BASE_CONTEXT, advisorAvailable: false })).toBe(false);
    expect(cmd?.unavailableReason).toBe(
      'The advisor is turned off (beta.advisor: false in config.yaml).',
    );
    const completions = cmd?.getArgumentCompletions?.('') ?? [];
    expect(completions.map((item) => item.value)).toEqual(['on', 'off']);
  });

  it('handles /advisor on, /advisor off, and invalid usage arguments', async () => {
    const messages: Array<{ text: string; kind?: string }> = [];
    let advisorEnabled = false;
    const flow = new TuiAdvisorFlow({
      runtime: {
        listModels: vi.fn(async () => []),
        getAccountStatus: vi.fn(async () => ({ managedTokenPresent: false }) as never),
        getAdvisor: vi.fn(async () => ({
          enabled: true,
          providerId: 'openai',
          modelId: 'gpt-5',
        })),
        selectAdvisor: vi.fn(async (sel) => ({
          enabled: sel.enabled,
          providerId: sel.providerId,
          modelId: sel.modelId,
        })),
        getAdvisorEnabled: vi.fn(async () => advisorEnabled),
        setAdvisorEnabled: vi.fn(async (enabled) => {
          advisorEnabled = enabled;
          return enabled;
        }),
      },
      surface: {
        show: vi.fn(),
        close: vi.fn(),
      } as never,
      currentSessionId: () => 's-1',
      officialModelLoginHint: 'Sign in with /login.',
      isStopped: () => false,
      append: (text, kind) => {
        messages.push({ text, kind });
      },
      onChanged: vi.fn(),
    });

    await flow.show('bogus');
    expect(messages.at(-1)).toEqual({ text: 'Usage: /advisor [on | off]', kind: 'warning' });

    await flow.show('on');
    expect(advisorEnabled).toBe(true);
    expect(messages.at(-1)?.text).toBe(
      'Advisor turned on for all sessions. This one uses openai/gpt-5.',
    );

    await flow.show('off');
    expect(advisorEnabled).toBe(false);
    expect(messages.at(-1)?.text).toBe(
      'Advisor turned off for all sessions. Their advisor choices are kept for /advisor on.',
    );
  });

  it('renders advisor transcript labels and activity line with 35s max 5min note', () => {
    const def = resolveTranscriptToolDefinition('advisor');
    expect(def).toMatchObject({
      runningAction: 'Consulting advisor',
      completedAction: 'Consulted advisor',
      failedAction: 'Advisor failed',
    });

    const store = new TranscriptStore();
    store.upsert({
      id: 'tool-adv-1',
      kind: 'tool',
      status: 'running',
      turnId: 'turn-1',
      title: 'advisor',
      content: '',
      createdAtMs: 10_000,
    });

    const presentation = resolveTuiVisiblePresentation({
      snapshot: {
        session: { sessionId: 's-1', agentName: 'mavis', workspaceDir: '/tmp/ws', status: 'running' },
        sessions: [],
        activeTurnId: 'turn-1',
        status: 'running',
      } as never,
      connection: { phase: 'connected', generation: 1 },
      surface: 'conversation',
      currentLiveRunId: 'turn-1',
      transcript: store,
      runtimeQueuedCount: 0,
      queueEnabled: true,
      activePermission: false,
      activeQuestionnaire: false,
      compacting: false,
      attachmentCount: 0,
      version: '0.1.4',
      workspace: '/tmp/ws',
      selectedAdvisor: { enabled: true, providerId: 'openai', modelId: 'gpt-5' },
    });

    expect(presentation.activity.label).toBe('Consulting advisor · gpt-5');
    expect(presentation.activity.note).toEqual({
      text: 'max 5min · steering interrupts it',
      afterMs: 35_000,
    });

    // Before 35s: no max 5min note.
    let now = 20_000;
    const line = new TuiActivityLine(presentation.activity, {
      animate: false,
      now: () => now,
    });
    const before = line.render(120).join('');
    expect(before).toContain('Consulting advisor · gpt-5');
    expect(before).not.toContain('max 5min');

    // After 35s: max 5min note appears.
    now = 46_000;
    const after = line.render(120).join('');
    expect(after).toContain('Consulting advisor · gpt-5');
    expect(after).toContain('max 5min · steering interrupts it');
  });
});
