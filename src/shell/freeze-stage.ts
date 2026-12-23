import { access, copyFile, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { basename, join } from 'node:path';
import { capture as realCapture, type CaptureOptions } from '../adapters/browser.ts';
import { ChainedLog } from '../adapters/chain-log.ts';
import { hashTree } from '../adapters/fs-tree.ts';
import { catalogCompleteness, expectedKeys, sweepScope, sweepWidths, type Catalog } from '../core/catalog.ts';
import { validateManifest, type RunManifest } from '../core/manifest.ts';
import type { ExpectedTest } from '../core/ported-tests.ts';
import { POLICY, parseExceptions } from '../core/threshold.ts';
import { aaStructureDiffs, staticsOf } from './control.ts';
import { loginState, storageState, HTTP_MS, type Account } from './capture-stage.ts';
import { fileApprovals } from './driver.ts';
import { TEST_EXTRACTORS, type ExtractedTest } from './extractors/index.ts';
import { readProgress, writeProgress } from './progress.ts';
import type { RunProgress, SliceProgress } from '../core/run-progress.ts';

export interface Sweep { readonly from: number; readonly to: number; readonly step: number; readonly roles?: readonly string[] }
export interface FreezeInput {
  readonly runDir: string;
  readonly manifest: RunManifest;
  /** Закриті ширини; без значення береться дефолт, відмінний від видимих. */
  readonly holdout?: readonly number[];
  /** undefined = дефолтний прохід, null = без проходу. */
  readonly sweep?: Sweep | null;
  readonly refreeze?: boolean;
  readonly today?: string;
}
export interface FreezeDeps {
  capture?: (o: CaptureOptions) => Promise<string[]>;
  login?: (baseUrl: string, a: Account) => Promise<string[]>;
  fetchGet?: (url: string, headers: Record<string, string>) => Promise<{ status: number; text(): Promise<string> }>;
}
export type FreezeResult =
  | { status: 'frozen'; controlHash: string; counts: Readonly<Record<string, number>>; report: FreezeReport }
  | { status: 'waiting'; reason: string };

export interface FreezeReport {
  readonly frozenAt: string;
  /** Лише кількості: самі закриті ширини ніде, крім control/holdout.json і control/sweep.json, не записуються. */
  readonly counts: Readonly<Record<string, number>>;
  readonly catalogCoverage: { readonly measured: boolean; readonly covered?: number; readonly total?: number; readonly missing?: readonly string[]; readonly slicesWithoutInteractiveStates: readonly string[] };
  readonly tests: { readonly total: number; readonly skippedInSource: readonly string[]; readonly unsupportedFiles: readonly string[]; readonly extractors: Readonly<Record<string, number>> };
}

export const DEFAULT_HOLDOUT: readonly number[] = [500, 1100];
/** Частка ключів, нестабільних за структурою в еталоні, до якої freeze їх виключає з порівняння, а не зупиняється: живі сторінки. Понад це еталон непридатний. */
export const STRUCT_UNSTABLE_MAX = 0.05;
export const DEFAULT_SWEEP: Sweep = { from: 320, to: 1600, step: 40 };
const EXISTS = (f: string) => access(f).then(() => true, () => false);
const read = async <T>(f: string): Promise<T | null> => JSON.parse(await readFile(f, 'utf8').catch(() => 'null')) as T | null;

export function pickHoldout(visible: readonly number[], wanted?: readonly number[]): number[] {
  const out: number[] = [];
  for (const w of wanted ?? DEFAULT_HOLDOUT) { let x = w; while (visible.includes(x) || out.includes(x)) x += 7; out.push(x); }
  return out;
}

/** Закриті значення не мають потрапити у виводи: усі числа, що збігаються з ними, замінюються. */
export function redactor(closed: readonly number[]): (s: string) => string {
  const set = [...new Set(closed)].sort((a, b) => b - a);
  if (set.length === 0) return (s) => s;
  const re = new RegExp(`(?<![\\d.])(?:${set.join('|')})(?!\\d|\\.\\d)`, 'g');
  return (s) => s.replace(re, '<w>');
}

export interface ExchangePlanEntry { readonly id: string; readonly path: string; readonly role: string }
export interface ExchangePlan { readonly endpoints: readonly ExchangePlanEntry[]; readonly normalizer: { ignorePaths: string[]; sortArrays: string[] } }

/** Людина дає або масив `[{id,path,role}]`, або `{endpoints, normalizer}`. */
export function parseExchangePlan(raw: unknown, roles: readonly string[]): { ok: true; value: ExchangePlan } | { ok: false; errors: string[] } {
  const obj = Array.isArray(raw) ? { endpoints: raw } : (raw as { endpoints?: unknown; normalizer?: { ignorePaths?: unknown; sortArrays?: unknown } } | null) ?? {};
  const eps = obj.endpoints; const errors: string[] = [];
  if (!Array.isArray(eps) || eps.length === 0) return { ok: false, errors: ['endpoints: потрібен непорожній масив'] };
  const ids = new Set<string>();
  for (const e of eps as Partial<ExchangePlanEntry>[]) {
    if (typeof e.id !== 'string' || e.id === '') { errors.push('id'); continue; }
    if (ids.has(e.id)) errors.push(`${e.id}: дубль id`);
    ids.add(e.id);
    if (typeof e.path !== 'string' || !e.path.startsWith('/')) errors.push(`${e.id}: path має починатись з /`);
    else if (/[[\]]/.test(e.path)) errors.push(`${e.id}: path містить динамічний сегмент, потрібне конкретне значення`);
    if (typeof e.role !== 'string' || (e.role !== 'anon' && !roles.includes(e.role))) errors.push(`${e.id}: role має бути anon або роль з accounts.json`);
  }
  const n = (obj as { normalizer?: { ignorePaths?: unknown; sortArrays?: unknown } }).normalizer;
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { endpoints: eps as ExchangePlanEntry[], normalizer: { ignorePaths: strs(n?.ignorePaths), sortArrays: strs(n?.sortArrays) } } };
}

