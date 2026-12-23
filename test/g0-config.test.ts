import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashTree } from '../src/adapters/fs-tree.ts';
import { buildGates } from '../src/gates/gates.ts';
import type { GateCtx, TargetProfile } from '../src/gates/context.ts';
import type { GateResult } from '../src/core/verdict.ts';

const g0 = buildGates().find((g) => g.id === 'G0')!;
const CONFIG = "rule: 'заборонено as unknown as'\n";

async function ctx(candidateConfig: string | null): Promise<GateCtx> {
  const root = await mkdtemp(join(tmpdir(), 'rf-g0-'));
  const control = join(root, 'control'); const cand = join(root, 'cand');
  await mkdir(control, { recursive: true }); await mkdir(join(cand, 'web'), { recursive: true });
  await writeFile(join(control, 'x'), '1'); await writeFile(join(cand, 'a.txt'), 'a');
  if (candidateConfig !== null) await writeFile(join(cand, 'web', 'eslint.config.js'), candidateConfig);
  const profile = { name: 't', protectedGlobs: ['web/eslint.config.js'], quality: { tools: [], configFiles: { 'web/eslint.config.js': CONFIG } } } as unknown as TargetProfile;
  return { control: { dir: control } as never, candidateDir: cand, sourceDirs: [], profile, controlHashBefore: await hashTree(control), scratchDir: root, state: { captures: new Map() } } as GateCtx;
}
const run = async (c: GateCtx) => (await g0.run(c, 'sha')) as GateResult;

test('G0: еталонний конфіг якості в кандидаті (з не-ASCII) дозволений байт у байт', async () => {
  assert.equal((await run(await ctx(CONFIG))).status, 'PASS');
});

test('G0: змінений конфіг якості в кандидаті = FAIL з іменем файлу', async () => {
  const r = await run(await ctx(CONFIG + "extra: 'послаблено'\n"));
  assert.equal(r.status, 'FAIL'); assert.match(r.evidence[0]!, /web\/eslint\.config\.js/);
});

test('G0: без конфіга в кандидаті = PASS', async () => {
  assert.equal((await run(await ctx(null))).status, 'PASS');
});
