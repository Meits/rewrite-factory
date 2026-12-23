import { exchangesByUnit } from '../core/exchange-owner.ts';
import { OWNS_LARAVEL_ANGULAR, pageOwnsV4, widenTestOwns } from '../profiles/owns-laravel-angular.ts';
import { patternRouteOf, routeEntryOf } from '../profiles/pairs/nextjs__laravel-angular/routes.ts';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '../core/hash.ts';
import type { MappingRow } from '../core/inventory.ts';
import { DEFAULT_STATE_ID, toV1View, validateCatalogV2, type CatalogV2, type RouteSample, type RouteUnit, type Unit } from '../core/units.ts';
import type { Catalog } from '../core/catalog.ts';
import type { MappingRowInput, UnitScope, V2Input } from '../gates/context.ts';

/** Файли control-v2, які читає драйвер. Імена без `.draft` мають перевагу: це затверджена версія. */
export interface ControlV2 {
  readonly dir: string;
  readonly catalog: CatalogV2;
  readonly inventory: readonly string[];
  readonly mapping: readonly MappingRow[];
  /** Мапінг узято з чернетки (файлу mapping.json ще немає). */
  readonly mappingIsDraft: boolean;
  readonly sha: { readonly catalogSha256: string; readonly mappingSha256: string; readonly testsClassifiedSha256?: string; readonly migrationReportSha256?: string; readonly contextsSha256?: string };
}

/**
 * Сторінка перевіряється на API кандидата, тож чекає на модулі, з якими працює її код (`contexts` з аналізу джерел), і на спільний інтерфейс.
 * Решта залежностей каталогу (інші модулі через спільний каркас) лише гальмували б сторінки.
 */
export function routeDepsByUse(units: readonly Unit[]): Unit[] {
  const kindOf = new Map(units.map((u) => [u.id, u.kind]));
  return units.map((u) => {
    if (u.kind !== 'route') return u;
    const used = new Set(u.contexts.map((c) => (c.startsWith('context:') ? c : `context:${c}`)));
    return { ...u, dependsOn: u.dependsOn.filter((d) => kindOf.get(d) !== 'context' || used.has(d)) };
  });
}

/**
 * v4: вхід і власність сторінки рахуються з шаблону маршруту оригіналу. Кілька одиниць каталогу з одним шаблоном
 * (`/app/employee/1` і `/app/employee/2`) — це одна сторінка: лишається перша, решта стає її прикладом (`samples`),
 * а ролі, стани й контексти прикладів додаються до перевірок першої. Окремою одиницею приклад не виконується.
 */
export function withV4Owns(units: readonly Unit[], patterns: readonly string[] = []): Unit[] {
  const firstOf = new Map<string, string>();
  const samplesOf = new Map<string, RouteUnit[]>();
  const dropped = new Set<string>();
  const withEntry = units.map((u) => {
    if (u.kind !== 'route') return u;
    const entryRoute = patternRouteOf(u.route, patterns);
    const first = firstOf.get(entryRoute);
    if (first !== undefined) { dropped.add(u.id); samplesOf.set(first, [...(samplesOf.get(first) ?? []), u]); } else firstOf.set(entryRoute, u.id);
    return { ...u, entryRoute, owns: pageOwnsV4(u.routeId, routeEntryOf(entryRoute).slug) };
  });
  return withEntry.filter((u) => !dropped.has(u.id)).map((u) => {
    const deps = u.dependsOn.filter((d) => !dropped.has(d));
    const samples = u.kind === 'route' ? samplesOf.get(u.id) : undefined;
    return samples === undefined ? { ...u, dependsOn: deps } : { ...mergeSamples(u as RouteUnit, samples), dependsOn: [...new Set([...deps, ...samples.flatMap((s) => s.dependsOn.filter((d) => !dropped.has(d)))])] };
  });
}

