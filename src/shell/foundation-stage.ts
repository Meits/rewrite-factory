import { mkdir, readFile, writeFile, readdir, access } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { makeEvalModule } from '../adapters/node-sandbox.ts';
import { dockerSchemaSnapshotter, type SchemaSnapshotter, type SqlFile } from '../adapters/pg-schema.ts';
import { foundationSummary, applyGenerated, runGenerators, type Conflict, type GeneratorSet } from '../core/generator.ts';
import { sha256Hex } from '../core/hash.ts';
import type { ContextDraft, Inventory, MappingRow } from '../core/inventory.ts';
import type { RunManifest } from '../core/manifest.ts';
import { diffSchema, normalizeSchema } from '../gates/schema.ts';
import { GENERATOR_SETS } from '../profiles/pairs/index.ts';
import { APP_ROUTES_FILE, FOUNDATION_REQUESTS_FILE, ROLE_GUARD_FILE, routerFromCatalog } from '../profiles/pairs/nextjs__laravel-angular/routes.ts';
import { validateCatalogV2, type RouteUnit } from '../core/units.ts';
import { withV4Owns } from './control-v2.ts';
import { nextjsAppRouter } from '../sources/nextjs-app-router.ts';
import type { SourceProfile } from '../sources/types.ts';

export interface FoundationOpts {
  readonly runDir: string;
  readonly manifest: RunManifest;
  /** Теки з виходом T1: inventory.json, contexts.draft.json, mapping.draft.json; сюди ж пишеться schema.sql, якщо його ще немає. */
  readonly controlV2: string;
  readonly outDir: string;
  /** Без цілі стадія лише репетирує: усе пишеться під outDir. */
  readonly target?: string;
  readonly snapshotter?: SchemaSnapshotter;
  readonly set?: GeneratorSet;
  readonly profile?: SourceProfile;
  /** Лише для тестів із синтетичною схемою без pg_dump-синтаксису. */
  readonly allowEmptySchema?: boolean;
}

export interface GdResult { readonly status: 'PASS' | 'FAIL'; readonly diffLines: number; readonly schemaLines: number; readonly applied: number }

export interface FoundationResult {
  readonly generated: number;
  readonly mapped: number;
  readonly conflicts: readonly Conflict[];
  readonly gd: GdResult;
  readonly summary: string;
  readonly gdLine: string;
}

/** Заглушки сторінок після першого запису належать виконавцям одиниць: повторна фундація не має затирати їхню роботу. */
const WRITE_ONCE = /^web\/src\/app\/routes\/[^/]+\/[^/]+\.page\.ts$/;
const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false);

const json = (v: unknown): string => JSON.stringify(v, null, 2) + '\n';
const rd = async <T>(p: string): Promise<T> => JSON.parse(await readFile(p, 'utf8')) as T;

