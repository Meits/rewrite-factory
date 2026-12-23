import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { driveRunV2, STATE_FILE_V2 } from '../src/shell/driver-v2.ts';
import { validateManifest } from '../src/core/manifest.ts';
import type { RouteUnit } from '../src/core/units.ts';
import { MIN, catalogOf, fail, makeFake, manifest, pass, routeU, v4Input } from './v4-fake.ts';

const T0 = Date.parse('2026-12-22T10:00:00Z');
const setup = async () => { const runDir = await mkdtemp(join(tmpdir(), 'rf-h2-')); await mkdir(join(runDir, 'store'), { recursive: true }); return { runDir, store: join(runDir, 'store') }; };
const events = async (store: string) => (await readFile(join(store, 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string; data: Record<string, any> });
/** Сторінка з n станами: розмір для вибору пілота. */
const sized = (name: string, n: number): RouteUnit => ({ ...(routeU(name) as RouteUnit), states: Array.from({ length: n }, (_, i) => ({ id: `s${i}` })) as unknown as RouteUnit['states'] });
const unitAgentOrder = (f: ReturnType<typeof makeFake>) => f.agents.map((a) => a.unit);

test('H2.3: стіна BUILD раніше на integrationReserveMs, подія integration_reserve з числами', async () => {
  const { runDir, store } = await setup();
  const f = makeFake(runDir, { clock: { t: T0 }, sessionMs: 45 * MIN });
  const names = ['p1', 'p2', 'p3', 'p4'];
  const deadlineMs = T0 + 4 * 60 * MIN;
  // Без резерву стіна на 185-й хв (p5 би стартувала); з резервом 45 хв стіна на 140-й.
  await driveRunV2(v4Input(runDir, catalogOf(names.map((n) => routeU(n))), { deadlineMs, agentTimeoutMs: 30 * MIN, fixMinRemainingMs: 600 * MIN, integrationReserveMs: 45 * MIN }), f.deps);
  assert.deepEqual(f.agents.map((a) => (a.at - T0) / MIN), [0, 45, 90, 135]);
  const ev = (await events(store)).find((e) => e.type === 'integration_reserve')!;
  assert.equal(ev.data.reserveMs, 45 * MIN);
  assert.equal(ev.data.wallAt, new Date(deadlineMs - 100 * MIN).toISOString());
});

test('H2.3: резерв з manifest.budget і типове значення 15 хв; валідація', async () => {
  const { runDir, store } = await setup();
  const f = makeFake(runDir, { clock: { t: T0 } });
  await driveRunV2(v4Input(runDir, catalogOf([routeU('p')]), { deadlineMs: T0 + 600 * MIN }), f.deps);
  assert.equal((await events(store)).find((e) => e.type === 'integration_reserve')!.data.reserveMs, 15 * MIN);
  const bad = validateManifest({ ...manifest, budget: { ...manifest.budget, integrationReserveMs: -1 } });
  assert.equal(bad.ok, false);
  assert.equal(validateManifest({ ...manifest, budget: { ...manifest.budget, integrationReserveMs: 1000 } }).ok, true);
});

test('H2.4: пілот: найменша, медіанна, найбільша йдуть першими; решта після прийняття всіх', async () => {
  const { runDir, store } = await setup();
  const f = makeFake(runDir, {});
  const pages = [sized('a', 5), sized('b', 1), sized('c', 9), sized('d', 3), sized('e', 7)];
  await driveRunV2(v4Input(runDir, catalogOf(pages), { pilot: 3 }), f.deps);
  const order = unitAgentOrder(f).filter((u) => u.startsWith('route:'));
  assert.deepEqual(order.slice(0, 3).sort(), ['route:a', 'route:b', 'route:c']);
  const ev = await events(store);
  assert.deepEqual(ev.find((e) => e.type === 'pilot_start')!.data.units.slice().sort(), ['route:a', 'route:b', 'route:c']);
  const iPassed = ev.findIndex((e) => e.type === 'pilot_passed');
  assert.ok(iPassed >= 0);
  const firstMass = ev.findIndex((e) => e.type === 'slice_round' && ['route:d', 'route:e'].includes(e.data.sliceId));
  assert.ok(firstMass > iPassed, 'масова роздача лише після pilot_passed');
});

test('H2.4: пілотна сторінка вичерпала раунди: STOPPED з причиною, решта не стартує', async () => {
  const { runDir, store } = await setup();
  const f = makeFake(runDir, { results: { 'route:b': [[fail('G3', ['червоний'])]] } });
  const pages = [sized('a', 5), sized('b', 1), sized('c', 9), sized('d', 3), sized('e', 7)];
  const r = await driveRunV2(v4Input(runDir, catalogOf(pages), { pilot: 3 }), f.deps);
  assert.equal(r.state, 'STOPPED');
  assert.match(r.waitingFor ?? '', /пілот не пройшов: route:b, G3/);
  assert.ok(!unitAgentOrder(f).some((u) => u === 'route:d' || u === 'route:e'));
  assert.ok((await events(store)).some((e) => e.type === 'pilot_failed' && e.data.unit === 'route:b'));
});

test('H2.4: перезапуск не повторює пройдений пілот; --pilot 0 вимикає', async () => {
  const { runDir, store } = await setup();
  const pages = [sized('a', 5), sized('b', 1), sized('c', 9), sized('d', 3)];
  const f1 = makeFake(runDir, {});
  await driveRunV2(v4Input(runDir, catalogOf(pages), { pilot: 3, onlyUnits: ['route:a', 'route:b', 'route:c'] }), f1.deps);
  const st = JSON.parse(await readFile(join(store, STATE_FILE_V2), 'utf8')) as { v4: { pilot: { passed: boolean } } };
  assert.equal(st.v4.pilot.passed, true);
  const f2 = makeFake(runDir, {});
  await driveRunV2(v4Input(runDir, catalogOf(pages), { pilot: 3 }), f2.deps);
  const all = await events(store);
  assert.equal(all.filter((e) => e.type === 'pilot_start').length, 1);
  assert.equal(all.filter((e) => e.type === 'pilot_passed').length, 1);

  const other = await setup();
  const f3 = makeFake(other.runDir, {});
  await driveRunV2(v4Input(other.runDir, catalogOf(pages), { pilot: 0 }), f3.deps);
  assert.ok(!(await events(other.store)).some((e) => e.type.startsWith('pilot_')));
});

test('H2.2: на старті драйвер викликає reapOrphans і пише orphans_reaped', async () => {
  const { runDir, store } = await setup();
  const f = makeFake(runDir, {});
  f.deps.reapOrphans = async () => ({ killed: [{ pid: 9, cmd: 'static-server.mjs' }], containers: ['rf-eval-aa'] });
  await driveRunV2(v4Input(runDir, catalogOf([routeU('p')])), f.deps);
  const ev = (await events(store)).find((e) => e.type === 'orphans_reaped')!;
  assert.deepEqual(ev.data.containers, ['rf-eval-aa']);
});

test('H2.2: збій reapOrphans не валить прогін, а лишає подію', async () => {
  const { runDir, store } = await setup();
  const f = makeFake(runDir, {});
  f.deps.reapOrphans = async () => { throw new Error('docker rm: boom'); };
  const r = await driveRunV2(v4Input(runDir, catalogOf([routeU('p')])), f.deps);
  assert.equal(r.stage, 'DONE');
  assert.ok((await events(store)).some((e) => e.type === 'orphans_reap_failed'));
});
