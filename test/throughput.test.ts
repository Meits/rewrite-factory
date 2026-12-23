import { test } from 'node:test';
import assert from 'node:assert/strict';
import { costVerdict, historyFromEvents, kindOfId, projectCost, FIXED_MS, PRIORS, type History } from '../src/core/throughput.ts';
import { dagWidth, dependentsOf, progressStateOf, readyUnits, transitionStage, validateDag, type StageV2 } from '../src/core/run-machine-v2.ts';
import type { CatalogV2, Unit } from '../src/core/units.ts';

const route = (id: string, dependsOn: string[] = ['foundation']): Unit => ({ id: `route:${id}`, kind: 'route', routeId: id, route: `/${id}`, primaryRole: 'a', roles: [], states: [], contexts: [], owns: [], dependsOn });
const ctx = (id: string, dependsOn: string[] = ['foundation']): Unit => ({ id: `context:${id}`, kind: 'context', name: id, mode: 'pragmatic', sources: [], owns: [], tables: [], tests: [], exchanges: [], dependsOn });
const catalog = (units: Unit[]): CatalogV2 => ({ version: 2, units: [{ id: 'foundation', kind: 'foundation', owns: [], dependsOn: [] }, ...units, { id: 'integration', kind: 'integration', dependsOn: units.map((u) => u.id) }] });
const empty: History = { rounds: [], units: [] };
const MIN = 60_000;

test('projectCost: без історії береться апріор; ширина пулу обмежує паралелізм', () => {
  const c = catalog([ctx('a'), ctx('b'), route('x'), route('y'), route('z')]);
  const narrow = projectCost(empty, c, { agents: 1, evals: 2 });
  const wide = projectCost(empty, c, { agents: 4, evals: 2 });
  assert.ok(narrow.rows.every((r) => r.source === 'prior'));
  assert.ok(wide.p50 < narrow.p50, 'більше агентів = швидше');
  const fixed = Object.values(FIXED_MS).reduce((a, b) => a + b, 0);
  // контексти: N=2, r=2, e+g=32.5хв, ширина min(1,2)=1 → 130 хв; маршрути: 3·2·5.3=31.8 хв
  const ctxRow = narrow.rows.find((r) => r.kind === 'context')!;
  assert.equal(Math.round(ctxRow.t50 / MIN), Math.round((2 * 2 * (PRIORS.context.e + PRIORS.context.g)) / MIN));
  assert.ok(narrow.p50 > fixed && narrow.p90 > narrow.p50);
});

test('projectCost: оцінки (g) можуть бути вужчим місцем, ніж агенти', () => {
  const c = catalog(Array.from({ length: 8 }, (_, i) => route(`r${i}`)));
  const a = projectCost(empty, c, { agents: 8, evals: 1 }).rows[0]!;
  const b = projectCost(empty, c, { agents: 8, evals: 8 }).rows[0]!;
  assert.equal(Math.round(a.t50), Math.round(8 * 2 * PRIORS.route.g), 'один потік оцінок: N·r·g');
  assert.ok(b.t50 < a.t50);
});

test('projectCost: з ≥5 спостережень береться історія', () => {
  const h: History = { rounds: Array.from({ length: 5 }, () => ({ unitId: 'route:x', eMs: 10 * MIN, gMs: 2 * MIN })), units: Array.from({ length: 5 }, () => ({ unitId: 'route:x', rounds: 1 })) };
  const row = projectCost(h, catalog([route('x')]), { agents: 4, evals: 2 }).rows[0]!;
  assert.deepEqual([row.source, row.eMs / MIN, row.gMs / MIN, row.r50, row.r90], ['history', 10, 2, 1, 1]);
});

const verdicts: { name: string; p90: number; remaining: number; override?: number; verdict: 'START' | 'REFUSE' }[] = [
  { name: 'вміщається', p90: 2, remaining: 3, verdict: 'START' },
  { name: 'не вміщається', p90: 7, remaining: 2.4, verdict: 'REFUSE' },
  { name: 'budgetOverride піднімає стелю', p90: 7, remaining: 2.4, override: 8, verdict: 'START' },
  { name: 'override вміщує p50, але не p90: старт із прийнятим ризиком', p90: 7, remaining: 2.4, override: 5, verdict: 'START' },
  { name: 'override нижче p50', p90: 7, remaining: 2.4, override: 4, verdict: 'REFUSE' },
];
for (const c of verdicts) {
  test(`costVerdict: ${c.name}`, () => {
    const h = 3_600_000;
    const v = costVerdict({ p50: c.p90 * h * 0.7, p90: c.p90 * h, rows: [] }, c.remaining * h, c.override === undefined ? undefined : { maxMs: c.override * h, by: 'x', at: 'y' });
    assert.equal(v.verdict, c.verdict);
  });
}