/** Ролі й стани прикладів додаються до одиниці; суперечність `render`/`denied` для однієї ролі лишає рядок першої й записується в приклад. */
function mergeSamples(unit: RouteUnit, samples: readonly RouteUnit[]): RouteUnit {
  const roles = unit.roles.map((r) => ({ ...r }));
  const states = new Map(unit.states.map((s) => [s.id, s]));
  const contexts = new Set(unit.contexts);
  const out: RouteSample[] = [];
  for (const s of samples) {
    const conflicts: string[] = [];
    for (const row of s.roles) {
      const i = roles.findIndex((r) => r.role === row.role);
      if (i < 0) { roles.push({ ...row }); continue; }
      const have = roles[i]!;
      if (have.expect !== row.expect) { conflicts.push(`${row.role}: ${row.expect}, а в ${unit.id} ${have.expect}`); continue; }
      if (row.expect !== 'render') continue;
      const ids = [...new Set([...(have.states ?? [DEFAULT_STATE_ID]), ...(row.states ?? [DEFAULT_STATE_ID])])];
      roles[i] = ids.length === 1 && ids[0] === DEFAULT_STATE_ID ? { role: have.role, expect: 'render' } : { role: have.role, expect: 'render', states: ids };
    }
    for (const st of s.states) if (!states.has(st.id)) states.set(st.id, st);
    for (const c of s.contexts) contexts.add(c);
    out.push({ id: s.id, routeId: s.routeId, route: s.route, sampleOf: unit.id, ...(conflicts.length > 0 ? { roleConflicts: conflicts } : {}) });
  }
  return { ...unit, roles, states: [...states.values()], contexts: [...contexts], samples: [...(unit.samples ?? []), ...out] };
}

export interface LoadControlV2Opts { readonly v4?: boolean }

const pick = (dir: string, ...names: string[]): string | undefined => names.map((n) => join(dir, n)).find((p) => existsSync(p));

export async function loadControlV2(dir: string, opts: LoadControlV2Opts = {}): Promise<ControlV2> {
  const text = async (p: string | undefined, what: string): Promise<string> => {
    if (p === undefined) throw new Error(`control-v2: немає ${what}`);
    return readFile(p, 'utf8');
  };
  const catalogRaw = await text(pick(dir, 'catalog.json'), 'catalog.json');
  const v = validateCatalogV2(JSON.parse(catalogRaw));
  if (!v.ok) throw new Error('control-v2/catalog.json: ' + v.errors.join('; '));
  const baseUnits = routeDepsByUse(v.value.units);
  const inventory = JSON.parse(await text(pick(dir, 'inventory.json'), 'inventory.json')) as { files: { path: string; route?: string }[] };
  const pagePatterns = inventory.files.filter((f) => f.route !== undefined && /(^|\/)page\.(js|jsx|ts|tsx)$/.test(f.path)).map((f) => f.route!);
  const units = (opts.v4 === true ? withV4Owns(baseUnits, pagePatterns) : baseUnits).map((u) => (u.kind === 'context' ? { ...u, owns: widenTestOwns(u.owns) } : u.kind === 'shared-ui' ? { ...u, owns: [...new Set([...u.owns, ...OWNS_LARAVEL_ANGULAR.sharedUi()])] } : u));
  const mappingPath = pick(dir, 'mapping.json', 'mapping.draft.json');
  const mappingRaw = await text(mappingPath, 'mapping.json або mapping.draft.json');
  const opt = async (...names: string[]): Promise<string | undefined> => { const p = pick(dir, ...names); return p === undefined ? undefined : sha256Hex(await readFile(p, 'utf8')); };
  const [testsClassifiedSha256, migrationReportSha256, contextsSha256] = await Promise.all([opt('tests-classified.json'), opt('migration-report.json'), opt('contexts.json', 'contexts.draft.json')]);
  const mappingRows = JSON.parse(mappingRaw) as MappingRow[];
  const exPath = pick(dir, 'exchanges.json');
  const exchangesAll = exPath === undefined ? [] : (JSON.parse(await readFile(exPath, 'utf8')) as { exchanges: { id: string; path: string }[] }).exchanges;
  const owned = exchangesByUnit(inventory.files, mappingRows, exchangesAll);
  const unitsWithExchanges = units.map((u) => (u.kind === 'context' && u.exchanges.length === 0 ? { ...u, exchanges: owned.get(u.id) ?? [] } : u));
  return {
    dir, catalog: { ...v.value, units: unitsWithExchanges }, inventory: inventory.files.map((f) => f.path), mapping: JSON.parse(mappingRaw) as MappingRow[], mappingIsDraft: !mappingPath!.endsWith('/mapping.json'),
    sha: { catalogSha256: sha256Hex(catalogRaw), mappingSha256: sha256Hex(mappingRaw), ...(testsClassifiedSha256 === undefined ? {} : { testsClassifiedSha256 }), ...(migrationReportSha256 === undefined ? {} : { migrationReportSha256 }), ...(contextsSha256 === undefined ? {} : { contextsSha256 }) },
  };
}

