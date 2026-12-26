import { AsyncPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { defer, type Observable } from 'rxjs';

import { ShellComponent } from '../../features/shell/shell.component';
import { FormatDatePipe, PriorityLabelPipe, StatusLabelPipe } from '../../shared/format/task-display.pipes';
import { AppPageApi } from './app-page.api';
import type { AppPageResult } from './app-page.model';

/** Сторінка списку задач `/app`. */
@Component({
  selector: 'app-app-page',
  imports: [AsyncPipe, RouterLink, ShellComponent, FormatDatePipe, PriorityLabelPipe, StatusLabelPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './app-page.component.html',
})
export class AppPageComponent {
  protected readonly result$: Observable<AppPageResult> = defer(() => this.api.load());

  private readonly api = inject(AppPageApi);
}
