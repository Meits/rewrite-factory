import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, stat, utimes, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashTree, hashTreeMemo } from '../src/adapters/fs-tree.ts';

async function tree(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'rf-memo-'));
  await mkdir(join(d, 'sub'), { recursive: true });
  await writeFile(join(d, 'a.txt'), 'aaaa'); await writeFile(join(d, 'sub', 'b.png'), 'bbbb');
  return d;
}

test('hashTreeMemo: збігається з hashTree, повторний виклик без змін дає той самий хеш', async () => {
  const d = await tree();
  const full = await hashTree(d);
  assert.equal(await hashTreeMemo(d), full);
  assert.equal(await hashTreeMemo(d), full);
});

test('hashTreeMemo: підміна вмісту тієї ж довжини з поверненим mtime виявляється (ctime)', async () => {
  const d = await tree(); const f = join(d, 'a.txt');
  const before = await hashTreeMemo(d); const st = await stat(f);
  await new Promise((r) => setTimeout(r, 20));
  await writeFile(f, 'zzzz'); await utimes(f, st.atime, st.mtime);
  const after = await hashTreeMemo(d);
  assert.notEqual(after, before); assert.equal(after, await hashTree(d));
});

test('hashTreeMemo: новий і видалений файл змінюють хеш', async () => {
  const d = await tree(); const h0 = await hashTreeMemo(d);
  await writeFile(join(d, 'new.txt'), 'n');
  const h1 = await hashTreeMemo(d); assert.notEqual(h1, h0); assert.equal(h1, await hashTree(d));
  await rm(join(d, 'new.txt'));
  assert.equal(await hashTreeMemo(d), h0);
});
