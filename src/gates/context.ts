import type { ProvenanceProfile } from '../core/provenance.ts';
import type { ThresholdSet, ExceptionEntry } from '../core/threshold.ts';
import type { Catalog } from '../core/catalog.ts';
import type { RunManifest } from '../core/manifest.ts';
import type { DatabaseProvider } from '../ports/database.ts';
import type { RunningServer } from '../adapters/exec.ts';
import type { PipelineProgress } from '../core/pipeline.ts';
import type { SlotLease } from '../adapters/build-slots.ts';

/** Один інструмент якості: PHPStan, Pint, Deptrac, ESLint, tsc тощо. Успіх = код виходу 0; усе інше провал (відсутня перевірка не є успіхом). */
export interface QualityTool { readonly id: string; readonly cwd: string; readonly command: readonly string[]; readonly timeoutMs: number }

/**
 * Ворота якості GQ. configFiles контролер записує у збірку ПОВЕРХ кандидатових файлів: кандидат не може послабити правила,
 * щоб пройти (плюс захищені шляхи у G0).
 */
export interface QualityProfile { readonly tools: readonly QualityTool[]; readonly configFiles: Readonly<Record<string, string>> }

/** Команда без оболонки: cmd і args окремо. */
export interface Cmd { readonly cmd: string; readonly args: readonly string[]; readonly timeoutMs: number; readonly env?: Readonly<Record<string, string>> }

/**
 * Запуск компонента як процесу. У args, env і port-значеннях `{port}` замінюється портом цього компонента,
 * `{url:<name>}` адресою вже піднятого компонента, `{db:<ключ>}` значенням з env бази.
 */
export interface StartSpec extends Omit<Cmd, 'timeoutMs'> { readonly readyPath: string; readonly readyTimeoutMs: number }

/** Компонент цілі: окремий проєкт зі своєю збіркою й запуском. */
export interface StackComponent {
  readonly name: string;
  readonly dir: string;                 // відносно кореня кандидата
  readonly install?: Cmd;
  /** Каталог залежностей (відносно dir) і lock-файл, за хешем якого його можна перевикористати замість install. */
  readonly deps?: { readonly lockFile: string; readonly dir: string };
  readonly build: Cmd;
  readonly outputDir?: string;          // відносно dir; після збірки має бути непорожнім
  readonly start?: StartSpec;
  readonly test?: Cmd;
}

/** Імена змінних середовища, які отримують компоненти для підключення до БД. */
export interface DatabaseEnvNames { readonly host: string; readonly port: string; readonly database: string; readonly user: string; readonly password: string }

export interface DatabaseSpec {
  readonly engine: 'postgres';
  /** Відносно Control; абсолютний шлях береться як є. */
  readonly dumpPath: string;
  /** SQL, що виконується після відновлення дампа (синтетичні акаунти ролей для воріт). Відносно Control. */
  readonly seedSql?: readonly string[];
  readonly freshPerEvaluation: true;
  readonly envForComponents: DatabaseEnvNames;
  readonly image?: string;
}

/**
 * Профіль цілі (порт «стек»): новий стек = новий профіль, не новий код ядра (9.4).
 * Або одно-компонентна форма (buildCommand/buildOutputDir/startArgs), або `components` (+ `database`); якщо є components, вони мають перевагу.
 */
export interface TargetProfile {
  readonly name: string;
  readonly buildCommand?: readonly string[];     // виконується в чистій копії кандидата
  readonly buildOutputDir?: string;              // що має з'явитись після збірки
  readonly startArgs?: readonly string[];        // node-аргументи сервера; порт додається в кінець
  readonly testCommand?: readonly string[];
  readonly components?: readonly StackComponent[];
  readonly database?: DatabaseSpec;
  readonly provenance: ProvenanceProfile;
  readonly protectedGlobs: readonly string[];    // конфіг порогів/тестів/CI: кандидат їх не має містити (5.4)
  readonly structureRules: readonly { readonly glob: string; readonly forbid: string; readonly message: string }[];
  readonly quality?: QualityProfile;
  /** Каталоги залежностей і згенерованого (vendor, dist, кеші): не є кодом кандидата, тож не входять у SHA, G0/G1/G2/G3 і чисту копію для збірки. */
  readonly dependencyDirs?: readonly string[];
  /** Кеші інструментів: поза git (exclude), відстежувані знімаються з індексу. */
  readonly toolCaches?: readonly string[];
  /** Глоби (відносно кореня репо), які не потрапляють у експорт: метадані фабрики й телеметрія виконавців. Без поля береться типовий список експорту. */
  readonly exportExclude?: readonly string[];
  /** Де в цілі лежать перенесені тести оригіналу (маркер `@parity`). Без поля: `test/**\/*.js|ts`, як у v1. */
  readonly portedTestGlobs?: readonly string[];
  /** Міграції на порожній БД для воріт схеми (GD). Виконується в каталозі `cwd` відносно кореня збірки. */
  readonly migrateCmd?: Cmd & { readonly cwd: string };
  /** Файл або хост-тег → компонент, який відповідає за збій (ключ кластера). `undefined` = профіль не знає. */
  readonly componentOf?: (ref: { readonly file?: string; readonly hostTag?: string }) => string | undefined;
  /** Кеші менеджерів пакетів і домени реєстрів, які пісочниця відкриває виконавцеві цього стеку. */
  readonly sandbox?: { readonly writableDirs: readonly string[]; readonly allowedDomains: readonly string[] };
}

