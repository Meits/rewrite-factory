import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitWorkspacePort } from '../src/adapters/git-workspace.ts';
import { changedFromWorkspace } from '../src/shell/baseline.ts';

const exists = (p: string) => access(p).then(() => true, () => false);

export async function fixture(): Promise<{ port: GitWorkspacePort; target: string; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'rf-ws-'));
  const target = join(root, 'target');
  await mkdir(join(target, 'api'), { recursive: true }); await mkdir(join(target, 'vendor'), { recursive: true });
  await writeFile(join(target, 'api/a.php'), 'a\n'); await writeFile(join(target, 'api/b.php'), 'b\n'); await writeFile(join(target, 'vendor/x.php'), 'x\n');
  const port = new GitWorkspacePort(target, join(root, 'work'));
  await port.init({ tag: 'v1-base', exclude: ['vendor/'] });
  return { port, target, root };
}

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();

test('init: main + тег бази, exclude не потрапляє в коміт, повторний виклик нічого не міняє', async () => {
  const { port, target } = await fixture();
  const first = await port.mainRef();
  assert.equal(git(target, 'rev-parse', 'v1-base^{commit}'), first);
  assert.deepEqual(git(target, 'ls-files').split('\n'), ['api/a.php', 'api/b.php']);
  assert.deepEqual(await port.init({ tag: 'v1-base', exclude: ['vendor/'] }), { mainRef: first });
  assert.equal(git(target, 'rev-list', '--count', 'main'), '1');
  assert.equal((await readFile(join(target, '.git/info/exclude'), 'utf8')).split('\n').filter((l) => l === 'vendor/').length, 1);
});

const CHANGES: readonly { name: string; apply: (dir: string) => Promise<void>; expected: string[] }[] = [
  { name: 'зміна файла', apply: (d) => writeFile(join(d, 'api/a.php'), 'a2\n'), expected: ['api/a.php'] },
  { name: 'новий файл у новому каталозі', apply: async (d) => { await mkdir(join(d, 'app'), { recursive: true }); await writeFile(join(d, 'app/n.php'), 'n'); }, expected: ['app/n.php'] },
  { name: 'видалення', apply: async (d) => { execFileSync('git', ['rm', '-q', 'api/b.php'], { cwd: d }); }, expected: ['api/b.php'] },
  { name: 'ігноровані залежності не рахуються', apply: async (d) => { await mkdir(join(d, 'vendor'), { recursive: true }); await writeFile(join(d, 'vendor/y.php'), 'y'); }, expected: [] },
];

for (const c of CHANGES) {
  test(`changedFiles/diff: ${c.name}`, async () => {
    const { port } = await fixture();
    const ws = await port.open('u1');
    await c.apply(ws.dir);
    assert.deepEqual(await ws.changedFiles(), c.expected);
    assert.equal((await ws.diff()).includes('diff --git'), c.expected.length > 0);
    await ws.commit('x');
    assert.deepEqual(await ws.changedFiles(), c.expected, 'після коміту diff від baseRef той самий');
  });
}

test('commit без змін повертає HEAD, зі змінами новий коміт', async () => {
  const { port } = await fixture();
  const ws = await port.open('u1');
  const h0 = await ws.commit('нічого');
  assert.equal(h0, await port.mainRef());
  await writeFile(join(ws.dir, 'api/a.php'), 'z');
  assert.notEqual(await ws.commit('зміна'), h0);
});

test('повторне відкриття fresh: гілка скидається на main, нові файли зникають, ігноровані залежності лишаються, каталог той самий', async () => {
  const { port } = await fixture();
  const ws = await port.open('u1');
  await mkdir(join(ws.dir, 'vendor'), { recursive: true }); await writeFile(join(ws.dir, 'vendor/keep.php'), 'k');
  await writeFile(join(ws.dir, 'junk.txt'), 'j'); await writeFile(join(ws.dir, 'api/a.php'), 'changed'); await ws.commit('c');
  await writeFile(join(ws.dir, 'junk2.txt'), 'j');
  const again = await port.open('u1', { fresh: true });
  assert.equal(again.dir, ws.dir);
  assert.equal(await exists(join(again.dir, 'junk.txt')), false);
  assert.equal(await exists(join(again.dir, 'junk2.txt')), false);
  assert.equal(await readFile(join(again.dir, 'api/a.php'), 'utf8'), 'a\n');
  assert.equal(await exists(join(again.dir, 'vendor/keep.php')), true);
  assert.deepEqual(await again.changedFiles(), []);
});

