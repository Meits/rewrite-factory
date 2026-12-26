import { AsyncPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { BehaviorSubject } from 'rxjs';

import { HardNavigation } from '../../core/navigation/hard-navigation.service';
import { LoginPageApi } from './login-page.api';
import type { LoginResult, LoginView } from './login-page.model';

const APP_URL = '/app';

interface LoginControls {
  email: FormControl<string>;
  password: FormControl<string>;
}

/** Сторінка входу `/login`. */
@Component({
  selector: 'app-login-page',
  imports: [AsyncPipe, ReactiveFormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './login-page.component.html',
})
export class LoginPageComponent {
  protected readonly form = new FormGroup<LoginControls>({
    email: new FormControl('', { nonNullable: true }),
    password: new FormControl('', { nonNullable: true }),
  });

  protected readonly view$ = new BehaviorSubject<LoginView>({ error: '', pending: false });

  private readonly api = inject(LoginPageApi);
  private readonly navigation = inject(HardNavigation);
  private readonly destroyRef = inject(DestroyRef);

  protected submit(): void {
    this.view$.next({ error: '', pending: true });
    this.api
      .login(this.form.getRawValue())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((result) => this.handle(result));
  }

  private handle(result: LoginResult): void {
    if (result.kind === 'signed-in') {
      this.navigation.assign(APP_URL);
      return;
    }
    this.view$.next({ error: result.message, pending: false });
  }
}
