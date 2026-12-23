import { execFile } from 'node:child_process';
import { access, copyFile, mkdtemp, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashTree } from '../adapters/fs-tree.ts';
import { ChainedLog, verifyChain } from '../adapters/chain-log.ts';
import { GitWorkspacePort } from '../adapters/git-workspace.ts';
import { sha256Hex } from '../core/hash.ts';
import { validateManifest, type RunManifest } from '../core/manifest.ts';
import { pulseAt, type RunProgress } from '../core/run-progress.ts';
import { newSlice } from '../core/slice-machine.ts';
import { skipDirsOf } from '../gates/context.ts';
import { LARAVEL_ANGULAR } from '../profiles/laravel-angular.ts';
import { checkApproval, loadControlV2, type CatalogV2Approval } from './control-v2.ts';
import { STATE_FILE_V2 } from './driver-v2.ts';
import { readProgress } from './progress.ts';

export type StepStatus = 'OK' | 'SKIP' | 'FAIL';
export interface StepResult { readonly id: string; readonly status: StepStatus; readonly detail: string }

export const HUMAN = 'user (chat)';
export const BASE_TAG = 'v1-base';
/** Класи тестів, які людина вивела з вимоги G3 (рядки лишаються в tests-excluded.json з причиною). */
export const D4_EXCLUDED_CLASSES: readonly string[] = ['source-text', 'agent'];
export const D8_MAX_STATES = 4;
export const D8_PRIORITY: readonly string[] = ['tab', 'filter', 'open'];
export const DEFAULT_STALE_MS = 300_000;
export const DEFAULT_BONUS_MS = 5 * 3_600_000;

export interface CutoverOpts {
  readonly runDir: string;
  /** Затверджена тека control-v2; після перемикання стає `control`. */
  readonly controlV2Dir: string;
  readonly now?: () => number;
  readonly staleMs?: number;
  readonly bonusMs?: number;
  readonly listProcesses?: () => Promise<readonly string[]>;
  readonly expect?: { readonly keys?: number; readonly routes?: number; readonly denied?: number };
  /** Корінь фабрики v1 (містить runs/) і дерево v2. Без пари перейменування дерева не планується. */
  readonly factory?: { readonly v1Dir: string; readonly v2Dir: string };
}

// ---------- чисті функції ----------

/** Робочий процес драйвера або наглядача (не переглядач і не selfcheck). */
export const isDriverProcess = (cmdline: string): boolean => /(^|[\s/])cli\.ts\s+(drive2?|run)(\s|$)/.test(cmdline);

export interface Staleness { readonly stale: boolean; readonly ageMs: number; readonly note: string }
/** Пульс старший за staleMs = драйвер не працює, навіть якщо останній запис стану не STOPPED (зупинений без запису). */
export function staleness(p: Pick<RunProgress, 'state' | 'updatedAt' | 'lastWorkAt'>, now: number, staleMs: number): Staleness {
  const ageMs = now - pulseAt(p);
  const clean = p.state === 'STOPPED' || p.state === 'DONE';
  return { stale: ageMs > staleMs, ageMs, note: clean ? `state=${p.state}` : `state=${p.state} (зупинено без запису STOPPED)` };
}

/** D5: стеля v2 = залишок бюджету v1 + бонус. `carryInMs` — скільки «використаного» записати в прогрес нового epoch, щоб maxMs − usedMs дорівнювало стелі. */
export function budgetPlan(maxMs: number, usedMs: number, bonusMs: number): { remainingMs: number; overrideMaxMs: number; carryInMs: number } {
  const remainingMs = Math.max(0, maxMs - usedMs);
  const overrideMaxMs = remainingMs + bonusMs;
  return { remainingMs, overrideMaxMs, carryInMs: Math.min(maxMs, Math.max(0, maxMs - overrideMaxMs)) };
}

