import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { DatabaseClient } from '../../../../infra/db/client.js';
import { initializeDatabase } from '../../../../infra/db/initialize.js';
import { SidebarQueryService } from './query.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function createSeededDatabase() {
  const dataDir = await mkdtemp(join(tmpdir(), 'ncode-sidebar-query-'));
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  const database = new DatabaseClient({ dataDir });
  cleanup.push(() => database.close());
  await initializeDatabase({ database, dataDir });
  return database;
}

function insertProject(
  database: DatabaseClient,
  opts: {
    projectKind: 'default' | 'workspace';
    workspaceDir: string | null;
    createdAtMs: number;
    listedAtMs?: number | null;
    pinned?: number;
    hidden?: number;
    extraDataJson?: string;
  },
): number {
  const result = database.rawDb
    .prepare(
      `INSERT INTO local_runtime_projects (
         project_kind, workspace_dir, pinned, hidden, extra_data_json,
         created_at_ms, updated_at_ms, listed_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.projectKind,
      opts.workspaceDir,
      opts.pinned ?? 0,
      opts.hidden ?? 0,
      opts.extraDataJson ?? '{}',
      opts.createdAtMs,
      opts.createdAtMs,
      opts.listedAtMs === undefined ? null : opts.listedAtMs,
    ) as unknown as { lastInsertRowid: number | bigint };
  return Number(result.lastInsertRowid);
}

function insertSession(
  database: DatabaseClient,
  opts: {
    sessionId: string;
    projectWorkspaceDir: string | null;
    isDefaultWorkspace?: number;
    sessionType?: string;
    sessionKind?: string;
    status?: string;
    archived?: number;
    visibility?: string;
    agentName?: string;
    createdAtMs: number;
    updatedAtMs: number;
    terminalOutcome?: string;
  },
): void {
  const recordJson = JSON.stringify({
    sessionId: opts.sessionId,
    agentName: opts.agentName ?? 'mavis',
    runtime: 'pi-agent',
    sessionType: opts.sessionType ?? 'branch',
    sessionKind: opts.sessionKind ?? 'conversation',
    status: opts.status ?? 'idle',
    archived: Boolean(opts.archived),
    visibility: opts.visibility ?? 'visible',
    workspaceDir: opts.projectWorkspaceDir ?? '/tmp/default',
    projectWorkspaceDir: opts.projectWorkspaceDir,
    isDefaultWorkspace: Boolean(opts.isDefaultWorkspace),
    createdAtMs: opts.createdAtMs,
    updatedAtMs: opts.updatedAtMs,
  });
  database.rawDb
    .prepare(
      `INSERT INTO local_runtime_sessions (
         session_id, record_json, updated_at_ms, columnar_version, agent_name,
         runtime, session_type, status, archived, visibility, session_kind,
         parent_session_id, workspace_dir, project_workspace_dir,
         is_default_workspace, created_at_ms, extra_data_json
       ) VALUES (?, ?, ?, 3, ?, 'pi-agent', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, '{}')`,
    )
    .run(
      opts.sessionId,
      recordJson,
      opts.updatedAtMs,
      opts.agentName ?? 'mavis',
      opts.sessionType ?? 'branch',
      opts.status ?? 'idle',
      opts.archived ?? 0,
      opts.visibility ?? 'visible',
      opts.sessionKind ?? 'conversation',
      opts.projectWorkspaceDir ?? '/tmp/default',
      opts.projectWorkspaceDir,
      opts.isDefaultWorkspace ?? 0,
      opts.createdAtMs,
    );
  if (opts.terminalOutcome) {
    database.rawDb
      .prepare(
        `INSERT INTO local_runtime_session_agent_state (
           session_id, turn_id, turn_sequence, runtime_seq, event_id,
           terminal_outcome, updated_at_ms
         ) VALUES (?, 'turn-1', 1, 1, 'evt-1', ?, ?)`,
      )
      .run(opts.sessionId, opts.terminalOutcome, opts.updatedAtMs);
  }
}

function captureQueryPlans<T>(database: DatabaseClient, fn: () => T) {
  const plans: Array<{ sql: string; details: string[] }> = [];
  const rawDb = database.rawDb as unknown as {
    prepare: (sqlText: string) => {
      all: (...args: unknown[]) => unknown[];
      get: (...args: unknown[]) => unknown;
    };
  };
  const origPrepare = rawDb.prepare.bind(rawDb);
  rawDb.prepare = (sqlText: string) => {
    const stmt = origPrepare(sqlText);
    for (const method of ['all', 'get'] as const) {
      const orig = stmt[method].bind(stmt);
      stmt[method] = (...args: unknown[]) => {
        const res = orig(...args);
        if (sqlText.trimStart().toUpperCase().startsWith('SELECT') || sqlText.trimStart().toUpperCase().startsWith('WITH')) {
          const rows = origPrepare(`EXPLAIN QUERY PLAN ${sqlText}`).all(...args) as Array<{
            detail: string;
          }>;
          plans.push({ sql: sqlText, details: rows.map((row) => row.detail) });
        }
        return res;
      };
    }
    return stmt;
  };
  try {
    const result = fn();
    return { result, plans };
  } finally {
    rawDb.prepare = origPrepare;
  }
}

describe('SidebarQueryService SQLite query plans and pagination semantics', () => {
  it('uses sidebar position and project root session indexes without temp B-tree sort (with and without ANALYZE)', async () => {
    const database = await createSeededDatabase();

    // Seed enough synthetic projects & sessions to reflect real cardinality.
    insertProject(database, {
      projectKind: 'default',
      workspaceDir: null,
      createdAtMs: 1_000,
      listedAtMs: 1_000,
    });
    insertSession(database, {
      sessionId: 'sess-default-1',
      projectWorkspaceDir: null,
      isDefaultWorkspace: 1,
      sessionType: 'branch',
      createdAtMs: 1_100,
      updatedAtMs: 1_100,
      terminalOutcome: 'completed',
    });

    const projectIds: number[] = [];
    for (let i = 1; i <= 30; i += 1) {
      const dir = `/tmp/sidebar-plan-proj-${i}`;
      const pid = insertProject(database, {
        projectKind: 'workspace',
        workspaceDir: dir,
        createdAtMs: 10_000 + i * 100,
        // Mix explicit listed_at_ms and NULL fallback to created_at_ms.
        listedAtMs: i % 2 === 0 ? 20_000 + i * 100 : null,
      });
      projectIds.push(pid);
      insertSession(database, {
        sessionId: `sess-p${i}-active`,
        projectWorkspaceDir: dir,
        createdAtMs: 30_000 + i * 10,
        updatedAtMs: 30_000 + i * 10,
        terminalOutcome: i % 3 === 0 ? 'completed' : undefined,
      });
      insertSession(database, {
        sessionId: `sess-p${i}-archived`,
        projectWorkspaceDir: dir,
        archived: 1,
        createdAtMs: 25_000 + i * 10,
        updatedAtMs: 25_000 + i * 10,
      });
    }

    const svc = new SidebarQueryService(database.db, () => 100_000);

    const assertOptimalPlans = () => {
      // 1. Unfiltered page 1
      const p1 = captureQueryPlans(database, () => svc.projects({ limit: 4 }));
      const mainPlan = p1.plans.find((plan) =>
        plan.sql.includes('COALESCE("local_runtime_projects"."listed_at_ms"'),
      );
      expect(mainPlan).toBeDefined();
      expect(
        mainPlan!.details.some((d) =>
          d.includes('USING INDEX idx_ncode_projects_sidebar_position_v1'),
        ),
      ).toBe(true);
      expect(mainPlan!.details.some((d) => d.includes('USE TEMP B-TREE'))).toBe(false);
      expect(
        mainPlan!.details.some((d) =>
          d.includes('idx_local_runtime_sessions_parent_recency_v3'),
        ),
      ).toBe(false);
      expect(
        mainPlan!.details.some((d) =>
          d.includes('idx_ncode_sessions_project_root_recency_v1'),
        ),
      ).toBe(true);

      // Preview queries for visible projects must also use the project_id index, not parent_session_id.
      const previewPlans = p1.plans.filter((plan) =>
        plan.sql.toLowerCase().includes('order by "local_runtime_sessions"."updated_at_ms" desc'),
      );
      expect(previewPlans.length).toBeGreaterThan(0);
      for (const previewPlan of previewPlans) {
        expect(
          previewPlan.details.some((d) =>
            d.includes('USING INDEX idx_ncode_sessions_project_root_recency_v1'),
          ),
        ).toBe(true);
        expect(
          previewPlan.details.some((d) =>
            d.includes('idx_local_runtime_sessions_parent_recency_v3'),
          ),
        ).toBe(false);
        expect(previewPlan.details.some((d) => d.includes('USE TEMP B-TREE'))).toBe(false);
      }

      // 2. Filtered projects query (statuses: ['done'])
      const pf = captureQueryPlans(database, () =>
        svc.projects({ limit: 4, filter: { statuses: ['done'] } }),
      );
      const filteredMain = pf.plans.find((plan) =>
        plan.sql.includes('COALESCE("local_runtime_projects"."listed_at_ms"'),
      );
      expect(filteredMain).toBeDefined();
      expect(
        filteredMain!.details.some((d) =>
          d.includes('USING INDEX idx_ncode_projects_sidebar_position_v1'),
        ),
      ).toBe(true);
      expect(filteredMain!.details.some((d) => d.includes('USE TEMP B-TREE'))).toBe(false);
      expect(
        filteredMain!.details.some((d) =>
          d.includes('idx_local_runtime_sessions_parent_recency_v3'),
        ),
      ).toBe(false);
      expect(
        filteredMain!.details.some((d) =>
          d.includes('idx_ncode_sessions_project_root_recency_v1'),
        ),
      ).toBe(true);

      // 3. Per-project sessions query
      const sp = captureQueryPlans(database, () => svc.sessions(projectIds[0], { limit: 6 }));
      const sessionsPlan = sp.plans.find((plan) =>
        plan.sql.toLowerCase().includes('order by "local_runtime_sessions"."updated_at_ms" desc'),
      );
      expect(sessionsPlan).toBeDefined();
      expect(
        sessionsPlan!.details.some((d) =>
          d.includes('USING INDEX idx_ncode_sessions_project_root_recency_v1'),
        ),
      ).toBe(true);
      expect(
        sessionsPlan!.details.some((d) =>
          d.includes('idx_local_runtime_sessions_parent_recency_v3'),
        ),
      ).toBe(false);
      expect(sessionsPlan!.details.some((d) => d.includes('USE TEMP B-TREE'))).toBe(false);
    };

    // Without ANALYZE (matches real un-analyzed user databases).
    assertOptimalPlans();

    // With ANALYZE (ensures sqlite_stat1 preserves the same optimal plans).
    database.rawDb.exec('ANALYZE');
    assertOptimalPlans();
  });

  it('preserves exact ordering, cursor pagination, archived-only workspace listing, extra groups, and filters', async () => {
    const database = await createSeededDatabase();

    // Default project with one active completed session.
    const defaultId = insertProject(database, {
      projectKind: 'default',
      workspaceDir: null,
      createdAtMs: 500,
      listedAtMs: 500,
    });
    insertSession(database, {
      sessionId: 'default-done',
      projectWorkspaceDir: null,
      isDefaultWorkspace: 1,
      createdAtMs: 600,
      updatedAtMs: 600,
      terminalOutcome: 'completed',
    });

    // Project A: listed_at_ms = 5000, 3 active sessions (2 done, 1 working).
    const pA = insertProject(database, {
      projectKind: 'workspace',
      workspaceDir: '/tmp/ws-a',
      createdAtMs: 1000,
      listedAtMs: 5000,
    });
    insertSession(database, {
      sessionId: 'a-1',
      projectWorkspaceDir: '/tmp/ws-a',
      createdAtMs: 1100,
      updatedAtMs: 1100,
      terminalOutcome: 'completed',
    });
    insertSession(database, {
      sessionId: 'a-2',
      projectWorkspaceDir: '/tmp/ws-a',
      createdAtMs: 1200,
      updatedAtMs: 1300,
      terminalOutcome: 'completed',
    });
    insertSession(database, {
      sessionId: 'a-3',
      projectWorkspaceDir: '/tmp/ws-a',
      status: 'started',
      createdAtMs: 1250,
      updatedAtMs: 1400,
    });

    // Project B: listed_at_ms = NULL -> falls back to created_at_ms = 4000; archived-only workspace stays listed.
    const pB = insertProject(database, {
      projectKind: 'workspace',
      workspaceDir: '/tmp/ws-b',
      createdAtMs: 4000,
      listedAtMs: null,
    });
    insertSession(database, {
      sessionId: 'b-archived',
      projectWorkspaceDir: '/tmp/ws-b',
      archived: 1,
      createdAtMs: 4100,
      updatedAtMs: 4100,
    });

    // Project C: explicit workspace with 0 sessions (stays listed via workspaceRoots).
    const pC = insertProject(database, {
      projectKind: 'workspace',
      workspaceDir: '/tmp/ws-c',
      createdAtMs: 3000,
      listedAtMs: 3000,
      extraDataJson: JSON.stringify({ workspaceRoots: ['/tmp/ws-c'] }),
    });

    // Project D: tie on position 3000 with Project C, higher project_id -> comes after C.
    const pD = insertProject(database, {
      projectKind: 'workspace',
      workspaceDir: '/tmp/ws-d',
      createdAtMs: 2000,
      listedAtMs: 3000,
    });
    insertSession(database, {
      sessionId: 'd-done',
      projectWorkspaceDir: '/tmp/ws-d',
      createdAtMs: 2100,
      updatedAtMs: 2100,
      terminalOutcome: 'completed',
    });

    // Hidden and pinned projects must be excluded from unpinned sidebar pages.
    insertProject(database, {
      projectKind: 'workspace',
      workspaceDir: '/tmp/ws-hidden',
      createdAtMs: 9000,
      listedAtMs: 9000,
      hidden: 1,
      extraDataJson: JSON.stringify({ workspaceRoots: ['/tmp/ws-hidden'] }),
    });
    insertProject(database, {
      projectKind: 'workspace',
      workspaceDir: '/tmp/ws-pinned',
      createdAtMs: 9500,
      listedAtMs: 9500,
      pinned: 1,
      extraDataJson: JSON.stringify({ workspaceRoots: ['/tmp/ws-pinned'] }),
    });

    const svc = new SidebarQueryService(database.db, () => 100_000);

    // Page 1 (limit=2, sessionLimit=2, activeSessionId='d-done'):
    // Regular page: [pA (5000), pB (4000)]; extra groups: defaultId + selectedProject (pD).
    const page1 = svc.projects({ limit: 2, sessionLimit: 2, activeSessionId: 'd-done' });
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeDefined();
    expect(page1.groups.map((g) => g.project.projectId)).toEqual([pA, pB, defaultId, pD]);

    const groupA = page1.groups[0]!;
    expect(groupA.matchedCount).toBe(3);
    expect(groupA.entries.map((e) => e.session.sessionId)).toEqual(['a-3', 'a-2']);
    expect(groupA.hasMoreSessions).toBe(true);
    expect(groupA.nextSessionCursor).toBeDefined();

    const groupB = page1.groups[1]!;
    expect(groupB.matchedCount).toBe(0);
    expect(groupB.entries).toEqual([]);
    expect(groupB.hasMoreSessions).toBe(false);

    const groupDExtra = page1.groups[3]!;
    expect(groupDExtra.activeEntry?.session.sessionId).toBe('d-done');

    // Page 2 via cursor: [pC (3000, lower id), pD (3000, higher id)], no extra groups.
    const page2 = svc.projects({
      limit: 2,
      sessionLimit: 2,
      cursor: page1.nextCursor,
      context: page1.context,
    });
    expect(page2.hasMore).toBe(true);
    expect(page2.groups.map((g) => g.project.projectId)).toEqual([pC, pD]);

    // Page 3 via cursor: [defaultId (500)], hasMore=false.
    const page3 = svc.projects({
      limit: 2,
      sessionLimit: 2,
      cursor: page2.nextCursor,
      context: page2.context,
    });
    expect(page3.hasMore).toBe(false);
    expect(page3.groups.map((g) => g.project.projectId)).toEqual([defaultId]);

    // Filtered query: statuses=['done'] -> excludes pB (archived-only), pC (empty), and a-3 (started).
    const donePage = svc.projects({ limit: 10, filter: { statuses: ['done'] } });
    expect(donePage.hasMore).toBe(false);
    expect(donePage.groups.map((g) => g.project.projectId)).toEqual([pA, pD, defaultId]);
    expect(donePage.groups[0]!.matchedCount).toBe(2);
    expect(donePage.groups[0]!.entries.map((e) => e.session.sessionId)).toEqual(['a-2', 'a-1']);

    // Project session cursor continuation from groupA.nextSessionCursor.
    const moreA = svc.sessions(pA, {
      limit: 2,
      cursor: groupA.nextSessionCursor,
      context: page1.context,
    });
    expect(moreA.entries.map((e) => e.session.sessionId)).toEqual(['a-1']);
    expect(moreA.hasMore).toBe(false);
  });
});