/** Чернетка плану з маршрутів оригіналу, що експортують GET: людина вибирає, що записувати, і з якою роллю. */
export async function draftExchangePlan(srcRoot: string): Promise<{ id: string; path: string; role: string; file: string }[]> {
  const out: { id: string; path: string; role: string; file: string }[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const d of await readdir(join(dir), { withFileTypes: true }).catch(() => [])) {
      if (d.name === 'node_modules') continue;
      if (d.isDirectory()) await walk(join(dir, d.name), rel === '' ? d.name : `${rel}/${d.name}`);
      else if (/^route\.(m?[jt]sx?)$/.test(d.name)) {
        const src = await readFile(join(dir, d.name), 'utf8');
        if (!/export\s+(?:async\s+)?function\s+GET\b|export\s+const\s+GET\b|export\s*\{[^}]*\bGET\b/.test(src)) continue;
        const path = '/' + rel.split('/').filter((s) => !/^\(.*\)$/.test(s)).join('/');
        out.push({ id: path.replace(/^\/api\/?/, 'api-').replace(/[^\w]+/g, '-').replace(/-+$/, '') || 'api', path, role: '', file: `${rel}/${d.name}` });
      }
    }
  };
  for (const base of ['app/api', 'src/app/api']) if (await EXISTS(join(srcRoot, base))) await walk(join(srcRoot, base), base);
  return out.map((e) => ({ ...e, path: e.path.replace(/^\/(src\/)?app/, '') })).sort((a, b) => a.path.localeCompare(b.path));
}

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string, rel: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const r = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) await walk(join(d, e.name), r); else out.push(r);
    }
  };
  await walk(dir, '');
  return out.sort();
}

