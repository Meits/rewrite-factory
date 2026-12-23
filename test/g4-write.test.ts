import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertLocalWriteTarget, compareWrites, g4Write, type LocalWriteTarget, type RecordedWrite, type WritesFile } from '../src/gates/g4-write.ts';
import { assertDroppable } from '../src/adapters/pg-snapshot.ts';
import { differingPaths } from '../src/shell/freeze-v2.ts';
import { diffDb } from '../src/core/db-diff.ts';

const ok: LocalWriteTarget = { localDb: { container: 'c', host: '127.0.0.1', port: 55432, database: 'refdb' }, publishedPort: 55432, workDb: 'rf_g4w_work', refUrl: 'http://127.0.0.1:5311', liveRefUrl: 'http://localhost:5310' };

const guard: { name: string; patch: Partial<LocalWriteTarget>; error: RegExp | null }[] = [
  { name: 'локальна копія дозволена', patch: {}, error: null },
  { name: 'немає localDb', patch: { localDb: undefined }, error: /localDb/ },
  { name: 'не локальний хост БД', patch: { localDb: { container: 'c', host: '10.0.0.5' } }, error: /не локальний/ },
  { name: 'порт маніфесту ≠ опублікованому', patch: { localDb: { container: 'c', port: 1 } }, error: /порт/ },
  { name: 'робоча БД не rf_g4w_', patch: { workDb: 'refdb' }, error: /одноразовою/ },
  { name: 'застосунок не локальний', patch: { refUrl: 'http://example.org:5311' }, error: /не локальний/ },
  { name: 'запис на живий еталон', patch: { refUrl: 'http://localhost:5310' }, error: /живий еталон/ },
];
for (const c of guard) {
  test(`assertLocalWriteTarget: ${c.name}`, () => {
    const t = { ...ok, ...c.patch };
    if (c.error === null) assert.doesNotThrow(() => assertLocalWriteTarget(t)); else assert.throws(() => assertLocalWriteTarget(t), c.error);
  });
}

const drop: { name: string; o: Parameters<typeof assertDroppable>[0]; ok: boolean }[] = [
  { name: 'rf_g4w_ копія', o: { container: 'x', user: 'u', workDb: 'rf_g4w_work', templateDb: 'rf_g4w_tpl' }, ok: true },
  { name: 'БД еталона заборонена', o: { container: 'x', user: 'u', workDb: 'refdb', templateDb: 'rf_g4w_tpl' }, ok: false },
  { name: 'app у власному rf-eval-контейнері', o: { container: 'rf-eval-0a1b2c3d', user: 'u', workDb: 'app', templateDb: 'rf_g4w_tpl', ownedContainer: true }, ok: true },
  { name: 'app у чужому контейнері', o: { container: 'rf-other-pg', user: 'u', workDb: 'app', templateDb: 'rf_g4w_tpl', ownedContainer: true }, ok: false },
  { name: 'шаблон поза rf_g4w_', o: { container: 'x', user: 'u', workDb: 'rf_g4w_work', templateDb: 'refdb' }, ok: false },
];
for (const c of drop) test(`assertDroppable: ${c.name}`, () => { if (c.ok) assert.doesNotThrow(() => assertDroppable(c.o)); else assert.throws(() => assertDroppable(c.o)); });

const norm: WritesFile['normalizer'] = { ignorePaths: ['^\\$\\.at$'], sortArrays: [], ignoreColumns: ['^t\\.at$'] };
const rec = (over: Partial<RecordedWrite> = {}): RecordedWrite => ({ id: 'w', request: { id: 'w', method: 'POST', path: '/x', role: 'anon' }, status: 200, body: { ok: true, at: 1 }, dbDiff: diffDb({ t: [] }, { t: [{ id: 1, at: 'a' }] }), aa: 'stable', ...over });

const cmp: { name: string; got: Parameters<typeof compareWrites>[1]; n: number }[] = [
  { name: 'збігається з нормалізацією', got: [{ id: 'w', status: 200, body: { ok: true, at: 2 }, dbDiff: diffDb({ t: [] }, { t: [{ id: 1, at: 'zzz' }] }, { ignoreColumns: [/^t\.at$/] }) }], n: 0 },
  { name: 'інший статус', got: [{ id: 'w', status: 500, body: { ok: true, at: 1 }, dbDiff: diffDb({ t: [] }, { t: [{ id: 1, at: 'a' }] }, { ignoreColumns: [/^t\.at$/] }) }], n: 1 },
  { name: 'інше тіло', got: [{ id: 'w', status: 200, body: { ok: false }, dbDiff: diffDb({ t: [] }, { t: [{ id: 1, at: 'a' }] }, { ignoreColumns: [/^t\.at$/] }) }], n: 1 },
  { name: 'ціль нічого не записала', got: [{ id: 'w', status: 200, body: { ok: true, at: 1 }, dbDiff: {} }], n: 1 },
  { name: 'немає відповіді', got: [], n: 1 },
];
const refWrite = rec({ dbDiff: diffDb({ t: [] }, { t: [{ id: 1, at: 'a' }] }, { ignoreColumns: [/^t\.at$/] }) });
for (const c of cmp) test(`compareWrites: ${c.name}`, () => assert.equal(compareWrites([refWrite], c.got, norm).length, c.n));

const paths: { name: string; a: unknown; b: unknown; out: string[] }[] = [
  { name: 'однакові', a: { x: 1 }, b: { x: 1 }, out: [] },
  { name: 'вкладене поле', a: { a: { t: 1 }, k: 1 }, b: { a: { t: 2 }, k: 1 }, out: ['$.a.t'] },
  { name: 'масив', a: [1, 2], b: [1, 3], out: ['$[1]'] },
  { name: 'JSON у рядку', a: '{"x":1}', b: '{"x":2}', out: ['$.x'] },
];
for (const c of paths) test(`differingPaths: ${c.name}`, () => assert.deepEqual(differingPaths(c.a, c.b), c.out));

test('g4Write: без writes.json = NEVER_RAN, не успіх', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'g4w-'));
  const r = await g4Write().run({ control: { dir } } as never, 'sha') as { status: string };
  assert.equal(r.status, 'NEVER_RAN');
  await writeFile(join(dir, 'writes.json'), JSON.stringify({ tables: [], normalizer: norm, writes: [] }));
  assert.equal(((await g4Write().run({ control: { dir } } as never, 'sha')) as { status: string }).status, 'NEVER_RAN');
});
