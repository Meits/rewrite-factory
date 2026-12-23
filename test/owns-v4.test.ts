import { patternRouteOf } from '../src/profiles/pairs/nextjs__laravel-angular/routes.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageOwnsV4 } from '../src/profiles/owns-laravel-angular.ts';
import { routeEntryOf } from '../src/profiles/pairs/nextjs__laravel-angular/routes.ts';
import { withV4Owns } from '../src/shell/control-v2.ts';
import type { Unit } from '../src/core/units.ts';

const CASES: readonly { routeId: string; route: string; slug: string; cls: string; owns: string[] }[] = [
  { routeId: 'app-employee-1-stats', route: '/app/employee/[id]/stats', slug: 'app-employee-id-stats', cls: 'AppEmployeeIdStatsPage', owns: [
    'web/src/app/pages/app-employee-1-stats/**', 'web/src/app/routes/app-employee-id-stats/**', 'api/app/Pages/AppEmployee1Stats/**',
    'api/routes/pages/app-employee-1-stats.php', 'api/tests/Feature/Pages/AppEmployee1Stats/**', 'api/tests/Unit/Pages/AppEmployee1Stats/**'] },
  { routeId: 'stats', route: '/stats', slug: 'stats', cls: 'StatsPage', owns: [
    'web/src/app/pages/stats/**', 'web/src/app/routes/stats/**', 'api/app/Pages/Stats/**', 'api/routes/pages/stats.php', 'api/tests/Feature/Pages/Stats/**', 'api/tests/Unit/Pages/Stats/**'] },
  { routeId: 'root', route: '/', slug: 'root', cls: 'RootPage', owns: [
    'web/src/app/pages/root/**', 'web/src/app/routes/root/**', 'api/app/Pages/Root/**', 'api/routes/pages/root.php', 'api/tests/Feature/Pages/Root/**', 'api/tests/Unit/Pages/Root/**'] },
];

for (const c of CASES) {
  test(`власність v4: ${c.routeId}`, () => {
    const e = routeEntryOf(c.route);
    assert.equal(e.slug, c.slug);
    assert.equal(e.cls, c.cls);
    assert.equal(e.file, `web/src/app/routes/${c.slug}/${c.slug}.page.ts`);
    assert.deepEqual(pageOwnsV4(c.routeId, e.slug), c.owns);
  });
}

test('withV4Owns міняє лише маршрути', () => {
  const units: Unit[] = [
    { id: 'foundation', kind: 'foundation', owns: ['x/**'], dependsOn: [] },
    { id: 'route:stats', kind: 'route', routeId: 'stats', route: '/stats', primaryRole: 'a', roles: [], states: [], contexts: [], owns: ['old/**'], dependsOn: [] },
  ];
  const out = withV4Owns(units);
  assert.deepEqual(out[0], units[0]);
  assert.deepEqual((out[1] as Extract<Unit, { kind: 'route' }>).owns, pageOwnsV4('stats', 'stats'));
});

const PATTERNS = ['/app/employee', '/app/employee/[id]', '/app/employee/[id]/stats', '/app/employee/new', '/stats', '/stats/[key]'];
const PATTERN_CASES: readonly (readonly [string, string])[] = [
  ['/app/employee/1/stats', '/app/employee/[id]/stats'],
  ['/app/employee/2', '/app/employee/[id]'],
  ['/app/employee/new', '/app/employee/new'],
  ['/app/employee', '/app/employee'],
  ['/stats', '/stats'],
  ['/app/unknown/1', '/app/unknown/1'],
];
for (const [route, want] of PATTERN_CASES) {
  test(`patternRouteOf: ${route} → ${want}`, () => assert.equal(patternRouteOf(route, PATTERNS), want));
}

test('withV4Owns: вхід з шаблону, дубль шаблону прибирається разом із залежністю на нього', () => {
  const route = (id: string, r: string) => ({ id: `route:${id}`, kind: 'route', routeId: id, route: r, primaryRole: 'superadmin', roles: [], states: [], contexts: [], owns: [], dependsOn: [] });
  const units = [route('app-employee-1', '/app/employee/1'), route('app-employee-2', '/app/employee/2'), { id: 'integration', kind: 'integration', dependsOn: ['route:app-employee-1', 'route:app-employee-2'] }] as never;
  const out = withV4Owns(units, PATTERNS) as unknown as { id: string; entryRoute?: string; owns?: string[]; dependsOn: string[] }[];
  assert.deepEqual(out.map((u) => u.id), ['route:app-employee-1', 'integration']);
  assert.equal(out[0]!.entryRoute, '/app/employee/[id]');
  assert.ok(out[0]!.owns!.includes('web/src/app/routes/app-employee-id/**'));
  assert.deepEqual(out[1]!.dependsOn, ['route:app-employee-1']);
});
