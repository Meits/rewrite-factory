import { ChangeDetectionStrategy, Component, ViewEncapsulation } from '@angular/core';

/** Типова сторінка 404, яку Next показує для `notFound()` без власного `not-found.js`. */
@Component({
  selector: 'app-tasks-id-not-found',
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
  templateUrl: './tasks-id-not-found.component.html',
  styles: `
    body{color:#000;background:#fff;margin:0}.next-error-h1{border-right:1px solid rgba(0,0,0,.3)}@media (prefers-color-scheme:dark){body{color:#fff;background:#000}.next-error-h1{border-right:1px solid rgba(255,255,255,.3)}}
  `,
})
export class TasksIdNotFoundComponent {}
