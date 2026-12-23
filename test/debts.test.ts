import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEBTS_FILE, appendDebts, classOfGate, classOfIntegrationGate, countByClass, debtsFromRequests, debtsFromResults, parseEvidence, parseRequests, readDebts, redDebt, type Debt } from '../src/core/debts.ts';
import { appendMetric, metricLine, METRICS_HEADER } from '../src/shell/v4-metrics.ts';
import type { GateResult } from '../src/core/verdict.ts';

const AT = '2026-12-22T10:00:00.000Z';
const gr = (gate: string, status: GateResult['status'], evidence: string[], advisory = false): GateResult => ({ gate, status, sha: 's', evidence, ...(advisory ? { advisory: true as const } : {}) });

test('дописування: порядок збережено, файл лишається масивом, без тимчасових файлів', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rf-debts-'));
  assert.deepEqual(await readDebts(dir), []);
  await appendDebts(dir, [redDebt('route:a', 'GV', ['x'], AT)]);
  await appendDebts(dir, [redDebt('route:b', 'G2', ['y'], AT), redDebt('route:c', 'G2', ['z'], AT)]);
  assert.deepEqual((await readDebts(dir)).map((d) => d.unit), ['route:a', 'route:b', 'route:c']);
  assert.deepEqual(await readdir(dir), [DEBTS_FILE]);
});

test('атомарність: 40 паралельних дописувань не губляться, файл завжди валідний JSON', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rf-debts-'));
  let broken = 0;
  const reader = setInterval(() => { void readFile(join(dir, DEBTS_FILE), 'utf8').then((t) => { try { JSON.parse(t); } catch { broken++; } }, () => undefined); }, 1);
  await Promise.all(Array.from({ length: 40 }, (_, i) => appendDebts(dir, [redDebt(`route:${i}`, 'G2', [`e${i}`], AT)])));
  clearInterval(reader);
  const all = await readDebts(dir);
  assert.equal(all.length, 40); assert.equal(new Set(all.map((d) => d.unit)).size, 40); assert.equal(broken, 0);
});

test('пошкоджений файл не перезаписується мовчки', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rf-debts-'));
  await writeFile(join(dir, DEBTS_FILE), '{не json');
  await assert.rejects(() => appendDebts(dir, [redDebt('u', 'G2', [], AT)]));
  assert.equal(await readFile(join(dir, DEBTS_FILE), 'utf8'), '{не json');
});

test('розбір evidence: text_recall, diff_px, diff_images у три зображення', () => {
  const ev = ['text_recall=0.83', 'сторінок 1: ok', 'diff_px=1234', 'diff_images=/s/img/a.b.{ref,got,diff}.png'];
  assert.deepEqual(parseEvidence(ev), { textRecall: 0.83, diffPx: 1234, images: ['/s/img/a.b.ref.png', '/s/img/a.b.got.png', '/s/img/a.b.diff.png'] });
  assert.deepEqual(parseEvidence(['нічого']), { images: [] });
  assert.equal(parseEvidence(['diff_px=0']).diffPx, 0);
});

test('класи: G5/GM/G6 = parity, G3/G4 = tests; на INTEGRATION ворота релізу = red', () => {
  for (const g of ['G5', 'GM', 'G6', 'G7', 'GA']) assert.equal(classOfGate(g), 'parity', g);
  for (const g of ['G3', 'G4', 'G4w']) assert.equal(classOfGate(g), 'tests', g);
  for (const g of ['G2', 'GQ', 'GV', 'GR', 'G4']) assert.equal(classOfIntegrationGate(g), 'red', g);
  assert.equal(classOfIntegrationGate('G5'), 'parity'); assert.equal(classOfIntegrationGate('G3'), 'tests');
});

