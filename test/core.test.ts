import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transitionRun } from '../src/core/run-machine.ts';
import { newSlice, transitionSlice } from '../src/core/slice-machine.ts';
import { validateManifest } from '../src/core/manifest.ts';
import { isExcepted, parseExceptions } from '../src/core/threshold.ts';
import { runPipeline } from '../src/core/pipeline.ts';
import { checkProvenance, DEFAULT_FORBIDDEN } from '../src/core/provenance.ts';
import { checkPortedTests } from '../src/core/ported-tests.ts';
import { compareExchanges } from '../src/core/contract.ts';
import { compareSkeletons } from '../src/core/skeleton.ts';
import { evaluatePixel } from '../src/core/pixel-eval.ts';
import { STRICT } from '../src/core/threshold.ts';
import { costPerAccepted } from '../src/core/ledger.ts';

const sha = 'abc';
const pass = (g: string) => async () => ({ gate: g, status: 'PASS', sha, evidence: ['ok'] });

test('run: CATALOG_REVIEW і RELEASE_REVIEW рухаються лише з підтвердженням людини', () => {
  assert.throws(() => transitionRun('CATALOG_REVIEW', { type: 'advance' }), /WAIT_FOR_HUMAN/);
  assert.equal(transitionRun('CATALOG_REVIEW', { type: 'advance', humanApproved: true }), 'SPEC_FROZEN');
  assert.throws(() => transitionRun('DONE', { type: 'stop' }));
});

test('slice: після 3 кіл REJECTED → blocked, ACCEPTED → STALE при зміні каркаса', () => {
  let s = newSlice();
  for (let i = 0; i < 3; i++) {
    if (i === 0) s = transitionSlice(s, { type: 'start' });
    s = transitionSlice(s, { type: 'submit' });
    s = transitionSlice(s, { type: 'gate_start' }); s = transitionSlice(s, { type: 'verdict', verdict: 'REJECTED' });
    if (i < 2) s = transitionSlice(s, { type: 'retry' });
  }
  assert.equal(s.status, 'blocked');
  let a = transitionSlice(transitionSlice(transitionSlice(transitionSlice(newSlice(), { type: 'start' }), { type: 'submit' }), { type: 'gate_start' }), { type: 'verdict', verdict: 'ACCEPTED' });
  a = transitionSlice(a, { type: 'invalidate' });
  assert.equal(a.status, 'STALE');
});

test('manifest: ПДн-дані не приймаються, потрібні sources', () => {
  assert.equal(validateManifest({}).ok, false);
  const bad = validateManifest({ id: 'x', sources: [{ role: 'mono', path: '/a' }], target: { stack: 's', description: 'd', roles: ['front'] }, reference: { baseUrl: 'http://x' }, data: { kind: 'prod-dump' }, budget: { maxAttempts: 3, maxMs: 1 }, visibleViewports: [375] });
  assert.equal(bad.ok, false);
});

test('exceptions: причина поза переліком відхиляється; протермінований виняток не діє', () => {
  assert.equal(parseExceptions([{ scope: 'G5:*', reason: 'lazy', owner: 'v', expires: '2027-01-01' }]).ok, false);
  const e = [{ scope: 'G5:home:*:1440', reason: 'brand' as const, owner: 'v', expires: '2026-12-01' }];
  assert.equal(isExcepted(e, 'G5:home:default:1440', '2026-12-19'), false);
  assert.equal(isExcepted(e, 'G5:home:default:1440', '2026-11-01'), true);
});

test('pipeline: перша відмова зупиняє, решта NEVER_RAN; невалідна схема = NOT_EARNED; без воріт = NOT_EARNED', async () => {
  const fail = async () => ({ gate: 'G2', status: 'FAIL', sha, evidence: ['bad'] });
  const r = await runPipeline(['G1', 'G2', 'G3'], [{ id: 'G1', run: pass('G1') }, { id: 'G2', run: fail }, { id: 'G3', run: pass('G3') }], {}, sha);
  assert.equal(r.verdict, 'REJECTED');
  assert.equal(r.results[2]!.status, 'NEVER_RAN');
  const t = await runPipeline(['G1'], [{ id: 'G1', run: async () => 'PASS' }], {}, sha);
  assert.equal(t.verdict, 'NOT_EARNED');
  const m = await runPipeline(['G1', 'G2'], [{ id: 'G1', run: pass('G1') }], {}, sha);
  assert.equal(m.verdict, 'NOT_EARNED');
  const ok = await runPipeline(['G1', 'G2'], [{ id: 'G1', run: pass('G1') }, { id: 'G2', run: pass('G2') }], {}, sha);
  assert.equal(ok.verdict, 'ACCEPTED');
  const stale = await runPipeline(['G1'], [{ id: 'G1', run: async () => ({ gate: 'G1', status: 'PASS', sha: 'other', evidence: ['x'] }) }], {}, sha);
  assert.equal(stale.verdict, 'NOT_EARNED');
});

const prof = { requiredGlobs: ['src/**/*.js'], forbiddenGlobs: DEFAULT_FORBIDDEN, maxBase64Run: 400, maxLineOverlap: 0.8 };
const src = { 'index.html': '<html>\n  <body class="app-shell-root-container">\n    <header class="site-header-main-navigation">x</header>\n    <main class="content-area-with-table-wrapper">y</main>\n    <footer class="site-footer-copyright-notice">z</footer>\n  </body>\n</html>' };

