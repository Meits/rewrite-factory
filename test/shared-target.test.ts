import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireTarget, releaseTarget } from '../src/gates/target.ts';
import { evaluateCandidate } from '../src/shell/evaluate.ts';
import { hashTree } from '../src/adapters/fs-tree.ts';
import type { GateCtx, TargetProfile } from '../src/gates/context.ts';
import type { DatabaseProvider } from '../src/ports/database.ts';

const SERVER = `const p=Number(process.argv[1]);require('http').createServer((q,r)=>r.end('ok')).listen(p,'127.0.0.1')`;
const profile = { name: 't', components: [{ name: 'api', dir: 'api', build: { cmd: process.execPath, args: ['-e', '0'], timeoutMs: 5000 },
  start: { cmd: process.execPath, args: ['-e', SERVER, '{port}'], readyPath: '/', readyTimeoutMs: 5000 } }], database: { engine: 'postgres', dumpPath: 'd', freshPerEvaluation: true,
  envForComponents: { host: 'H', port: 'P', database: 'D', user: 'U', password: 'W' } } } as unknown as TargetProfile;

async function mk(log: string[]): Promise<GateCtx> {
  const root = await mkdtemp(join(tmpdir(), 'rf-shared-'));
  await mkdir(join(root, 'cand', 'api'), { recursive: true }); await mkdir(join(root, 'control'), { recursive: true });
  await writeFile(join(root, 'cand', 'a.txt'), 'a'); await writeFile(join(root, 'control', 'x'), '1');
  const db: DatabaseProvider = { async provision() { log.push('provision'); return { env: {}, dispose: async () => { log.push('dispose'); } }; } };
  return { control: { dir: join(root, 'control'), manifest: { visibleViewports: [1] }, holdoutViewports: [] } as never, candidateDir: join(root, 'cand'), sourceDirs: [], profile,
    controlHashBefore: await hashTree(join(root, 'control')), scratchDir: root, databaseProvider: db, state: { captures: new Map(), builtDir: join(root, 'cand') } };
}

test('acquireTarget: повторні виклики дають одну ціль і одну БД, release зупиняє, наступний acquire стартує нову', async () => {
  const log: string[] = []; const ctx = await mk(log);
  const a = await acquireTarget(ctx); const b = await acquireTarget(ctx);
  assert.equal(a, b); assert.deepEqual(log, ['provision']);
  await releaseTarget(ctx);
  assert.deepEqual(log, ['provision', 'dispose']);
  await assert.rejects(fetch(a.baseUrl + '/', { signal: AbortSignal.timeout(1000) }));
  await acquireTarget(ctx); assert.deepEqual(log, ['provision', 'dispose', 'provision']);
  await releaseTarget(ctx); await releaseTarget(ctx);
  assert.deepEqual(log, ['provision', 'dispose', 'provision', 'dispose']);
});

test('evaluateCandidate: ціль, яку підняли ворота, зупиняється наприкінці оцінки, навіть коли ворота падають', async () => {
  const log: string[] = []; const ctx = await mk(log);
  const gate = { id: 'G5', run: async (c: GateCtx) => { await acquireTarget(c); throw new Error('знімання впало'); } };
  const ev = await evaluateCandidate(['G5'], [gate as never], ctx, join(ctx.scratchDir, 'store'), 'r1');
  assert.notEqual(ev.results[0]!.status, 'PASS');
  assert.deepEqual(log, ['provision', 'dispose']); assert.equal(ctx.state.target, undefined);
  const log2: string[] = []; const ctx2 = await mk(log2);
  const ok = { id: 'G5', run: async (c: GateCtx) => { await acquireTarget(c); await acquireTarget(c); return { gate: 'G5', status: 'PASS', sha: 's', evidence: [] }; } };
  await evaluateCandidate(['G5'], [ok as never], ctx2, join(ctx2.scratchDir, 'store'), 'r2');
  assert.deepEqual(log2, ['provision', 'dispose']);
});
