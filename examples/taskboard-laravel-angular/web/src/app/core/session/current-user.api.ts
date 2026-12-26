import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { catchError, map, type Observable, of, throwError } from 'rxjs';

import { HardNavigation } from '../navigation/hard-navigation.service';
import type { CurrentUser, CurrentUserResponse } from './current-user.model';

const LOGIN_URL = '/login';
const UNAUTHORIZED = 401;

@Injectable({ providedIn: 'root' })
export class CurrentUserApi {
  private readonly http = inject(HttpClient);
  private readonly navigation = inject(HardNavigation);

  /** Без сесії (401) веде на сторінку входу й прокидає помилку далі. */
  load(): Observable<CurrentUser> {
    return this.http.get<CurrentUserResponse>('/api/me').pipe(
      map((response) => response.user),
      catchError((error: unknown) => {
        if (error instanceof HttpErrorResponse && error.status === UNAUTHORIZED) {
          this.navigation.assign(LOGIN_URL);
        }
        return throwError(() => error);
      }),
    );
  }

  /** Відповідь сервера з будь-яким статусом завершує вихід; обрив зʼєднання (статус 0) — помилка. */
  logout(): Observable<void> {
    return this.http.post<void>('/api/auth/logout', null).pipe(
      catchError((error: unknown) =>
        error instanceof HttpErrorResponse && error.status !== 0 ? of(undefined) : throwError(() => error),
      ),
    );
  }
}
