import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runFreezeStage, parseExchangePlan, pickHoldout, redactor, type FreezeDeps } from '../src/shell/freeze-stage.ts';
import { extractJsTests } from '../src/shell/extractors/js-tests.ts';
import { checkPortedTests } from '../src/core/ported-tests.ts';
import type { RunManifest } from '../src/core/manifest.ts';
import type { CaptureOptions } from '../src/adapters/browser.ts';
import { expectedKeys } from '../src/core/catalog.ts';

const FIXTURE = `
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
// test('закоментований', () => { assert.ok(1); });
const re = /test\\(/;
test('adds (numbers) ok', () => {
  assert.equal(1 + 1, 2);
  const s = \`) not a call\`;
  assert.ok(true);
});
test('Перевірка кирилиці', async (t) => {
  await t.test('вкладений', () => { assert.equal(1, 1); });
  assert.deepEqual([], []);
});
test('adds (numbers) ok', () => { assert.ok(1); });
test.skip('пропущений', () => { assert.ok(0); });
describe('група', () => {
  test('внутрішній', { skip: true }, () => { expect(1).toBe(1); });
  it('todo-тест', () => { assert.ok(1); }); // after
});
test.after(() => {});
`;

test('витягувач JS: назви, твердження, skip, дублі, кирилиця, коментарі й рядки з дужками', () => {
  const t = extractJsTests('sub/a.test.mjs', FIXTURE);
  const hash = (id: string) => id.replace(/-?[0-9a-f]{6}$/, '#');
  assert.deepEqual(t.map((x) => [hash(x.id), x.assertions, x.skipped]), [
    ['sub__a.test:adds-numbers-ok', 2, false],
    ['sub__a.test:#', 2, false], // кирилиця: лише хеш, вкладений t.test не окремий тест
    ['sub__a.test:adds-numbers-ok-2', 1, false],
    ['sub__a.test:#', 1, true], // test.skip
    ['sub__a.test:#', 1, true], // { skip: true }
    ['sub__a.test:todo#', 1, false],
  ]);
  for (const x of t) assert.match(x.id, /^[\w.:-]+$/, 'id придатний для @parity');
  assert.equal(new Set(t.map((x) => x.id)).size, t.length);
});

test('витягувач і checkPortedTests узгоджені: перенесений блок проходить, skip у цілі відхиляється', () => {
  const t = extractJsTests('a.test.mjs', "test('one', () => { assert.ok(1); assert.ok(2); });");
  const exp = t.map((x) => ({ id: x.id, assertions: x.assertions }));
  const ok = { 'test/a.test.ts': `// @parity ${exp[0]!.id}\ntest('x', () => { assert.ok(1); assert.ok(2); });` };
  assert.deepEqual(checkPortedTests(exp, ok), []);
  const skipped = { 'test/a.test.ts': `// @parity ${exp[0]!.id}\ntest.skip('x', () => { assert.ok(1); assert.ok(2); });` };
  assert.deepEqual(checkPortedTests(exp, skipped), [`тест ${exp[0]!.id}: skip/todo`]);
});

const MANIFEST: RunManifest = {
  id: 'frz', sources: [{ role: 'mono', path: '/orig/repo' }],
  target: { description: 'd', stack: 's', roles: ['back'] }, reference: { baseUrl: 'http://ref.local' },
  data: { kind: 'synthetic', note: 'n' }, budget: { maxAttempts: 3, maxMs: 1000 }, visibleViewports: [1440, 390],
};

