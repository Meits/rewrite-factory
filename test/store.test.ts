import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChainedLog, verifyChain, acquireStoreLock } from '../src/adapters/chain-log.ts';
import { compareAssets } from '../src/core/assets.ts';
import { diffByBlock, blockDone, blockOf } from '../src/core/skeleton.ts';

test('журнал з ланцюжком: підміна, вилучення і вставка виявляються; секрет не потрапляє', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rf-chain-'));
  const p = join(dir, 'e.jsonl');
  const log = new ChainedLog(p, ['topsecret-value']);
  for (const i of [1, 2, 3, 4]) await log.append({ runId: 'r', type: 'step', data: { i, note: 'login topsecret-value' } });
  assert.deepEqual(await verifyChain(p), { ok: true, events: 4 });
  assert.ok(!(await readFile(p, 'utf8')).includes('topsecret-value'));
  const lines = (await readFile(p, 'utf8')).split('\n').filter(Boolean);
  await writeFile(p, [lines[0], lines[1]!.replace('"i":2', '"i":9'), lines[2], lines[3]].join('\n') + '\n');
  const tampered = await verifyChain(p);
  assert.equal(tampered.ok, false); assert.equal((tampered as { brokenAt: number }).brokenAt, 2);
  await writeFile(p, [lines[0], lines[2], lines[3]].join('\n') + '\n');
  const removed = await verifyChain(p);
  assert.equal(removed.ok, false); assert.match((removed as { reason: string }).reason, /prev/);
});

test('замок Store: живий власник блокує, мертвий знімається з подією в журналі', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rf-lock-'));
  const log = new ChainedLog(join(dir, 'events.jsonl'));
  const release = await acquireStoreLock(dir, log);
  await assert.rejects(() => acquireStoreLock(dir, log), /зайнятий/);
  await release();
  await writeFile(join(dir, 'lock.json'), JSON.stringify({ pid: 2147483000 }));
  const r2 = await acquireStoreLock(dir, log);
  assert.match(await readFile(join(dir, 'events.jsonl'), 'utf8'), /lock_recovered/);
  await r2();
});

test('asset: перекодований файл = відсутній + зайвий; порядок і шлях не важать', () => {
  const a = { kind: 'image' as const, hash: 'a'.repeat(64), bytes: 10 }; const b = { kind: 'image' as const, hash: 'b'.repeat(64), bytes: 11 };
  assert.deepEqual(compareAssets([a, b], [b, a]), []);
  assert.equal(compareAssets([a], [b]).length, 2);
  assert.equal(compareAssets([a, a], [a]).length, 1);
  assert.equal(compareAssets([a], []).length, 1);
});

test('блоковий DoD: один зламаний блок не розчиняється в середньому', () => {
  const el = (key: string, y: number, color = 'red') => ({ key, tag: 'div', text: 't', x: 0, y, w: 10, h: 10, styles: { color } });
  const ref = { pageHeight: 100, els: [el('body:1>header:1', 0), el('body:1>header:1>h1:1', 0), el('body:1>main:1', 20), el('body:1>main:1>p:1', 20)] };
  const got = { pageHeight: 100, els: [el('body:1>header:1', 0), el('body:1>header:1>h1:1', 0), el('body:1>main:1', 20), el('body:1>main:1>p:1', 30, 'blue')] };
  const d = diffByBlock(ref, got, 0);
  assert.equal(blockOf('body:1>main:1>p:1'), 'main:1');
  assert.equal(blockDone(d['header:1']!), true);
  assert.deepEqual(d['main:1'], { unpaired: 0, geometry: 1, paint: 1, text: 0 });
  assert.equal(blockDone(d['main:1']!), false);
});

test('Store: секрет із доказу воріт не потрапляє у <gate>.json і report.json', async () => {
  const { evaluateCandidate } = await import('../src/shell/evaluate.ts');
  const { hashTree } = await import('../src/adapters/fs-tree.ts');
  const dir = await mkdtemp(join(tmpdir(), 'rf-mask-'));
  const control = join(dir, 'control'); const cand = join(dir, 'cand'); const store = join(dir, 'store');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(control, { recursive: true }); await mkdir(cand, { recursive: true });
  await writeFile(join(control, 'x'), '1'); await writeFile(join(cand, 'a.txt'), 'a');
  const gate = { id: 'G0', run: async (_c: unknown, sha: string) => ({ gate: 'G0', status: 'FAIL', sha, evidence: ['токен topsecret-value у виводі'] }) };
  const ctx = { control: { dir: control, manifest: { visibleViewports: [1] }, holdoutViewports: [] }, candidateDir: cand, sourceDirs: [], profile: {}, controlHashBefore: await hashTree(control), scratchDir: dir, state: { captures: new Map() } };
  const ev = await evaluateCandidate(['G0'], [gate], ctx as never, store, 'r1', ['topsecret-value']);
  const d = join(store, ev.sha, 'r1');
  for (const f of ['G0.json', 'report.json']) assert.ok(!(await readFile(join(d, f), 'utf8')).includes('topsecret-value'), f);
});

test('GA: шрифт з іншим пакуванням (розмір у межах 2%) приймається, зображення лише за точним хешем, інший шрифт ні', () => {
  const font = (hash: string, bytes: number) => ({ kind: 'font' as const, hash, bytes });
  const img = (hash: string, bytes: number) => ({ kind: 'image' as const, hash, bytes });
  assert.deepEqual(compareAssets([font('a', 18400), font('b', 28804)], [font('c', 28872), font('d', 18496)]), []);
  assert.equal(compareAssets([font('a', 18400)], [font('c', 22000)]).length, 2);
  assert.equal(compareAssets([font('a', 18400), font('b', 28804)], [font('c', 18496)]).length, 1);
  assert.equal(compareAssets([img('x', 1466)], [img('y', 1466)]).length, 2);
  assert.equal(compareAssets([img('x', 1466)], []).length, 1);
});
