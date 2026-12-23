import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashTree } from '../src/adapters/fs-tree.ts';
import { buildGates, buildGatesV2, GATE_ORDER, GATE_ORDER_V2 } from '../src/gates/gates.ts';
import { checkOwnership } from '../src/gates/ownership.ts';
import { checkMapping, parseUnitMaps, type MappingCheckInput } from '../src/gates/mapping.ts';
import { diffSchema, normalizeSchema, parseSnapshot, compareSnapshots, driftVerdict, SNAPSHOT_SQL, type TableSnapshot } from '../src/gates/schema.ts';
import { checkDeniedCells } from '../src/gates/role-matrix.ts';
import { componentOf, LARAVEL_ANGULAR } from '../src/profiles/laravel-angular.ts';
import type { GateCtx, TargetProfile, V2Input } from '../src/gates/context.ts';
import type { GateResult } from '../src/core/verdict.ts';
import type { TraceStep } from '../src/core/skeleton.ts';

const gate = (id: string) => buildGatesV2().find((g) => g.id === id)!;

// ---- GO ----
const ownCases: [string, string[], string[], string[]][] = [
  ['усе в owns', ['api/app/Identity/A.php', 'api/tests/Identity/AT.php'], ['api/app/Identity/**', 'api/tests/Identity/**'], []],
  ['чужий файл', ['api/app/Identity/A.php', 'api/app/Alerts/B.php'], ['api/app/Identity/**'], ['api/app/Alerts/B.php: поза owns одиниці u1']],
  ['.factory завжди дозволено', ['.factory/mapping/u1.json', '.factory/requests/u1.md'], ['api/app/Identity/**'], []],
  ['./ на початку нормалізується, дублі зливаються', ['./x/a.ts', 'x/a.ts'], ['x/**'], []],
  ['конфіг у корені не належить одиниці', ['composer.json'], ['api/app/Identity/**'], ['composer.json: поза owns одиниці u1']],
  ['нічого не змінено', [], ['x/**'], []],
  ['журнал метрик виконавця службовий', ['docs/tasks/hotfix.agent-metrics.tsv'], ['x/**'], []],
];
for (const [name, changed, owns, want] of ownCases) test(`checkOwnership: ${name}`, () => assert.deepEqual(checkOwnership(changed, owns, 'u1'), want));

async function ctxWith(v2: V2Input | undefined, files: Record<string, string> = {}, profile: Partial<TargetProfile> = {}, extra: Partial<GateCtx> = {}): Promise<GateCtx> {
  const root = await mkdtemp(join(tmpdir(), 'rf-gv2-'));
  const control = join(root, 'control'); const cand = join(root, 'cand');
  await mkdir(control, { recursive: true }); await mkdir(cand, { recursive: true });
  await writeFile(join(control, 'x'), '1');
  for (const [f, c] of Object.entries(files)) { await mkdir(join(cand, f, '..'), { recursive: true }); await writeFile(join(cand, f), c); }
  const p = { name: 't', protectedGlobs: [], structureRules: [], provenance: { requiredGlobs: [], forbiddenGlobs: [], maxBase64Run: 1, maxLineOverlap: 1, exemptCopyGlobs: [] }, ...profile } as TargetProfile;
  return { control: { dir: control, thresholds: { structTolPx: 0.5, structTolHeightPx: 1 }, manifest: { visibleViewports: [] } } as never, candidateDir: cand, sourceDirs: [], profile: p, controlHashBefore: await hashTree(control), scratchDir: root, state: { captures: new Map() }, ...(v2 === undefined ? {} : { v2 }), ...extra } as GateCtx;
}
const unit = { id: 'u1', sources: ['app/a.js'], owns: ['api/app/Identity/**'] };
const baseV2 = (over: Partial<V2Input> = {}): V2Input => ({ unit, mapping: [], inventory: [], approvedExcluded: [], integration: false, ...over });
const runGate = async (id: string, c: GateCtx): Promise<GateResult> => (await gate(id).run(c, 'sha')) as GateResult;