test('changedFromWorkspace відсіює службові каталоги', async () => {
  const { port } = await fixture();
  const ws = await port.open('u1');
  await mkdir(join(ws.dir, 'node_modules/p'), { recursive: true }); await writeFile(join(ws.dir, 'node_modules/p/i.js'), 'x'); await writeFile(join(ws.dir, 'api/a.php'), 'q');
  assert.deepEqual(await changedFromWorkspace(ws, new Set(['node_modules'])), ['api/a.php']);
});

const REBASE_CASES: readonly { name: string; unit1: Record<string, string>; unit2: Record<string, string>; ok: boolean; conflicts: string[] }[] = [
  { name: 'різні файли: rebase чистий', unit1: { 'api/a.php': 'u1\n' }, unit2: { 'api/b.php': 'u2\n' }, ok: true, conflicts: [] },
  { name: 'один файл, різні зміни: конфлікт', unit1: { 'api/a.php': 'u1\n' }, unit2: { 'api/a.php': 'u2\n' }, ok: false, conflicts: ['api/a.php'] },
];

for (const c of REBASE_CASES) {
  test(`rebase після merge іншої одиниці: ${c.name}`, async () => {
    const { port } = await fixture();
    const w1 = await port.open('u1'); const w2 = await port.open('u2');
    for (const [f, t] of Object.entries(c.unit1)) await writeFile(join(w1.dir, f), t);
    for (const [f, t] of Object.entries(c.unit2)) await writeFile(join(w2.dir, f), t);
    assert.equal((await port.rebase(w1)).ok, true);
    assert.equal((await port.merge(w1)).ok, true);
    const mainAfter = await port.mainRef();
    const r = await port.rebase(w2);
    assert.equal(r.ok, c.ok);
    if (r.ok) { assert.equal(w2.baseRef, mainAfter); assert.deepEqual(await w2.changedFiles(), Object.keys(c.unit2)); }
    else {
      assert.deepEqual(r.conflictFiles, c.conflicts);
      assert.equal(git(w2.dir, 'status', '--porcelain'), '', 'rebase скасовано, копія цілa');
      assert.equal(await readFile(join(w2.dir, 'api/a.php'), 'utf8'), 'u2\n');
    }
  });
}

test('merge без rebase після руху main = відмова, main не змінюється', async () => {
  const { port } = await fixture();
  const w1 = await port.open('u1'); const w2 = await port.open('u2');
  await writeFile(join(w1.dir, 'api/a.php'), '1'); await writeFile(join(w2.dir, 'api/b.php'), '2');
  await port.rebase(w1); await port.rebase(w2);
  assert.equal((await port.merge(w1)).ok, true);
  const head = await port.mainRef();
  const m = await port.merge(w2);
  assert.equal(m.ok, false);
  assert.equal(await port.mainRef(), head);
});

test('чужа копія відхиляється', async () => {
  const { port } = await fixture();
  await assert.rejects(port.rebase({ unitId: 'x', dir: '/nope', baseRef: 'a', changedFiles: async () => [], diff: async () => '', commit: async () => '' }), /відкрита не цим портом/);
});

test('init: службові файли виконавців ігноруються, .factory ні', async () => {
  const { target } = await fixture();
  await mkdir(join(target, '.tmp-img'), { recursive: true }); await mkdir(join(target, '.factory'), { recursive: true });
  const ignored = (f: string) => { try { execFileSync('git', ['check-ignore', '-q', f], { cwd: target }); return true; } catch { return false; } };
  assert.equal(ignored('.tmp-img/a.png'), true);
  assert.equal(ignored('api/vendor.link'), true);
  assert.equal(ignored('.factory/x'), false);
  const port = new GitWorkspacePort(target, join(target, '..', 'work'));
  await port.init({ tag: 'v1-base', exclude: ['vendor/'] });
  assert.equal((await readFile(join(target, '.git/info/exclude'), 'utf8')).split('\n').filter((l) => l === '*.link').length, 1);
});

