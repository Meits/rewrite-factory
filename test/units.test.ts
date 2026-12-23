import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expandRoute, toV1View, expandedKeys, validateCatalogV2, type RouteUnit, type CatalogV2 } from '../src/core/units.ts';

const route = (over: Partial<RouteUnit> = {}): RouteUnit => ({
  id: 'route:app-home', kind: 'route', routeId: 'app-home', route: '/app/home', primaryRole: 'admin',
  roles: [{ role: 'admin', expect: 'render' }, { role: 'owner', expect: 'render', states: ['load', 'menu'] }, { role: 'employee', expect: 'denied' }],
  states: [{ id: 'load', actions: [] }, { id: 'menu', actions: [{ type: 'click', selector: '#m' }], maxWidth: 768 }],
  contexts: [], owns: [], dependsOn: [], ...over,
});

test('expandRoute: id зрізу = роль.маршрут, denied не потрапляє у v1', () => {
  assert.deepEqual(expandRoute(route()).map((s) => s.id), ['admin.app-home', 'owner.app-home']);
});

test('expandRoute: стани беруться за списком ролі, за замовчуванням лише load', () => {
  const [a, o] = expandRoute(route());
  assert.deepEqual(a!.states.map((s) => s.id), ['load']);
  assert.deepEqual(o!.states.map((s) => s.id), ['load', 'menu']);
});

test('expandRoute: посилання на невідомий стан = помилка', () => {
  assert.throws(() => expandRoute(route({ roles: [{ role: 'admin', expect: 'render', states: ['nope'] }] })), /nope/);
});

test('expandRoute: volatile одиниці переходить у кожен зріз', () => {
  assert.ok(expandRoute(route({ volatile: ['.clock'] })).every((s) => s.volatile?.[0] === '.clock'));
});

const cases: { name: string; actions: { type: string; selector?: string; value?: string }[]; inView: boolean }[] = [
  { name: 'click лишається у v1-вигляді', actions: [{ type: 'click', selector: '#a' }], inView: true },
  { name: 'fill виключається з v1-вигляду', actions: [{ type: 'fill', selector: '#a', value: 'x' }], inView: false },
  { name: 'select виключається з v1-вигляду', actions: [{ type: 'select', selector: '#a', value: 'x' }], inView: false },
];
for (const c of cases) {
  test(`toV1View: ${c.name}`, () => {
    const u = route({ roles: [{ role: 'admin', expect: 'render', states: ['s'] }], states: [{ id: 's', actions: c.actions as never }] });
    const v = toV1View({ version: 2, units: [u] });
    assert.equal(v.slices.length, c.inView ? 1 : 0);
  });
}

test('expandedKeys: maxWidth відсікає широкі ключі', () => {
  const cat: CatalogV2 = { version: 2, units: [route()] };
  const keys = expandedKeys(cat, [1440, 768]);
  assert.deepEqual(keys.sort(), ['admin.app-home:load:1440', 'admin.app-home:load:768', 'owner.app-home:load:1440', 'owner.app-home:load:768', 'owner.app-home:menu:768']);
});

test('validateCatalogV2: дубль id, невідомий kind і висяча залежність', () => {
  const bad = validateCatalogV2({ version: 2, units: [{ id: 'a', kind: 'route', dependsOn: ['zz'] }, { id: 'a', kind: 'x' }] });
  assert.equal(bad.ok, false);
  if (!bad.ok) { assert.match(bad.errors.join('|'), /дубль/); assert.match(bad.errors.join('|'), /невідомий kind/); assert.match(bad.errors.join('|'), /zz/); }
  assert.equal(validateCatalogV2({ version: 2, units: [{ id: 'a', kind: 'foundation', dependsOn: [] }] }).ok, true);
});