export interface TestRow { readonly id: string; readonly [k: string]: unknown }
export interface ClassifiedTest { readonly id: string; readonly file: string; readonly class: string }
/** D4: у вимозі G3 лишаються всі тести, крім виключених класів. Тест без класифікації = помилка, а не тихий пропуск. */
export function splitTests(tests: readonly TestRow[], classified: readonly ClassifiedTest[], excludedClasses: readonly string[] = D4_EXCLUDED_CLASSES):
  { kept: TestRow[]; excluded: { id: string; file: string; class: string; reason: string }[]; unclassified: string[] } {
  const byId = new Map(classified.map((c) => [c.id, c]));
  const kept: TestRow[] = []; const excluded: { id: string; file: string; class: string; reason: string }[] = []; const unclassified: string[] = [];
  for (const t of tests) {
    const c = byId.get(t.id);
    if (c === undefined) { unclassified.push(t.id); continue; }
    if (excludedClasses.includes(c.class)) excluded.push({ id: c.id, file: c.file, class: c.class, reason: `клас ${c.class} виключено з вимоги G3 рішенням людини (чат)` });
    else kept.push(t);
  }
  return { kept, excluded, unclassified };
}

export interface StateRow { readonly id: string; readonly actions: readonly unknown[] }
export interface StatesDraft { readonly [routeId: string]: { readonly route: string; readonly primaryRole: string; readonly states: readonly StateRow[] } }
const rankOf = (id: string): number => { const i = D8_PRIORITY.indexOf(id.split('-')[0] ?? ''); return i < 0 ? D8_PRIORITY.length : i; };
/** D8: не більше `max` станів з діями на маршрут; пріоритет tab, filter, open, далі інші, всередині класу порядок чернетки. */
export function limitStates(draft: StatesDraft, max: number = D8_MAX_STATES): { states: StatesDraft; total: number; kept: number; perRoute: Record<string, { from: number; to: number }> } {
  const out: Record<string, StatesDraft[string]> = {}; const perRoute: Record<string, { from: number; to: number }> = {};
  let total = 0; let kept = 0;
  for (const [id, r] of Object.entries(draft)) {
    const picked = r.states.map((s, i) => ({ s, i })).sort((a, b) => rankOf(a.s.id) - rankOf(b.s.id) || a.i - b.i).slice(0, max).sort((a, b) => a.i - b.i).map((x) => x.s);
    out[id] = { ...r, states: picked }; perRoute[id] = { from: r.states.length, to: picked.length };
    total += r.states.length; kept += picked.length;
  }
  return { states: out, total, kept, perRoute };
}

// ---------- ввід-вивід ----------

const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false);
const readJson = async <T>(p: string): Promise<T> => JSON.parse(await readFile(p, 'utf8')) as T;
const writeJson = (p: string, v: unknown): Promise<void> => writeFile(p, JSON.stringify(v, null, 2) + '\n');

function run(cmd: string, args: readonly string[], cwd?: string): Promise<{ code: number; out: string }> {
  return new Promise((res) => {
    execFile(cmd, [...args], { ...(cwd === undefined ? {} : { cwd }), maxBuffer: 64 * 1024 * 1024 }, (e, stdout, stderr) => {
      const code = e === null ? 0 : typeof (e as { code?: unknown }).code === 'number' ? (e as { code: number }).code : 1;
      res({ code, out: stdout + stderr });
    });
  });
}

/** APFS-клон: копія не займає місця, доки не змінена, і не торкається оригіналу. */
export async function cloneTree(src: string, dst: string): Promise<void> {
  if (await exists(dst)) throw new Error(`${dst} вже існує`);
  const r = await run('cp', ['-c', '-R', src, dst]);
  if (r.code !== 0) throw new Error(`cp -c -R ${src}: ${r.out.trim().slice(-200)}`);
}

async function defaultProcesses(): Promise<string[]> {
  const r = await run('ps', ['-axo', 'pid=,command=']);
  return r.out.split('\n').filter((l) => l.trim() !== '' && !l.trim().startsWith(`${process.pid} `));
}

async function lastEventHash(path: string): Promise<string> {
  const lines = (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean);
  return /"hash":"([0-9a-f]{64})"\}$/.exec(lines.at(-1) ?? '')?.[1] ?? 'GENESIS';
}

/** Остання подія перемикання: epoch (перемкнено) або epoch_rollback (повернуто на v1). */
async function lastEpochEvent(path: string): Promise<'epoch' | 'epoch_rollback' | null> {
  const lines = (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = /"type":"(epoch|epoch_rollback)"/.exec(lines[i]!)?.[1];
    if (t !== undefined) return t as 'epoch' | 'epoch_rollback';
  }
  return null;
}

