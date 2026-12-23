import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeEvaluator, type EvidenceSink } from '../src/shell/compose.ts';
import { FIXTURE_PROFILE } from '../src/shell/selfcheck.ts';
import { verifyChain, ChainedLog, serialize } from '../src/adapters/chain-log.ts';
import { createPool, withFileLock } from '../src/core/resource-pool.ts';
import type { Gate } from '../src/core/pipeline.ts';
import type { GateCtx } from '../src/gates/context.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const MANIFEST = { id: 'm1', sources: [{ role: 'mono', path: '/x/orig' }], target: { stack: 's', description: 'd', roles: ['front'] }, reference: { baseUrl: 'http://127.0.0.1:1' },
  data: { kind: 'synthetic', note: 'n' }, budget: { maxAttempts: 1, maxMs: 1000 }, visibleViewports: [375, 1440] };
const FILES: Record<string, unknown> = {
  'manifest.json': MANIFEST, 'catalog.json': { version: 1, slices: ['s1', 's2', 's3'].map((id) => ({ id, route: '/', states: [{ id: 'default', actions: [] }] })) },
  'thresholds.json': { maxDiffPixels: 0 }, 'exceptions.json': [], 'holdout.json': { viewports: [768] }, 'sweep.json': null,
};

async function runDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'rf-par-'));
  await mkdir(join(d, 'control', 'private'), { recursive: true });
  for (const [f, v] of Object.entries(FILES)) await writeFile(join(d, 'control', f), JSON.stringify(v));
  for (const u of ['s1', 's2', 's3']) { await mkdir(join(d, 'work', u), { recursive: true }); await writeFile(join(d, 'work', u, 'a.txt'), u); }
  return d;
}

test('дві оцінки одночасно: події накладаються, ланцюжок цілий, scratch і докази окремі, Store не заблоковано', async () => {
  const d = await runDir();
  const spans = new Map<string, { start: number; end: number }>(); const scratches: string[] = [];
  const gate: Gate<GateCtx> = { id: 'G0', async run(ctx, sha) {
    const id = ctx.candidateDir.split('/').at(-1)!;
    const start = Date.now(); scratches.push(ctx.scratchDir);
    await sleep(300);
    spans.set(id, { start, end: Date.now() });
    return { gate: 'G0', status: 'PASS', sha, evidence: [`кандидат ${id}`] };
  } };
  const ev = makeEvaluator({ runDir: d, profile: FIXTURE_PROFILE, gates: [gate], expected: ['G0'] });
  const sinks = { s1: { lines: [] } as EvidenceSink, s2: { lines: [] } as EvidenceSink };
  const [a, b] = await Promise.all((['s1', 's2'] as const).map((u) => ev(u, join(d, 'work', u), { evidence: sinks[u] })));
  assert.equal(a!.verdict, 'ACCEPTED'); assert.equal(b!.verdict, 'ACCEPTED');
  const s1 = spans.get('s1')!; const s2 = spans.get('s2')!;
  assert.ok(Math.min(s1.end, s2.end) - Math.max(s1.start, s2.start) > 100, `перекриття ${JSON.stringify([s1, s2])}`);
  assert.equal(new Set(scratches).size, 2);
  assert.deepEqual(sinks.s1.lines, ['G0: PASS — кандидат s1']); assert.deepEqual(sinks.s2.lines, ['G0: PASS — кандидат s2']);
  const chain = await verifyChain(join(d, 'store', 'events.jsonl'));
  assert.deepEqual(chain, { ok: true, events: 6 });
  const index = JSON.parse(await readFile(join(d, 'store', 'index.json'), 'utf8')) as { runId: string }[];
  assert.deepEqual(index.map((e) => e.runId).sort(), ['m1-s1', 'm1-s2']);
  assert.equal((await readdir(join(d, 'store'))).includes('lock.json'), false, 'замок знято');
});

for (const n of [4, 16, 40]) {
  test(`ChainedLog: ${n} паралельних дописувань не рвуть ланцюжок`, async () => {
    const d = await mkdtemp(join(tmpdir(), 'rf-chainpar-'));
    const log = new ChainedLog(join(d, 'e.jsonl'));
    await Promise.all(Array.from({ length: n }, (_, i) => log.append({ runId: 'r', type: 't', data: { i } })));
    assert.deepEqual(await verifyChain(join(d, 'e.jsonl')), { ok: true, events: n });
  });
}

test('serialize: помилка однієї роботи не зупиняє чергу', async () => {
  const order: number[] = [];
  const r = await Promise.allSettled([serialize('k', async () => { order.push(1); throw new Error('x'); }), serialize('k', async () => { order.push(2); return 2; })]);
  assert.deepEqual(order, [1, 2]); assert.equal(r[0]!.status, 'rejected'); assert.equal((r[1] as PromiseFulfilledResult<number>).value, 2);
});

for (const c of [{ limit: 1, jobs: 5 }, { limit: 2, jobs: 6 }, { limit: 4, jobs: 4 }, { limit: 4, jobs: 9 }]) {
  test(`Pool: ліміт ${c.limit}, робіт ${c.jobs} — одночасно не більше ліміту й ліміт досягається`, async () => {
    const pool = createPool({ agent: c.limit, eval: 1 });
    let now = 0; let max = 0;
    await Promise.all(Array.from({ length: c.jobs }, () => pool.run('agent', async () => { now++; max = Math.max(max, now); await sleep(30); now--; })));
    assert.equal(max, Math.min(c.limit, c.jobs)); assert.equal(pool.peak().agent, max);
  });
}

test('Pool: виняток роботи звільняє слот; види незалежні; невідомий вид і поганий ліміт відхиляються', async () => {
  const pool = createPool({ agent: 1, eval: 1 });
  await assert.rejects(pool.run('agent', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await pool.run('agent', async () => 'ok'), 'ok');
  let evalStarted = false;
  const hold = pool.run('agent', () => sleep(80));
  await pool.run('eval', async () => { evalStarted = true; });
  assert.ok(evalStarted); await hold;
  await assert.rejects(pool.run('nope' as 'agent', async () => 1), /невідомий вид/);
  assert.throws(() => createPool({ agent: 0 }), /ліміт пулу/);
});

test('withFileLock: взаємне виключення і зняття замка мертвого процесу', async () => {
  const d = await mkdtemp(join(tmpdir(), 'rf-flock-'));
  let inside = 0; let max = 0;
  await Promise.all([1, 2, 3].map(() => withFileLock(join(d, 'l'), async () => { inside++; max = Math.max(max, inside); await sleep(40); inside--; })));
  assert.equal(max, 1);
  assert.equal(await withFileLock(join(d, 'нема', 'глибоко', 'l'), async () => 'батьківський каталог створено'), 'батьківський каталог створено');
  await mkdir(join(d, 'dead')); await writeFile(join(d, 'dead', 'pid'), '2147483000');
  assert.equal(await withFileLock(join(d, 'dead'), async () => 'взято'), 'взято');
  await mkdir(join(d, 'busy')); await writeFile(join(d, 'busy', 'pid'), String(process.pid));
  await assert.rejects(withFileLock(join(d, 'busy'), async () => 1, 150), /не звільнився/);
});