test('historyFromEvents: e = час раунду без воріт, g = сума durationMs воріт цієї одиниці; blocked = 3 раунди', () => {
  const t = (s: number) => new Date(Date.UTC(2026, 11, 22, 0, 0, s)).toISOString();
  const h = historyFromEvents([
    { ts: t(0), type: 'slice_round', data: { sliceId: 'route:a' } },
    { ts: t(100), type: 'gate', runId: 'r-route:a', data: { durationMs: 20_000 } },
    { ts: t(100), type: 'gate', runId: 'r-route:other', data: { durationMs: 99_000 } },
    { ts: t(120), type: 'slice_verdict', data: { sliceId: 'route:a', status: 'ACCEPTED' } },
    { ts: t(130), type: 'slice_round', data: { sliceId: 'route:b' } },
    { ts: t(140), type: 'slice_verdict', data: { sliceId: 'route:b', status: 'blocked' } },
  ]);
  assert.deepEqual(h.rounds[0], { unitId: 'route:a', gMs: 20_000, eMs: 100_000 });
  assert.deepEqual(h.units, [{ unitId: 'route:a', rounds: 1 }, { unitId: 'route:b', rounds: 3 }]);
});

test('kindOfId: v1-зрізи і одиниці v2', () => {
  const rows: [string, string][] = [['route:x', 'route'], ['context:y', 'context'], ['scaffold', 'foundation'], ['anon.login', 'route'], ['shared-ui', 'shared-ui'], ['integration', 'integration']];
  for (const [id, k] of rows) assert.equal(kindOfId(id), k, id);
});

const stages: { from: StageV2; ev: Parameters<typeof transitionStage>[1]; to?: StageV2; error?: RegExp }[] = [
  { from: 'PREFLIGHT', ev: { type: 'advance' }, to: 'FOUNDATION' },
  { from: 'BUILD', ev: { type: 'advance' }, to: 'MATRIX' },
  { from: 'MATRIX', ev: { type: 'matrix_green' }, to: 'INTEGRATION' },
  { from: 'BUILD', ev: { type: 'matrix_green' }, error: /лише зі стадії MATRIX/ },
  { from: 'RELEASE_REVIEW', ev: { type: 'advance' }, error: /підтвердження людини/ },
  { from: 'RELEASE_REVIEW', ev: { type: 'advance', humanApproved: true }, to: 'EXPORT' },
  { from: 'EXPORT', ev: { type: 'advance' }, to: 'DONE' },
  { from: 'DONE', ev: { type: 'stop' }, error: /неможливий/ },
  { from: 'CLUSTERS', ev: { type: 'stop' }, to: 'STOPPED' },
];
for (const c of stages) {
  test(`transitionStage: ${c.from} + ${c.ev.type}${c.to ? ' → ' + c.to : ' = помилка'}`, () => {
    if (c.error) assert.throws(() => transitionStage(c.from, c.ev), c.error); else assert.equal(transitionStage(c.from, c.ev), c.to);
  });
}

test('стадії проєктуються на стани v1 для переглядача', () => {
  const rows: [StageV2, string][] = [['FOUNDATION', 'SCAFFOLD'], ['BUILD', 'SLICES'], ['CLUSTERS', 'SLICES'], ['HOLDOUT', 'HOLDOUT'], ['DONE', 'DONE']];
  for (const [s, v1] of rows) assert.equal(progressStateOf(s), v1);
});

test('DAG: цикл і невідома залежність, готові одиниці, залежні, ширина', () => {
  const a = ctx('a'); const b = ctx('b', ['foundation', 'context:a']); const r = route('x', ['foundation', 'context:b']);
  const c = catalog([a, b, r]);
  assert.deepEqual(validateDag(c.units), []);
  assert.match(validateDag([ctx('p', ['context:q']), ctx('q', ['context:p'])]).join(), /цикл/);
  assert.match(validateDag([ctx('p', ['ghost'])]).join(), /ghost/);
  const status = (m: Record<string, string>) => (id: string) => (m[id] ?? 'todo') as never;
  assert.deepEqual(readyUnits(c.units, status({})).map((u) => u.id), ['foundation']);
  assert.deepEqual(readyUnits(c.units, status({ foundation: 'ACCEPTED' })).map((u) => u.id), ['context:a']);
  assert.deepEqual(readyUnits(c.units, status({ foundation: 'ACCEPTED', 'context:a': 'ACCEPTED', 'context:b': 'blocked' })).map((u) => u.id), []);
  assert.deepEqual(dependentsOf(c.units, 'context:a').sort(), ['context:b', 'integration', 'route:x']);
  assert.equal(dagWidth([route('1'), route('2'), route('3')]), 3);
  assert.equal(dagWidth([a, b]), 1);
});
