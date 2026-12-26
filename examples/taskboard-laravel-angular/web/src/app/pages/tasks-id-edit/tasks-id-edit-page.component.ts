import { AsyncPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { type Observable, switchMap } from 'rxjs';

import { ShellComponent } from '../../features/shell/shell.component';
import { TaskFormComponent } from '../../shared/task-form/task-form.component';
import { TasksIdNotFoundComponent } from '../tasks-id/tasks-id-not-found.component';
import { TasksIdEditPageApi } from './tasks-id-edit-page.api';
import type { TaskEditPageResult } from './tasks-id-edit-page.model';

/** Сторінка редагування задачі `/app/tasks/:id/edit`. */
@Component({
  selector: 'app-tasks-id-edit-page',
  imports: [AsyncPipe, ShellComponent, TaskFormComponent, TasksIdNotFoundComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './tasks-id-edit-page.component.html',
})
export class TasksIdEditPageComponent {
  readonly id = input.required<string>();

  protected readonly result$: Observable<TaskEditPageResult> = toObservable(this.id).pipe(
    switchMap((id) => this.api.load(id)),
  );

  private readonly api = inject(TasksIdEditPageApi);
}
