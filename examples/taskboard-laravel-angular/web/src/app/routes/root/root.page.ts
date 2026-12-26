import { ChangeDetectionStrategy, Component } from '@angular/core';

@Component({
  selector: 'app-route-stub-root',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: '<p>Сторінку ще не перенесено</p>',
})
export class RootPageComponent {}

export { RootPageComponent as RootPage };
