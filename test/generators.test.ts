import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeEvalModule } from '../src/adapters/node-sandbox.ts';
import { applyGenerated, runGenerators, type GenCtx, type Generator, type GeneratorSet } from '../src/core/generator.ts';
import { buildInventory, type ContextDraft, type InputFile, type Inventory } from '../src/core/inventory.ts';
import type { RunManifest } from '../src/core/manifest.ts';
import { LARAVEL_ANGULAR, withApprovedExemptions } from '../src/profiles/laravel-angular.ts';
import { NEXTJS_LARAVEL_ANGULAR } from '../src/profiles/pairs/nextjs__laravel-angular/index.ts';
import { laravelPath } from '../src/profiles/pairs/nextjs__laravel-angular/api-routes.ts';
import { castOf, modelName, parseSchema } from '../src/profiles/pairs/nextjs__laravel-angular/models.ts';
import { angularPath } from '../src/profiles/pairs/nextjs__laravel-angular/routes.ts';
import { runFoundationStage } from '../src/shell/foundation-stage.ts';
import { LiteralError, callArguments, exportedLiteral } from '../src/sources/js-literal.ts';
import { nextjsAppRouter } from '../src/sources/nextjs-app-router.ts';

const FIXTURE = fileURLToPath(new URL('./fixtures/next-mini', import.meta.url));
const enc = new TextEncoder();

async function readTree(root: string): Promise<InputFile[]> {
  const out: InputFile[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (nextjsAppRouter.isSkipped(e.name)) continue;
      if (e.isDirectory()) await walk(join(d, e.name));
      else out.push({ path: relative(root, join(d, e.name)).split('\\').join('/'), bytes: new Uint8Array(await readFile(join(d, e.name))) });
    }
  };
  await walk(root);
  return out;
}

const SCHEMA = `CREATE TABLE public.employees (
    id integer NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    price numeric(10,2),
    meta jsonb
);
CREATE TABLE public.api_tokens (
    id integer NOT NULL
);
ALTER TABLE ONLY public.employees
    ADD CONSTRAINT employees_pkey PRIMARY KEY (id);
`;

const contexts = (tables: Record<string, string>): ContextDraft => ({
  version: 1, fallback: 'platform', contexts: [], assignments: [], crossEdges: [], unassigned: [], seedConflicts: [],
  tables: Object.entries(tables).map(([table, context]) => ({ table, createdIn: 'db/migrations/0001_init.sql', context, via: 'mentions' as const, mentions: {} })),
});

function ctxOf(texts: Record<string, string>, inv: Inventory, srcRoot: string, extra: Partial<GenCtx> = {}): { ctx: Omit<GenCtx, 'note'>; } {
  const ev = makeEvalModule(srcRoot, inv, nextjsAppRouter);
  return { ctx: { contexts: contexts({ employees: 'organization' }), schemaSql: SCHEMA, readText: async (r) => texts[r] ?? '', evalModule: ev, ...extra } };
}

const synthetic = (files: Record<string, string>): Inventory => buildInventory(Object.entries(files).map(([path, t]) => ({ path, bytes: enc.encode(t) })), nextjsAppRouter);

// ---- розбір JS-літералів ----

const litCases: [string, string, unknown][] = [
  ['рядки й масиви', "export const A = ['a', \"b\", ['c']];", ['a', 'b', ['c']]],
  ['коментарі й кома в кінці', "export const A = [\n // x\n 'a', /* y */ 'b',\n];", ['a', 'b']],
  ['ідентифікатор стає ref', 'export const A = [foo];', [{ $ref: 'foo' }]],
  ['об\'єкт зі скороченим ключем', 'export const A = { x: 1, y, "z-k": null };', { x: 1, y: { $ref: 'y' }, 'z-k': null }],
  ['умова дає обидві гілки', "export const A = [c ? ['a'] : ['b']];", [{ $either: [['a'], ['b']] }]],
  ['екранування', "export const A = 'it\\'s\\n';", "it's\n"],
];
for (const [name, src, want] of litCases) test(`js-literal: ${name}`, () => assert.deepEqual(exportedLiteral(src, 'A'), want));

