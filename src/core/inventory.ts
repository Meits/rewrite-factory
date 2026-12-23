import { sha256Hex } from './hash.ts';
import { matchesAny } from './glob.ts';
import { extractImports, propagateLabels, type Edge, type Label } from './import-graph.ts';
import { BACKEND_KINDS, type ClassifiedTest, type SourceKind, type SourceProfile, type TestClass } from '../sources/types.ts';

export interface InputFile { readonly path: string; readonly bytes: Uint8Array }

export interface InventoryFile {
  readonly path: string;
  readonly kind: SourceKind;
  readonly lines: number;
  readonly sha256: string;
  /** Внутрішні імпорти, розв'язані до шляхів дерева. */
  readonly imports: readonly string[];
  /** Зовнішні пакети і вбудовані модулі. */
  readonly external: readonly string[];
  readonly route?: string;
  readonly methods?: readonly string[];
}

export interface Inventory {
  readonly version: 1;
  readonly profile: string;
  readonly files: readonly InventoryFile[];
  readonly counts: Readonly<Record<string, number>>;
}

export interface MappingRow {
  readonly source: string;
  readonly kind: SourceKind;
  readonly unit: string | null;
  readonly mode: 'generated' | 'executor' | 'excluded';
  readonly target?: readonly string[];
  readonly reason?: string;
}

export interface ContextSeeds {
  readonly fallback: string;
  readonly contexts: readonly { readonly name: string; readonly mode: 'rich' | 'pragmatic'; readonly globs: readonly string[] }[];
}

export interface ContextAssignment { readonly module: string; readonly context: string; readonly via: Label['via']; readonly reason?: Label['reason']; readonly votes?: Label['votes'] }
export interface TableAssignment {
  readonly table: string;
  readonly createdIn: string;
  readonly context: string;
  readonly via: 'mentions' | 'fallback';
  readonly reason?: 'tie' | 'unreferenced';
  readonly mentions: Readonly<Record<string, number>>;
}
export interface CrossEdge { readonly from: string; readonly to: string; readonly count: number; readonly sample: readonly Edge[] }

export interface ContextDraft {
  readonly version: 1;
  readonly fallback: string;
  readonly contexts: readonly { readonly name: string; readonly mode: 'rich' | 'pragmatic'; readonly seedGlobs: readonly string[]; readonly modules: readonly string[]; readonly tables: readonly string[] }[];
  readonly assignments: readonly ContextAssignment[];
  readonly tables: readonly TableAssignment[];
  readonly crossEdges: readonly CrossEdge[];
  /** Модулі, яким мітку не дав жоден сигнал: вони в fallback, і людина має глянути на кожен. */
  readonly unassigned: readonly { readonly module: string; readonly reason: 'tie' | 'isolated' }[];
  readonly seedConflicts: readonly { readonly module: string; readonly contexts: readonly string[] }[];
}

const CODE_EXT = /\.(?:m?[jt]sx?|cjs)$/;

function countLines(bytes: Uint8Array): number {
  if (bytes.length === 0 || bytes.subarray(0, 8000).includes(0)) return 0;
  let n = 0;
  for (const b of bytes) if (b === 10) n++;
  return bytes[bytes.length - 1] === 10 ? n : n + 1;
}

const decode = (bytes: Uint8Array): string => new TextDecoder('utf-8').decode(bytes);

export function buildInventory(files: readonly InputFile[], profile: SourceProfile): Inventory {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const known = new Set(sorted.map((f) => f.path));
  const out: InventoryFile[] = sorted.map((f) => {
    const kind = profile.classify(f.path);
    const text = CODE_EXT.test(f.path) ? decode(f.bytes) : '';
    const internal = new Set<string>(); const external = new Set<string>();
    if (text !== '') {
      for (const spec of extractImports(text)) {
        const hit = profile.resolveImport(f.path, spec, (p) => known.has(p));
        if (hit !== null) internal.add(hit);
        else if (!spec.startsWith('.') && !spec.startsWith('@/')) external.add(spec);
      }
    }
    const route = text === '' ? null : profile.routeOf(f.path, text);
    return {
      path: f.path, kind, lines: countLines(f.bytes), sha256: sha256Hex(f.bytes),
      imports: [...internal].sort(), external: [...external].sort(),
      ...(route === null ? {} : { route: route.route, ...(route.methods === undefined ? {} : { methods: route.methods }) }),
    };
  });
  const counts: Record<string, number> = {};
  for (const f of out) counts[f.kind] = (counts[f.kind] ?? 0) + 1;
  return { version: 1, profile: profile.name, files: out, counts: Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1))) };
}

