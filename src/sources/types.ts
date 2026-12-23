/** Клас файлу оригіналу. Ядро знає лише ці імена; що вони означають для конкретного стеку, вирішує SourceProfile. */
export type SourceKind =
  | 'page' | 'api' | 'api-support' | 'lib' | 'infra'
  | 'ui' | 'style' | 'i18n' | 'nav' | 'asset'
  | 'migration' | 'test' | 'test-support'
  | 'agent' | 'doc' | 'config' | 'other';

/** Класи, що вважаються бекендом: саме вони діляться на контексти. */
export const BACKEND_KINDS: ReadonlySet<SourceKind> = new Set<SourceKind>(['api', 'api-support', 'lib', 'infra']);

export type TestClass = 'behavior' | 'source-text' | 'agent' | 'db' | 'ui-dom';

export interface RouteInfo {
  /** Шлях у застосунку, динамічні сегменти лишаються як є: `/app/employee/[id]`. */
  readonly route: string;
  /** Лише для API: методи, експортовані з файлу маршруту. */
  readonly methods?: readonly string[];
}

/** Усе, що ядро має знати про стек оригіналу. Новий стек = новий файл у src/sources, ядро не змінюється. */
export interface SourceProfile {
  readonly name: string;
  /** Імена файлів і тек, які в інвентар не потрапляють (залежності, збірка, секрети). */
  isSkipped(name: string): boolean;
  /** Шлях відносно кореня оригіналу → клас. */
  classify(rel: string): SourceKind;
  /** Розв'язує специфікатор імпорту до шляху файлу в дереві або null, якщо імпорт зовнішній. */
  resolveImport(fromRel: string, spec: string, exists: (rel: string) => boolean): string | null;
  /** Маршрут для сторінок і API-обробників, для решти null. Вміст потрібен, щоб прочитати експортовані методи. */
  routeOf(rel: string, source: string): RouteInfo | null;
}

export interface ClassifiedTest {
  readonly id: string;
  readonly file: string;
  readonly class: TestClass;
  readonly assertions: number;
  readonly skipped: boolean;
  /** Чому саме цей клас: прочитані шляхи, імпорти БД тощо. Людина, що затверджує класифікацію, бачить причину поруч із рішенням. */
  readonly signals: readonly string[];
  /** Файли оригіналу, яких торкається тест (імпорти і прочитані шляхи). З них виводиться контекст тесту. */
  readonly touches: readonly string[];
  /** `file`: тест не вдалося відокремити від сусідів, тому клас узято з усього файлу. */
  readonly granularity: 'test' | 'file';
}
