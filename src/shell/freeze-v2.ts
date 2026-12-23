import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loginState, type Account } from '../adapters/login.ts';
import { dbChecksum, loopbackPortOf, pgAdmin, type PgTarget } from '../adapters/pg-snapshot.ts';
import { normalizeBody } from '../core/contract.ts';
import { dbDiffText, diffDb, unstableColumns } from '../core/db-diff.ts';
import type { RunManifest } from '../core/manifest.ts';
import { assertLocalWriteTarget, normalizersOf, sendWrite, type RecordedWrite, type WriteRequest, type WritesFile } from '../gates/g4-write.ts';

export interface WritesPlan {
  readonly tables: readonly string[];
  readonly normalizer: WritesFile['normalizer'];
  readonly endpoints: readonly WriteRequest[];
}

export interface RecordWritesInput {
  readonly manifest: RunManifest;
  readonly plan: WritesPlan;
  readonly outDir: string;
  /** Застосунок-еталон, підключений до копії БД (не живий еталон). */
  readonly refUrl: string;
  readonly workDb: string;
  readonly sourceDb: string;
  readonly pg: PgTarget;
  readonly seedSql: readonly string[];
  readonly accounts?: readonly Account[];
  readonly log?: (m: string) => void;
}

export interface RecordWritesResult { readonly recorded: number; readonly aaUnstable: number; readonly checksumBefore: string; readonly checksumAfter: string; readonly file: WritesFile }

/** Шляхи, на яких два тіла відрізняються: кандидати в ignorePaths нормалізатора. */
export function differingPaths(a: unknown, b: unknown, path = '$'): string[] {
  const parse = (v: unknown): unknown => { if (typeof v === 'string') { try { return JSON.parse(v); } catch { /* текст */ } } return v; };
  const x = parse(a), y = parse(b);
  if (Array.isArray(x) && Array.isArray(y)) {
    const out: string[] = [];
    for (let i = 0; i < Math.max(x.length, y.length); i++) out.push(...differingPaths(x[i], y[i], `${path}[${i}]`));
    return out;
  }
  if (x !== null && y !== null && typeof x === 'object' && typeof y === 'object' && !Array.isArray(x) && !Array.isArray(y)) {
    const out: string[] = [];
    for (const k of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) out.push(...differingPaths((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k], `${path}.${k}`));
    return out;
  }
  return JSON.stringify(x) === JSON.stringify(y) ? [] : [path];
}

/**
 * Запис еталона на локальній копії: кожен обмін двічі (A/A) із відновленням БД з шаблону перед кожним.
 * Контрольна сума БД еталона до і після має збігатися; розбіжність = виняток, файл не пишеться.
 */
export async function recordWrites(i: RecordWritesInput): Promise<RecordWritesResult> {
  const log = i.log ?? (() => undefined);
  const port = await loopbackPortOf(i.pg);
  assertLocalWriteTarget({ localDb: i.manifest.reference.localDb, publishedPort: port, workDb: i.workDb, refUrl: i.refUrl, liveRefUrl: i.manifest.reference.baseUrl });
  const admin = pgAdmin({ ...i.pg, workDb: i.workDb, templateDb: 'rf_g4w_tpl' });
  const checksumBefore = await dbChecksum(i.pg, i.sourceDb);
  await admin.cloneInto(i.sourceDb, i.seedSql);
  const { body: bodyNorm, db: dbNorm } = normalizersOf(i.plan.normalizer);
  const writes: RecordedWrite[] = []; let aaUnstable = 0;
  const once = async (w: WriteRequest) => {
    await admin.reset();
    const before = await admin.snapshot(i.plan.tables);
    let cookie: string | undefined;
    if (w.role !== 'anon') {
      const a = i.accounts?.find((x) => x.role === w.role);
      if (a === undefined) throw new Error(`роль ${w.role}: немає облікових даних`);
      cookie = (await loginState(i.refUrl, a)).join('; ');
    }
    const r = await sendWrite(i.refUrl, w, cookie);
    return { ...r, dbDiff: diffDb(before, await admin.snapshot(i.plan.tables), dbNorm) };
  };
  for (const w of i.plan.endpoints) {
    const a = await once(w); const b = await once(w);
    const sameBody = a.status === b.status && normalizeBody(a.body, bodyNorm) === normalizeBody(b.body, bodyNorm);
    const sameDb = dbDiffText(a.dbDiff) === dbDiffText(b.dbDiff);
    const stable = sameBody && sameDb;
    if (!stable) aaUnstable++;
    log(`${w.id}: status=${a.status} aa=${stable ? 'stable' : 'unstable'}`);
    writes.push({ id: w.id, request: w, status: a.status, body: a.body, dbDiff: a.dbDiff, aa: stable ? 'stable' : 'unstable',
      ...(stable ? {} : { unstable: { bodyPaths: differingPaths(a.body, b.body), columns: unstableColumns(a.dbDiff, b.dbDiff) } }) });
  }
  const checksumAfter = await dbChecksum(i.pg, i.sourceDb);
  if (checksumAfter !== checksumBefore) throw new Error(`БД еталона ${i.sourceDb} змінилась під час запису: ${checksumBefore.slice(0, 12)} ≠ ${checksumAfter.slice(0, 12)}`);
  const file: WritesFile = { tables: i.plan.tables, normalizer: i.plan.normalizer, writes };
  await mkdir(i.outDir, { recursive: true });
  await writeFile(join(i.outDir, 'writes.json'), JSON.stringify(file, null, 2));
  await writeFile(join(i.outDir, 'writes-report.json'), JSON.stringify({ recorded: writes.length, aaUnstable, checksumBefore, checksumAfter,
    unstable: writes.filter((w) => w.aa === 'unstable').map((w) => ({ id: w.id, ...w.unstable })) }, null, 2));
  return { recorded: writes.length, aaUnstable, checksumBefore, checksumAfter, file };
}
