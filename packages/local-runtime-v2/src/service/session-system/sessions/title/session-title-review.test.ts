import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger as runtimeLogger } from '@mavis/shared/local-runtime-logging';

import { DatabaseClient } from '../../../../infra/db/client.js';
import { initializeDatabase } from '../../../../infra/db/initialize.js';
import { sessions as sessionsTable } from '../../../../infra/db/schema/sessions.js';
import { eq } from 'drizzle-orm';
import {
  ensureResolvedSessionHistoryPaths,
  resolveSessionHistoryPaths,
} from '../../messages/history/session-history-paths.js';
import { SessionRecordService } from '../lifecycle/record-service.js';
import { createSessionStateWriter } from '../recovery/capabilities.js';
import { createSessionRepository } from '../repo/drizzle.js';
import { parseSessionExtraData } from '../repo/drizzle/codec.js';
import {
  SessionTitleModelAdapter,
} from './session-title-model-adapter.js';
import {
  SessionTitleReviewService,
  type SessionTitleReviewMode,
  type SessionTitleReviewOutcome,
} from './session-title-review-service.js';
import {
  SessionTitleService,
  type SessionTitleModelInput,
  type SessionTitleReviewDecision,
} from './session-title-service.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function createSqliteFixture() {
  const dataDir = await mkdtemp(join(tmpdir(), 'session-title-review-unit-'));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const database = new DatabaseClient({ dataDir });
  cleanups.push(() => database.close());
  await initializeDatabase({ database, dataDir });
  let now = 1_000;
  const sessions = createSessionRepository({
    db: database.db,
    nowMs: () => ++now,
  });
  const records = new SessionRecordService({
    sessions,
    metadata: sessions,
    agents: { getDefaults: async () => undefined },
    runLocation: { resolve: async () => undefined },
    titlePolicy: { blocks: async () => false },
    facts: { handle: vi.fn() },
  });
  return { database, sessions, records };
}

