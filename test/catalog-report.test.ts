import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCatalogReviewHtml } from '../src/shell/catalog-report.ts';

const slices = [{ id: 'admin.page-a', route: '/a' }, { id: 'admin.page-b', route: '/b' }];
const report = { probe: { admin: { '/a': 200, '/b': 200, '/c': 307 }, owner: { '/a': 200 } }, unstable: [{ key: 'admin.page-b:load:1440' }], failed: [], keys: 2 };

test('таблиця сторінка×роль: знято, нестабільно, недоступно, відсутнє', () => {
  const h = buildCatalogReviewHtml(slices, report, 1440);
  assert.match(h, /<td class="ok"><a href="visible\/ref\/admin\.page-a__load__1440\.png"/);
  assert.match(h, /<td class="warn"><a href="visible\/ref\/admin\.page-b__load__1440\.png"/);
  assert.match(h, /HTTP 307/);
  assert.match(h, /<td class="no">—<\/td>/);
  assert.match(h, /Зрізів: <b>2<\/b>/);
});

test('HTML екранується: шлях із розміткою не потрапляє сирим', () => {
  const h = buildCatalogReviewHtml([], { probe: { admin: { '/<script>x</script>': 200 } }, unstable: [], failed: [], keys: 0 }, 1440);
  assert.ok(!h.includes('<script>x'));
});

test('sweepScope: звужує зрізи до ролей; без ролей каталог як є', async () => {
  const { sweepScope } = await import('../src/core/catalog.ts');
  const st = [{ id: 'load', actions: [] as never[] }];
  const cat = { version: 1, slices: [{ id: 'superadmin.a', route: '/a', states: st }, { id: 'admin.a', route: '/a', states: st }, { id: 'anon.login', route: '/login', states: st }] };
  assert.deepEqual(sweepScope(cat, ['superadmin', 'anon']).slices.map((s) => s.id), ['superadmin.a', 'anon.login']);
  assert.equal(sweepScope(cat), cat);
  assert.equal(sweepScope(cat, ['super']).slices.length, 0);
});
