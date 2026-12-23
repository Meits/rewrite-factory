import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { driveRunV2 } from '../src/shell/driver-v2.ts';
import { transitionStage } from '../src/core/run-machine-v2.ts';
import { collectStatus, formatStatus } from '../src/shell/status-cli.ts';
import { readRegistry, type DeviationEntry } from '../src/shell/requests-stage.ts';
import type { RouteUnit, Unit } from '../src/core/units.ts';
import { catalogOf, fail, makeFake, pass, routeU, v4Input } from './v4-fake.ts';

const setup = async () => { const runDir = await mkdtemp(join(tmpdir(), 'rf-w1b-')); await mkdir(join(runDir, 'store'), { recursive: true }); return { runDir, store: join(runDir, 'store') }; };
const events = async (store: string) => (await readFile(join(store, 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string; data: Record<string, any> });
const withReq = (f: ReturnType<typeof makeFake>): void => { f.deps.promptFor = async (t) => `unit=${t.unitId}\nfeedback=${t.feedback ?? ''}\nreq=${(t.requests ?? []).join('|')}`; };
const ask = (path: string, summary: string): string => `### запит\nвид: ask\nшлях: ${path}\nсуть: ${summary}\n`;
const dev = `### запит\nвид: deviation\nоригінал: src/old/Chart.js\nсуть: графік без анімації\n`;
const pages = (...n: string[]): Unit[] => n.map((x) => routeU(x));
const entry = (decision: 'accepted' | 'rejected', over: Partial<DeviationEntry> = {}): DeviationEntry => ({ requestId: 'route:a:1', decision, originalBehavior: 'графік без анімації', who: 'Віктор', when: '2026-12-23T12:00:00Z', reason: 'не потрібна', ...over });

test('W1b: ask від сторінки → REQUESTS → fulfil власника → verified → INTEGRATION', async () => {
  const { runDir, store } = await setup();
  const f = makeFake(runDir, { requests: { 'route:a': ask('web/b/page.ts', 'потрібен експорт formatDate') } });
  withReq(f);
  const r = await driveRunV2(v4Input(runDir, catalogOf(pages('a', 'b'))), f.deps);
  assert.equal(r.stage, 'DONE');
  const fulfil = f.agents.filter((a) => a.unit === 'fulfil:route:b');
  assert.equal(fulfil.length, 1);
  assert.match(fulfil[0]!.prompt, /req=\[route:a:1\] від route:a \(блокує\); файл: web\/b\/page\.ts; суть: потрібен експорт formatDate/);
  const reg = await readRegistry(store);
  assert.deepEqual(reg.requests.map((x) => [x.id, x.status, x.target?.owner]), [['route:a:1', 'verified', 'route:b']]);
  const ev = await events(store);
  const stages = ev.filter((e) => e.type === 'stage').map((e) => e.data.to);
  assert.ok(stages.indexOf('REQUESTS') > stages.indexOf('BUILD') && stages.indexOf('REQUESTS') < stages.indexOf('INTEGRATION'), stages.join('>'));
  assert.ok(ev.some((e) => e.type === 'request_verified' && e.data.request === 'route:a:1'));
  const debts = JSON.parse(await readFile(join(store, 'debts.json'), 'utf8').catch(() => '[]')) as { class: string }[];
  assert.ok(!debts.some((d) => d.class === 'request'), 'запити не стають боргами');
});

test('W1b: повтори від двох сторінок зливаються в один запит і одну сесію', async () => {
  const { runDir, store } = await setup();
  const text = ask('web/c/x.ts', 'Потрібен експорт `formatDate`!');
  const f = makeFake(runDir, { requests: { 'route:a': text, 'route:b': ask('web/c/x.ts', 'потрібен експорт formatDate') } });
  withReq(f);
  const r = await driveRunV2(v4Input(runDir, catalogOf(pages('a', 'b', 'c'))), f.deps);
  assert.equal(r.stage, 'DONE');
  assert.equal(f.agents.filter((a) => a.unit === 'fulfil:route:c').length, 1);
  const reg = await readRegistry(store);
  assert.equal(reg.requests.length, 1);
  assert.equal(reg.merged.length, 1);
  assert.equal(reg.merged[0]!.of, reg.requests[0]!.id);
});

test('W1b: orphan зупиняє прогін на REQUESTS з причиною; після виправлення шляху йде далі', async () => {
  const { runDir, store } = await setup();
  const f = makeFake(runDir, { requests: { 'route:a': ask('nowhere/file.ts', 'щось') } });
  const r = await driveRunV2(v4Input(runDir, catalogOf(pages('a'))), f.deps);
  assert.equal(r.stage, 'REQUESTS');
  assert.match(r.waitingFor ?? '', /orphan, 1.*route:a:1.*nowhere\/file\.ts/);
  assert.ok(!f.agents.some((a) => a.unit.startsWith('fulfil')));
  const reg = await readRegistry(store);
  assert.equal(reg.requests[0]!.status, 'orphan');
  await writeFile(join(store, 'requests.json'), JSON.stringify({ ...reg, requests: reg.requests.map((x) => ({ ...x, target: { owner: '', path: 'web/a/ok.ts' } })) }));
  const f2 = makeFake(runDir, {}); withReq(f2);
  assert.equal((await driveRunV2(v4Input(runDir, catalogOf(pages('a'))), f2.deps)).stage, 'DONE');
  assert.equal(f2.agents.filter((a) => a.unit === 'fulfil:route:a').length, 1);
});

test('W1b: після двох хвиль з відкритим ask прогін STOPPED з переліком', async () => {
  const { runDir, store } = await setup();
  const f = makeFake(runDir, { requests: { 'route:a': ask('web/b/page.ts', 'потрібна правка') }, results: { 'route:b': [[pass('G2')], [fail('G3', ['червоний'])]] } });
  withReq(f);
  const r = await driveRunV2(v4Input(runDir, catalogOf(pages('a', 'b'))), f.deps);
  assert.equal(r.state, 'STOPPED');
  assert.match(r.waitingFor ?? '', /після 2 хвиль лишились відкриті ask \(1\): route:a:1 \(route:a → web\/b\/page\.ts\): потрібна правка/);
  assert.equal(f.agents.filter((a) => a.unit === 'fulfil:route:b').length, 2);
  assert.deepEqual(f.agents.filter((a) => a.unit === 'fulfil:route:b').map((a) => a.model.includes('opus')), [false, true]);
  assert.match(f.agents.filter((a) => a.unit === 'fulfil:route:b')[1]!.prompt, /feedback=ворота G3/);
  assert.equal((await events(store)).filter((e) => e.type === 'requests_wave_start').length, 2);
});

test('W1b: сторінки, що залежать від власника, переоцінюються після хвилі', async () => {
  const { runDir } = await setup();
  const c: Unit = { ...(routeU('c') as RouteUnit), dependsOn: ['foundation', 'route:b'] };
  const f = makeFake(runDir, { requests: { 'route:a': ask('web/b/page.ts', 'правка') } });
  withReq(f);
  await driveRunV2(v4Input(runDir, catalogOf([routeU('a'), routeU('b'), c])), f.deps);
  assert.equal(f.evals.filter((e) => e === 'route:c').length, 2, 'BUILD і переоцінка після запиту до route:b');
  assert.equal(f.evals.filter((e) => e === 'route:a').length, 1);
});

test('W1b: deviation без запису в approvals не пускає в EXPORT; є review-файл зі зразком', async () => {
  const { runDir } = await setup();
  const f = makeFake(runDir, { requests: { 'route:a': dev } });
  const r = await driveRunV2(v4Input(runDir, catalogOf(pages('a'))), f.deps);
  assert.equal(r.stage, 'RELEASE_REVIEW');
  assert.match(r.waitingFor ?? '', /deviation без запису в approvals\.json → deviations \(1\): route:a:1/);
  const md = await readFile(join(runDir, 'control', 'deviations-review.md'), 'utf8');
  assert.match(md, /## route:a:1/);
  assert.match(md, /файл оригіналу: src\/old\/Chart\.js/);
  assert.match(md, /"requestId": "route:a:1",\n\s+"decision": "accepted"/);
  assert.match(md, /"decision": "rejected"/);
  assert.throws(() => transitionStage('RELEASE_REVIEW', { type: 'advance', humanApproved: true, requestsReady: false }), /відкриті запити/);
});

test('W1b: deviation з записом «прийнято» пускає в EXPORT', async () => {
  const { runDir, store } = await setup();
  const f1 = makeFake(runDir, { requests: { 'route:a': dev } });
  assert.equal((await driveRunV2(v4Input(runDir, catalogOf(pages('a'))), f1.deps)).stage, 'RELEASE_REVIEW');
  const f2 = makeFake(runDir, {}); f2.deps.approvedDeviations = async () => [entry('accepted')];
  const r = await driveRunV2(v4Input(runDir, catalogOf(pages('a'))), f2.deps);
  assert.equal(r.stage, 'DONE');
  assert.equal((await readRegistry(store)).requests[0]!.status, 'accepted_deviation');
  assert.ok(!f2.agents.some((a) => a.unit.startsWith('fulfil')));
});

test('W1b: запис без імені недійсний і не пускає', async () => {
  const { runDir } = await setup();
  await driveRunV2(v4Input(runDir, catalogOf(pages('a'))), makeFake(runDir, { requests: { 'route:a': dev } }).deps);
  const f = makeFake(runDir, {}); f.deps.approvedDeviations = async () => [entry('accepted', { who: '' })];
  const r = await driveRunV2(v4Input(runDir, catalogOf(pages('a'))), f.deps);
  assert.equal(r.stage, 'RELEASE_REVIEW');
  assert.match(r.waitingFor ?? '', /недійсні записи: route:a:1/);
});

test('W1b: deviation «відхилено» повертає у хвилю: сесія власника, далі реліз', async () => {
  const { runDir, store } = await setup();
  assert.equal((await driveRunV2(v4Input(runDir, catalogOf(pages('a'))), makeFake(runDir, { requests: { 'route:a': dev } }).deps)).stage, 'RELEASE_REVIEW');
  const f = makeFake(runDir, {}); withReq(f); f.deps.approvedDeviations = async () => [entry('rejected')];
  const r = await driveRunV2(v4Input(runDir, catalogOf(pages('a'))), f.deps);
  assert.equal(r.stage, 'DONE');
  const sessions = f.agents.filter((a) => a.unit === 'fulfil:route:a');
  assert.equal(sessions.length, 1);
  assert.match(sessions[0]!.prompt, /Людина відхилила спрощення: відновити поведінку оригіналу. Було: графік без анімації/);
  const reg = await readRegistry(store);
  assert.deepEqual(reg.requests.map((x) => [x.id, x.status]), [['route:a:1', 'rejected'], ['route:a:1~відновити', 'verified']]);
  const ev = (await events(store)).map((e) => e.type);
  assert.ok(ev.includes('requests_reopened') && ev.includes('deviations_decided'));
});

test('W1b: помилка розбору файла запитів доходить до виконавця наступного раунду', async () => {
  const { runDir, store } = await setup();
  const f = makeFake(runDir, { requests: { 'route:a': '### запит\nвид: ask\nсуть: без шляху\n' } });
  await driveRunV2(v4Input(runDir, catalogOf(pages('a'))), f.deps);
  const a = f.agents.filter((x) => x.unit === 'route:a' || x.unit.endsWith('route:a'));
  assert.ok(a.length >= 2);
  assert.match(a[1]!.prompt, /ворота REQ \(FAIL\)/);
  assert.match(a[1]!.prompt, /route_a\.md:1: для ask потрібен рядок «шлях»/);
  const st = JSON.parse(await readFile(join(store, 'driver-state.v2.json'), 'utf8')) as { units: Record<string, { history: { firstFail: string }[] }> };
  assert.equal(st.units['route:a']!.history[0]!.firstFail, 'REQ');
});

test('W1b: старий прогін із запитами в debts.json проходить стадію з requests_legacy_skipped', async () => {
  const { runDir, store } = await setup();
  await writeFile(join(store, 'debts.json'), JSON.stringify([
    { unit: 'route:a', gate: 'REQ', class: 'request', evidence: ['потрібен ендпоінт'], at: 't' },
    { unit: 'route:a', gate: 'REQ', class: 'request', evidence: ['ще щось'], at: 't' },
  ]));
  const f = makeFake(runDir, {});
  const r = await driveRunV2(v4Input(runDir, catalogOf(pages('a'))), f.deps);
  assert.equal(r.stage, 'DONE');
  assert.equal((await events(store)).find((e) => e.type === 'requests_legacy_skipped')!.data.count, 2);
});

test('W1b: файл нового прогону у старому вільному форматі зупиняє стадію як нерозібраний', async () => {
  const { runDir, store } = await setup();
  const f = makeFake(runDir, { requests: { 'route:a': '- потрібен ендпоінт /api/x\n' } });
  const r = await driveRunV2(v4Input(runDir, catalogOf(pages('a'))), f.deps);
  assert.equal(r.stage, 'REQUESTS');
  assert.match(r.waitingFor ?? '', /старого вільного формату не розібрано \(1 пунктів, одиниці: route:a\)/);
  const debts = JSON.parse(await readFile(join(store, 'debts.json'), 'utf8').catch(() => '[]')) as { class: string }[];
  assert.ok(!debts.some((d) => d.class === 'request'));
  assert.equal((await readRegistry(store)).requests.length, 0);
});

test('W1b: status показує лічильники запитів за станами', async () => {
  const { runDir } = await setup();
  const f = makeFake(runDir, { requests: { 'route:a': ask('web/b/page.ts', 'правка') + '\n' + dev } });
  withReq(f);
  await driveRunV2(v4Input(runDir, catalogOf(pages('a', 'b'))), f.deps);
  const v = await collectStatus(runDir);
  assert.deepEqual(v!.requests, { total: 2, byStatus: { verified: 1, proposed_accept: 1 }, asks: 1, deviations: 1, unparsed: 0, merged: 0 });
  assert.match(formatStatus(v!), /запити: 2 \(ask 1, deviation 1\), verified 1, proposed_accept 1/);
});
