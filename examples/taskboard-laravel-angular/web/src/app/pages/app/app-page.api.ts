import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { catchError, map, type Observable, of } from 'rxjs';

import { HardNavigation } from '../../core/navigation/hard-navigation.service';
import type { AppPageResponse, AppPageResult } from './app-page.model';

const LOGIN_URL = '/login';
const UNAUTHORIZED = 401;

@Injectable({ providedIn: 'root' })
export class AppPageApi {
  private readonly http = inject(HttpClient);
  private readonly navigation = inject(HardNavigation);

  /** Без сесії (401) веде на сторінку входу, як `requireUser` оригіналу. */
  load(): Observable<AppPageResult> {
    return this.http.get<AppPageResponse>('/api/pages/app').pipe(
      map((response): AppPageResult => ({ kind: 'loaded', tasks: response.tasks })),
      catchError((error: unknown) => of(this.toFailure(error))),
    );
  }

  private toFailure(error: unknown): AppPageResult {
    if (error instanceof HttpErrorResponse && error.status === UNAUTHORIZED) {
      this.navigation.assign(LOGIN_URL);
      return { kind: 'unauthorized' };
    }
    return { kind: 'failed' };
  }
}
