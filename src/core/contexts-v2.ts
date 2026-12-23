import type { ContextsDraft, ContextDraftEntry } from './catalog-migrate.ts';
import type { ContextDraft, Inventory, MappingRow } from './inventory.ts';
import { routeUnitId, uiOwners } from './inventory.ts';
import type { OwnsPolicy } from './units.ts';

/** Мінімум з запису tests-classified.json, потрібний для звуження тестів контексту. */
export interface TestRef { readonly id: string; readonly file: string; readonly class: string; readonly context: string | null }

export interface AdaptInput {
  readonly draft: ContextDraft;
  readonly inventory: Inventory;
  readonly tests: readonly TestRef[];
  readonly mapping: readonly MappingRow[];
  /** Маршрути затвердженого v1-каталогу: `routeId` і конкретний шлях. */
  readonly v1Routes: readonly { readonly routeId: string; readonly route: string }[];
  readonly owns: OwnsPolicy;
  /** Міжконтекстні ребра від цього числа стають залежністю; решта контекстів ідуть паралельно. */
  readonly dependencyThreshold?: number;
  /** Скільки опорних маршрутів брати для shared-ui. */
  readonly maxAnchors?: number;
}

export const DEFAULT_DEPENDENCY_THRESHOLD = 20;

/** `/app/employee/[id]` → регулярний вираз, якому відповідають конкретні шляхи каталогу. */
export const routePattern = (route: string): RegExp =>
  new RegExp('^' + route.split('/').map((s) => (/^\[.+\]$/.test(s) ? '[^/]+' : s.replace(/[.*+?^${}()|\\]/g, '\\$&'))).join('/') + '$');

/** Чи з `from` можна дійти до `to` за вже прийнятими залежностями (для відсікання циклів). */
function reaches(deps: ReadonlyMap<string, Set<string>>, from: string, to: string): boolean {
  const seen = new Set<string>(); const stack = [from];
  for (let c = stack.pop(); c !== undefined; c = stack.pop()) {
    if (c === to) return true;
    if (seen.has(c)) continue;
    seen.add(c); stack.push(...(deps.get(c) ?? []));
  }
  return false;
}

/**
 * Формат T1 (`contexts.draft.json`: modules, seedGlobs, crossEdges) → формат, який читає міграція каталогу (sources, owns, tests, dependsOn, routes).
 * Тест належить контексту за більшістю імпортів; без контексту (нічия) його контекст = контекст одиниці його файлу з мапінгу.
 * Залежності йдуть від найважчих ребер, ребро, що замкнуло б цикл, відкидається.
 */
