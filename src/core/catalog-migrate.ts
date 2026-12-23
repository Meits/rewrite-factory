import { canonicalJson } from './hash.ts';
import type { Catalog, CatalogStateV2 } from './catalog.ts';
import { sliceIdOf, expandedKeys, type OwnsPolicy, type SharedUiUnit, type CatalogV2, type ContextUnit, type FoundationUnit, type IntegrationUnit, type RoleRow, type RouteUnit, type Unit } from './units.ts';
import { expectedKeys } from './catalog.ts';

/** Стан маршруту за ролями, як його зняв capture: роль → шлях → HTTP-код. */
export type Probe = Readonly<Record<string, Readonly<Record<string, number>>>>;

/** Чернетка контекстів (виходить із розбору джерел): що належить контексту і які маршрути його викликають. */
export interface ContextDraftEntry {
  readonly name: string; readonly mode?: 'rich' | 'pragmatic'; readonly sources?: readonly string[]; readonly owns?: readonly string[];
  readonly tables?: readonly string[]; readonly tests?: readonly string[]; readonly exchanges?: readonly string[];
  readonly dependsOn?: readonly string[]; readonly routes?: readonly string[];
}
/** Спільні компоненти UI: одиниця з опорними маршрутами, на яких її перевіряють візуально. */
export interface SharedUiDraft { readonly sources: readonly string[]; readonly owns?: readonly string[]; readonly anchorRoutes: readonly string[] }
export interface ContextsDraft { readonly contexts: readonly ContextDraftEntry[]; readonly sharedUi?: SharedUiDraft }

export interface MigrateOptions {
  readonly viewports: readonly number[];
  readonly v1CatalogSha256?: string;
  readonly contexts?: ContextsDraft;
  /** Код відповіді, за якого сторінка вважається доступною ролі. */
  readonly okStatus?: number;
  /** Де код одиниць лежить у цілі; без політики `owns` маршрутів лишається порожнім (одиниця нічого не може змінити). */
  readonly owns?: OwnsPolicy;
}

export interface MigrationReport {
  readonly v1Keys: number; readonly v2Keys: number; readonly missing: readonly string[]; readonly extra: readonly string[];
  readonly routeUnits: number; readonly contextUnits: number; readonly deniedCells: number;
  /** Ролі, що за probe бачать сторінку, але зрізу в v1 для них немає: у каталог не додаються, людина вирішує. */
  readonly uncoveredRenderCells: readonly string[];
  readonly deniedByRole: Readonly<Record<string, number>>;
  readonly v1CatalogSha256?: string;
}

const splitId = (id: string): { role: string; routeId: string } => {
  const i = id.indexOf('.');
  if (i <= 0 || i === id.length - 1) throw new Error(`зріз «${id}»: id має вигляд роль.маршрут`);
  return { role: id.slice(0, i), routeId: id.slice(i + 1) };
};

/**
 * v1 → v2 без нового знімання: кожен v1-зріз `роль.маршрут` стає рядком `render` в одиниці маршруту.
 * `denied` береться лише з probe (роль, що не мала зрізу й отримала не 200). Суперечність каталогу і probe зупиняє міграцію.
 */
