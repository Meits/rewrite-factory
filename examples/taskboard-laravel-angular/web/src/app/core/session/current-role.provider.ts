import { DOCUMENT } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import {
  type EnvironmentProviders,
  inject,
  Injectable,
  makeEnvironmentProviders,
  provideAppInitializer,
  signal,
} from '@angular/core';
import { catchError, map, type Observable, of, tap } from 'rxjs';

import { HardNavigation } from '../navigation/hard-navigation.service';
import { CURRENT_ROLE } from '../role.guard';
import type { CurrentUserResponse } from './current-user.model';

const ANONYMOUS_ROLE = 'anon';
/** В оригіналі один вид облікового запису, тому кожен користувач із сесією має ту саму роль. */
const SIGNED_IN_ROLE = 'superadmin';
const ROOT_URL = '/';
const PROTECTED_PREFIX = '/app';
const LOGIN_URL = '/login';

@Injectable({ providedIn: 'root' })
export class CurrentRole {
  readonly value = signal<string | null>(null);

  private readonly http = inject(HttpClient);
  private readonly navigation = inject(HardNavigation);
  private readonly path = inject(DOCUMENT).location.pathname;

  /**
   * Роль потрібна guard-ам синхронно, тому читається один раз до першої навігації.
   * Форму входу оригінал показує всім, тож там сесія не потрібна.
   */
  load(): Observable<string> {
    if (this.path === LOGIN_URL) {
      this.value.set(ANONYMOUS_ROLE);
      return of(ANONYMOUS_ROLE);
    }
    return this.http.get<CurrentUserResponse>('/api/me').pipe(
      map(() => SIGNED_IN_ROLE),
      catchError(() => of(ANONYMOUS_ROLE)),
      tap((role) => {
        this.value.set(role);
        if (role === ANONYMOUS_ROLE && this.needsSession()) {
          this.navigation.assign(LOGIN_URL);
        }
      }),
    );
  }

  /** Корінь веде на список задач, тому без сесії він теж відкриває форму входу. */
  private needsSession(): boolean {
    return this.path === ROOT_URL || this.path.startsWith(PROTECTED_PREFIX);
  }
}

export const provideCurrentRole = (): EnvironmentProviders =>
  makeEnvironmentProviders([
    provideAppInitializer(() => inject(CurrentRole).load()),
    { provide: CURRENT_ROLE, useFactory: () => inject(CurrentRole).value },
  ]);
