import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { driveRun, feedbackFrom, type DriverDeps, type DriverInput, type DriverSlice } from '../src/shell/driver.ts';
import { readProgress, writeProgress } from '../src/shell/progress.ts';
import { verifyChain } from '../src/adapters/chain-log.ts';
import { DEFAULT_MODEL_POLICY, modelFor, resolveModelPolicy } from '../src/core/escalation.ts';
import type { RunManifest } from '../src/core/manifest.ts';
import type { RunState } from '../src/core/run-machine.ts';
import type { Evaluation } from '../src/shell/evaluate.ts';
import type { AgentResult, CodeAgent } from '../src/ports/code-agent.ts';
import type { Verdict } from '../src/core/verdict.ts';

const manifest = (over: Partial<RunManifest['budget']> = {}): RunManifest => ({
  id: 'r1', sources: [{ role: 'mono', path: '/x' }], target: { description: 'd', stack: 's', roles: ['a'] },
  reference: { baseUrl: 'http://x' }, data: { kind: 'synthetic', note: '' }, budget: { maxAttempts: 100, maxMs: 3_600_000, ...over }, visibleViewports: [1440],
});

const okResult: AgentResult = { exitCode: 0, timedOut: false, transcriptPath: '/nonexistent', usage: { costUsd: null, turns: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, durationMs: null } };

async function setup(state: RunState = 'SPEC_FROZEN') {
  const runDir = await mkdtemp(join(tmpdir(), 'rf-drv-'));
  const store = join(runDir, 'store');
  await mkdir(store, { recursive: true });
  const t = new Date().toISOString();
  await writeProgress(store, { runId: 'r1', state, startedAt: t, updatedAt: t, budget: { maxMs: 3_600_000, usedMs: 0, maxAttempts: 100, usedAttempts: 0 }, slices: [] });
  return { runDir, store };
}

interface Fake { deps: DriverDeps; calls: { model: string; sliceId: string; prompt: string }[]; evals: string[] }
/** verdicts: за id зрізу — послідовність вердиктів по раундах; відсутній id = завжди ACCEPTED. */
function fake(verdicts: Record<string, Verdict[]> = {}, agentOutcomes: (AgentResult)[] = [], approved: { catalog?: boolean; release?: boolean } = {}): Fake {
  const calls: Fake['calls'] = []; const evals: string[] = []; const idx: Record<string, number> = {}; let outcome = 0;
  const deps: DriverDeps = {
    agentFor: (model): CodeAgent => ({ run: async (req) => {
      calls.push({ model, sliceId: /slice=(\S+)/.exec(req.prompt)?.[1] ?? '?', prompt: req.prompt });
      return agentOutcomes[outcome++] ?? okResult;
    } }),
    promptFor: async (t) => `slice=${t.sliceId}\nfeedback=${t.feedback ?? ''}`,
    evaluate: async (_dir, id): Promise<Evaluation> => {
      evals.push(id);
      const i = idx[id] ?? 0; idx[id] = i + 1;
      const verdict = verdicts[id]?.[i] ?? 'ACCEPTED';
      const status = verdict === 'ACCEPTED' ? 'PASS' : verdict === 'REJECTED' ? 'FAIL' : 'NEVER_RAN';
      return { verdict, sha: `sha-${id}-${i}`, controlTampered: false, results: [{ gate: 'G5', status, sha: `sha-${id}-${i}`, evidence: verdict === 'ACCEPTED' ? [] : [`зсув кнопки у ${id}`, 'x:10 y:4'] }] };
    },
    isApproved: async (s) => (s === 'CATALOG_REVIEW' ? approved.catalog === true : approved.release === true),
    sleep: async () => undefined,
  };
  return { deps, calls, evals };
}

const slice = (id: string, dependsOn?: readonly string[]): DriverSlice => ({ id, title: id, routes: [`/${id}`], spec: `spec ${id}`, ...(dependsOn ? { dependsOn } : {}) });
const input = (runDir: string, slices: DriverSlice[], over: Partial<DriverInput> = {}): DriverInput =>
  ({ runDir, manifest: manifest(), slices, transientPauseMs: 0, heartbeatMs: 3_600_000, ...over });
