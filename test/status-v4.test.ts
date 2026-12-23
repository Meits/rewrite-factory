import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectStatus, formatStatus } from '../src/shell/status-cli.ts';
import { startViewer } from '../src/shell/viewer-server.ts';
import { appendDebts, redDebt } from '../src/core/debts.ts';

const NOW = Date.parse('2026-12-22T18:00:00Z');

test('status v4: parked, борги за класами, хвилин до дедлайну; /api/v2 дає посилання на зображення зі Store', async () => {
  const run = await mkdtemp(join(tmpdir(), 'rf-st4-'));
  const store = join(run, 'store');
  await mkdir(store, { recursive: true });
  const u = (status: string, rounds = 1) => ({ state: { status, rounds }, model: 'm', history: [{ round: 1, model: 'm', verdict: 'REJECTED', firstFail: 'GV', ts: 'x' }] });
  await writeFile(join(store, 'driver-state.v2.json'), JSON.stringify({ stage: 'BUILD', deadline: new Date(NOW + 95 * 60_000).toISOString(), units: { 'route:a': u('ACCEPTED'), 'route:b': u('parked', 2), 'route:c': u('in-progress'), 'route:d': u('todo', 0) } }));
  const img = join(store, 'abc', 'run-route_a', 'images', 'k.diff.png');
  await appendDebts(store, [
    redDebt('route:b', 'GV', ['GET /api/x → 500'], 'x'),
    { unit: 'route:a', gate: 'G5', class: 'parity', evidence: ['diff_px=9'], images: [img, '/чужий/шлях.png'], at: 'x' },
    { unit: 'route:a', gate: 'REQ', class: 'request', evidence: ['потрібне поле'], at: 'x' },
  ]);
  const v = await collectStatus(run, NOW, 0);
  assert.ok(v);
  assert.equal(v.parked, 1); assert.equal(v.minutesToDeadline, 95);
  assert.deepEqual(v.debts.byClass, { red: 1, parity: 1, tests: 0, request: 1 }); assert.equal(v.debts.redOpen, 1);
  const text = formatStatus(v);
  assert.match(text, /прийнято 1\/4 · в роботі 1 · заблоковано 0 · todo 1 · parked 1 · до дедлайну 95 хв/);
  assert.match(text, /борги: 3 \(red 1, з них відкритих 1; parity 1; tests 0; request 1\)/);
  const srv = await startViewer(store, join(run, 'none'), 0);
  try {
    const api = await fetch(srv.url + '/api/v2').then((r) => r.json()) as { debts: { items: { images?: string[] }[] }; parked: number };
    assert.equal(api.parked, 1);
    assert.deepEqual(api.debts.items[1]!.images, ['/data/abc/run-route_a/images/k.diff.png', '/чужий/шлях.png']);
  } finally { srv.stop(); }
});

test('status без боргів і дедлайну виглядає як раніше: без parked і рядка боргів', async () => {
  const run = await mkdtemp(join(tmpdir(), 'rf-st4-'));
  await mkdir(join(run, 'store'), { recursive: true });
  await writeFile(join(run, 'store', 'driver-state.v2.json'), JSON.stringify({ stage: 'BUILD', units: { 'route:a': { state: { status: 'todo', rounds: 0 } } } }));
  const text = formatStatus((await collectStatus(run, NOW, 0))!);
  assert.doesNotMatch(text, /parked|борги|дедлайну/);
});
