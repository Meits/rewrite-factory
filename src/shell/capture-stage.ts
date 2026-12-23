import { access, mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import type { RunManifest } from '../core/manifest.ts';
import type { Catalog, CatalogSlice } from '../core/catalog.ts';
import type { RunProgress, SliceProgress } from '../core/run-progress.ts';
import { compareTraces } from '../core/skeleton.ts';
import { capture } from '../adapters/browser.ts';
import { diffPngs } from '../adapters/png-diff.ts';
import { readProgress, writeProgress } from './progress.ts';

import { loginState, storageState, type Account } from '../adapters/login.ts';
export { loginState, storageState, type Account };
interface PlanRoute { readonly id: string; readonly path: string; readonly anon?: boolean }

export interface CaptureStageInput {
  readonly runDir: string; readonly manifest: RunManifest;
  readonly roles?: readonly string[]; readonly routeIds?: readonly string[]; readonly viewports?: readonly number[]; readonly force?: boolean;
}
export interface CaptureReport {
  readonly startedAt: string; readonly finishedAt: string; readonly viewports: readonly number[];
  readonly probe: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly slices: number; readonly keys: number;
  readonly unstable: readonly { key: string; diffPixels: number; traceDiffs: number }[];
  readonly failed: readonly { key: string; message: string }[];
  readonly blockedRequests: readonly { key: string; method: string; url: string }[];
  readonly perSliceMs: Readonly<Record<string, number>>;
}

export const HTTP_MS = 120_000;
/** Нормальний зріз (3 ширини) знімається ~5 с; Chrome іноді зависає мовчки з 0% CPU, тож зріз має жорсткий дедлайн (verification.md п.8). */
const SLICE_DEADLINE_MS = 120_000;
const exists = (f: string) => access(f).then(() => true, () => false);


/** Етап CAPTURING: вхід під кожною роллю, розвідка доступних сторінок, знімок еталона двічі (A/A). Нестабільне не ховається, а потрапляє у звіт. */
/** Частковий запуск (одна роль чи маршрут) не затирає решту чернетки: нові зрізи заміщують старі за id. */
export function mergeDraftSlices(previous: readonly CatalogSlice[], fresh: readonly CatalogSlice[]): CatalogSlice[] {
  const ids = new Set(fresh.map((s) => s.id));
  return [...previous.filter((s) => !ids.has(s.id)), ...fresh];
}

export async function runCaptureStage(i: CaptureStageInput): Promise<CaptureReport> {
  const baseUrl = i.manifest.reference.baseUrl;
  const viewports = i.viewports ?? i.manifest.visibleViewports;
  const control = join(i.runDir, 'control'); const priv = join(control, 'private'); const store = join(i.runDir, 'store');
  const accounts = (JSON.parse(await readFile(join(priv, 'accounts.json'), 'utf8')) as Account[]).filter((a) => i.roles === undefined || i.roles.includes(a.role));
  const plan = JSON.parse(await readFile(join(i.runDir, 'capture-plan.json'), 'utf8')) as { routes: PlanRoute[]; loadingSelector?: string };
  const routes = plan.routes.filter((r) => i.routeIds === undefined || i.routeIds.includes(r.id));
  const startedAt = new Date().toISOString(); const t0 = Date.now();
  const prev = await readProgress(store);
  const rows: SliceProgress[] = [];
  const tick = async (state: RunProgress['state'], waitingFor?: string): Promise<void> => {
    await writeProgress(store, { runId: i.manifest.id, state, startedAt: prev?.startedAt ?? startedAt, updatedAt: new Date().toISOString(), ...(waitingFor ? { waitingFor } : {}),
      budget: { maxMs: i.manifest.budget.maxMs, usedMs: (prev?.budget.usedMs ?? 0) + (Date.now() - t0), maxAttempts: i.manifest.budget.maxAttempts, usedAttempts: prev?.budget.usedAttempts ?? 0 }, slices: rows });
  };
  await tick('CAPTURING');

  // 1. вхід і розвідка: які сторінки реально віддаються цій ролі
  const probe: Record<string, Record<string, number>> = {};
  const slices: (CatalogSlice & { role: string })[] = []; const stateFile = new Map<string, string>();
  const targets: { role: string; jar?: string[] }[] = [{ role: 'anon' }];
  for (const a of accounts) {
    try { const jar = await loginState(baseUrl, a); const f = join(priv, `state-${a.role}.json`); await writeFile(f, storageState(baseUrl, jar)); stateFile.set(a.role, f); targets.push({ role: a.role, jar }); }
    catch (e) { probe[a.role] = { LOGIN_FAILED: 1 }; rows.push({ id: `capture:${a.role}`, status: 'blocked', rounds: 1, lastGate: String((e as Error).message).slice(0, 80) }); }
  }
  for (const t of targets) {
    probe[t.role] ??= {};
    for (const r of routes) {
      if ((t.role === 'anon') !== (r.anon === true)) continue;
      const res = await fetch(baseUrl + r.path, { redirect: 'manual', headers: t.jar ? { cookie: t.jar.join('; ') } : {}, signal: AbortSignal.timeout(HTTP_MS) }).catch(() => null);
      const st = res?.status ?? 0; probe[t.role]![r.path] = st;
      if (st === 200) slices.push({ id: `${t.role}.${r.id}`, route: r.path, states: [{ id: 'load', actions: [] }], role: t.role });
    }
    await tick('CAPTURING');
  }

  // 2. знімок двічі на кожен зріз
  const ref = join(control, 'visible', 'ref'); const aa = join(control, 'aa');
  await mkdir(ref, { recursive: true }); await mkdir(aa, { recursive: true });
  const unstable: CaptureReport['unstable'][number][] = []; const failed: CaptureReport['failed'][number][] = []; const blocked: CaptureReport['blockedRequests'][number][] = [];
  const perSliceMs: Record<string, number> = {}; let keys = 0;
  for (const role of new Set(slices.map((s) => s.role))) rows.push({ id: `capture:${role}`, status: 'in-progress', rounds: 1, lastGate: '0 зрізів' });
  const row = (role: string) => rows.findIndex((r) => r.id === `capture:${role}`);
  for (const s of slices) {
    const t1 = Date.now(); const cat: Catalog = { version: 1, slices: [s] };
    const allThere = async (dir: string) => { for (const vp of viewports) for (const ext of ['.png', '.json']) if (!(await exists(join(dir, `${s.id}__load__${vp}${ext}`)))) return false; return true; };
    const resumed = i.force !== true && (await allThere(ref)) && (await allThere(aa));
    const common = { baseUrl, catalog: cat, viewports, readOnly: true, tolerateFailures: true, gotoTimeoutMs: 120_000, loadingSelector: plan.loadingSelector, storageStateFor: () => stateFile.get(s.role) } as const;
    let hung = false;
    const shoot = async (outDir: string): Promise<string[]> => {
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<string[]>((res) => { timer = setTimeout(() => { hung = true; execFile('pkill', ['-KILL', '-P', String(process.pid)], () => undefined); res([]); }, SLICE_DEADLINE_MS); });
      const work = capture({ ...common, outDir }).catch(() => [] as string[]);
      const r = await Promise.race([work, deadline]); clearTimeout(timer); return r;
    };
    const all = viewports.map((vp) => `${s.id}:load:${vp}`);
    const a = resumed ? all : await shoot(ref); const b = resumed ? all : (hung ? [] : await shoot(aa));
    for (const vp of viewports) {
      const key = `${s.id}:load:${vp}`; const f = `${s.id}__load__${vp}`;
      const okFiles = (await exists(join(ref, f + '.png'))) && (await exists(join(aa, f + '.png')));
      const err = okFiles ? null : (await readFile(join(ref, f + '.error.json'), 'utf8').catch(() => null) ?? await readFile(join(aa, f + '.error.json'), 'utf8').catch(() => null));
      if (err !== null) { failed.push({ key, message: String(JSON.parse(err).message) }); continue; }
      if (!a.includes(key) || !b.includes(key)) { failed.push({ key, message: hung ? `TIMEOUT ${SLICE_DEADLINE_MS} мс: браузер завис, зріз скасовано` : 'знімок не створено' }); continue; }
      const d = await diffPngs(key, join(ref, f + '.png'), join(aa, f + '.png'), 0);
      const g = compareTraces(JSON.parse(await readFile(join(ref, f + '.json'), 'utf8')), JSON.parse(await readFile(join(aa, f + '.json'), 'utf8')), 0, 0);
      if (d.diffPixels !== 0 || d.sizeMismatch || g.length > 0) unstable.push({ key, diffPixels: d.diffPixels, traceDiffs: g.length });
      keys++;
    }
    for (const x of JSON.parse(await readFile(join(ref, '_blocked-requests.json'), 'utf8').catch(() => '[]'))) blocked.push(x);
    perSliceMs[s.id] = Date.now() - t1;
    const idx = row(s.role); const n = slices.filter((x) => x.role === s.role).length; const done = slices.filter((x) => x.role === s.role && perSliceMs[x.id] !== undefined).length;
    rows[idx] = { ...rows[idx]!, lastGate: `${done}/${n} зрізів`, status: done === n ? 'ACCEPTED' : 'in-progress' };
    await tick('CAPTURING');
  }

  const unstableKeys = new Set(unstable.map((u) => u.key)); const failedKeys = new Set(failed.map((f) => f.key));
  const fresh = slices.map(({ role: _r, ...s }) => s);
  const previous = (await readFile(join(control, 'catalog-draft.json'), 'utf8').then((t) => JSON.parse(t) as Catalog, () => null))?.slices ?? [];
  const draft: Catalog = { version: 1, slices: mergeDraftSlices(previous, fresh) };
  await writeFile(join(control, 'catalog-draft.json'), JSON.stringify(draft, null, 2));
  const report: CaptureReport = { startedAt, finishedAt: new Date().toISOString(), viewports, probe, slices: slices.length, keys, unstable, failed, blockedRequests: blocked, perSliceMs };
  const partial = i.roles !== undefined || i.routeIds !== undefined || i.viewports !== undefined;
  await writeFile(join(control, partial ? 'capture-report.partial.json' : 'capture-report.json'), JSON.stringify({ ...report, unstableKeys: [...unstableKeys].length, failedKeys: [...failedKeys].length }, null, 2));
  await tick('CATALOG_REVIEW', 'ревʼю каталогу: чернетка control/catalog-draft.json і звіт control/capture-report.json');
  void readdir;
  return report;
}
