import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { driveRunV2, STATE_FILE_V2, type DriverV2Deps } from '../src/shell/driver-v2.ts';
import { catalogOf, makeFake, routeU, v4Input } from './v4-fake.ts';

const setup = async () => { const runDir = await mkdtemp(join(tmpdir(), 'rf-drv43-')); await mkdir(join(runDir, 'store'), { recursive: true }); return { runDir, store: join(runDir, 'store') }; };
const events = async (store: string) => (await readFile(join(store, 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
const stageOf = async (store: string) => (JSON.parse(await readFile(join(store, STATE_FILE_V2), 'utf8')) as { stage: string }).stage;
const merged = { state: { status: 'ACCEPTED', rounds: 1 }, everAccepted: true, merged: true, history: [] };
const seedAt = (store: string, stage: string, v4: Record<string, unknown> = { integrationEvaluated: true, fixDone: true, integrationHead: 'm0' }) =>
  writeFile(join(store, STATE_FILE_V2), JSON.stringify({ stage, v4, lastSha: 'eval-sha', units: { foundation: merged, 'route:p': merged }, clusters: {}, failures: [], accepted: 0, lastForecastAt: 0 }));
const drive = (runDir: string, f: { deps: DriverV2Deps }, v4 = true) => driveRunV2(v4Input(runDir, catalogOf([routeU('p')]), v4 ? {} : { v4: false }), f.deps);
const okExport = (calls: string[]) => async (sha: string) => { calls.push(sha); return { ok: true, dir: '/out', files: 7, reportPath: '/out/EXPORT-REPORT.md', failures: [] }; };

test('EXPORT ok: подія exported з комітом integrationHead, стадія DONE', async () => {
  const { runDir, store } = await setup(); await seedAt(store, 'RELEASE_REVIEW');
  const f = makeFake(runDir); const calls: string[] = [];
  f.deps.exportRelease = okExport(calls);
  const r = await drive(runDir, f);
  assert.equal(r.stage, 'DONE'); assert.deepEqual(calls, ['m0']);
  const e = (await events(store)).find((x) => x.type === 'exported');
  assert.deepEqual(e?.data, { dir: '/out', sha: 'm0', files: 7, reportPath: '/out/EXPORT-REPORT.md' });
});

test('EXPORT не ok: стадія EXPORT, wait з причинами, exported немає', async () => {
  const { runDir, store } = await setup(); await seedAt(store, 'RELEASE_REVIEW');
  const f = makeFake(runDir);
  f.deps.exportRelease = async () => ({ ok: false, dir: '/out', files: 0, reportPath: '/out/R.md', failures: ['a', 'b', 'c', 'd'] });
  const r = await drive(runDir, f);
  assert.equal(r.stage, 'EXPORT');
  assert.equal(r.waitingFor, 'експорт не пройшов: a; b; c; звіт: /out/R.md');
  assert.equal(await stageOf(store), 'EXPORT');
  assert.ok(!(await events(store)).some((x) => x.type === 'exported'));
});

test('EXPORT: перезапуск після відмови не повторює, поки тека непорожня, і повторює, коли вільна', async () => {
  const { runDir, store } = await setup(); await seedAt(store, 'RELEASE_REVIEW');
  const f = makeFake(runDir); let n = 0; let free = false;
  f.deps.exportRelease = async () => { n++; return { ok: false, dir: '/out', files: 0, reportPath: '/r', failures: ['x'] }; };
  f.deps.exportDirFree = async () => free;
  await drive(runDir, f); assert.equal(n, 1);
  const r2 = await drive(runDir, f); assert.equal(n, 1); assert.match(r2.waitingFor ?? '', /експорт не пройшов: x/);
  free = true; await drive(runDir, f); assert.equal(n, 2);
});

test('без exportRelease: export_skipped і DONE', async () => {
  const { runDir, store } = await setup(); await seedAt(store, 'RELEASE_REVIEW');
  const r = await drive(runDir, makeFake(runDir));
  assert.equal(r.stage, 'DONE');
  assert.ok((await events(store)).some((x) => x.type === 'export_skipped'));
});

test('release.gitSha ≠ integrationHead: відмова на RELEASE_REVIEW; збіг проходить', async () => {
  const { runDir, store } = await setup(); await seedAt(store, 'RELEASE_REVIEW');
  const f = makeFake(runDir); f.deps.approvedGitSha = async () => 'other';
  const r = await drive(runDir, f);
  assert.equal(r.stage, 'RELEASE_REVIEW'); assert.match(r.waitingFor ?? '', /other.*m0/);
  f.deps.approvedGitSha = async () => 'm0';
  assert.equal((await drive(runDir, f)).stage, 'DONE');
});

test('RELEASE_REVIEW без дозволу: повідомлення містить SHA оцінки і коміт', async () => {
  const { runDir, store } = await setup(); await seedAt(store, 'RELEASE_REVIEW');
  const f = makeFake(runDir); f.deps.isApproved = async () => false;
  const r = await drive(runDir, f);
  assert.match(r.waitingFor ?? '', /SHA eval-sha, коміт m0 .*release\.sha, release\.gitSha/);
});

test('main змінився на стадії EXPORT: integration_stale, експорт не викликано', async () => {
  const { runDir, store } = await setup(); await seedAt(store, 'EXPORT');
  const f = makeFake(runDir); const calls: string[] = [];
  f.deps.exportRelease = okExport(calls); f.deps.workspace.mainRef = async () => 'm9';
  await drive(runDir, f);
  const stale = (await events(store)).find((x) => x.type === 'integration_stale');
  assert.deepEqual(stale?.data, { evaluated: 'm0', head: 'm9' });
  assert.ok(f.evals.includes('integration'));
  assert.ok(calls.every((s) => s === 'm9'), `експорт лише для нового коміту: ${calls}`);
});

test('без v4 стадія EXPORT пропускається без виклику exportRelease', async () => {
  const { runDir, store } = await setup();
  await writeFile(join(store, STATE_FILE_V2), JSON.stringify({ stage: 'RELEASE_REVIEW', lastSha: 's', units: { foundation: merged, 'route:p': merged }, clusters: {}, failures: [], accepted: 0, lastForecastAt: 0 }));
  const f = makeFake(runDir); const calls: string[] = [];
  f.deps.exportRelease = okExport(calls);
  const r = await drive(runDir, f, false);
  assert.equal(r.stage, 'DONE'); assert.deepEqual(calls, []);
});

test('DONE лишається термінальним: повторного експорту немає', async () => {
  const { runDir, store } = await setup(); await seedAt(store, 'DONE');
  const f = makeFake(runDir); const calls: string[] = [];
  f.deps.exportRelease = okExport(calls);
  assert.equal((await drive(runDir, f)).stage, 'DONE'); assert.deepEqual(calls, []);
});
