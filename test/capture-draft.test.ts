import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeDraftSlices } from '../src/shell/capture-stage.ts';

const sl = (id: string, route: string) => ({ id, route, states: [{ id: 'load', actions: [] as never[] }] });

test('частковий запуск зливається з чернеткою: чужі зрізи лишаються, повторні заміщуються за id', () => {
  const previous = [sl('admin.a', '/a'), sl('admin.b', '/b'), sl('owner.a', '/a')];
  const merged = mergeDraftSlices(previous, [sl('admin.b', '/b2'), sl('manager.a', '/a')]);
  assert.deepEqual(merged.map((s) => s.id), ['admin.a', 'owner.a', 'admin.b', 'manager.a']);
  assert.equal(merged.find((s) => s.id === 'admin.b')!.route, '/b2');
});

test('порожня попередня чернетка: результат = нові зрізи', () => {
  assert.deepEqual(mergeDraftSlices([], [sl('x.a', '/a')]).map((s) => s.id), ['x.a']);
});
