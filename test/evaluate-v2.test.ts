import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { hashTreeMemo } from '../src/adapters/fs-tree.ts';
import { evaluateCandidate } from '../src/shell/evaluate.ts';
import type { Gate } from '../src/core/pipeline.ts';
import type { GateCtx } from '../src/gates/context.ts';
import type { PipelineProgress } from '../src/core/pipeline.ts';

const run = promisify(execFile);

async function ctxOf(): Promise<{ ctx: GateCtx; store: string }> {
  const root = await mkdtemp(join(tmpdir(), 'rf-ev2-'));
  for (const d of ['control', 'cand', 'scratch', 'store']) await mkdir(join(root, d));
  await writeFile(join(root, 'cand', 'a.txt'), 'a'); await writeFile(join(root, 'control', 'c.json'), '{}');
  const ctx = { control: { dir: join(root, 'control'), holdoutViewports: [], manifest: { visibleViewports: [] } } as never, candidateDir: join(root, 'cand'), sourceDirs: [], controlHashBefore: await hashTreeMemo(join(root, 'control')), scratchDir: join(root, 'scratch'),
    profile: { name: 't', provenance: { requiredGlobs: [], forbiddenGlobs: [], maxBase64Run: 400, maxLineOverlap: 0.8 }, protectedGlobs: [], structureRules: [], components: [{ name: 'c', dir: '.', build: { cmd: 'x', args: [], timeoutMs: 1000 } }] },
    state: { captures: new Map() } } as unknown as GateCtx;
  return { ctx, store: join(root, 'store') };
}
const gate = (id: string, fn: (ctx: GateCtx, sha: string) => Promise<unknown>): Gate<GateCtx> => ({ id, run: fn });
const pass = (id: string) => gate(id, async (_c, sha) => ({ gate: id, status: 'PASS', sha, evidence: ['ok'] }));

const cases: { name: string; gates: (hang: () => void) => Gate<GateCtx>[]; opts: Parameters<typeof evaluateCandidate>[6]; verdict: string; first?: string; cause?: string }[] = [
  { name: 'v1: виняток воріт = NEVER_RAN, вердикт NOT_EARNED', gates: () => [gate('G1', async () => { throw Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT' }); })], opts: {}, verdict: 'NOT_EARNED', first: 'NEVER_RAN' },
  { name: 'v2: відсутній бінарник = ERROR infra, вердикт INFRA_ERROR', gates: () => [gate('G1', async () => { throw Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT' }); })], opts: { v2: true }, verdict: 'INFRA_ERROR', first: 'ERROR', cause: 'infra' },
  { name: 'v2: дедлайн вбиває дерево (onDeadline) і дає INFRA_ERROR', gates: (hang) => [gate('G1', () => new Promise(() => hang()))], opts: { v2: true, deadlineMs: 80 }, verdict: 'INFRA_ERROR', first: 'ERROR', cause: 'infra' },
  { name: 'v2: усе PASS = ACCEPTED', gates: () => [pass('G1')], opts: { v2: true }, verdict: 'ACCEPTED' },
];
for (const c of cases) {
  test(`evaluateCandidate: ${c.name}`, async () => {
    const { ctx, store } = await ctxOf();
    const seen: PipelineProgress[] = [];
    const ev = await evaluateCandidate(['G1'], c.gates(() => undefined), ctx, store, 'r-u', [], { ...c.opts, onProgress: (e) => seen.push(e) });
    assert.equal(ev.verdict, c.verdict);
    if (c.first !== undefined) { assert.equal(ev.results[0]!.status, c.first); assert.equal(ev.results[0]!.cause, c.cause); }
    if (c.opts?.v2 === true) assert.deepEqual(seen.map((e) => e.type), ['gate_start', 'gate_end'], 'пульс: старт і кінець воріт');
    else assert.deepEqual(seen, [], 'v1 пульсу не пише');
  });
}

test('drive2 --fake-agent на фікстурі доходить до DONE, журнал цілий, у цілі гілки одиниць', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rf-fx-'));
  const src = new URL('./fixtures/run-v2/', import.meta.url).pathname;
  for (const e of ['manifest.json', 'control', 'target']) await cp(join(src, e), join(dir, e), { recursive: true });
  const cli = new URL('../src/shell/cli.ts', import.meta.url).pathname;
  const { stdout } = await run(process.execPath, [cli, 'drive2', join(dir, 'manifest.json'), '--fake-agent']);
  assert.match(stdout, /стан: DONE/);
  const log = (await readFile(join(dir, 'store', 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string });
  assert.ok(log.filter((e) => e.type === 'merge').length >= 4);
  const again = await run(process.execPath, [cli, 'drive2', join(dir, 'manifest.json'), '--fake-agent']);
  assert.match(again.stdout, /стан: DONE/, 'повторний запуск ідемпотентний');
});

test('drive2 відмовляє, коли Control v2 не відповідає затвердженню', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rf-fx-'));
  const src = new URL('./fixtures/run-v2/', import.meta.url).pathname;
  for (const e of ['manifest.json', 'control', 'target']) await cp(join(src, e), join(dir, e), { recursive: true });
  const cat = JSON.parse(await readFile(join(dir, 'control', 'catalog.json'), 'utf8')) as { units: { id: string; kind: string; owns?: string[] }[] };
  cat.units.find((u) => u.id === 'route:home')!.owns!.push('web/extra/**');
  await writeFile(join(dir, 'control', 'catalog.json'), JSON.stringify(cat, null, 2));
  const cli = new URL('../src/shell/cli.ts', import.meta.url).pathname;
  const { stdout } = await run(process.execPath, [cli, 'drive2', join(dir, 'manifest.json'), '--fake-agent']);
  assert.match(stdout, /відмова старту.*catalogSha256/);
});
