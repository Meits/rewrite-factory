import { ChangeDetectionStrategy, Component, DestroyRef, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { catchError, EMPTY } from 'rxjs';

import { HardNavigation } from '../../core/navigation/hard-navigation.service';
import { CurrentUserApi } from '../../core/session/current-user.api';

@Component({
  selector: 'app-logout-button',
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: ':host { display: contents; }',
  template: '<button type="button" class="button secondary" (click)="logout()">Вийти</button>',
})
export class LogoutButtonComponent {
  private readonly api = inject(CurrentUserApi);
  private readonly navigation = inject(HardNavigation);
  private readonly destroyRef = inject(DestroyRef);

  logout(): void {
    this.api
      .logout()
      .pipe(
        catchError(() => EMPTY),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(() => this.navigation.assign('/login'));
  }
}