export const edgesOf = (inv: Inventory): Edge[] => inv.files.flatMap((f) => f.imports.map((to) => ({ from: f.path, to })));

/** `/app/settings/tags` → `settings-tags`, `/app/employee/[id]` → `employee-id`. Область `app` відкидається, бо вона спільна для всіх захищених сторінок. */
export function routeSlug(route: string): string {
  const segs = route.split('/').filter((s) => s !== '');
  if (segs.length === 0) return 'root';
  if (segs.length === 1 && segs[0] === 'app') return 'app';
  const rest = segs[0] === 'app' ? segs.slice(1) : segs;
  return rest.map((s) => s.replace(/^\[(.*)\]$/, '$1')).join('-');
}

export const routeUnitId = (route: string): string => `route:${routeSlug(route)}`;
export const contextUnitId = (name: string): string => `context:${name}`;

/** Для кожного UI-файлу: які сторінки діставали б його імпортами крізь інші UI-файли. Спільне (більше однієї сторінки або жодної) йде в shared-ui. */
export function uiOwners(inv: Inventory): Map<string, Set<string>> {
  const byPath = new Map(inv.files.map((f) => [f.path, f]));
  const owners = new Map<string, Set<string>>();
  for (const page of inv.files.filter((f) => f.kind === 'page' && f.route !== undefined)) {
    const unit = routeUnitId(page.route!);
    const seen = new Set<string>(); const stack = [...page.imports];
    while (stack.length > 0) {
      const p = stack.pop()!;
      if (seen.has(p)) continue; seen.add(p);
      const f = byPath.get(p);
      if (f === undefined || f.kind !== 'ui') continue;
      (owners.get(p) ?? owners.set(p, new Set()).get(p)!).add(unit);
      stack.push(...f.imports);
    }
  }
  return owners;
}

export interface MappingContext {
  readonly contextOf: (path: string) => string;
  readonly testsByFile: ReadonlyMap<string, readonly ClassifiedTest[]>;
  /** Одиниця тестового файлу з його дотиків; null, якщо ні контексту, ні UI-файлів визначити не вдалося. */
  readonly testUnitOf: (file: string) => string | null;
  /** Одиниця, у яку тимчасово йдуть portable-тести без визначеної одиниці; причина записується в рядок. */
  readonly fallbackUnit: string;
}

const EXCLUDE_REASON: Partial<Record<SourceKind, string>> = {
  agent: 'десктопний агент лишається без змін (рішення 2026-12-21); його артефакти в public/agent теж',
  doc: 'документація оригіналу, не код',
  config: 'конфігурація збірки і залежностей оригіналу; ціль має власну',
  'test-support': 'допоміжний файл JS-тестів оригіналу (хук псевдонімів, фікстура)',
};

export function buildMappingDraft(inv: Inventory, ctx: MappingContext): MappingRow[] {
  const owners = uiOwners(inv);
  return inv.files.map((f): MappingRow => {
    const row = (unit: string | null, mode: MappingRow['mode'], reason?: string): MappingRow => ({ source: f.path, kind: f.kind, unit, mode, ...(reason === undefined ? {} : { reason }) });
    switch (f.kind) {
      case 'page': return row(f.route === undefined ? null : routeUnitId(f.route), 'executor');
      case 'ui': {
        const o = owners.get(f.path);
        return o !== undefined && o.size === 1 ? row([...o][0]!, 'executor') : row('shared-ui', 'executor', o === undefined ? 'жодна сторінка не імпортує файл напряму: оболонка або орфан' : `використовують ${o.size} сторінок`);
      }
      case 'api': case 'api-support': case 'lib': case 'infra': return row(contextUnitId(ctx.contextOf(f.path)), 'executor');
      case 'style': case 'i18n': case 'nav': case 'migration': return row('foundation', 'generated');
      case 'asset': return row('shared-ui', 'executor');
      case 'test': {
        const tests = ctx.testsByFile.get(f.path) ?? [];
        const tally: Partial<Record<TestClass, number>> = {};
        for (const t of tests) tally[t.class] = (tally[t.class] ?? 0) + 1;
        const summary = Object.entries(tally).map(([k, n]) => `${k}=${n}`).join(', ');
        const portable = tally.behavior ?? 0;
        if (portable === 0) return row(null, 'excluded', summary === '' ? 'у файлі не знайдено тестів' : `немає тестів класу behavior: ${summary}`);
        const unit = ctx.testUnitOf(f.path);
        return unit !== null ? row(unit, 'executor', summary) : row(ctx.fallbackUnit, 'executor', `${summary}; одиницю не визначено (нічия або немає дотиків): тимчасово fallback, потрібне рішення людини`);
      }
      case 'other': return row(null, 'executor', 'клас файлу не визначено профілем');
      default: return row(null, 'excluded', EXCLUDE_REASON[f.kind] ?? 'виключено');
    }
  });
}

