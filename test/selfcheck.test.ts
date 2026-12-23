import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { startViewer } from '../src/shell/viewer-server.ts';
import { runSelfCheck } from '../src/shell/selfcheck.ts';

test('самоперевірка фабрики: дефекти → очікувані ворота; вимкнули ворота → дефект пройшов', { timeout: 600000 }, async () => {
  const work = await mkdtemp(join(process.env.SELFCHECK_TMP ?? tmpdir(), 'rf-selfcheck-'));
  const rows = await runSelfCheck(work);
  console.log('\n' + 'дефект'.padEnd(16) + 'вердикт'.padEnd(12) + 'ворота'.padEnd(8) + 'очікували'.padEnd(18) + 'вимкнули → ');
  for (const r of rows) console.log(r.defect.padEnd(16) + r.verdict.padEnd(12) + String(r.firstFail).padEnd(8) + `${r.expectedVerdict}/${r.expectedFirstFail}`.padEnd(18) + (r.ablation ? `${r.ablation.disabled.join('+')} → ${r.ablation.verdict}` : '-') + (r.ok && (r.ablation?.ok ?? true) ? '' : '   <-- ПРОВАЛ'));
  for (const r of rows) {
    assert.equal(r.ok, true, `${r.defect}: ${r.verdict}/${r.firstFail}, очікувалось ${r.expectedVerdict}/${r.expectedFirstFail}`);
    if (r.ablation) assert.equal(r.ablation.ok, true, `${r.defect}: з вимкненими ${r.ablation.disabled} вердикт ${r.ablation.verdict}, дефект мав пройти`);
  }

  const store = join(work, 'store');
  const index = JSON.parse(await readFile(join(store, 'index.json'), 'utf8')) as { sha: string; verdict: string; runId: string }[];
  assert.ok(index.length >= 10, 'індекс містить усіх кандидатів');
  const rep = JSON.parse(await readFile(join(store, index.find((x) => x.runId === 'shift-button-a')!.sha, 'shift-button-a', 'report.json'), 'utf8'));
  assert.equal(rep.verdict, 'REJECTED');
  const abl = JSON.parse(await readFile(join(store, index.find((x) => x.runId === 'shift-button-b')!.sha, 'shift-button-b', 'report.json'), 'utf8'));
  assert.equal(abl.verdict, 'ACCEPTED', 'звіт прогону з вимкненими воротами не перезаписує звіт основного прогону');
  assert.equal(rep.gates.find((g: { gate: string }) => g.gate === 'G5').status, 'FAIL');
  assert.equal(JSON.parse(await readFile(join(store, 'selfcheck.json'), 'utf8')).rows.length, rows.length);

  const v = await startViewer(store, new URL('../viewer', import.meta.url).pathname, 0);
  try {
    assert.equal((await fetch(v.url + '/')).status, 200);
    assert.equal((await fetch(v.url + '/data/index.json')).status, 200);
    assert.deepEqual(((await (await fetch(v.url + '/api/verify')).json()) as { ok: boolean }).ok, true, 'ланцюжок журналу цілий після прогону');
    assert.notEqual((await fetch(v.url + '/data/..%2F..%2Fcontrol%2Fthresholds.json')).status, 200, 'вихід за межі Store заборонено');
    assert.equal((await fetch(v.url + '/data/', { method: 'POST' })).status, 405, 'лише читання');
  } finally { v.stop(); }
});