test('GO: чужий файл = FAIL, свій = PASS, без бази й списку = NEVER_RAN', async () => {
  assert.equal((await runGate('GO', await ctxWith(baseV2({ changedFiles: async () => ['api/app/Identity/A.php'] })))).status, 'PASS');
  const bad = await runGate('GO', await ctxWith(baseV2({ changedFiles: async () => ['api/app/Identity/A.php', 'web/x.ts'] })));
  assert.equal(bad.status, 'FAIL'); assert.match(bad.evidence[0]!, /web\/x\.ts: поза owns/);
  assert.equal((await runGate('GO', await ctxWith(baseV2()))).status, 'NEVER_RAN');
  assert.equal((await runGate('GO', await ctxWith(undefined))).status, 'NEVER_RAN');
});

// ---- GM ----
const mapIn = (o: Partial<MappingCheckInput> = {}): MappingCheckInput => ({
  inventory: ['app/a.js', 'app/b.js'], rows: [{ source: 'app/a.js', unit: 'u1', mode: 'executor' }, { source: 'app/b.js', unit: null, mode: 'excluded', reason: 'тест агента' }],
  approvedExcluded: ['app/b.js'], unit: { id: 'u1', sources: ['app/a.js'], owns: ['api/app/Identity/**'] }, integration: false,
  candidateFiles: ['api/app/Identity/A.php'], unitMaps: { u1: { 'app/a.js': ['api/app/Identity/A.php'] } }, ...o,
});
const mapCases: [string, Partial<MappingCheckInput>, RegExp | null][] = [
  ['усе гаразд', {}, null],
  ['порожній список у частині одиниці допустимий', { unitMaps: { u1: { 'app/a.js': [] } } }, null],
  ['INTEGRATION: порожній список не допустимий', { integration: true, unitMaps: { u1: { 'app/a.js': [] } } }, /не описала/],
  ["ім'я файлу мапінгу з підкресленням замість двокрапки", { unit: { id: 'context:u1', sources: ['app/a.js'], owns: ['api/app/Identity/**'] }, unitMaps: { context_u1: { 'app/a.js': ['api/app/Identity/A.php'] } } }, null],
  ["ім'я файлу мапінгу без префікса виду", { unit: { id: 'context:u1', sources: ['app/a.js'], owns: ['api/app/Identity/**'] }, unitMaps: { u1: { 'app/a.js': ['api/app/Identity/A.php'] } } }, null],
  ['файл інвентаря без рядка', { inventory: ['app/a.js', 'app/b.js', 'app/c.js'] }, /app\/c\.js: немає рядка/],
  ['excluded без причини', { rows: [{ source: 'app/a.js', unit: 'u1', mode: 'executor' }, { source: 'app/b.js', unit: null, mode: 'excluded' }] }, /excluded без причини/],
  ['excluded не затверджено', { approvedExcluded: [] }, /не входить до затверджених/],
  ['джерело одиниці не описане', { unitMaps: {} }, /не описала цільові файли/],
  ['цільового файлу немає', { candidateFiles: [] }, /A\.php: цільового файлу немає/],
  ['INTEGRATION: одиниця без мапінгу', { integration: true, unitMaps: {} }, /app\/a\.js: одиниця u1 не описала/],
  ['INTEGRATION: згенерований файл відсутній', { integration: true, rows: [{ source: 'app/a.js', unit: 'u1', mode: 'executor' }, { source: 'app/b.js', unit: null, mode: 'generated', target: ['gen/b.php'] }] }, /gen\/b\.php: згенерованого файлу немає/],
  ['INTEGRATION: усе покрито', { integration: true }, null],
];
for (const [name, over, re] of mapCases) {
  test(`checkMapping: ${name}`, () => {
    const v = checkMapping(mapIn(over));
    if (re === null) assert.deepEqual(v, []); else assert.match(v.join('\n'), re);
  });
}

test('parseUnitMaps: зіпсований мапінг виконавця = порушення, а не виняток', () => {
  const t = { '.factory/mapping/u1.json': '{"a":["x"]}', '.factory/mapping/u2.json': '{нема', '.factory/mapping/u3.json': '{"a":"x"}', 'src/z.ts': '' };
  const { maps, errors } = parseUnitMaps(t);
  assert.deepEqual(Object.keys(maps), ['u1']); assert.equal(errors.length, 2);
});