test('js-literal: виклик функції не читається мовчки', () => {
  assert.throws(() => exportedLiteral('export const A = [f(1)];', 'A'), LiteralError);
});
test('js-literal: callArguments бере лише await-виклик, не коментар', () => {
  assert.deepEqual(callArguments("// guardPage('x')\nawait guardPage('p', 's');", 'guardPage'), ['p', 's']);
  assert.equal(callArguments("// guardPage('x')", 'guardPage'), null);
});

// ---- чисті перетворення ----

const pathCases: [string, string, string, boolean][] = [
  ['/', '', '', false], ['/login', 'login', 'login', false], ['/app/employee/[id]', 'app/employee/:id', '', false],
  ['/x/[...rest]', 'x/**', '', true],
];
for (const [route, want, , catchAll] of pathCases) test(`angularPath ${route}`, () => assert.deepEqual(angularPath(route), { path: want, catchAll }));
const lpCases: [string, string][] = [['/api/employee/[id]', '/api/employee/{id}'], ['/api/x', '/api/x'], ['/stats/[key]', '/stats/{key}']];
for (const [a, b] of lpCases) test(`laravelPath ${a}`, () => assert.equal(laravelPath(a), b));
const nameCases: [string, string][] = [['employees', 'Employee'], ['day_rollup', 'DayRollup'], ['entries', 'Entry'], ['status', 'Status'], ['alert_logs', 'AlertLog'], ['boxes', 'Box'], ['break', 'BreakRecord'], ['lists', 'ListRecord'], ['breaks', 'BreakRecord']];
for (const [t, c] of nameCases) test(`modelName ${t}`, () => assert.equal(modelName(t), c));
const castCases: [string, string | null][] = [['integer', 'integer'], ['bigint', 'integer'], ['boolean', 'boolean'], ['numeric(10,2)', 'decimal:2'], ['jsonb', 'array'], ['timestamp with time zone', 'datetime'], ['date', 'date'], ['text', null]];
for (const [t, c] of castCases) test(`castOf ${t}`, () => assert.equal(castOf(t), c));

test('parseSchema: колонки, ключ, ігнор CONSTRAINT-рядків', () => {
  const t = parseSchema(SCHEMA + 'CREATE TABLE public.k (\n    a integer NOT NULL,\n    CONSTRAINT k_chk CHECK ((a > 0))\n);\n');
  assert.deepEqual(t.map((x) => x.name), ['api_tokens', 'employees', 'k']);
  const e = t.find((x) => x.name === 'employees')!;
  assert.deepEqual(e.primaryKey, ['id']);
  assert.deepEqual(e.columns.map((c) => c.name), ['id', 'name', 'created_at', 'updated_at', 'price', 'meta']);
  assert.equal(t.find((x) => x.name === 'k')!.columns.length, 1);
});

// ---- генератори на next-mini, із справжньою пісочницею ----

async function fixtureRun(): Promise<{ files: Map<string, string>; conflicts: readonly { kind: string; message: string }[]; inv: Inventory; set: GeneratorSet }> {
  const inv = buildInventory(await readTree(FIXTURE), nextjsAppRouter);
  const { ctx } = ctxOf({}, inv, FIXTURE, { readText: (r) => readFile(join(FIXTURE, r), 'utf8') });
  const res = await runGenerators(NEXTJS_LARAVEL_ANGULAR, inv, FIXTURE, ctx);
  return { files: new Map(res.files.map((f) => [f.path, f.content])), conflicts: res.conflicts, inv, set: NEXTJS_LARAVEL_ANGULAR };
}

test('next-mini: усі генератори дають очікувані файли', async () => {
  const { files } = await fixtureRun();
  assert.deepEqual([...files.keys()].filter((p) => !p.startsWith('api/app/')), [
    'api/config/route-map.php',
    'api/database/migrations/2026_01_01_000001_0001_init.php',
    'api/database/migrations/2026_01_01_000002_0002_changes.php',
    'api/database/sql/0001_init.sql',
    'api/database/sql/0002_changes.sql',
    'api/routes/api.php',
    'api/routes/generated-routes.php',
    'web/proxy.conf.json',
    'web/src/app/app.routes.generated.ts',
    'web/src/app/routes/app-employee-id/app-employee-id.page.ts',
    'web/src/app/routes/app/app.page.ts',
    'web/src/app/routes/login/login.page.ts',
    'web/src/app/routes/root/root.page.ts',
    'web/src/app/shell/nav.generated.ts',
    'web/src/assets/i18n/en.json',
    'web/src/assets/i18n/uk.json',
    'web/src/styles/globals.css',
  ].sort());
});

