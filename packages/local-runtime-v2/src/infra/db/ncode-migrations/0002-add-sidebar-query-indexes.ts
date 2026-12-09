import { tableHasColumn, type NcodeMigrationEntry } from '../ncode-migrate.js';

/**
 * Add covering-order and root-session lookup indexes for SidebarQueryService:
 *
 * 1. `idx_ncode_projects_sidebar_position_v1` matches the sidebar project page
 *    `WHERE hidden = 0 AND pinned = 0` and `ORDER BY pinned DESC, order_index ASC,
 *    COALESCE(listed_at_ms, created_at_ms) DESC, project_id ASC`, eliminating the
 *    temp B-tree sort so `LIMIT` stops after the first page instead of evaluating
 *    correlated subqueries for every project.
 * 2. `idx_ncode_sessions_project_root_recency_v1` indexes parentless v3 sessions
 *    by `(project_id, archived, updated_at_ms DESC, created_at_ms DESC, session_id ASC)`
 *    without excluding `visibility = 'hidden'` or `session_kind = 'cron'`, so SQLite
 *    can prove the partial-index predicate for `eligible()`, `listedProjectPredicate()`,
 *    `sidebarPredicate()`, and preview/session pagination instead of scanning all
 *    root sessions via `idx_local_runtime_sessions_parent_recency_v3`.
 */
export const migration: NcodeMigrationEntry = {
  id: '0002_add_sidebar_query_indexes',
  baseUpstreamVersion: 76,
  up(database) {
    if (
      tableHasColumn(database, 'local_runtime_projects', 'listed_at_ms') &&
      tableHasColumn(database, 'local_runtime_projects', 'created_at_ms')
    ) {
      database.exec(`
        CREATE INDEX IF NOT EXISTS idx_ncode_projects_sidebar_position_v1
        ON local_runtime_projects(
          hidden,
          pinned DESC,
          order_index ASC,
          COALESCE(listed_at_ms, created_at_ms) DESC,
          project_id ASC
        );
      `);
    }
    if (
      tableHasColumn(database, 'local_runtime_sessions', 'project_id') &&
      tableHasColumn(database, 'local_runtime_sessions', 'parent_session_id')
    ) {
      database.exec(`
        CREATE INDEX IF NOT EXISTS idx_ncode_sessions_project_root_recency_v1
        ON local_runtime_sessions(
          project_id,
          archived,
          updated_at_ms DESC,
          created_at_ms DESC,
          session_id ASC
        )
        WHERE columnar_version = 3 AND parent_session_id IS NULL;
      `);
    }
  },
};
