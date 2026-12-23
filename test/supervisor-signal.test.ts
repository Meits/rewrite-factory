import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { supervise } from '../src/shell/supervisor.ts';

const worker = new URL('./fixtures/term-worker.mjs', import.meta.url).pathname;
const base = (store: string, mode: string) => ({ cmd: process.execPath, args: [worker, store, mode], cwd: store, storeDir: store, runId: 't', staleMs: 60_000, pollMs: 100, maxRestarts: 3, restartDelayMs: 0, killGraceMs: 400 });
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function pidOf(store: string): Promise<number> {
  for (let i = 0; i < 100; i++) {
    const t = await readFile(join(store, 'pid'), 'utf8').catch(() => '');
    if (t !== '') return Number(t);
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('воркер не стартував');
}

for (const mode of ['exit', 'ignore']) {
  test(`SIGTERM супервізора гасить драйвер (${mode}) і не перезапускає`, { timeout: 20000 }, async () => {
    const store = await mkdtemp(join(tmpdir(), 'rf-supsig-'));
    const run = supervise(base(store, mode));
    let pid = 0;
    try {
      pid = await pidOf(store);
      assert.ok(alive(pid));
      process.kill(process.pid, 'SIGTERM');
      const r = await run;
      assert.equal(r.ok, false);
      assert.equal(r.restarts, 0);
      for (let i = 0; i < 40 && alive(pid); i++) await new Promise((res) => setTimeout(res, 50));
      assert.equal(alive(pid), false, 'драйвер мусить бути мертвим');
      const ev = await readFile(join(store, 'events.jsonl'), 'utf8');
      assert.match(ev, /supervisor_signal/);
      assert.doesNotMatch(ev, /worker_restart/);
    } finally {
      if (pid > 0) { try { process.kill(-pid, 'SIGKILL'); } catch { /* вже мертвий */ } }
      await Promise.race([run, new Promise((r) => setTimeout(r, 2000))]);
    }
  });
}
