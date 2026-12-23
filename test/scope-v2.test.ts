import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scopeForUnit } from '../src/shell/scope-v2.ts';
import type { Control } from '../src/gates/context.ts';
import type { Unit, RouteUnit } from '../src/core/units.ts';

const FULL = ['G0', 'G1', 'G2', 'GQ', 'GM', 'GD', 'GO', 'G3', 'G4', 'G4w', 'G5', 'G6', 'G7', 'GA', 'GR', 'G8', 'GS', 'G9'];
const load = { id: 'load', actions: [] };
const control = { dir: '/c', catalog: { version: 1, sweep: undefined, slices: [
  { id: 'admin.app-home', route: '/app/home', states: [load] }, { id: 'owner.app-home', route: '/app/home', states: [load] }, { id: 'admin.app-x', route: '/app/x', states: [load] },
] } } as unknown as Control;

const route: RouteUnit = { id: 'route:app-home', kind: 'route', routeId: 'app-home', route: '/app/home', primaryRole: 'admin',
  roles: [{ role: 'admin', expect: 'render' }, { role: 'owner', expect: 'render' }, { role: 'employee', expect: 'denied' }], states: [load], contexts: [], owns: [], dependsOn: [] };

const units: { name: string; unit: Unit; gates: string[]; advisory?: string[]; slices?: string[]; requireAll: boolean; apiFrom?: string; testIds?: string[] }[] = [
  { name: 'foundation: збірка, якість, відповідність і схема; без UI та G9', unit: { id: 'foundation', kind: 'foundation', owns: [], dependsOn: [] }, gates: ['G0', 'G1', 'G2', 'GQ', 'GD'], advisory: [], slices: [], requireAll: false },
  { name: 'context: бек-ворота і G9, без візуальних; G3 лише з тестами контексту; повноту вимагає INTEGRATION', unit: { id: 'context:T', kind: 'context', name: 'T', mode: 'rich', sources: [], owns: [], tables: [], tests: ['t1', 't2'], exchanges: [], dependsOn: [] }, gates: ['G0', 'G1', 'G2', 'GQ', 'GO', 'G4'], advisory: ['GM', 'G3', 'G9'], slices: [], requireAll: false, testIds: ['t1', 't2'] },
  { name: 'shared-ui: візуальні ворота на опорних маршрутах, без G9 і G4', unit: { id: 'ui:nav', kind: 'shared-ui', sources: [], owns: [], anchorRoutes: ['app-x'], dependsOn: [] }, gates: ['G0', 'G1', 'G2', 'GQ', 'GO'], advisory: ['GM', 'G5', 'G6', 'G7', 'GA', 'G9'], slices: ['admin.app-x'], requireAll: false },
  { name: 'route: лише зрізи ролей render, є GR, немає G4/G9/G8/GS', unit: route, gates: ['G0', 'G1', 'G2', 'GQ', 'GO', 'G5', 'G6', 'G7', 'GA', 'GR'], advisory: ['GM', 'G9'], slices: ['admin.app-home', 'owner.app-home'], requireAll: false },
  { name: 'integration: усе, крім стадії HOLDOUT; усі тести', unit: { id: 'integration', kind: 'integration', dependsOn: [] }, gates: FULL.filter((g) => g !== 'G8' && g !== 'GS'), requireAll: true },
];
for (const c of units) {
  test(`scopeForUnit: ${c.name}`, () => {
    const s = scopeForUnit(c.unit, control, FULL);
    assert.equal(s.apiFrom, c.apiFrom);
    assert.deepEqual([...s.expected], c.gates);
    assert.deepEqual(s.advisory === undefined ? [] : [...s.advisory], c.advisory ?? []);
    assert.equal(s.requireAllTests, c.requireAll);
    assert.deepEqual(s.testIds === undefined ? undefined : [...s.testIds], c.testIds);
    if (c.slices !== undefined) assert.deepEqual(s.control.catalog.slices.map((x) => x.id), c.slices);
  });
}

test('scopeForUnit: ворота, яких немає в full, не з’являються', () => {
  assert.deepEqual([...scopeForUnit(route, control, ['G0', 'G5', 'G9']).expected], ['G0', 'G5']);
});

test('scopeForUnit: маршрут, якого немає в Control, = помилка', () => {
  assert.throws(() => scopeForUnit({ ...route, roles: [{ role: 'ghost', expect: 'render' }] }, control, FULL), /ghost\.app-home/);
  assert.throws(() => scopeForUnit({ id: 'ui:y', kind: 'shared-ui', sources: [], owns: [], anchorRoutes: ['nope'], dependsOn: [] }, control, FULL), /nope/);
});
