import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { catchError, map, type Observable, of } from 'rxjs';

import type { TaskFormValues } from '../task/task.model';
import type { SavedTaskResponse, TaskErrorBody, TaskSaveResult } from './task-form.model';

const UNAUTHORIZED = 401;
export const SAVE_FAILED_MESSAGE = 'Не вдалося зберегти';

@Injectable({ providedIn: 'root' })
export class TaskFormApi {
  private readonly http = inject(HttpClient);

  /** `taskId` відсутній — створення (POST), інакше — редагування (PATCH). */
  save(taskId: number | null, values: TaskFormValues): Observable<TaskSaveResult> {
    const request =
      taskId === null
        ? this.http.post<SavedTaskResponse>('/api/tasks', values)
        : this.http.patch<SavedTaskResponse>(`/api/tasks/${taskId}`, values);

    return request.pipe(
      map((response): TaskSaveResult => ({ kind: 'saved', id: response.task.id })),
      catchError((error: unknown) => of(this.toFailure(error))),
    );
  }

  private toFailure(error: unknown): TaskSaveResult {
    if (!(error instanceof HttpErrorResponse)) {
      return { kind: 'failed', message: SAVE_FAILED_MESSAGE };
    }
    if (error.status === UNAUTHORIZED) {
      return { kind: 'unauthorized' };
    }
    const body = this.asErrorBody(error.error);
    if (body?.errors) {
      return { kind: 'invalid', errors: body.errors };
    }
    return { kind: 'failed', message: body?.error ?? SAVE_FAILED_MESSAGE };
  }

  private asErrorBody(payload: unknown): TaskErrorBody | null {
    return typeof payload === 'object' && payload !== null ? payload : null;
  }
}
