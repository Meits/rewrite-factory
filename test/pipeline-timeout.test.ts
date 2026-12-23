import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPipeline, type Gate, type PipelineProgress } from '../src/core/pipeline.ts';
import { InfraError } from '../src/core/failure-class.ts';
import { MAX_INFRA_STREAK, MAX_ROUNDS, isFactoryFault, newSlice, transitionSlice, type SliceState } from '../src/core/slice-machine.ts';
import { progressHealth, pulseAt, STALL_MS, type RunProgress } from '../src/core/run-progress.ts';
import { supervise } from '../src/shell/supervisor.ts';
import { evaluationDeadlineMs } from '../src/gates/context.ts';
import type { TargetProfile } from '../src/gates/context.ts';

const pass = (id: string): Gate<null> => ({ id, run: async (_c, sha) => ({ gate: id, status: 'PASS', sha, evidence: ['ok'] }) });
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('дедлайн: завислі ворота = ERROR infra, решта NEVER_RAN, вердикт INFRA_ERROR, onDeadline викликано один раз', async () => {
  const hang: Gate<null> = { id: 'G2', run: () => new Promise(() => {}) };
  let killed = 0;
  const t0 = Date.now();
  const r = await runPipeline(['G0', 'G2', 'G3'], [pass('G0'), hang, pass('G3')], null, 's', { deadlineMs: 150, onDeadline: async () => { killed++; } });
  assert.ok(Date.now() - t0 < 3000, 'повернулось за дедлайном, а не після завислих воріт');
  assert.equal(r.verdict, 'INFRA_ERROR');
  assert.deepEqual(r.results.map((x) => `${x.gate}:${x.status}${x.cause ? '/' + x.cause : ''}`), ['G0:PASS', 'G2:ERROR/infra', 'G3:NEVER_RAN']);
  assert.match(r.results[1]!.evidence[0]!, /дедлайн оцінки 150/);
  assert.equal(killed, 1);
});