/** Скільки рядків без відповідного рядка відображення: невідображене = немає ні юніта, ні причини виключення. */
export const countUnmapped = (rows: readonly MappingRow[]): number => rows.filter((r) => r.unit === null && r.mode !== 'excluded').length;

/** Таблиці, що існують після всіх міграцій: create додає, drop прибирає, rename перейменовує. Тимчасові (`pg_temp`) і не-public схеми ігноруються. */
export function liveTables(migrations: readonly { readonly path: string; readonly text: string }[]): { table: string; createdIn: string }[] {
  const live = new Map<string, string>();
  const ident = '(?:"?(\\w+)"?\\.)?"?(\\w+)"?';
  const re = new RegExp(`\\bcreate\\s+(?:unlogged\\s+)?table\\s+(?:if\\s+not\\s+exists\\s+)?${ident}|\\bdrop\\s+table\\s+(?:if\\s+exists\\s+)?((?:${ident}\\s*,?\\s*)+)|\\balter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?${ident}\\s+rename\\s+to\\s+"?(\\w+)"?`, 'gi');
  for (const m of [...migrations].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const text = m.text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--.*$/gm, '');
    for (const x of text.matchAll(re)) {
      if (x[2] !== undefined) { if (x[1] === undefined || x[1].toLowerCase() === 'public') if (!live.has(x[2])) live.set(x[2], m.path); continue; }
      if (x[3] !== undefined) {
        for (const d of x[3].matchAll(/(?:"?(\w+)"?\.)?"?(\w+)"?/g)) if (d[1] === undefined || d[1].toLowerCase() === 'public') live.delete(d[2]!);
        continue;
      }
      if (x[7] !== undefined && (x[6] === undefined || x[6].toLowerCase() === 'public')) {
        const from = live.get(x[7]); if (from !== undefined) { live.delete(x[7]); live.set(x[8]!, from); }
      }
    }
  }
  return [...live].map(([table, createdIn]) => ({ table, createdIn })).sort((a, b) => (a.table < b.table ? -1 : 1));
}

const stripComments = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');

export interface ContextInput {
  readonly inventory: Inventory;
  readonly seeds: ContextSeeds;
  /** Вміст бекенд-модулів: за згадками таблиць у їхньому SQL таблиці приписуються контексту. */
  readonly texts: ReadonlyMap<string, string>;
  readonly migrations: readonly { readonly path: string; readonly text: string }[];
}

export function validateSeeds(raw: unknown): ContextSeeds {
  const r = (raw ?? {}) as { fallback?: unknown; contexts?: unknown };
  const errors: string[] = [];
  const ctxs = Array.isArray(r.contexts) ? r.contexts as ContextSeeds['contexts'] : [];
  const names = ctxs.map((c) => c?.name);
  if (ctxs.length === 0) errors.push('contexts: потрібен хоча б один контекст');
  for (const c of ctxs) {
    if (typeof c?.name !== 'string' || c.name === '') errors.push('contexts[].name');
    if (c?.mode !== 'rich' && c?.mode !== 'pragmatic') errors.push(`contexts[${c?.name}].mode: rich|pragmatic`);
    if (!Array.isArray(c?.globs)) errors.push(`contexts[${c?.name}].globs`);
  }
  if (new Set(names).size !== names.length) errors.push('contexts: імена мають бути унікальні');
  if (typeof r.fallback !== 'string' || !names.includes(r.fallback)) errors.push('fallback: має бути іменем одного з контекстів');
  if (errors.length > 0) throw new Error('seeds: ' + errors.join('; '));
  return r as ContextSeeds;
}

