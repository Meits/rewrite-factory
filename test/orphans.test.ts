import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reapOrphans } from '../src/shell/orphans.ts';

const run = '/runs/ec';
const procs = [
  { pid: 1, ppid: 1, cmd: 'node static-server.mjs', cwd: `${run}/scratch/x` },
  { pid: 2, ppid: 77, cmd: 'node static-server.mjs', cwd: `${run}/scratch/x` },
  { pid: 3, ppid: 1, cmd: 'node static-server.mjs', cwd: '/runs/other' },
  { pid: 4, ppid: 1, cmd: 'vim file', cwd: run },
  { pid: 5, ppid: 1, cmd: 'php -S 127.0.0.1:9000', cwd: run },
];

test('reapOrphans: лише ppid=1, cwd у прогоні, шаблон ORPHAN; контейнери лише rf-eval-', async () => {
  const killed: number[] = []; const removed: string[] = [];
  const r = await reapOrphans(run, { listProcs: async () => procs, kill: (p) => { killed.push(p); },
    dockerList: async () => ['rf-eval-ab12', 'rf-schema-1', 'mysql'], dockerRm: async (n) => { removed.push(n); } });
  assert.deepEqual(killed, [1, 5]);
  assert.deepEqual(removed, ['rf-eval-ab12']);
  assert.equal(r.dockerAvailable, true);
});

test('reapOrphans: без Docker процеси все одно прибираються', async () => {
  const r = await reapOrphans(run, { listProcs: async () => [], kill: () => undefined, dockerList: async () => null, dockerRm: async () => undefined });
  assert.deepEqual(r, { killed: [], containers: [], dockerAvailable: false });
});

test('reapOrphans: процес, що вже зник, не ламає прибирання', async () => {
  const r = await reapOrphans(run, { listProcs: async () => procs.slice(0, 1), kill: () => { throw new Error('ESRCH'); }, dockerList: async () => [], dockerRm: async () => undefined });
  assert.equal(r.killed.length, 0);
});
