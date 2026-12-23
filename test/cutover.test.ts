import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChainedLog, verifyChain } from '../src/adapters/chain-log.ts';
import { hashTree } from '../src/adapters/fs-tree.ts';
import {
  budgetPlan, checkFactorySwap, factoryPaths, isDriverProcess, limitStates, rollbackCutover, runCutover, splitTests, staleness, swapFactory, unswapFactory,
  type StatesDraft,
} from '../src/shell/cutover.ts';

const NOW = Date.parse('2026-12-22T12:00:00Z');
const iso = (msAgo: number): string => new Date(NOW - msAgo).toISOString();
const j = (v: unknown): string => JSON.stringify(v, null, 2);

test('isDriverProcess: лише drive, drive2 і run', () => {
  const cases: [string, boolean][] = [
    ['123 node src/shell/cli.ts drive runs/x/manifest.json', true],
    ['123 node src/shell/cli.ts drive2 m.json --units a', true],
    ['123 /usr/bin/node /a/src/shell/cli.ts run m.json --stage drive', true],
    ['123 node src/shell/cli.ts viewer runs/x/store 4173', false],
    ['123 node src/shell/cli.ts selfcheck', false],
    ['123 node src/shell/drive2-cli.ts m.json', false],
    ['123 node src/shell/cutover.ts m.json --dry-run', false],
  ];
  for (const [cmd, want] of cases) assert.equal(isDriverProcess(cmd), want, cmd);
});

test('staleness: пульс проти порога, lastWorkAt важливіший за updatedAt', () => {
  const cases: { name: string; p: { state: 'SLICES' | 'STOPPED'; updatedAt: string; lastWorkAt?: string }; stale: boolean }[] = [
    { name: 'старий пульс, state SLICES', p: { state: 'SLICES', updatedAt: iso(3_600_000) }, stale: true },
    { name: 'свіжий пульс', p: { state: 'SLICES', updatedAt: iso(10_000) }, stale: false },
    { name: 'STOPPED зі старим пульсом', p: { state: 'STOPPED', updatedAt: iso(900_000) }, stale: true },
    { name: 'таймер свіжий, робота стара', p: { state: 'SLICES', updatedAt: iso(1_000), lastWorkAt: iso(3_600_000) }, stale: true },
    { name: 'рівно на порозі', p: { state: 'SLICES', updatedAt: iso(300_000) }, stale: false },
  ];
  for (const c of cases) assert.equal(staleness(c.p, NOW, 300_000).stale, c.stale, c.name);
});

test('budgetPlan: стеля = залишок v1 + бонус; carry-in дає maxMs − usedMs = стеля', () => {
  const H = 3_600_000;
  const cases = [
    { max: 8 * H, used: 21_325_754, bonus: 5 * H, remaining: 8 * H - 21_325_754, carry: 21_325_754 - 5 * H },
    { max: 8 * H, used: 0, bonus: 5 * H, remaining: 8 * H, carry: 0 },
    { max: 8 * H, used: 9 * H, bonus: 5 * H, remaining: 0, carry: 3 * H },
    { max: 8 * H, used: 2 * H, bonus: 0, remaining: 6 * H, carry: 2 * H },
  ];
  for (const c of cases) {
    const b = budgetPlan(c.max, c.used, c.bonus);
    assert.equal(b.remainingMs, c.remaining); assert.equal(b.overrideMaxMs, c.remaining + c.bonus); assert.equal(b.carryInMs, Math.max(0, c.carry), JSON.stringify(c));
  }
});

test('splitTests (D4): source-text і agent виключаються з причиною, невідомий тест = помилка', () => {
  const classified = [{ id: 'a', file: 'f1', class: 'behavior' }, { id: 'b', file: 'f2', class: 'source-text' }, { id: 'c', file: 'f3', class: 'agent' }, { id: 'd', file: 'f4', class: 'db' }];
  const r = splitTests([{ id: 'a', assertions: 1 }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'zzz' }], classified);
  assert.deepEqual(r.kept.map((t) => t.id), ['a', 'd']);
  assert.deepEqual(r.excluded.map((t) => [t.id, t.class]), [['b', 'source-text'], ['c', 'agent']]);
  assert.ok(r.excluded.every((e) => e.reason.length > 0));
  assert.deepEqual(r.unclassified, ['zzz']);
  assert.deepEqual(r.kept[0], { id: 'a', assertions: 1 });
});

