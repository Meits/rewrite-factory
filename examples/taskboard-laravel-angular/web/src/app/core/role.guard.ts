// Згенеровано фабрикою з оригіналу; змінюється лише регенерацією.
import { inject, InjectionToken } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';

export const CURRENT_ROLE = new InjectionToken<() => string | null>('CURRENT_ROLE', {
  providedIn: 'root',
  factory: () => () => {
    throw new Error("роль не надано: її має надати контекст авторизації");
  },
});

export function roleGuard(roles: readonly string[], redirectTo?: string): CanActivateFn {
  return () => {
    const role = inject(CURRENT_ROLE)();
    if (role !== null && roles.includes(role)) return true;
    return redirectTo === undefined ? false : inject(Router).parseUrl(redirectTo);
  };
}
