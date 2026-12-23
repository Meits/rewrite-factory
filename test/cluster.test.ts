import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clusterFailures, failuresFromResults, refOfEvidence, FALLBACK_OWNER, type Failure } from '../src/core/cluster.ts';

const f = (unitId: string, gate: string, component?: string): Failure => ({ unitId, gate, ...(component === undefined ? {} : { component }), evidence: [`${unitId} ${gate}`] });
const owners: Record<string, string> = { sidebar: 'shared-ui', rollup: 'context:time' };

const cases: { name: string; input: Failure[]; clusters: { id: string; owner: string; size: number; affected: string[] }[] }[] = [
  { name: 'один компонент у різних маршрутах = один кластер', input: [f('route:a', 'G5', 'sidebar'), f('route:b', 'G5', 'sidebar'), f('route:a', 'G5', 'sidebar')],
    clusters: [{ id: 'G5:sidebar', owner: 'shared-ui', size: 3, affected: ['route:a', 'route:b'] }] },
  { name: 'різні ворота того самого компонента = різні кластери', input: [f('route:a', 'G5', 'sidebar'), f('route:a', 'G7', 'sidebar')],
    clusters: [{ id: 'G5:sidebar', owner: 'shared-ui', size: 1, affected: ['route:a'] }, { id: 'G7:sidebar', owner: 'shared-ui', size: 1, affected: ['route:a'] }] },
  { name: 'невідомий компонент і невідомий власник йдуть на shared-ui', input: [f('route:a', 'G4'), f('route:b', 'G3', 'mystery')],
    clusters: [{ id: 'G3:mystery', owner: FALLBACK_OWNER, size: 1, affected: ['route:b'] }, { id: 'G4:unknown', owner: FALLBACK_OWNER, size: 1, affected: ['route:a'] }] },
  { name: 'більші кластери першими, власник з таблиці', input: [f('c', 'G4', 'rollup'), f('route:a', 'G5', 'sidebar'), f('route:b', 'G5', 'sidebar')],
    clusters: [{ id: 'G5:sidebar', owner: 'shared-ui', size: 2, affected: ['route:a', 'route:b'] }, { id: 'G4:rollup', owner: 'context:time', size: 1, affected: ['c'] }] },
  { name: 'порожній вхід', input: [], clusters: [] },
];
for (const c of cases) {
  test(`clusterFailures: ${c.name}`, () => {
    const got = clusterFailures(c.input, (comp) => owners[comp]);
    assert.deepEqual(got.map((x) => ({ id: x.id, owner: x.owner, size: x.failures.length, affected: [...x.affected] })), c.clusters);
  });
}

const refs: [string, { hostTag?: string; file?: string }][] = [
  ['елемент <app-sidebar class="x"> зсунуто на 4px', { hostTag: 'app-sidebar' }],
  ['web/src/app/shared/sidebar.component.ts: різниця', { file: 'web/src/app/shared/sidebar.component.ts' }],
  ['<div> без дефіса і без файлу', {}],
];
for (const [line, ref] of refs) test(`refOfEvidence: ${line.slice(0, 40)}`, () => assert.deepEqual(refOfEvidence(line), ref));

test('failuresFromResults: PASS і NEVER_RAN пропускаються, рядки з посиланням дають окремі збої', () => {
  const sha = 's';
  const out = failuresFromResults('route:a', [
    { gate: 'G2', status: 'PASS', sha, evidence: ['ok'] },
    { gate: 'G5', status: 'FAIL', sha, evidence: ['<app-nav> зсув', 'web/src/app/x/y.ts: розбіжність', 'загальний рядок'] },
    { gate: 'G7', status: 'FAIL', sha, evidence: ['без посилань'] },
    { gate: 'GR', status: 'NEVER_RAN', sha, evidence: ['немає еталона'] },
  ], (r) => r.hostTag ?? r.file ?? `${r.gate}-owner`);
  assert.deepEqual(out.map((x) => [x.gate, x.component]), [['G5', 'app-nav'], ['G5', 'web/src/app/x/y.ts'], ['G7', 'G7-owner']]);
});
