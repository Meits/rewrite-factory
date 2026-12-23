import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { supervise } from '../src/shell/supervisor.ts';

const pulse = new URL('./fixtures/pulse-worker.mjs', import.meta.url).pathname;
const base = (store: string, mode: string, over = {}) => ({ cmd: process.execPath, args: [pulse, store, mode], cwd: store, storeDir: store, runId: 't', staleMs: 1500, pollMs: 200, maxRestarts: 3, restartDelayMs: 0, killGraceMs: 500, ...over });

test('F4: довга робота з пульсом довше за staleMs не вбивається', { timeout: 30000 }, async () => {
  const store = await mkdtemp(join(tmpdir(), 'rf-sup41-'));
  const r = await supervise(base(store, 'beat'));
  assert.deepEqual(r, { ok: true, restarts: 0 });
  assert.doesNotMatch(await readFile(join(store, 'events.jsonl'), 'utf8'), /worker_restart/);
});

test('F4: вихід зі станом очікування (код 0, напр. RELEASE_REVIEW) не перезапускається', { timeout: 30000 }, async () => {
  const store = await mkdtemp(join(tmpdir(), 'rf-sup41-'));
  const r = await supervise(base(store, 'release'));
  assert.deepEqual(r, { ok: true, restarts: 0 });
});

test('F4: додатковий термінальний код (2: оригінал не відповідає) не перезапускається', { timeout: 30000 }, async () => {
  const store = await mkdtemp(join(tmpdir(), 'rf-sup41-'));
  const r = await supervise(base(store, 'code2', { terminalCodes: [2] }));
  assert.equal(r.ok, false); assert.equal(r.restarts, 0);
  assert.doesNotMatch(await readFile(join(store, 'events.jsonl'), 'utf8'), /worker_restart/);
});
