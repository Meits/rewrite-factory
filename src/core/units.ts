import { stateKey, isV1State, type Catalog, type CatalogSlice, type CatalogStateV2 } from './catalog.ts';

export type UnitKind = 'foundation' | 'context' | 'shared-ui' | 'route' | 'integration';

/** Клітинка матриці «роль × маршрут»: або сторінка рендериться, або роль її не бачить (редирект/404). */
export interface RoleRow { readonly role: string; readonly expect: 'render' | 'denied'; readonly states?: readonly string[] }

/** Інший конкретний маршрут того ж шаблону (`/app/employee/2` до `/app/employee/1`): окремою одиницею не виконується, лишається прикладом. */
export interface RouteSample { readonly id: string; readonly routeId: string; readonly route: string; readonly sampleOf: string; readonly roleConflicts?: readonly string[] }

export interface RouteUnit {
  readonly id: string; readonly kind: 'route'; readonly routeId: string; readonly route: string; readonly primaryRole: string;
  readonly roles: readonly RoleRow[]; readonly states: readonly CatalogStateV2[]; readonly volatile?: readonly string[];
  readonly contexts: readonly string[]; readonly owns: readonly string[]; readonly dependsOn: readonly string[];
  /** v4: шаблон маршруту оригіналу, з якого згенеровано вхід сторінки; `route` лишається конкретним для знімків. */
  readonly entryRoute?: string;
  readonly samples?: readonly RouteSample[];
}
export interface ContextUnit {
  readonly id: string; readonly kind: 'context'; readonly name: string; readonly mode: 'rich' | 'pragmatic';
  readonly sources: readonly string[]; readonly owns: readonly string[]; readonly tables: readonly string[];
  readonly tests: readonly string[]; readonly exchanges: readonly string[]; readonly dependsOn: readonly string[];
}
export interface SharedUiUnit {
  readonly id: string; readonly kind: 'shared-ui'; readonly sources: readonly string[]; readonly owns: readonly string[];
  readonly anchorRoutes: readonly string[]; readonly dependsOn: readonly string[];
}
export interface FoundationUnit { readonly id: string; readonly kind: 'foundation'; readonly owns: readonly string[]; readonly dependsOn: readonly string[] }
export interface IntegrationUnit { readonly id: string; readonly kind: 'integration'; readonly dependsOn: readonly string[] }
export type Unit = FoundationUnit | ContextUnit | SharedUiUnit | RouteUnit | IntegrationUnit;

/** Де в цілі живе код одиниці: залежить від стеку цілі, тож політику дає профіль, а не ядро. */
export interface OwnsPolicy {
  context(name: string): string[];
  route(routeId: string): string[];
  sharedUi(): string[];
}

export interface CatalogV2 { readonly version: 2; readonly units: readonly Unit[]; readonly migratedFrom?: { readonly v1CatalogSha256: string } }

export const DEFAULT_STATE_ID = 'load';

/** Ключ клітинки в v1: імена файлів знімків еталона будуються з нього, тож його не можна міняти. */
export const sliceIdOf = (role: string, routeId: string): string => `${role}.${routeId}`;

export function rolesToRender(u: RouteUnit): RoleRow[] { return u.roles.filter((r) => r.expect === 'render'); }
export function rolesDenied(u: RouteUnit): RoleRow[] { return u.roles.filter((r) => r.expect === 'denied'); }

/** Одиниця-маршрут розгортається в v1-зрізи лише для ролей, що рендерять; `denied` у v1 не існувало. */
export function expandRoute(u: RouteUnit): CatalogSlice[] {
  return rolesToRender(u).map((row) => {
    const ids = row.states ?? [DEFAULT_STATE_ID];
    const states = ids.map((id) => {
      const st = u.states.find((s) => s.id === id);
      if (st === undefined) throw new Error(`${u.id}: роль ${row.role} посилається на стан «${id}», якого немає в одиниці`);
      return st;
    });
    return {
      id: sliceIdOf(row.role, u.routeId), route: u.route,
      // Стани з fill/select воротами v1 не виконати: вони знімаються окремо (функціональна відповідність), у v1-вигляд не входять.
      states: states.filter(isV1State),
      ...(u.volatile === undefined ? {} : { volatile: u.volatile }),
    };
  });
}

export const routeUnits = (c: CatalogV2): RouteUnit[] => c.units.filter((u): u is RouteUnit => u.kind === 'route');

/** Вигляд для воріт G5/G6/G7/GA, які працюють над v1-каталогом без змін алгоритму. */
export function toV1View(c: CatalogV2): Catalog {
  return { version: 1, slices: routeUnits(c).flatMap(expandRoute).filter((s) => s.states.length > 0) };
}

/** Усі ключі «зріз:стан:ширина», які v2-каталог зобов'язує порівняти (та сама формула, що й для v1). */
export function expandedKeys(c: CatalogV2, viewports: readonly number[]): string[] {
  const keys: string[] = [];
  for (const s of toV1View(c).slices) for (const st of s.states) for (const vp of viewports) {
    if (st.maxWidth === undefined || vp <= st.maxWidth) keys.push(stateKey(s.id, st.id, vp));
  }
  return keys;
}

export function validateCatalogV2(raw: unknown): { ok: true; value: CatalogV2 } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const r = (raw ?? {}) as { version?: unknown; units?: unknown };
  if (r.version !== 2) errors.push('version: очікується 2');
  if (!Array.isArray(r.units)) return { ok: false, errors: [...errors, 'units: масив'] };
  const ids = new Set<string>();
  const kinds: readonly string[] = ['foundation', 'context', 'shared-ui', 'route', 'integration'];
  for (const u of r.units as Record<string, unknown>[]) {
    if (typeof u?.id !== 'string' || u.id === '') { errors.push('unit без id'); continue; }
    if (ids.has(u.id)) errors.push(`${u.id}: дубль id`);
    ids.add(u.id);
    if (typeof u.kind !== 'string' || !kinds.includes(u.kind)) errors.push(`${u.id}: невідомий kind`);
  }
  for (const u of r.units as { id?: string; dependsOn?: unknown }[]) {
    if (Array.isArray(u?.dependsOn)) for (const d of u.dependsOn) if (!ids.has(String(d))) errors.push(`${u.id}: dependsOn «${String(d)}» не існує`);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: raw as CatalogV2 };
}
