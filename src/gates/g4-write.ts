import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compareExchanges, normalizeBody, type Normalizer } from '../core/contract.ts';
import { compareDbDiffs, diffDb, type DbDiff, type DbNormalizer } from '../core/db-diff.ts';
import type { Gate } from '../core/pipeline.ts';
import type { Account } from '../adapters/login.ts';
import { loginState } from '../adapters/login.ts';
import type { GateCtx } from './context.ts';
import { startTarget } from './target.ts';

export interface WriteRequest {
  readonly id: string;
  readonly method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly path: string;
  /** `anon` або роль з accounts.json; для ingest агента вхід не потрібен, ключ агента лежить у тілі. */
  readonly role: string;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Що спостерігається після одного запису: відповідь і зміна БД. */
export interface WriteExchange { readonly id: string; readonly status: number; readonly body: unknown; readonly dbDiff: DbDiff }

export interface RecordedWrite extends WriteExchange {
  readonly request: WriteRequest;
  /** unstable: два однакові запити дали різні відповідь або dbDiff; поля в `unstable` підуть у пропозицію нормалізатора. */
  readonly aa: 'stable' | 'unstable';
  readonly unstable?: { readonly bodyPaths: readonly string[]; readonly columns: readonly string[] };
}

export interface WritesFile {
  readonly tables: readonly string[];
  readonly normalizer: { readonly ignorePaths: readonly string[]; readonly sortArrays: readonly string[]; readonly ignoreColumns: readonly string[]; readonly primaryKey?: Readonly<Record<string, string>> };
  readonly writes: readonly RecordedWrite[];
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export interface LocalWriteTarget {
  readonly localDb: { readonly container: string; readonly host?: string; readonly port?: number; readonly database?: string } | undefined;
  /** Порт, на якому контейнер реально опубліковано (з `docker port`). */
  readonly publishedPort: number;
  /** БД, у яку писатиме застосунок-еталон. */
  readonly workDb: string;
  /** URL застосунку-еталона, якому шлемо записи. */
  readonly refUrl: string;
  /** URL еталона, що живе (його запис не торкається). */
  readonly liveRefUrl: string;
}

/** Жорстка перевірка: запис дозволено лише в одноразову копію на локальному контейнері, живий еталон недоторканий. */
export function assertLocalWriteTarget(t: LocalWriteTarget): void {
  const db = t.localDb;
  if (db === undefined) throw new Error('відмова: у manifest.reference.localDb немає контейнера еталона, запис неможливий');
  if (!LOOPBACK_HOSTS.has(db.host ?? '127.0.0.1')) throw new Error(`відмова: хост БД ${db.host} не локальний`);
  if (db.port !== undefined && db.port !== t.publishedPort) throw new Error(`відмова: порт у маніфесті ${db.port} ≠ опублікований ${t.publishedPort}`);
  if (!/^rf_g4w_[a-z0-9_]{1,40}$/.test(t.workDb)) throw new Error(`відмова: робоча БД ${t.workDb} не є одноразовою копією rf_g4w_*`);
  if (db.database !== undefined && t.workDb === db.database) throw new Error('відмова: робоча БД збігається з БД еталона');
  const ref = new URL(t.refUrl), live = new URL(t.liveRefUrl);
  if (!LOOPBACK_HOSTS.has(ref.hostname)) throw new Error(`відмова: застосунок для запису ${ref.hostname} не локальний`);
  if (ref.port === live.port && ref.hostname === live.hostname) throw new Error('відмова: запис спрямовано на живий еталон, потрібна окрема копія застосунку');
}

const toNorm = (n: WritesFile['normalizer']): { body: Normalizer; db: DbNormalizer } => ({
  body: { ignorePaths: n.ignorePaths.map((s) => new RegExp(s)), sortArrays: n.sortArrays.map((s) => new RegExp(s)) },
  db: { ignoreColumns: n.ignoreColumns.map((s) => new RegExp(s)), ...(n.primaryKey === undefined ? {} : { primaryKey: n.primaryKey }) },
});
export const normalizersOf = toNorm;

/** Відправити один запис і повернути статус і тіло; тіло JSON, якщо воно розбирається. */
export async function sendWrite(baseUrl: string, w: WriteRequest, cookie?: string): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { ...(w.body === undefined ? {} : { 'content-type': 'application/json' }), ...(cookie ? { cookie } : {}), ...w.headers };
  const r = await fetch(baseUrl + w.path, { method: w.method, headers, ...(w.body === undefined ? {} : { body: JSON.stringify(w.body) }), signal: AbortSignal.timeout(60_000) });
  const text = await r.text();
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* не JSON: лишається текстом */ }
  return { status: r.status, body };
}

