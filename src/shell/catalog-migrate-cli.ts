import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { adaptContextsDraft, isT1Draft, type AdaptReport } from '../core/contexts-v2.ts';
import type { Inventory, MappingRow } from '../core/inventory.ts';
import { OWNS_LARAVEL_ANGULAR } from '../profiles/owns-laravel-angular.ts';
import { sha256Hex } from '../core/hash.ts';
import { migrateCatalog, type ContextsDraft, type MigrationReport } from '../core/catalog-migrate.ts';
import type { Catalog } from '../core/catalog.ts';
import type { CatalogV2 } from '../core/units.ts';

export interface MigrateRun { readonly catalog: CatalogV2; readonly report: MigrationReport; readonly contextsUsed: boolean; readonly adapt?: AdaptReport }

/**
 * Читає лише catalog.json і capture-report.json затвердженого Control (private і holdout не відкриваються).
 * `live` — каталог запуску (з підкаталогом control) або сам control.
 */
export async function runCatalogMigrate(live: string, out: string, contextsPath?: string, dependencyThreshold?: number): Promise<MigrateRun> {
  const root = resolve(live);
  const control = existsSync(join(root, 'control', 'catalog.json')) ? join(root, 'control') : root;
  const raw = await readFile(join(control, 'catalog.json'), 'utf8');
  const v1 = JSON.parse(raw) as Catalog;
  const cap = JSON.parse(await readFile(join(control, 'capture-report.json'), 'utf8')) as { probe: Record<string, Record<string, number>>; viewports: number[] };
  // Чернетка контекстів приходить з іншого етапу: її відсутність не зупиняє міграцію каталогу, але видна у виводі.
  const draftRaw: unknown = contextsPath !== undefined && existsSync(contextsPath) ? JSON.parse(await readFile(contextsPath, 'utf8')) : undefined;
  let contexts: ContextsDraft | undefined; let adapt: AdaptReport | undefined;
  if (isT1Draft(draftRaw)) {
    // Чернетка T1 лежить поруч з inventory.json, mapping і tests-classified.json: з них виводяться тести, маршрути й опорні маршрути shared-ui.
    const dir = dirname(resolve(contextsPath!));
    const read = async <T>(...names: string[]): Promise<T> => {
      const f = names.map((n) => join(dir, n)).find((p) => existsSync(p));
      if (f === undefined) throw new Error(`поруч із ${contextsPath} немає ${names.join(' або ')}`);
      return JSON.parse(await readFile(f, 'utf8')) as T;
    };
    const { report: adaptReport, ...adapted } = adaptContextsDraft({
      draft: draftRaw, inventory: await read<Inventory>('inventory.json'), mapping: await read<MappingRow[]>('mapping.json', 'mapping.draft.json'),
      tests: await read('tests-classified.json'), v1Routes: v1.slices.map((s) => ({ routeId: s.id.slice(s.id.indexOf('.') + 1), route: s.route })),
      owns: OWNS_LARAVEL_ANGULAR, ...(dependencyThreshold === undefined ? {} : { dependencyThreshold }),
    });
    contexts = adapted; adapt = adaptReport;
  } else contexts = draftRaw as ContextsDraft | undefined;
  const { catalog, report } = migrateCatalog(v1, cap.probe, { viewports: cap.viewports, v1CatalogSha256: sha256Hex(raw), owns: OWNS_LARAVEL_ANGULAR, ...(contexts === undefined ? {} : { contexts }) });
  if (report.missing.length > 0 || report.extra.length > 0) throw new Error(`інваріант ключів порушено: missing=${report.missing.length} extra=${report.extra.length}`);
  await mkdir(out, { recursive: true });
  await writeFile(join(out, 'catalog.json'), JSON.stringify(catalog, null, 2) + '\n');
  await writeFile(join(out, 'migration-report.json'), JSON.stringify({ ...report, ...(adapt === undefined ? {} : { contexts: adapt }) }, null, 2) + '\n');
  return { catalog, report, contextsUsed: contexts !== undefined, ...(adapt === undefined ? {} : { adapt }) };
}

export const summaryLine = (r: MigrationReport): string =>
  `v1Keys=${r.v1Keys} v2Keys=${r.v2Keys} missing=${r.missing.length} extra=${r.extra.length} routeUnits=${r.routeUnits} deniedCells=${r.deniedCells}`;

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href) {
  const a = process.argv.slice(2);
  const opt = (f: string): string | undefined => { const i = a.indexOf(f); return i >= 0 ? a[i + 1] : undefined; };
  const live = a[0]; const out = opt('--out');
  if (live === undefined || live.startsWith('--') || out === undefined) { console.error('використання: catalog-migrate-cli.ts <live> [--contexts <draft>] --out <dir>'); process.exit(1); }
  const ctxPath = opt('--contexts');
  const thr = opt('--dep-threshold');
  const r = await runCatalogMigrate(live, resolve(out), ctxPath === undefined ? undefined : resolve(ctxPath), thr === undefined ? undefined : Number(thr));
  if (ctxPath !== undefined && !r.contextsUsed) console.error(`контексти: файл ${ctxPath} не знайдено, одиниць context немає`);
  console.log(summaryLine(r.report) + ` contextUnits=${r.report.contextUnits}`);
}
