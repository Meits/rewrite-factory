import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Control } from '../gates/context.ts';
import type { EvalScope } from './compose.ts';
import { tiersFor } from '../core/gate-tiers.ts';
import { expandRoute, type RouteUnit, type Unit } from '../core/units.ts';


const narrow = (control: Control, ids: ReadonlySet<string>, what: string): Control => {
  const slices = control.catalog.slices.filter((s) => ids.has(s.id));
  const found = new Set(slices.map((s) => s.id));
  const lost = [...ids].filter((i) => !found.has(i));
  if (lost.length > 0) throw new Error(`${what}: зрізів немає в control/catalog.json: ${lost.join(', ')}`);
  return { ...control, catalog: { ...control.catalog, slices } };
};

/** `expected` = hard (вердикт); `advisory` оцінка проганяє після них, окремим списком, який compose не знає. */
export type UnitScope = EvalScope & { readonly advisory?: readonly string[] };

export interface ScopeOpts { readonly v4?: boolean }

/** Ширина, на якій у v4 сторінка перевіряється GV і вимірюється G5. */
const V4_VIEWPORT = 1440;
const V4_ROLE = 'superadmin';

/** v4: одна роль і одна ширина. Без зрізу superadmin береться перша роль з expect=render (порядок задає каталог одиниці). */
function narrowRouteV4(unit: RouteUnit, control: Control): Control {
  const all = expandRoute(unit);
  const sa = all.filter((s) => s.id.startsWith(`${V4_ROLE}.`));
  const picked = sa.length > 0 ? sa : all.slice(0, 1);
  const narrowed = narrow(control, new Set(picked.map((s) => s.id)), unit.id);
  return { ...narrowed, manifest: { ...narrowed.manifest, visibleViewports: [V4_VIEWPORT] } };
}

const INTEGRATION_V4_SKIP = new Set(['G5', 'G6', 'G7', 'GA', 'G9']);

export function scopeForUnit(unit: Unit, control: Control, full: readonly string[], opts: ScopeOpts = {}): UnitScope {
  const v4 = opts.v4 === true;
  if (unit.kind === 'integration') {
    const t = tiersFor('integration', full, { hasWrites: true, v4 });
    // v4: еталон відмов знімається з живого оригіналу (Control знімків відмов не має). Вигляд і рецензію вже виміряно на кожній сторінці:
    // повний живий знімок усього каталогу тут займав понад годину і вичерпав бюджет прогону.
    return { control, expected: t.hard, requireAllTests: true, ...(v4 ? { v4: true, liveReference: true, advisory: t.advisory.filter((g) => !INTEGRATION_V4_SKIP.has(g)) } : {}) };
  }
  // Без затвердженого control/writes.json одиниця G4w заробити не може: ворота лишаються в INTEGRATION, де їхня відсутність дає NOT_EARNED.
  const hasWrites = existsSync(join(control.dir, 'writes.json'));
  const { hard: expected, advisory } = tiersFor(unit.kind, full, { hasWrites, v4 });
  switch (unit.kind) {
    case 'route':
      if (v4) return { control: narrowRouteV4(unit, control), expected, requireAllTests: false, advisory, liveReference: true, v4: true };
      return { control: narrow(control, new Set(expandRoute(unit).map((s) => s.id)), unit.id), expected, requireAllTests: false, advisory };
    case 'shared-ui': {
      // Опорний зріз на маршрут: перший у каталозі, бо спільний компонент однаковий для всіх ролей.
      const ids = new Set<string>();
      for (const rid of unit.anchorRoutes) {
        const hit = control.catalog.slices.find((s) => s.id.slice(s.id.indexOf('.') + 1) === rid);
        if (hit === undefined) throw new Error(`${unit.id}: опорного маршруту «${rid}» немає в control/catalog.json`);
        ids.add(hit.id);
      }
      return { control: narrow(control, ids, unit.id), expected, requireAllTests: false, advisory };
    }
    // Контекст: G3 звужено до його тестів (`unit.tests`) і вимагає всі без послаблень; без звуження «усі» означало б тести всіх контекстів.
    case 'context': return { control: { ...control, catalog: { ...control.catalog, slices: [] } }, expected, requireAllTests: false, testIds: unit.tests, exchangeIds: unit.exchanges, advisory };
    // Бек і генератори без UI-зрізів: порожній каталог, щоб візуальні ворота не рахували чужих ключів.
    default: return { control: { ...control, catalog: { ...control.catalog, slices: [] } }, expected, requireAllTests: false, advisory };
  }
}