test('GM: файли з кандидата, чужий мапінг і зіпсований JSON', async () => {
  const v2 = baseV2({ inventory: ['app/a.js'], mapping: [{ source: 'app/a.js', unit: 'u1', mode: 'executor' }] });
  const ok = await runGate('GM', await ctxWith(v2, { '.factory/mapping/u1.json': '{"app/a.js":["api/app/Identity/A.php"]}', 'api/app/Identity/A.php': '<?php' }));
  assert.equal(ok.status, 'PASS');
  const missing = await runGate('GM', await ctxWith(v2, { 'api/app/Identity/A.php': '<?php' }));
  assert.equal(missing.status, 'FAIL');
  const broken = await runGate('GM', await ctxWith(v2, { '.factory/mapping/u1.json': '{' }));
  assert.equal(broken.status, 'FAIL'); assert.match(broken.evidence.join(), /u1\.json/);
});

// ---- GD ----
const DDL = 'CREATE TABLE public.t (\n    id integer NOT NULL,\n    v text\n);\n';
const schemaCases: [string, string, string, number][] = [
  ['однакові', DDL, DDL, 0],
  ['шум pg_dump не є різницею', `-- Dumped\nSET x = 1;\n\\restrict abc\n${DDL}`, DDL, 0],
  ['інший порядок об\'єктів', 'A;\nB;\n', 'B;\nA;\n', 0],
  ['зникла колонка', DDL, DDL.replace('    v text\n', ''), 1],
  ['додано колонку', DDL, DDL.replace('    v text', '    v text,\n    w int'), 3],
  ['пробіли в кінці рядка не різниця', DDL, DDL.replace('integer NOT NULL,', 'integer NOT NULL,   '), 0],
];
for (const [name, a, b, n] of schemaCases) {
  test(`diffSchema: ${name}`, () => { const d = diffSchema(a, b); assert.equal(d.onlyExpected.length + d.onlyActual.length, n); });
}
test('normalizeSchema викидає коментарі й порожні рядки', () => assert.deepEqual(normalizeSchema('-- c\n\nA;\n  \nB;'), ['A;', 'B;']));

async function gdCtx(actual: string | undefined, schema: string | undefined): Promise<GateCtx> {
  const c = await ctxWith(baseV2(actual === undefined ? {} : { schemaOf: async () => actual }));
  if (schema !== undefined) await writeFile(join(c.control.dir, 'schema.sql'), schema);
  return c;
}
test('GD: збіг = PASS «0 lines», різниця = FAIL з назвою рядка, без джерела = NEVER_RAN', async () => {
  const ok = await runGate('GD', await gdCtx(DDL, DDL));
  assert.equal(ok.status, 'PASS'); assert.match(ok.evidence[0]!, /schema diff 0 lines/);
  const bad = await runGate('GD', await gdCtx(DDL.replace('    v text\n', ''), DDL));
  assert.equal(bad.status, 'FAIL'); assert.match(bad.evidence.join('\n'), /бракує в кандидата: v text/);
  assert.equal((await runGate('GD', await gdCtx(undefined, DDL))).status, 'NEVER_RAN');
});
test('GD: немає control/schema.sql = збій фабрики (виняток InfraError), а не вина кандидата', async () => {
  await assert.rejects(async () => gate('GD').run(await gdCtx(DDL, undefined), 's'), (e: Error) => e.name === 'InfraError');
});

