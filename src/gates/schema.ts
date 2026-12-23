import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { InfraError } from '../core/failure-class.ts';
import type { Gate } from '../core/pipeline.ts';
import type { GateCtx } from './context.ts';

// ---- GD: схема БД кандидата проти еталонного дампа схеми ----

/**
 * Рядки `pg_dump --schema-only`, що залежать від версії клієнта чи сесії, а не від схеми.
 * Коментарі й порожні рядки не несуть змісту.
 */
const NOISE = [/^--/, /^SET /, /^SELECT pg_catalog\.set_config/, /^\\(un)?restrict\b/, /^COMMENT ON EXTENSION/];

export function normalizeSchema(sql: string): string[] {
  return sql.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim() !== '' && !NOISE.some((r) => r.test(l.trim())));
}

export interface SchemaDiff { readonly onlyExpected: readonly string[]; readonly onlyActual: readonly string[] }

/** Порівняння як мультимножин рядків: порядок об'єктів у дампі залежить від послідовності міграцій і не є ознакою іншої схеми. */
export function diffSchema(expected: string, actual: string): SchemaDiff {
  const count = (lines: readonly string[]): Map<string, number> => { const m = new Map<string, number>(); for (const l of lines) m.set(l, (m.get(l) ?? 0) + 1); return m; };
  const e = count(normalizeSchema(expected)); const a = count(normalizeSchema(actual));
  const rest = (from: Map<string, number>, other: Map<string, number>): string[] => {
    const out: string[] = [];
    for (const [l, n] of from) for (let k = 0; k < n - (other.get(l) ?? 0); k++) out.push(l);
    return out;
  };
  return { onlyExpected: rest(e, a), onlyActual: rest(a, e) };
}

type Raw = { gate: string; status: 'PASS' | 'FAIL' | 'NEVER_RAN'; sha: string; evidence: string[] };

export function buildGD(): Gate<GateCtx> {
  return {
    id: 'GD',
    async run(ctx, sha): Promise<Raw> {
      const schemaOf = ctx.v2?.schemaOf;
      if (schemaOf === undefined) return { gate: 'GD', status: 'NEVER_RAN', sha, evidence: ['джерела схеми кандидата немає (міграції на порожній БД не налаштовано)'] };
      let expected: string;
      try { expected = await readFile(join(ctx.control.dir, 'schema.sql'), 'utf8'); }
      catch (e) { throw new InfraError('control-unreadable', `control/schema.sql: ${(e as Error).message}`); }
      const d = diffSchema(expected, await schemaOf(ctx));
      const n = d.onlyExpected.length + d.onlyActual.length;
      if (n > 0) {
        return { gate: 'GD', status: 'FAIL', sha, evidence: [`схема: ${n} рядків різниці`,
          ...d.onlyExpected.slice(0, 4).map((l) => `бракує в кандидата: ${l.trim()}`), ...d.onlyActual.slice(0, 4).map((l) => `зайве в кандидата: ${l.trim()}`)] };
      }
      return { gate: 'GD', status: 'PASS', sha, evidence: [`schema diff 0 lines (рядків схеми ${normalizeSchema(expected).length})`] };
    },
  };
}

// ---- Дрейф даних: дамп проти живого стенду еталона (ворота стадії CAPTURING) ----

/** Підпис таблиці: кількість рядків і хеш упорядкованого вмісту. */
export interface TableSnapshot { readonly table: string; readonly rows: number; readonly checksum: string }

/**
 * SQL, що видає по рядку на таблицю схеми public: `таблиця|рядків|md5`. Той самий запит виконується на БД, відновленій із дампа,
 * і на живому стенді. Вміст порівнюється як `t::text`, тож кожна змінена клітинка змінює хеш.
 */
export const SNAPSHOT_SQL = `SELECT table_name || '|' ||
  (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I.%I', table_schema, table_name), false, true, '')))[1]::text || '|' ||
  (xpath('/row/h/text()', query_to_xml(format('select md5(coalesce(string_agg(t::text, E''\\n'' order by t::text), '''')) as h from %I.%I t', table_schema, table_name), false, true, '')))[1]::text
FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`;

