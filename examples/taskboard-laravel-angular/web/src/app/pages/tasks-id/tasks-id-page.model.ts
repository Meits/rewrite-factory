import type { EditableTask } from '../../shared/task/task.model';

export interface TaskPageResponse {
  readonly task: EditableTask;
}

export type TaskPageResult =
  | { readonly kind: 'loaded'; readonly task: EditableTask }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unauthorized' }
  | { readonly kind: 'failed' };