interface Paths { run: string; store: string; control: string; control1: string; snapshot: string; target: string; events: string; v2: string }
const pathsOf = (runDir: string, v2: string): Paths => ({
  run: runDir, store: join(runDir, 'store'), control: join(runDir, 'control'), control1: join(runDir, 'control.v1'), snapshot: `${runDir}.v1-snapshot`,
  target: join(runDir, 'target'), events: join(runDir, 'store', 'events.jsonl'), v2,
});

// ---------- кроки ----------

type Step = (p: Paths) => Promise<{ status: StepStatus; detail: string }>;
const ok = (detail: string) => ({ status: 'OK' as const, detail });
const skip = (detail: string) => ({ status: 'SKIP' as const, detail });
const fail = (detail: string) => ({ status: 'FAIL' as const, detail });

export function buildSteps(o: CutoverOpts, manifest: RunManifest, hashes: { v1?: string; v1Last?: string }): { id: string; run: Step }[] {
  const now = o.now ?? Date.now;
  const staleMs = o.staleMs ?? DEFAULT_STALE_MS;
  const bonusMs = o.bonusMs ?? DEFAULT_BONUS_MS;
  const iso = (): string => new Date(now()).toISOString();
  const cutOver = (p: Paths): Promise<boolean> => exists(p.control1);

  return [
    { id: 'v1.stopped', run: async (p) => {
      if (await cutOver(p)) return skip('control.v1 вже існує: перемикання виконано');
      const pr = await readProgress(p.store);
      if (pr === null) return fail('store/run-progress.json відсутній або не читається');
      const s = staleness(pr, now(), staleMs);
      return s.stale ? ok(`пульс ${Math.round(s.ageMs / 60_000)} хв тому > ${staleMs / 1000} с; ${s.note}`) : fail(`v1 живий: пульс ${Math.round(s.ageMs / 1000)} с тому (< ${staleMs / 1000} с); покладіть STOP і дочекайтесь зупинки`);
    } },
    { id: 'v1.no-driver-process', run: async (p) => {
      if (await cutOver(p)) return skip('перемикання виконано');
      const hits = (await (o.listProcesses ?? defaultProcesses)()).filter(isDriverProcess);
      return hits.length === 0 ? ok('процесів cli.ts drive/drive2/run немає') : fail(`ще працює: ${hits.map((h) => h.trim().slice(0, 120)).join(' | ')}`);
    } },
    { id: 'inputs.catalog-v2', run: async (p) => {
      if (await cutOver(p)) return skip('перемикання виконано');
      const cv = await loadControlV2(p.v2);
      const rep = await readJson<{ v1Keys: number; v2Keys: number; missing: unknown[]; extra: unknown[]; routeUnits: number; contextUnits: number; deniedCells: number }>(join(p.v2, 'migration-report.json'));
      const routes = cv.catalog.units.filter((u) => u.kind === 'route').length;
      const bad: string[] = [];
      if (rep.v1Keys !== rep.v2Keys || rep.missing.length > 0 || rep.extra.length > 0) bad.push(`ключі: v1=${rep.v1Keys} v2=${rep.v2Keys} missing=${rep.missing.length} extra=${rep.extra.length}`);
      if (rep.routeUnits !== routes) bad.push(`маршрутів у звіті ${rep.routeUnits}, у каталозі ${routes}`);
      const e = o.expect ?? {};
      if (e.keys !== undefined && rep.v2Keys !== e.keys) bad.push(`очікувалось ключів ${e.keys}, є ${rep.v2Keys}`);
      if (e.routes !== undefined && routes !== e.routes) bad.push(`очікувалось маршрутів ${e.routes}, є ${routes}`);
      if (e.denied !== undefined && rep.deniedCells !== e.denied) bad.push(`очікувалось denied ${e.denied}, є ${rep.deniedCells}`);
      return bad.length > 0 ? fail(bad.join('; ')) : ok(`ключів ${rep.v2Keys}, маршрутів ${routes}, контекстів ${rep.contextUnits}, denied ${rep.deniedCells}, одиниць ${cv.catalog.units.length}`);
    } },
    { id: 'chain.verify-before', run: async (p) => {
      const c = await verifyChain(p.events);
      if (!c.ok) return fail(`ланцюжок порушено на рядку ${c.brokenAt}: ${c.reason}`);
      hashes.v1Last = await lastEventHash(p.events);
      return ok(`PASS, подій ${c.events}, останній hash ${hashes.v1Last.slice(0, 12)}`);
    } },
    { id: 'snapshot.v1', run: async (p) => {
      if (await exists(p.snapshot)) return skip(`${basename(p.snapshot)} вже існує`);
      await cloneTree(p.run, p.snapshot);
      return ok(`cp -c -R → ${basename(p.snapshot)}`);
    } },
    { id: 'control.assemble', run: async (p) => {
      if (await cutOver(p)) return skip('control.v1 вже існує');
      const parts: string[] = [];
      // Затверджені імена без .draft: людина «ок» на чернетки D1/D2 дослівно, тож байти ті самі.
      for (const [from, to] of [['mapping.draft.json', 'mapping.json'], ['contexts.draft.json', 'contexts.json']] as const) {
        if (!(await exists(join(p.v2, to)))) await copyFile(join(p.v2, from), join(p.v2, to));
      }
      const tests = await readJson<TestRow[]>(join(p.control, 'tests.json'));
      const classified = await readJson<ClassifiedTest[]>(join(p.v2, 'tests-classified.json'));
      const sp = splitTests(tests, classified);
      if (sp.unclassified.length > 0) return fail(`тести control/tests.json без класу в tests-classified.json: ${sp.unclassified.length} (${sp.unclassified.slice(0, 3).join(', ')})`);
      await writeJson(join(p.v2, 'tests.json'), sp.kept); await writeJson(join(p.v2, 'tests-excluded.json'), sp.excluded);
      parts.push(`tests ${tests.length} → G3 ${sp.kept.length}, excluded ${sp.excluded.length}`);

      const st = limitStates(await readJson<StatesDraft>(join(p.v2, 'states-draft.json')));
      await writeJson(join(p.v2, 'states.json'), st.states);
      await writeJson(join(p.v2, 'states-report.json'), { maxPerRoute: D8_MAX_STATES, priority: D8_PRIORITY, total: st.total, kept: st.kept, perRoute: st.perRoute });
      parts.push(`станів з діями ${st.total} → ${st.kept} (≤${D8_MAX_STATES}/маршрут)`);

      const carried: string[] = [];
      for (const name of await readdir(p.control)) {
        if (name === 'approvals.json' || await exists(join(p.v2, name))) continue;
        await cloneTree(join(p.control, name), join(p.v2, name)); carried.push(name);
      }
      parts.push(`з v1 перенесено ${carried.length} елементів`);

      const pr = await readProgress(p.store);
      if (pr === null) return fail('store/run-progress.json не читається');
      const approvalsPath = join(p.control, 'approvals.json');
      const ap = await readJson<Record<string, unknown>>(approvalsPath);
      const cv = await loadControlV2(p.v2);
      const sha = cv.sha;
      const at = iso();
      // Лише нові поля: catalogReview, thresholdAmendment і release v1 лишаються як є.
      const catalogV2: CatalogV2Approval = { catalogSha256: sha.catalogSha256, mappingSha256: sha.mappingSha256,
        ...(sha.contextsSha256 === undefined ? {} : { contextsSha256: sha.contextsSha256 }), ...(sha.testsClassifiedSha256 === undefined ? {} : { testsClassifiedSha256: sha.testsClassifiedSha256 }),
        ...(sha.migrationReportSha256 === undefined ? {} : { migrationReportSha256: sha.migrationReportSha256 }), approvedBy: HUMAN, at };
      const b = budgetPlan(manifest.budget.maxMs, pr.budget.usedMs, bonusMs);
      const next = { ...ap, ...(ap.catalogV2 === undefined ? { catalogV2 } : {}), ...(ap.budgetOverride === undefined ? { budgetOverride: { maxMs: b.overrideMaxMs, by: HUMAN, at } } : {}) };
      await writeJson(join(p.v2, 'approvals.json'), next);
      const bad = checkApproval(await loadControlV2(p.v2), (next.catalogV2 as CatalogV2Approval));
      if (bad !== null) return fail(bad);
      const ov = next.budgetOverride as { maxMs: number };
      parts.push(`catalogV2 ${catalogV2.catalogSha256.slice(0, 12)}, budgetOverride ${(ov.maxMs / 3_600_000).toFixed(2)} год (залишок v1 ${(b.remainingMs / 3_600_000).toFixed(2)} + ${(bonusMs / 3_600_000).toFixed(0)})`);
      return ok(parts.join('; '));
    } },
    { id: 'control.swap', run: async (p) => {
      const has1 = await exists(p.control1); const hasV2 = await exists(p.v2);
      if (has1 && !hasV2) return skip('вже: control.v1 і новий control на місці');
      if (has1 || !hasV2) return fail(`невизначений стан: control.v1=${has1}, control-v2=${hasV2}`);
      hashes.v1 = await hashTree(p.control);
      await rename(p.control, p.control1);
      try { await rename(p.v2, p.control); } catch (e) { await rename(p.control1, p.control); throw e; }
      return ok(`control → control.v1, control-v2 → control; хеш v1 ${hashes.v1.slice(0, 12)}`);
    } },
    { id: 'target.git-base', run: async (p) => {
      const tag = await run('git', ['rev-parse', '-q', '--verify', `refs/tags/${BASE_TAG}`], p.target);
      if (tag.code === 0) return skip(`тег ${BASE_TAG} вже є: ${tag.out.trim().slice(0, 12)}`);
      const port = new GitWorkspacePort(p.target, join(p.run, 'work'));
      const r = await port.init({ tag: BASE_TAG, exclude: [...skipDirsOf(LARAVEL_ANGULAR)].map((d) => `${d}/`) });
      return ok(`git init + коміт + тег ${BASE_TAG}, main ${r.mainRef.slice(0, 12)} (лише локально)`);
    } },
    { id: 'state.driver-v2', run: async (p) => {
      const f = join(p.store, STATE_FILE_V2);
      if (await exists(f)) return skip(`${STATE_FILE_V2} вже є`);
      const cv = await loadControlV2(p.control);
      const units = Object.fromEntries(cv.catalog.units.map((u) => [u.id, { state: newSlice(), everAccepted: false, merged: false, history: [] }]));
      await writeJson(f, { stage: 'PREFLIGHT', units, clusters: {}, failures: [], accepted: 0, lastForecastAt: 0 });
      return ok(`одиниць ${Object.keys(units).length}, усі todo (прийняття готового без LLM робить preCheck драйвера)`);
    } },
    { id: 'budget.epoch-progress', run: async (p) => {
      const old = join(p.store, 'run-progress.json'); const backup = join(p.store, 'run-progress.v1.json');
      if (await exists(backup)) return skip('run-progress.v1.json вже є');
      const pr = await readProgress(p.store);
      if (pr === null) return fail('store/run-progress.json не читається');
      await copyFile(old, backup);
      const b = budgetPlan(manifest.budget.maxMs, pr.budget.usedMs, bonusMs);
      const at = iso();
      // Драйвер v2 бере стелю з manifest.budget.maxMs, а budgetOverride читає лише plan-cost: тому usedMs нового epoch підібрано так, щоб maxMs − usedMs = стеля D5.
      const seed = { runId: manifest.id, state: 'INIT', startedAt: at, updatedAt: at,
        budget: { maxMs: manifest.budget.maxMs, usedMs: b.carryInMs, maxAttempts: manifest.budget.maxAttempts, usedAttempts: 0 }, slices: [],
        epoch: { from: 'v1', at, v1UsedMs: pr.budget.usedMs, v1UsedAttempts: pr.budget.usedAttempts, carryInMs: b.carryInMs, effectiveMaxMs: b.overrideMaxMs } };
      await writeJson(old, seed);
      return ok(`v1 usedMs ${pr.budget.usedMs} окремо (epoch.v1UsedMs); нові usedMs ${b.carryInMs}; стеля v2 ${(Math.min(b.overrideMaxMs, manifest.budget.maxMs) / 3_600_000).toFixed(2)} год${b.overrideMaxMs > manifest.budget.maxMs ? ` (стеля D5 ${(b.overrideMaxMs / 3_600_000).toFixed(2)} год вища за manifest.maxMs: драйвер зупиниться на maxMs)` : ''}`);
    } },
    { id: 'event.epoch', run: async (p) => {
      if (await lastEpochEvent(p.events) === 'epoch') return skip('подія epoch вже є');
      const cv = await loadControlV2(p.control);
      const v1Last = hashes.v1Last ?? await lastEventHash(p.events);
      const controlHashV1 = hashes.v1 ?? await hashTree(p.control1);
      const controlHashV2 = await hashTree(p.control);
      await new ChainedLog(p.events).append({ runId: manifest.id, type: 'epoch', data: { from: 'v1', v1LastHash: v1Last, controlHashV1, controlHashV2, migrationReportSha256: cv.sha.migrationReportSha256 ?? null } });
      return ok(`epoch {v1LastHash ${v1Last.slice(0, 12)}, controlHashV1 ${controlHashV1.slice(0, 12)}, controlHashV2 ${controlHashV2.slice(0, 12)}}`);
    } },
    { id: 'chain.verify-after', run: async (p) => {
      const c = await verifyChain(p.events);
      return c.ok ? ok(`PASS, подій ${c.events}`) : fail(`ланцюжок порушено на рядку ${c.brokenAt}: ${c.reason}`);
    } },
  ];
}

