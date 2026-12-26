import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { catchError, map, type Observable, of } from 'rxjs';

import type { LoginCredentials, LoginErrorBody, LoginResult } from './login-page.model';

export const LOGIN_FAILED_MESSAGE = 'Не вдалося увійти';

@Injectable({ providedIn: 'root' })
export class LoginPageApi {
  private readonly http = inject(HttpClient);

  login(credentials: LoginCredentials): Observable<LoginResult> {
    return this.http.post('/api/auth/login', credentials).pipe(
      map((): LoginResult => ({ kind: 'signed-in' })),
      catchError((error: unknown) => of(this.toFailure(error))),
    );
  }

  private toFailure(error: unknown): LoginResult {
    const body = error instanceof HttpErrorResponse ? this.asErrorBody(error.error) : null;
    const firstFieldError = body?.errors ? Object.values(body.errors)[0] : undefined;
    return { kind: 'failed', message: body?.error ?? firstFieldError ?? LOGIN_FAILED_MESSAGE };
  }

  private asErrorBody(payload: unknown): LoginErrorBody | null {
    return typeof payload === 'object' && payload !== null ? payload : null;
  }
}