/** Вивід `psql -At` для SNAPSHOT_SQL. Рядок не за форматом = помилка, а не тиха пропущена таблиця. */
export function parseSnapshot(text: string): TableSnapshot[] {
  return text.split('\n').map((l) => l.trim()).filter((l) => l !== '').map((l) => {
    const m = /^([^|]+)\|(\d+)\|([0-9a-f]{32})$/.exec(l);
    if (m === null) throw new Error(`рядок знімка таблиць не за форматом: «${l.slice(0, 80)}»`);
    return { table: m[1]!, rows: Number(m[2]), checksum: m[3]! };
  });
}

export interface DriftOptions {
  /** Службові таблиці без значення для еталона (черги, сесії): їх різниця не провал. */
  readonly ignoreTables?: readonly string[];
  /** Другий знімок живого стенду: таблиці, що різняться між двома знімками стенду, змінюються самі (фонові задачі). */
  readonly liveSecond?: readonly TableSnapshot[];
}

export interface DriftRow { readonly table: string; readonly kind: 'rows' | 'content' | 'only-dump' | 'only-live'; readonly dump?: TableSnapshot; readonly live?: TableSnapshot; readonly selfChanging: boolean }
export interface DriftReport { readonly compared: number; readonly ignored: number; readonly differing: readonly DriftRow[] }

export function compareSnapshots(dump: readonly TableSnapshot[], live: readonly TableSnapshot[], o: DriftOptions = {}): DriftReport {
  const ignore = new Set(o.ignoreTables ?? []);
  const d = new Map(dump.map((t) => [t.table, t])); const l = new Map(live.map((t) => [t.table, t]));
  const second = new Map((o.liveSecond ?? []).map((t) => [t.table, t]));
  const differing: DriftRow[] = []; let compared = 0; let ignored = 0;
  for (const name of [...new Set([...d.keys(), ...l.keys()])].sort()) {
    if (ignore.has(name)) { ignored++; continue; }
    compared++;
    const a = d.get(name); const b = l.get(name);
    const again = second.get(name);
    const selfChanging = b !== undefined && again !== undefined && b.checksum !== again.checksum;
    if (a === undefined) differing.push({ table: name, kind: 'only-live', live: b!, selfChanging });
    else if (b === undefined) differing.push({ table: name, kind: 'only-dump', dump: a, selfChanging });
    else if (a.rows !== b.rows) differing.push({ table: name, kind: 'rows', dump: a, live: b, selfChanging });
    else if (a.checksum !== b.checksum) differing.push({ table: name, kind: 'content', dump: a, live: b, selfChanging });
  }
  return { compared, ignored, differing };
}

/**
 * Результат воріт CAPTURING. PASS лише коли знімок не порожній і різниці немає: порожнє порівняння не є успіхом.
 * Таблиці, що змінюються на стенді самі, названі окремо: знімати еталон треба після зупинки фонових задач.
 */
export function driftVerdict(r: DriftReport): { readonly status: 'PASS' | 'FAIL' | 'NEVER_RAN'; readonly evidence: string[] } {
  if (r.compared === 0) return { status: 'NEVER_RAN', evidence: ['знімок таблиць порожній: порівнювати нічого'] };
  if (r.differing.length === 0) return { status: 'PASS', evidence: [`таблиць порівняно ${r.compared}, різниці 0${r.ignored > 0 ? `, виключено ${r.ignored}` : ''}`] };
  const line = (x: DriftRow): string => {
    const tail = x.selfChanging ? ' (стенд змінює її сам: зупинити фонові задачі)' : '';
    if (x.kind === 'only-dump') return `${x.table}: є в дампі, немає на стенді${tail}`;
    if (x.kind === 'only-live') return `${x.table}: є на стенді, немає в дампі${tail}`;
    if (x.kind === 'rows') return `${x.table}: рядків у дампі ${x.dump!.rows}, на стенді ${x.live!.rows}${tail}`;
    return `${x.table}: ${x.dump!.rows} рядків, вміст різний${tail}`;
  };
  return { status: 'FAIL', evidence: [`дамп не збігається зі стендом еталона: ${r.differing.length} з ${r.compared} таблиць`, ...r.differing.slice(0, 8).map(line), ...(r.differing.length > 8 ? [`…ще ${r.differing.length - 8}`] : [])] };
}
