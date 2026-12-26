import type { EditableTask } from '../../shared/task/task.model';

export interface TaskEditPageResponse {
  readonly task: EditableTask;
}

export type TaskEditPageResult =
  | { readonly kind: 'loaded'; readonly task: EditableTask }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unauthorized' }
  | { readonly kind: 'failed' };
