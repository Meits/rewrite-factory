import type { TaskFormField } from '../task/task.model';

export type TaskFieldErrors = Partial<Record<TaskFormField, string>>;

export interface SavedTaskResponse {
  readonly task: { readonly id: number };
}

export interface TaskErrorBody {
  readonly errors?: TaskFieldErrors;
  readonly error?: string;
}

export type TaskSaveResult =
  | { readonly kind: 'saved'; readonly id: number }
  | { readonly kind: 'unauthorized' }
  | { readonly kind: 'invalid'; readonly errors: TaskFieldErrors }
  | { readonly kind: 'failed'; readonly message: string };

/** Все, що шаблон формі показує окрім значень полів. */
export interface TaskFormView {
  readonly errors: TaskFieldErrors;
  readonly failure: string;
  readonly pending: boolean;
  readonly submitLabel: string;
  readonly cancelLink: string;
}
