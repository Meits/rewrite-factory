import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitWorkspacePort } from '../src/adapters/git-workspace.ts';
import { applyGc, countTree, planGc, type GcDeps, type Proc } from '../src/shell/gc.ts';
import { main } from '../src/shell/gc-cli.ts';

const has = (p: string): Promise<boolean> => access(p).then(() => true, () => false);
const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8' });

interface Fx { root: string; run: string; target: string; exportDir: string; dockerRemoved: string[]; killed: number[]; deps: Partial<GcDeps>; procs: Proc[] }

async function fixture(o: { stage?: string; report?: string | null; exported?: boolean } = {}): Promise<Fx> {
  const root = await mkdtemp(join(tmpdir(), 'rf-gc-'));
  const run = join(root, 'runs', 'proj');
  const target = join(run, 'target');
  const exportDir = join(root, 'exported');
  await mkdir(join(target, 'api'), { recursive: true });
  await writeFile(join(target, 'api', 'a.php'), 'a\n');
  const port = new GitWorkspacePort(target, join(run, 'work'));
  await port.init({ tag: 'v1-base' });
  git(target, 'tag', 'backup/keep');
  // злита одиниця
  const m = await port.open('merged-unit');
  await writeFile(join(m.dir, 'api', 'm.php'), 'm\n');
  await m.commit('m');
  const q = await port.merge(m);
  assert.ok(q.ok);
  // незлита
  const u = await port.open('open-unit');
  await writeFile(join(u.dir, 'api', 'u.php'), 'u\n');
  await u.commit('u');
  for (const [d, f] of [['scratch/x', 'f.txt'], ['scratch/y', 'g.txt'], ['cache/deps/node_modules', 'h.js'], ['cache/check-locks', 'l'], ['control', 'c.json'], ['control.v1', 'c.json'], ['reference-src', 'r.php'], ['dump', 'd.sql'], ['store/' + 'a'.repeat(64) + '/shots/images', 'p.png'], ['store/' + 'a'.repeat(64) + '/shots', 'keep.json']] as const) {
    await mkdir(join(run, d), { recursive: true });
    await writeFile(join(run, d, f), 'data');
  }
  await writeFile(join(run, 'manifest.json'), '{}');
  await writeFile(join(run, 'store', 'driver-state.v2.json'), JSON.stringify({ stage: o.stage ?? 'DONE' }));
  const ev = o.exported === false ? '' : JSON.stringify({ type: 'exported', data: { dir: exportDir } }) + '\n';
  await writeFile(join(run, 'store', 'events.jsonl'), ev);
  if (o.report !== null) { await mkdir(exportDir, { recursive: true }); await writeFile(join(exportDir, 'EXPORT-REPORT.md'), o.report ?? '# звіт\nEXPORT: OK\n'); }
  await mkdir(join(root, 'runs', '_smoke'), { recursive: true });
  await writeFile(join(root, 'runs', '_smoke', 's.txt'), 'smoke');
  await mkdir(join(root, 'runs-staging', 'old'), { recursive: true });
  await writeFile(join(root, 'runs-staging', 'old', 'o.txt'), 'old');
  const fx: Fx = { root, run, target, exportDir, dockerRemoved: [], killed: [], procs: [], deps: {} };
  fx.deps = {
    dockerList: async () => ['rf-eval-a', 'rf-schema-b', 'rf-other-pg', 'unrelated'],
    dockerRm: async (n) => { fx.dockerRemoved.push(n); },
    listProcs: async () => fx.procs,
    kill: (pid) => { fx.killed.push(pid); },
    log: () => {},
  };
  return fx;
}

const snapshot = async (dir: string): Promise<string[]> => (await readdir(dir, { recursive: true })).sort();

test('dry-run нічого не змінює, план містить очікувані рядки', async () => {
  const fx = await fixture();
  const before = await snapshot(fx.root);
  const branches = git(fx.target, 'branch', '--list');
  const plan = await planGc(fx.run, { deps: fx.deps });
  assert.equal(plan.refused, undefined);
  const whats = plan.items.map((i) => i.what);
  assert.ok(whats.includes('scratch/**') && whats.includes('cache/deps/**'));
  assert.deepEqual(await snapshot(fx.root), before);
  assert.equal(git(fx.target, 'branch', '--list'), branches);
  assert.deepEqual(fx.dockerRemoved, []);
  const code = await main([fx.run], fx.deps);
  assert.equal(code, 0);
  assert.deepEqual(await snapshot(fx.root), before);
});