async function listMigrations(root: string): Promise<SqlFile[]> {
  const dir = join(root, 'db', 'migrations');
  const names = (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort();
  return Promise.all(names.map(async (n) => ({ name: n, sql: await readFile(join(dir, n), 'utf8') })));
}

export async function runFoundationStage(opts: FoundationOpts): Promise<FoundationResult> {
  const profile = opts.profile ?? nextjsAppRouter;
  const { manifest } = opts;
  const setName = manifest.generators ?? 'nextjs__laravel-angular';
  const set = opts.set ?? GENERATOR_SETS[setName];
  if (set === undefined) throw new Error(`набору генераторів «${setName}» немає в реєстрі`);
  if (manifest.sources.length !== 1) throw new Error(`фундамент поки приймає один репозиторій, у маніфесті ${manifest.sources.length}`);
  const srcRoot = join(opts.runDir, 'reference-src', basename(manifest.sources[0]!.path));
  const out = resolve(opts.outDir);
  const forbidden = join(resolve(opts.runDir), 'control');
  if (out === forbidden || out.startsWith(forbidden + sep)) throw new Error('вихід фундаменту не може лежати в Control');

  const inv = await rd<Inventory>(join(opts.controlV2, 'inventory.json'));
  const contexts = await rd<ContextDraft>(join(opts.controlV2, 'contexts.draft.json'));
  const mapping = await rd<MappingRow[]>(join(opts.controlV2, 'mapping.draft.json'));

  const owned = opts.snapshotter === undefined ? dockerSchemaSnapshotter() : null;
  const snapshot = opts.snapshotter ?? owned!.snapshot;
  try {
    const schemaPath = join(opts.controlV2, 'schema.sql');
    let schemaSql = await readFile(schemaPath, 'utf8').catch(() => null);
    if (schemaSql === null || schemaSql.trim() === '') { schemaSql = await snapshot(await listMigrations(srcRoot)); await writeFile(schemaPath, schemaSql); }
    if (!/^CREATE TABLE /m.test(schemaSql) && !opts.allowEmptySchema) throw new Error('знімок схеми без жодного CREATE TABLE: ймовірно, обрізаний або порожній');

    const notes: Conflict[] = [];
    const evalModule = makeEvalModule(srcRoot, inv, profile, (rel, names) => notes.push({ kind: 'note', generator: 'sandbox', source: rel, message: `експорти-функції не серіалізуються й пропущені: ${[...new Set(names)].slice(0, 8).join(', ')}` }));
    const gen = await runGenerators(set, inv, srcRoot, {
      contexts, schemaSql, readText: (rel) => readFile(join(srcRoot, rel), 'utf8'), evalModule,
    });
    const mapped = applyGenerated(mapping, gen.files);
    // Роутер із ролями лише за затвердженим каталогом: без нього ролей не знає ніхто, і вигадувати їх не можна.
    const extra: { path: string; content: string }[] = [];
    const catalogText = await readFile(join(opts.controlV2, 'catalog.json'), 'utf8').catch(() => null);
    if (catalogText === null) notes.push({ kind: 'note', generator: 'router', message: 'control-v2/catalog.json немає: app.routes.ts з перевірками ролей не згенеровано' });
    else {
      const cat = validateCatalogV2(JSON.parse(catalogText));
      if (!cat.ok) throw new Error('control-v2/catalog.json: ' + cat.errors.join('; '));
      const patterns = inv.files.filter((f) => f.route !== undefined && /(^|\/)page\.(js|jsx|ts|tsx)$/.test(f.path)).map((f) => f.route!);
      const pages = withV4Owns(cat.value.units, patterns).filter((u): u is RouteUnit => u.kind === 'route');
      const redirectsText = await readFile(join(opts.controlV2, 'denied-redirects.json'), 'utf8').catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
      const redirects = redirectsText === null ? {} : (JSON.parse(redirectsText) as Record<string, string>);
      const r = routerFromCatalog(pages, redirects, cat.value.units);
      extra.push({ path: APP_ROUTES_FILE, content: r.routes }, { path: ROLE_GUARD_FILE, content: r.guard }, { path: FOUNDATION_REQUESTS_FILE, content: r.requests });
      notes.push({ kind: 'note', generator: 'router', message: `${FOUNDATION_REQUESTS_FILE}: джерело ролі для guard і маршрути без перенаправлення для відмови або без ролей` });
    }

    const conflicts: Conflict[] = [...gen.conflicts, ...notes, ...mapped.conflicts];

    const sqlFiles = gen.files.filter((f) => /^api\/database\/sql\/.+\.sql$/.test(f.path)).map((f) => ({ name: f.path, sql: f.content }));
    const actual = sqlFiles.length === 0 ? '' : await snapshot(sqlFiles);
    const d = diffSchema(schemaSql, actual);
    const diffLines = d.onlyExpected.length + d.onlyActual.length;
    const gd: GdResult = { status: diffLines === 0 && sqlFiles.length > 0 ? 'PASS' : 'FAIL', diffLines, schemaLines: normalizeSchema(schemaSql).length, applied: sqlFiles.length };

    const writeTree = async (root: string, keepExisting: boolean): Promise<void> => {
      for (const f of [...gen.files, ...extra]) { const p = join(root, f.path); if (keepExisting && WRITE_ONCE.test(f.path) && await exists(p)) continue; await mkdir(dirname(p), { recursive: true }); await writeFile(p, f.content); }
    };
    await writeTree(join(out, 'tree'), false);
    if (opts.target !== undefined) await writeTree(resolve(opts.target), true);
    const summary = foundationSummary(gen.files.length + extra.length, mapped.mapped, conflicts.length);
    const gdLine = `GD: schema diff ${diffLines} lines`;
    await mkdir(out, { recursive: true });
    await writeFile(join(out, 'foundation-report.json'), json({
      summary, generated: gen.files.length + extra.length, mapped: mapped.mapped, conflicts, perGenerator: gen.perGenerator, gd,
      files: [...gen.files.map((f) => ({ path: f.path, sha256: sha256Hex(f.content), from: f.from })), ...extra.map((f) => ({ path: f.path, sha256: sha256Hex(f.content), from: [] as string[] }))],
    }));
    await writeFile(join(out, 'mapping.generated.json'), json(mapped.rows));
    return { generated: gen.files.length + extra.length, mapped: mapped.mapped, conflicts, gd, summary, gdLine };
  } finally { await owned?.close(); }
}

export const relTo = (from: string, to: string): string => relative(from, to);
