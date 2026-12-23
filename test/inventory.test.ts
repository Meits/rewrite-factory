import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { propagateLabels, type Edge } from '../src/core/import-graph.ts';
import { liveTables, testContext, validateSeeds, type ContextSeeds } from '../src/core/inventory.ts';
import { runInventoryStage } from '../src/shell/inventory-stage.ts';
import type { RunManifest } from '../src/core/manifest.ts';

const edge = (from: string, to: string): Edge => ({ from, to });

interface PropCase { name: string; nodes: string[]; edges: Edge[]; seeds: [string, string][]; want: Record<string, string>; via?: Record<string, string>; reason?: Record<string, string> }
const propCases: PropCase[] = [
  { name: 'мітка йде від сусіда', nodes: ['a', 'b'], edges: [edge('b', 'a')], seeds: [['a', 'X']], want: { a: 'X', b: 'X' }, via: { b: 'propagated' } },
  { name: 'ланцюг розповсюджується за кілька раундів', nodes: ['a', 'b', 'c'], edges: [edge('c', 'b'), edge('b', 'a')], seeds: [['a', 'X']], want: { a: 'X', b: 'X', c: 'X' } },
  { name: 'більшість голосів перемагає', nodes: ['a', 'b', 'c', 'd'], edges: [edge('d', 'a'), edge('d', 'b'), edge('d', 'c')], seeds: [['a', 'X'], ['b', 'X'], ['c', 'Y']], want: { d: 'X' } },
  { name: 'ребро в обидва боки важить удвічі', nodes: ['a', 'b', 'd'], edges: [edge('d', 'a'), edge('a', 'd'), edge('d', 'b')], seeds: [['a', 'X'], ['b', 'Y']], want: { d: 'X' } },
  { name: 'нічия дає fallback', nodes: ['a', 'b', 'd'], edges: [edge('d', 'a'), edge('d', 'b')], seeds: [['a', 'X'], ['b', 'Y']], want: { d: 'F' }, via: { d: 'fallback' }, reason: { d: 'tie' } },
  { name: 'ізольований модуль іде у fallback', nodes: ['a', 'z'], edges: [], seeds: [['a', 'X']], want: { z: 'F' }, reason: { z: 'isolated' } },
  { name: 'нічия розв\'язується, коли сусід отримав мітку в наступному раунді', nodes: ['a', 'b', 'm', 'd'], edges: [edge('d', 'a'), edge('d', 'b'), edge('m', 'a'), edge('m', 'd')], seeds: [['a', 'X'], ['b', 'Y']], want: { m: 'X', d: 'X' }, via: { d: 'propagated' } },
  { name: 'порядок вузлів і ребер не впливає на результат', nodes: ['d', 'c', 'b', 'a'], edges: [edge('c', 'b'), edge('d', 'c'), edge('b', 'a')], seeds: [['a', 'X']], want: { b: 'X', c: 'X', d: 'X' } },
  { name: 'ребра до вузлів поза множиною ігноруються', nodes: ['a', 'b'], edges: [edge('b', 'outside'), edge('outside', 'a')], seeds: [['a', 'X']], want: { b: 'F' }, reason: { b: 'isolated' } },
];
for (const c of propCases) {
  test(`propagateLabels: ${c.name}`, () => {
    const got = propagateLabels(c.nodes, c.edges, new Map(c.seeds), 'F');
    for (const [n, ctx] of Object.entries(c.want)) assert.equal(got.get(n)?.context, ctx, n);
    for (const [n, via] of Object.entries(c.via ?? {})) assert.equal(got.get(n)?.via, via, n);
    for (const [n, reason] of Object.entries(c.reason ?? {})) assert.equal(got.get(n)?.reason, reason, n);
  });
}

