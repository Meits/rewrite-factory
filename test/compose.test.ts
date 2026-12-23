import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadControl, makeEvaluator, profileByName, type EvidenceSink } from '../src/shell/compose.ts';
import { FIXTURE_PROFILE } from '../src/shell/selfcheck.ts';
import type { Gate } from '../src/core/pipeline.ts';
import type { GateCtx } from '../src/gates/context.ts';

const MANIFEST = { id: 'm1', sources: [{ role: 'mono', path: '/x/orig' }], target: { stack: 's', description: 'd', roles: ['front'] }, reference: { baseUrl: 'http://127.0.0.1:1' },
  data: { kind: 'synthetic', note: 'n' }, budget: { maxAttempts: 1, maxMs: 1000 }, visibleViewports: [375, 1440] };
const FILES: Record<string, unknown> = {
  'manifest.json': MANIFEST, 'catalog.json': { version: 1, slices: [{ id: 's', route: '/', states: [{ id: 'default', actions: [] }] }] },
  'thresholds.json': { maxDiffPixels: 0 }, 'exceptions.json': [], 'holdout.json': { viewports: [768] }, 'sweep.json': null,
};

async function runDir(skip: string[] = []): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'rf-compose-'));
  await mkdir(join(d, 'control', 'private'), { recursive: true }); await mkdir(join(d, 'target'), { recursive: true });
  for (const [f, v] of Object.entries(FILES)) if (!skip.includes(f)) await writeFile(join(d, 'control', f), JSON.stringify(v));
  await writeFile(join(d, 'control', 'private', 'accounts.json'), JSON.stringify([{ role: 'admin', kind: 'user', login: 'a', password: 'S3cr3t-Pa55' }]));
  await writeFile(join(d, 'target', 'a.txt'), 'x');
  return d;
}

test('loadControl: збирає Control з файлів; sweep null = без sweep', async () => {
  const d = await runDir();
  const c = await loadControl(join(d, 'control'), '2026-12-21');
  assert.equal(c.manifest.id, 'm1'); assert.deepEqual(c.holdoutViewports, [768]); assert.equal(c.sweep, undefined); assert.equal(c.today, '2026-12-21'); assert.equal(c.catalog.slices.length, 1);
  await writeFile(join(d, 'control', 'sweep.json'), JSON.stringify({ from: 320, to: 640, step: 64 }));
  assert.deepEqual((await loadControl(join(d, 'control'), 't')).sweep, { from: 320, to: 640, step: 64 });
});

test('loadControl: відсутній чи зіпсований файл = помилка з іменем', async () => {
  const d = await runDir(['holdout.json']);
  await assert.rejects(loadControl(join(d, 'control'), 't'), /holdout\.json/);
  const d2 = await runDir();
  await writeFile(join(d2, 'control', 'catalog.json'), '{oops');
  await assert.rejects(loadControl(join(d2, 'control'), 't'), /catalog\.json.*JSON/);
});

test('profileByName: відомий і невідомий (список відомих)', () => {
  assert.equal(profileByName('laravel13-angular19').name, 'laravel13-angular19');
  assert.throws(() => profileByName('nope'), /невідомий профіль «nope».*laravel13-angular19/);
});

test('makeEvaluator: Evaluation з verdict; паролі не в GateCtx і не в events.jsonl; доказ воріт у sink', async () => {
  const d = await runDir();
  let seen = '';
  const gate: Gate<GateCtx> = { id: 'G0', async run(ctx, sha) {
    seen = JSON.stringify({ ...ctx, state: undefined });
    return { gate: 'G0', status: 'PASS', sha, evidence: ['токен S3cr3t-Pa55 у доказі'] };
  } };
  const evidence: EvidenceSink = { lines: [] };
  const ev = await makeEvaluator({ runDir: d, profile: FIXTURE_PROFILE, gates: [gate], expected: ['G0'], evidence })('s');
  assert.equal(ev.verdict, 'ACCEPTED'); assert.equal(ev.controlTampered, false);
  assert.ok(!seen.includes('S3cr3t-Pa55'), 'пароль у GateCtx');
  assert.ok(seen.includes(join(d, 'target')) && seen.includes('reference-src/orig'));
  const events = await readFile(join(d, 'store', 'events.jsonl'), 'utf8');
  assert.ok(events.includes('"verdict"') && !events.includes('S3cr3t-Pa55'));
  assert.equal(evidence.lines.length, 1); assert.match(evidence.lines[0]!, /^G0: PASS/);
  await rm(d, { recursive: true, force: true });
});

test('makeEvaluator: відсутні ворота з expected = NOT_EARNED; без профілю = помилка', async () => {
  const d = await runDir();
  const ev = await makeEvaluator({ runDir: d, profile: FIXTURE_PROFILE, gates: [], expected: ['G0'] })('s');
  assert.equal(ev.verdict, 'NOT_EARNED');
  assert.throws(() => makeEvaluator({ runDir: d }), /profileName або profile/);
});

test('seedFiles: підхоплює лише control/private/seed-*.sql у стабільному порядку; без каталогу порожньо', async () => {
  const { seedFiles } = await import('../src/shell/compose.ts');
  const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'rf-seed-'));
  assert.deepEqual(seedFiles(dir), []);
  await mkdir(join(dir, 'private'));
  for (const f of ['seed-b.sql', 'seed-a.sql', 'accounts.json', 'other.sql']) await writeFile(join(dir, 'private', f), '');
  assert.deepEqual(seedFiles(dir).map((f) => f.split('/').pop()), ['seed-a.sql', 'seed-b.sql']);
});

test('scopeFor: scaffold = збірка й якість; слайс = власний зріз без G4; INTEGRATION = повний набір із усіма тестами', async () => {
  const { scopeFor } = await import('../src/shell/compose.ts');
  const st = [{ id: 'load', actions: [] as never[] }];
  const control = { dir: '/c', manifest: {}, catalog: { version: 1, slices: [{ id: 'superadmin.a', route: '/a', states: st }, { id: 'admin.a', route: '/a', states: st }] }, sweep: { from: 1, to: 2, step: 1, roles: ['superadmin'] }, thresholds: {}, exceptions: [], holdoutViewports: [], today: 'd' } as never;
  const full = ['G0', 'G1', 'G2', 'GQ', 'G3', 'G4', 'G5', 'G6', 'G7', 'GA', 'G8', 'GS', 'G9'];
  assert.deepEqual(scopeFor('scaffold', control, full).expected, ['G0', 'G1', 'G2', 'GQ', 'G9']);
  const sa = scopeFor('superadmin.a', control, full);
  assert.deepEqual(sa.control.catalog.slices.map((s) => s.id), ['superadmin.a']);
  assert.ok(!sa.expected.includes('G4')); assert.ok(sa.expected.includes('GS')); assert.equal(sa.requireAllTests, false);
  assert.ok(!scopeFor('admin.a', control, full).expected.includes('GS'), 'роль поза sweep: GS не очікується');
  const integ = scopeFor('integration', control, full);
  assert.equal(integ.control.catalog.slices.length, 2); assert.deepEqual(integ.expected, full); assert.equal(integ.requireAllTests, true);
  assert.throws(() => scopeFor('nope.x', control, full), /невідомий слайс/);
});
