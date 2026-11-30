export type TuiTodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'blocked';

export interface TuiTodoItem {
  readonly content: string;
  readonly status: TuiTodoStatus;
  /** Optional nesting level (0 = root, 1+ = child subtask from companion structurer). */
  readonly depth?: number;
  /** Optional 5%-step stage progress percentage (0..100) for top-level stages. */
  readonly progressPct?: number;
  /** True when this row is a top-level stage with a progress bar. */
  readonly isStage?: boolean;
  /** Boolean completion state for fine-grained child steps. */
  readonly done?: boolean;
}