test('next-mini: SQL і CSS дослівно, php-міграція читає свій sql', async () => {
  const { files } = await fixtureRun();
  assert.equal(files.get('api/database/sql/0001_init.sql'), await readFile(join(FIXTURE, 'db/migrations/0001_init.sql'), 'utf8'));
  assert.equal(files.get('web/src/styles/globals.css'), await readFile(join(FIXTURE, 'app/globals.css'), 'utf8'));
  assert.match(files.get('api/database/migrations/2026_01_01_000002_0002_changes.php')!, /database_path\('sql\/0002_changes\.sql'\)/);
});

test('next-mini: i18n із ізольованого процесу', async () => {
  const { files } = await fixtureRun();
  assert.deepEqual(JSON.parse(files.get('web/src/assets/i18n/uk.json')!), { login: 'Вхід' });
  assert.deepEqual(JSON.parse(files.get('web/src/assets/i18n/en.json')!), { login: 'Login' });
});

test('next-mini: маршрути, route-map і модель', async () => {
  const { files } = await fixtureRun();
  const routes = files.get('web/src/app/app.routes.generated.ts')!;
  assert.ok(routes.indexOf('"app"') < routes.indexOf('"app/employee/:id"'));
  assert.match(routes, /path: "login"/);
  assert.match(files.get('api/config/route-map.php')!, /'path' => '\/api\/employee',\n\s+'methods' => \[\n\s+'GET',\n\s+'DELETE',/);
  const m = files.get('api/app/Organization/Infrastructure/Persistence/Employee.php')!;
  assert.match(m, /protected \$table = 'employees';/);
  assert.match(m, /public \$timestamps = true;/);
  assert.match(m, /'price' => 'decimal:2'/);
  assert.match(files.get('api/app/Platform/Infrastructure/Persistence/ApiToken.php')!, /\$primaryKey = null;/);
});

test('next-mini: два прогони побайтно однакові', async () => {
  const a = await fixtureRun(); const b = await fixtureRun();
  assert.deepEqual([...a.files], [...b.files]);
  assert.deepEqual(a.conflicts, b.conflicts);
});

// ---- синтетичні випадки ----

test('routes: guardPage, константа права, умовний масив, порядок', async () => {
  const inv = synthetic({
    'lib/permissions.js': "export const PERM_X = 'x_view';",
    'app/app/a/[id]/page.js': "export default async function P() { await guardPage(PERM_X, 'settings'); }",
    'app/app/a/new/page.js': "export default async function P() { await guardPage(['p', 'q']); }",
    'app/app/b/page.js': "export default async function P() { const u = await guardPage(open ? ['v', 'w'] : ['v']); }",
    'app/app/c/page.js': "export default function P() { return null; }",
  });
  const notes: string[] = [];
  const texts: Record<string, string> = {
    'app/app/a/[id]/page.js': "export default async function P() { await guardPage(PERM_X, 'settings'); }",
    'app/app/a/new/page.js': "export default async function P() { await guardPage(['p', 'q']); }",
    'app/app/b/page.js': "export default async function P() { const u = await guardPage(open ? ['v', 'w'] : ['v']); }",
    'app/app/c/page.js': 'export default function P() { return null; }',
  };
  const ctx = { contexts: contexts({}), schemaSql: '', readText: async (r: string) => texts[r] ?? '', evalModule: async () => ({ PERM_X: 'x_view' }), note: (n: { message: string }) => notes.push(n.message) };
  const g = NEXTJS_LARAVEL_ANGULAR.generators.find((x) => x.id === 'routes')!;
  const [f] = await g.generate(inv, '.', ctx);
  const t = f!.content;
  assert.ok(t.indexOf('"app/a/new"') < t.indexOf('"app/a/:id"'));
  assert.match(t, /"perm": "x_view",\s+"section": "settings"/);
  assert.match(t, /"perm": \[\s+"v",\s+"w"\s+\]/);
  assert.equal(notes.filter((m) => m.includes('умови')).length, 1);
  assert.equal((t.match(/loadComponent/g) ?? []).length, 4);
});

test('nav: кортежі з функцією-правилом і об\'єкти', async () => {
  const text = "export const NAV = [['/app/a', 'icon', 'nav.a', 'p', 'settings'], ['/app/t', 'toll', 'nav.t', canManage], ['/app/o', 'i', 'k', null]];\nexport const REPORTS = [['/r', 'rep.x', 'reports_view']];";
  const inv = synthetic({ 'app/app/nav.js': text });
  const notes: string[] = [];
  const g = NEXTJS_LARAVEL_ANGULAR.generators.find((x) => x.id === 'nav')!;
  const [f] = await g.generate(inv, '.', { ...ctxOf({ 'app/app/nav.js': text }, inv, '.').ctx, note: (n) => notes.push(n.message) });
  assert.match(f!.content, /"rule": "canManage"/);
  assert.match(f!.content, /"section": "settings"/);
  assert.match(f!.content, /"labelKey": "rep\.x"/);
  assert.equal(notes.length, 1);
});

test('runGenerators: колізія шляху, поганий шлях, невідоме джерело', async () => {
  const inv = synthetic({ 'a.js': '' });
  const mk = (id: string, files: { path: string; from: string[] }[]): Generator => ({ id, kinds: [], generate: async () => files.map((f) => ({ ...f, content: id })) });
  const set: GeneratorSet = { name: 't', generators: [mk('g1', [{ path: 'x/a.txt', from: ['a.js'] }]), mk('g2', [{ path: 'x/a.txt', from: ['a.js'] }, { path: '../up', from: [] }, { path: '.factory/m.json', from: [] }, { path: 'x/b.txt', from: ['zzz.js'] }])] };
  const r = await runGenerators(set, inv, '.', ctxOf({}, inv, '.').ctx);
  assert.deepEqual(r.conflicts.map((c) => c.kind).sort(), ['bad-path', 'bad-path', 'path-collision', 'unknown-source']);
  assert.deepEqual(r.files.map((f) => f.path), ['x/a.txt', 'x/b.txt']);
});

test('applyGenerated: рядок generated без виходу є конфліктом', () => {
  const rows = [
    { source: 'a.css', kind: 'style' as const, unit: 'foundation', mode: 'generated' as const },
    { source: 'b.css', kind: 'style' as const, unit: 'foundation', mode: 'generated' as const },
    { source: 'c.js', kind: 'lib' as const, unit: 'context:x', mode: 'executor' as const },
  ];
  const r = applyGenerated(rows, [{ path: 'out/a.css', content: '', from: ['a.css'] }, { path: 'out/c.ts', content: '', from: ['c.js'] }]);
  assert.equal(r.mapped, 1);
  assert.deepEqual(r.rows[0]!.target, ['out/a.css']);
  assert.deepEqual(r.conflicts.map((c) => c.source), ['b.css']);
  assert.equal(r.rows[2]!.target, undefined);
});

// ---- пісочниця ----

test('пісочниця: модуль не читає файли поза замиканням імпортів', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rf-sandbox-'));
  await writeFile(join(dir, 'ok.js'), 'export const A = { x: 1 };\nexport const f = () => 1;\nexport const nested = { g() {} , s: "t" };\n');
  await writeFile(join(dir, 'evil.js'), "import { readFileSync } from 'node:fs';\nexport const A = readFileSync(" + JSON.stringify(join(dir, 'secret.txt')) + ", 'utf8');\n");
  await writeFile(join(dir, 'secret.txt'), 'hidden');
  const inv = buildInventory(await readTree(dir), nextjsAppRouter);
  const dropped: string[] = [];
  const ev = makeEvalModule(dir, inv, nextjsAppRouter, (_r, n) => dropped.push(...n));
  assert.deepEqual(await ev('ok.js'), { A: { x: 1 }, nested: { s: 't' } });
  assert.deepEqual(dropped, ['g']);
  await assert.rejects(ev('evil.js'), /ERR_ACCESS_DENIED|пісочниця/);
});

