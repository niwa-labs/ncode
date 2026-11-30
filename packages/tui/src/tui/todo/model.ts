export type TuiTodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'blocked';

export interface TuiTodoItem {
  readonly content: string;
  readonly status: TuiTodoStatus;
  /** Optional nesting level (0 = root, 1+ = child subtask from companion structurer). */
  readonly depth?: number;
}
