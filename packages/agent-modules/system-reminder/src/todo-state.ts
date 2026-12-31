export type TodoStatus = string;

export interface TodoStateSummary {
  total: number;
  active: number;
  completed: number;
  cancelled: number;
}

/** Counts of a todo list by status; the host's cadence reminder decides what to do with them. */
export function summarizeTodoStatuses(todos: Array<{ status: TodoStatus }>): TodoStateSummary {
  let completed = 0;
  let cancelled = 0;
  let active = 0;

  for (const todo of todos) {
    if (todo.status === 'completed') completed += 1;
    else if (todo.status === 'cancelled') cancelled += 1;
    else active += 1;
  }

  return { total: todos.length, active, completed, cancelled };
}

/**
 * Canonical comparison key for a TodoWrite snapshot (M3.1 dupe wave).
 * JSON of `[content, status, priority]` per item after trim: object key
 * order cannot matter by construction, while item order is kept — a
 * reordered list counts as a change (conservative). Shared by the
 * TodoWrite tool, the cadence projection, and analysis tooling so all
 * three agree on what a no-op write is.
 */
export function todoSnapshotKey(
  items:
    | ReadonlyArray<{
        readonly content?: unknown;
        readonly status?: unknown;
        readonly priority?: unknown;
      }>
    | undefined,
): string {
  return JSON.stringify(
    (items ?? []).map((item) => [
      todoSnapshotText(item?.content),
      todoSnapshotText(item?.status),
      todoSnapshotText(item?.priority),
    ]),
  );
}

function todoSnapshotText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : String(value ?? '');
}
