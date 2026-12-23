import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { run } from './exec.ts';
import type { DbSnapshot } from '../core/db-diff.ts';
import type { DbAdmin } from '../ports/database.ts';

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;
/** Базу, яку дозволено скидати й перезаписувати: лише одноразові копії воріт запису. */
const SCRATCH_DB = /^rf_g4w_[a-z0-9_]{1,40}$/;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export interface PgTarget {
  /** Контейнер, у якому виконується psql (доступ через сокет контейнера, пароль не потрібен). */
  readonly container: string;
  readonly user: string;
  readonly docker?: string;
}

const dockerOf = (t: PgTarget): string => t.docker ?? 'docker';
const ident = (s: string): string => { if (!IDENT.test(s)) throw new Error(`недопустиме ім'я: ${s}`); return `"${s}"`; };

/** SQL одним викликом psql у контейнері; помилка SQL = виняток із текстом. */
export function psql(t: PgTarget, db: string, sql: string, timeoutMs = 120_000): Promise<string> {
  // run() обрізає вивід до хвоста; знімок таблиці мусить прийти цілим.
  return new Promise((resolve, reject) => {
    execFile(dockerOf(t), ['exec', t.container, 'psql', '-U', t.user, '-d', db, '-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', sql],
      { timeout: timeoutMs, maxBuffer: 512 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
        if (err !== null) reject(new Error(`psql ${db}: ${String(err.message).split('\n')[0]}: ${stderr.trim().slice(-300)}`));
        else resolve(stdout);
      });
  });
}

/** Адреси, на яких контейнер публікує порт 5432. Усі мають бути петлею: інакше записуюча БД вважається не локальною. */
export async function loopbackPortOf(t: PgTarget): Promise<number> {
  const r = await run(dockerOf(t), ['port', t.container, '5432/tcp'], '.', 20_000);
  if (r.code !== 0) throw new Error(`docker port ${t.container}: ${r.out.trim().slice(-200)}`);
  const lines = r.out.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) throw new Error(`контейнер ${t.container} не публікує 5432`);
  let port = 0;
  for (const l of lines) {
    const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(l);
    if (m === null || !LOOPBACK.has(m[1]!)) throw new Error(`контейнер ${t.container} слухає не петлю: ${l}`);
    port = Number(m[2]);
  }
  return port;
}

async function tablesOf(t: PgTarget, db: string): Promise<string[]> {
  const out = await psql(t, db, `select tablename from pg_tables where schemaname='public' order by 1`);
  return out.split('\n').map((l) => l.trim()).filter(Boolean);
}

/** Контрольна сума вмісту всіх таблиць БД: однакова, поки жоден рядок не змінився. */
export async function dbChecksum(t: PgTarget, db: string): Promise<string> {
  const tables = await tablesOf(t, db);
  if (tables.length === 0) throw new Error(`у ${db} немає таблиць: контрольна сума не має сенсу`);
  const sql = tables.map((n) => `select '${n}' as t, md5(coalesce(string_agg(x::text, E'\\n' order by x::text), '')) as h from ${ident(n)} x`).join(' union all ') + ' order by 1';
  const out = await psql(t, db, sql, 300_000);
  return createHash('sha256').update(out).digest('hex');
}

export interface PgAdminOptions extends PgTarget {
  /** БД, до якої підключений застосунок під час запису; скидається до шаблону. */
  readonly workDb: string;
  readonly templateDb: string;
  /** Контейнери, створені самою фабрикою (rf-eval-*), де робочою може бути й `app`. */
  readonly ownedContainer?: boolean;
}

/** Скидати можна лише одноразову копію воріт запису або БД власного rf-eval-контейнера: еталонна БД сюди не потрапляє. */
export function assertDroppable(o: PgAdminOptions): void {
  const ok = SCRATCH_DB.test(o.workDb) || (o.ownedContainer === true && /^rf-eval-[0-9a-f]+$/.test(o.container) && o.workDb === 'app');
  if (!ok) throw new Error(`відмова: ${o.workDb} не є одноразовою копією (дозволено ${SCRATCH_DB} або app у rf-eval-контейнері)`);
  if (!SCRATCH_DB.test(o.templateDb)) throw new Error(`відмова: шаблон ${o.templateDb} має ім'я rf_g4w_*`);
}

export function pgAdmin(o: PgAdminOptions): DbAdmin & { cloneInto(sourceDb: string, seedSql?: readonly string[]): Promise<void>; checksumOf(db: string): Promise<string> } {
  assertDroppable(o);
  const maint = 'postgres';
  const dropTemplate = () => psql(o, maint, `drop database if exists ${ident(o.templateDb)} with (force)`);
  const pipe = async (from: string, to: string): Promise<void> => {
    const r = await run(dockerOf(o), ['exec', o.container, 'sh', '-c', `pg_dump -U ${o.user} -Fc ${from} | pg_restore -U ${o.user} -d ${to} --no-owner --no-privileges`], '.', 600_000);
    if (r.code !== 0) throw new Error(`pg_dump|pg_restore ${from}→${to}: код ${r.code}: ${r.out.trim().slice(-300)}`);
  };
  const cloneInto = async (sourceDb: string, seedSql: readonly string[] = []): Promise<void> => {
    ident(sourceDb);
    await dropTemplate();
    await psql(o, maint, `create database ${ident(o.templateDb)}`);
    await pipe(sourceDb, o.templateDb);
    for (const [i, f] of seedSql.entries()) {
      const cp = await run(dockerOf(o), ['cp', f, `${o.container}:/tmp/rf-g4w-seed-${i}.sql`], '.', 60_000);
      if (cp.code !== 0) throw new Error(`docker cp seed: ${cp.out.trim().slice(-200)}`);
      const q = await run(dockerOf(o), ['exec', o.container, 'psql', '-U', o.user, '-d', o.templateDb, '-X', '-v', 'ON_ERROR_STOP=1', '-1', '-f', `/tmp/rf-g4w-seed-${i}.sql`], '.', 120_000);
      if (q.code !== 0) throw new Error(`seed: код ${q.code}: ${q.out.trim().slice(-300)}`);
    }
  };
  return {
    cloneInto,
    checksumOf: (db) => dbChecksum(o, db),
    async freeze() { await cloneInto(o.workDb); },
    async reset() {
      assertDroppable(o);
      await psql(o, maint, `drop database if exists ${ident(o.workDb)} with (force)`);
      await psql(o, maint, `create database ${ident(o.workDb)} template ${ident(o.templateDb)}`);
    },
    async snapshot(tables) {
      const snap: Record<string, unknown[]> = {};
      for (const t of tables) {
        const out = await psql(o, o.workDb, `select coalesce(json_agg(x), '[]'::json) from ${ident(t)} x`, 120_000);
        snap[t] = JSON.parse(out) as unknown[];
      }
      return snap as DbSnapshot;
    },
  };
}