test('борги з результатів: лише дорадчі не-PASS, зображення G5 у запису', () => {
  const rs = [gr('GV', 'PASS', ['text_recall=0.9']), gr('G5', 'FAIL', ['diff_px=9', 'diff_images=/i/x.{ref,got,diff}.png'], true), gr('GM', 'NEVER_RAN', [], true), gr('G2', 'PASS', [], false)];
  const d = debtsFromResults('route:a', rs, AT, { onlyAdvisory: true });
  assert.deepEqual(d.map((x) => [x.gate, x.class]), [['G5', 'parity'], ['GM', 'parity']]);
  assert.deepEqual(d[0]!.images, ['/i/x.ref.png', '/i/x.got.png', '/i/x.diff.png']);
  assert.equal(d[1]!.images, undefined);
  const all = debtsFromResults('integration', [gr('G2', 'FAIL', ['e']), gr('G5', 'ERROR', ['i'])], AT, { classOf: classOfIntegrationGate });
  assert.deepEqual(all.map((x) => x.class), ['red', 'parity']);
});

test('файл запитів: список, нумерація, без списку цілий текст, порожній = нічого', () => {
  assert.deepEqual(parseRequests('# Запити\n- перше\n* друге\n3. третє\n\n  - вкладене\n'), ['перше', 'друге', 'третє', 'вкладене']);
  assert.deepEqual(parseRequests('потрібен ендпоінт X\nіз полем Y'), ['потрібен ендпоінт X\nіз полем Y']);
  assert.deepEqual(parseRequests('  \n'), []);
  const d = debtsFromRequests('route:a', '- a\n- b', AT);
  assert.deepEqual(d.map((x) => [x.class, x.gate, x.evidence[0]]), [['request', 'REQ', 'a'], ['request', 'REQ', 'b']]);
});

test('countByClass і запис відповідає формату {unit,gate,class,evidence,images?,at}', () => {
  const d: Debt[] = [redDebt('a', 'G2', ['e'], AT), { unit: 'b', gate: 'G5', class: 'parity', evidence: [], at: AT }];
  assert.deepEqual(countByClass(d), { red: 1, parity: 1, tests: 0, request: 0 });
  assert.deepEqual(Object.keys(d[0]!).sort(), ['at', 'class', 'evidence', 'gate', 'unit']);
});

test('метрики: заголовок один раз, text_recall і diff_px з evidence, порожньо без воріт', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rf-metrics-'));
  await appendMetric(dir, { unit: 'route:a', round: 1, model: 'm', agentSec: 12.4, evalSec: 3.6, verdict: 'ACCEPTED', firstFail: null, results: [gr('GV', 'PASS', ['text_recall=0.83']), gr('G5', 'FAIL', ['diff_px=77'], true)] });
  await appendMetric(dir, { unit: 'route:b', round: 2, model: 'o', agentSec: 1, evalSec: 2, verdict: 'REJECTED', firstFail: 'G2', results: [gr('G2', 'FAIL', ['x'])] });
  const lines = (await readFile(join(dir, 'v4-metrics.tsv'), 'utf8')).split('\n').slice(0, -1);
  assert.equal(lines[0], METRICS_HEADER);
  assert.equal(lines[1], 'route:a\t1\tm\t12\t4\tACCEPTED\t\t0.83\t77');
  assert.equal(lines[2], 'route:b\t2\to\t1\t2\tREJECTED\tG2\t\t');
  assert.equal(lines.length, 3);
  assert.equal(metricLine({ unit: 'u', round: 1, model: 'm', agentSec: 0, evalSec: 0, verdict: 'V', firstFail: null, results: [] }).split('\t').length, METRICS_HEADER.split('\t').length);
});

test('legacyRequestNotes: старі борги REQ читаються як нотатки legacy', async () => {
  const { legacyRequestNotes } = await import('../src/core/debts.ts');
  const notes = legacyRequestNotes([...debtsFromRequests('route:a', '- a', AT), redDebt('route:a', 'GO', ['x'], AT)]);
  assert.deepEqual(notes.map((n) => [n.unit, n.summary, n.legacy]), [['route:a', 'a', true]]);
});