test('apply: видаляє scratch і cache/deps, лишає cache/check-locks', async () => {
  const fx = await fixture();
  const r = await applyGc(await planGc(fx.run, { deps: fx.deps }), { deps: fx.deps });
  assert.deepEqual(r.failed, []);
  assert.deepEqual(await readdir(join(fx.run, 'scratch')), []);
  assert.deepEqual(await readdir(join(fx.run, 'cache', 'deps')), []);
  assert.ok(await has(join(fx.run, 'cache', 'check-locks', 'l')));
  assert.ok((await readFile(join(fx.run, 'store', 'gc-report.md'), 'utf8')).includes('scratch/**'));
});

test('злита гілка і work-тека видаляються, незлита лишається', async () => {
  const fx = await fixture();
  const plan = await planGc(fx.run, { deps: fx.deps });
  assert.ok(plan.items.some((i) => i.what.startsWith('work/open-unit') && i.run === undefined));
  await applyGc(plan, { deps: fx.deps });
  assert.equal(await has(join(fx.run, 'work', 'merged-unit')), false);
  assert.equal(await has(join(fx.run, 'work', 'open-unit', 'api', 'u.php')), true);
  const branches = git(fx.target, 'branch', '--list');
  assert.ok(!branches.includes('unit/merged-unit'));
  assert.ok(branches.includes('unit/open-unit'));
});

test('store, control, target/.git, reference-src, dump, manifest, теги backup/* не зачеплені; images заархівовано', async () => {
  const fx = await fixture();
  await applyGc(await planGc(fx.run, { deps: fx.deps }), { deps: fx.deps });
  for (const p of ['control/c.json', 'control.v1/c.json', 'reference-src/r.php', 'dump/d.sql', 'manifest.json', 'store/driver-state.v2.json', 'store/events.jsonl', `store/${'a'.repeat(64)}/shots/keep.json`, 'target/.git/HEAD']) assert.ok(await has(join(fx.run, p)), p);
  assert.ok(git(fx.target, 'tag', '--list', 'backup/*').includes('backup/keep'));
  assert.equal(await has(join(fx.run, 'store', 'a'.repeat(64), 'shots', 'images')), false);
  const list = execFileSync('tar', ['-tzf', join(fx.run, 'store-archive.tar.gz')], { encoding: 'utf8' });
  assert.ok(list.includes('images/p.png'));
});

test('збій архівування: images лишаються', async () => {
  const fx = await fixture();
  const deps = { ...fx.deps, archive: async () => { throw new Error('tar впав'); } };
  const r = await applyGc(await planGc(fx.run, { deps }), { deps });
  assert.equal(r.failed.length, 1);
  assert.ok(await has(join(fx.run, 'store', 'a'.repeat(64), 'shots', 'images', 'p.png')));
});

test('стадія не DONE → відмова, навіть у dry-run і з --no-export-check', async () => {
  const fx = await fixture({ stage: 'RELEASE_REVIEW' });
  const plan = await planGc(fx.run, { deps: fx.deps, noExportCheck: true });
  assert.match(plan.refused ?? '', /RELEASE_REVIEW/);
  await assert.rejects(applyGc(plan, { deps: fx.deps }));
  assert.equal(await main([fx.run, '--no-export-check'], fx.deps), 1);
});

test('немає зеленого звіту експорту → відмова; --no-export-check лише для dry-run', async () => {
  for (const o of [{ report: null }, { report: 'EXPORT: FAIL\n' }, { exported: false }]) {
    const fx = await fixture(o);
    assert.ok((await planGc(fx.run, { deps: fx.deps })).refused);
    assert.equal(await main([fx.run, '--apply'], fx.deps), 1);
    const dry = await planGc(fx.run, { deps: fx.deps, noExportCheck: true });
    assert.equal(dry.refused, undefined);
    await assert.rejects(applyGc(dry, { deps: fx.deps }), /no-export-check/);
    assert.equal(await main([fx.run, '--apply', '--no-export-check'], fx.deps), 2);
    assert.equal(await main([fx.run, '--no-export-check'], fx.deps), 0);
    assert.ok(await has(join(fx.run, 'scratch', 'x', 'f.txt')));
  }
});

