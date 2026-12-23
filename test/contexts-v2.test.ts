import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adaptContextsDraft, isT1Draft, routePattern } from '../src/core/contexts-v2.ts';
import { migrateCatalog } from '../src/core/catalog-migrate.ts';
import { checkApproval, deniedCellsOf, loadControlV2, unitScopeOf, v2InputFor } from '../src/shell/control-v2.ts';
import { OWNS_LARAVEL_ANGULAR } from '../src/profiles/owns-laravel-angular.ts';
import type { ContextDraft, Inventory, MappingRow } from '../src/core/inventory.ts';
import type { Catalog } from '../src/core/catalog.ts';
import type { MappingRowInput } from '../src/gates/context.ts';
import { sha256Hex } from '../src/core/hash.ts';

const file = (path: string, kind: string, imports: string[] = [], route?: string) => ({ path, kind: kind as never, lines: 1, sha256: 'x', imports, external: [], ...(route === undefined ? {} : { route }) });
const inventory: Inventory = { version: 1, profile: 'p', counts: {}, files: [
  file('lib/a.js', 'lib'), file('lib/b.js', 'lib', ['lib/a.js']), file('lib/c.js', 'lib', ['lib/b.js']),
  file('app/page.js', 'page', ['lib/a.js', 'components/Nav.js'], '/app/employee/[id]'), file('components/Nav.js', 'ui'),
  file('tests/a.test.js', 'test'), file('tests/b.test.js', 'test'),
] };
const draft: ContextDraft = { version: 1, fallback: 'platform', contexts: [
  { name: 'alpha-ctx', mode: 'rich', seedGlobs: [], modules: ['lib/a.js'], tables: ['t1'] }, { name: 'platform', mode: 'pragmatic', seedGlobs: [], modules: ['lib/b.js', 'lib/c.js'], tables: [] }],
  assignments: [{ module: 'lib/a.js', context: 'alpha-ctx', via: 'seed' }, { module: 'lib/b.js', context: 'platform', via: 'seed' }, { module: 'lib/c.js', context: 'platform', via: 'seed' }] as never,
  tables: [], unassigned: [], seedConflicts: [],
  crossEdges: [{ from: 'platform', to: 'alpha-ctx', count: 30, sample: [] }, { from: 'alpha-ctx', to: 'platform', count: 25, sample: [] }, { from: 'platform', to: 'alpha-ctx', count: 5, sample: [] }] };
const mapping: MappingRow[] = [
  { source: 'tests/a.test.js', kind: 'test', unit: 'context:alpha-ctx', mode: 'executor' }, { source: 'tests/b.test.js', kind: 'test', unit: 'context:platform', mode: 'executor' },
  { source: 'components/Nav.js', kind: 'ui', unit: 'shared-ui', mode: 'executor' }, { source: 'app/page.js', kind: 'page', unit: 'route:employee-id', mode: 'executor' },
];
const tests = [
  { id: 't1', file: 'tests/a.test.js', class: 'behavior', context: 'alpha-ctx' }, { id: 't2', file: 'tests/a.test.js', class: 'source-text', context: 'alpha-ctx' },
  { id: 't3', file: 'tests/b.test.js', class: 'behavior', context: null }, { id: 't4', file: 'tests/zzz.test.js', class: 'behavior', context: null },
];
const v1Routes = [{ routeId: 'app-employee-1', route: '/app/employee/1' }, { routeId: 'app-employee-2', route: '/app/employee/2' }, { routeId: 'login', route: '/login' }];
const adapt = (extra: Partial<Parameters<typeof adaptContextsDraft>[0]> = {}) => adaptContextsDraft({ draft, inventory, tests, mapping, v1Routes, owns: OWNS_LARAVEL_ANGULAR, ...extra });

test('формат T1 відрізняється від формату міграції', () => {
  assert.equal(isT1Draft(draft), true);
  assert.equal(isT1Draft({ contexts: [{ name: 'x', sources: [] }] }), false);
  assert.equal(isT1Draft(null), false);
});

test('routePattern: динамічні сегменти T1 збігаються з конкретними шляхами каталогу', () => {
  const rows: [string, string, boolean][] = [['/app/employee/[id]', '/app/employee/1', true], ['/app/employee/[id]', '/app/employee/1/stats', false], ['/app/settings', '/app/settings', true], ['/', '/', true], ['/a.b', '/aXb', false]];
  for (const [p, path, ok] of rows) assert.equal(routePattern(p).test(path), ok, `${p} ~ ${path}`);
});

