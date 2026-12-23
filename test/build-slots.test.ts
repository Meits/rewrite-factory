import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BuildSlots, prepareSlot } from '../src/adapters/build-slots.ts';
import { cloneCachedDeps } from '../src/adapters/stack-runner.ts';
import { buildGates } from '../src/gates/gates.ts';
import { planGc } from '../src/shell/gc.ts';
import type { GateCtx, StackComponent, TargetProfile } from '../src/gates/context.ts';
import type { GateResult } from '../src/core/verdict.ts';

const g2 = buildGates().find((g) => g.id === 'G2')!;
const git = (cwd: string, ...a: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });
const has = (p: string): Promise<boolean> => access(p).then(() => true, () => false);
const node = (code: string) => ({ cmd: process.execPath, args: ['-e', code], timeoutMs: 20000 });

interface Fx { root: string; repo: string; scratch: string; cand: string; cache: string; log: string; slots: BuildSlots }

async function fixture(evals = 2): Promise<Fx> {
  const root = await mkdtemp(join(tmpdir(), 'rf-slots-'));
  const repo = join(root, 'target'); const scratch = join(root, 'scratch'); const cand = join(root, 'cand'); const cache = join(root, 'cache');
  await mkdir(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  await mkdir(join(cand, 'web', 'src'), { recursive: true }); await mkdir(cache, { recursive: true });
  await writeFile(join(cand, 'web', 'src', 'a.txt'), 'a');
  await writeFile(join(cand, 'web', 'src', 'stale.txt'), 's');
  await writeFile(join(cand, 'web', 'lock.json'), 'v1');
  const log = join(root, 'installs.log');
  return { root, repo, scratch, cand, cache, log, slots: new BuildSlots({ repo, root: scratch, evals, mainIds: ['main-check'] }) };
}

const comps = (log: string): StackComponent[] => [{
  name: 'web', dir: 'web',
  install: node(`require('fs').appendFileSync(${JSON.stringify(log)},'i\\n');require('fs').mkdirSync('node_modules/pkg',{recursive:true});require('fs').writeFileSync('node_modules/pkg/i.js','x')`),
  deps: { lockFile: 'lock.json', dir: 'node_modules' },
  build: node(`require('fs').mkdirSync('out',{recursive:true});require('fs').writeFileSync('out/o.txt','x')`), outputDir: 'out',
}];

const ctxOf = (f: Fx, unit: string, log = f.log): GateCtx => ({
  control: { dir: join(f.root, 'control') } as never, candidateDir: f.cand, sourceDirs: [], controlHashBefore: '', scratchDir: join(f.scratch, unit),
  profile: { name: 't', provenance: { requiredGlobs: [], forbiddenGlobs: [], maxBase64Run: 400, maxLineOverlap: 0.8 }, protectedGlobs: [], structureRules: [], components: comps(log) } as TargetProfile,
  state: { captures: new Map() }, depCacheDir: f.cache, slotLease: f.slots.lease(unit),
});
const installs = async (f: Fx): Promise<number> => (await readFile(f.log, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;

test('слоти: паралельні оцінки отримують різні слоти, зайва чекає, main окремо', async () => {
  const f = await fixture(2);
  const a = f.slots.lease('u1'); const b = f.slots.lease('u2'); const c = f.slots.lease('u3'); const m = f.slots.lease('main-check');
  const [sa, sb, sm] = await Promise.all([a.slot(), b.slot(), m.slot()]);
  assert.equal(new Set([sa.dir, sb.dir, sm.dir]).size, 3);
  assert.equal(f.slots.size, 3);
  let got = false;
  const pc = c.slot().then((s) => { got = true; return s; });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(got, false, 'третя оцінка чекає вільного слота');
  await a.release();
  assert.equal((await pc).dir, sa.dir);
  await Promise.all([b.release(), c.release(), m.release()]);
  assert.ok(await has(join(sa.dir, '.git')), 'слот це worktree цілі');
  assert.match(git(f.repo, 'worktree', 'list'), /slot-0/);
});

test('G2 у слоті: залежності не перестворюються без зміни lock, зайве зникає, зміна lock перестворює, повернений lock береться з кешу', async () => {
  const f = await fixture(1);
  const run = async (unit = 'u1'): Promise<{ r: GateResult; ctx: GateCtx }> => { const ctx = ctxOf(f, unit); const r = (await g2.run(ctx, 'sha')) as GateResult; await ctx.slotLease!.release(); return { r, ctx }; };

  const first = await run();
  assert.equal(first.r.status, 'PASS', first.r.evidence.join('; '));
  assert.equal(first.ctx.state.builtDir, join(f.scratch, 'slot-0'));
  assert.equal(await installs(f), 1);
  const slotWeb = join(f.scratch, 'slot-0', 'web');
  const inoBefore = (await stat(join(slotWeb, 'node_modules', 'pkg', 'i.js'))).ino;
  const markBefore = (await stat(join(slotWeb, 'node_modules', '.factory-deps-key'))).ino;

  // залишки попередньої збірки й файл, якого в новому кандидаті вже немає
  await writeFile(join(slotWeb, 'out', 'zombie.txt'), 'z');
  await writeFile(join(slotWeb, 'src', 'extra.txt'), 'e');
  await writeFile(join(f.cand, 'web', 'src', 'a.txt'), 'a2');
  const { rm } = await import('node:fs/promises');
  await rm(join(f.cand, 'web', 'src', 'stale.txt'));

  const second = await run('u2');
  assert.equal(second.r.status, 'PASS', second.r.evidence.join('; '));
  assert.equal(await installs(f), 1, 'install не повторюється');
  assert.equal((await stat(join(slotWeb, 'node_modules', 'pkg', 'i.js'))).ino, inoBefore);
  assert.equal((await stat(join(slotWeb, 'node_modules', '.factory-deps-key'))).ino, markBefore);
  assert.ok(second.r.evidence.some((e) => /мітка збігається/.test(e)), second.r.evidence.join('; '));
  assert.equal(await has(join(slotWeb, 'src', 'stale.txt')), false);
  assert.equal(await has(join(slotWeb, 'src', 'extra.txt')), false);
  assert.equal(await has(join(slotWeb, 'out', 'zombie.txt')), false);
  assert.equal(await readFile(join(slotWeb, 'src', 'a.txt'), 'utf8'), 'a2');

  await writeFile(join(f.cand, 'web', 'lock.json'), 'v2');
  const third = await run();
  assert.equal(third.r.status, 'PASS', third.r.evidence.join('; '));
  assert.equal(await installs(f), 2, 'інший lock = нова установка');

  await writeFile(join(f.cand, 'web', 'lock.json'), 'v1');
  const fourth = await run();
  assert.equal(fourth.r.status, 'PASS', fourth.r.evidence.join('; '));
  assert.equal(await installs(f), 2, 'повернений lock береться з кешу');
  assert.ok(fourth.r.evidence.some((e) => /клон з кешу/.test(e)), fourth.r.evidence.join('; '));
  assert.deepEqual((await readdir(f.scratch)).filter((n) => n.startsWith('slot-')), ['slot-0']);
});

test('prepareSlot не чіпає каталоги залежностей і не читає їх', async () => {
  const f = await fixture(1);
  const l = f.slots.lease('u'); const s = await l.slot();
  await mkdir(join(s.dir, 'web', 'node_modules', 'deep'), { recursive: true });
  await writeFile(join(s.dir, 'web', 'node_modules', 'deep', 'k.js'), 'k');
  const rep = await prepareSlot(s.dir, f.cand, new Set(['node_modules', '.git']), ['web/node_modules']);
  assert.equal(rep.removed, 0);
  assert.equal(await has(join(s.dir, 'web', 'node_modules', 'deep', 'k.js')), true);
  const again = await prepareSlot(s.dir, f.cand, new Set(['node_modules', '.git']), ['web/node_modules']);
  assert.deepEqual([again.copied, again.removed], [0, 0]);
  await l.release();
});

test('cloneCachedDeps: клон з кешу лише коли каталогу немає, install не запускається', async () => {
  const f = await fixture(1);
  const ctx = ctxOf(f, 'u'); await g2.run(ctx, 'sha'); await ctx.slotLease!.release();
  const work = join(f.root, 'work');
  await mkdir(join(work, 'web'), { recursive: true });
  await writeFile(join(work, 'web', 'lock.json'), 'v1');
  assert.deepEqual(await cloneCachedDeps(work, comps(f.log), f.cache), ['web']);
  assert.equal(await has(join(work, 'web', 'node_modules', 'pkg', 'i.js')), true);
  assert.deepEqual(await cloneCachedDeps(work, comps(f.log), f.cache), [], 'вдруге нічого');
  await writeFile(join(work, 'web', 'lock.json'), 'v-unknown');
  const w2 = join(f.root, 'work2'); await mkdir(join(w2, 'web'), { recursive: true }); await writeFile(join(w2, 'web', 'lock.json'), 'v-unknown');
  assert.deepEqual(await cloneCachedDeps(w2, comps(f.log), f.cache), [], 'кешу для ключа немає');
  assert.equal(await installs(f), 1);
});

test('gc: слоти scratch/slot-* видаляються без залишків у target/.git/worktrees', async () => {
  const f = await fixture(2);
  const run = f.root;
  await mkdir(join(run, 'store'), { recursive: true });
  await writeFile(join(run, 'store', 'driver-state.v2.json'), JSON.stringify({ stage: 'DONE' }));
  await writeFile(join(run, 'store', 'events.jsonl'), '');
  const l = f.slots.lease('u'); const s = await l.slot();
  await prepareSlot(s.dir, f.cand, new Set(['.git']), []);
  await l.release();
  const regs = async (): Promise<string[]> => (await readdir(join(f.repo, '.git', 'worktrees')).catch(() => [])).sort();
  assert.deepEqual(await regs(), ['slot-0']);
  const deps = { dockerList: async () => null, dockerRm: async () => undefined, listProcs: async () => [], kill: () => undefined, log: () => undefined };
  const plan = await planGc(run, { noExportCheck: true, deps });
  assert.equal(plan.refused, undefined);
  const scratch = plan.items.find((i) => i.what === 'scratch/**')!;
  await scratch.run!();
  assert.deepEqual(await readdir(f.scratch), [], 'scratch спорожнений');
  const left = await regs();
  assert.deepEqual(left, [], `gc лишив записи слотів у target/.git/worktrees: ${left.join(', ')}`);
});

test('після gc слот створюється знову: BuildSlots чистить застарілу реєстрацію worktree', async () => {
  const f = await fixture(1);
  const l = f.slots.lease('u'); const s = await l.slot(); await l.release();
  const { rm } = await import('node:fs/promises');
  await rm(s.dir, { recursive: true, force: true });
  const again = new BuildSlots({ repo: f.repo, root: f.scratch, evals: 1 });
  const l2 = again.lease('u'); const s2 = await l2.slot();
  assert.equal(s2.dir, s.dir);
  assert.ok(await has(join(s2.dir, '.git')));
  await l2.release();
});