// ---------- підміна дерева фабрики ----------

export interface FactoryPaths { readonly v1Dir: string; readonly v2Dir: string; readonly v1Renamed: string }
export const factoryPaths = (f: { v1Dir: string; v2Dir: string }): FactoryPaths => ({ ...f, v1Renamed: `${f.v1Dir}.v1` });

/** Передумови підміни: нічого не перезаписується. */
export async function checkFactorySwap(f: FactoryPaths): Promise<string | null> {
  if (!(await exists(join(f.v1Dir, 'runs')))) return `${f.v1Dir}/runs немає`;
  if (await exists(join(f.v2Dir, 'runs'))) return `${f.v2Dir}/runs вже існує`;
  if (!(await exists(join(f.v2Dir, 'src', 'shell', 'cutover.ts')))) return `${f.v2Dir} не схоже на дерево v2`;
  if (await exists(f.v1Renamed)) return `${f.v1Renamed} вже існує`;
  return null;
}

/** runs/ переїздить у дерево v2 (там лежать прогони), старе дерево отримує суфікс .v1, v2 займає його місце. Нічого не видаляється. */
export async function swapFactory(f: FactoryPaths): Promise<void> {
  const bad = await checkFactorySwap(f); if (bad !== null) throw new Error(bad);
  await rename(join(f.v1Dir, 'runs'), join(f.v2Dir, 'runs'));
  await rename(f.v1Dir, f.v1Renamed);
  await rename(f.v2Dir, f.v1Dir);
}

