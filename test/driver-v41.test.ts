import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { driveRunV2, STATE_FILE_V2 } from '../src/shell/driver-v2.ts';
import { MIN, catalogOf, makeFake, routeU, v4Input } from './v4-fake.ts';

const T0 = Date.parse('2026-12-22T10:00:00Z');
const setup = async () => { const runDir = await mkdtemp(join(tmpdir(), 'rf-drv41-')); await mkdir(join(runDir, 'store'), { recursive: true }); return { runDir, store: join(runDir, 'store') }; };
const events = async (store: string) => (await readFile(join(store, 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
const statusOf = async (store: string) => (JSON.parse(await readFile(join(store, STATE_FILE_V2), 'utf8')) as { units: Record<string, { state: { status: string } }> }).units;
const unit = (status: string, rounds = 1) => ({ state: { status, rounds }, everAccepted: false, merged: false, history: [] });
const seed = (store: string, units: Record<string, ReturnType<typeof unit>>) =>
  writeFile(join(store, STATE_FILE_V2), JSON.stringify({ stage: 'BUILD', units: { foundation: { ...unit('ACCEPTED'), everAccepted: true, merged: true }, ...units }, clusters: {}, failures: [], accepted: 0, lastForecastAt: 0 }));

test('A1: подія merge зі STALE містить reason', async () => {
  const { runDir, store } = await setup();
  const f = makeFake(runDir, { rebase: (ws) => (ws.unitId === 'route:p' ? { ok: false, conflictFiles: ['a.ts'] } : { ok: true, head: 'b' }) });
  await driveRunV2(v4Input(runDir, catalogOf([routeU('p')])), f.deps);
  const merges = (await events(store)).filter((e) => e.type === 'merge' && e.data.unitId === 'route:p');
  assert.ok(merges.length > 0, JSON.stringify((await events(store)).map((e) => e.type)));
  assert.ok(merges.every((e) => e.data.status !== 'MERGED' && typeof e.data.reason === 'string' && e.data.reason.length > 0), JSON.stringify(merges));
});

test('A2: gating на старті після стіни оцінюється без сесії виконавця, не паркується', async () => {
  const { runDir, store } = await setup();
  await seed(store, { 'route:p': unit('gating', 2) });
  const f = makeFake(runDir, { clock: { t: T0 } });
  await driveRunV2(v4Input(runDir, catalogOf([routeU('p')]), { deadlineMs: T0 + 30 * MIN }), f.deps);
  assert.ok(f.evals.includes('route:p'), 'evaluate викликано');
  assert.equal(f.agents.filter((a) => a.unit === 'route:p').length, 0, 'сесії виконавця немає');
  assert.equal((await statusOf(store))['route:p']!.state.status, 'ACCEPTED');
  assert.ok(!(await events(store)).some((e) => e.type === 'slice_parked' && e.data.sliceId === 'route:p'));
});

test('A2: незапущена одиниця після стіни, як і раніше, паркується', async () => {
  const { runDir, store } = await setup();
  await seed(store, { 'route:p': unit('todo', 0) });
  const f = makeFake(runDir, { clock: { t: T0 } });
  await driveRunV2(v4Input(runDir, catalogOf([routeU('p')]), { deadlineMs: T0 + 30 * MIN, fixMinRemainingMs: 60 * MIN }), f.deps);
  assert.equal((await statusOf(store))['route:p']!.state.status, 'parked');
});

test('A3: parked із гілкою, вже злитою в main, стає ACCEPTED з merged_externally', async () => {
  const { runDir, store } = await setup();
  await seed(store, { 'route:a': unit('parked', 2), 'route:b': unit('parked', 2) });
  const f = makeFake(runDir, { merged: ['route:a'] });
  await driveRunV2(v4Input(runDir, catalogOf([routeU('a'), routeU('b')])), f.deps);
  const ev = (await events(store)).filter((e) => e.type === 'merged_externally');
  assert.deepEqual(ev.map((e) => e.data.unitId), ['route:a']);
  const st = await statusOf(store);
  assert.equal(st['route:a']!.state.status, 'ACCEPTED');
  assert.equal(st['route:b']!.state.status, 'parked');
});

const seedAt = (store: string, stage: string, units: Record<string, unknown>, v4?: Record<string, unknown>) =>
  writeFile(join(store, STATE_FILE_V2), JSON.stringify({ stage, ...(v4 ? { v4 } : {}), units: { foundation: { ...unit('ACCEPTED'), everAccepted: true, merged: true }, ...units }, clusters: {}, failures: [], accepted: 0, lastForecastAt: 0 }));
const mergedUnit = { ...unit('ACCEPTED'), everAccepted: true, merged: true };

test('F1: ACCEPTED, але не злита одиниця доводиться до злиття без повторної оцінки', async () => {
  const { runDir, store } = await setup();
  await seed(store, { 'route:p': { ...unit('ACCEPTED'), everAccepted: true, merged: false } });
  const f = makeFake(runDir);
  await driveRunV2(v4Input(runDir, catalogOf([routeU('p')])), f.deps);
  const merges = (await events(store)).filter((e) => e.type === 'merge' && e.data.unitId === 'route:p');
  assert.deepEqual(merges.map((e) => e.data.status), ['MERGED']);
  assert.ok(!f.evals.includes('route:p'), 'повторної оцінки немає');
  assert.equal(f.agents.filter((a) => a.unit === 'route:p').length, 0);
});

test('F1: ACCEPTED, чия гілка вже в main, лише позначається злитою', async () => {
  const { runDir, store } = await setup();
  await seed(store, { 'route:p': { ...unit('ACCEPTED'), everAccepted: true, merged: false } });
  const f = makeFake(runDir, { merged: ['route:p'] });
  await driveRunV2(v4Input(runDir, catalogOf([routeU('p')])), f.deps);
  const ev = await events(store);
  assert.ok(ev.some((e) => e.type === 'merged_externally' && e.data.unitId === 'route:p'));
  assert.ok(!ev.some((e) => e.type === 'merge' && e.data.unitId === 'route:p'));
});

test('F2: на RELEASE_REVIEW після зміни main стадія повертається на INTEGRATION і main оцінюється знову', async () => {
  const { runDir, store } = await setup();
  await seedAt(store, 'RELEASE_REVIEW', { 'route:p': mergedUnit }, { integrationEvaluated: true, fixDone: true, integrationHead: 'm0' });
  const f = makeFake(runDir);
  f.deps.workspace.mainRef = async () => 'm9';
  await driveRunV2(v4Input(runDir, catalogOf([routeU('p')])), f.deps);
  const stale = (await events(store)).find((e) => e.type === 'integration_stale');
  assert.deepEqual(stale?.data, { evaluated: 'm0', head: 'm9' });
  assert.ok(f.evals.includes('integration'), 'evaluate(integration) викликано');
});

test('F2: main не змінився з часу оцінки INTEGRATION: стадія не повертається', async () => {
  const { runDir, store } = await setup();
  await seedAt(store, 'RELEASE_REVIEW', { 'route:p': mergedUnit }, { integrationEvaluated: true, fixDone: true, integrationHead: 'm0' });
  const f = makeFake(runDir);
  await driveRunV2(v4Input(runDir, catalogOf([routeU('p')])), f.deps);
  assert.ok(!(await events(store)).some((e) => e.type === 'integration_stale'));
  assert.ok(!f.evals.includes('integration'));
});

test('F3: одиниця стану поза каталогом стає dropped, DAG її не чекає, status рахує окремо', async () => {
  const { runDir, store } = await setup();
  await seed(store, { 'route:gone': unit('todo', 0) });
  const f = makeFake(runDir);
  await driveRunV2(v4Input(runDir, catalogOf([routeU('p')])), f.deps);
  const raw = JSON.parse(await readFile(join(store, STATE_FILE_V2), 'utf8')) as { units: Record<string, { dropped?: boolean; state: { status: string } }> };
  assert.equal(raw.units['route:gone']!.dropped, true);
  assert.equal(raw.units['route:gone']!.state.status, 'todo');
  assert.deepEqual((await events(store)).filter((e) => e.type === 'unit_dropped').map((e) => e.data), [{ unitId: 'route:gone', reason: 'немає в каталозі' }]);
  assert.equal(raw.units['route:p']!.state.status, 'ACCEPTED');
  const { collectStatus, formatStatus } = await import('../src/shell/status-cli.ts');
  const v = await collectStatus(runDir, Date.now(), 0);
  assert.equal(v!.counts.dropped, 1); assert.equal(v!.counts.todo, 0);
  assert.match(formatStatus(v!), /dropped 1/);
});

test('F4: сесія виконавця без подій довша за вікно наглядача: пульс lastWorkAt оновлюється таймером', async () => {
  const { runDir, store } = await setup();
  const f = makeFake(runDir);
  const t0 = f.clock.t;
  const run = f.deps.agentFor;
  f.deps.agentFor = (m, d) => ({ run: async (req) => { for (let i = 0; i < 8; i++) { f.clock.t += 100; await new Promise((r) => setTimeout(r, 100)); } return run(m, d).run(req); } });
  const p = driveRunV2(v4Input(runDir, catalogOf([routeU('p')]), { heartbeatMs: 100 }), f.deps);
  await new Promise((r) => setTimeout(r, 500));
  const mid = JSON.parse(await readFile(join(store, 'run-progress.json'), 'utf8')) as { lastWorkAt: string };
  await p;
  assert.ok(Date.parse(mid.lastWorkAt) - t0 >= 300, `пульс просунувся під час сесії без подій: +${Date.parse(mid.lastWorkAt) - t0} мс`);
});
