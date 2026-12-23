import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changedSince, writeBaselineOnce } from '../src/shell/baseline.ts';

const skip = new Set(['vendor']);

test('baseline: змінені й нові файли видно, незмінні та залежності ні; повторний знімок не перезаписує', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rf-base-'));
  const dir = join(root, 'target'); const store = join(root, 'store');
  await mkdir(join(dir, 'api'), { recursive: true }); await mkdir(join(dir, 'vendor'), { recursive: true });
  await writeFile(join(dir, 'api/a.php'), 'a'); await writeFile(join(dir, 'api/b.php'), 'b'); await writeFile(join(dir, 'vendor/x.php'), 'x');
  assert.equal(await changedSince(dir, store, 's1', skip), undefined);
  await writeBaselineOnce(dir, store, 's1', skip);
  assert.deepEqual(await changedSince(dir, store, 's1', skip), []);
  await writeFile(join(dir, 'api/a.php'), 'a2'); await writeFile(join(dir, 'api/c.php'), 'c'); await writeFile(join(dir, 'vendor/y.php'), 'y');
  await writeBaselineOnce(dir, store, 's1', skip);
  assert.deepEqual(await changedSince(dir, store, 's1', skip), ['api/a.php', 'api/c.php']);
});
