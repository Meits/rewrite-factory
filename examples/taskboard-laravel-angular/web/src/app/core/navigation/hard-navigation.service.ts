import { DOCUMENT } from '@angular/common';
import { inject, Injectable } from '@angular/core';

/** Повне перезавантаження сторінки: сесія й оболонка після входу, виходу чи збереження читаються заново. */
@Injectable({ providedIn: 'root' })
export class HardNavigation {
  private readonly document = inject(DOCUMENT);

  assign(url: string): void {
    this.document.location.assign(url);
  }
}