export interface Control {
  readonly dir: string;
  readonly manifest: RunManifest;
  readonly catalog: Catalog;
  readonly thresholds: ThresholdSet;
  readonly exceptions: readonly ExceptionEntry[];
  readonly holdoutViewports: readonly number[];
  /** Суцільний прохід по ширині (ескалація вибіркової матриці); значення закриті разом із holdout. */
  readonly sweep?: { readonly from: number; readonly to: number; readonly step: number; readonly roles?: readonly string[] };
  /** Ключі виду `kind:слайс:стан:ширина`, нестабільні в самому еталоні за структурою (живі дані): виключаються з порівняння, кількість показується в evidence. */
  readonly structUnstable?: readonly string[];
  readonly today: string;
}

/** Одиниця, яку оцінюють ворота v2 (структурно сумісна з Unit каталогу v2). */
export interface UnitScope { readonly id: string; readonly sources: readonly string[]; readonly owns: readonly string[] }

/** Рядок таблиці відповідності (структурно сумісний з MappingRow інвентаря). */
export interface MappingRowInput {
  readonly source: string;
  readonly unit: string | null;
  readonly mode: 'generated' | 'executor' | 'excluded';
  readonly target?: readonly string[];
  readonly reason?: string;
}

/** Вхід воріт v2. Контролер наповнює його з Control; самі ворота нічого не вгадують і Control не читають, окрім еталонних файлів. */
export interface V2Input {
  readonly unit: UnitScope;
  readonly mapping: readonly MappingRowInput[];
  /** Усі вихідні файли оригіналу. */
  readonly inventory: readonly string[];
  /** Джерела `excluded`, затверджені людиною. */
  readonly approvedExcluded: readonly string[];
  /** INTEGRATION: покриття мапінгу 100%. */
  readonly integration: boolean;
  /** Файли, змінені кандидатом відносно бази. Без поля береться `git diff --name-only <baseRef>...HEAD`. */
  readonly changedFiles?: () => Promise<readonly string[]>;
  readonly baseRef?: string;
  /** Схема, яку кандидат фактично створює на порожній БД (текст pg_dump --schema-only). */
  readonly schemaOf?: (ctx: GateCtx) => Promise<string>;
  /** Ключі каталогу `slice:state:ширина` для клітинок ролі з expect=denied. */
  readonly deniedCells?: readonly string[];
}

/** Стеля на оцінку: сума таймаутів інструментів профілю плюс запас на збірку знімків і відновлення БД. */
export const DEADLINE_SLACK_MS = 5 * 60_000;
export function evaluationDeadlineMs(p: TargetProfile): number {
  const comps = (p.components ?? []).reduce((n, c) => n + (c.install?.timeoutMs ?? 0) + c.build.timeoutMs + (c.start?.readyTimeoutMs ?? 0) + (c.test?.timeoutMs ?? 0), 0);
  const single = p.components === undefined ? 60_000 + 10_000 + 30_000 : 0;
  const quality = (p.quality?.tools ?? []).reduce((n, t) => n + t.timeoutMs, 0);
  return comps + single + quality + DEADLINE_SLACK_MS;
}

export interface GateCtx {
  readonly control: Control;
  readonly candidateDir: string;
  readonly sourceDirs: readonly string[];
  readonly profile: TargetProfile;
  readonly controlHashBefore: string;
  /** Спільний кеш залежностей між оцінками; без поля install виконується щоразу. */
  readonly depCacheDir?: string;
  /** Оренда постійного слота збірки: G2 збирає в слоті, і залежності переживають між оцінками. Без поля збірка йде у `scratchDir/build` з нуля. */
  readonly slotLease?: SlotLease;
  /** INTEGRATION/HOLDOUT: у G3 мають бути перенесені всі тести оригіналу; у слайсі лише власні, без послаблення. */
  readonly requireAllTests?: boolean;
  /** `reference`: ціль піднімає лише компоненти без api, а `{url:api}` веде на еталон з маніфесту; БД кандидата не провіжиниться. Без поля або `candidate` піднімається весь стек. */
  readonly apiFrom?: 'reference' | 'candidate';
  /** Звужує G3 до цих id тестів оригіналу (тести одного контексту). Без поля береться весь control/tests.json. */
  readonly testIds?: readonly string[];
  readonly exchangeIds?: readonly string[];
  readonly scratchDir: string;
  /** Куди воріт писати зображення розбіжностей (лише видимі розміри). Задає контролер. */
  readonly artifactsDir?: string;
  /** Кеш між воротами одного прогону. */
  readonly state: { builtDir?: string; builtComponents?: readonly string[]; captures: Map<string, string>; target?: RunningServer };
  /** v2: збій фабрики (відсутній бінарник тощо) стає ERROR infra замість FAIL кандидата. Без прапорця вердикти v1 не змінюються. */
  readonly classifyFailures?: boolean;
  /** Пульс: ворота повідомляють про кожен оброблений ключ. */
  readonly onProgress?: (e: PipelineProgress) => void;
  readonly v2?: V2Input;
  /** v4: G5 порівнює з оригіналом, знятим наживо в цю ж хвилину, а не з control/visible/ref. */
  readonly liveReference?: boolean;
  /** Режим v4: ворота GV працюють, знімки несуть діагностику (консоль, мережа, текст). */
  readonly v4?: boolean;
  /** Потрібен, коли профіль має `database`. */
  readonly databaseProvider?: DatabaseProvider;
}

export const skipDirsOf = (p: TargetProfile): ReadonlySet<string> => new Set(['node_modules', '.git', ...(p.dependencyDirs ?? [])]);
