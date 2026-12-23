import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGR, type DeniedSnaps } from '../src/gates/role-matrix.ts';
import type { GateCtx } from '../src/gates/context.ts';
import type { GateResult } from '../src/core/verdict.ts';
import type { TraceStep } from '../src/core/skeleton.ts';

const KEY = 'viewer.page:denied:1440';
const trace = (text: string, h = 100): TraceStep[] => [{ step: 'load', skeleton: { pageHeight: h, els: [{ key: 'body>main', tag: 'main', text, x: 0, y: 0, w: 100, h, styles: {} }] } }];

async function run(opts: { ref?: TraceStep[]; got?: TraceStep[]; infra?: string; live?: boolean }): Promise<{ r: GateResult; calls: number }> {
  const root = await mkdtemp(join(tmpdir(), 'rf-gr-'));
  try {
    const refDir = join(root, 'ref'); const capDir = join(root, 'cap');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(refDir); await mkdir(capDir);
    const file = KEY.split(':').join('__') + '.json';
    const diag = (t: TraceStep[]) => JSON.stringify({ status: 200, finalUrl: 'http://x' + (t[0]!.skeleton.els[0]!.text === '403' ? '/403' : '/page'), consoleErrors: [], badResponses: [], texts: [] });
    if (opts.ref) await writeFile(join(refDir, file.replace('.json', '.diag.json')), diag(opts.ref));
    if (opts.got) await writeFile(join(capDir, file.replace('.json', '.diag.json')), diag(opts.got));
    let calls = 0;
    const gate = buildGR({
      captureDir: async () => capDir,
      liveDenied: async (): Promise<DeniedSnaps> => { calls++; return opts.infra !== undefined ? { infra: opts.infra } : { refDir, capDir, skipped: new Set() }; },
    });
    const ctx = { control: { dir: join(root, 'control'), thresholds: {} }, liveReference: opts.live ?? true, v2: { deniedCells: [KEY], integration: true } } as unknown as GateCtx;
    return { r: (await gate.run(ctx, 'sha')) as GateResult, calls };
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('GR live: еталон з оригіналу дорівнює кандидату → PASS', async () => {
  const { r, calls } = await run({ ref: trace('403'), got: trace('403') });
  assert.equal(r.status, 'PASS'); assert.equal(calls, 1);
});

test('GR live: кандидат показує сторінку замість відмови → FAIL з ключем клітинки', async () => {
  const { r } = await run({ ref: trace('403'), got: trace('секрет', 400) });
  assert.equal(r.status, 'FAIL'); assert.match(r.evidence.join(' '), /viewer\.page:denied:1440/);
});

test('GR live: оригінал недоступний → ERROR infra', async () => {
  const { r } = await run({ infra: 'еталон на http://localhost:5310 не відповідає: ECONNREFUSED' });
  assert.equal(r.status, 'ERROR'); assert.equal((r as { cause?: string }).cause, 'infra');
});

test('GR live: оригінал не дав знімка клітинки → ERROR infra, не FAIL кандидата', async () => {
  const { r } = await run({ got: trace('403') });
  assert.equal(r.status, 'ERROR'); assert.equal((r as { cause?: string }).cause, 'infra');
});

test('GR без v4: живе джерело не викликається', async () => {
  const { r, calls } = await run({ ref: trace('403'), got: trace('403'), live: false });
  assert.equal(calls, 0); assert.equal(r.status, 'NEVER_RAN');
});
