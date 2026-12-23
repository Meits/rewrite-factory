import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MergeQueue, type FastCheck } from '../src/shell/merge-queue.ts';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { GitWorkspacePort } from '../src/adapters/git-workspace.ts';

async function fixture(): Promise<{ port: GitWorkspacePort; target: string }> {
  const root = await mkdtemp(join(tmpdir(), 'rf-mq-'));
  const target = join(root, 'target');
  await mkdir(join(target, 'api'), { recursive: true });
  for (const f of ['a', 'b', 'c0']) await writeFile(join(target, 'api', `${f}.php`), `${f}\n`);
  const port = new GitWorkspacePort(target, join(root, 'work'));
  await port.init({ tag: 'v1-base' });
  return { port, target };
}

const okCheck: FastCheck = async () => ({ ok: true, evidence: [] });

test('черга: паралельно поставлені одиниці зливаються послідовно, історія лінійна', async () => {
  const { port, target } = await fixture();
  const order: string[] = [];
  const q = new MergeQueue(port, async (ws) => { order.push(`check:${ws.unitId}`); await new Promise((r) => setTimeout(r, 30)); order.push(`done:${ws.unitId}`); return { ok: true, evidence: [] }; });
  const files: Record<string, string> = { u1: 'api/a.php', u2: 'api/b.php', u3: 'api/c.php' };
  const wss = await Promise.all(Object.keys(files).map((u) => port.open(u)));
  for (const w of wss) await writeFile(join(w.dir, files[w.unitId]!), w.unitId);
  const out = await Promise.all(wss.map((w) => q.enqueue(w)));
  assert.deepEqual(out.map((o) => o.status), ['MERGED', 'MERGED', 'MERGED']);
  assert.deepEqual(order, ['check:u1', 'done:u1', 'check:u2', 'done:u2', 'check:u3', 'done:u3']);
  assert.equal(execFileSync('git', ['rev-list', '--merges', '--count', 'main'], { cwd: target, encoding: 'utf8' }).trim(), '0');
  assert.equal(execFileSync('git', ['rev-list', '--count', 'main'], { cwd: target, encoding: 'utf8' }).trim(), '4');
});

const SCENARIOS: readonly { name: string; check: FastCheck; second: Record<string, string>; expect: string[] }[] = [
  { name: 'конфлікт одного разу = STALE', check: okCheck, second: { 'api/a.php': 'x\n' }, expect: ['MERGED', 'STALE'] },
  { name: 'швидка перевірка впала = CHECK_FAILED, main не рухається', check: async (ws) => ({ ok: ws.unitId === 'u1', evidence: ['G2: FAIL'] }), second: { 'api/b.php': 'x\n' }, expect: ['MERGED', 'CHECK_FAILED'] },
];

for (const s of SCENARIOS) {
  test(`черга: ${s.name}`, async () => {
    const { port } = await fixture();
    const q = new MergeQueue(port, s.check);
    const w1 = await port.open('u1'); const w2 = await port.open('u2');
    await writeFile(join(w1.dir, 'api/a.php'), 'u1\n');
    for (const [f, t] of Object.entries(s.second)) await writeFile(join(w2.dir, f), t);
    const r1 = await q.enqueue(w1); const head = await port.mainRef();
    const r2 = await q.enqueue(w2);
    assert.deepEqual([r1.status, r2.status], s.expect);
    if (r2.status !== 'MERGED') assert.equal(await port.mainRef(), head);
  });
}

test('черга: два конфлікти поспіль = BLOCKED, а після успіху лічильник скидається', async () => {
  const { port } = await fixture();
  const q = new MergeQueue(port, okCheck);
  const w1 = await port.open('u1'); const w2 = await port.open('u2');
  await writeFile(join(w1.dir, 'api/a.php'), 'u1\n'); await writeFile(join(w2.dir, 'api/a.php'), 'u2\n');
  assert.equal((await q.enqueue(w1)).status, 'MERGED');
  assert.equal((await q.enqueue(w2)).status, 'STALE');
  assert.equal((await q.enqueue(w2)).status, 'BLOCKED');
  assert.equal((await q.enqueue(w2)).status, 'BLOCKED');
  const w3 = await port.open('u3');
  await writeFile(join(w3.dir, 'api/b.php'), 'u3\n');
  assert.equal((await q.enqueue(w3)).status, 'MERGED');
});