async function setup(opts: { approved?: boolean; plan?: unknown } = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'rf-freeze-t-'));
  const w = async (rel: string, content: string) => { await mkdir(dirname(join(dir, rel)), { recursive: true }); await writeFile(join(dir, rel), content); };
  await w('control/catalog-draft.json', JSON.stringify({ version: 1, slices: [
    { id: 'admin.home', route: '/home', states: [{ id: 'load', actions: [] }, { id: 'menu', actions: [{ type: 'click', selector: '#m' }] }] },
    { id: 'anon.login', route: '/login', states: [{ id: 'load', actions: [] }] },
  ] }));
  await w('control/private/accounts.json', JSON.stringify([{ role: 'admin', kind: 'user', login: 'a', password: 'p' }]));
  await w('capture-plan.json', JSON.stringify({ routes: [] }));
  await w('reference-src/repo/tests/a.test.mjs', "test('one', () => { assert.ok(1); });\ntest.skip('two', () => { assert.ok(1); });");
  await w('reference-src/repo/tests/b.test.py', 'def test_x(): pass');
  await w('reference-src/repo/app/api/ping/route.js', 'export async function GET() {}');
  await w('reference-src/repo/app/api/save/route.js', 'export async function POST() {}');
  await w('reference-src/repo/app/api/(g)/items/route.js', 'export const GET = () => {};');
  if (opts.approved !== false) await w('control/approvals.json', JSON.stringify({ catalogReview: { by: 'human' } }));
  if (opts.plan !== undefined) await w('control/exchanges-plan.json', JSON.stringify(opts.plan));
  return dir;
}

const stubCapture = (calls: CaptureOptions[], failWith?: string) => async (o: CaptureOptions): Promise<string[]> => {
  calls.push(o);
  if (failWith) throw new Error(failWith);
  const keys = expectedKeys(o.catalog, o.viewports);
  for (const k of keys) { const [s, st, vp] = k.split(':'); await mkdir(o.outDir, { recursive: true }); await writeFile(join(o.outDir, `${s}__${st}__${vp}.png`), 'png'); await writeFile(join(o.outDir, `${s}__${st}__${vp}.json`), '[]'); }
  return keys;
};
const deps = (calls: CaptureOptions[], failWith?: string): FreezeDeps => ({
  capture: stubCapture(calls, failWith),
  login: async () => ['sid=abc'],
  fetchGet: async (url) => ({ status: 200, text: async () => JSON.stringify({ url }) }),
});
const exists = (f: string) => access(f).then(() => true, () => false);

test('без підтвердження ревʼю каталогу заморожування відмовляє і нічого не знімає', async () => {
  const dir = await setup({ approved: false }); const calls: CaptureOptions[] = [];
  await assert.rejects(runFreezeStage({ runDir: dir, manifest: MANIFEST }, deps(calls)), /не підтверджено/);
  assert.equal(calls.length, 0);
  assert.equal(await exists(join(dir, 'control', 'catalog.json')), false);
});

test('без плану обмінів: чернетка з GET-маршрутів і зупинка, Control не складається', async () => {
  const dir = await setup(); const calls: CaptureOptions[] = [];
  const r = await runFreezeStage({ runDir: dir, manifest: MANIFEST }, deps(calls));
  assert.equal(r.status, 'waiting');
  assert.equal(calls.length, 0);
  const d = JSON.parse(await readFile(join(dir, 'control', 'exchanges-plan.draft.json'), 'utf8')) as { endpoints: { path: string; role: string }[] };
  assert.deepEqual(d.endpoints.map((e) => e.path), ['/api/items', '/api/ping']);
  assert.ok(d.endpoints.every((e) => e.role === ''), 'роль вирішує людина');
  assert.equal(await exists(join(dir, 'control', 'catalog.json')), false);
  const p = JSON.parse(await readFile(join(dir, 'store', 'run-progress.json'), 'utf8')) as { state: string; waitingFor: string };
  assert.equal(p.state, 'CATALOG_REVIEW'); assert.match(p.waitingFor, /план обмінів/);
});

test('план обмінів: динамічний сегмент і невідома роль відхиляються', () => {
  const bad = parseExchangePlan([{ id: 'a', path: '/api/x/[id]', role: 'admin' }, { id: 'b', path: '/api/y', role: 'ghost' }], ['admin']);
  assert.equal(bad.ok, false);
  const ok = parseExchangePlan({ endpoints: [{ id: 'a', path: '/api/x', role: 'anon' }], normalizer: { ignorePaths: ['^\\$\\.ts$'] } }, ['admin']);
  assert.ok(ok.ok && ok.value.normalizer.ignorePaths.length === 1 && ok.value.normalizer.sortArrays.length === 0);
});

