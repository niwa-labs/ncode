import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createSessionAuxiliaryUsageFileStore,
  createSessionAuxiliaryUsageRegistry,
} from './auxiliary-usage.js';
import { SessionContentApplication } from '../../../application/session/content-application.js';
import { SessionQueryApplication } from '../../../application/session/query-application.js';
import { STRUCTURER_SESSION_PURPOSE } from '../../turn-system/context-structurer/index.js';

const tmpDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ncode-aux-usage-test-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('SessionAuxiliaryUsageRegistry & SessionContentApplication.getSessionUsage rollup', () => {
  it('persists auxiliary usage atomically, filters by timestamp range, and cleans up on release', () => {
    const dataDir = createTempDir();
    const store = createSessionAuxiliaryUsageFileStore(dataDir);
    const registry = createSessionAuxiliaryUsageRegistry({ store });

    registry.record({
      sessionId: 'sess-1',
      source: 'thinker',
      model: 'minimax/MiniMax-M3.1-Flash',
      childSessionId: 'child-thinker-1',
      inputTokens: 1_000,
      outputTokens: 200,
      cacheReadTokens: 300,
      costUsd: 0.001,
      timestamp: 1_000,
    });
    registry.record({
      sessionId: 'sess-1',
      source: 'advisor',
      label: 'advisor_review',
      model: 'minimax/MiniMax-M4',
      inputTokens: 2_500,
      outputTokens: 150,
      costUsd: 0.004,
      timestamp: 2_000,
    });

    // Reload from disk verifies atomic persistence.
    const reloaded = createSessionAuxiliaryUsageRegistry({ store });
    expect(reloaded.list('sess-1')).toHaveLength(2);
    expect(reloaded.list('sess-1', { from: 1_500 })).toHaveLength(1);
    expect(reloaded.list('sess-1', { to: 1_500 })).toHaveLength(1);

    reloaded.release('sess-1');
    expect(createSessionAuxiliaryUsageRegistry({ store }).list('sess-1')).toEqual([]);
  });

  it('aggregates Worker + Thinker + Advisor + Compaction + child subagent in bySource and totalWithBuiltins without double-counting context-structurer', async () => {
    const auxUsage = createSessionAuxiliaryUsageRegistry();
    // Thinker recorded in auxiliary ledger (linked to hidden child session `child-thinker`)
    auxUsage.record({
      sessionId: 'sess-main',
      source: 'thinker',
      label: 'thinker',
      model: 'minimax/MiniMax-M3.1-Flash',
      childSessionId: 'child-thinker',
      inputTokens: 3_000,
      outputTokens: 400,
      cacheReadTokens: 500,
      costUsd: 0.002,
      timestamp: 100,
    });
    // Advisor recorded in auxiliary ledger
    auxUsage.record({
      sessionId: 'sess-main',
      source: 'advisor',
      label: 'advisor_review',
      model: 'minimax/MiniMax-M4',
      inputTokens: 5_000,
      outputTokens: 300,
      cacheReadTokens: 1_000,
      costUsd: 0.01,
      timestamp: 200,
    });
    // Compaction summary recorded in auxiliary ledger
    auxUsage.record({
      sessionId: 'sess-main',
      source: 'compaction',
      label: 'compaction',
      model: 'minimax/MiniMax-M3.1-Flash',
      inputTokens: 2_000,
      outputTokens: 250,
      costUsd: 0.0015,
      timestamp: 300,
    });

    const usageBySession: Record<string, { summary: Record<string, number>; rows: Array<Record<string, unknown>> }> = {
      'sess-main': {
        summary: {
          inputTokens: 10_000,
          outputTokens: 1_500,
          reasoningTokens: 200,
          cacheReadTokens: 4_000,
          cacheWriteTokens: 100,
          totalTokens: 11_700,
          costUsd: 0.02,
          turns: 2,
        },
        rows: [
          {
            id: 1,
            sessionId: 'sess-main',
            agentName: 'main',
            model: 'minimax/MiniMax-M3.1-Flash',
            inputTokens: 4_000,
            outputTokens: 500,
            reasoningTokens: 100,
            cacheReadTokens: 1_000,
            cacheWriteTokens: 100,
            costUsd: 0.008,
            timestamp: 50,
          },
          {
            id: 2,
            sessionId: 'sess-main',
            agentName: 'main',
            model: 'minimax/MiniMax-M3.1-Flash',
            inputTokens: 6_000,
            outputTokens: 1_000,
            reasoningTokens: 100,
            cacheReadTokens: 3_000,
            cacheWriteTokens: 0,
            costUsd: 0.012,
            timestamp: 150,
          },
        ],
      },
      // Hidden context-structurer child session ALSO has rows in DB — MUST NOT be double-counted!
      'child-thinker': {
        summary: {
          inputTokens: 3_000,
          outputTokens: 400,
          reasoningTokens: 0,
          cacheReadTokens: 500,
          cacheWriteTokens: 0,
          totalTokens: 3_400,
          costUsd: 0.002,
          turns: 1,
        },
        rows: [
          {
            id: 3,
            sessionId: 'child-thinker',
            agentName: 'main',
            model: 'minimax/MiniMax-M3.1-Flash',
            inputTokens: 3_000,
            outputTokens: 400,
            reasoningTokens: 0,
            cacheReadTokens: 500,
            cacheWriteTokens: 0,
            costUsd: 0.002,
            timestamp: 100,
          },
        ],
      },
      // Delegated subagent child session — SHOULD be included under source: 'subagent'!
      'child-subagent-1': {
        summary: {
          inputTokens: 4_500,
          outputTokens: 600,
          reasoningTokens: 50,
          cacheReadTokens: 800,
          cacheWriteTokens: 0,
          totalTokens: 5_150,
          costUsd: 0.006,
          turns: 1,
        },
        rows: [
          {
            id: 4,
            sessionId: 'child-subagent-1',
            agentName: 'research',
            model: 'anthropic/claude-sonnet-4-6',
            inputTokens: 4_500,
            outputTokens: 600,
            reasoningTokens: 50,
            cacheReadTokens: 800,
            cacheWriteTokens: 0,
            costUsd: 0.006,
            timestamp: 250,
          },
        ],
      },
    };

    const app = new SessionContentApplication({
      messages: { list: vi.fn() } as never,
      sources: { list: vi.fn(), getToolDetail: vi.fn() } as never,
      maintenance: { tryRunExclusive: vi.fn() } as never,
      staleCompactionRepair: { repair: vi.fn() } as never,
      files: {} as never,
      inputSummaries: { list: vi.fn() } as never,
      usage: {
        readSession: vi.fn(async ({ sessionId }: { sessionId: string }) => usageBySession[sessionId]!),
        summarizeSession: vi.fn(),
      } as never,
      peekContext: {} as never,
      queryCollapse: { listByKeys: vi.fn() } as never,
      conversationActions: { project: vi.fn() } as never,
      conversationMutation: { isActive: () => false },
      auxiliaryUsage: auxUsage,
      childSessions: {
        listChildren: vi.fn(async () => [
          {
            sessionId: 'child-thinker',
            title: 'Context structurer',
            purpose: STRUCTURER_SESSION_PURPOSE,
          },
          {
            sessionId: 'child-subagent-1',
            title: 'Codebase Researcher',
            purpose: 'local-task:subagent',
          },
        ]),
      },
    });

    const result = await app.getSessionUsage({} as never, { id: 'sess-main' });

    // Worker summary & rows remain 100% backward compatible!
    expect(result.summary?.inputTokens).toBe(10_000);
    expect(result.summary?.totalTokens).toBe(11_700);
    expect(result.rows).toHaveLength(2);

    // bySource sorted strictly: worker -> thinker -> advisor -> compaction -> subagent
    expect(result.bySource?.map((s) => s.source)).toEqual([
      'worker',
      'thinker',
      'advisor',
      'compaction',
      'subagent',
    ]);
    expect(result.bySource?.[0]).toMatchObject({
      source: 'worker',
      label: 'worker',
      model: 'minimax/MiniMax-M3.1-Flash',
      requests: 2,
      inputTokens: 10_000,
      outputTokens: 1_500,
      reasoningTokens: 200,
      totalTokens: 11_700,
    });
    // Thinker counted ONCE (not double-counted from child-thinker DB row!)
    expect(result.bySource?.[1]).toMatchObject({
      source: 'thinker',
      label: 'thinker',
      requests: 1,
      inputTokens: 3_000,
      outputTokens: 400,
    });
    expect(result.bySource?.[2]).toMatchObject({
      source: 'advisor',
      label: 'advisor_review',
      model: 'minimax/MiniMax-M4',
      inputTokens: 5_000,
      outputTokens: 300,
    });
    expect(result.bySource?.[3]).toMatchObject({
      source: 'compaction',
      label: 'compaction',
      inputTokens: 2_000,
      outputTokens: 250,
    });
    expect(result.bySource?.[4]).toMatchObject({
      source: 'subagent',
      label: 'Codebase Researcher',
      model: 'anthropic/claude-sonnet-4-6',
      sessionId: 'child-subagent-1',
      inputTokens: 4_500,
      outputTokens: 600,
    });

    // totalWithBuiltins sums all 5 sources accurately!
    expect(result.totalWithBuiltins).toMatchObject({
      inputTokens: 10_000 + 3_000 + 5_000 + 2_000 + 4_500,
      outputTokens: 1_500 + 400 + 300 + 250 + 600,
      reasoningTokens: 200 + 50,
      cacheReadTokens: 4_000 + 500 + 1_000 + 800,
      cacheWriteTokens: 100,
      totalTokens: 11_700 + 3_400 + 5_300 + 2_250 + 5_150,
      turns: 6,
    });
    expect(result.totalWithBuiltins?.costUsd).toBeCloseTo(0.02 + 0.002 + 0.01 + 0.0015 + 0.006, 6);
  });

  it('enriches SessionQueryApplication listSessions with batch stats and auxiliary cost', async () => {
    const auxUsage = createSessionAuxiliaryUsageRegistry();
    auxUsage.record({
      sessionId: 'sess-main',
      source: 'advisor',
      label: 'advisor',
      model: 'minimax/MiniMax-M4',
      inputTokens: 4_000,
      outputTokens: 500,
      reasoningTokens: 0,
      cacheReadTokens: 1_000,
      cacheWriteTokens: 0,
      totalTokens: 4_500,
      costUsd: 0.015,
      timestampMs: 100,
    });

    const queryApp = new SessionQueryApplication({
      service: {
        list: vi.fn(async () => ({
          sessions: [
            {
              sessionId: 'sess-main',
              agentName: 'main',
              sessionType: 'root',
              title: 'Main session',
              archived: false,
              status: 'idle',
              createdAtMs: 1,
              updatedAtMs: 2,
              workspaceDir: '/repo',
              runtime: 'pi-agent',
              sessionKind: 'conversation',
            },
          ],
          hasMore: false,
        })),
        search: vi.fn(),
        tree: vi.fn(),
        get: vi.fn(),
      } as never,
      readStatsBatch: vi.fn(async () =>
        new Map([
          [
            'sess-main',
            {
              turns: 25,
              userTurns: 4,
              contextTokens: 180_000,
              totalTokens: 200_000,
              cacheReadTokens: 50_000,
              sizeBytes: 1_500_000,
              costUsd: 0.25,
            },
          ],
        ]),
      ),
      auxiliaryUsage: auxUsage,
    });

    const page = await queryApp.listSessions({} as never, { name: 'main' });
    expect(page.sessions[0]?.stats).toMatchObject({
      turns: 25,
      userTurns: 4,
      contextTokens: 180_000,
      totalTokens: 204_500,
      cacheReadTokens: 51_000,
      sizeBytes: 1_500_000,
    });
    expect(page.sessions[0]?.stats?.costUsd).toBeCloseTo(0.265, 6);
  });
});