async function cacheFixture(): Promise<{ port: GitWorkspacePort; target: string; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'rf-cache-'));
  const target = join(root, 'target');
  await mkdir(join(target, 'api'), { recursive: true });
  await writeFile(join(target, 'api/a.php'), 'a\n'); await writeFile(join(target, 'api/b.php'), 'b\n'); await writeFile(join(target, 'api/.deptrac.cache'), 'c0\n');
  const port = new GitWorkspacePort(target, join(root, 'work'));
  await port.init({ tag: 'v1-base' });
  assert.ok(git(target, 'ls-files').includes('api/.deptrac.cache'));
  await port.init({ tag: 'v1-base', toolCaches: ['api/.deptrac.cache'] });
  return { port, target, root };
}

test('toolCaches: відстежуваний кеш знімається з git при init, дві гілки зливаються без STALE', async () => {
  const { port, target } = await cacheFixture();
  assert.ok(!git(target, 'ls-files').includes('.deptrac.cache'));
  assert.match(git(target, 'log', '-1', '--format=%s'), /кеші інструментів поза git/);
  const { MergeQueue } = await import('../src/shell/merge-queue.ts');
  const q = new MergeQueue(port, async () => ({ ok: true, evidence: [] }));
  const w1 = await port.open('u1'); const w2 = await port.open('u2');
  await writeFile(join(w1.dir, 'api/a.php'), 'u1\n'); await writeFile(join(w1.dir, 'api/.deptrac.cache'), 'one\n');
  await writeFile(join(w2.dir, 'api/b.php'), 'u2\n'); await writeFile(join(w2.dir, 'api/.deptrac.cache'), 'two\n');
  assert.deepEqual(await w1.changedFiles(), ['api/a.php']);
  assert.equal((await q.enqueue(w1)).status, 'MERGED');
  assert.equal((await q.enqueue(w2)).status, 'MERGED');
  assert.ok(!git(target, 'ls-files').includes('.deptrac.cache'));
});

test('toolCaches: гілка зі старим відстежуваним кешем і брудний кеш у головній копії не блокують злиття', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rf-dirty-'));
  const target = join(root, 'target');
  await mkdir(join(target, 'api'), { recursive: true });
  await writeFile(join(target, 'api/a.php'), 'a\n'); await writeFile(join(target, 'api/.deptrac.cache'), 'c0\n');
  const port = new GitWorkspacePort(target, join(root, 'work'));
  await port.init({ tag: 'v1-base' }); // кеш відстежується в main
  const w = await port.open('u1');
  await writeFile(join(w.dir, 'api/a.php'), 'u1\n');
  await port.init({ tag: 'v1-base', toolCaches: ['api/.deptrac.cache'] }); // main знімає кеш
  await writeFile(join(target, 'api/.deptrac.cache'), 'dirty\n');
  const { MergeQueue } = await import('../src/shell/merge-queue.ts');
  const out = await new MergeQueue(port, async () => ({ ok: true, evidence: [] })).enqueue(w);
  assert.equal(out.status, 'MERGED');
});

test('isMerged: гілка-предок main або без власних змін = true; з незлитою роботою = false', async () => {
  const { port } = await fixture();
  const { MergeQueue } = await import('../src/shell/merge-queue.ts');
  const q = new MergeQueue(port, async () => ({ ok: true, evidence: [] }));
  const w1 = await port.open('u1'); const w2 = await port.open('u2'); const w3 = await port.open('u3');
  await writeFile(join(w1.dir, 'api/a.php'), 'u1\n'); await w1.commit('u1');
  await writeFile(join(w2.dir, 'api/b.php'), 'u2\n'); await w2.commit('u2');
  assert.equal(await port.isMerged('u1'), false);
  assert.equal(await port.isMerged('u3'), true);
  assert.equal(await port.isMerged('nope'), false);
  await q.enqueue(w1);
  assert.equal(await port.isMerged('u1'), true);
  assert.equal(await port.isMerged('u2'), false);
});