describe('session title App-locale fallback and post-reply review pass', () => {
  it('normalizes legacy deferred titleReviewState to pending in codec', () => {
    const parsed = parseSessionExtraData(
      JSON.stringify({
        titleSource: 'auto',
        titleReviewState: 'deferred',
        titleReviewTurnId: 'turn-1',
        titleReviewAttempts: 1,
      }),
    );
    expect(parsed).toMatchObject({
      titleSource: 'auto',
      titleReviewState: 'pending',
      titleReviewTurnId: 'turn-1',
      titleReviewAttempts: 1,
    });
  });

  it('appends App-locale fallback to first-turn title prompt and awaits waitForPending', async () => {
    const { sessions, records } = await createSqliteFixture();
    await sessions.create({
      sessionId: 'sess-locale',
      agentName: 'mavis',
      workspaceDir: '/tmp/ws',
      runtime: 'pi-agent',
      sessionType: 'branch',
      sessionKind: 'conversation',
    });

    let resolveModel!: (title: string | null) => void;
    const prompts: SessionTitleModelInput[] = [];
    const titles = new SessionTitleService({
      sessions,
      locale: () => 'zh-CN',
      model: {
        summarize: (input) => {
          prompts.push(input);
          return new Promise<string | null>((resolve) => {
            resolveModel = resolve;
          });
        },
      },
      commitTitle: async (sessionId, title, expectedTitle, outcome) => {
        await records.mutateSession(
          sessionId,
          outcome === 'success'
            ? { title, titleSource: 'auto', titleReviewState: 'pending' }
            : { title, titleSource: 'default', titleReviewState: 'pending' },
          undefined,
          { title: expectedTitle, source: 'default' },
        );
      },
    });

    titles.generate('sess-locale', 'pnpm test');
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    expect(prompts[0]?.userPrompt).toContain('App locale (fallback only): zh-CN');
    expect(prompts[0]?.systemPrompt).toContain(
      'The App locale given after the message is only a fallback:',
    );

    let waited = false;
    const waitPromise = titles.waitForPending('sess-locale').then(() => {
      waited = true;
    });
    await Promise.resolve();
    expect(waited).toBe(false);

    resolveModel('运行测试套件');
    await waitPromise;
    expect(waited).toBe(true);

    const updated = await sessions.get('sess-locale');
    expect(updated?.title).toBe('运行测试套件');
    expect(updated?.titleSource).toBe('auto');
    expect(updated?.titleReviewState).toBe('pending');
  });

  it('parses review_session_title tool calls strictly in SessionTitleModelAdapter', async () => {
    const responses: Array<Array<Record<string, unknown>>> = [
      [{ type: 'toolCall', id: 'tc-1', name: 'review_session_title', arguments: { action: 'keep' } }],
      [
        {
          type: 'toolCall',
          id: 'tc-2',
          name: 'review_session_title',
          arguments: { action: 'replace', title: 'Fix OAuth callback loop' },
        },
      ],
      [
        { type: 'text', text: 'extra text not allowed' },
        { type: 'toolCall', id: 'tc-3', name: 'review_session_title', arguments: { action: 'keep' } },
      ],
      [
        {
          type: 'toolCall',
          id: 'tc-4',
          name: 'review_session_title',
          arguments: { action: 'replace' },
        },
      ],
    ];
    const adapter = new SessionTitleModelAdapter({
      buildAgentConfig: async () => ({}),
      resolveModel: async () => ({ model: 'test-model' }),
      stream: () => ({
        result: async () => ({
          stopReason: 'toolUse',
          content: responses.shift() ?? [],
        }),
      }),
    });
    const session = {
      sessionId: 's1',
      agentName: 'mavis',
      workspaceDir: '/tmp',
      runtime: 'pi-agent' as const,
      sessionType: 'branch' as const,
      sessionKind: 'conversation' as const,
      archived: false,
      status: 'idle' as const,
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    const baseInput: SessionTitleModelInput = {
      session,
      systemPrompt: 'sys',
      userPrompt: '{}',
      maxTokens: 1_000,
      timeoutMs: 5_000,
    };

    expect(await adapter.review(baseInput)).toEqual({ action: 'keep' });
    expect(await adapter.review(baseInput)).toEqual({
      action: 'replace',
      title: 'Fix OAuth callback loop',
    });
    expect(await adapter.review(baseInput)).toBeNull();
    expect(await adapter.review(baseInput)).toBeNull();
  });

  it('keeps or replaces automatic titles after reply and marks review completed', async () => {
    const { sessions, records } = await createSqliteFixture();
    await sessions.create({
      sessionId: 'sess-keep',
      agentName: 'mavis',
      workspaceDir: '/tmp/ws',
      runtime: 'pi-agent',
      sessionType: 'branch',
      sessionKind: 'conversation',
      title: 'Initial auto title',
      titleSource: 'auto',
      titleReviewState: 'pending',
    });
    await sessions.create({
      sessionId: 'sess-replace',
      agentName: 'mavis',
      workspaceDir: '/tmp/ws',
      runtime: 'pi-agent',
      sessionType: 'branch',
      sessionKind: 'conversation',
      title: 'Check file',
      titleSource: 'auto',
      titleReviewState: 'pending',
    });

    const outcomes: Array<[SessionTitleReviewOutcome, SessionTitleReviewMode]> = [];
    const receivedPrompts: string[] = [];
    const reviewer = new SessionTitleReviewService({
      sessions,
      locale: () => 'en-US',
      model: {
        review: async (input): Promise<SessionTitleReviewDecision | null> => {
          receivedPrompts.push(input.userPrompt);
          if (input.session.sessionId === 'sess-keep') return { action: 'keep' };
          return { action: 'replace', title: 'Fix SQLite vacuum leak' };
        },
      },
      commitTitle: async (sessionId, title, expected) => {
        await records.mutateSession(
          sessionId,
          { title, titleSource: 'auto', titleReviewState: 'completed' },
          undefined,
          expected,
        );
      },
      onOutcome: (outcome, mode) => outcomes.push([outcome, mode]),
    });

    await reviewer.review({
      sessionId: 'sess-keep',
      turnId: 'turn-1',
      userInputs: ['Help me check logs'],
      finalReply: 'Sure, please share the log path.',
    });
    await reviewer.review({
      sessionId: 'sess-replace',
      turnId: 'turn-1',
      userInputs: ['Check client.ts'],
      finalReply: 'Found and fixed the SQLite incremental vacuum leak.',
    });

    const kept = await sessions.get('sess-keep');
    expect(kept?.title).toBe('Initial auto title');
    expect(kept?.titleReviewState).toBe('completed');
    expect(kept?.titleReviewTurnId).toBe('turn-1');

    const replaced = await sessions.get('sess-replace');
    expect(replaced?.title).toBe('Fix SQLite vacuum leak');
    expect(replaced?.titleSource).toBe('auto');
    expect(replaced?.titleReviewState).toBe('completed');
    expect(JSON.parse(receivedPrompts[1]!)).toMatchObject({
      currentTitle: 'Check file',
      titleState: 'automatic',
      appLocale: 'en-US',
    });
    expect(outcomes).toEqual([
      ['kept', 'review'],
      ['updated', 'review'],
    ]);
  });

  it('retries fallback titles up to 3 attempts and stops after reaching the cap', async () => {
    const { sessions, records } = await createSqliteFixture();
    await sessions.create({
      sessionId: 'sess-fallback',
      agentName: 'mavis',
      workspaceDir: '/tmp/ws',
      runtime: 'pi-agent',
      sessionType: 'branch',
      sessionKind: 'conversation',
      title: 'pnpm test...',
      titleSource: 'default',
      titleReviewState: 'pending',
    });

    const reviewCalls = vi.fn(async (): Promise<SessionTitleReviewDecision | null> => null);
    const reviewer = new SessionTitleReviewService({
      sessions,
      providerRetryDelaysMs: [],
      model: { review: reviewCalls },
      commitTitle: async (sessionId, title, expected) => {
        await records.mutateSession(
          sessionId,
          { title, titleSource: 'auto', titleReviewState: 'completed' },
          undefined,
          expected,
        );
      },
    });

    await reviewer.review({
      sessionId: 'sess-fallback',
      turnId: 'turn-1',
      userInputs: ['pnpm test'],
      finalReply: '',
    });
    expect(await sessions.get('sess-fallback')).toMatchObject({
      titleReviewState: 'pending',
      titleReviewAttempts: 1,
    });

    await reviewer.review({
      sessionId: 'sess-fallback',
      turnId: 'turn-2',
      userInputs: ['pnpm test'],
      finalReply: 'Tests failed.',
    });
    expect(await sessions.get('sess-fallback')).toMatchObject({
      titleReviewState: 'pending',
      titleReviewAttempts: 2,
    });

    await reviewer.review({
      sessionId: 'sess-fallback',
      turnId: 'turn-3',
      userInputs: ['pnpm test'],
      finalReply: 'Tests still failing.',
    });
    expect(await sessions.get('sess-fallback')).toMatchObject({
      titleReviewState: 'completed',
      titleReviewAttempts: 3,
    });

    const callsAfterThree = reviewCalls.mock.calls.length;
    await reviewer.review({
      sessionId: 'sess-fallback',
      turnId: 'turn-4',
      userInputs: ['pnpm test'],
      finalReply: 'Done.',
    });
    expect(reviewCalls.mock.calls.length).toBe(callsAfterThree);
  });

  it('protects manual renames both before and during an in-flight title review', async () => {
    const { sessions, records } = await createSqliteFixture();
    await sessions.create({
      sessionId: 'sess-manual',
      agentName: 'mavis',
      workspaceDir: '/tmp/ws',
      runtime: 'pi-agent',
      sessionType: 'branch',
      sessionKind: 'conversation',
      title: 'Auto title',
      titleSource: 'auto',
      titleReviewState: 'pending',
    });

    const reviewSpy = vi.fn(async (): Promise<SessionTitleReviewDecision | null> => ({
      action: 'replace',
      title: 'Should not apply',
    }));
    const reviewer = new SessionTitleReviewService({
      sessions,
      model: { review: reviewSpy },
      commitTitle: async (sessionId, title, expected) => {
        await records.mutateSession(
          sessionId,
          { title, titleSource: 'auto', titleReviewState: 'completed' },
          undefined,
          expected,
        );
      },
    });

    await records.mutateSession('sess-manual', { title: 'My Manual Title' });
    expect(await sessions.get('sess-manual')).toMatchObject({
      title: 'My Manual Title',
      titleSource: 'manual',
      titleReviewState: 'completed',
    });

    await reviewer.review({
      sessionId: 'sess-manual',
      turnId: 'turn-1',
      userInputs: ['hello'],
      finalReply: 'world',
    });
    expect(reviewSpy).not.toHaveBeenCalled();

    // Also verify concurrent manual rename during in-flight review
    await sessions.create({
      sessionId: 'sess-race',
      agentName: 'mavis',
      workspaceDir: '/tmp/ws',
      runtime: 'pi-agent',
      sessionType: 'branch',
      sessionKind: 'conversation',
      title: 'Auto title',
      titleSource: 'auto',
      titleReviewState: 'pending',
    });
    let resolveReview!: (decision: SessionTitleReviewDecision | null) => void;
    const outcomes: Array<[SessionTitleReviewOutcome, SessionTitleReviewMode]> = [];
    const raceReviewer = new SessionTitleReviewService({
      sessions,
      model: {
        review: () =>
          new Promise<SessionTitleReviewDecision | null>((resolve) => {
            resolveReview = resolve;
          }),
      },
      commitTitle: async (sessionId, title, expected) => {
        await records.mutateSession(
          sessionId,
          { title, titleSource: 'auto', titleReviewState: 'completed' },
          undefined,
          expected,
        );
      },
      onOutcome: (outcome, mode) => outcomes.push([outcome, mode]),
    });

    const pendingReview = raceReviewer.review({
      sessionId: 'sess-race',
      turnId: 'turn-1',
      userInputs: ['hello'],
      finalReply: 'world',
    });
    await vi.waitFor(() => expect(resolveReview).toBeDefined());
    await records.mutateSession('sess-race', { title: 'Renamed mid-flight' });
    resolveReview({ action: 'replace', title: 'Stale replacement' });
    await pendingReview;

    expect(await sessions.get('sess-race')).toMatchObject({
      title: 'Renamed mid-flight',
      titleSource: 'manual',
      titleReviewState: 'completed',
    });
    expect(outcomes).toEqual([['skipped_race', 'review']]);
  });

  it('aborts in-flight fallback review on close() and releases the abandoned claim', async () => {
    const { sessions, records, database } = await createSqliteFixture();
    await sessions.create({
      sessionId: 'sess-abort',
      agentName: 'mavis',
      workspaceDir: '/tmp/ws',
      runtime: 'pi-agent',
      sessionType: 'branch',
      sessionKind: 'conversation',
      title: 'raw text',
      titleSource: 'default',
      titleReviewState: 'pending',
    });

    let capturedSignal: AbortSignal | undefined;
    const reviewer = new SessionTitleReviewService({
      sessions,
      model: {
        review: (input) =>
          new Promise<SessionTitleReviewDecision | null>((_resolve, reject) => {
            capturedSignal = input.signal;
            input.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true,
            });
          }),
      },
      commitTitle: async (sessionId, title, expected) => {
        await records.mutateSession(
          sessionId,
          { title, titleSource: 'auto', titleReviewState: 'completed' },
          undefined,
          expected,
        );
      },
    });

    const pending = reviewer.review({
      sessionId: 'sess-abort',
      turnId: 'turn-1',
      userInputs: ['raw text'],
      finalReply: 'response',
    });
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    expect((await sessions.get('sess-abort'))?.titleReviewAttempts).toBe(1);

    await reviewer.close();
    await pending;
    expect(capturedSignal?.aborted).toBe(true);
    const released = await sessions.get('sess-abort');
    expect(released?.titleReviewState).toBe('pending');
    expect(released?.titleReviewAttempts).toBe(0);

    // Ensure SQLite row persisted cleanly
    const row = database.db
      .select({ extraDataJson: sessionsTable.extraDataJson })
      .from(sessionsTable)
      .where(eq(sessionsTable.sessionId, 'sess-abort'))
      .get();
    expect(JSON.parse(row!.extraDataJson)).toMatchObject({
      titleReviewState: 'pending',
      titleReviewAttempts: 0,
    });
  });
});

