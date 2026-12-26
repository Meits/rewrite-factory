import { AsyncPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { catchError, defer, EMPTY, type Observable } from 'rxjs';

import { CurrentUserApi } from '../../core/session/current-user.api';
import type { CurrentUser } from '../../core/session/current-user.model';
import { LogoutButtonComponent } from './logout-button.component';

/** Оболонка авторизованої частини: шапка з навігацією, імʼям користувача і виходом, нижче вміст сторінки. */
@Component({
  selector: 'app-shell',
  imports: [AsyncPipe, RouterLink, LogoutButtonComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './shell.component.html',
})
export class ShellComponent {
  protected readonly user$: Observable<CurrentUser> = defer(() => this.api.load()).pipe(catchError(() => EMPTY));

  private readonly api = inject(CurrentUserApi);
}
