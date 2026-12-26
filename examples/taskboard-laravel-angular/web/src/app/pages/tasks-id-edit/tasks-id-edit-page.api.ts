import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { catchError, map, type Observable, of } from 'rxjs';

import { HardNavigation } from '../../core/navigation/hard-navigation.service';
import type { TaskEditPageResponse, TaskEditPageResult } from './tasks-id-edit-page.model';

const LOGIN_URL = '/login';
const UNAUTHORIZED = 401;
const NOT_FOUND = 404;

@Injectable({ providedIn: 'root' })
export class TasksIdEditPageApi {
  private readonly http = inject(HttpClient);
  private readonly navigation = inject(HardNavigation);

  /** Без сесії (401) веде на сторінку входу, як `requireUser` оригіналу. */
  load(id: string): Observable<TaskEditPageResult> {
    return this.http.get<TaskEditPageResponse>(`/api/pages/tasks-id-edit/${encodeURIComponent(id)}`).pipe(
      map((response): TaskEditPageResult => ({ kind: 'loaded', task: response.task })),
      catchError((error: unknown) => of(this.toFailure(error))),
    );
  }

  private toFailure(error: unknown): TaskEditPageResult {
    if (error instanceof HttpErrorResponse && error.status === NOT_FOUND) {
      return { kind: 'not-found' };
    }
    if (error instanceof HttpErrorResponse && error.status === UNAUTHORIZED) {
      this.navigation.assign(LOGIN_URL);
      return { kind: 'unauthorized' };
    }
    return { kind: 'failed' };
  }
}
