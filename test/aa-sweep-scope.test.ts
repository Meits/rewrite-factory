import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aaStructureDiffs } from '../src/shell/control.ts';

const trace = (h: number) => JSON.stringify([{ step: 'load', skeleton: { pageHeight: h, els: [{ key: 'body:1', tag: 'body', text: '', x: 0, y: 0, w: 400, h, styles: { color: 'red' } }] } }]);
const st = [{ id: 'load', actions: [] as never[] }];
const catalog = { version: 1, slices: [{ id: 'superadmin.a', route: '/a', states: st }, { id: 'controller.a', route: '/a', states: st }] };

async function layout(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'rf-aa-'));
  await mkdir(join(dir, 'holdout', 'sweep', 'ref'), { recursive: true }); await mkdir(join(dir, 'aa', 'sweep'), { recursive: true });
  for (const base of [join(dir, 'holdout', 'sweep', 'ref'), join(dir, 'aa', 'sweep')]) await writeFile(join(base, 'superadmin.a__load__400.json'), trace(100));
  return dir;
}

test('A/A sweep: ключі лише ролей зі звуженого sweep, знімків інших ролей не шукає', async () => {
  const dir = await layout();
  assert.deepEqual(await aaStructureDiffs(dir, 'sweep', catalog, [400], ['superadmin']), []);
});

test('A/A sweep без звуження шукає всі ролі і падає на відсутньому знімку (це не мовчазний пропуск)', async () => {
  const dir = await layout();
  await assert.rejects(() => aaStructureDiffs(dir, 'sweep', catalog, [400]), /ENOENT/);
});

test('A/A sweep: розбіжність структури в межах ролі ловиться', async () => {
  const dir = await layout();
  await writeFile(join(dir, 'aa', 'sweep', 'superadmin.a__load__400.json'), trace(160));
  const d = await aaStructureDiffs(dir, 'sweep', catalog, [400], ['superadmin']);
  assert.equal(d.length, 1);
});