test('Docker: лише rf-eval-/rf-schema-, rf-other-pg не в плані; Docker недоступний → примітка', async () => {
  const fx = await fixture();
  const plan = await planGc(fx.run, { deps: fx.deps });
  const dockers = plan.items.filter((i) => i.what.startsWith('docker ')).map((i) => i.what);
  assert.deepEqual(dockers, ['docker rf-eval-a', 'docker rf-schema-b']);
  await applyGc(plan, { deps: fx.deps });
  assert.deepEqual(fx.dockerRemoved, ['rf-eval-a', 'rf-schema-b']);
  const no = await planGc(fx.run, { deps: { ...fx.deps, dockerList: async () => null } });
  assert.ok(no.notes.some((n) => n.includes('Docker недоступний')));
});

test('процеси: лише сироти (ppid 1) з cwd у прогоні', async () => {
  const fx = await fixture();
  fx.procs = [
    { pid: 11, ppid: 1, cmd: 'php -S 127.0.0.1:5000 -t public', cwd: join(fx.run, 'stand') },
    { pid: 12, ppid: 500, cmd: 'php -S 127.0.0.1:5001', cwd: join(fx.run, 'stand') },
    { pid: 13, ppid: 1, cmd: 'php -S 127.0.0.1:5002', cwd: '/elsewhere' },
    { pid: 14, ppid: 1, cmd: 'node static-server.mjs', cwd: fx.run },
  ];
  const plan = await planGc(fx.run, { deps: fx.deps });
  await applyGc(plan, { deps: fx.deps });
  assert.deepEqual(fx.killed, [11, 14]);
});

test('сусідні теки: без --siblings лише примітка, з прапорцем — видаляються', async () => {
  const fx = await fixture();
  const plan = await planGc(fx.run, { deps: fx.deps });
  assert.ok(plan.notes.some((n) => n.includes('_smoke')));
  await applyGc(plan, { deps: fx.deps });
  assert.ok(await has(join(fx.root, 'runs', '_smoke', 's.txt')));
  const withSib = await planGc(fx.run, { deps: fx.deps, siblings: true });
  await applyGc(withSib, { deps: fx.deps });
  assert.equal(await has(join(fx.root, 'runs', '_smoke')), false);
  assert.equal(await has(join(fx.root, 'runs-staging', 'old')), false);
  assert.ok(await has(join(fx.run, 'manifest.json')));
});

test('підрахунок обривається за лімітом часу', async () => {
  const fx = await fixture();
  let t = 0;
  const c = await countTree(join(fx.run, 'target'), 5, () => (t += 10));
  assert.equal(c.truncated, true);
});

async function archiveFixture(): Promise<Fx> {
  const fx = await fixture();
  for (const [d, f] of [['control/private', 'accounts.json'], ['control/holdout', 'h.json']] as const) {
    await mkdir(join(fx.run, d), { recursive: true });
    await writeFile(join(fx.run, d, f), 'secret');
  }
  await writeFile(join(fx.run, 'control', 'holdout.json'), 'secret');
  await writeFile(join(fx.run, 'store', 'v4-metrics.tsv'), 'unit\tms\n');
  await writeFile(join(fx.run, 'reference-src', '.env.local'), 'DB_PASSWORD=x');
  await writeFile(join(fx.run, 'reference-src', '.env.example'), 'DB_PASSWORD=');
  fx.deps = { ...fx.deps, isMerged: async () => true };
  return fx;
}

const realMerge: Partial<GcDeps> = { isMerged: async (_r, id) => id === 'merged-unit' };

test('--archive: незлита одиниця з незакоміченими змінами → відмова', async () => {
  const fx = await archiveFixture();
  await writeFile(join(fx.run, 'work', 'open-unit', 'api', 'dirty.php'), 'x\n');
  const plan = await planGc(fx.run, { archive: true, deps: { ...fx.deps, ...realMerge } });
  assert.match(plan.refused ?? '', /незакомічені зміни.*open-unit/);
});

test('--archive: незлита закомічена одиниця: гілка лишається в архіві', async () => {
  const fx = await archiveFixture();
  const opts = { archive: true, deps: { ...fx.deps, ...realMerge } };
  const r = await applyGc(await planGc(fx.run, opts), opts);
  assert.deepEqual(r.failed, []);
  const unpacked = await mkdtemp(join(tmpdir(), 'rf-gc-un-'));
  execFileSync('tar', ['-xzf', `${fx.exportDir}.factory-run.tar.gz`, '-C', unpacked]);
  const gd = join(unpacked, 'target', '.git');
  assert.match(git(unpacked, '--git-dir', gd, 'ls-tree', '-r', '--name-only', 'unit/open-unit'), /api\/u\.php/);
  assert.equal(git(unpacked, '--git-dir', gd, 'branch', '--list', 'unit/merged-unit').trim(), '');
});