const tableCases: [string, { path: string; text: string }[], string[]][] = [
  ['create + if not exists', [{ path: '1.sql', text: 'CREATE TABLE IF NOT EXISTS a (id int); create table "b" (id int);' }], ['a', 'b']],
  ['drop прибирає', [{ path: '1.sql', text: 'create table a (i int); create table b (i int);' }, { path: '2.sql', text: 'DROP TABLE IF EXISTS a;' }], ['b']],
  ['rename переносить', [{ path: '1.sql', text: 'create table a (i int);' }, { path: '2.sql', text: 'ALTER TABLE a RENAME TO c;' }], ['c']],
  ['pg_temp і temp ігноруються', [{ path: '1.sql', text: 'create temp table t (i int); create table pg_temp.u (i int); drop table if exists pg_temp.u;' }], []],
  ['коментарі ігноруються', [{ path: '1.sql', text: '-- create table x (i int);\n/* create table y (i int); */\ncreate table z (i int);' }], ['z']],
  ['порядок за іменем файлу, не за порядком передачі', [{ path: '2.sql', text: 'drop table a;' }, { path: '1.sql', text: 'create table a (i int);' }], []],
  ['не-public схема пропускається', [{ path: '1.sql', text: 'create table other.q (i int); create table public.p (i int);' }], ['p']],
];
for (const [name, migrations, want] of tableCases) test(`liveTables: ${name}`, () => assert.deepEqual(liveTables(migrations).map((t) => t.table), want));

const ctxOf = (p: string): string | undefined => ({ 'a': 'X', 'b': 'X', 'c': 'Y', 'p': 'F' } as Record<string, string>)[p];
const testCtxCases: [string, string[], string | null, boolean][] = [
  ['більшість', ['a', 'b', 'c'], 'X', false],
  ['нічия → null', ['a', 'c'], null, true],
  ['fallback рахується лише коли інших немає', ['p', 'p', 'a'], 'X', false],
  ['самі fallback-дотики', ['p'], 'F', false],
  ['немає дотиків', ['zzz'], null, false],
];
for (const [name, touches, want, tie] of testCtxCases) test(`testContext: ${name}`, () => assert.deepEqual(testContext(touches, ctxOf, 'F'), { context: want, tie }));

const seedCases: [string, unknown, RegExp][] = [
  ['порожній', {}, /contexts/],
  ['fallback не з контекстів', { fallback: 'Z', contexts: [{ name: 'A', mode: 'rich', globs: [] }] }, /fallback/],
  ['невірний режим', { fallback: 'A', contexts: [{ name: 'A', mode: 'x', globs: [] }] }, /mode/],
  ['дублікат імені', { fallback: 'A', contexts: [{ name: 'A', mode: 'rich', globs: [] }, { name: 'A', mode: 'rich', globs: [] }] }, /унікальні/],
];
for (const [name, raw, re] of seedCases) test(`validateSeeds: ${name}`, () => assert.throws(() => validateSeeds(raw), re));

const FIXTURE = fileURLToPath(new URL('./fixtures/next-mini', import.meta.url));
const SEEDS: ContextSeeds = {
  fallback: 'platform',
  contexts: [
    { name: 'identity-access', mode: 'rich', globs: ['lib/auth.js', 'app/api/auth/**'] },
    { name: 'organization', mode: 'pragmatic', globs: ['lib/roster.js', 'app/api/employee/**'] },
    { name: 'time-productivity', mode: 'pragmatic', globs: ['lib/rollup.js'] },
    { name: 'platform', mode: 'pragmatic', globs: ['lib/db.js'] },
  ],
};
const MANIFEST: RunManifest = {
  id: 'mini', sources: [{ role: 'mono', path: '/somewhere/next-mini' }],
  target: { description: 'x', stack: 'x', roles: ['back'] }, reference: { baseUrl: 'http://x' }, data: { kind: 'synthetic', note: '' },
  budget: { maxAttempts: 1, maxMs: 1 }, visibleViewports: [1440],
};

