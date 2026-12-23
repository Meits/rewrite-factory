import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateCatalog } from '../src/core/catalog-migrate.ts';
import { runCatalogMigrate, summaryLine } from '../src/shell/catalog-migrate-cli.ts';
import { expandRoute, routeUnits } from '../src/core/units.ts';
import type { Catalog } from '../src/core/catalog.ts';

const load = { id: 'load', actions: [] };
const V1: Catalog = { version: 1, slices: [
  { id: 'admin.app-home', route: '/app/home', states: [load] },
  { id: 'owner.app-home', route: '/app/home', states: [load] },
  { id: 'admin.app-reports', route: '/app/reports', states: [load, { id: 'menu', actions: [{ type: 'click', selector: '#m' }], maxWidth: 768 }], volatile: ['.t'] },
] };
const PROBE = { admin: { '/app/home': 200, '/app/reports': 200 }, owner: { '/app/home': 200, '/app/reports': 307 }, employee: { '/app/home': 307, '/app/reports': 404 } };
const VP = [1440, 768, 390];

test('інваріант ключів: множина v1 = множина розгорнутого v2', () => {
  const { report } = migrateCatalog(V1, PROBE, { viewports: VP });
  assert.deepEqual([report.missing, report.extra], [[], []]);
  assert.equal(report.v1Keys, report.v2Keys);
});

test('розгортання повертає ті самі v1-зрізи (без втрат volatile і станів)', () => {
  const { catalog } = migrateCatalog(V1, PROBE, { viewports: VP });
  const back = routeUnits(catalog).flatMap(expandRoute);
  const norm = (s: Catalog['slices']) => JSON.stringify([...s].sort((a, b) => (a.id < b.id ? -1 : 1)));
  assert.equal(norm(back), norm(V1.slices));
});

test('denied береться лише з probe: роль без зрізу і не 200', () => {
  const { catalog, report } = migrateCatalog(V1, PROBE, { viewports: VP });
  const home = routeUnits(catalog).find((u) => u.routeId === 'app-home')!;
  assert.deepEqual(home.roles.filter((r) => r.expect === 'denied').map((r) => r.role), ['employee']);
  assert.equal(report.deniedCells, 3);
  assert.equal(report.deniedByRole['owner'], 1);
  assert.equal(report.deniedByRole['employee'], 2);
});

const conflicts: { name: string; v1: Catalog; probe: Record<string, Record<string, number>>; re: RegExp }[] = [
  { name: 'render у каталозі, 307 у probe', v1: V1, probe: { admin: { '/app/home': 307 } }, re: /каталог каже render/ },
  { name: 'різні шляхи в ролей одного маршруту', v1: { version: 1, slices: [{ id: 'a.x', route: '/1', states: [load] }, { id: 'b.x', route: '/2', states: [load] }] }, probe: {}, re: /різні шляхи/ },
  { name: 'різний volatile у ролей', v1: { version: 1, slices: [{ id: 'a.x', route: '/1', states: [load], volatile: ['.a'] }, { id: 'b.x', route: '/1', states: [load] }] }, probe: {}, re: /volatile/ },
  { name: 'стан з одним id, але різними діями', v1: { version: 1, slices: [{ id: 'a.x', route: '/1', states: [load] }, { id: 'b.x', route: '/1', states: [{ id: 'load', actions: [{ type: 'press', key: 'a' }] }] }] }, probe: {}, re: /визначений інакше/ },
  { name: 'id без ролі', v1: { version: 1, slices: [{ id: 'x', route: '/1', states: [load] }] }, probe: {}, re: /роль\.маршрут/ },
];
for (const c of conflicts) test(`міграція зупиняється: ${c.name}`, () => assert.throws(() => migrateCatalog(c.v1, c.probe, { viewports: VP }), c.re));

test('probe 200 без зрізу не вигадується: потрапляє у uncoveredRenderCells', () => {
  const { report } = migrateCatalog(V1, { ...PROBE, manager: { '/app/home': 200 } }, { viewports: VP });
  assert.deepEqual(report.uncoveredRenderCells, ['manager.app-home']);
});

test('чернетка контекстів дає context-одиниці і залежності маршруту; без неї їх немає', () => {
  const d = { contexts: [{ name: 'Tracking', routes: ['app-home'], dependsOn: ['Identity'] }, { name: 'Identity' }] };
  const { catalog, report } = migrateCatalog(V1, PROBE, { viewports: VP, contexts: d });
  assert.equal(report.contextUnits, 2);
  const home = routeUnits(catalog).find((u) => u.routeId === 'app-home')!;
  assert.deepEqual(home.dependsOn, ['foundation', 'context:Tracking']);
  assert.deepEqual(catalog.units.find((u) => u.id === 'context:Tracking')!.dependsOn, ['foundation', 'context:Identity']);
  assert.equal(migrateCatalog(V1, PROBE, { viewports: VP }).report.contextUnits, 0);
});

test('основна роль: та, що бачить найбільше станів', () => {
  const { catalog } = migrateCatalog({ version: 1, slices: [{ id: 'a.x', route: '/1', states: [load] }, { id: 'b.x', route: '/1', states: [load, { id: 'm', actions: [] }] }] }, {}, { viewports: VP });
  assert.equal(routeUnits(catalog)[0]!.primaryRole, 'b');
});

test('CLI: пише catalog.json і migration-report.json, рядок підсумку', async () => {
  const live = await mkdtemp(join(tmpdir(), 'cm-'));
  await mkdir(join(live, 'control'));
  await writeFile(join(live, 'control', 'catalog.json'), JSON.stringify(V1));
  await writeFile(join(live, 'control', 'capture-report.json'), JSON.stringify({ probe: PROBE, viewports: VP }));
  const out = join(live, 'out');
  const r = await runCatalogMigrate(live, out);
  assert.match(summaryLine(r.report), /^v1Keys=\d+ v2Keys=\d+ missing=0 extra=0 routeUnits=2 deniedCells=3$/);
  assert.equal(JSON.parse(await readFile(join(out, 'catalog.json'), 'utf8')).version, 2);
  assert.equal(JSON.parse(await readFile(join(out, 'migration-report.json'), 'utf8')).v1CatalogSha256.length, 64);
});