test('адаптер: тести контексту (behavior, за більшістю імпортів, інакше за файлом), власність, залежності без циклу, маршрути', () => {
  const a = adapt();
  const by = Object.fromEntries(a.contexts.map((c) => [c.name, c]));
  assert.deepEqual(by['alpha-ctx']!.tests, ['t1']);
  assert.deepEqual(by['platform']!.tests, ['t3'], 't3 без контексту береться з мапінгу файлу; t4 без файлу в мапінгу лишається без власника');
  assert.equal(a.report.testsWithoutContext, 1); assert.equal(a.report.testsViaFileUnit, 1);
  assert.deepEqual(by['alpha-ctx']!.owns, ['api/app/AlphaCtx/**', 'api/tests/AlphaCtx/**', 'api/tests/Feature/AlphaCtx/**', 'api/tests/Unit/AlphaCtx/**', 'api/routes/contexts/alpha-ctx.php']);
  // ребро з більшою вагою береться, зворотне замкнуло б цикл
  assert.deepEqual([by['platform']!.dependsOn, by['alpha-ctx']!.dependsOn], [['alpha-ctx'], []]);
  assert.equal(a.report.droppedEdges.length, 1);
  assert.deepEqual(by['alpha-ctx']!.routes, ['app-employee-1', 'app-employee-2']);
  assert.deepEqual(by['platform']!.routes, []);
});

test('адаптер: поріг залежностей', () => {
  assert.deepEqual(adapt({ dependencyThreshold: 100 }).contexts.map((c) => c.dependsOn), [[], []]);
});

test('адаптований формат читає міграція каталогу: контексти, shared-ui, власність маршрутів, інваріант ключів', () => {
  const v1: Catalog = { version: 1, slices: [
    { id: 'admin.app-employee-1', route: '/app/employee/1', states: [{ id: 'load', actions: [] }] }, { id: 'admin.login', route: '/login', states: [{ id: 'load', actions: [] }] }] };
  const { catalog, report } = migrateCatalog(v1, { employee: { '/app/employee/1': 403 } }, { viewports: [1440], contexts: adapt(), owns: OWNS_LARAVEL_ANGULAR });
  assert.equal(report.v1Keys, report.v2Keys); assert.equal(report.missing.length, 0); assert.equal(report.contextUnits, 2);
  const emp = catalog.units.find((u) => u.id === 'route:app-employee-1')!;
  assert.ok('contexts' in emp && emp.contexts.includes('context:alpha-ctx'));
  assert.deepEqual('owns' in emp ? emp.owns : null, ['web/src/app/pages/app-employee-1/**']);
  assert.ok(emp.dependsOn.includes('shared-ui'));
  const ui = catalog.units.find((u) => u.id === 'shared-ui');
  assert.deepEqual(ui !== undefined && 'anchorRoutes' in ui ? ui.anchorRoutes : null, ['app-employee-1']);
  assert.deepEqual(deniedCellsOf(emp as never), ['employee.app-employee-1:denied:1440']);
});

test('типи T3 сумісні з T1: рядок інвентаря годиться як вхід GM, джерела одиниці беруться з мапінгу', () => {
  const row: MappingRow = mapping[0]!; const asInput: MappingRowInput = row;
  assert.equal(asInput.source, row.source);
  const unit = { id: 'context:platform', kind: 'context', name: 'platform', mode: 'pragmatic', sources: ['lib/b.js'], owns: ['api/app/Platform/**'], tables: [], tests: [], exchanges: [], dependsOn: [] } as const;
  assert.deepEqual(unitScopeOf(unit, mapping), { id: 'context:platform', sources: ['tests/b.test.js'], owns: ['api/app/Platform/**'] });
  assert.deepEqual(unitScopeOf({ id: 'integration', kind: 'integration', dependsOn: [] }, mapping).owns, ['**']);
});

test('Control v2: хеші затвердження, зміна файлу = відмова', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rf-cv2-'));
  await mkdir(dir, { recursive: true });
  const cat = JSON.stringify({ version: 2, units: [{ id: 'foundation', kind: 'foundation', owns: [], dependsOn: [] }] });
  await writeFile(join(dir, 'catalog.json'), cat); await writeFile(join(dir, 'mapping.draft.json'), JSON.stringify(mapping));
  await writeFile(join(dir, 'inventory.json'), JSON.stringify({ files: [{ path: 'a' }] }));
  const cv = await loadControlV2(dir);
  assert.equal(cv.mappingIsDraft, true);
  const ok = { catalogSha256: sha256Hex(cat), mappingSha256: cv.sha.mappingSha256 };
  const rows: [string, Parameters<typeof checkApproval>[1], RegExp | null][] = [
    ['збіг', ok, null], ['немає затвердження', undefined, /не затверджено/], ['змінений каталог', { ...ok, catalogSha256: 'ab'.repeat(32) }, /catalogSha256/],
    ['бракує mapping у затвердженні', { catalogSha256: ok.catalogSha256 } as never, /mappingSha256/], ['затверджено файл, якого немає', { ...ok, testsClassifiedSha256: 'cd'.repeat(32) }, /testsClassifiedSha256.*немає файлу/],
  ];
  for (const [name, appr, re] of rows) {
    const r = checkApproval(cv, appr);
    if (re === null) assert.equal(r, null, name); else assert.match(r ?? '', re, name);
  }
  const v2 = v2InputFor(cv.catalog.units[0]!, cv);
  assert.equal(v2.integration, false); assert.deepEqual([...v2.approvedExcluded], []);
});