/** Порівняння записів кандидата з еталоном: статус, тіло й dbDiff після нормалізації. */
export function compareWrites(ref: readonly RecordedWrite[], got: readonly WriteExchange[], n: WritesFile['normalizer']): string[] {
  const { body, db } = toNorm(n);
  void db;
  const v: string[] = [];
  const gm = new Map(got.map((g) => [g.id, g]));
  for (const r of ref) {
    const g = gm.get(r.id);
    if (g === undefined) { v.push(`${r.id}: відповіді цілі немає`); continue; }
    v.push(...compareExchanges([{ id: r.id, status: r.status, body: r.body }], [{ id: g.id, status: g.status, body: g.body }], body));
    for (const d of compareDbDiffs(r.dbDiff, g.dbDiff)) v.push(`${r.id}: БД ${d}`);
  }
  return v;
}
export { normalizeBody };

type Raw = { gate: string; status: 'PASS' | 'FAIL' | 'NEVER_RAN' | 'ERROR'; sha: string; evidence: string[]; cause?: 'infra' | 'candidate' };

/**
 * G4w: записуючі запити до кандидата. Кожен запис іде на свіжу БД (скидання до шаблону), тож порядок не впливає на результат.
 * Без control/writes.json перевіряти нема з чим (NEVER_RAN): відсутність не є успіхом.
 */
export function g4Write(): Gate<GateCtx> {
  return {
    id: 'G4w',
    async run(ctx, sha): Promise<Raw> {
      const file = await readFile(join(ctx.control.dir, 'writes.json'), 'utf8').then((t) => JSON.parse(t) as WritesFile, () => null);
      if (file === null || file.writes.length === 0) return { gate: 'G4w', status: 'NEVER_RAN', sha, evidence: ['control/writes.json відсутній або порожній: записуючі обміни не зафіксовано'] };
      const needRoles = [...new Set(file.writes.map((w) => w.request.role).filter((r) => r !== 'anon'))];
      const accounts = needRoles.length === 0 ? [] : await readFile(join(ctx.control.dir, 'private', 'accounts.json'), 'utf8').then((t) => JSON.parse(t) as Account[], () => null);
      if (accounts === null) return { gate: 'G4w', status: 'FAIL', sha, evidence: [`записи потребують ролей (${needRoles.join(', ')}), а accounts.json немає`] };
      const srv = await startTarget(ctx);
      try {
        const admin = srv.dbAdmin;
        if (admin === undefined) return { gate: 'G4w', status: 'ERROR', cause: 'infra', sha, evidence: ['ціль не віддала керування БД: шаблон і скидання неможливі'] };
        await admin.freeze();
        const before = await admin.snapshot(file.tables);
        const { db } = toNorm(file.normalizer);
        const got: WriteExchange[] = [];
        for (const w of file.writes) {
          ctx.onProgress?.({ type: 'key', gate: 'G4w', key: w.id });
          await admin.reset();
          // Сесія може жити в БД і зникнути зі скиданням, тож вхід виконується після нього.
          let cookie: string | undefined;
          if (w.request.role !== 'anon') {
            const a = accounts.find((x) => x.role === w.request.role);
            if (a === undefined) return { gate: 'G4w', status: 'FAIL', sha, evidence: [`роль ${w.request.role}: немає облікових даних`] };
            try { cookie = (await loginState(srv.baseUrl, a)).join('; '); }
            catch (e) { return { gate: 'G4w', status: 'FAIL', sha, evidence: [`вхід під роллю ${w.request.role} не вдався: ${(e as Error).message}`] }; }
          }
          const r = await sendWrite(srv.baseUrl, w.request, cookie);
          got.push({ id: w.id, status: r.status, body: r.body, dbDiff: diffDb(before, await admin.snapshot(file.tables), db) });
        }
        const v = compareWrites(file.writes, got, file.normalizer);
        return v.length > 0
          ? { gate: 'G4w', status: 'FAIL', sha, evidence: [...v.slice(0, 8), ...(v.length > 8 ? [`…ще ${v.length - 8}`] : [])] }
          : { gate: 'G4w', status: 'PASS', sha, evidence: [`записів порівняно ${file.writes.length}, статус, тіло й dbDiff збігаються`] };
      } finally { await srv.stop(); }
    },
  };
}