// ---- дрейф: дамп проти стенду ----
const snap = (table: string, rows: number, h: string): TableSnapshot => ({ table, rows, checksum: h.padEnd(32, '0') });
test('parseSnapshot: рядки psql у знімок, зіпсований рядок = помилка', () => {
  assert.deepEqual(parseSnapshot('a|2|2526a1f8bbaa2bf76dd751b6e92356a7\n\ne|0|d41d8cd98f00b204e9800998ecf8427e\n'), [{ table: 'a', rows: 2, checksum: '2526a1f8bbaa2bf76dd751b6e92356a7' }, { table: 'e', rows: 0, checksum: 'd41d8cd98f00b204e9800998ecf8427e' }]);
  assert.throws(() => parseSnapshot('a|2|нехеш'), /не за форматом/);
});
test('SNAPSHOT_SQL: один запит по public, упорядкований, з count і md5', () => {
  assert.match(SNAPSHOT_SQL, /table_schema = 'public'/); assert.match(SNAPSHOT_SQL, /count\(\*\)/); assert.match(SNAPSHOT_SQL, /md5\(/); assert.match(SNAPSHOT_SQL, /ORDER BY table_name$/);
});
const driftCases: [string, TableSnapshot[], TableSnapshot[], { ignore?: string[]; second?: TableSnapshot[] }, 'PASS' | 'FAIL' | 'NEVER_RAN', RegExp | null][] = [
  ['однакові', [snap('a', 2, 'x')], [snap('a', 2, 'x')], {}, 'PASS', /таблиць порівняно 1, різниці 0/],
  ['інший вміст при тій самій кількості', [snap('alert_logs', 6, 'x')], [snap('alert_logs', 6, 'y')], {}, 'FAIL', /alert_logs: 6 рядків, вміст різний/],
  ['інша кількість рядків', [snap('a', 6, 'x')], [snap('a', 0, 'y')], {}, 'FAIL', /рядків у дампі 6, на стенді 0/],
  ['таблиці немає на стенді', [snap('a', 1, 'x'), snap('b', 1, 'x')], [snap('a', 1, 'x')], {}, 'FAIL', /b: є в дампі, немає на стенді/],
  ['таблиці немає в дампі', [snap('a', 1, 'x')], [snap('a', 1, 'x'), snap('c', 1, 'x')], {}, 'FAIL', /c: є на стенді, немає в дампі/],
  ['виключена службова таблиця', [snap('jobs', 1, 'x'), snap('a', 1, 'x')], [snap('jobs', 9, 'y'), snap('a', 1, 'x')], { ignore: ['jobs'] }, 'PASS', /виключено 1/],
  ['стенд змінює таблицю сам', [snap('rollup', 3, 'x')], [snap('rollup', 3, 'y')], { second: [snap('rollup', 3, 'z')] }, 'FAIL', /зупинити фонові задачі/],
  ['порожній знімок не є успіхом', [], [], {}, 'NEVER_RAN', /порожній/],
];
for (const [name, dump, live, o, status, re] of driftCases) {
  test(`дрейф дампа від стенду: ${name}`, () => {
    const v = driftVerdict(compareSnapshots(dump, live, { ...(o.ignore ? { ignoreTables: o.ignore } : {}), ...(o.second ? { liveSecond: o.second } : {}) }));
    assert.equal(v.status, status); if (re !== null) assert.match(v.evidence.join('\n'), re);
  });
}

// ---- GR ----
const trace = (text: string, h = 100): TraceStep[] => [{ step: 'load', skeleton: { pageHeight: h, els: [{ key: 'body>main', tag: 'main', text, x: 0, y: 0, w: 100, h, styles: {} }] } }];
const grCases: [string, Parameters<typeof checkDeniedCells>[0], string, RegExp][] = [
  ['скелет відмови збігається', [{ key: 'a.x:load:1440', ref: trace('404'), got: trace('404') }], 'PASS', /клітинок denied 1/],
  ['кандидат показав вміст замість 404', [{ key: 'a.x:load:1440', ref: trace('404'), got: trace('секрет', 300) }], 'FAIL', /розбіжн\. зі сторінкою відмови/],
  ['немає еталона', [{ key: 'a.x:load:1440', got: trace('404') }], 'NEVER_RAN', /немає еталона для 1/],
  ['немає знімка кандидата', [{ key: 'a.x:load:1440', ref: trace('404') }], 'FAIL', /немає знімка кандидата/],
  ['клітинок немає', [], 'NEVER_RAN', /перевіряти нічого/],
];
for (const [name, cells, status, re] of grCases) {
  test(`checkDeniedCells: ${name}`, () => { const r = checkDeniedCells(cells, 0.5, 1); assert.equal(r.status, status); assert.match(r.evidence.join('\n'), re); });
}

test('GR: без еталонів у Control = NEVER_RAN і знімок кандидата не знімається', async () => {
  const c = await ctxWith(baseV2({ deniedCells: ['viewer.page:load:1440'] }));
  const g = buildGatesV2().find((x) => x.id === 'GR')!;
  const r = (await g.run(c, 'sha')) as GateResult;
  assert.equal(r.status, 'NEVER_RAN');
});

const grEmptyCases: [string, boolean, string][] = [
  ['маршрут без denied у одиниці', false, 'PASS'],
  ['INTEGRATION без жодної клітинки denied', true, 'NEVER_RAN'],
];
for (const [name, integration, want] of grEmptyCases) {
  test(`GR: ${name}`, async () => {
    const g = buildGatesV2().find((x) => x.id === 'GR')!;
    const r = (await g.run(await ctxWith(baseV2({ deniedCells: [], integration })), 'sha')) as GateResult;
    assert.equal(r.status, want);
  });
}

// ---- профіль, порядок, G3 ----
const compCases: [string, { file?: string; hostTag?: string }, string | undefined][] = [
  ['хост-тег app-', { hostTag: 'app-time-filter' }, 'time-filter'],
  ['тег бібліотеки', { hostTag: 'mat-card' }, undefined],
  ['файл сторінки', { file: 'web/src/app/reports/list.component.ts' }, 'reports'],
  ['файл через shared', { file: 'web/src/app/shared/sidebar/sidebar.component.ts' }, 'sidebar'],
  ['файл бека', { file: 'api/app/Identity/Http/X.php' }, 'identity'],
  ['невідомий шлях', { file: 'README.md' }, undefined],
];
for (const [name, ref, want] of compCases) test(`componentOf: ${name}`, () => assert.equal(componentOf(ref), want));

test('профіль Laravel/Angular: тести PHP, міграції й componentOf задані', () => {
  assert.ok(LARAVEL_ANGULAR.portedTestGlobs!.includes('api/tests/**/*.php'));
  assert.deepEqual(LARAVEL_ANGULAR.migrateCmd!.args.slice(-4, -2), ['artisan', 'migrate']);
  assert.equal(LARAVEL_ANGULAR.componentOf, componentOf);
});

test('порядок v2 містить усі v1 у тому ж відносному порядку; buildGates v1 не отримав нових воріт', () => {
  assert.deepEqual(GATE_ORDER_V2.filter((g) => (GATE_ORDER as readonly string[]).includes(g)), [...GATE_ORDER]);
  assert.deepEqual(buildGates().map((g) => g.id), [...GATE_ORDER]);
  for (const id of ['GO', 'GM', 'GD', 'GR']) assert.ok(buildGatesV2().some((g) => g.id === id), id);
});

const g3files = { 'api/tests/Feature/A.php': '<?php\n// @parity t1\n$this->assertSame(1, 1);\n' };
const g3tests = JSON.stringify([{ id: 't1', assertions: 1 }]);
test('G3: PHP-тести бачить лише профіль із portedTestGlobs; без нього v1-шлях test/** (вердикт v1 не змінено)', async () => {
  const g3 = buildGates().find((g) => g.id === 'G3')!;
  const mk = async (profile: Partial<TargetProfile>): Promise<GateCtx> => { const c = await ctxWith(undefined, g3files, profile, { requireAllTests: true }); await writeFile(join(c.control.dir, 'tests.json'), g3tests); return { ...c, controlHashBefore: c.controlHashBefore }; };
  assert.equal(((await g3.run(await mk({}), 's')) as GateResult).status, 'FAIL');
  assert.equal(((await g3.run(await mk({ portedTestGlobs: ['api/tests/**/*.php'] }), 's')) as GateResult).status, 'PASS');
});

// ---- класифікація в воротах ----
const g2ctx = (buildCommand: string[], classifyFailures: boolean) => ctxWith(undefined, { 'a.txt': 'x' }, { buildCommand, buildOutputDir: 'dist' }, { classifyFailures });
const g2cases: [string, string[], boolean, GateResult['status'], string | undefined][] = [
  ['відсутній бінарник у v1: FAIL як раніше', ['/nonexistent/rf-build'], false, 'FAIL', undefined],
  ['відсутній бінарник у v2: збій фабрики', ['/nonexistent/rf-build'], true, 'ERROR', 'infra'],
  ['збірка кандидата впала у v2: це кандидат', [process.execPath, '-e', 'process.exit(2)'], true, 'FAIL', undefined],
];
for (const [name, cmd, classify, status, cause] of g2cases) {
  test(`G2: ${name}`, async () => {
    const r = (await buildGates().find((g) => g.id === 'G2')!.run(await g2ctx(cmd, classify), 's')) as GateResult;
    assert.equal(r.status, status); assert.equal(r.cause, cause);
  });
}