async function stage(): Promise<{ runDir: string; out: string; result: Awaited<ReturnType<typeof runInventoryStage>> }> {
  const runDir = await mkdtemp(join(tmpdir(), 'rf-inv-'));
  await cp(FIXTURE, join(runDir, 'reference-src', 'next-mini'), { recursive: true });
  await mkdir(join(runDir, 'reference-src', 'next-mini', 'node_modules', 'dep'), { recursive: true });
  await writeFile(join(runDir, 'reference-src', 'next-mini', 'node_modules', 'dep', 'index.js'), 'export {}');
  await mkdir(join(runDir, 'control', 'private'), { recursive: true });
  await writeFile(join(runDir, 'control', 'catalog.json'), '{}');
  await writeFile(join(runDir, 'control', 'private', 'secret.txt'), 's');
  const out = join(runDir, 'out');
  return { runDir, out, result: await runInventoryStage({ runDir, manifest: MANIFEST, seeds: SEEDS, outDir: out }) };
}

test('inventory: кількості за класами на next-mini, секрети й залежності поза інвентарем', async () => {
  const { result } = await stage();
  assert.deepEqual(result.inventory.counts, { agent: 2, api: 2, 'api-support': 1, config: 1, doc: 2, i18n: 1, infra: 1, lib: 8, migration: 2, nav: 1, page: 4, style: 1, test: 4, 'test-support': 1, ui: 5 });
  assert.ok(!result.inventory.files.some((f) => f.path.includes('.env') || f.path.includes('node_modules')));
  assert.equal(result.unmapped, 0);
  assert.equal(result.controlUnchanged, true);
});

test('inventory: імпорти, маршрути і методи', async () => {
  const { result } = await stage();
  const by = new Map(result.inventory.files.map((f) => [f.path, f]));
  assert.deepEqual(by.get('app/api/employee/route.js')!.methods, ['GET', 'DELETE']);
  assert.equal(by.get('app/app/employee/[id]/page.js')!.route, '/app/employee/[id]');
  assert.deepEqual(by.get('app/app/employee/[id]/page.js')!.imports, ['app/app/employee/[id]/Card.js', 'app/app/ui.js', 'lib/roster.js']);
  assert.deepEqual(by.get('tests/rollup-db.test.mjs')!.external, ['node:assert/strict', 'node:test', 'pg']);
  assert.equal(by.get('lib/orphan.js')!.lines, 1);
});

test('контексти: насіння, розповсюдження, нічия, ізольований, таблиці', async () => {
  const { result } = await stage();
  const ctx = new Map(result.contexts.assignments.map((a) => [a.module, a]));
  const cases: [string, string, string][] = [
    ['lib/auth.js', 'identity-access', 'seed'], ['app/api/auth/route.js', 'identity-access', 'seed'],
    ['app/api/employee/helpers.js', 'organization', 'seed'],
    ['lib/rollup2.js', 'time-productivity', 'propagated'], ['lib/calc.js', 'time-productivity', 'propagated'],
    ['scripts/migrate.mjs', 'platform', 'propagated'],
    ['lib/data.js', 'platform', 'fallback'], ['lib/orphan.js', 'platform', 'fallback'],
  ];
  for (const [m, c, via] of cases) assert.deepEqual([ctx.get(m)?.context, ctx.get(m)?.via], [c, via], m);
  assert.deepEqual(result.contexts.unassigned, [{ module: 'lib/data.js', reason: 'tie' }, { module: 'lib/orphan.js', reason: 'isolated' }]);
  const tables = new Map(result.contexts.tables.map((t) => [t.table, t]));
  assert.deepEqual([...tables.keys()], ['api_tokens', 'day_rollup', 'employees', 'unused_table']);
  assert.equal(tables.get('api_tokens')!.context, 'identity-access');
  assert.equal(tables.get('day_rollup')!.context, 'time-productivity');
  assert.deepEqual([tables.get('employees')!.context, tables.get('employees')!.reason], ['platform', 'tie']);
  assert.deepEqual([tables.get('unused_table')!.context, tables.get('unused_table')!.reason], ['platform', 'unreferenced']);
  assert.ok(result.contexts.crossEdges.some((e) => e.from === 'time-productivity' && e.to === 'platform' || e.from === 'platform' && e.to === 'time-productivity' || e.from === 'identity-access' && e.to === 'platform'));
});