/** Тести оригіналу з reference-src/<репо>/{tests,test,__tests__}; вибір витягувача за розширенням, решта тестових файлів лягає у звіт. */
export async function extractSourceTests(runDir: string, manifest: RunManifest): Promise<{ tests: ExtractedTest[]; unsupportedFiles: string[]; extractors: Record<string, number> }> {
  const tests: ExtractedTest[] = []; const unsupported: string[] = []; const per: Record<string, number> = {};
  for (const s of manifest.sources) {
    const root = join(runDir, 'reference-src', basename(s.path));
    for (const t of ['tests', 'test', '__tests__']) {
      const dir = join(root, t);
      for (const rel of await listFiles(dir)) {
        const ex = TEST_EXTRACTORS.find((x) => x.accepts(rel));
        if (ex === undefined) { if (/\.(test|spec)\./.test(rel) || /_test\.\w+$|Test\.\w+$/.test(rel)) unsupported.push(`${t}/${rel}`); continue; }
        const found = ex.extract(rel, await readFile(join(dir, rel), 'utf8'));
        per[ex.name] = (per[ex.name] ?? 0) + found.length;
        tests.push(...found);
      }
    }
  }
  const ids = new Set<string>();
  for (const t of tests) { if (ids.has(t.id)) throw new Error(`id тесту не унікальний: ${t.id}`); ids.add(t.id); }
  return { tests, unsupportedFiles: unsupported, extractors: per };
}

/** Роль зрізу = префікс id до крапки (так їх називає capture); без крапки зріз анонімний. */
const roleOf = (sliceId: string): string => (sliceId.includes('.') ? sliceId.split('.')[0]! : 'anon');

/**
 * Етап SPEC_FROZEN: з чернетки каталогу й живого оригіналу (лише читання) складає Control для воріт.
 * Починається тільки після підтвердження людини; закриті ширини не друкуються й не потрапляють у Store.
 */