const events = async (store: string) => (await readFile(join(store, 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });

test('політика моделей: таблиця ролей і раундів', () => {
  const p = DEFAULT_MODEL_POLICY;
  const rows: [Parameters<typeof modelFor>[1], number, string][] = [
    ['executor', 0, 'claude-sonnet-5-5'], ['executor', 1, 'claude-sonnet-5-5'], ['executor', 2, 'claude-opus-5-5'], ['executor', 5, 'claude-opus-5-5'],
    ['reviewer', 0, 'claude-opus-5-5'], ['reviewer', 9, 'claude-opus-5-5'], ['catalog', 3, 'claude-sonnet-5-5'], ['seam', 3, 'claude-sonnet-5-5'], ['mechanical', 3, 'claude-haiku-5-5'],
  ];
  for (const [role, failed, model] of rows) assert.equal(modelFor(p, role, failed), model, `${role}/${failed}`);
  const custom = resolveModelPolicy({ executor: 'm1', escalateAfterFailures: 1 });
  assert.ok(custom.ok);
  if (custom.ok) { assert.equal(modelFor(custom.value, 'executor', 0), 'm1'); assert.equal(modelFor(custom.value, 'executor', 1), 'claude-opus-5-5'); }
  assert.equal(resolveModelPolicy({ nope: 1 }).ok, false);
  assert.equal(resolveModelPolicy({ escalateAfterFailures: 0 }).ok, false);
  assert.equal(resolveModelPolicy(undefined).ok, true);
});

test('feedback: докази першого невдалого воріт, без обрізання змісту, PASS ігнорується', () => {
  const sha = 's';
  const fb = feedbackFrom([{ gate: 'G2', status: 'PASS', sha, evidence: ['ok'] }, { gate: 'G5', status: 'FAIL', sha, evidence: ['a', 'b'] }, { gate: 'G6', status: 'NEVER_RAN', sha, evidence: ['c'] }]);
  assert.equal(fb, 'ворота G5 (FAIL):\na\nb');
  assert.equal(feedbackFrom([{ gate: 'G2', status: 'PASS', sha, evidence: [] }]), undefined);
});

test('зріз проходить з 1-го раунду на Sonnet, прогін доходить до релізного ревʼю', async () => {
  const { runDir, store } = await setup();
  const f = fake();
  const r = await driveRun(input(runDir, [slice('a')]), f.deps);
  assert.equal(r.state, 'RELEASE_REVIEW'); assert.match(r.waitingFor ?? '', /ReleasePermit/);
  assert.deepEqual(f.calls.map((c) => [c.sliceId, c.model]), [['scaffold', 'claude-sonnet-5-5'], ['a', 'claude-sonnet-5-5'], ['integration', 'claude-sonnet-5-5']]);
  const p = await readProgress(store);
  assert.equal(p?.slices.find((s) => s.id === 'a')?.status, 'ACCEPTED');
  assert.equal(p?.slices.find((s) => s.id === 'a')?.model, 'claude-sonnet-5-5');
  assert.equal((await verifyChain(join(store, 'events.jsonl'))).ok, true);
  const rounds = (await events(store)).filter((e) => e.type === 'slice_round' && e.data.sliceId === 'a');
  assert.deepEqual(rounds.map((e) => [e.data.round, e.data.model]), [[1, 'claude-sonnet-5-5']]);
});

test('2 відхилення на Sonnet → 3-й раунд на Opus; модель і раунд у записі та журналі; фідбек = докази воріт', async () => {
  const { runDir, store } = await setup();
  const f = fake({ a: ['REJECTED', 'NOT_EARNED', 'ACCEPTED'] });
  await driveRun(input(runDir, [slice('a')]), f.deps);
  const calls = f.calls.filter((c) => c.sliceId === 'a');
  assert.deepEqual(calls.map((c) => c.model), ['claude-sonnet-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']);
  assert.match(calls[1]!.prompt, /зсув кнопки у a/); assert.equal(calls[0]!.prompt.includes('зсув'), false);
  const st = JSON.parse(await readFile(join(store, 'driver-state.json'), 'utf8')) as { slices: Record<string, { history: { round: number; model: string; verdict: string }[] }> };
  assert.deepEqual(st.slices.a!.history.map((h) => [h.round, h.model, h.verdict]), [[1, 'claude-sonnet-5-5', 'REJECTED'], [2, 'claude-sonnet-5-5', 'NOT_EARNED'], [3, 'claude-opus-5-5', 'ACCEPTED']]);
  const verdicts = (await events(store)).filter((e) => e.type === 'slice_verdict' && e.data.sliceId === 'a');
  assert.deepEqual(verdicts.map((e) => [e.data.round, e.data.model]), [[1, 'claude-sonnet-5-5'], [2, 'claude-sonnet-5-5'], [3, 'claude-opus-5-5']]);
});

test('3 відхилення → blocked, наступний зріз виконується, прогін чекає людину на SLICES', async () => {
  const { runDir } = await setup();
  const f = fake({ a: ['REJECTED', 'REJECTED', 'REJECTED'] });
  const r = await driveRun(input(runDir, [slice('a'), slice('b')]), f.deps);
  assert.equal(r.state, 'SLICES'); assert.match(r.waitingFor ?? '', /blocked.*a/);
  assert.equal(f.calls.filter((c) => c.sliceId === 'a').length, 3);
  assert.equal(f.calls.filter((c) => c.sliceId === 'b').length, 1);
  assert.equal(f.evals.includes('integration'), false);
  const again = await driveRun(input(runDir, [slice('a'), slice('b')], { proceedWithBlocked: true }), fake().deps);
  assert.equal(again.state, 'RELEASE_REVIEW');
});

test('бюджет вичерпано → STOPPED з причиною, нових викликів агента немає', async () => {
  const { runDir, store } = await setup();
  const f = fake();
  const r = await driveRun({ ...input(runDir, [slice('a'), slice('b')]), manifest: manifest({ maxAttempts: 2 }) }, f.deps);
  assert.equal(r.state, 'STOPPED'); assert.match(r.waitingFor ?? '', /бюджет вичерпано: спроби/);
  assert.equal(f.calls.length, 2);
  assert.equal((await readProgress(store))?.state, 'STOPPED');
  assert.ok((await events(store)).some((e) => e.type === 'run_stopped'));
});

test('таймаут і rate-limit агента не витрачають раунд', async () => {
  const { runDir } = await setup('SCAFFOLD');
  const dir = await mkdtemp(join(tmpdir(), 'rf-tr-'));
  const limited = join(dir, 'limit.jsonl'); await writeFile(limited, '{"error":"Claude AI usage limit reached"}');
  const f = fake({}, [{ ...okResult, timedOut: true, exitCode: null }, { ...okResult, exitCode: 1, transcriptPath: limited }]);
  const r = await driveRun(input(runDir, []), f.deps);
  assert.equal(r.state, 'RELEASE_REVIEW');
  const scaffold = f.calls.filter((c) => c.sliceId === 'scaffold');
  assert.equal(scaffold.length, 3);
  assert.deepEqual(f.evals.filter((e) => e === 'scaffold'), ['scaffold'], 'оцінка лише раз: раундів 1');
  const st = JSON.parse(await readFile(join(runDir, 'store', 'driver-state.json'), 'utf8')) as { slices: Record<string, { state: { rounds: number } }> };
  assert.equal(st.slices.scaffold!.state.rounds, 1);
});

test('нескінченний rate-limit → STOPPED, а не вічний цикл', async () => {
  const { runDir } = await setup('SCAFFOLD');
  const f = fake({}, Array.from({ length: 10 }, () => ({ ...okResult, timedOut: true, exitCode: null })));
  const r = await driveRun(input(runDir, [], { maxTransientRetries: 2 }), f.deps);
  assert.equal(r.state, 'STOPPED'); assert.match(r.waitingFor ?? '', /агент недоступний/);
});

test('людський стан не проходиться без approve, з approve йде далі, реліз потребує SHA', async () => {
  const { runDir, store } = await setup('CATALOG_REVIEW');
  const f = fake();
  let r = await driveRun(input(runDir, [slice('a')]), f.deps);
  assert.equal(r.state, 'CATALOG_REVIEW'); assert.match(r.waitingFor ?? '', /підтвердження людини/);
  assert.equal(f.calls.length, 0);
  assert.equal((await readProgress(store))?.waitingFor !== undefined, true);
  const g = fake({}, [], { catalog: true });
  r = await driveRun(input(runDir, [slice('a')]), g.deps);
  assert.equal(r.state, 'RELEASE_REVIEW');
  const h = fake({}, [], { release: true });
  r = await driveRun(input(runDir, [slice('a')]), h.deps);
  assert.equal(r.state, 'DONE'); assert.equal(h.calls.length, 0);
});

test('перезапуск відновлюється з диска: ACCEPTED зрізи не переробляються', async () => {
  const { runDir } = await setup();
  const first = fake({ b: ['REJECTED'] });
  const crashing: DriverDeps = { ...first.deps, evaluate: async (d, id) => { if (id === 'b' && first.evals.filter((x) => x === 'b').length === 1) throw new Error('обрив'); return first.deps.evaluate(d, id); } };
  await assert.rejects(driveRun(input(runDir, [slice('a'), slice('b')]), crashing), /обрив/);
  const second = fake();
  const r = await driveRun(input(runDir, [slice('a'), slice('b')]), second.deps);
  assert.equal(r.state, 'RELEASE_REVIEW');
  assert.equal(second.calls.some((c) => c.sliceId === 'a' || c.sliceId === 'scaffold'), false, 'a і scaffold уже ACCEPTED');
  assert.equal(second.evals.filter((e) => e === 'a').length, 0);
});

test('інвалідація: змінений зріз робить залежні STALE, вони перероблюються', async () => {
  const { runDir } = await setup();
  const slices = [slice('base', []), slice('top', ['base'])];
  await driveRun(input(runDir, slices), fake().deps);
  const s2 = await setup('SLICES');
  void s2;
  const f = fake();
  // повертаємо прогін у SLICES, імітуючи правку base після прийняття
  const store = join(runDir, 'store'); const p = (await readProgress(store))!;
  await writeProgress(store, { ...p, state: 'SLICES' });
  const r = await driveRun(input(runDir, slices, { changed: ['base'] }), f.deps);
  assert.equal(r.state, 'RELEASE_REVIEW');
  assert.deepEqual(f.calls.filter((c) => c.sliceId !== 'integration').map((c) => c.sliceId), ['top']);
  assert.ok((await events(store)).some((e) => e.type === 'slice_invalidated' && e.data.sliceId === 'top'));
});

test('паралелізм: незалежні зрізи йдуть одночасно (до 4), зріз без залежностей у спеку — поодинці', async () => {
  const { runDir } = await setup('SLICES');
  const store = join(runDir, 'store'); const p = (await readProgress(store))!;
  await writeProgress(store, { ...p, state: 'SLICES' });
  const st = { slices: { scaffold: { state: { status: 'ACCEPTED', rounds: 1 }, everAccepted: true, history: [] } } };
  await writeFile(join(store, 'driver-state.json'), JSON.stringify(st));
  let active = 0; let peak = 0;
  const f = fake();
  const deps: DriverDeps = { ...f.deps, agentFor: () => ({ run: async () => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 20)); active--; return okResult; } }) };
  const par = [slice('p1', []), slice('p2', []), slice('p3', [])];
  await driveRun(input(runDir, par, { concurrency: 4 }), deps);
  assert.equal(peak >= 2 && peak <= 4, true, `peak=${peak}`);

  const { runDir: d2 } = await setup('SLICES');
  const store2 = join(d2, 'store');
  await writeFile(join(store2, 'driver-state.json'), JSON.stringify(st));
  active = 0; peak = 0;
  await driveRun(input(d2, [slice('s1'), slice('s2'), slice('s3')], { concurrency: 4 }), deps);
  assert.equal(peak, 1);
});

test('preCheck: слайс, що вже проходить гейти, приймається без виконавця; той, що ні, іде звичним шляхом із фідбеком', async () => {
  const { runDir, store } = await setup();
  const f = fake({ ready: ['ACCEPTED'], todo: ['REJECTED', 'ACCEPTED', 'ACCEPTED'] });
  await driveRun(input(runDir, [slice('ready'), slice('todo')], { preCheck: true }), f.deps);
  assert.deepEqual(f.calls.filter((c) => c.sliceId === 'ready'), []);
  assert.ok(f.calls.some((c) => c.sliceId === 'todo'));
  const ev = await events(store);
  assert.ok(ev.some((e) => e.type === 'slice_verdict' && e.data.sliceId === 'ready' && e.data.model === 'pre-check' && e.data.status === 'ACCEPTED'));
  const firstTodo = f.calls.find((c) => c.sliceId === 'todo')!;
  assert.match(firstTodo.prompt, /feedback=.+/);
});
