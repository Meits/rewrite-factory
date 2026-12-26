import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { catchError, map, type Observable, of } from 'rxjs';

import { HardNavigation } from '../../core/navigation/hard-navigation.service';
import type { TasksNewPageResult } from './tasks-new-page.model';

const LOGIN_URL = '/login';
const UNAUTHORIZED = 401;

@Injectable({ providedIn: 'root' })
export class TasksNewPageApi {
  private readonly http = inject(HttpClient);
  private readonly navigation = inject(HardNavigation);

  /** Без сесії (401) веде на сторінку входу, як `requireUser` оригіналу. */
  load(): Observable<TasksNewPageResult> {
    return this.http.get<void>('/api/pages/tasks-new').pipe(
      map((): TasksNewPageResult => ({ kind: 'loaded' })),
      catchError((error: unknown) => of(this.toFailure(error))),
    );
  }

  private toFailure(error: unknown): TasksNewPageResult {
    if (error instanceof HttpErrorResponse && error.status === UNAUTHORIZED) {
      this.navigation.assign(LOGIN_URL);
      return { kind: 'unauthorized' };
    }
    return { kind: 'failed' };
  }
}
