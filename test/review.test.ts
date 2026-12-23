import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPipeline } from '../src/core/pipeline.ts';
import { g9Review, g10Permit } from '../src/gates/review.ts';
import type { GateCtx } from '../src/gates/context.ts';
import type { Reviewer, Counterexample } from '../src/ports/reviewer.ts';

async function ctxFor(permitSha?: string): Promise<GateCtx> {
  const dir = await mkdtemp(join(tmpdir(), 'rf-rev-'));
  await mkdir(join(dir, 'control'));
  if (permitSha) await writeFile(join(dir, 'control/permit.json'), JSON.stringify({ sha: permitSha, approvedBy: 'dev' }));
  return { control: { dir: join(dir, 'control') } as never, candidateDir: dir, sourceDirs: [], profile: {} as never, controlHashBefore: '', scratchDir: dir, state: { builtDir: dir, captures: new Map() } };
}
const rev = (c: Counterexample[]): Reviewer => ({ review: async () => c });

test('G9: невідтворений контрприклад ігнорується; відтворений = REJECTED', async () => {
  const bogus = await runPipeline(['G9'], [g9Review(rev([{ claim: 'галочка', command: ['node', '-e', 'process.exit(0)'] }]))], await ctxFor(), 's1');
  assert.equal(bogus.verdict, 'ACCEPTED');
  const real = await runPipeline(['G9'], [g9Review(rev([{ claim: 'реальний', command: ['node', '-e', 'process.exit(3)'] }]))], await ctxFor(), 's1');
  assert.equal(real.verdict, 'REJECTED');
  const evil = await runPipeline(['G9'], [g9Review(rev([{ claim: 'rm', command: ['sh', '-c', 'exit 1'] }]))], await ctxFor(), 's1');
  assert.equal(evil.verdict, 'ACCEPTED');
  assert.ok(evil.results[0]!.evidence[0]!.includes('поза дозволеним переліком'));
});

test('G10: без дозволу чи на інший SHA = NOT_EARNED; з дозволом на SHA = ACCEPTED (5.3)', async () => {
  assert.equal((await runPipeline(['G10'], [g10Permit], await ctxFor(), 's1')).verdict, 'NOT_EARNED');
  assert.equal((await runPipeline(['G10'], [g10Permit], await ctxFor('old'), 's1')).verdict, 'NOT_EARNED');
  assert.equal((await runPipeline(['G10'], [g10Permit], await ctxFor('s1'), 's1')).verdict, 'ACCEPTED');
});
