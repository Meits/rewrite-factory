import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { capture } from '../adapters/browser.ts';
import { expectedKeys, sweepScope, sweepWidths, volatileFor, type Catalog } from '../core/catalog.ts';
import { POLICY, parseExceptions, type ExceptionEntry } from '../core/threshold.ts';
import { validateManifest, type RunManifest } from '../core/manifest.ts';
import { compareTracesPolicy } from '../core/skeleton.ts';
import type { ExpectedTest } from '../core/ported-tests.ts';
import type { Control } from '../gates/context.ts';

export interface ControlInput {
  readonly dir: string;
  readonly refBaseUrl: string;
  readonly manifest: RunManifest;
  readonly catalog: Catalog;
  readonly holdoutViewports: readonly number[];
  readonly sweep?: { readonly from: number; readonly to: number; readonly step: number };
  readonly tests: readonly ExpectedTest[];
  readonly exchangePaths: readonly { id: string; path: string }[];
  readonly normalizer: { ignorePaths: string[]; sortArrays: string[] };
  readonly exceptions?: readonly ExceptionEntry[];
  readonly today: string;
  /** Лише для самоперевірки «без еталона»: знімки не робляться. */
  readonly skipCapture?: boolean;
}

export const fk = (k: string) => { const [s, st, vp] = k.split(':'); return `${s}__${st}__${vp}`; };


/** Каталог лише зі статичних станів (без дій): суцільний прохід по ширині знімає тільки їх. */
export const staticsOf = (c: Catalog): Catalog => ({ version: c.version, slices: c.slices.map((sl) => ({ ...sl, states: sl.states.filter((st) => st.actions.length === 0) })).filter((sl) => sl.states.length > 0) });

/** Порівняння двох знімків еталона (A/A) за структурою: розбіжність поза допуском означає нестабільний еталон. */
export async function aaStructureDiffs(dir: string, kind: 'visible' | 'holdout' | 'sweep', catalog: Catalog, viewports: readonly number[], sweepRoles?: readonly string[]): Promise<{ key: string; diff: string }[]> {
  const out: { key: string; diff: string }[] = [];
  const cat = kind === 'sweep' ? sweepScope(staticsOf(catalog), sweepRoles) : catalog;
  const aa = join(dir, 'aa');
  for (const k of expectedKeys(cat, viewports)) {
    const a = kind === 'sweep' ? join(dir, 'holdout', 'sweep', 'ref', fk(k)) : join(dir, kind, 'ref', fk(k)); const b = kind === 'sweep' ? join(aa, 'sweep', fk(k)) : join(aa, fk(k));
    const [sl, st] = k.split(':');
    const g = compareTracesPolicy(JSON.parse(await readFile(a + '.json', 'utf8')), JSON.parse(await readFile(b + '.json', 'utf8')), POLICY.structTolPx!, POLICY.structTolHeightPx!, volatileFor(catalog, sl!, st!));
    if (g.diffs.length > 0) out.push({ key: k, diff: String(g.diffs[0]) });
  }
  return out;
}

/**
 * Фаза A: контролер знімає еталон (лише читання) у Control. Еталон знімається двічі (control/aa): структурна розбіжність поза допуском зупиняє,
 * піксельна нестабільність лише виключає ключ із піксельних воріт.
 */
export async function buildControl(i: ControlInput): Promise<Control> {
  const m = validateManifest(i.manifest);
  if (!m.ok) throw new Error('manifest: ' + m.errors.join('; '));
  await mkdir(i.dir, { recursive: true });
  if (!i.skipCapture) {
    await capture({ baseUrl: i.refBaseUrl, catalog: i.catalog, viewports: i.manifest.visibleViewports, outDir: join(i.dir, 'visible', 'ref'), readOnly: true });
    await capture({ baseUrl: i.refBaseUrl, catalog: i.catalog, viewports: i.holdoutViewports, outDir: join(i.dir, 'holdout', 'ref'), readOnly: true });
    const statics = staticsOf(i.catalog);
    const sw = i.sweep ? sweepWidths(i.sweep) : [];
    if (sw.length > 0) await capture({ baseUrl: i.refBaseUrl, catalog: statics, viewports: sw, outDir: join(i.dir, 'holdout', 'sweep', 'ref'), readOnly: true });
    const aa = join(i.dir, 'aa');
    await capture({ baseUrl: i.refBaseUrl, catalog: i.catalog, viewports: [...i.manifest.visibleViewports, ...i.holdoutViewports], outDir: aa, readOnly: true });
    if (sw.length > 0) await capture({ baseUrl: i.refBaseUrl, catalog: statics, viewports: sw, outDir: join(aa, 'sweep'), readOnly: true });
    for (const [kind, vps] of [['visible', i.manifest.visibleViewports], ['holdout', i.holdoutViewports], ['sweep', sw]] as const) {
      const d = await aaStructureDiffs(i.dir, kind, i.catalog, vps);
      if (d.length > 0) throw new Error(`A/A структура розходиться для ${kind}:${d[0]!.key}: нестабільний еталон (${d[0]!.diff})`);
    }
  }
  const exchanges = [];
  for (const e of i.exchangePaths) {
    const r = await fetch(i.refBaseUrl + e.path); // лише GET
    exchanges.push({ id: e.id, path: e.path, status: r.status, body: await r.text() });
  }
  const ex = parseExceptions(i.exceptions ?? []);
  if (!ex.ok) throw new Error('exceptions: ' + ex.errors.join('; '));
  const w = (n: string, v: unknown) => writeFile(join(i.dir, n), JSON.stringify(v, null, 2));
  await w('manifest.json', i.manifest); await w('catalog.json', i.catalog); await w('thresholds.json', POLICY);
  await w('exceptions.json', ex.value); await w('holdout.json', { viewports: i.holdoutViewports });
  await w('sweep.json', i.sweep ?? null); await w('tests.json', i.tests); await w('exchanges.json', { exchanges, normalizer: i.normalizer });
  return { dir: i.dir, manifest: i.manifest, catalog: i.catalog, thresholds: POLICY, exceptions: ex.value, holdoutViewports: i.holdoutViewports, sweep: i.sweep, today: i.today };
}