export async function runFreezeStage(i: FreezeInput, deps: FreezeDeps = {}): Promise<FreezeResult> {
  const v = validateManifest(i.manifest);
  if (!v.ok) throw new Error('manifest: ' + v.errors.join('; '));
  const { runDir, manifest } = i;
  const control = join(runDir, 'control'); const store = join(runDir, 'store'); const priv = join(control, 'private');
  if (!(await fileApprovals(runDir)('CATALOG_REVIEW', undefined))) {
    throw new Error('ревʼю каталогу не підтверджено: потрібен control/approvals.json з полем catalogReview (WAIT_FOR_HUMAN не обходиться)');
  }
  const prev = await readProgress(store);
  if (!i.refreeze && prev !== null && ['SCAFFOLD', 'SLICES', 'INTEGRATION', 'HOLDOUT', 'RELEASE_REVIEW', 'DONE'].includes(prev.state)) {
    throw new Error(`Control уже заморожено (стан ${prev.state}): повторне заморожування змінило б еталон посеред прогону; --refreeze лише свідомо`);
  }
  const holdout = pickHoldout(manifest.visibleViewports, i.holdout);
  const sweep = i.sweep === null ? undefined : (i.sweep ?? DEFAULT_SWEEP);
  const sw = sweep ? sweepWidths(sweep) : [];
  const redact = redactor([...holdout, ...sw]);
  const startedAt = new Date().toISOString(); const t0 = Date.now();
  const tick = async (lastGate: string, status: SliceProgress['status'] = 'in-progress', state: RunProgress['state'] = 'CATALOG_REVIEW', waitingFor?: string): Promise<void> => {
    const others = (prev?.slices ?? []).filter((s) => !s.id.startsWith('freeze:'));
    await writeProgress(store, { runId: manifest.id, state, startedAt: prev?.startedAt ?? startedAt, updatedAt: new Date().toISOString(), ...(waitingFor ? { waitingFor: redact(waitingFor) } : {}),
      budget: { maxMs: manifest.budget.maxMs, usedMs: (prev?.budget.usedMs ?? 0) + (Date.now() - t0), maxAttempts: manifest.budget.maxAttempts, usedAttempts: prev?.budget.usedAttempts ?? 0 },
      slices: [...others, { id: 'freeze:stage', status, rounds: 1, lastGate: redact(lastGate).slice(0, 80) }] });
  };

  try {
    // 1. каталог
    const draft = await read<Catalog>(join(control, 'catalog-draft.json'));
    if (draft === null || !Array.isArray(draft.slices) || draft.slices.length === 0) throw new Error('control/catalog-draft.json відсутній або порожній');
    const sliceIds = new Set<string>();
    for (const s of draft.slices) {
      if (sliceIds.has(s.id)) throw new Error(`каталог: дубль зрізу ${s.id}`);
      sliceIds.add(s.id);
      if (typeof s.route !== 'string' || !Array.isArray(s.states) || s.states.length === 0) throw new Error(`каталог: зріз ${s.id} без route або станів`);
    }
    const catalogJson = JSON.stringify(draft, null, 2);
    const existing = await readFile(join(control, 'catalog.json'), 'utf8').catch(() => null);
    if (existing !== null && existing !== catalogJson && JSON.stringify(JSON.parse(existing)) !== JSON.stringify(draft)) {
      throw new Error('control/catalog.json вже є і відрізняється від чернетки: підтверджений каталог не перезаписується мовчки (прибери файл свідомо)');
    }
    const catalog: Catalog = draft;

    // 2. план обмінів: запис потребує людського рішення, тож без плану лише чернетка і зупинка
    const accounts = (await read<Account[]>(join(priv, 'accounts.json'))) ?? [];
    const planRaw = await read<unknown>(join(control, 'exchanges-plan.json'));
    if (planRaw === null) {
      const eps: { id: string; path: string; role: string; file: string }[] = [];
      for (const s of manifest.sources) eps.push(...(await draftExchangePlan(join(runDir, 'reference-src', basename(s.path)))));
      await writeFile(join(control, 'exchanges-plan.draft.json'), JSON.stringify({
        note: 'Чернетка: GET-маршрути оригіналу. Видали зайві, заповни role (anon або роль з accounts.json), замін динамічні сегменти [x] на конкретні значення, за потреби заповни normalizer; збережи як control/exchanges-plan.json.',
        endpoints: eps, normalizer: { ignorePaths: [], sortArrays: [] },
      }, null, 2));
      const reason = `потрібне рішення людини: план обмінів. Чернетка control/exchanges-plan.draft.json (${eps.length} GET-маршрутів); підтвердження = control/exchanges-plan.json`;
      await tick(reason, 'blocked', 'CATALOG_REVIEW', reason);
      return { status: 'waiting', reason };
    }
    const plan = parseExchangePlan(planRaw, accounts.map((a) => a.role));
    if (!plan.ok) throw new Error('exchanges-plan.json: ' + plan.errors.join('; '));

    // 3. тести оригіналу (G3)
    const src = await extractSourceTests(runDir, manifest);
    const tests: (ExpectedTest & { skipped?: boolean })[] = src.tests.map((t) => ({ id: t.id, assertions: t.assertions, ...(t.skipped ? { skipped: true } : {}) }));
    await tick(`тести: ${tests.length}`);

    // 4. знімки еталона: бракуючі видимі, закриті й суцільний прохід, кожен двічі
    const cap = deps.capture ?? realCapture;
    const login = deps.login ?? loginState;
    const capturePlan = await read<{ loadingSelector?: string }>(join(runDir, 'capture-plan.json'));
    const baseUrl = manifest.reference.baseUrl;
    const stateFile = new Map<string, string>();
    const jars = new Map<string, string[]>();
    const ensureLogin = async (role: string): Promise<void> => {
      if (role === 'anon' || jars.has(role)) return;
      const a = accounts.find((x) => x.role === role);
      if (a === undefined) throw new Error(`роль ${role}: немає облікових даних у control/private/accounts.json`);
      const jar = await login(baseUrl, a);
      jars.set(role, jar);
      const f = join(priv, `state-${role}.json`); await writeFile(f, storageState(baseUrl, jar)); stateFile.set(role, f);
    };
    const statics = sweepScope(staticsOf(catalog), sweep?.roles);
    const aa = join(control, 'aa');
    const kinds = [
      { kind: 'visible' as const, cat: catalog, vps: manifest.visibleViewports, ref: join(control, 'visible', 'ref'), aa },
      { kind: 'holdout' as const, cat: catalog, vps: holdout, ref: join(control, 'holdout', 'ref'), aa },
      { kind: 'sweep' as const, cat: statics, vps: sw, ref: join(control, 'holdout', 'sweep', 'ref'), aa: join(aa, 'sweep') },
    ];
    let shots = 0;
    for (const k of kinds) {
      if (k.vps.length === 0) continue;
      let done = 0; const total = k.cat.slices.length;
      for (const s of k.cat.slices) {
        for (const st of s.states) {
          const need: number[] = [];
          for (const vp of expectedKeys({ version: 1, slices: [{ ...s, states: [st] }] }, k.vps).map((x) => Number(x.split(':')[2]))) {
            const f = `${s.id}__${st.id}__${vp}`;
            for (const dir of [k.ref, k.aa]) for (const ext of ['.png', '.json']) if (!(await EXISTS(join(dir, f + ext))) && !need.includes(vp)) need.push(vp);
          }
          if (need.length === 0) continue;
          await ensureLogin(roleOf(s.id));
          const sub: Catalog = { version: catalog.version, slices: [{ ...s, states: [st] }] };
          for (const outDir of [k.ref, k.aa]) {
            await mkdir(outDir, { recursive: true });
            await shootWithDeadline(cap, { baseUrl, catalog: sub, viewports: need, outDir, readOnly: true, gotoTimeoutMs: 120_000, loadingSelector: capturePlan?.loadingSelector, storageStateFor: () => stateFile.get(roleOf(s.id)) }, 60_000 + 20_000 * need.length, outDir);
          }
          shots += need.length;
        }
        done++;
        await tick(`еталон ${k.kind}: ${done}/${total} зрізів`);
      }
    }
    const unstable: { kind: string; key: string; label: string }[] = []; let totalKeys = 0;
    for (const k of kinds) {
      if (k.vps.length === 0) continue;
      totalKeys += expectedKeys(k.cat, k.vps).length;
      for (const d of await aaStructureDiffs(control, k.kind, catalog, k.vps, sweep?.roles)) unstable.push({ kind: k.kind, key: d.key, label: k.kind === 'visible' ? `${k.kind}:${d.key}: ${d.diff}` : `${k.kind}:${d.key.split(':').slice(0, 2).join(':')}` });
    }
    const share = totalKeys === 0 ? 0 : unstable.length / totalKeys;
    if (share > STRUCT_UNSTABLE_MAX) throw new Error(`A/A структура розходиться, еталон нестабільний (${unstable.length} з ${totalKeys}, понад ${STRUCT_UNSTABLE_MAX * 100}%): ${unstable.slice(0, 5).map((u) => u.label).join('; ')}`);
    const structUnstable = { count: unstable.length, total: totalKeys, routes: [...new Set(unstable.map((u) => u.key.split(':')[0]!))].sort() };

    // 5. обміни API: лише GET
    const get = deps.fetchGet ?? ((url, headers) => fetch(url, { headers, signal: AbortSignal.timeout(HTTP_MS) }));
    const exchanges: { id: string; path: string; role: string; status: number; body: string }[] = [];
    for (const e of plan.value.endpoints) {
      await ensureLogin(e.role);
      const jar = jars.get(e.role);
      const r = await get(baseUrl + e.path, jar ? { cookie: jar.join('; ') } : {});
      exchanges.push({ id: e.id, path: e.path, role: e.role, status: r.status, body: await r.text() });
    }
    await tick(`обміни: ${exchanges.length}`);

    // 6. файли Control
    const ex = parseExceptions((await read<unknown[]>(join(control, 'exceptions.json'))) ?? []);
    if (!ex.ok) throw new Error('exceptions: ' + ex.errors.join('; '));
    const w = (n: string, val: unknown) => writeFile(join(control, n), JSON.stringify(val, null, 2));
    await w('manifest.json', manifest); await writeFile(join(control, 'catalog.json'), catalogJson); await w('thresholds.json', POLICY);
    await w('exceptions.json', ex.value); await w('holdout.json', { viewports: holdout });
    await w('sweep.json', sweep ?? null); await w('tests.json', tests); await w('exchanges.json', { exchanges, normalizer: plan.value.normalizer });

    // 7. повнота каталогу
    const discovered = await read<string[]>(join(control, 'discovered-interactive.json'));
    const noInteractive = catalog.slices.filter((s) => s.states.every((st) => st.actions.length === 0)).map((s) => s.id);
    const cov = Array.isArray(discovered) ? catalogCompleteness(discovered, catalog) : null;
    const counts = { slices: catalog.slices.length, visibleKeys: expectedKeys(catalog, manifest.visibleViewports).length, holdoutWidths: holdout.length, sweepWidths: sw.length, shotsTaken: shots, tests: tests.length, exchanges: exchanges.length };
    const report: FreezeReport = {
      frozenAt: new Date().toISOString(), counts,
      catalogCoverage: cov ? { measured: true, covered: cov.covered, total: cov.total, missing: cov.missing, slicesWithoutInteractiveStates: noInteractive } : { measured: false, slicesWithoutInteractiveStates: noInteractive },
      tests: { total: tests.length, skippedInSource: tests.filter((t) => t.skipped).map((t) => t.id), unsupportedFiles: src.unsupportedFiles, extractors: src.extractors },
    };
    await writeFile(join(control, 'unstable-structure.json'), JSON.stringify({ keys: unstable.map((u) => `${u.kind}:${u.key}`) }, null, 2));
    await writeFile(join(control, 'freeze-report.json'), JSON.stringify({ ...report, structUnstable }, null, 2));

    const controlHash = await hashTree(control);
    await new ChainedLog(join(store, 'events.jsonl')).append({ runId: manifest.id, type: 'spec.frozen', data: { controlHash, counts } });
    await tick(`Control заморожено ${controlHash.slice(0, 12)}`, 'ACCEPTED', 'SPEC_FROZEN');
    return { status: 'frozen', controlHash, counts, report };
  } catch (e) {
    throw new Error(redact((e as Error).message));
  }
}

/** Chrome іноді зависає мовчки: знімок має дедлайн, зависання не лишається без сліду. Файли з тимчасової теки переносяться лише якщо їх ще немає (наявний еталон не переписується). */
async function shootWithDeadline(cap: (o: CaptureOptions) => Promise<string[]>, opts: CaptureOptions, ms: number, finalDir: string): Promise<void> {
  const o = { ...opts, outDir: await mkdtemp(join(tmpdir(), 'rf-freeze-')) };
  let timer: NodeJS.Timeout | undefined; let hung = false;
  const deadline = new Promise<void>((res) => { timer = setTimeout(() => { hung = true; execFile('pkill', ['-KILL', '-P', String(process.pid)], () => undefined); res(); }, ms); });
  try { await Promise.race([cap(o), deadline]); } finally { clearTimeout(timer); }
  if (hung) throw new Error(`TIMEOUT ${Math.round(ms / 1000)} с: браузер завис, знімок скасовано`);
  for (const f of await readdir(o.outDir).catch(() => [])) {
    if (f.startsWith('_')) continue;
    if (!(await EXISTS(join(finalDir, f)))) await copyFile(join(o.outDir, f), join(finalDir, f));
  }
}