test('limitStates (D8): ≤4 на маршрут, пріоритет tab, filter, open; порядок чернетки зберігається', () => {
  const mk = (ids: string[]): StatesDraft[string] => ({ route: '/x', primaryRole: 'a', states: ids.map((id) => ({ id, actions: [] })) });
  const cases: { ids: string[]; want: string[] }[] = [
    { ids: ['open-a', 'open-b'], want: ['open-a', 'open-b'] },
    { ids: ['open-1', 'open-2', 'open-3', 'open-4', 'open-5', 'filter-x'], want: ['open-1', 'open-2', 'open-3', 'filter-x'] },
    { ids: ['open-1', 'tab-a', 'filter-1', 'tab-b', 'filter-2', 'open-2'], want: ['tab-a', 'filter-1', 'tab-b', 'filter-2'] },
    { ids: ['zoom-1', 'open-1', 'tab-1', 'open-2', 'open-3'], want: ['open-1', 'tab-1', 'open-2', 'open-3'] },
    { ids: [], want: [] },
  ];
  for (const c of cases) {
    const r = limitStates({ r: mk(c.ids) });
    assert.deepEqual(r.states.r!.states.map((s) => s.id), c.want, c.ids.join());
    assert.equal(r.kept, c.want.length); assert.equal(r.total, c.ids.length);
  }
});

// ---------- сценарій на фікстурі ----------

const CATALOG = { version: 2, units: [
  { id: 'foundation', kind: 'foundation', owns: [], dependsOn: [] },
  { id: 'route:login', kind: 'route', routeId: 'login', route: '/login', primaryRole: 'anon', roles: [], states: [{ id: 'load', actions: [] }], contexts: [], owns: [], dependsOn: ['foundation'] },
  { id: 'integration', kind: 'integration', dependsOn: ['route:login'] },
] };

async function fixture(o: { progressAgeMs?: number; breakChain?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'rf-cut-'));
  const factory = join(root, 'factory'); const runDir = join(factory, 'runs', 'r1'); const v2 = join(root, 'factory-v2');
  for (const d of ['store', 'control/private', 'target/api']) await mkdir(join(runDir, d), { recursive: true });
  await mkdir(join(v2, 'src', 'shell'), { recursive: true }); await writeFile(join(v2, 'src', 'shell', 'cutover.ts'), '// stub');
  const manifest = { id: 'r1', sources: [{ role: 'mono', path: '/x' }], target: { description: 'd', stack: 's', roles: ['a'] }, reference: { baseUrl: 'http://x' }, data: { kind: 'synthetic', note: '' }, budget: { maxAttempts: 1000, maxMs: 28_800_000 }, visibleViewports: [1440] };
  await writeFile(join(runDir, 'manifest.json'), j(manifest));
  const log = new ChainedLog(join(runDir, 'store', 'events.jsonl'));
  await log.append({ runId: 'r1', type: 'a', data: {} }); await log.append({ runId: 'r1', type: 'b', data: {} });
  if (o.breakChain) { const p = join(runDir, 'store', 'events.jsonl'); await writeFile(p, (await readFile(p, 'utf8')).replace('"type":"a"', '"type":"x"')); }
  const at = iso(o.progressAgeMs ?? 3_600_000);
  await writeFile(join(runDir, 'store', 'run-progress.json'), j({ runId: 'r1', state: 'SLICES', startedAt: at, updatedAt: at, budget: { maxMs: 28_800_000, usedMs: 21_325_754, maxAttempts: 1000, usedAttempts: 34 }, slices: [] }));
  await writeFile(join(runDir, 'store', 'driver-state.json'), '{"slices":{}}'); await writeFile(join(runDir, 'store', 'index.json'), '[]');
  const c = join(runDir, 'control');
  await writeFile(join(c, 'approvals.json'), j({ catalogReview: { approvedBy: 'user' }, thresholdAmendment: { x: 1 } }));
  await writeFile(join(c, 'tests.json'), j([{ id: 't1', assertions: 1 }, { id: 't2', assertions: 2 }, { id: 't3', assertions: 3 }]));
  await writeFile(join(c, 'catalog.json'), j({ slices: [] })); await writeFile(join(c, 'private', 'accounts.json'), '[]'); await writeFile(join(c, 'sweep.json'), 'null');
  await writeFile(join(runDir, 'target', 'api', 'a.php'), '<?php'); await writeFile(join(runDir, 'target', 'api', '.gitignore'), 'vendor/\n');
  const cv = join(root, 'control-v2'); await mkdir(cv);
  await writeFile(join(cv, 'catalog.json'), j(CATALOG)); await writeFile(join(cv, 'inventory.json'), j({ files: [{ path: 'a.js' }] }));
  await writeFile(join(cv, 'mapping.draft.json'), j([])); await writeFile(join(cv, 'contexts.draft.json'), j({ version: 1 }));
  await writeFile(join(cv, 'tests-classified.json'), j([{ id: 't1', file: 'f', class: 'behavior' }, { id: 't2', file: 'f', class: 'source-text' }, { id: 't3', file: 'f', class: 'db' }]));
  await writeFile(join(cv, 'migration-report.json'), j({ v1Keys: 3, v2Keys: 3, missing: [], extra: [], routeUnits: 1, contextUnits: 0, deniedCells: 0 }));
  await writeFile(join(cv, 'states-draft.json'), j({ login: { route: '/login', primaryRole: 'anon', states: [{ id: 'open-a', actions: [] }] } }));
  return { root, runDir, cv, v2, factory, scratch: root };
}
const base = (f: Awaited<ReturnType<typeof fixture>>) => ({ runDir: f.runDir, controlV2Dir: f.cv, now: () => NOW, listProcesses: async () => ['1 launchd'], scratchDir: f.scratch });

