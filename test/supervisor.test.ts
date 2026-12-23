import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { supervise } from '../src/shell/supervisor.ts';
import { readProgress } from '../src/shell/progress.ts';
import { verifyChain } from '../src/adapters/chain-log.ts';

const worker = new URL('./fixtures/hang-worker.mjs', import.meta.url).pathname;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('наглядач: завислий процес (живий, без пульсу) вбивається і перезапускається без людини', { timeout: 60000 }, async () => {
  const store = await mkdtemp(join(tmpdir(), 'rf-sup-'));
  const r = await supervise({ cmd: process.execPath, args: [worker, store, 'hang'], cwd: store, storeDir: store, runId: 't', staleMs: 1500, pollMs: 200, maxRestarts: 3, restartDelayMs: 0 });
  assert.deepEqual(r, { ok: true, restarts: 1 });
  const hungPid = Number(await readFile(join(store, 'first-run.pid'), 'utf8'));
  assert.equal(alive(hungPid), false, 'завислий процес вбито');
  const events = await readFile(join(store, 'events.jsonl'), 'utf8');
  assert.match(events, /worker_restart/); assert.match(events, /немає пульсу/); assert.match(events, /worker_done/);
  assert.equal((await verifyChain(join(store, 'events.jsonl'))).ok, true);
});

test('наглядач: після ліміту перезапусків прогін зупиняється зі STOPPED і причиною, а не крутиться вічно', { timeout: 60000 }, async () => {
  const store = await mkdtemp(join(tmpdir(), 'rf-sup-'));
  const r = await supervise({ cmd: process.execPath, args: [worker, store, 'fail'], cwd: store, storeDir: store, runId: 't', staleMs: 5000, pollMs: 100, maxRestarts: 2, restartDelayMs: 0 });
  assert.equal(r.ok, false); assert.match((r as { reason: string }).reason, /ліміт перезапусків 2/);
  const p = await readProgress(store);
  assert.equal(p?.state, 'STOPPED'); assert.match(p?.waitingFor ?? '', /код виходу 1/);
});

test('термінальний код виходу воркера (STOPPED за станом): супервізор не перезапускає', { timeout: 30000 }, async () => {
  const store = await mkdtemp(join(tmpdir(), 'rf-sup-'));
  const r = await supervise({ cmd: process.execPath, args: [worker, store, 'stopped'], cwd: store, storeDir: store, runId: 't', staleMs: 5000, pollMs: 100, maxRestarts: 5, restartDelayMs: 0 });
  assert.equal(r.ok, false); assert.equal(r.restarts, 0); assert.match((r as { reason: string }).reason, /STOPPED/);
  assert.doesNotMatch(await readFile(join(store, 'events.jsonl'), 'utf8'), /worker_restart/);
});
