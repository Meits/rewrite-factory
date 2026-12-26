import { scopeFor, type EvaluatorV2, type UnitEvalSetup } from './compose.ts';
import { scopeForUnit } from './scope-v2.ts';
import { v2InputFor, adaptCatalogV2, deniedCellsOf, type ControlV2, type V2InputOpts } from './control-v2.ts';
import type { Control } from '../gates/context.ts';

/** Службові ідентифікатори оцінки поза одиницями каталогу. */
export const MATRIX_ID = 'matrix';
export const MAIN_CHECK_ID = 'main-check';
export const HOLDOUT_ID = 'holdout';
const FAST = ['G2', 'GQ'];
/** Ворота, що мають сенс лише для однієї одиниці (власність, мапінг одиниці, схема, клітинки denied маршруту). */
const UNIT_GATES = new Set(['GO', 'GM', 'GD', 'GR']);

/**
 * Область і вхід воріт для будь-якого id оцінки v2: одиниця каталогу, повна матриця на main, швидка перевірка main перед злиттям, holdout.
 * Матриця: усе, що не стадія HOLDOUT, але без воріт одиниць (GO/GM/GD), бо перевіряється вся збірка, а не чиясь зона.
 */
export interface EvaluatorV2Opts extends V2InputOpts { readonly v4?: boolean }

export function evaluatorV2(cv: ControlV2, opts: EvaluatorV2Opts = {}): EvaluatorV2 {
  const { v4, ...inputOpts } = opts;
  const byId = new Map(cv.catalog.units.map((u) => [u.id, u]));
  return {
    adaptCatalog: adaptCatalogV2,
    unitSetup(id: string, control: Control, full: readonly string[]): UnitEvalSetup {
      if (id === HOLDOUT_ID) { const s = scopeFor(HOLDOUT_ID, control, full); return { scope: { ...s, expected: s.expected.filter((g) => !UNIT_GATES.has(g)), ...(v4 === true ? { v4: true } : {}) } }; }
      if (id === MAIN_CHECK_ID) return { scope: { control, expected: full.filter((g) => FAST.includes(g)), requireAllTests: false } };
      if (id === MATRIX_ID) {
        // GR на всю матрицю: усі клітинки denied усіх маршрутів; решта входу воріт одиниці тут не потрібна.
        const denied = cv.catalog.units.flatMap((u) => (u.kind === 'route' ? deniedCellsOf(u) : []));
        return { scope: { control, expected: full.filter((g) => !['G8', 'GS', 'GO', 'GM', 'GD', 'G9'].includes(g)), requireAllTests: false },
          v2: { unit: { id: MATRIX_ID, sources: [], owns: ['**'] }, mapping: [], inventory: [], approvedExcluded: [], integration: false, deniedCells: denied } };
      }
      const unit = byId.get(id);
      if (unit === undefined) throw new Error(`невідома одиниця ${id}: її немає в control-v2/catalog.json`);
      return { scope: scopeForUnit(unit, control, full, { v4: v4 === true }), v2: v2InputFor(unit, cv, unit.kind === 'foundation' ? inputOpts : {}) };
    },
  };
}