export async function unswapFactory(f: FactoryPaths): Promise<void> {
  if (!(await exists(f.v1Renamed)) || await exists(f.v2Dir)) throw new Error('відкат дерева неможливий: стан не відповідає підміні');
  await rename(f.v1Dir, f.v2Dir);
  await rename(f.v1Renamed, f.v1Dir);
  await rename(join(f.v2Dir, 'runs'), join(f.v1Dir, 'runs'));
}

// ---------- відкат ----------

/** Відкат з ранбука: control.v2-rejected, control.v1 → control, цільове дерево на v1-base, прогрес і стан v2 відкладено. Нічого не видаляється. */
export async function rollbackCutover(p: Paths, runId: string): Promise<StepResult[]> {
  const out: StepResult[] = [];
  const step = async (id: string, fn: () => Promise<{ status: StepStatus; detail: string }>): Promise<boolean> => {
    let r: { status: StepStatus; detail: string };
    try { r = await fn(); } catch (e) { r = fail((e as Error).message); }
    out.push({ id, ...r }); return r.status !== 'FAIL';
  };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  if (!(await step('rollback.control', async () => {
    if (!(await exists(p.control1))) return fail('control.v1 немає: відкочувати нічого');
    const rejected = join(p.run, `control.v2-rejected${await exists(join(p.run, 'control.v2-rejected')) ? '-' + stamp : ''}`);
    await rename(p.control, rejected); await rename(p.control1, p.control);
    return ok(`control → ${basename(rejected)}, control.v1 → control`);
  }))) return out;
  await step('rollback.target', async () => {
    const r = await run('git', ['checkout', '-q', BASE_TAG], p.target);
    return r.code === 0 ? ok(`git checkout ${BASE_TAG}; робота v2 лишається в гілках`) : fail(r.out.trim().slice(-200));
  });
  await step('rollback.progress', async () => {
    const backup = join(p.store, 'run-progress.v1.json');
    if (!(await exists(backup))) return skip('run-progress.v1.json немає');
    await rename(join(p.store, 'run-progress.json'), join(p.store, `run-progress.v2-rejected-${stamp}.json`));
    await copyFile(backup, join(p.store, 'run-progress.json'));
    return ok('run-progress.json = v1');
  });
  await step('rollback.driver-state', async () => {
    const f = join(p.store, STATE_FILE_V2);
    if (!(await exists(f))) return skip(`${STATE_FILE_V2} немає`);
    await rename(f, join(p.store, `driver-state.v2-rejected-${stamp}.json`));
    return ok(`${STATE_FILE_V2} відкладено`);
  });
  await step('rollback.event', async () => {
    await new ChainedLog(p.events).append({ runId, type: 'epoch_rollback', data: { to: 'v1' } });
    const c = await verifyChain(p.events);
    return c.ok ? ok(`epoch_rollback дописано, ланцюжок PASS, подій ${c.events}`) : fail(`ланцюжок порушено на рядку ${c.brokenAt}`);
  });
  return out;
}