export function migrateCatalog(v1: Catalog, probe: Probe, opts: MigrateOptions): { catalog: CatalogV2; report: MigrationReport } {
  const ok = opts.okStatus ?? 200;
  const byRoute = new Map<string, { route: string; rows: RoleRow[]; states: Map<string, CatalogStateV2>; volatile: string; volatileList?: readonly string[]; perRole: Map<string, string[]> }>();
  for (const s of v1.slices) {
    const { role, routeId } = splitId(s.id);
    let g = byRoute.get(routeId);
    if (g === undefined) { g = { route: s.route, rows: [], states: new Map(), volatile: canonicalJson(s.volatile ?? null), ...(s.volatile === undefined ? {} : { volatileList: s.volatile }), perRole: new Map() }; byRoute.set(routeId, g); }
    if (g.route !== s.route) throw new Error(`${routeId}: ролі мають різні шляхи («${g.route}» і «${s.route}»)`);
    if (g.volatile !== canonicalJson(s.volatile ?? null)) throw new Error(`${s.id}: volatile відрізняється від інших ролей маршруту; одиниця має одне поле volatile`);
    if (g.perRole.has(role)) throw new Error(`${s.id}: дубль зрізу`);
    const ids: string[] = [];
    for (const st of s.states) {
      const seen = g.states.get(st.id);
      if (seen !== undefined && canonicalJson(seen) !== canonicalJson(st)) throw new Error(`${s.id}: стан «${st.id}» визначений інакше, ніж в іншої ролі маршруту ${routeId}`);
      g.states.set(st.id, st);
      ids.push(st.id);
    }
    g.perRole.set(role, ids);
    g.rows.push({ role, expect: 'render', ...(ids.length === 1 && ids[0] === 'load' ? {} : { states: ids }) });
  }

  const draft = opts.contexts?.contexts ?? [];
  const uncovered: string[] = [];
  const deniedByRole: Record<string, number> = {};
  const units: RouteUnit[] = [];
  for (const [routeId, g] of byRoute) {
    const renders = new Set(g.rows.map((r) => r.role));
    const denied: RoleRow[] = [];
    for (const [role, cells] of Object.entries(probe)) {
      const status = cells[g.route];
      if (status === undefined) continue;
      if (status === ok && !renders.has(role)) uncovered.push(sliceIdOf(role, routeId));
      if (status !== ok && renders.has(role)) throw new Error(`${sliceIdOf(role, routeId)}: каталог каже render, а probe дає HTTP ${status}`);
      if (status !== ok) { denied.push({ role, expect: 'denied' }); deniedByRole[role] = (deniedByRole[role] ?? 0) + 1; }
    }
    // Основна роль: та, що бачить найбільше станів, щоб еталонні дії розкривали сторінку повністю; при рівності перша в каталозі.
    const primary = [...g.perRole.entries()].reduce((a, b) => (b[1].length > a[1].length ? b : a))[0];
    const ctxs = draft.filter((c) => c.routes?.includes(routeId)).map((c) => `context:${c.name}`);
    const ui = opts.contexts?.sharedUi === undefined ? [] : ['shared-ui'];
    units.push({
      id: `route:${routeId}`, kind: 'route', routeId, route: g.route, primaryRole: primary,
      roles: [...g.rows, ...denied], states: [...g.states.values()],
      ...(g.volatileList === undefined ? {} : { volatile: g.volatileList }),
      contexts: ctxs, owns: opts.owns?.route(routeId) ?? [], dependsOn: ['foundation', ...ctxs, ...ui],
    });
  }

  const contextUnits: ContextUnit[] = draft.map((c) => ({
    id: `context:${c.name}`, kind: 'context', name: c.name, mode: c.mode ?? 'pragmatic', sources: c.sources ?? [], owns: c.owns ?? [],
    tables: c.tables ?? [], tests: c.tests ?? [], exchanges: c.exchanges ?? [],
    dependsOn: ['foundation', ...(c.dependsOn ?? []).map((d) => `context:${d}`)],
  }));
  const foundation: FoundationUnit = { id: 'foundation', kind: 'foundation', owns: [], dependsOn: [] };
  const sd = opts.contexts?.sharedUi;
  const sharedUnits: SharedUiUnit[] = sd === undefined ? [] : [{ id: 'shared-ui', kind: 'shared-ui', sources: sd.sources, owns: sd.owns ?? opts.owns?.sharedUi() ?? [], anchorRoutes: sd.anchorRoutes, dependsOn: ['foundation'] }];
  const rest: Unit[] = [...contextUnits, ...sharedUnits, ...units];
  const integration: IntegrationUnit = { id: 'integration', kind: 'integration', dependsOn: rest.map((u) => u.id) };
  const catalog: CatalogV2 = { version: 2, units: [foundation, ...rest, integration], ...(opts.v1CatalogSha256 === undefined ? {} : { migratedFrom: { v1CatalogSha256: opts.v1CatalogSha256 } }) };

  const k1 = expectedKeys(v1, opts.viewports); const k2 = expandedKeys(catalog, opts.viewports);
  const s1 = new Set(k1); const s2 = new Set(k2);
  const report: MigrationReport = {
    v1Keys: s1.size, v2Keys: s2.size, missing: k1.filter((k) => !s2.has(k)), extra: k2.filter((k) => !s1.has(k)),
    routeUnits: units.length, contextUnits: contextUnits.length, deniedCells: Object.values(deniedByRole).reduce((a, b) => a + b, 0),
    uncoveredRenderCells: uncovered, deniedByRole,
    ...(opts.v1CatalogSha256 === undefined ? {} : { v1CatalogSha256: opts.v1CatalogSha256 }),
  };
  return { catalog, report };
}
