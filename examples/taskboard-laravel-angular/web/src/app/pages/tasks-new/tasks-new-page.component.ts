import { AsyncPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { defer, type Observable } from 'rxjs';

import { ShellComponent } from '../../features/shell/shell.component';
import { TaskFormComponent } from '../../shared/task-form/task-form.component';
import { TasksNewPageApi } from './tasks-new-page.api';
import type { TasksNewPageResult } from './tasks-new-page.model';

/** Сторінка створення задачі `/app/tasks/new`. */
@Component({
  selector: 'app-tasks-new-page',
  imports: [AsyncPipe, ShellComponent, TaskFormComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './tasks-new-page.component.html',
})
export class TasksNewPageComponent {
  protected readonly result$: Observable<TasksNewPageResult> = defer(() => this.api.load());

  private readonly api = inject(TasksNewPageApi);
}
