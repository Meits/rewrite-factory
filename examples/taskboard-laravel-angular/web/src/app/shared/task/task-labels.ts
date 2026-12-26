import type { TaskPriority, TaskStatus } from './task.model';

export interface LabelOption<T extends string> {
  readonly value: T;
  readonly label: string;
}

export const STATUS_LABELS: Readonly<Record<TaskStatus, string>> = { open: 'Відкрита', done: 'Виконана' };
export const PRIORITY_LABELS: Readonly<Record<TaskPriority, string>> = {
  low: 'Низький',
  normal: 'Звичайний',
  high: 'Високий',
};

export const STATUS_OPTIONS: readonly LabelOption<TaskStatus>[] = [
  { value: 'open', label: STATUS_LABELS.open },
  { value: 'done', label: STATUS_LABELS.done },
];

export const PRIORITY_OPTIONS: readonly LabelOption<TaskPriority>[] = [
  { value: 'low', label: PRIORITY_LABELS.low },
  { value: 'normal', label: PRIORITY_LABELS.normal },
  { value: 'high', label: PRIORITY_LABELS.high },
];
