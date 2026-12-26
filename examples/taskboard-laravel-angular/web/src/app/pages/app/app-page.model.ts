import type { TaskPriority, TaskStatus } from '../../shared/task/task.model';

export interface TaskRow {
  readonly id: number;
  readonly title: string;
  readonly priority: TaskPriority;
  readonly due_date: string | null;
  readonly status: TaskStatus;
}

export interface AppPageResponse {
  readonly tasks: readonly TaskRow[];
}

export type AppPageResult =
  | { readonly kind: 'loaded'; readonly tasks: readonly TaskRow[] }
  | { readonly kind: 'unauthorized' }
  | { readonly kind: 'failed' };
