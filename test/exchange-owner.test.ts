import test from 'node:test';
import assert from 'node:assert/strict';
import { exchangesByUnit } from '../src/core/exchange-owner.ts';

const files = [{ path: 'app/api/a/route.js', route: '/api/a' }, { path: 'app/api/b/[id]/route.js', route: '/api/b/[id]' }, { path: 'app/api/free/route.js', route: '/api/free' }];
const rows = [{ source: 'app/api/a/route.js', unit: 'context:x' }, { source: 'app/api/b/[id]/route.js', unit: 'context:y' }, { source: 'app/api/free/route.js', unit: null }];
const cases: [string, string, string | null][] = [
  ['точний шлях', '/api/a', 'context:x'],
  ['динамічний сегмент', '/api/b/42', 'context:y'],
  ['запит відкидається', '/api/a?from=1', 'context:x'],
  ['маршрут без одиниці', '/api/free', null],
  ['невідомий шлях', '/api/zzz', null],
];
for (const [name, path, unit] of cases) {
  test(`exchangesByUnit: ${name}`, () => {
    const m = exchangesByUnit(files, rows, [{ id: 'e1', path }]);
    if (unit === null) assert.equal(m.size, 0); else assert.deepEqual(m.get(unit), ['e1']);
  });
}