test('дедлайн: onDeadline справді прибирає процес, який запустили ворота', async () => {
  let pid = 0;
  const spawner: Gate<null> = { id: 'G2', run: () => { const c = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' }); pid = c.pid!; return new Promise(() => {}); } };
  const r = await runPipeline(['G2'], [spawner], null, 's', { deadlineMs: 300, onDeadline: async () => { process.kill(pid, 'SIGKILL'); } });
  assert.equal(r.verdict, 'INFRA_ERROR');
  await new Promise((res) => setTimeout(res, 200));
  assert.equal(alive(pid), false);
});

test('дедлайн діє на всю оцінку, а не на кожні ворота окремо', async () => {
  const slow = (id: string): Gate<null> => ({ id, run: async (_c, sha) => { await new Promise((r) => setTimeout(r, 120)); return { gate: id, status: 'PASS', sha, evidence: ['ok'] }; } });
  const r = await runPipeline(['A', 'B', 'C'], [slow('A'), slow('B'), slow('C')], null, 's', { deadlineMs: 200 });
  assert.equal(r.verdict, 'INFRA_ERROR');
  assert.equal(r.results.filter((x) => x.status === 'ERROR').length, 1);
});

test('без дедлайну й прапорців поведінка v1: виняток = NEVER_RAN → NOT_EARNED', async () => {
  const boom: Gate<null> = { id: 'G2', run: async () => { throw Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT' }); } };
  const r = await runPipeline(['G2'], [boom], null, 's');
  assert.equal(r.verdict, 'NOT_EARNED');
  assert.equal(r.results[0]!.status, 'NEVER_RAN');
});

const thrownCases: [string, Error, boolean, string, string | undefined][] = [
  ['ENOENT бінарника з classify', Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT' }), true, 'INFRA_ERROR', 'ERROR'],
  ['невідомий виняток з classify', new Error('щось своє'), true, 'NOT_EARNED', 'NEVER_RAN'],
  ['InfraError працює без прапорця', new InfraError('docker-failed', 'docker run: x'), false, 'INFRA_ERROR', 'ERROR'],
];
for (const [name, err, classify, verdict, status] of thrownCases) {
  test(`виняток воріт: ${name}`, async () => {
    const r = await runPipeline(['G2'], [{ id: 'G2', run: async () => { throw err; } }], null, 's', { classify });
    assert.equal(r.verdict, verdict); assert.equal(r.results[0]!.status, status);
  });
}

test('onProgress: старт і кінець кожних воріт; збій колбека не ламає оцінку', async () => {
  const seen: PipelineProgress[] = [];
  const r = await runPipeline(['A', 'B'], [pass('A'), pass('B')], null, 's', { onProgress: (e) => { seen.push(e); } });
  assert.deepEqual(seen.map((e) => `${e.type}:${e.gate}`), ['gate_start:A', 'gate_end:A', 'gate_start:B', 'gate_end:B']);
  const r2 = await runPipeline(['A'], [pass('A')], null, 's', { onProgress: () => { throw new Error('sink'); } });
  assert.equal(r.verdict, 'ACCEPTED'); assert.equal(r2.verdict, 'ACCEPTED');
});

const at = (s: SliceState, ...e: Parameters<typeof transitionSlice>[1][]): SliceState => e.reduce(transitionSlice, s);
const gating = (rounds: number, infraStreak?: number): SliceState => ({ status: 'gating', rounds, ...(infraStreak === undefined ? {} : { infraStreak }) });

test('зріз: INFRA_ERROR повертає одиницю в candidate без витрати раунду', () => {
  assert.deepEqual(at(gating(2), { type: 'void' }), { status: 'candidate', rounds: 1, infraStreak: 1 });
  assert.deepEqual(at(gating(2), { type: 'verdict', verdict: 'INFRA_ERROR' }), { status: 'candidate', rounds: 1, infraStreak: 1 });
  const again = at(newSlice(), { type: 'start' }, { type: 'submit' }, { type: 'gate_start' }, { type: 'void' });
  assert.deepEqual(again, { status: 'candidate', rounds: 0, infraStreak: 1 });
});

test('зріз: збій фабрики не наближає до blocked, а три поспіль = вина фабрики', () => {
  let s: SliceState = { status: 'candidate', rounds: 0 };
  for (let i = 1; i <= MAX_INFRA_STREAK; i++) {
    s = at(s, { type: 'gate_start' }, { type: 'verdict', verdict: 'INFRA_ERROR' });
    assert.equal(s.rounds, 0); assert.equal(s.status, 'candidate');
    assert.equal(isFactoryFault(s), i >= MAX_INFRA_STREAK);
  }
});

test('зріз: звичайний вердикт скидає лічильник збоїв фабрики; v1-вердикти без зайвих полів', () => {
  const s = at({ status: 'candidate', rounds: 0, infraStreak: 2 }, { type: 'gate_start' });
  assert.equal(s.infraStreak, 2);
  assert.deepEqual(at(s, { type: 'verdict', verdict: 'REJECTED' }), { status: 'REJECTED', rounds: 1 });
  assert.deepEqual(at(gating(1), { type: 'verdict', verdict: 'ACCEPTED' }), { status: 'ACCEPTED', rounds: 1 });
  assert.deepEqual(at(gating(MAX_ROUNDS), { type: 'verdict', verdict: 'REJECTED' }), { status: 'blocked', rounds: MAX_ROUNDS });
  assert.throws(() => at({ status: 'todo', rounds: 0 }, { type: 'void' }), /незаконний перехід/);
});

const prog = (updatedAt: string, lastWorkAt?: string): RunProgress => ({ runId: 'r', state: 'SLICES', startedAt: updatedAt, updatedAt, ...(lastWorkAt === undefined ? {} : { lastWorkAt }), slices: [], budget: { maxMs: 1, usedMs: 0, maxAttempts: 1, usedAttempts: 0 } });
const NOW = Date.parse('2026-12-21T12:00:00Z');
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

const pulseCases: [string, RunProgress, string][] = [
  ['без lastWorkAt діє updatedAt (v1)', prog(ago(10_000)), 'running'],
  ['свіжий updatedAt без lastWorkAt, старий — завис (v1)', prog(ago(STALL_MS + 1000)), 'stalled'],
  ['таймер оновив updatedAt, а роботи давно немає — завис', prog(ago(1000), ago(STALL_MS + 1000)), 'stalled'],
  ['свіжа робота при старому updatedAt — живий', prog(ago(STALL_MS + 1000), ago(1000)), 'running'],
];
for (const [name, p, want] of pulseCases) test(`пульс: ${name}`, () => assert.equal(progressHealth(p, NOW), want));
test('пульс: pulseAt бере lastWorkAt, а нечитабельне значення ігнорує', () => {
  assert.equal(pulseAt(prog(ago(5000), ago(1000))), NOW - 1000);
  assert.equal(pulseAt(prog(ago(5000), 'не дата')), NOW - 5000);
});

test('наглядач: updatedAt оновлюється таймером, але реальної роботи немає (lastWorkAt старий) → вбиває і перезапускає', { timeout: 60000 }, async () => {
  const store = await mkdtemp(join(tmpdir(), 'rf-pulse-'));
  const script = `
    const fs = require('fs'); const store = ${JSON.stringify(store)};
    const beat = () => fs.writeFileSync(store + '/run-progress.json', JSON.stringify({ runId: 't', state: 'SLICES', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastWorkAt: new Date(Date.now() - 3600000).toISOString(), slices: [], budget: { maxMs: 1, usedMs: 0, maxAttempts: 1, usedAttempts: 0 } }));
    beat();
    if (fs.existsSync(store + '/first.pid')) process.exit(0);
    fs.writeFileSync(store + '/first.pid', String(process.pid));
    setInterval(beat, 100);`;
  const r = await supervise({ cmd: process.execPath, args: ['-e', script], cwd: store, storeDir: store, runId: 't', staleMs: 1500, pollMs: 200, maxRestarts: 2, restartDelayMs: 0 });
  assert.deepEqual(r, { ok: true, restarts: 1 });
  assert.equal(alive(Number(await readFile(join(store, 'first.pid'), 'utf8'))), false);
  assert.match(await readFile(join(store, 'events.jsonl'), 'utf8'), /немає пульсу/);
  await writeFile(join(store, 'done'), '');
});

const prof = (p: Partial<TargetProfile>): TargetProfile => ({ name: 't', provenance: { requiredGlobs: [], forbiddenGlobs: [], maxBase64Run: 1, maxLineOverlap: 1, exemptCopyGlobs: [] }, protectedGlobs: [], structureRules: [], ...p });
test('стеля оцінки = сума таймаутів інструментів + 5 хв', () => {
  const cmd = { cmd: 'x', args: [] as string[] };
  assert.equal(evaluationDeadlineMs(prof({ components: [{ name: 'a', dir: 'a', install: { ...cmd, timeoutMs: 10 }, build: { ...cmd, timeoutMs: 20 }, start: { ...cmd, readyPath: '/', readyTimeoutMs: 30 }, test: { ...cmd, timeoutMs: 40 } }],
    quality: { configFiles: {}, tools: [{ id: 'q', cwd: '.', command: ['x'], timeoutMs: 5 }] } })), 10 + 20 + 30 + 40 + 5 + 300_000);
  assert.equal(evaluationDeadlineMs(prof({ buildCommand: ['x'] })), 100_000 + 300_000);
});