test('dry-run: усі кроки OK, відкат OK, оригінали не змінені', async () => {
  const f = await fixture();
  const before = { control: await hashTree(join(f.runDir, 'control')), cv: await hashTree(f.cv), events: await readFile(join(f.runDir, 'store', 'events.jsonl'), 'utf8'), runs: await readdir(join(f.runDir, '..')) };
  const r = await runCutover({ ...base(f), apply: false, factory: { v1Dir: f.factory, v2Dir: f.v2 }, expect: { keys: 3, routes: 1, denied: 0 } });
  assert.deepEqual(r.steps.filter((s) => s.status === 'FAIL'), []);
  assert.deepEqual(r.rollback.filter((s) => s.status === 'FAIL'), []);
  assert.equal(r.ok, true);
  for (const id of ['v1.stopped', 'v1.no-driver-process', 'chain.verify-before', 'snapshot.v1', 'control.assemble', 'control.swap', 'target.git-base', 'state.driver-v2', 'event.epoch', 'chain.verify-after', 'factory.swap'])
    assert.equal(r.steps.find((s) => s.id === id)?.status, 'OK', id);
  assert.equal(await hashTree(join(f.runDir, 'control')), before.control); assert.equal(await hashTree(f.cv), before.cv);
  assert.equal(await readFile(join(f.runDir, 'store', 'events.jsonl'), 'utf8'), before.events);
  assert.deepEqual(await readdir(join(f.runDir, '..')), before.runs);
  await assert.rejects(stat(f.factory + '.v1'));
});

test('apply: approvals пишуть лише нові поля, tests.json за D4, ланцюжок цілий, повторний запуск ідемпотентний', async () => {
  const f = await fixture();
  const r = await runCutover({ ...base(f), apply: true });
  assert.equal(r.ok, true, JSON.stringify(r.steps.filter((s) => s.status === 'FAIL')));
  const c = join(f.runDir, 'control');
  const ap = JSON.parse(await readFile(join(c, 'approvals.json'), 'utf8'));
  assert.deepEqual(ap.catalogReview, { approvedBy: 'user' }); assert.deepEqual(ap.thresholdAmendment, { x: 1 }); assert.equal(ap.release, undefined);
  assert.equal(ap.catalogV2.approvedBy, 'user (chat)'); assert.match(ap.catalogV2.catalogSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(ap.budgetOverride).sort(), ['at', 'by', 'maxMs']);
  assert.equal(ap.budgetOverride.maxMs, 28_800_000 - 21_325_754 + 5 * 3_600_000);
  assert.deepEqual(JSON.parse(await readFile(join(c, 'tests.json'), 'utf8')).map((t: { id: string }) => t.id), ['t1', 't3']);
  assert.deepEqual(JSON.parse(await readFile(join(c, 'tests-excluded.json'), 'utf8')).map((t: { id: string }) => t.id), ['t2']);
  assert.ok((await readdir(c)).includes('private')); assert.ok((await readdir(join(f.runDir, 'control.v1'))).includes('catalog.json'));
  assert.equal(JSON.parse(await readFile(join(f.runDir, 'control.v1', 'approvals.json'), 'utf8')).catalogV2, undefined);
  const st = JSON.parse(await readFile(join(f.runDir, 'store', 'driver-state.v2.json'), 'utf8'));
  assert.deepEqual(Object.keys(st.units).sort(), ['foundation', 'integration', 'route:login']); assert.equal(st.units['route:login'].state.status, 'todo');
  const pr = JSON.parse(await readFile(join(f.runDir, 'store', 'run-progress.json'), 'utf8'));
  assert.equal(pr.budget.maxMs - pr.budget.usedMs, ap.budgetOverride.maxMs); assert.equal(pr.epoch.v1UsedMs, 21_325_754);
  assert.equal(await readFile(join(f.runDir, 'store', 'driver-state.json'), 'utf8'), '{"slices":{}}');
  const chain = await verifyChain(join(f.runDir, 'store', 'events.jsonl')); assert.equal(chain.ok, true); assert.equal(chain.events, 3);

  const again = await runCutover({ ...base(f), apply: true });
  assert.equal(again.ok, true, JSON.stringify(again.steps));
  assert.equal(again.steps.filter((s) => s.status === 'OK' && !s.id.startsWith('chain.')).length, 0, JSON.stringify(again.steps));
  assert.equal((await verifyChain(join(f.runDir, 'store', 'events.jsonl'))).events, 3);
});

