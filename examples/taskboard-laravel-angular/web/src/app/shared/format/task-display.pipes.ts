import { Pipe, type PipeTransform } from '@angular/core';

import { PRIORITY_LABELS, STATUS_LABELS } from '../task/task-labels';
import type { TaskPriority, TaskStatus } from '../task/task.model';
import { formatDate } from './format-date';

@Pipe({ name: 'formatDate' })
export class FormatDatePipe implements PipeTransform {
  transform(value: string | null | undefined): string {
    return formatDate(value);
  }
}

@Pipe({ name: 'priorityLabel' })
export class PriorityLabelPipe implements PipeTransform {
  transform(value: TaskPriority): string {
    return PRIORITY_LABELS[value];
  }
}

@Pipe({ name: 'statusLabel' })
export class StatusLabelPipe implements PipeTransform {
  transform(value: TaskStatus): string {
    return STATUS_LABELS[value];
  }
}