// ---- стадія: схема і GD ----

async function stageFixture(): Promise<{ run: string; manifest: RunManifest; control: string }> {
  const run = await mkdtemp(join(tmpdir(), 'rf-found-'));
  await mkdir(join(run, 'reference-src'), { recursive: true });
  await cp(FIXTURE, join(run, 'reference-src', 'next-mini'), { recursive: true });
  const control = join(run, 'staging-control');
  await mkdir(control, { recursive: true });
  const inv = buildInventory(await readTree(FIXTURE), nextjsAppRouter);
  await writeFile(join(control, 'inventory.json'), JSON.stringify(inv));
  await writeFile(join(control, 'contexts.draft.json'), JSON.stringify(contexts({ employees: 'organization' })));
  const rows = inv.files.filter((f) => f.kind === 'migration' || f.kind === 'style' || f.kind === 'i18n' || f.kind === 'nav').map((f) => ({ source: f.path, kind: f.kind, unit: 'foundation', mode: 'generated' }));
  await writeFile(join(control, 'mapping.draft.json'), JSON.stringify(rows));
  const manifest = { id: 't', sources: [{ role: 'mono', path: '/x/next-mini' }], generators: 'nextjs__laravel-angular' } as unknown as RunManifest;
  return { run, manifest, control };
}

