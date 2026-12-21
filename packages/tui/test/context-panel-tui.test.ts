import { describe, expect, it, vi } from 'vitest';

import { evaluateAdaptiveCompressionTrigger } from '@mavis/context-compaction';
import { reconcileContextSnapshots } from '../src/runtime/projections/context-snapshot.js';
import { createTuiCommandCatalog } from '../src/tui/commands/catalog.js';
import { ContextVisualization } from '../src/tui/transcript/context-visualization.js';
import { createTuiContextInspection } from '../src/tui/features/inspection/product-inspection.js';
import {
  parseTuiContextPageTab,
  TuiContextPagePanel,
} from '../src/tui/features/inspection/context-page-panel.js';
import { formatTuiExitUsageSummary } from '../src/tui/exit-summary.js';
import { formatTuiExitMessage } from '../src/tui/launcher.js';
import { TuiActiveRunFlow } from '../src/tui/controller/run/active-run-flow.js';
import {
  applyTuiRenderTheme,
  getTuiThemeSnapshot,
  tuiChalk,
} from '../src/tui/theme/runtime.js';
import {
  MINIMAX_CODE_DARK_THEME,
  MINIMAX_CODE_LIGHT_THEME,
} from '../src/tui/theme/palettes.js';
import { TuiTodoProjection } from '../src/tui/controller/projection/turn-todo-projection.js';
import { TuiTodoPanel } from '../src/tui/shell/todo-panel.js';
import type { TuiTodoItem } from '../src/tui/todo/model.js';
import { TuiStatusLine } from '../src/tui/shell/chrome.js';
import { visibleWidth } from '../src/tui/rendering/text.js';

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, '');
}

