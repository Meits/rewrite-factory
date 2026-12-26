import { AsyncPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { type Observable, switchMap } from 'rxjs';

import { ShellComponent } from '../../features/shell/shell.component';
import { FormatDatePipe, PriorityLabelPipe, StatusLabelPipe } from '../../shared/format/task-display.pipes';
import { TasksIdNotFoundComponent } from './tasks-id-not-found.component';
import { TasksIdPageApi } from './tasks-id-page.api';
import type { TaskPageResult } from './tasks-id-page.model';

/** Сторінка перегляду задачі `/app/tasks/:id`. */
@Component({
  selector: 'app-tasks-id-page',
  imports: [
    AsyncPipe,
    RouterLink,
    ShellComponent,
    TasksIdNotFoundComponent,
    FormatDatePipe,
    PriorityLabelPipe,
    StatusLabelPipe,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './tasks-id-page.component.html',
})
export class TasksIdPageComponent {
  readonly id = input.required<string>();

  protected readonly result$: Observable<TaskPageResult> = toObservable(this.id).pipe(
    switchMap((id) => this.api.load(id)),
  );

  private readonly api = inject(TasksIdPageApi);
}
