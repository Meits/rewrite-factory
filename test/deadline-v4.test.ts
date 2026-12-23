import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { driveRunV2, STATE_FILE_V2 } from '../src/shell/driver-v2.ts';
import { readDebts } from '../src/core/debts.ts';
import { MIN, catalogOf, makeFake, routeU, v4Input } from './v4-fake.ts';

const T0 = Date.parse('2026-12-22T10:00:00Z');
const setup = async () => { const runDir = await mkdtemp(join(tmpdir(), 'rf-dl4-')); await mkdir(join(runDir, 'store'), { recursive: true }); return { runDir, store: join(runDir, 'store') }; };
const events = async (store: string) => (await readFile(join(store, 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
const statusOf = async (store: string) => (JSON.parse(await readFile(join(store, STATE_FILE_V2), 'utf8')) as { deadline?: string; units: Record<string, { state: { status: string } }> });

test('стіна: до неї сторінки стартують, після неї ні; необроблені parked з боргом red, далі INTEGRATION', async () => {
  const { runDir, store } = await setup();
  const clock = { t: T0 };
  const f = makeFake(runDir, { clock, sessionMs: 45 * MIN });
  const names = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
  const deadlineMs = T0 + 4 * 60 * MIN;
  const r = await driveRunV2(v4Input(runDir, catalogOf(names.map((n) => routeU(n))), { deadlineMs, agentTimeoutMs: 30 * MIN, fixMinRemainingMs: 60 * MIN, integrationReserveMs: 0 }), f.deps);
  assert.equal(r.stage, 'DONE');
  // Старти о 0, 45, 90, 135, 180 хв; стіна на 185-й хв, шоста сторінка не стартує.
  const starts = f.agents.filter((a) => a.unit.startsWith('route:')).map((a) => [a.unit, (a.at - T0) / MIN]);
  assert.deepEqual(starts, [['route:p1', 0], ['route:p2', 45], ['route:p3', 90], ['route:p4', 135], ['route:p5', 180]]);
  // Остання сесія, розпочата за 5 хв до стіни, не виходить за стіну плюс 10 хв.
  assert.deepEqual(f.agents.filter((a) => a.unit.startsWith('route:')).map((a) => a.timeoutMs / MIN), [30, 30, 30, 30, 15]);
  const st = await statusOf(store);
  assert.equal(st.units['route:p6']!.state.status, 'parked');
  assert.equal(st.units['route:p5']!.state.status, 'ACCEPTED');
  assert.equal(st.deadline, new Date(deadlineMs).toISOString());
  const debts = await readDebts(store);
  assert.deepEqual(debts.filter((d) => d.class === 'red').map((d) => [d.unit, d.gate, d.evidence[0]]), [['route:p6', 'WALL', 'не встигла до стіни']]);
  assert.ok(f.evals.includes('integration'), 'INTEGRATION виконано після стіни');
  assert.ok(!f.agents.some((a) => a.unit === 'route:p6'), 'шоста сторінка не мала сесій');
  assert.ok((await events(store)).some((e) => e.type === 'fix_skipped' && e.data.sliceId === 'route:p6'), 'до дедлайну бракує часу на коло виправлень');
});

test('активна сесія, що закінчилась після стіни: REJECTED не отримує нового раунду, парковка з WALL', async () => {
  const { runDir, store } = await setup();
  const clock = { t: T0 };
  const { fail } = await import('./v4-fake.ts');
  const f = makeFake(runDir, { clock, sessionMs: 190 * MIN, results: { 'route:slow': [[fail('G2', ['збірка впала'])]] } });
  const r = await driveRunV2(v4Input(runDir, catalogOf([routeU('slow')]), { deadlineMs: T0 + 4 * 60 * MIN, fixMinRemainingMs: 600 * MIN }), f.deps);
  assert.equal(r.stage, 'DONE');
  assert.equal(f.agents.filter((a) => a.unit === 'route:slow').length, 1, 'другого раунду немає');
  assert.equal((await statusOf(store)).units['route:slow']!.state.status, 'parked');
  const d = (await readDebts(store)).filter((x) => x.unit === 'route:slow');
  assert.deepEqual(d.map((x) => [x.class, x.gate]), [['red', 'WALL']]);
  assert.ok(d[0]!.evidence.some((e) => e.includes('збірка впала')), 'у борг іде останній фідбек');
});

test('без --deadline стіни немає: усі сторінки стартують', async () => {
  const { runDir } = await setup();
  const f = makeFake(runDir, { sessionMs: 600 * MIN });
  const r = await driveRunV2(v4Input(runDir, catalogOf(['a', 'b', 'c'].map((n) => routeU(n)))), f.deps);
  assert.equal(r.stage, 'DONE');
  assert.equal(f.agents.filter((a) => a.unit.startsWith('route:')).length, 3);
});

test('PAUSED_BUDGET у v4 лише пишеться в лог, прогін іде далі', async () => {
  const { runDir, store } = await setup();
  const f = makeFake(runDir, { forecast: () => 'прогноз перевищує бюджет' });
  const r = await driveRunV2(v4Input(runDir, catalogOf(['a', 'b', 'c', 'd', 'e', 'f'].map((n) => routeU(n))), { forecastEvery: 1 }), f.deps);
  assert.equal(r.stage, 'DONE');
  const ev = await events(store);
  assert.ok(ev.some((e) => e.type === 'paused_budget_ignored'));
  assert.ok(!ev.some((e) => e.type === 'paused_budget'));
});
