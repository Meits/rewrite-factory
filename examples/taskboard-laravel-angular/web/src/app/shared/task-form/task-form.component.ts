import { AsyncPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, inject, input, type OnInit } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { BehaviorSubject } from 'rxjs';

import { HardNavigation } from '../../core/navigation/hard-navigation.service';
import { PRIORITY_OPTIONS, STATUS_OPTIONS } from '../task/task-labels';
import type { EditableTask, TaskFormValues, TaskPriority, TaskStatus } from '../task/task.model';
import { TaskFormApi } from './task-form.api';
import type { TaskFormView, TaskSaveResult } from './task-form.model';

interface TaskFormControls {
  title: FormControl<string>;
  description: FormControl<string>;
  priority: FormControl<TaskPriority>;
  status: FormControl<TaskStatus>;
  due_date: FormControl<string>;
}

/** Без `task` — створення, з `task` — редагування. Після збереження робить повну навігацію на сторінку задачі. */
@Component({
  selector: 'app-task-form',
  imports: [AsyncPipe, ReactiveFormsModule, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './task-form.component.html',
})
export class TaskFormComponent implements OnInit {
  readonly task = input<EditableTask | null>(null);

  protected readonly priorityOptions = PRIORITY_OPTIONS;
  protected readonly statusOptions = STATUS_OPTIONS;

  protected readonly form = new FormGroup<TaskFormControls>({
    title: new FormControl('', { nonNullable: true }),
    description: new FormControl('', { nonNullable: true }),
    priority: new FormControl('normal', { nonNullable: true }),
    status: new FormControl('open', { nonNullable: true }),
    due_date: new FormControl('', { nonNullable: true }),
  });

  protected readonly view$ = new BehaviorSubject<TaskFormView>({
    errors: {},
    failure: '',
    pending: false,
    submitLabel: 'Створити',
    cancelLink: '/app',
  });

  private readonly api = inject(TaskFormApi);
  private readonly navigation = inject(HardNavigation);
  private readonly destroyRef = inject(DestroyRef);

  ngOnInit(): void {
    const task = this.task();
    if (!task) {
      return;
    }
    this.form.setValue({
      title: task.title,
      description: task.description,
      priority: task.priority,
      status: task.status,
      due_date: task.due_date ?? '',
    });
    this.patchView({ submitLabel: 'Зберегти', cancelLink: `/app/tasks/${task.id}` });
  }

  protected submit(): void {
    this.patchView({ errors: {}, failure: '', pending: true });
    const values: TaskFormValues = this.form.getRawValue();
    this.api
      .save(this.task()?.id ?? null, values)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((result) => this.handle(result));
  }

  private handle(result: TaskSaveResult): void {
    switch (result.kind) {
      case 'saved':
        this.navigation.assign(`/app/tasks/${result.id}`);
        return;
      case 'unauthorized':
        this.navigation.assign('/login');
        return;
      case 'invalid':
        this.patchView({ errors: result.errors, pending: false });
        return;
      case 'failed':
        this.patchView({ failure: result.message, pending: false });
        return;
    }
  }

  private patchView(patch: Partial<TaskFormView>): void {
    this.view$.next({ ...this.view$.value, ...patch });
  }
}
