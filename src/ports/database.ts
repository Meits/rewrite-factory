import type { DatabaseSpec } from '../gates/context.ts';
import type { DbSnapshot } from '../core/db-diff.ts';

/** Керування вже піднятою БД для воріт запису: знімок стану, шаблон і скидання до нього. Потрібні лише G4w. */
export interface DbAdmin {
  /** Зафіксувати поточний стан робочої БД як шаблон. */
  freeze(): Promise<void>;
  /** Повернути робочу БД до шаблону (з'єднання застосунку обриваються). */
  reset(): Promise<void>;
  snapshot(tables: readonly string[]): Promise<DbSnapshot>;
}

export interface ProvisionedDatabase {
  /** Є лише в провайдерах, які вміють шаблон і скидання. */
  readonly admin?: DbAdmin;
  /** Змінні середовища для компонентів (імена задає spec.envForComponents). */
  readonly env: Record<string, string>;
  dispose(): Promise<void>;
}

/** Порт: свіжа БД на один прогін; dispose зупиняє лише те, що створено цим provision. */
export interface DatabaseProvider {
  provision(spec: DatabaseSpec): Promise<ProvisionedDatabase>;
}
