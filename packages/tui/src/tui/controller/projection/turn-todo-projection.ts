import type { TuiTodoItem, TuiTodoStatus } from '../../todo/model.js';

const TODO_STATUSES = new Set<TuiTodoStatus>(['pending', 'in_progress', 'completed', 'cancelled', 'blocked']);

export class TuiTodoProjection {
  private items: readonly TuiTodoItem[] = [];
  private sourceTurnId: string | undefined;

  constructor(private readonly onChange: (items: readonly TuiTodoItem[]) => void) {}

  apply(turnId: string, data: Readonly<Record<string, unknown>>): boolean {
    if (!Array.isArray(data.todos)) return false;
    if (data.todos.length === 0) return this.clear();

    const todoItems = data.todos.flatMap(normalizeTodoItem);
    if (todoItems.length === 0) return false;
    if (sameTodos(this.items, todoItems)) return false;
    this.items = todoItems;
    this.sourceTurnId = turnId;
    this.onChange(this.items);
    return true;
  }

  /**
   * Projects normalized subtasks collected by the companion context-structurer session
   * into the live TUI todo drawer (preserving nesting depth & blocked state).
   */
  applyContextSubtasks(turnId: string, rawSubtasks: unknown): boolean {
    if (!Array.isArray(rawSubtasks) || rawSubtasks.length === 0) return false;
    const byId = new Map<string, { parentId?: string }>();
    const parsed: Array<{ id: string; title: string; status: TuiTodoStatus; parentId?: string }> = [];
    for (const raw of rawSubtasks) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const rec = raw as Readonly<Record<string, unknown>>;
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      const title = typeof rec.title === 'string' ? rec.title.trim() : '';
      if (!id || !title) continue;
      const parentId = typeof rec.parentId === 'string' && rec.parentId.trim() ? rec.parentId.trim() : undefined;
      const status = mapContextSubtaskStatus(rec.status);
      byId.set(id, { ...(parentId ? { parentId } : {}) });
      parsed.push({ id, title, status, ...(parentId ? { parentId } : {}) });
    }
    if (parsed.length === 0) return false;
    const todoItems: TuiTodoItem[] = parsed.map((entry) => {
      let depth = 0;
      let cursor = entry.parentId;
      const seen = new Set<string>([entry.id]);
      while (cursor && depth < 3 && !seen.has(cursor)) {
        seen.add(cursor);
        depth += 1;
        cursor = byId.get(cursor)?.parentId;
      }
      return {
        content: entry.title,
        status: entry.status,
        ...(depth > 0 ? { depth } : {}),
      };
    });
    if (sameTodos(this.items, todoItems)) return false;
    this.items = todoItems;
    this.sourceTurnId = turnId;
    this.onChange(this.items);
    return true;
  }

  clear(): boolean {
    if (this.items.length === 0) return false;
    this.items = [];
    this.sourceTurnId = undefined;
    this.onChange(this.items);
    return true;
  }

  clearSettled(): boolean {
    if (this.items.length === 0 || this.items.some((item) => !isSettled(item.status))) return false;
    return this.clear();
  }

  clearForTurn(turnId: string): boolean {
    return this.sourceTurnId === turnId ? this.clear() : false;
  }
}

function isSettled(status: TuiTodoStatus): boolean {
  return status === 'completed' || status === 'cancelled';
}

function normalizeTodoItem(value: unknown): TuiTodoItem[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const item = value as Readonly<Record<string, unknown>>;
  const content = typeof item.content === 'string' ? item.content.trim() : '';
  if (!content) return [];
  const status = typeof item.status === 'string' ? item.status : '';
  return [
    {
      content,
      status: TODO_STATUSES.has(status as TuiTodoStatus) ? (status as TuiTodoStatus) : 'pending',
    },
  ];
}

function mapContextSubtaskStatus(raw: unknown): TuiTodoStatus {
  if (raw === 'done' || raw === 'completed') return 'completed';
  if (raw === 'in_progress') return 'in_progress';
  if (raw === 'blocked') return 'blocked';
  return 'pending';
}

function sameTodos(left: readonly TuiTodoItem[], right: readonly TuiTodoItem[]): boolean {
  return (
    left.length === right.length &&
    left.every(
      (item, index) =>
        item.content === right[index]?.content &&
        item.status === right[index]?.status &&
        (item.depth ?? 0) === (right[index]?.depth ?? 0),
    )
  );
}
