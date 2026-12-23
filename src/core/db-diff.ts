export type Row = Readonly<Record<string, unknown>>;
/** Знімок таблиць: ім'я → рядки (як їх віддає json_agg, без впорядкування). */
export type DbSnapshot = Readonly<Record<string, readonly Row[]>>;

export interface DbNormalizer {
  /** Колонки, значення яких недетерміновані (часові мітки, випадкові токени): `таблиця.колонка`, регулярний вираз до повного імені. */
  readonly ignoreColumns?: readonly RegExp[];
  /** Первинний ключ таблиці; без запису береться `id`. Таблиця без такої колонки порівнюється як множина рядків. */
  readonly primaryKey?: Readonly<Record<string, string>>;
}

export interface TableDiff {
  readonly inserted: readonly Row[];
  readonly deleted: readonly Row[];
  readonly updated: readonly { readonly key: string; readonly changes: Readonly<Record<string, { readonly from: unknown; readonly to: unknown }>> }[];
}
/** Лише таблиці, де щось змінилось. */
export type DbDiff = Readonly<Record<string, TableDiff>>;

const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x !== null && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as object).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));

function visible(table: string, row: Row, n: DbNormalizer): Row {
  const out: Record<string, unknown> = {};
  for (const [c, v] of Object.entries(row)) if (!n.ignoreColumns?.some((r) => r.test(`${table}.${c}`))) out[c] = v;
  return out;
}

const byCanon = (a: Row, b: Row): number => { const x = canon(a), y = canon(b); return x < y ? -1 : x > y ? 1 : 0; };

/**
 * Різниця двох знімків після нормалізації. Результат детермінований: таблиці й рядки впорядковані,
 * тож два однакових запису дають побайтно однаковий dbDiffText.
 */
export function diffDb(before: DbSnapshot, after: DbSnapshot, n: DbNormalizer = {}): DbDiff {
  const out: Record<string, TableDiff> = {};
  for (const table of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const pk = n.primaryKey?.[table] ?? 'id';
    const b = (before[table] ?? []).map((r) => visible(table, r, n));
    const a = (after[table] ?? []).map((r) => visible(table, r, n));
    const keyed = (rows: readonly Row[]): Map<string, Row> | null => {
      const m = new Map<string, Row>();
      for (const r of rows) { if (!(pk in r)) return null; const k = canon(r[pk]); if (m.has(k)) return null; m.set(k, r); }
      return m;
    };
    const bm = keyed(b), am = keyed(a);
    const inserted: Row[] = [], deleted: Row[] = [], updated: { key: string; changes: Record<string, { from: unknown; to: unknown }> }[] = [];
    if (bm !== null && am !== null) {
      for (const [k, row] of am) {
        const old = bm.get(k);
        if (old === undefined) { inserted.push(row); continue; }
        const changes: Record<string, { from: unknown; to: unknown }> = {};
        for (const c of [...new Set([...Object.keys(old), ...Object.keys(row)])].sort()) if (canon(old[c]) !== canon(row[c])) changes[c] = { from: old[c], to: row[c] };
        if (Object.keys(changes).length > 0) updated.push({ key: k, changes });
      }
      for (const [k, row] of bm) if (!am.has(k)) deleted.push(row);
      updated.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
    } else {
      // Без ключа порівнюємо як мультимножину: однакові рядки взаємно гасяться.
      const left = new Map<string, number>();
      for (const r of b) left.set(canon(r), (left.get(canon(r)) ?? 0) + 1);
      for (const r of a) { const k = canon(r); const c = left.get(k) ?? 0; if (c > 0) left.set(k, c - 1); else inserted.push(r); }
      const seen = new Map<string, number>();
      for (const r of a) seen.set(canon(r), (seen.get(canon(r)) ?? 0) + 1);
      for (const r of b) { const k = canon(r); const c = seen.get(k) ?? 0; if (c > 0) seen.set(k, c - 1); else deleted.push(r); }
    }
    if (inserted.length + deleted.length + updated.length > 0) out[table] = { inserted: inserted.sort(byCanon), deleted: deleted.sort(byCanon), updated };
  }
  return out;
}

/** Канонічний текст різниці: основа порівняння й A/A. */
export const dbDiffText = (d: DbDiff): string => canon(d);

/** Людські розбіжності між двома різницями: яка таблиця й що саме не збіглось. */
export function compareDbDiffs(ref: DbDiff, got: DbDiff): string[] {
  const v: string[] = [];
  for (const t of [...new Set([...Object.keys(ref), ...Object.keys(got)])].sort()) {
    const r = ref[t], g = got[t];
    if (r === undefined) { v.push(`${t}: у цілі зайві зміни (+${g!.inserted.length} −${g!.deleted.length} ~${g!.updated.length})`); continue; }
    if (g === undefined) { v.push(`${t}: у цілі немає змін, еталон: +${r.inserted.length} −${r.deleted.length} ~${r.updated.length}`); continue; }
    if (canon(r) !== canon(g)) v.push(`${t}: зміни відрізняються (еталон +${r.inserted.length} −${r.deleted.length} ~${r.updated.length}, ціль +${g.inserted.length} −${g.deleted.length} ~${g.updated.length})`);
  }
  return v;
}

/** Колонки й шляхи, що розійшлись між двома знімками одного й того самого запису (A/A): кандидати в нормалізатор. */
export function unstableColumns(a: DbDiff, b: DbDiff): string[] {
  const cols = new Set<string>();
  for (const t of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[t], y = b[t];
    if (x === undefined || y === undefined) { cols.add(`${t}.*`); continue; }
    const rowsOf = (d: TableDiff): Row[] => [...d.inserted, ...d.deleted];
    const xr = rowsOf(x), yr = rowsOf(y);
    for (let i = 0; i < Math.max(xr.length, yr.length); i++) {
      const p = xr[i] ?? {}, q = yr[i] ?? {};
      for (const c of new Set([...Object.keys(p), ...Object.keys(q)])) if (canon(p[c]) !== canon(q[c])) cols.add(`${t}.${c}`);
    }
    const ux = new Map(x.updated.map((u) => [u.key, u])), uy = new Map(y.updated.map((u) => [u.key, u]));
    for (const k of new Set([...ux.keys(), ...uy.keys()])) {
      const p = ux.get(k)?.changes ?? {}, q = uy.get(k)?.changes ?? {};
      for (const c of new Set([...Object.keys(p), ...Object.keys(q)])) if (canon(p[c]) !== canon(q[c])) cols.add(`${t}.${c}`);
    }
    if (x.inserted.length !== y.inserted.length || x.deleted.length !== y.deleted.length || x.updated.length !== y.updated.length) cols.add(`${t}.*`);
  }
  return [...cols].sort();
}