/** Catalog v2 → v1-вигляд для `loadControl`: ворота G5/G6/G7/GA читають лише його. */
export const adaptCatalogV2 = (raw: unknown): Catalog => {
  const v = validateCatalogV2(raw);
  if (!v.ok) throw new Error('control/catalog.json: ' + v.errors.join('; '));
  return toV1View(v.value);
};

/** Запис `catalogV2` в approvals.json: хеші файлів, які затвердила людина. */
export interface CatalogV2Approval { readonly catalogSha256: string; readonly contextsSha256?: string; readonly mappingSha256: string; readonly testsClassifiedSha256?: string; readonly migrationReportSha256?: string; readonly approvedBy?: string; readonly at?: string }

/** Розбіжність хешів = відмова старту (текст причини), збіг = null. Відсутнє затвердження теж відмова. */
export function checkApproval(cv: ControlV2, approved: CatalogV2Approval | undefined): string | null {
  if (approved === undefined) return 'approvals.json без catalogV2: каталог v2 не затверджено людиною';
  const bad: string[] = [];
  for (const k of ['catalogSha256', 'mappingSha256', 'contextsSha256', 'testsClassifiedSha256', 'migrationReportSha256'] as const) {
    const have = cv.sha[k]; const want = approved[k];
    if (want !== undefined && have !== want) bad.push(`${k}: затверджено ${want.slice(0, 12)}, на диску ${have === undefined ? 'немає файлу' : have.slice(0, 12)}`);
    if (want === undefined && (k === 'catalogSha256' || k === 'mappingSha256')) bad.push(`${k}: відсутній у затвердженні`);
  }
  return bad.length > 0 ? `Control v2 змінився після затвердження: ${bad.join('; ')}` : null;
}

/** Сума звіряється з типами: рядок інвентаря структурно сумісний з входом GM (перевіряє компілятор). */
const asInput = (r: MappingRow): MappingRowInput => r;

/** Джерела одиниці беруться з мапінгу (рядки `executor` цієї одиниці), а не з `sources` каталогу: там немає ні тестів, ні API. */
export function unitScopeOf(unit: Unit, rows: readonly MappingRow[]): UnitScope {
  const owns = unit.kind === 'integration' ? ['**'] : unit.owns;
  return { id: unit.id, sources: rows.filter((r) => r.unit === unit.id && r.mode === 'executor').map((r) => r.source), owns };
}

/** Клітинки denied маршруту: ключ як у знімках еталона, ширина 1440. */
export const deniedCellsOf = (u: RouteUnit): string[] => u.roles.filter((r) => r.expect === 'denied').map((r) => `${r.role}.${u.routeId}:denied:1440`);

export interface V2InputOpts { readonly baseRef?: string; readonly schemaOf?: V2Input['schemaOf'] }

/** Вхід воріт GM/GO/GD/GR одиниці з файлів control-v2; GO бере зміни з `changedFiles` оцінки. */
export function v2InputFor(unit: Unit, cv: ControlV2, opts: V2InputOpts = {}): V2Input {
  const excluded = cv.mapping.filter((r) => r.mode === 'excluded').map((r) => r.source);
  return {
    unit: unitScopeOf(unit, cv.mapping), mapping: cv.mapping.map(asInput), inventory: cv.inventory, approvedExcluded: excluded, integration: unit.kind === 'integration',
    ...(opts.baseRef === undefined ? {} : { baseRef: opts.baseRef }), ...(opts.schemaOf === undefined ? {} : { schemaOf: opts.schemaOf }),
    ...(unit.kind === 'route' ? { deniedCells: deniedCellsOf(unit) } : {}),
    // Стадія MATRIX у v4 пропускається, тож відмови ролей на всіх маршрутах перевіряє INTEGRATION.
    ...(unit.kind === 'integration' ? { deniedCells: cv.catalog.units.flatMap((u) => (u.kind === 'route' ? deniedCellsOf(u) : [])) } : {}),
  };
}
