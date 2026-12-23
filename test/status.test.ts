import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activityOf, aggregate, changedFiles, collectStatus, formatStatus, newestMtime, unitSlug } from '../src/shell/status-cli.ts';
import { startViewer } from '../src/shell/viewer-server.ts';

const state = {
  stage: 'BUILD',
  units: {
    foundation: { state: { status: 'ACCEPTED', rounds: 1 }, model: 'm', history: [{ round: 1, model: 'm', verdict: 'ACCEPTED', firstFail: null, ts: 't' }] },
    'context:a': { state: { status: 'blocked', rounds: 3 }, model: 'o', history: [{ round: 3, model: 'o', verdict: 'REJECTED', firstFail: 'G4', ts: 't' }] },
    'route:x': { state: { status: 'in-progress', rounds: 1 }, model: 'm', history: [] },
    'route:y': { state: { status: 'todo', rounds: 0 }, history: [] },
  },
};
const ev = (runId: string, type: string, data: Record<string, unknown>) => ({ ts: 't', runId, type, data });
const events = [
  ev('r', 'slice_round', { sliceId: 'context:a', round: 3 }),
  ev('r', 'slice_verdict', { sliceId: 'context:a', sha: 'S1', verdict: 'REJECTED' }),
  ev('r-context:a', 'gate', { gate: 'G0', status: 'PASS', sha: 'OLD' }),
  ev('r-context:a', 'gate', { gate: 'G4', status: 'FAIL', sha: 'S1', durationMs: 5 }),
  ev('r-context:a', 'gate', { gate: 'G9', status: 'FAIL', sha: 'S1', advisory: true }),
  ev('r-context:a', 'gate', { gate: 'G2', status: 'PASS', sha: 'S1' }),
];

test('агрегація: лічильники, hard і дорадчі ворота окремо, посилання на звіт', () => {
  const v = aggregate(state, events, Date.parse('2026-01-01T00:00:00Z'));
  assert.deepEqual(v.counts, { accepted: 1, inProgress: 1, blocked: 1, todo: 1, total: 4 });
  const a = v.units.find((u) => u.id === 'context:a')!;
  assert.deepEqual(a.hardFail, ['G4']);
  assert.deepEqual(a.advisoryFail, ['G9']);
  assert.equal(a.report, 'S1/r-context:a/report.json');
  assert.equal(a.kind, 'context');
  assert.equal(v.units.find((u) => u.id === 'foundation')!.kind, 'foundation');
  assert.equal(v.units.find((u) => u.id === 'route:y')!.report, null);
});

test('NEVER_RAN не вважається непройденим, а ворота скинутої одиниці (history порожня) ігноруються', () => {
  const ev2 = [ev('r', 'slice_round', { sliceId: 'route:x' }), ev('r-route:x', 'gate', { gate: 'G1', status: 'FAIL', sha: 'Z' }), ev('r-context:a', 'gate', { gate: 'G4', status: 'FAIL', sha: 'S1' }), ev('r-context:a', 'gate', { gate: 'G9', status: 'NEVER_RAN', sha: 'S1' })];
  const v = aggregate(state, ev2, 0);
  assert.deepEqual(v.units.find((u) => u.id === 'route:x')!.hardFail, []);
  assert.deepEqual(v.units.find((u) => u.id === 'context:a')!.advisoryFail, []);
});

test('без подій воріт перші непройдені беруться з history', () => {
  const v = aggregate(state, [], 0);
  assert.deepEqual(v.units.find((u) => u.id === 'context:a')!.hardFail, ['G4']);
});

test('slug збігається з driver-v2', () => { assert.equal(unitSlug('context:a/b'), 'context_a_b'); });

for (const [name, files, expected] of [
  ['файли у корені', ['a.txt'], 1],
  ['vendor/node_modules/.git ігноруються', ['vendor/x', 'node_modules/y', '.git/z'], 0],
] as const) {
  test(`активність: ${name}`, async () => {
    const d = await mkdtemp(join(tmpdir(), 'rf-st-'));
    for (const f of files) { await mkdir(join(d, f, '..'), { recursive: true }); await writeFile(join(d, f), 'x'); await utimes(join(d, f), 1000, 1000); }
    const m = await newestMtime(d);
    assert.equal(m === null ? 0 : 1, expected);
  });
}

test('активність: найсвіжіший mtime і зміни на тимчасовому git-репо; кеш 15 с', async () => {
  const d = await mkdtemp(join(tmpdir(), 'rf-st-'));
  execFileSync('git', ['init', '-q'], { cwd: d });
  await writeFile(join(d, 'old.txt'), 'x'); await utimes(join(d, 'old.txt'), 1000, 1000);
  await mkdir(join(d, 'node_modules')); await writeFile(join(d, 'node_modules', 'new.js'), 'x');
  await writeFile(join(d, 'fresh.txt'), 'x'); await utimes(join(d, 'fresh.txt'), 5000, 5000);
  assert.equal(await newestMtime(d), 5000_000);
  assert.equal(await changedFiles(d), 3); // old, fresh і каталог node_modules/ (untracked каталог = один запис)
  const t = 1_000_000;
  const first = await activityOf(d, t);
  await writeFile(join(d, 'more.txt'), 'x');
  assert.deepEqual(await activityOf(d, t + 14_000), first);
  assert.notDeepEqual(await activityOf(d, t + 16_000), first);
});

test('collectStatus + текст + /api/v2 на фікстурному прогоні', async () => {
  const run = await mkdtemp(join(tmpdir(), 'rf-run-'));
  await mkdir(join(run, 'store'), { recursive: true });
  await writeFile(join(run, 'store', 'driver-state.v2.json'), JSON.stringify(state));
  await writeFile(join(run, 'store', 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  await mkdir(join(run, 'work', 'context_a'), { recursive: true });
  await writeFile(join(run, 'work', 'context_a', 'f.txt'), 'x');
  const v = await collectStatus(run, Date.now(), 0);
  assert.ok(v);
  assert.ok(v.units.find((u) => u.id === 'context:a')!.lastActivity);
  assert.equal(v.units.find((u) => u.id === 'route:x')!.lastActivity, null);
  const text = formatStatus(v);
  assert.match(text, /стадія BUILD · прийнято 1\/4 · в роботі 1 · заблоковано 1 · todo 1/);
  assert.match(text, /G4 \(дорадчі: G9\)/);
  const srv = await startViewer(join(run, 'store'), join(run, 'none'), 0);
  try {
    const api = await fetch(srv.url + '/api/v2').then((r) => r.json()) as { counts: { total: number } };
    assert.equal(api.counts.total, 4);
  } finally { srv.stop(); }
  assert.equal(await collectStatus(join(run, 'nope')), null);
});