test('повне заморожування: файли Control, тести, обміни, подія з хешем; закриті ширини лише в holdout.json/sweep.json', async () => {
  const dir = await setup({ plan: { endpoints: [{ id: 'ping', path: '/api/ping', role: 'admin' }], normalizer: { ignorePaths: [], sortArrays: [] } } });
  let calls: CaptureOptions[] = [];
  const r = await runFreezeStage({ runDir: dir, manifest: MANIFEST, holdout: [523, 1117], sweep: { from: 331, to: 371, step: 20 } }, deps(calls));
  assert.equal(r.status, 'frozen');
  const c = (f: string) => join(dir, 'control', f);
  for (const f of ['manifest.json', 'catalog.json', 'thresholds.json', 'exceptions.json', 'holdout.json', 'sweep.json', 'tests.json', 'exchanges.json', 'freeze-report.json']) assert.ok(await exists(c(f)), f);
  assert.deepEqual(JSON.parse(await readFile(c('holdout.json'), 'utf8')), { viewports: [523, 1117] });
  assert.ok(await exists(c('holdout/ref/admin.home__menu__523.png')));
  assert.ok(await exists(c('holdout/sweep/ref/admin.home__load__351.json')));
  assert.equal(await exists(c('holdout/sweep/ref/admin.home__menu__351.json')), false, 'суцільний прохід лише для статичних станів');
  assert.ok(await exists(c('aa/sweep/anon.login__load__371.png')));
  const tests = JSON.parse(await readFile(c('tests.json'), 'utf8')) as { id: string; assertions: number; skipped?: boolean }[];
  assert.deepEqual(tests, [{ id: 'a.test:one', assertions: 1 }, { id: 'a.test:two', assertions: 1, skipped: true }]);
  const ex = JSON.parse(await readFile(c('exchanges.json'), 'utf8')) as { exchanges: { id: string; role: string; status: number }[] };
  assert.deepEqual(ex.exchanges.map((e) => [e.id, e.role, e.status]), [['ping', 'admin', 200]]);
  assert.deepEqual(r.report.tests.unsupportedFiles, ['tests/b.test.py']);
  assert.deepEqual(r.report.tests.skippedInSource, ['a.test:two']);

  const ev = (await readFile(join(dir, 'store', 'events.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { type: string; data: { controlHash: string } });
  assert.equal(ev.at(-1)!.type, 'spec.frozen'); assert.equal(ev.at(-1)!.data.controlHash, r.controlHash);
  const prog = JSON.parse(await readFile(join(dir, 'store', 'run-progress.json'), 'utf8')) as { state: string };
  assert.equal(prog.state, 'SPEC_FROZEN');

  const closed = /(?<![\w.])(523|1117|331|351|371)(?![\w])/;
  for (const [name, text] of [
    ['progress', await readFile(join(dir, 'store', 'run-progress.json'), 'utf8')], ['events', await readFile(join(dir, 'store', 'events.jsonl'), 'utf8')],
    ['report', await readFile(c('freeze-report.json'), 'utf8')], ['result', JSON.stringify(r)],
  ] as const) assert.doesNotMatch(text.replace(/"(usedMs|maxMs|durationMs)": \d+/g, ''), closed, `${name} не має містити закритих ширин`);
  assert.equal(r.counts.holdoutWidths, 2); assert.equal(r.counts.sweepWidths, 3);

  const second = await runFreezeStage({ runDir: dir, manifest: MANIFEST, holdout: [523, 1117], sweep: { from: 331, to: 371, step: 20 } }, deps(calls = []));
  assert.equal(second.status, 'frozen'); assert.equal(calls.length, 0, 'повторний запуск не знімає вже наявне');
});

test('помилка знімка закритої ширини не віддає значення в повідомленні', async () => {
  const dir = await setup({ plan: [{ id: 'ping', path: '/api/ping', role: 'anon' }] });
  await assert.rejects(runFreezeStage({ runDir: dir, manifest: MANIFEST, holdout: [523, 1117], sweep: null }, deps([], 'viewport 523 не віддався')), (e: Error) => !/523/.test(e.message) && /<w>/.test(e.message));
});

test('допоміжні: дефолтний holdout не збігається з видимими; редактор прибирає числа', () => {
  assert.equal(pickHoldout([500, 1100]).some((w) => [500, 1100].includes(w)), false);
  assert.equal(redactor([500, 1100])('ширина 1100, а 11000 і 1100.5 лишаються'), 'ширина <w>, а 11000 і 1100.5 лишаються');
});
