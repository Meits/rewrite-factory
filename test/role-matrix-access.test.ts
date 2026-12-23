import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGR, checkDeniedAccess, finalPath } from '../src/gates/role-matrix.ts';
import type { GateCtx } from '../src/gates/context.ts';
import type { GateResult } from '../src/core/verdict.ts';

const KEY = 'viewer.page:denied:1440';
const diag = (status: number, finalUrl: string) => JSON.stringify({ status, finalUrl, consoleErrors: [], badResponses: [], texts: [] });

/** Знімок-трасу стилів різний навмисно: сторінка-перенаправлення в GR не порівнюється. */
async function run(ref: [number, string], got: [number, string] | undefined): Promise<GateResult> {
  const root = await mkdtemp(join(tmpdir(), 'rf-gr-acc-'));
  try {
    const refDir = join(root, 'ref'); const capDir = join(root, 'cap');
    await mkdir(refDir); await mkdir(capDir);
    const base = KEY.split(':').join('__');
    const trace = (bg: string) => JSON.stringify([{ step: 'load', skeleton: { pageHeight: 100, els: [{ key: 'body>main', tag: 'main', text: 'Вхід', x: 0, y: 0, w: 100, h: 100, styles: { background: bg } }] } }]);
    await writeFile(join(refDir, base + '.json'), trace('white'));
    await writeFile(join(refDir, base + '.diag.json'), diag(...ref));
    if (got !== undefined) { await writeFile(join(capDir, base + '.json'), trace('black')); await writeFile(join(capDir, base + '.diag.json'), diag(...got)); }
    const gate = buildGR({ captureDir: async () => capDir, liveDenied: async () => ({ refDir, capDir, skipped: new Set() }) });
    const ctx = { control: { dir: join(root, 'control'), thresholds: {} }, liveReference: true, v2: { deniedCells: [KEY], integration: true } } as unknown as GateCtx;
    return (await gate.run(ctx, 'sha')) as GateResult;
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('GR: той самий код і кінцевий URL, стилі сторінки-перенаправлення різні → PASS', async () => {
  const r = await run([200, 'http://localhost:5310/login?next=%2Fapp'], [200, 'http://127.0.0.1:41233/login/?next=%2Fapp']);
  assert.equal(r.status, 'PASS', r.evidence.join(' '));
});

test('GR: різний кінцевий URL → FAIL з обома шляхами', async () => {
  const r = await run([200, 'http://localhost:5310/login'], [200, 'http://127.0.0.1:41233/app/employee']);
  assert.equal(r.status, 'FAIL');
  assert.match(r.evidence.join(' '), /viewer\.page:denied:1440.*\/app\/employee ≠ \/login/);
});

test('GR: різний код відповіді → FAIL', async () => {
  const r = await run([403, 'http://localhost:5310/app'], [200, 'http://127.0.0.1:1/app']);
  assert.equal(r.status, 'FAIL');
  assert.match(r.evidence.join(' '), /код 200 ≠ 403/);
});

test('GR: кандидат без результату доступу → FAIL', async () => {
  assert.equal((await run([200, 'http://a/login'], undefined)).status, 'FAIL');
});

test('checkDeniedAccess: порожній список і відсутній еталон не є успіхом', () => {
  assert.equal(checkDeniedAccess([]).status, 'NEVER_RAN');
  assert.equal(checkDeniedAccess([{ key: 'k', got: { status: 200, finalUrl: 'http://a/' } }]).status, 'NEVER_RAN');
});

test('finalPath: хост, порт і кінцевий слеш не впливають, запит впливає', () => {
  assert.equal(finalPath('http://a:1/login/'), finalPath('https://b/login'));
  assert.notEqual(finalPath('http://a/login?x=1'), finalPath('http://a/login'));
  assert.equal(finalPath('http://a/'), '/');
});