describe('selective session app version tracking', () => {
  it('writes version on create, stays silent on same-version turns, and logs once on change', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'session-app-version-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const database = new DatabaseClient({ dataDir });
    cleanups.push(() => database.close());
    await initializeDatabase({ database, dataDir });
    const infoSpy = vi.spyOn(runtimeLogger, 'info');

    let now = 10_000;
    const sessions = createSessionRepository({
      db: database.db,
      nowMs: () => ++now,
    });
    const recordsV1 = new SessionRecordService({
      sessions,
      metadata: {
        create: (input) => sessions.create({ ...input, runtime: 'pi-agent' }),
        update: (sessionId, fields, expectedModel, expectedTitle) =>
          sessions.update(sessionId, fields, expectedModel, expectedTitle),
        delete: (sessionId) => sessions.delete(sessionId),
      },
      agents: { getDefaults: async () => ({ defaultWorkspaceDir: dataDir }) },
      runLocation: { resolve: async () => undefined },
      titlePolicy: { blocks: async () => false },
      facts: { handle: vi.fn() },
      appVersion: '0.5.12',
    });

    // Legacy row without version decodes cleanly.
    expect(parseSessionExtraData('{}')).toEqual({});
    await sessions.create({
      sessionId: 'sess-legacy',
      agentName: 'main',
      workspaceDir: dataDir,
      runtime: 'pi-agent',
    });
    const legacy = await sessions.get('sess-legacy');
    expect(legacy?.createdAppVersion).toBeUndefined();
    expect(legacy?.lastAppVersion).toBeUndefined();

    // Create with appVersion writes both fields and logs once.
    const created = await recordsV1.createSession({
      sessionId: 'sess-v1',
      agentName: 'main',
      workspaceDir: dataDir,
    });
    expect(created.createdAppVersion).toBe('0.5.12');
    expect(created.lastAppVersion).toBe('0.5.12');
    expect(infoSpy).toHaveBeenCalledWith(
      {
        event: 'session_created',
        session_id: 'sess-v1',
        app_version: '0.5.12',
      },
      expect.any(String),
    );
    infoSpy.mockClear();

    // Read-only get/list must never mutate or log.
    await sessions.get('sess-v1');
    await sessions.list();
    expect(infoSpy).not.toHaveBeenCalled();

    // Same-version turn activation must stay silent.
    const stateV1 = createSessionStateWriter(sessions, { appVersion: '0.5.12' });
    await stateV1.markStarted({
      sessionId: 'sess-v1',
      turnId: 'turn-1',
      turnSequence: 1,
      eventId: 'ev-1',
    });
    expect(infoSpy).not.toHaveBeenCalled();

    // Version change on turn activation updates lastAppVersion only and logs once.
    const stateV2 = createSessionStateWriter(sessions, { appVersion: '0.5.13' });
    await stateV2.markStarted({
      sessionId: 'sess-v1',
      turnId: 'turn-2',
      turnSequence: 2,
      eventId: 'ev-2',
    });
    const afterUpgrade = await sessions.get('sess-v1');
    expect(afterUpgrade?.createdAppVersion).toBe('0.5.12');
    expect(afterUpgrade?.lastAppVersion).toBe('0.5.13');
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy).toHaveBeenCalledWith(
      {
        event: 'session_app_version_changed',
        session_id: 'sess-v1',
        previous_app_version: '0.5.12',
        app_version: '0.5.13',
      },
      expect.any(String),
    );
    infoSpy.mockClear();

    // Subsequent turn on the same new version is silent again.
    await stateV2.markStarted({
      sessionId: 'sess-v1',
      turnId: 'turn-3',
      turnSequence: 3,
      eventId: 'ev-3',
    });
    expect(infoSpy).not.toHaveBeenCalled();

    // Legacy row transitioning to 0.5.13 records previous_app_version: null and keeps createdAppVersion absent.
    await stateV2.markStarted({
      sessionId: 'sess-legacy',
      turnId: 'turn-legacy-1',
      turnSequence: 1,
      eventId: 'ev-legacy-1',
    });
    const legacyAfter = await sessions.get('sess-legacy');
    expect(legacyAfter?.createdAppVersion).toBeUndefined();
    expect(legacyAfter?.lastAppVersion).toBe('0.5.13');
    expect(infoSpy).toHaveBeenCalledWith(
      {
        event: 'session_app_version_changed',
        session_id: 'sess-legacy',
        previous_app_version: null,
        app_version: '0.5.13',
      },
      expect.any(String),
    );

    // Manifest records appVersion once on creation.
    const paths = ensureResolvedSessionHistoryPaths(
      resolveSessionHistoryPaths(dataDir, created),
      created,
    );
    expect(JSON.parse(readFileSync(paths.manifest, 'utf8'))).toMatchObject({
      sessionId: 'sess-v1',
      appVersion: '0.5.12',
    });

    infoSpy.mockRestore();
  });
});
