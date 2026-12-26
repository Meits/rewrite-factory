import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { driveRunV2, STATE_FILE_V2 } from '../src/shell/driver-v2.ts';
import { readDebts } from '../src/core/debts.ts';
import { verifyChain } from '../src/adapters/chain-log.ts';
import { catalogOf, fail, makeFake, pass, routeU, v4Input } from './v4-fake.ts';

const setup = async () => { const runDir = await mkdtemp(join(tmpdir(), 'rf-drv4-')); await mkdir(join(runDir, 'store'), { recursive: true }); return { runDir, store: join(runDir, 'store') }; };
const events = async (store: string) => (await readFile(join(store, 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
const statusOf = async (store: string) => (JSON.parse(await readFile(join(store, STATE_FILE_V2), 'utf8')) as { stage: string; units: Record<string, { state: { status: string; rounds: number } }> }).units;
const tsv = async (store: string) => (await readFile(join(store, 'v4-metrics.tsv'), 'utf8')).split('\n').slice(0, -1).map((l) => l.split('\t'));

const SONNET = 'claude-sonnet-5-5'; const OPUS = 'claude-opus-5-5';
const cat = () => catalogOf([routeU('good'), routeU('bad'), routeU('meh')]);
/** Діагностика у форматі запитів: у борги й реєстр не йде. */
const NOTES = '### запит\nвид: note\nсуть: потрібен ендпоінт /api/x\n\n### запит\nвид: note\nсуть: немає фільтра за датою\n';
const results = {
  // Прийнята з дорадчим провалом G5 і текстовим покриттям.
  'route:good': [[pass('G2'), pass('GV', ['text_recall=0.83']), fail('G5', ['diff_px=4321', 'diff_images=/img/k.{ref,got,diff}.png'], true), pass('GM', ['ok'], true)]],
  // Два раунди поспіль провал блокувальних воріт, після кола виправлень теж.
  'route:bad': [[fail('GV', ['GET /api/x → 500'])], [fail('GV', ['GET /api/x → 500'])], [fail('GV', ['GET /api/x → 500'])]],
  'route:meh': [[pass('G2'), pass('GV', ['text_recall=0.91']), fail('GM', ['не змаплено 2 файли'], true)]],
};

test('v4: сторінка проходить, інша parked після 2 раундів, прогін доходить до INTEGRATION і не зупиняється', async () => {
  const { runDir, store } = await setup();
  const f = makeFake(runDir, { results, requests: { 'route:meh': NOTES }, sessionMs: 1000 });
  const r = await driveRunV2(v4Input(runDir, cat(), { pools: { agents: 3, evals: 2 } }), f.deps);
  assert.equal(r.stage, 'DONE'); assert.equal(r.state, 'DONE');
  const st = await statusOf(store);
  assert.equal(st['route:good']!.state.status, 'ACCEPTED');
  assert.equal(st['route:meh']!.state.status, 'ACCEPTED');
  assert.equal(st['route:bad']!.state.status, 'parked');
  // 2 раунди (Sonnet, Opus) і одна сесія кола виправлень (Opus).
  const bad = f.agents.filter((a) => a.unit === 'route:bad');
  assert.deepEqual(bad.map((a) => a.model), [SONNET, OPUS, OPUS]);
  assert.equal(f.agents.filter((a) => a.unit === 'route:good').length, 1);
  assert.equal(bad.filter((a) => a.prompt.includes('debt=GV:')).length, 1, 'лише сесія кола виправлень несе борг');
  assert.match(bad[2]!.prompt, /debt=GV:\|GET \/api\/x → 500/);
  // INTEGRATION: одна оцінка main без виконавця (MATRIX і CLUSTERS пропущено).
  assert.equal(f.evals.filter((e) => e === 'integration').length, 1);
  assert.ok(!f.agents.some((a) => a.unit === 'integration'));
  const ev = await events(store);
  assert.ok(ev.some((e) => e.type === 'matrix_skipped'));
  assert.ok(ev.some((e) => e.type === 'integration_verdict'));
  assert.equal((await verifyChain(join(store, 'events.jsonl'))).ok, true);
});

test('v4: борги — parity з зображеннями, запити не стають боргами, red для parked', async () => {
  const { runDir, store } = await setup();
  const f = makeFake(runDir, { results, requests: { 'route:meh': NOTES } });
  await driveRunV2(v4Input(runDir, cat(), { pools: { agents: 3, evals: 2 } }), f.deps);
  const d = await readDebts(store);
  const by = (u: string) => d.filter((x) => x.unit === u).map((x) => [x.gate, x.class]);
  assert.deepEqual(by('route:good'), [['G5', 'parity']]);
  assert.deepEqual(d.find((x) => x.unit === 'route:good')!.images, ['/img/k.ref.png', '/img/k.got.png', '/img/k.diff.png']);
  assert.deepEqual(by('route:meh'), [['GM', 'parity']]);
  assert.deepEqual(by('route:bad'), [['GV', 'red']]);
  assert.match(d.find((x) => x.unit === 'route:bad')!.evidence.join('\n'), /GET \/api\/x → 500/);
  assert.ok(!d.some((x) => x.unit === 'route:good' && x.class === 'red'));
});

test('v4: метрики — рядок на кожну оцінку, text_recall і diff_px розібрано', async () => {
  const { runDir, store } = await setup();
  const f = makeFake(runDir, { results });
  await driveRunV2(v4Input(runDir, cat(), { pools: { agents: 3, evals: 2 } }), f.deps);
  const rows = await tsv(store);
  assert.deepEqual(rows[0], ['unit', 'round', 'model', 'agent_sec', 'eval_sec', 'verdict', 'first_fail', 'text_recall', 'diff_px']);
  const good = rows.find((r) => r[0] === 'route:good')!;
  assert.deepEqual([good[1], good[2], good[5], good[6], good[7], good[8]], ['1', SONNET, 'ACCEPTED', '', '0.83', '4321']);
  const bad = rows.filter((r) => r[0] === 'route:bad');
  assert.deepEqual(bad.map((r) => [r[1], r[2], r[5], r[6]]), [['1', SONNET, 'REJECTED', 'GV'], ['2', OPUS, 'REJECTED', 'GV'], ['3', OPUS, 'REJECTED', 'GV']]);
  assert.ok(rows.some((r) => r[0] === 'integration'));
});

test('v4: коло виправлень рятує запарковану сторінку; її код мержиться, статус ACCEPTED', async () => {
  const { runDir, store } = await setup();
  const rescue = { ...results, 'route:bad': [[fail('GV', ['GET /api/x → 500'])], [fail('GV', ['GET /api/x → 500'])], [pass('G2'), pass('GV', ['text_recall=0.8'])]] };
  const f = makeFake(runDir, { results: rescue });
  const r = await driveRunV2(v4Input(runDir, cat(), { pools: { agents: 3, evals: 2 } }), f.deps);
  assert.equal(r.stage, 'DONE');
  assert.equal((await statusOf(store))['route:bad']!.state.status, 'ACCEPTED');
  // INTEGRATION оцінено двічі: до кола (борги) і після нього (SHA релізу).
  assert.equal(f.evals.filter((e) => e === 'integration').length, 2);
});

test('v4: INTEGRATION — провали в борги з класом, hard-ворота релізу = red; зупинки немає', async () => {
  const { runDir, store } = await setup();
  const f = makeFake(runDir, { results: { 'integration': [[fail('G2', ['збірка main']), fail('G5', ['diff_px=5']), fail('G3', ['тести']), pass('GV')]] } });
  const r = await driveRunV2(v4Input(runDir, catalogOf([routeU('a')])), f.deps);
  assert.equal(r.stage, 'DONE');
  const d = (await readDebts(store)).filter((x) => x.unit === 'integration');
  assert.deepEqual(d.map((x) => [x.gate, x.class]), [['G2', 'red'], ['G5', 'parity'], ['G3', 'tests']]);
});

test('без v4: сторінка після 3 раундів blocked і зупиняє прогін, боргів немає', async () => {
  const { runDir, store } = await setup();
  const f = makeFake(runDir, { results: { 'route:bad': [[fail('G2', ['x'])]] } });
  const input = v4Input(runDir, catalogOf([routeU('bad')]));
  const r = await driveRunV2({ ...input, v4: false }, f.deps);
  assert.equal(r.state, 'SLICES'); assert.match(r.waitingFor ?? '', /blocked/);
  assert.equal((await statusOf(store))['route:bad']!.state.status, 'blocked');
  assert.equal(f.agents.filter((a) => a.unit === 'route:bad').length, 3);
  assert.deepEqual(await readDebts(store), []);
});

test('evaluatorV2: v4 доходить до області одиниці (GV hard, G5 дорадчі, живий еталон); без v4 ні', async () => {
  const { evaluatorV2 } = await import('../src/shell/unit-eval.ts');
  const { GATE_ORDER_V4 } = await import('../src/gates/gates.ts');
  const load = { id: 'load', actions: [] };
  const unit = { id: 'route:app-home', kind: 'route', routeId: 'app-home', route: '/app/home', primaryRole: 'superadmin', roles: [{ role: 'superadmin', expect: 'render' }], states: [load], contexts: [], owns: [], dependsOn: [] };
  const cv = { dir: '/c', catalog: { version: 2, units: [unit] }, inventory: [], mapping: [] } as never;
  const control = { dir: '/nonexistent-control', manifest: { visibleViewports: [375, 1440] }, catalog: { version: 1, slices: [{ id: 'superadmin.app-home', route: '/app/home', states: [load] }] } } as never;
  const on = evaluatorV2(cv, { v4: true }).unitSetup('route:app-home', control, [...GATE_ORDER_V4]);
  assert.ok(on.scope.expected.includes('GV')); assert.equal(on.scope.liveReference, true);
  const off = evaluatorV2(cv, {}).unitSetup('route:app-home', control, [...GATE_ORDER_V4]);
  assert.ok(!off.scope.expected.includes('GV')); assert.equal(off.scope.liveReference, undefined);
});

test('evaluatorV2: holdout у v4 отримує режим v4, інакше обовʼязкові ворота GV завжди закінчуються збоєм', async () => {
  const { evaluatorV2, HOLDOUT_ID } = await import('../src/shell/unit-eval.ts');
  const { GATE_ORDER_V4 } = await import('../src/gates/gates.ts');
  const cv = { dir: '/c', catalog: { version: 2, units: [] }, inventory: [], mapping: [] } as never;
  const control = { dir: '/nonexistent-control', manifest: { visibleViewports: [1440] }, catalog: { version: 1, slices: [] } } as never;
  const on = evaluatorV2(cv, { v4: true }).unitSetup(HOLDOUT_ID, control, [...GATE_ORDER_V4]);
  assert.ok(on.scope.expected.includes('GV')); assert.equal(on.scope.v4, true);
  assert.equal(evaluatorV2(cv, {}).unitSetup(HOLDOUT_ID, control, [...GATE_ORDER_V4]).scope.v4, undefined);
});