test('rollback після apply повертає control v1, прогрес і ланцюжок цілий', async () => {
  const f = await fixture();
  const v1hash = await hashTree(join(f.runDir, 'control'));
  assert.equal((await runCutover({ ...base(f), apply: true })).ok, true);
  const res = await rollbackCutover({ run: f.runDir, store: join(f.runDir, 'store'), control: join(f.runDir, 'control'), control1: join(f.runDir, 'control.v1'), snapshot: '', target: join(f.runDir, 'target'), events: join(f.runDir, 'store', 'events.jsonl'), v2: '' }, 'r1');
  assert.deepEqual(res.filter((s) => s.status === 'FAIL'), []);
  assert.equal(await hashTree(join(f.runDir, 'control')), v1hash);
  assert.equal(JSON.parse(await readFile(join(f.runDir, 'store', 'run-progress.json'), 'utf8')).state, 'SLICES');
  assert.equal((await verifyChain(join(f.runDir, 'store', 'events.jsonl'))).ok, true);
  assert.ok((await readdir(f.runDir)).includes('control.v2-rejected'));
});

test('відмови: кожна причина зупиняє до будь-яких змін', async () => {
  const cases: { name: string; fx: { progressAgeMs?: number; breakChain?: boolean }; procs?: string[]; failId: string }[] = [
    { name: 'v1 живий', fx: { progressAgeMs: 5_000 }, failId: 'v1.stopped' },
    { name: 'працює drive', fx: {}, procs: ['9 node src/shell/cli.ts drive m.json'], failId: 'v1.no-driver-process' },
    { name: 'ланцюжок порушено', fx: { breakChain: true }, failId: 'chain.verify-before' },
  ];
  for (const c of cases) {
    const f = await fixture(c.fx);
    const r = await runCutover({ ...base(f), apply: true, ...(c.procs === undefined ? {} : { listProcesses: async () => c.procs! }) });
    assert.equal(r.ok, false, c.name); assert.equal(r.steps.at(-1)?.id, c.failId, c.name);
    assert.deepEqual((await readdir(f.runDir)).sort(), ['control', 'manifest.json', 'store', 'target'], c.name);
  }
});

test('expect: розбіжність очікуваного числа ключів = відмова', async () => {
  const f = await fixture();
  const r = await runCutover({ ...base(f), apply: false, expect: { keys: 957 } });
  assert.equal(r.ok, false); assert.equal(r.steps.at(-1)?.id, 'inputs.catalog-v2');
});

test('підміна дерева фабрики: runs/ переїжджає, нічого не видаляється, відкат повертає як було', async () => {
  const f = await fixture();
  const paths = factoryPaths({ v1Dir: f.factory, v2Dir: f.v2 });
  assert.equal(await checkFactorySwap(paths), null);
  await swapFactory(paths);
  assert.ok((await readdir(join(f.factory, 'runs'))).includes('r1')); assert.ok((await readdir(f.factory)).includes('src'));
  await stat(paths.v1Renamed);
  await assert.rejects(stat(f.v2));
  await unswapFactory(paths);
  assert.ok((await readdir(join(f.factory, 'runs'))).includes('r1')); assert.ok((await readdir(f.v2)).includes('src'));
  await assert.rejects(stat(paths.v1Renamed));
});

test('checkFactorySwap: відмови', async () => {
  const f = await fixture();
  await mkdir(join(f.v2, 'runs'));
  assert.match((await checkFactorySwap(factoryPaths({ v1Dir: f.factory, v2Dir: f.v2 })))!, /runs вже існує/);
  assert.match((await checkFactorySwap(factoryPaths({ v1Dir: f.factory, v2Dir: f.root })))!, /не схоже на дерево v2/);
});