test('provenance: копія файла, збірний артефакт, блоб, відсутні вихідники', () => {
  assert.deepEqual(checkProvenance({ 'src/a.js': 'export const x = 1; // свій код, не копія оригіналу' }, src, prof), []);
  assert.ok(checkProvenance({ 'src/index.html': src['index.html'], 'src/a.js': 'const a = 1; const b = 2;' }, src, prof).some((x) => x.includes('байт у байт')));
  assert.ok(checkProvenance({ 'dist/app.min.js': 'x'.repeat(30), 'src/a.js': 'const a = 1; const b = 2;' }, src, prof).some((x) => x.includes('артефакт')));
  assert.ok(checkProvenance({ 'src/a.js': 'const d = "' + 'A'.repeat(500) + '";' }, src, prof).some((x) => x.includes('блоб')));
  assert.ok(checkProvenance({ 'README.md': 'hello world, nothing here at all.' }, src, prof).some((x) => x.includes('немає вихідників')));
  const big = { 'index.html': Array.from({ length: 12 }, (_, i) => `<div class="оригінальний-рядок-розмітки-${i}">текст</div>`).join('\n') };
  const near = big['index.html'].replace('-3">', '-3" id="z">');
  assert.ok(checkProvenance({ 'src/p.js': near }, big, { ...prof, maxLineOverlap: 0.8 }).some((x) => x.includes('збігаються')));
});

test('ported tests: ослаблені твердження і skip відхиляються', () => {
  const exp = [{ id: 'T1', assertions: 2 }];
  assert.deepEqual(checkPortedTests(exp, { 'a.test.js': '// @parity T1\nexpect(a).toBe(1); expect(b).toBe(2);' }), []);
  assert.ok(checkPortedTests(exp, { 'a.test.js': '// @parity T1\nexpect(a).toBe(1);' })[0]!.includes('тверджень 1 < 2'));
  assert.ok(checkPortedTests(exp, { 'a.test.js': '// @parity T1\nit.skip("x"); expect(a); expect(b);' }).some((x) => x.includes('skip')));
  assert.ok(checkPortedTests(exp, {})[0]!.includes('відсутній'));
});

test('ported tests: стиль node:assert (assert.equal) рахується як твердження', () => {
  const exp = [{ id: 'T2', assertions: 2 }];
  assert.deepEqual(checkPortedTests(exp, { 'a.js': "// @parity T2\nassert.equal(a, 1);\nassert.deepEqual(b, 2);" }), []);
  assert.ok(checkPortedTests(exp, { 'a.js': "// @parity T2\nassert.equal(a, 1);" })[0]!.includes('1 < 2'));
});

test('contract: юнікод-екранування збігається, зайвий ендпоінт і статус відрізняються', () => {
  const ref = [{ id: 'GET /a', status: 200, body: '{"t":"\\u0414","n":1}' }];
  assert.deepEqual(compareExchanges(ref, [{ id: 'GET /a', status: 200, body: { n: 1, t: 'Д' } }]), []);
  assert.equal(compareExchanges(ref, [{ id: 'GET /a', status: 500, body: { n: 1, t: 'Д' } }]).length, 2 - 1);
  assert.ok(compareExchanges(ref, [{ id: 'GET /a', status: 200, body: {} }, { id: 'GET /b', status: 200, body: {} }]).some((x) => x.includes('зайвий')));
  const n = { ignorePaths: [/^\$\.id$/] };
  assert.deepEqual(compareExchanges([{ id: 'x', status: 200, body: { id: 1 } }], [{ id: 'x', status: 200, body: { id: 2 } }], n), []);
});

test('skeleton: висота +23% і зсув на 10px ловляться при допуску 0', () => {
  const el = (y: number) => ({ key: 'button:0', tag: 'button', text: 'Go', x: 0, y, w: 50, h: 20, styles: {} });
  const ref = { pageHeight: 1000, els: [el(100)] };
  assert.deepEqual(compareSkeletons(ref, { pageHeight: 1000, els: [el(100)] }, 0, 0), []);
  assert.ok(compareSkeletons(ref, { pageHeight: 1230, els: [el(100)] }, 0, 0).some((x) => x.includes('висота')));
  assert.ok(compareSkeletons(ref, { pageHeight: 1000, els: [el(110)] }, 0, 0).some((x) => x.includes('ГЕОМЕТРІЯ')));
  assert.ok(compareSkeletons(ref, { pageHeight: 1000, els: [] }, 0, 0).some((x) => x.includes('MISSING')));
});

test('піксель: порожнє покриття ≠ успіх; поріг 0; виняток діє', () => {
  const keys = ['home:default:375', 'home:default:1440'];
  assert.equal(evaluatePixel('G5', keys, [], STRICT, [], '2026-12-19').status, 'NEVER_RAN');
  assert.equal(evaluatePixel('G5', [], [], STRICT, [], '2026-12-19').status, 'NEVER_RAN');
  const r = keys.map((k) => ({ key: k, diffPixels: 0, sizeMismatch: false }));
  assert.equal(evaluatePixel('G5', keys, r, STRICT, [], '2026-12-19').status, 'PASS');
  const r2 = [{ key: keys[0]!, diffPixels: 1, sizeMismatch: false }, r[1]!];
  assert.equal(evaluatePixel('G5', keys, r2, STRICT, [], '2026-12-19').status, 'FAIL');
  assert.equal(evaluatePixel('G5', keys, r2, STRICT, [{ scope: 'G5:home:default:375', reason: 'brand', owner: 'v', expires: '2027-01-01' }], '2026-12-19').status, 'PASS');
});

test('ledger: 0 прийнятих → ціна невизначена', () => {
  assert.equal(costPerAccepted([{ slice: 'a', attempt: 1, tokens: 10, seconds: 60, accepted: false }]), null);
  assert.deepEqual(costPerAccepted([{ slice: 'a', attempt: 1, tokens: 10, seconds: 60, accepted: false }, { slice: 'a', attempt: 2, tokens: 30, seconds: 120, accepted: true }]), { tokens: 40, minutes: 3 });
});