/** Знімок = склеєні рядки файлів; другий знімок може втратити рядок. */
const fakeSnap = (drop?: string) => async (files: readonly { sql: string }[]): Promise<string> =>
  files.map((f) => f.sql).join('\n').split('\n').filter((l) => drop === undefined || !l.includes(drop)).join('\n');

test('стадія: GD 0 рядків, mapped і generated рахуються', async () => {
  const { run, manifest, control } = await stageFixture();
  await writeFile(join(control, 'schema.sql'), (await readFile(join(FIXTURE, 'db/migrations/0001_init.sql'), 'utf8')) + (await readFile(join(FIXTURE, 'db/migrations/0002_changes.sql'), 'utf8')));
  const out = join(run, 'out');
  const r = await runFoundationStage({ runDir: run, manifest, controlV2: control, outDir: out, snapshotter: fakeSnap(), allowEmptySchema: true });
  assert.equal(r.gd.diffLines, 0);
  assert.equal(r.gd.status, 'PASS');
  assert.equal(r.mapped, 5);
  assert.match(r.summary, /^generated=\d+ mapped=5 conflicts=\d+$/);
  assert.equal(r.gdLine, 'GD: schema diff 0 lines');
  const rep = JSON.parse(await readFile(join(out, 'foundation-report.json'), 'utf8')) as { generated: number };
  assert.equal(rep.generated, r.generated);
});

test('стадія: втрачений рядок схеми дає GD FAIL', async () => {
  const { run, manifest, control } = await stageFixture();
  await writeFile(join(control, 'schema.sql'), 'CREATE TABLE a (id int);\nCREATE TABLE b (id int);');
  const r = await runFoundationStage({ runDir: run, manifest, controlV2: control, outDir: join(run, 'o2'), snapshotter: fakeSnap('TABLE tokens'), allowEmptySchema: true });
  assert.equal(r.gd.status, 'FAIL');
  assert.ok(r.gd.diffLines > 0);
});

test('стадія: вихід у Control відхиляється', async () => {
  const { run, manifest, control } = await stageFixture();
  await assert.rejects(runFoundationStage({ runDir: run, manifest, controlV2: control, outDir: join(run, 'control', 'x'), snapshotter: fakeSnap(), allowEmptySchema: true }), /Control/);
});

// ---- профіль: виняток D6 лише за прапором ----

test('профіль: **/*.sql у exemptCopyGlobs лише після затвердження D6', () => {
  assert.ok(!LARAVEL_ANGULAR.provenance?.exemptCopyGlobs?.includes('**/*.sql'));
  assert.equal(withApprovedExemptions(LARAVEL_ANGULAR, {}), LARAVEL_ANGULAR);
  assert.equal(withApprovedExemptions(LARAVEL_ANGULAR, { d6SqlCopy: false }), LARAVEL_ANGULAR);
  assert.ok(withApprovedExemptions(LARAVEL_ANGULAR, { d6SqlCopy: true }).provenance?.exemptCopyGlobs?.includes('**/*.sql'));
});

test('стадія: порожній знімок схеми відхиляється', async () => {
  const { run, manifest, control } = await stageFixture();
  await assert.rejects(runFoundationStage({ runDir: run, manifest, controlV2: control, outDir: join(run, 'o3'), snapshotter: async () => 'obрізано' }), /без жодного CREATE TABLE/);
});
