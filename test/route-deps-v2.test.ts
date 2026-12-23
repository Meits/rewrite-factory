import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeDepsByUse } from '../src/shell/control-v2.ts';
import type { Unit } from '../src/core/units.ts';

const route = (id: string, dependsOn: string[], contexts: string[] = []): Unit => ({ id, kind: 'route', routeId: id, route: `/${id}`, primaryRole: 'a', roles: [], states: [], contexts, owns: [], dependsOn });
const ctx = (id: string): Unit => ({ id, kind: 'context', name: id, mode: 'pragmatic', sources: [], owns: [], tables: [], tests: [], exchanges: [], dependsOn: ['foundation'] });
const base: Unit[] = [
  { id: 'foundation', kind: 'foundation', owns: [], dependsOn: [] }, ctx('context:a'), ctx('context:b'),
  { id: 'shared-ui', kind: 'shared-ui', sources: [], anchorRoutes: [], owns: [], dependsOn: ['foundation'] },
];

const CASES: readonly { name: string; deps: string[]; contexts: string[]; expected: string[] }[] = [
  { name: 'модуль, з яким працює сторінка, лишається; чужий знімається', deps: ['foundation', 'context:a', 'context:b', 'shared-ui'], contexts: ['a'], expected: ['foundation', 'context:a', 'shared-ui'] },
  { name: 'contexts з префіксом теж розпізнаються', deps: ['foundation', 'context:b'], contexts: ['context:b'], expected: ['foundation', 'context:b'] },
  { name: 'без модулів: лише каркас і спільний інтерфейс', deps: ['foundation', 'context:a', 'shared-ui'], contexts: [], expected: ['foundation', 'shared-ui'] },
  { name: 'залежність від іншого маршруту лишається', deps: ['foundation', 'route:q'], contexts: [], expected: ['foundation', 'route:q'] },
];
for (const c of CASES) {
  test(`залежності маршруту: ${c.name}`, () => {
    const out = routeDepsByUse([...base, route('route:q', ['foundation']), route('route:p', c.deps, c.contexts)]);
    assert.deepEqual(out.find((u) => u.id === 'route:p')!.dependsOn, c.expected);
  });
}

test('не-маршрути не змінюються', () => {
  assert.deepEqual(routeDepsByUse(base), base);
});
