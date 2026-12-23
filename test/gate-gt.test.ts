import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGT, failedTestNames, firstFailureText, ownedTestArgs, GATE_ORDER_V4 } from '../src/gates/gates.ts';
import type { GateCtx } from '../src/gates/context.ts';
import type { GateResult } from '../src/core/verdict.ts';

/** Фальшивий `artisan test`: бере файли з аргументів (або весь tests/), падає на файлах із текстом BROKEN і друкує їх у форматі Laravel. */
const RUNNER = `
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
const walk = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
const files = process.argv.length > 2 ? process.argv.slice(2) : walk('tests');
const bad = files.filter((f) => readFileSync(f, 'utf8').includes('BROKEN'));
console.log('ran ' + files.join(','));
bad.forEach((f, i) => console.log('  FAILED  Tests\\\\Feature\\\\' + f.replace(/\\W/g, '_') + ' > it works  0.0' + i + 's'));
if (bad.length > 0) { console.log('  Failed asserting that false is true.'); process.exit(1); }
`;

const PAGE_OWNS = ['api/tests/Feature/Pages/Alpha/**', 'api/app/Pages/Alpha/**'];

async function fixture(tests: Record<string, string>, opts: { integration: boolean; owns?: string[]; noTestCmd?: boolean }): Promise<{ r: GateResult; log: string }> {
  const root = await mkdtemp(join(tmpdir(), 'rf-gt-'));
  try {
    const api = join(root, 'api'); await mkdir(api, { recursive: true });
    await writeFile(join(api, 'runner.mjs'), RUNNER);
    for (const [f, text] of Object.entries(tests)) { await mkdir(join(root, f, '..'), { recursive: true }); await writeFile(join(root, f), text); }
    const ctx = {
      candidateDir: root, state: { builtDir: root, captures: new Map() },
      profile: { components: [{ name: 'api', dir: 'api', build: { cmd: 'x', args: [], timeoutMs: 1 }, ...(opts.noTestCmd ? {} : { test: { cmd: process.execPath, args: ['runner.mjs'], timeoutMs: 30_000 } }) }], portedTestGlobs: ['api/tests/**/*.php'], dependencyDirs: [] },
      v2: { unit: { id: 'route:alpha', sources: [], owns: opts.owns ?? PAGE_OWNS }, integration: opts.integration },
    } as unknown as GateCtx;
    const r = (await buildGT().run(ctx, 'sha')) as GateResult;
    return { r, log: r.evidence.join(' ') };
  } finally { await rm(root, { recursive: true, force: true }); }
}

const T = (n: string) => `api/tests/Feature/Pages/${n}/ShowTest.php`;

test('GT: тести одиниці зелені → PASS, запущено лише її файл', async () => {
  const { r, log } = await fixture({ [T('Alpha')]: 'ok', [T('Beta')]: 'BROKEN' }, { integration: false });
  assert.equal(r.status, 'PASS', log);
});

test('GT: тест одиниці червоний → FAIL з іменем тесту і текстом помилки', async () => {
  const { r, log } = await fixture({ [T('Alpha')]: 'BROKEN' }, { integration: false });
  assert.equal(r.status, 'FAIL');
  assert.match(log, /упало 1: Tests\\Feature\\tests_Feature_Pages_Alpha_ShowTest_php > it works/);
  assert.match(log, /перша помилка: .*Failed asserting that false is true/);
});

test('GT: INTEGRATION запускає весь набір, чужий червоний тест видно', async () => {
  const { r } = await fixture({ [T('Alpha')]: 'ok', [T('Beta')]: 'BROKEN' }, { integration: true });
  assert.equal(r.status, 'FAIL');
});

test('GT: INTEGRATION зелений набір → PASS', async () => {
  assert.equal((await fixture({ [T('Alpha')]: 'ok', [T('Beta')]: 'ok' }, { integration: true })).r.status, 'PASS');
});

test('GT: у FAIL не більше 8 імен упалих тестів', async () => {
  const many = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`api/tests/Feature/Pages/Alpha/T${i}Test.php`, 'BROKEN']));
  const { r, log } = await fixture(many, { integration: false });
  assert.equal(r.status, 'FAIL');
  assert.match(log, /упало 11/); assert.match(log, /…ще 3/);
});

test('GT: сторінка без власних тестів → NEVER_RAN, не PASS', async () => {
  assert.equal((await fixture({ [T('Beta')]: 'ok' }, { integration: false })).r.status, 'NEVER_RAN');
});

test('GT: профіль без команди тестів → NEVER_RAN', async () => {
  assert.equal((await fixture({ [T('Alpha')]: 'ok' }, { integration: false, noTestCmd: true })).r.status, 'NEVER_RAN');
});

test('GT стоїть у порядку воріт v4 перед GV', () => {
  const o = [...GATE_ORDER_V4] as string[];
  assert.ok(o.includes('GT') && o.indexOf('GT') < o.indexOf('GV'));
});

test('failedTestNames: Laravel, PHPUnit і кольорові коди', () => {
  const out = '\u001b[41m FAILED \u001b[49m\n  FAILED  Tests\\Feature\\A > one  0.12s\n  FAILED  Tests\\Feature\\A > one  0.12s\n1) Tests\\Unit\\B::testTwo\n  ✕ three 5ms';
  assert.deepEqual(failedTestNames(out), ['Tests\\Feature\\A > one', 'Tests\\Unit\\B::testTwo', 'three']);
  assert.match(firstFailureText('x\n  FAILED  A > b\n  boom\n  at line 3'), /boom \| at line 3/);
});

test('ownedTestArgs: лише тестові файли з owns усередині компонента, шлях відносно його теки', () => {
  const files = ['api/tests/Feature/Pages/Alpha/ShowTest.php', 'api/app/Pages/Alpha/Show.php', 'api/tests/Feature/Other/XTest.php', 'web/src/app/a.spec.ts'];
  assert.deepEqual(ownedTestArgs(files, PAGE_OWNS, ['api/tests/**/*.php'], 'api'), ['tests/Feature/Pages/Alpha/ShowTest.php']);
});
