// Чисте ядро: яруси воріт за типом одиниці. Без I/O.

export type UnitKind = 'foundation' | 'context' | 'route' | 'shared-ui' | 'integration';

export interface GateTiers {
  /** Вето одиниці: вердикт рахується лише з них. */
  readonly hard: readonly string[];
  /** Запускаються, пишуться у звіт і фідбек, вердикт не змінюють. */
  readonly advisory: readonly string[];
}

/** Лише коректність блокує: збірка, статика, власні обміни/знімки, власність. Мапінг, рецензія й повнота тестів на рівні одиниці дорадчі. */
const HARD: Readonly<Record<Exclude<UnitKind, 'integration'>, readonly string[]>> = {
  foundation: ['G0', 'G1', 'G2', 'GQ', 'GD'],
  context: ['G0', 'G1', 'G2', 'GQ', 'GO', 'G4', 'G4w'],
  route: ['G0', 'G1', 'G2', 'GQ', 'GO', 'G5', 'G6', 'G7', 'GA', 'GR'],
  // Опорні знімки — цілі сторінки з вмістом маршрутів, якого спільний інтерфейс не створює; вигляд оболонки перевіряє кожен маршрут.
  'shared-ui': ['G0', 'G1', 'G2', 'GQ', 'GO'],
};
// G3 дорадчий лише в контексті: лише там він звужений до тестів одиниці (`unit.tests`); у маршруті прогнав би тести всіх контекстів.
const ADVISORY: Readonly<Record<Exclude<UnitKind, 'integration'>, readonly string[]>> = {
  foundation: [],
  context: ['GM', 'G3', 'G9'],
  route: ['GM', 'G9'],
  'shared-ui': ['GM', 'G5', 'G6', 'G7', 'GA', 'G9'],
};
/** Ворота стадії HOLDOUT, а не одиниці. */
const NOT_PER_UNIT = new Set(['G8', 'GS']);
/** Рецензія дорога: лише коли всі hard пройшли. */
export const ADVISORY_AFTER_HARD_PASS: ReadonlySet<string> = new Set(['G9']);

export interface TierOptions {
  /** G4w заробити можна лише за затвердженим control/writes.json. */
  readonly hasWrites: boolean;
  /** v4: сторінка блокується збіркою, якістю, власністю і димовим тестом GV; вигляд і мапінг лише вимірюються. */
  readonly v4?: boolean;
}

const INTEGRATION_V4: GateTiers = { hard: ['G0', 'G1', 'G2', 'GQ', 'GT', 'GV', 'GR', 'G4'], advisory: [] };
const ROUTE_V4: GateTiers = { hard: ['G0', 'G1', 'G2', 'GQ', 'GO', 'GT', 'GV'], advisory: ['G5', 'GM'] };

/** Порядок і склад визначає `full` (профіль): ворота, яких там немає, відкидаються. */
export function tiersFor(kind: UnitKind, full: readonly string[], opts: TierOptions): GateTiers {
  // GV і GT без v4 не існують: драйвер v1/v2 їх не очікує, навіть якщо порядок воріт їх містить.
  // v4: реліз блокують лише збірка, якість, тести продукту, димовий тест, ролі й записані обміни API; решта воріт міряє розбіжності в борги.
  if (kind === 'integration' && opts.v4 === true) return { hard: full.filter((g) => INTEGRATION_V4.hard.includes(g)), advisory: full.filter((g) => !NOT_PER_UNIT.has(g) && !INTEGRATION_V4.hard.includes(g)) };
  if (kind === 'integration') return { hard: full.filter((g) => !NOT_PER_UNIT.has(g) && g !== 'GV' && g !== 'GT'), advisory: [] };
  if (kind === 'route' && opts.v4 === true) return { hard: full.filter((g) => ROUTE_V4.hard.includes(g)), advisory: full.filter((g) => ROUTE_V4.advisory.includes(g)) };
  const hard = new Set(HARD[kind]);
  const adv = new Set(ADVISORY[kind]);
  return {
    hard: full.filter((g) => hard.has(g) && (g !== 'G4w' || opts.hasWrites)),
    advisory: full.filter((g) => adv.has(g)),
  };
}