// ---------- запуск ----------

export interface CutoverReport { readonly mode: 'dry-run' | 'apply'; readonly ok: boolean; readonly steps: readonly StepResult[]; readonly rollback: readonly StepResult[]; readonly workDir: string; readonly note?: string }

async function execute(steps: { id: string; run: Step }[], p: Paths, into: StepResult[]): Promise<boolean> {
  for (const s of steps) {
    let r: { status: StepStatus; detail: string };
    try { r = await s.run(p); } catch (e) { r = fail((e as Error).message); }
    into.push({ id: s.id, ...r });
    if (r.status === 'FAIL') return false;
  }
  return true;
}

/**
 * `--dry-run`: увесь сценарій на APFS-клоні прогону й control-v2 у scratch, потім відкат теж на клоні; оригінали лише читаються.
 * `--apply`: те саме на місці, плюс підміна дерева фабрики.
 */
export async function runCutover(o: CutoverOpts & { readonly apply: boolean; readonly scratchDir?: string }): Promise<CutoverReport> {
  const manifestPath = join(resolve(o.runDir), 'manifest.json');
  const mv = validateManifest(await readJson(manifestPath));
  if (!mv.ok) throw new Error('manifest: ' + mv.errors.join('; '));
  const manifest = mv.value;
  const steps: StepResult[] = []; const rollback: StepResult[] = [];

  let p: Paths; let workDir = '';
  if (o.apply) p = pathsOf(resolve(o.runDir), resolve(o.controlV2Dir));
  else {
    workDir = await mkdtemp(join(o.scratchDir ?? tmpdir(), 'cutover-dryrun-'));
    const runClone = join(workDir, basename(resolve(o.runDir)));
    await cloneTree(resolve(o.runDir), runClone);
    await cloneTree(resolve(o.controlV2Dir), join(workDir, 'control-v2'));
    p = pathsOf(runClone, join(workDir, 'control-v2'));
  }

  const hashes: { v1?: string; v1Last?: string } = {};
  const controlBefore = await hashTree(p.control).catch(() => undefined);
  const good = await execute(buildSteps(o, manifest, hashes), p, steps);

  if (good && o.factory !== undefined) {
    const f = factoryPaths(o.factory);
    if (o.apply) {
      try { await swapFactory(f); steps.push({ id: 'factory.swap', status: 'OK', detail: `runs/ → ${f.v2Dir}/runs; ${f.v1Dir} → ${f.v1Renamed}; ${f.v2Dir} → ${f.v1Dir}` }); }
      catch (e) { steps.push({ id: 'factory.swap', status: 'FAIL', detail: (e as Error).message }); }
    } else {
      const bad = await checkFactorySwap(f);
      steps.push({ id: 'factory.swap', status: bad === null ? 'OK' : 'FAIL', detail: bad === null ? `лише передумови (перейменування виконує --apply): runs/ → ${basename(f.v2Dir)}/runs, ${basename(f.v1Dir)} → ${basename(f.v1Renamed)}, ${basename(f.v2Dir)} → ${basename(f.v1Dir)}` : bad });
    }
  }

  if (!o.apply && steps.every((s) => s.status !== 'FAIL')) {
    rollback.push(...await rollbackCutover(p, manifest.id));
    const after = await hashTree(p.control).catch(() => undefined);
    rollback.push({ id: 'rollback.verify-control', status: after !== undefined && after === controlBefore ? 'OK' : 'FAIL', detail: `хеш control до ${controlBefore?.slice(0, 12)}, після відкату ${after?.slice(0, 12)}` });
    const head = await run('git', ['rev-parse', 'HEAD'], p.target); const tag = await run('git', ['rev-parse', `${BASE_TAG}^{commit}`], p.target);
    rollback.push({ id: 'rollback.verify-target', status: head.out.trim() === tag.out.trim() && head.code === 0 ? 'OK' : 'FAIL', detail: `HEAD ${head.out.trim().slice(0, 12)} = ${BASE_TAG} ${tag.out.trim().slice(0, 12)}` });
  }
  const allOk = [...steps, ...rollback].every((s) => s.status !== 'FAIL');
  return { mode: o.apply ? 'apply' : 'dry-run', ok: allOk, steps, rollback, workDir };
}

