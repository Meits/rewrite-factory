import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { progressHealth, sliceCounts, STALL_MS, type RunProgress } from '../src/core/run-progress.ts';
import { readEventsTail, readProgress, writeProgress } from '../src/shell/progress.ts';
import { validateManifest } from '../src/core/manifest.ts';
import { startViewer } from '../src/shell/viewer-server.ts';
import { ChainedLog } from '../src/adapters/chain-log.ts';

const base: RunProgress = {
  runId: 'r1', state: 'SLICES', startedAt: '2026-12-21T10:00:00.000Z', updatedAt: '2026-12-21T10:10:00.000Z',
  budget: { maxMs: 100, usedMs: 10, maxAttempts: 3, usedAttempts: 1 },
  slices: [{ id: 'a', status: 'ACCEPTED', rounds: 1 }, { id: 'b', status: 'blocked', rounds: 3, model: 'claude-opus-5-5' }, { id: 'c', status: 'todo', rounds: 0 }],
};
const t0 = Date.parse(base.updatedAt);

test('здоров’я: свіжий запис = running, старший за 3 хв = stalled, людина і кінець не вважаються завислими', () => {
  assert.equal(progressHealth(base, t0 + STALL_MS - 1), 'running');
  assert.equal(progressHealth(base, t0 + STALL_MS + 1), 'stalled');
  assert.equal(progressHealth({ ...base, waitingFor: 'ревʼю каталогу' }, t0 + 10 * STALL_MS), 'waiting-human');
  assert.equal(progressHealth({ ...base, state: 'DONE' }, t0 + 10 * STALL_MS), 'finished');
  assert.equal(progressHealth({ ...base, state: 'STOPPED' }, t0 + 10 * STALL_MS), 'finished');
  assert.deepEqual(sliceCounts(base), { ACCEPTED: 1, blocked: 1, todo: 1 });
});

test('Store: запис атомарний, зіпсований файл читається як null, хвіст журналу лише ts/type/data', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rf-prog-'));
  assert.equal(await readProgress(dir), null);
  await writeProgress(dir, base);
  assert.deepEqual(await readProgress(dir), base);
  const log = new ChainedLog(join(dir, 'events.jsonl'));
  for (const i of [1, 2, 3]) await log.append({ runId: 'r1', type: 'gate', data: { i } });
  const tail = await readEventsTail(dir, 2);
  assert.equal(tail.length, 2);
  assert.deepEqual(Object.keys(tail[0]!).sort(), ['data', 'ts', 'type']);
});

test('/api/run віддає прогрес, здоров’я і хвіст; без файлу progress = null', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rf-api-'));
  const v = await startViewer(dir, new URL('../viewer', import.meta.url).pathname, 0);
  try {
    const empty = await (await fetch(v.url + '/api/run')).json() as { progress: unknown; health: unknown };
    assert.equal(empty.progress, null); assert.equal(empty.health, null);
    await writeProgress(dir, { ...base, updatedAt: new Date().toISOString() });
    const r = await (await fetch(v.url + '/api/run')).json() as { progress: RunProgress; health: string };
    assert.equal(r.progress.runId, 'r1'); assert.equal(r.health, 'running');
  } finally { v.stop(); }
});

test('маніфест: commit має бути повним SHA', () => {
  const m = { id: 'x', sources: [{ role: 'mono', path: '/p' }], target: { description: 'd', stack: 's', roles: ['back'] }, reference: { baseUrl: 'http://x', commit: '0123456' }, data: { kind: 'synthetic', note: '' }, budget: { maxAttempts: 3, maxMs: 1 }, visibleViewports: [1] };
  const bad = validateManifest(m); assert.equal(bad.ok, false);
  const ok = validateManifest({ ...m, reference: { baseUrl: 'http://x', commit: '0123456789abcdef0123456789abcdef01234567' } }); assert.equal(ok.ok, true);
});