describe('context panel & status TUI surface', () => {
  it('renders single-view status bar with segmented Context bar and pace-marked 5h/Weekly usage', () => {
    const statusLines = new TuiStatusLine({
      version: '0.4.0',
      workspace: '/Users/dev/ncode',
      homeDir: '/Users/dev',
      runtimeStatus: 'ready',
      model: 'minimax/MiniMax-M4',
      effort: 'max',
      permissionMode: 'bypassPermissions',
      contextUsage: { usedTokens: 29_900, contextWindowTokens: 1_000_000 },
      tokenPlanQuotaState: 'available',
      tokenPlanQuota: {
        fetchedAtMs: Date.now(),
        fiveHour: { remainingPercent: 88, resetAtMs: Date.now() + 3 * 3600_000 },
        weekly: { remainingPercent: 64, resetAtMs: Date.now() + 4 * 86_400_000 },
      },
    }).render(140);

    const plainLines = statusLines.map(stripAnsi);
    const joined = plainLines.join('\n');
    expect(plainLines.every((l) => visibleWidth(l) <= 140)).toBe(true);
    expect(joined).not.toContain('Worker');
    expect(joined).not.toContain('Thinker');
    expect(joined).toContain('Context ');
    expect(joined).toContain('29.9k/1M (3%)');
    expect(joined).toContain('5h ');
    expect(joined).toContain('Wk ');
    expect(joined).toContain('┃');
  });

  it('reconciles live and stale context snapshots cleanly without losing richer components', () => {
    const reconciled = reconcileContextSnapshots(
      {
        status: 'live',
        contextUsage: {
          contextWindowTokens: 1_000_000,
          usedTokens: 29_900,
          totalCountSource: 'LOCAL_ESTIMATE',
          components: [],
        },
      },
      {
        status: 'stale',
        contextUsage: {
          contextWindowTokens: 1_000_000,
          usedTokens: 121_000,
          totalCountSource: 'PROVIDER_USAGE_ANCHORED',
          components: [
            { kind: 'SYSTEM_PROMPT', tokens: 3_000 },
            { kind: 'MEMORY', tokens: 0 },
            { kind: 'TOOLS', tokens: 18_000 },
            { kind: 'SKILLS', tokens: 4_000 },
            { kind: 'MESSAGES', tokens: 94_000 },
            { kind: 'OTHER', tokens: 2_000 },
          ],
        },
      },
    );
    expect(reconciled.contextUsage?.usedTokens).toBe(121_000);
    expect(reconciled.contextUsage?.components).toHaveLength(6);

    const inspection = createTuiContextInspection(reconciled);
    expect(inspection?.visualization?.kind).toBe('context');
    if (inspection?.visualization?.kind !== 'context') return;
    const renderedContext = new ContextVisualization(inspection.visualization)
      .render(100)
      .map(stripAnsi)
      .join('\n');
    expect(renderedContext).toContain('System prompt:');
    expect(renderedContext).toContain('Tools:');
    expect(renderedContext).toContain('Messages:');
  });

  it('renders regular TodoWrite items in TuiTodoPanel and updates cleanly via TuiTodoProjection', () => {
    const captured: TuiTodoItem[][] = [];
    const todoProjection = new TuiTodoProjection((items) => captured.push([...items]));

    expect(
      todoProjection.apply('turn-1', {
        todos: [
          { content: 'Read configuration', status: 'completed' },
          { content: 'Update CLI contract', status: 'in_progress' },
          { content: 'Run unit tests', status: 'pending' },
          { content: 'Summarize changes', status: 'pending' },
        ],
      }),
    ).toBe(true);

    const items = captured.at(-1)!;
    expect(items).toHaveLength(4);
    const panel = new TuiTodoPanel();
    panel.setItems(items);
    const compact = panel.render(90).map(stripAnsi).join('\n');
    expect(compact).toContain('Update CLI contract');
    expect(compact).toContain('1/4 done');
    expect(compact).not.toContain('/stages');

    panel.toggleExpanded();
    const expanded = panel.render(90).map(stripAnsi).join('\n');
    expect(expanded).toContain('Todo list 1/4');
    expect(expanded).toContain('Read configuration');
    expect(expanded).toContain('Summarize changes');
    expect(expanded).not.toContain('/stages');

    expect(todoProjection.clear()).toBe(true);
    panel.setItems(captured.at(-1)!);
    expect(panel.render(90)).toEqual([]);
  });

  it('computes real adaptive compaction thresholds in createTuiContextInspection and honors workerCompaction=off', () => {
    const expectedTrigger = evaluateAdaptiveCompressionTrigger({
      contextWindowTokens: 200_000,
      usedTokens: 50_000,
    });
    const enabledInspection = createTuiContextInspection({
      status: 'live',
      modelLabel: 'minimax/MiniMax-M3.1-Flash',
      contextUsage: {
        contextWindowTokens: 200_000,
        usedTokens: 50_000,
        totalCountSource: 'PROVIDER_USAGE_ANCHORED',
        components: [
          { kind: 'SYSTEM_PROMPT', tokens: 10_000 },
          { kind: 'MESSAGES', tokens: 40_000 },
        ],
      },
      strategy: {
        workerCompaction: 'wire_verbatim',
      },
    });
    expect(enabledInspection?.visualization?.kind).toBe('context');
    if (enabledInspection?.visualization?.kind === 'context') {
      expect(enabledInspection.visualization.compactionThresholdTokens).toBe(
        expectedTrigger.blockingThresholdTokens,
      );
      expect(enabledInspection.visualization.backgroundCompactionThresholdTokens).toBe(
        expectedTrigger.backgroundThresholdTokens,
      );
      const rendered = new ContextVisualization(enabledInspection.visualization)
        .render(100)
        .map(stripAnsi)
        .join('\n');
      expect(rendered).toContain('Auto-compact');
    }

    const disabledInspection = createTuiContextInspection({
      status: 'live',
      modelLabel: 'minimax/MiniMax-M3.1-Flash',
      contextUsage: {
        contextWindowTokens: 200_000,
        usedTokens: 50_000,
        totalCountSource: 'PROVIDER_USAGE_ANCHORED',
        components: [{ kind: 'MESSAGES', tokens: 50_000 }],
      },
      strategy: {
        workerCompaction: 'off',
      },
    });
    expect(disabledInspection?.visualization?.kind).toBe('context');
    if (disabledInspection?.visualization?.kind === 'context') {
      expect(disabledInspection.visualization.compactionThresholdTokens).toBeNull();
      expect(disabledInspection.visualization.backgroundCompactionThresholdTokens).toBeUndefined();
    }

    const blockingOnlyInspection = createTuiContextInspection({
      status: 'live',
      modelLabel: 'minimax/MiniMax-M3.1-Flash',
      contextUsage: {
        contextWindowTokens: 200_000,
        usedTokens: 50_000,
        totalCountSource: 'PROVIDER_USAGE_ANCHORED',
        components: [{ kind: 'MESSAGES', tokens: 50_000 }],
      },
      strategy: {
        workerCompaction: 'wire_verbatim',
        proactiveCompaction: false,
      },
    });
    expect(blockingOnlyInspection?.visualization?.kind).toBe('context');
    if (blockingOnlyInspection?.visualization?.kind === 'context') {
      expect(blockingOnlyInspection.visualization.compactionThresholdTokens).toBe(
        expectedTrigger.blockingThresholdTokens,
      );
      expect(
        blockingOnlyInspection.visualization.backgroundCompactionThresholdTokens,
      ).toBeUndefined();
    }
  });

  it('renders ContextVisualization with calm muted color for Auto-compact buffer instead of bright warning yellow', () => {
    const previous = getTuiThemeSnapshot();
    const previousPalette =
      previous.appearance === 'light' ? MINIMAX_CODE_LIGHT_THEME : MINIMAX_CODE_DARK_THEME;
    try {
      applyTuiRenderTheme(MINIMAX_CODE_DARK_THEME, 3);
      const inspection = createTuiContextInspection({
        status: 'live',
        modelLabel: 'minimax/MiniMax-M3.1-Flash',
        contextUsage: {
          contextWindowTokens: 200_000,
          usedTokens: 50_000,
          totalCountSource: 'PROVIDER_USAGE_ANCHORED',
          components: [
            { kind: 'SYSTEM_PROMPT', tokens: 10_000 },
            { kind: 'MESSAGES', tokens: 40_000 },
          ],
        },
      });
      expect(inspection?.visualization?.kind).toBe('context');
      if (inspection?.visualization?.kind !== 'context') return;
      const lines = new ContextVisualization(inspection.visualization).render(100);
      const mutedGlyph = tuiChalk.hex(MINIMAX_CODE_DARK_THEME.colors.muted)('⛝');
      const warningGlyph = tuiChalk.hex(MINIMAX_CODE_DARK_THEME.colors.warning)('⛝');
      const bufferLine = lines.find((line) => stripAnsi(line).includes('Auto-compact buffer'));
      expect(bufferLine).toBeDefined();
      expect(bufferLine).toContain(mutedGlyph);
      expect(bufferLine).not.toContain(warningGlyph);
      const fullOutput = lines.join('\n');
      expect(fullOutput).toContain(mutedGlyph);
      expect(fullOutput).not.toContain(warningGlyph);
    } finally {
      applyTuiRenderTheme(previousPalette, previous.colorLevel);
    }
  });

  it('renders /context as a single-view Overview with no tab bar and gates Advisor under Active Contexts on reviewCount', () => {
    expect(parseTuiContextPageTab('overview')).toBe('overview');
    expect(parseTuiContextPageTab('1')).toBe('overview');
    expect(parseTuiContextPageTab('thinker')).toBeUndefined();
    expect(parseTuiContextPageTab('compaction')).toBeUndefined();
    expect(parseTuiContextPageTab('advisor')).toBeUndefined();
    expect(parseTuiContextPageTab('explain this repo')).toBeUndefined();

    // 1. Advisor enabled with reviewCount === 0:
    const idleAdvisorRequestRender = vi.fn();
    const idleAdvisorPanel = new TuiContextPagePanel({
      maxRows: 40,
      requestRender: idleAdvisorRequestRender,
      onCancel: vi.fn(),
    });
    idleAdvisorPanel.setSnapshot({
      status: 'live',
      model: { provider: 'minimax', id: 'DeepSeek-Flash', contextWindow: 1_000_000 },
      contextUsage: {
        contextWindowTokens: 1_000_000,
        usedTokens: 28_400,
        totalCountSource: 'PROVIDER_USAGE_ANCHORED',
        components: [{ kind: 'SYSTEM_PROMPT', tokens: 2_400 }],
      },
      advisor: {
        enabled: true,
        mode: 'tool',
        model: 'minimax/MiniMax-M4',
        reviewCount: 0,
      },
    });
    expect(idleAdvisorPanel.currentTab()).toBe('overview');
    const idleOverview = idleAdvisorPanel.render(100).map(stripAnsi).join('\n');
    expect(idleOverview).not.toContain('1 Overview');
    expect(idleOverview).not.toContain('Compaction');
    expect(idleOverview).not.toContain('Thinker');
    expect(idleOverview).not.toContain('◆ Advisor');
    expect(idleOverview).not.toContain('0 reviews');
    expect(idleOverview).not.toContain('tabs');
    expect(idleOverview).toContain('Active Contexts');
    expect(idleOverview).toContain('● Session');
    expect(idleOverview).toContain('Esc close');

    // Tab/Shift+Tab/Left/Right/digits are clean no-ops in single-view mode.
    const rendersBeforeKeys = idleAdvisorRequestRender.mock.calls.length;
    idleAdvisorPanel.handleInput('\t');
    idleAdvisorPanel.handleInput('\x1b[Z');
    idleAdvisorPanel.handleInput('\x1b[C');
    idleAdvisorPanel.handleInput('\x1b[D');
    idleAdvisorPanel.handleInput('1');
    idleAdvisorPanel.handleInput('2');
    expect(idleAdvisorPanel.currentTab()).toBe('overview');
    expect(idleAdvisorRequestRender.mock.calls.length).toBe(rendersBeforeKeys);

    // 2. Advisor enabled with reviewCount > 0:
    const activeAdvisorPanel = new TuiContextPagePanel({
      maxRows: 40,
      requestRender: vi.fn(),
      onCancel: vi.fn(),
    });
    activeAdvisorPanel.setSnapshot({
      status: 'live',
      model: { provider: 'minimax', id: 'DeepSeek-Flash', contextWindow: 1_000_000 },
      contextUsage: {
        contextWindowTokens: 1_000_000,
        usedTokens: 28_400,
        totalCountSource: 'PROVIDER_USAGE_ANCHORED',
        components: [{ kind: 'SYSTEM_PROMPT', tokens: 2_400 }],
      },
      advisor: {
        enabled: true,
        mode: 'tool',
        model: 'minimax/MiniMax-M4',
        reviewCount: 1,
      },
    });
    const activeAdvisorOverview = activeAdvisorPanel.render(100).map(stripAnsi).join('\n');
    expect(activeAdvisorOverview).not.toContain('1 Overview');
    expect(activeAdvisorOverview).not.toContain('Thinker');
    expect(activeAdvisorOverview).toContain('Active Contexts');
    expect(activeAdvisorOverview).toContain('● Worker');
    expect(activeAdvisorOverview).toContain('◆ Advisor');
    expect(activeAdvisorOverview).toContain('1 review');
    expect(activeAdvisorOverview).toContain('Esc close');

    // 3. Scrollable single-view panel shows ↑↓ scroll · Esc close without tab hints.
    const fastPanel = new TuiContextPagePanel({
      maxRows: 10,
      requestRender: vi.fn(),
      onCancel: vi.fn(),
    });
    fastPanel.setSnapshot(
      {
        status: 'live',
        model: { provider: 'minimax', id: 'DeepSeek-Flash', contextWindow: 400_000 },
        contextUsage: {
          contextWindowTokens: 400_000,
          usedTokens: 340_000,
          totalCountSource: 'PROVIDER_USAGE_ANCHORED',
          components: [{ kind: 'SYSTEM_PROMPT', tokens: 1_000 }],
        },
      },
      { ptcEnabled: true },
    );
    const fastOverview = fastPanel.render(100).map(stripAnsi).join('\n');
    expect(fastOverview).not.toContain('1 Overview');
    expect(fastOverview).not.toContain('Thinker');
    expect(fastOverview).not.toContain('Advisor');
    expect(fastOverview).not.toContain('tabs');
    expect(fastOverview).toContain('↑↓ scroll · Esc close');
  });

  it('matches /context compaction and /context advisor fallback routing and omits Thinker commands', async () => {
    const baseCtx = {
      hasSession: true,
      hasParentSession: false,
      managedTokenPresent: false,
      queueEnabled: true,
      hasLiveRun: false,
      queuedCount: 0,
      canRetry: false,
    };
    const contextHandler = vi.fn();
    const catalog = createTuiCommandCatalog([], { context: contextHandler }, () => baseCtx);

    expect(catalog.discoverableCommands.map((c) => c.name)).not.toContain('thinker');
    expect(catalog.discoverableCommands.map((c) => c.name)).not.toContain('stages');
    expect(catalog.slashCommands.map((c) => c.name)).not.toContain('thinker');
    expect(catalog.slashCommands.map((c) => c.name)).not.toContain('stages');
    await expect(catalog.dispatch('/thinker')).resolves.toMatchObject({ status: 'unrecognized' });
    await expect(catalog.dispatch('/stages')).resolves.toMatchObject({ status: 'unrecognized' });

    const contextCmd = catalog.slashCommands.find((c) => c.name === 'context');
    expect(contextCmd?.argumentHint).toBeUndefined();
    expect(contextCmd?.getArgumentCompletions?.('') ?? []).toEqual([]);

    await expect(catalog.dispatch('/context compaction')).resolves.toMatchObject({
      status: 'handled',
    });
    expect(contextHandler).toHaveBeenCalledWith(expect.objectContaining({ args: 'compaction' }));

    await expect(catalog.dispatch('/context compact')).resolves.toMatchObject({
      status: 'handled',
    });
    expect(contextHandler).toHaveBeenCalledWith(expect.objectContaining({ args: 'compact' }));

    await expect(catalog.dispatch('/context advisor')).resolves.toMatchObject({
      status: 'handled',
    });
    expect(contextHandler).toHaveBeenCalledWith(expect.objectContaining({ args: 'advisor' }));

    await expect(catalog.dispatch('/context explain this repository')).resolves.toMatchObject({
      status: 'unrecognized',
    });

    const onOpenAutoCompact = vi.fn();
    const onOpenAdvisorPicker = vi.fn();
    const showInteraction = vi.fn();
    const makeFlow = (withHandlers: boolean) =>
      new TuiActiveRunFlow({
        runtime: {
          getContextSnapshot: vi.fn(async () => ({
            status: 'live' as const,
            modelLabel: 'minimax/MiniMax-M3.1-Flash',
          })),
        } as never,
        controller: {
          snapshot: () => ({
            session: { sessionId: 'sess-ctx-route' },
            contextSnapshot: undefined,
            compactionBuffer: undefined,
          }),
          currentTodos: () => [],
        } as never,
        editor: { setAutocompleteProvider: vi.fn(), getText: () => '' } as never,
        terminal: { rows: 40, columns: 100 } as never,
        workspaceDir: '/tmp',
        liveRunId: () => undefined,
        skillCommands: () => [],
        requireSession: () => ({ sessionId: 'sess-ctx-route' }) as never,
        append: vi.fn(),
        stage: vi.fn(),
        showInteraction,
        closeInteraction: vi.fn(() => true),
        onChanged: vi.fn(),
        queueEnabled: true,
        ...(withHandlers ? { onOpenAutoCompact, onOpenAdvisorPicker } : {}),
      });

    const routedFlow = makeFlow(true);
    await routedFlow.showContext('compaction');
    await routedFlow.showContext('compact');
    await routedFlow.showContext('advisor');
    expect(onOpenAutoCompact).toHaveBeenCalledTimes(2);
    expect(onOpenAdvisorPicker).toHaveBeenCalledTimes(1);
    expect(showInteraction).not.toHaveBeenCalled();

    const fallbackFlow = makeFlow(false);
    await fallbackFlow.showContext('compaction');
    await fallbackFlow.showContext('advisor');
    expect(showInteraction).toHaveBeenCalledTimes(2);
  });

  it('formats TUI exit token usage summary with single-model collapse and multi-agent breakdown', () => {
    expect(formatTuiExitUsageSummary(undefined)).toBeUndefined();
    expect(
      formatTuiExitUsageSummary({
        summary: {
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 0,
          costUsd: 0,
        },
      }),
    ).toBeUndefined();

    // Worker-only collapses to plain model name (no "(worker)" suffix) and omits Cost when $0.
    const singleModel = formatTuiExitUsageSummary({
      bySource: [
        {
          source: 'worker',
          label: 'Worker',
          model: 'MiniMax-M3.1-Flash',
          requests: 3,
          inputTokens: 4_000,
          outputTokens: 800,
          reasoningTokens: 100,
          cacheReadTokens: 6_000,
          cacheWriteTokens: 0,
          totalTokens: 10_800,
          costUsd: 0,
        },
      ],
    });
    expect(singleModel).toBeDefined();
    expect(singleModel).toContain('MiniMax-M3.1-Flash');
    expect(singleModel).not.toContain('(worker)');
    const singleHeader = singleModel?.split('\n').find((line) => line.includes('Model')) ?? '';
    expect(singleHeader).toContain('Input');
    expect(singleHeader).toContain('Cache');
    expect(singleHeader).toContain('Output');
    expect(singleHeader).not.toContain('Total');
    expect(singleHeader).not.toContain('Cost');
    expect(singleModel).toContain('4,000');
    expect(singleModel).toContain('6,000 (60%)');
    expect(singleModel).toContain('800');
    expect(singleModel).not.toContain('10,800');
    expect(singleModel).not.toContain('Total');
    expect(singleModel?.split('\n').filter((line) => line.includes('────'))).toHaveLength(1);

    // Zero-cache sessions still show the dedicated Cache column with 0 instead of omitting it.
    const zeroCache = formatTuiExitUsageSummary({
      bySource: [
        {
          source: 'worker',
          label: 'Worker',
          model: 'minimax/DeepSeek-Flash',
          requests: 1,
          inputTokens: 19_852,
          outputTokens: 314,
          reasoningTokens: 147,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 20_313,
          costUsd: 0,
        },
      ],
    });
    expect(zeroCache).toBeDefined();
    expect(zeroCache).toContain('Cache');
    expect(zeroCache).toContain('19,852');
    expect(zeroCache).toContain('314');
    expect(zeroCache).not.toContain('20,313');

    // Multi-agent shows role suffix across worker, advisor, compaction, and subagent.
    const multiAgentUsage = {
      bySource: [
        {
          source: 'worker' as const,
          label: 'Worker',
          model: 'MiniMax-M3.1-Flash',
          requests: 5,
          inputTokens: 10_000,
          outputTokens: 2_000,
          reasoningTokens: 0,
          cacheReadTokens: 10_000,
          cacheWriteTokens: 0,
          totalTokens: 22_000,
          costUsd: 0.025,
        },
        {
          source: 'advisor' as const,
          label: 'Advisor',
          model: 'gpt-5',
          requests: 1,
          inputTokens: 3_000,
          outputTokens: 500,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 3_500,
          costUsd: 0.02,
        },
        {
          source: 'compaction' as const,
          label: 'Compaction',
          model: 'MiniMax-M3.1-Flash',
          requests: 1,
          inputTokens: 5_000,
          outputTokens: 400,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 5_400,
          costUsd: 0.005,
        },
        {
          source: 'subagent' as const,
          label: 'Subagent',
          model: 'MiniMax-M3.1-Flash',
          requests: 2,
          inputTokens: 4_000,
          outputTokens: 900,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 4_900,
          costUsd: 0.01,
        },
      ],
      totalWithBuiltins: {
        inputTokens: 22_000,
        outputTokens: 3_800,
        reasoningTokens: 0,
        cacheReadTokens: 10_000,
        cacheWriteTokens: 0,
        totalTokens: 35_800,
        costUsd: 0.06,
      },
    };
    const exitMessage = formatTuiExitMessage('mvs_demo123', undefined, false, multiAgentUsage);
    expect(exitMessage).toContain('MiniMax-M3.1-Flash (worker)');
    expect(exitMessage).not.toContain('(thinker)');
    expect(exitMessage).toContain('gpt-5 (advisor)');
    expect(exitMessage).toContain('MiniMax-M3.1-Flash (compaction)');
    expect(exitMessage).toContain('MiniMax-M3.1-Flash (subagent)');
    expect(exitMessage).toContain('Total');
    expect(exitMessage).toContain('22,000');
    expect(exitMessage).toContain('10,000 (31%)');
    expect(exitMessage).toContain('3,800');
    expect(exitMessage).not.toContain('35,800');
    expect(exitMessage).toContain('$0.0600');
    expect(exitMessage).toContain('ncode --session mvs_demo123');
  });
});