const printReport = (r: CutoverReport): void => {
  const line = (s: StepResult): string => `${s.status.padEnd(4)} ${s.id.padEnd(24)} ${s.detail}`;
  for (const s of r.steps) console.log(line(s));
  if (r.rollback.length > 0) { console.log('--- відкат (репетиція на клоні) ---'); for (const s of r.rollback) console.log(line(s)); }
  if (r.workDir !== '') console.log(`scratch: ${r.workDir}`);
  console.log(`cutover ${r.mode}: ${r.ok ? 'усі кроки OK' : 'Є ПОМИЛКИ'}`);
};

/** `node src/shell/cutover.ts <manifest.json> --control-v2 <тека> (--dry-run | --apply | --rollback)`. */
export async function main(argv: readonly string[]): Promise<number> {
  const [manifestPath, ...rest] = argv;
  const flag = (f: string): string | undefined => { const i = rest.indexOf(f); return i < 0 ? undefined : rest[i + 1]; };
  const has = (f: string): boolean => rest.includes(f);
  const num = (f: string): number | undefined => { const v = flag(f); return v === undefined ? undefined : Number(v); };
  const modes = ['--dry-run', '--apply', '--rollback'].filter(has);
  if (manifestPath === undefined || modes.length !== 1) { console.log('використання: cutover <manifest.json> [--control-v2 <тека>] (--dry-run [--scratch <тека>] | --apply | --rollback) [--factory-v2 <тека>] [--stale-sec N] [--budget-bonus-h N] [--expect-keys N --expect-routes N --expect-denied N]'); return 2; }
  const runDir = dirname(resolve(manifestPath));
  const v1Dir = dirname(dirname(runDir));
  const v2Dir = flag('--factory-v2') !== undefined ? resolve(flag('--factory-v2')!) : (fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, ''));
  const factory = { v1Dir, v2Dir };
  if (has('--rollback')) {
    const p = pathsOf(runDir, '');
    const mv = validateManifest(await readJson(join(runDir, 'manifest.json')));
    if (!mv.ok) { console.log('manifest помилки'); return 1; }
    const res = await rollbackCutover(p, mv.value.id);
    for (const s of res) console.log(`${s.status.padEnd(4)} ${s.id.padEnd(24)} ${s.detail}`);
    if (res.every((s) => s.status !== 'FAIL') && await exists(`${v1Dir}.v1`)) { try { await unswapFactory(factoryPaths(factory)); console.log('OK   rollback.factory           дерево v1 повернуто'); } catch (e) { console.log(`FAIL rollback.factory           ${(e as Error).message}`); return 1; } }
    return res.every((s) => s.status !== 'FAIL') ? 0 : 1;
  }
  const cv2 = flag('--control-v2');
  if (cv2 === undefined) { console.log('потрібен --control-v2 <тека>'); return 2; }
  const expect = { ...(num('--expect-keys') === undefined ? {} : { keys: num('--expect-keys')! }), ...(num('--expect-routes') === undefined ? {} : { routes: num('--expect-routes')! }), ...(num('--expect-denied') === undefined ? {} : { denied: num('--expect-denied')! }) };
  const rep = await runCutover({ runDir, controlV2Dir: cv2, apply: has('--apply'), factory, expect,
    ...(num('--stale-sec') === undefined ? {} : { staleMs: num('--stale-sec')! * 1000 }), ...(num('--budget-bonus-h') === undefined ? {} : { bonusMs: num('--budget-bonus-h')! * 3_600_000 }),
    ...(flag('--scratch') === undefined ? {} : { scratchDir: resolve(flag('--scratch')!) }) });
  printReport(rep);
  return rep.ok ? 0 : 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await main(process.argv.slice(2)));
}
