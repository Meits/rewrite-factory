import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickFair } from '../src/core/run-machine-v2.ts';
import type { Unit } from '../src/core/units.ts';

const u = (id: string): Unit => ({ id, kind: id.split(':')[0], dependsOn: [] } as unknown as Unit);
const ids = (xs: readonly Unit[]): string[] => xs.map((x) => x.id);

const cases: [string, string[], string[], number, string[]][] = [
  ['контексти першими в каталозі не забирають усі слоти', ['context:a', 'context:b', 'context:c', 'route:x', 'route:y'], [], 4, ['context:a', 'route:x', 'context:b', 'route:y']],
  ['слот дістає вид із меншим навантаженням', ['context:c', 'route:y'], ['context:a', 'context:b', 'route:x'], 4, ['route:y']],
  ['один вид: усі слоти йому', ['route:a', 'route:b', 'route:c'], [], 2, ['route:a', 'route:b']],
  ['запущені не стартують удруге', ['route:a', 'route:b'], ['route:a'], 4, ['route:b']],
  ['слотів немає', ['route:a'], ['context:a', 'context:b'], 2, []],
];
for (const [name, ready, running, slots, want] of cases) {
  test(`pickFair: ${name}`, () => {
    const run = running.map(u);
    assert.deepEqual(ids(pickFair([...run, ...ready.map(u)].filter((x, i, a) => a.findIndex((y) => y.id === x.id) === i), run, slots)), want);
  });
}