export function adaptContextsDraft(i: AdaptInput): ContextsDraft & { readonly report: AdaptReport } {
  const threshold = i.dependencyThreshold ?? DEFAULT_DEPENDENCY_THRESHOLD;
  const names = i.draft.contexts.map((c) => c.name);
  const unitOfFile = new Map(i.mapping.filter((r) => r.kind === 'test').map((r) => [r.source, r.unit]));
  const testsOf = new Map<string, string[]>(names.map((n) => [n, []]));
  let viaFile = 0; let unowned = 0;
  for (const t of i.tests) {
    if (t.class !== 'behavior') continue;
    let ctx = t.context;
    if (ctx === null) {
      const u = unitOfFile.get(t.file);
      ctx = u?.startsWith('context:') === true ? u.slice('context:'.length) : null;
      if (ctx !== null) viaFile++;
    }
    if (ctx === null || !testsOf.has(ctx)) { unowned++; continue; }
    testsOf.get(ctx)!.push(t.id);
  }

  const deps = new Map<string, Set<string>>(names.map((n) => [n, new Set()]));
  const dropped: string[] = [];
  for (const e of [...i.draft.crossEdges].sort((a, b) => b.count - a.count)) {
    if (e.count < threshold || !deps.has(e.from) || !deps.has(e.to)) continue;
    if (reaches(deps, e.to, e.from)) { dropped.push(`${e.from}→${e.to} (${e.count}): замкнуло б цикл`); continue; }
    deps.get(e.from)!.add(e.to);
  }

  // Контексти сторінки: бекенд-модулі, до яких сторінка доходить імпортами крізь будь-які файли.
  const ctxOfModule = new Map(i.draft.assignments.map((a) => [a.module, a.context]));
  const byPath = new Map(i.inventory.files.map((f) => [f.path, f]));
  const pageContexts = (page: string): Set<string> => {
    const seen = new Set<string>(); const out = new Set<string>(); const stack = [...(byPath.get(page)?.imports ?? [])];
    for (let p = stack.pop(); p !== undefined; p = stack.pop()) {
      if (seen.has(p)) continue;
      seen.add(p);
      const c = ctxOfModule.get(p); if (c !== undefined) out.add(c);
      stack.push(...(byPath.get(p)?.imports ?? []));
    }
    return out;
  };
  const pages = i.inventory.files.filter((f) => f.kind === 'page' && f.route !== undefined);
  const routesOf = new Map<string, Set<string>>(names.map((n) => [n, new Set()]));
  const unmatched: string[] = [];
  const idsOfPage = new Map<string, string[]>();
  for (const p of pages) {
    const re = routePattern(p.route!);
    const ids = i.v1Routes.filter((r) => re.test(r.route)).map((r) => r.routeId);
    idsOfPage.set(p.path, ids);
    if (ids.length === 0) { unmatched.push(p.route!); continue; }
    for (const c of pageContexts(p.path)) for (const id of ids) routesOf.get(c)?.add(id);
  }

  // Опорні маршрути shared-ui: жадібне покриття спільних UI-файлів сторінками.
  const owners = uiOwners(i.inventory);
  const shared = i.mapping.filter((r) => r.unit === 'shared-ui' && r.mode === 'executor');
  const pageOfUnit = new Map(pages.map((p) => [routeUnitId(p.route!), p.path]));
  const pagesOfFile = new Map<string, Set<string>>();
  for (const r of shared) {
    const o = owners.get(r.source);
    pagesOfFile.set(r.source, new Set([...(o ?? [])].map((u) => pageOfUnit.get(u)).filter((x): x is string => x !== undefined)));
  }
  const uncovered = new Set([...pagesOfFile].filter(([, p]) => p.size > 0).map(([f]) => f));
  const anchors: string[] = [];
  while (uncovered.size > 0 && anchors.length < (i.maxAnchors ?? 6)) {
    const score = new Map<string, number>();
    for (const f of uncovered) for (const p of pagesOfFile.get(f)!) score.set(p, (score.get(p) ?? 0) + 1);
    const best = [...score].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
    if (best === undefined) break;
    const id = idsOfPage.get(best[0])?.[0];
    for (const f of [...uncovered]) if (pagesOfFile.get(f)!.has(best[0])) uncovered.delete(f);
    if (id !== undefined && !anchors.includes(id)) anchors.push(id);
  }

  const contexts: ContextDraftEntry[] = i.draft.contexts.map((c) => ({
    name: c.name, mode: c.mode, sources: c.modules, owns: i.owns.context(c.name), tables: c.tables, tests: testsOf.get(c.name)!,
    exchanges: [], dependsOn: [...deps.get(c.name)!].sort(), routes: [...routesOf.get(c.name)!].sort(),
  }));
  return {
    contexts,
    ...(shared.length === 0 || anchors.length === 0 ? {} : { sharedUi: { sources: shared.map((r) => r.source), owns: i.owns.sharedUi(), anchorRoutes: anchors } }),
    report: { testsAssigned: [...testsOf.values()].reduce((n, t) => n + t.length, 0), testsViaFileUnit: viaFile, testsWithoutContext: unowned, droppedEdges: dropped, pagesWithoutCatalogRoute: unmatched, anchorRoutes: anchors },
  };
}

export interface AdaptReport {
  readonly testsAssigned: number; readonly testsViaFileUnit: number; readonly testsWithoutContext: number;
  readonly droppedEdges: readonly string[]; readonly pagesWithoutCatalogRoute: readonly string[]; readonly anchorRoutes: readonly string[];
}

/** Файл уже в форматі міграції (`sources` замість `modules`) пропускається без змін. */
export const isT1Draft = (raw: unknown): raw is ContextDraft =>
  typeof raw === 'object' && raw !== null && Array.isArray((raw as ContextDraft).contexts) && (raw as ContextDraft).contexts.every((c) => Array.isArray((c as { modules?: unknown }).modules)) && Array.isArray((raw as ContextDraft).crossEdges);
