import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CALIBRATION_FILE, calibrationOk, factorySha, probeSecureCookie, runCalibration, type CalibrationRecord } from '../src/shell/calibrate.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

async function fakeFactory(): Promise<string> {
  const r = await mkdtemp(join(tmpdir(), 'rf-calok-'));
  await mkdir(join(r, 'src')); await mkdir(join(r, 'prompts'));
  await writeFile(join(r, 'src', 'a.ts'), 'export const a = 1;\n'); await writeFile(join(r, 'prompts', 'p.md'), 'промпт\n');
  return r;
}
const record = (factorySha: string): CalibrationRecord => ({ factorySha, passedAt: '2026-12-22T00:00:00Z', mode: 'fake', durationMs: 1, units: [] });

const cases: { name: string; setup: (r: string) => Promise<void>; expect: RegExp | null }[] = [
  { name: 'збіг sha = null', setup: async (r) => { await writeFile(join(r, CALIBRATION_FILE), JSON.stringify(record(await factorySha(r)))); }, expect: null },
  { name: 'правка src = причина', setup: async (r) => { await writeFile(join(r, CALIBRATION_FILE), JSON.stringify(record(await factorySha(r)))); await writeFile(join(r, 'src', 'a.ts'), 'export const a = 2;\n'); }, expect: /код фабрики змінився/ },
  { name: 'правка prompts = причина', setup: async (r) => { await writeFile(join(r, CALIBRATION_FILE), JSON.stringify(record(await factorySha(r)))); await writeFile(join(r, 'prompts', 'p.md'), 'інший\n'); }, expect: /код фабрики змінився/ },
  { name: 'файлу немає = причина', setup: async () => undefined, expect: /немає calibration\.json/ },
  { name: 'зіпсований файл = причина', setup: async (r) => { await writeFile(join(r, CALIBRATION_FILE), '{'); }, expect: /зіпсований/ },
];
for (const c of cases) test(`calibrationOk: ${c.name}`, async () => {
  const r = await fakeFactory(); await c.setup(r);
  const got = await calibrationOk(r);
  if (c.expect === null) assert.equal(got, null); else assert.match(got ?? '', c.expect);
});

test('Secure-cookie еталона через проксі web на http://127.0.0.1: логін фабрики і Chrome дають залогінену сторінку', async () => {
  const p = await probeSecureCookie(ROOT);
  assert.ok(p.evidence.some((e) => /; Secure/.test(e)), 'еталон мусить видавати Secure');
  assert.equal(p.ok, true, p.evidence.join('\n'));
});

test('calibrate fake: усі одиниці до DONE, запис calibration.json', { timeout: 120_000 }, async () => {
  const out = await mkdtemp(join(tmpdir(), 'rf-calrec-'));
  const r = await runCalibration(ROOT, { real: false, recordDir: out });
  assert.equal(r.ok, true, r.lines.join('\n'));
  const rec = JSON.parse(await readFile(join(out, CALIBRATION_FILE), 'utf8')) as CalibrationRecord;
  assert.equal(rec.mode, 'fake');
  assert.equal(rec.factorySha, await factorySha(ROOT));
  assert.deepEqual([...rec.units].sort(), ['context:employees', 'foundation', 'integration', 'route:home', 'route:login']);
});
