import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runPipeline, type Gate } from '../src/core/pipeline.ts';

const SHA = 'abc';
const gate = (id: string, status: 'PASS' | 'FAIL', ran: string[]): Gate<null> => ({
  id, async run() { ran.push(id); return { gate: id, status, sha: SHA, evidence: [`${id} ${status}`] }; },
});

test('advisory FAIL не міняє вердикт, але є в результатах з позначкою; G9 біжить, бо hard пройдено', async () => {
  const ran: string[] = [];
  const out = await runPipeline(['G0', 'G2'], [gate('G0', 'PASS', ran), gate('G2', 'PASS', ran), gate('GM', 'FAIL', ran), gate('G9', 'FAIL', ran)], null, SHA, { advisory: ['GM', 'G9'] });
  assert.equal(out.verdict, 'ACCEPTED');
  assert.deepEqual(out.results.map((r) => [r.gate, r.status, r.advisory === true]), [['G0', 'PASS', false], ['G2', 'PASS', false], ['GM', 'FAIL', true], ['G9', 'FAIL', true]]);
});

test('hard FAIL: вердикт REJECTED; GM біжить для фідбеку, G9 ні', async () => {
  const ran: string[] = [];
  const out = await runPipeline(['G0', 'G2'], [gate('G0', 'PASS', ran), gate('G2', 'FAIL', ran), gate('GM', 'PASS', ran), gate('G9', 'PASS', ran)], null, SHA, { advisory: ['GM', 'G9'] });
  assert.equal(out.verdict, 'REJECTED');
  assert.deepEqual(ran, ['G0', 'G2', 'GM']);
});

test('збірка зламана (G0 FAIL): дорадчі не біжать', async () => {
  const ran: string[] = [];
  await runPipeline(['G0'], [gate('G0', 'FAIL', ran), gate('GM', 'PASS', ran)], null, SHA, { advisory: ['GM'] });
  assert.deepEqual(ran, ['G0']);
});

test('без advisory поведінка v1 без змін', async () => {
  const ran: string[] = [];
  const out = await runPipeline(['G0', 'G2'], [gate('G0', 'FAIL', ran), gate('G2', 'PASS', ran)], null, SHA);
  assert.equal(out.verdict, 'REJECTED');
  assert.deepEqual(out.results.map((r) => r.status), ['FAIL', 'NEVER_RAN']);
});

test('advisory-ворота, що кидають виняток, вердикт не ламають', async () => {
  const boom: Gate<null> = { id: 'GM', async run() { throw new Error('x'); } };
  const out = await runPipeline(['G0'], [gate('G0', 'PASS', []), boom], null, SHA, { advisory: ['GM'], classify: true });
  assert.equal(out.verdict, 'ACCEPTED');
  assert.equal(out.results.at(-1)?.advisory, true);
});