export function buildContextDraft(input: ContextInput): ContextDraft {
  const { inventory, seeds } = input;
  const backend = inventory.files.filter((f) => BACKEND_KINDS.has(f.kind));
  const seedOf = new Map<string, string>(); const conflicts: { module: string; contexts: string[] }[] = [];
  for (const f of backend) {
    const hits = seeds.contexts.filter((c) => matchesAny(f.path, c.globs)).map((c) => c.name);
    if (hits.length > 0) seedOf.set(f.path, hits[0]!);
    if (hits.length > 1) conflicts.push({ module: f.path, contexts: hits });
  }
  const labels = propagateLabels(backend.map((f) => f.path), edgesOf(inventory), seedOf, seeds.fallback);
  const assignments: ContextAssignment[] = [...labels].map(([module, l]) => ({ module, context: l.context, via: l.via, ...(l.reason === undefined ? {} : { reason: l.reason }), ...(l.votes === undefined ? {} : { votes: l.votes }) })).sort((a, b) => (a.module < b.module ? -1 : 1));
  const ctxOf = (p: string): string | undefined => labels.get(p)?.context;

  const crossCounts = new Map<string, { from: string; to: string; count: number; sample: Edge[] }>();
  for (const e of edgesOf(inventory)) {
    const a = ctxOf(e.from); const b = ctxOf(e.to);
    if (a === undefined || b === undefined || a === b) continue;
    const key = `${a}\0${b}`;
    const cur = crossCounts.get(key) ?? { from: a, to: b, count: 0, sample: [] };
    cur.count++; if (cur.sample.length < 3) cur.sample.push(e);
    crossCounts.set(key, cur);
  }

  const tables: TableAssignment[] = liveTables(input.migrations).map(({ table, createdIn }) => {
    const re = new RegExp(`\\b(?:from|join|into|update|table|truncate|only)\\s+(?:public\\.)?"?${table}"?\\b`, 'gi');
    const mentions: Record<string, number> = {};
    for (const f of backend) {
      const c = ctxOf(f.path); const text = input.texts.get(f.path);
      if (c === undefined || text === undefined) continue;
      const n = (stripComments(text).match(re) ?? []).length;
      if (n > 0) mentions[c] = (mentions[c] ?? 0) + n;
    }
    // Сквозні модулі fallback-контексту (MCP, загальні вибірки) згадують майже всі таблиці, тож власника з них не виводимо, поки є конкретні.
    const specific = Object.entries(mentions).filter(([c]) => c !== seeds.fallback);
    const top = (specific.length > 0 ? specific : Object.entries(mentions)).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    if (top.length === 0) return { table, createdIn, context: seeds.fallback, via: 'fallback', reason: 'unreferenced', mentions };
    if (top.length > 1 && top[0]![1] === top[1]![1]) return { table, createdIn, context: seeds.fallback, via: 'fallback', reason: 'tie', mentions };
    return { table, createdIn, context: top[0]![0], via: 'mentions', mentions };
  });

  return {
    version: 1, fallback: seeds.fallback,
    contexts: seeds.contexts.map((c) => ({
      name: c.name, mode: c.mode, seedGlobs: c.globs,
      modules: assignments.filter((a) => a.context === c.name).map((a) => a.module),
      tables: tables.filter((t) => t.context === c.name).map((t) => t.table),
    })),
    assignments, tables,
    crossEdges: [...crossCounts.values()].sort((a, b) => b.count - a.count || (a.from + a.to < b.from + b.to ? -1 : 1)),
    unassigned: assignments.filter((a) => a.via === 'fallback').map((a) => ({ module: a.module, reason: a.reason! })),
    seedConflicts: conflicts.sort((a, b) => (a.module < b.module ? -1 : 1)),
  };
}

/**
 * Контекст тесту = контекст більшості бекенд-файлів, яких він торкається. Спільний fallback-контекст (Platform) рахується лише тоді,
 * коли інших голосів немає: інакше майже кожен тест тягнув би до нього через format/db. Нічия дає null, а не вгадування.
 */
export function testContext(touches: readonly string[], contextOf: (path: string) => string | undefined, fallback: string): { context: string | null; tie: boolean } {
  const votes: Record<string, number> = {};
  for (const t of touches) { const c = contextOf(t); if (c !== undefined) votes[c] = (votes[c] ?? 0) + 1; }
  const specific = Object.entries(votes).filter(([c]) => c !== fallback);
  const top = (specific.length > 0 ? specific : Object.entries(votes)).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  if (top.length === 0) return { context: null, tie: false };
  if (top.length > 1 && top[0]![1] === top[1]![1]) return { context: null, tie: true };
  return { context: top[0]![0], tie: false };
}