test('--archive: архів уже існує → відмова', async () => {
  const fx = await archiveFixture();
  await writeFile(`${fx.exportDir}.factory-run.tar.gz`, 'x');
  const plan = await planGc(fx.run, { archive: true, deps: fx.deps });
  assert.match(plan.refused ?? '', /архів уже існує/);
});

test('--archive: dry-run нічого не змінює і показує, що лишається', async () => {
  const fx = await archiveFixture();
  const before = await snapshot(fx.run);
  const plan = await planGc(fx.run, { archive: true, deps: fx.deps });
  assert.equal(plan.refused, undefined);
  assert.deepEqual(plan.archive?.kept, ['control/holdout', 'control/holdout.json', 'control/private']);
  assert.ok(plan.archive?.paths.includes('target/.git'));
  assert.ok(!plan.items.some((i) => i.what.includes('images')));
  assert.deepEqual(await snapshot(fx.run), before);
});

test('--archive: apply пакує незамінне, лишає статистику у фабриці й секрети на місці', async () => {
  const fx = await archiveFixture();
  const opts = { archive: true, deps: fx.deps };
  const r = await applyGc(await planGc(fx.run, opts), opts);
  assert.deepEqual(r.failed, []);
  const list = execFileSync('tar', ['-tzf', `${fx.exportDir}.factory-run.tar.gz`], { encoding: 'utf8' });
  for (const p of ['target/.git/HEAD', 'store/events.jsonl', 'control/c.json', 'reference-src/r.php', 'dump/d.sql', 'manifest.json', `store/${'a'.repeat(64)}/shots/images/p.png`]) assert.ok(list.includes(p), p);
  assert.ok(!/control\/(private|holdout)/.test(list));
  assert.ok(!list.includes('.env.local'));
  assert.ok(list.includes('reference-src/.env.example'));
  assert.ok(!list.includes('scratch/'));
  assert.deepEqual(await snapshot(fx.run), ['ARCHIVED.md', 'control', 'control/holdout', 'control/holdout.json', 'control/holdout/h.json', 'control/private', 'control/private/accounts.json', 'kept-secrets', 'kept-secrets/reference-src', 'kept-secrets/reference-src/.env.local']);
  const stats = join(fx.root, 'runs-archive', 'proj');
  for (const f of ['events.jsonl', 'v4-metrics.tsv', 'driver-state.v2.json', 'manifest.json', 'EXPORT-REPORT.md', 'gc-report.md']) assert.ok(await has(join(stats, f)), f);
  assert.equal(r.reportPath, join(stats, 'gc-report.md'));
  const unpacked = await mkdtemp(join(tmpdir(), 'rf-gc-un-'));
  execFileSync('tar', ['-xzf', `${fx.exportDir}.factory-run.tar.gz`, '-C', unpacked]);
  assert.match(git(unpacked, '--git-dir', join(unpacked, 'target', '.git'), 'log', '--oneline', 'main'), /m/);
});

test('--archive: кількість файлів в архіві не збігається → з прогону нічого не видалено', async () => {
  const fx = await archiveFixture();
  const opts = { archive: true, deps: { ...fx.deps, archiveEntries: async () => 1 } };
  const r = await applyGc(await planGc(fx.run, opts), opts);
  assert.match(r.failed.join('\n'), /в архіві 1 файлів/);
  for (const p of ['store/events.jsonl', 'control/c.json', 'reference-src/r.php', 'target/.git/HEAD', 'manifest.json']) assert.ok(await has(join(fx.run, p)), p);
  assert.ok(!(await has(join(fx.root, 'runs-archive'))));
});

test('--archive: помилка попереднього кроку → архів не робиться', async () => {
  const fx = await archiveFixture();
  const opts = { archive: true, deps: { ...fx.deps, dockerRm: async () => { throw new Error('docker впав'); } } };
  const r = await applyGc(await planGc(fx.run, opts), opts);
  assert.match(r.failed.join('\n'), /пропущено/);
  assert.ok(!(await has(`${fx.exportDir}.factory-run.tar.gz`)));
  assert.ok(await has(join(fx.run, 'store', 'events.jsonl')));
});