test('mapping: кожен клас файлу отримує одиницю і режим', async () => {
  const { result } = await stage();
  const m = new Map(result.mapping.map((r) => [r.source, r]));
  const cases: [string, string | null, string][] = [
    ['app/page.js', 'route:root', 'executor'], ['app/login/page.js', 'route:login', 'executor'], ['app/app/employee/[id]/page.js', 'route:employee-id', 'executor'],
    ['app/app/ui.js', 'shared-ui', 'executor'], ['app/app/Sidebar.js', 'route:app', 'executor'], ['app/app/employee/[id]/Card.js', 'route:employee-id', 'executor'],
    ['app/i18n/T.js', 'route:login', 'executor'], ['app/layout.js', 'shared-ui', 'executor'],
    ['app/globals.css', 'foundation', 'generated'], ['app/i18n/dict.js', 'foundation', 'generated'], ['app/app/nav.js', 'foundation', 'generated'], ['db/migrations/0001_init.sql', 'foundation', 'generated'],
    ['lib/auth.js', 'context:identity-access', 'executor'], ['lib/calc.js', 'context:time-productivity', 'executor'], ['app/api/employee/route.js', 'context:organization', 'executor'],
    ['agent/agent.mjs', null, 'excluded'], ['public/agent/agent.mjs', null, 'excluded'], ['docs/readme.md', null, 'excluded'], ['package.json', null, 'excluded'], ['tests/helper.mjs', null, 'excluded'],
    ['tests/auth.test.mjs', 'context:identity-access', 'executor'], ['tests/agent-clock.test.mjs', null, 'excluded'], ['tests/rollup-db.test.mjs', null, 'excluded'], ['tests/ui-mix.test.mjs', 'shared-ui', 'executor'],
  ];
  for (const [src, unit, mode] of cases) assert.deepEqual([m.get(src)?.unit, m.get(src)?.mode], [unit, mode], src);
  for (const r of result.mapping) if (r.mode === 'excluded') assert.ok((r.reason ?? '') !== '', `${r.source}: excluded без причини`);
  assert.equal(result.mapping.length, result.inventory.files.length);
});

test('тести: класи і контекст на next-mini', async () => {
  const { result } = await stage();
  const by = (file: string) => result.tests.filter((t) => t.file === file).map((t) => `${t.class}:${t.context}`);
  assert.deepEqual(by('tests/auth.test.mjs'), ['behavior:identity-access', 'source-text:identity-access']);
  assert.deepEqual(by('tests/agent-clock.test.mjs'), ['agent:null']);
  assert.deepEqual(by('tests/rollup-db.test.mjs'), ['db:time-productivity']);
  assert.deepEqual(by('tests/ui-mix.test.mjs'), ['behavior:null', 'behavior:null']);
  assert.equal(result.tests.filter((t) => t.skipped).length, 1);
});

test('stage: два прогони дають однакові байти, вихід у Control заборонений', async () => {
  const a = await stage();
  const b = await stage();
  for (const f of ['inventory.json', 'mapping.draft.json', 'contexts.draft.json', 'tests-classified.json', 'inventory-report.json']) {
    assert.equal(await readFile(join(a.out, f), 'utf8'), await readFile(join(b.out, f), 'utf8'), f);
  }
  await assert.rejects(runInventoryStage({ runDir: a.runDir, manifest: MANIFEST, seeds: SEEDS, outDir: join(a.runDir, 'control', 'v2') }), /Control/);
});
