import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { driveRunV2, STATE_FILE_V2, type DriverV2Deps, type DriverV2Input, type MatrixResult } from '../src/shell/driver-v2.ts';
import { readProgress } from '../src/shell/progress.ts';
import { verifyChain } from '../src/adapters/chain-log.ts';
import type { RunManifest } from '../src/core/manifest.ts';
import type { CatalogV2, Unit } from '../src/core/units.ts';
import type { Verdict, GateResult } from '../src/core/verdict.ts';
import type { Failure } from '../src/core/cluster.ts';
import type { AgentResult } from '../src/ports/code-agent.ts';
import type { Workspace, WorkspacePort } from '../src/ports/workspace.ts';

const manifest: RunManifest = { id: 'r2', sources: [{ role: 'mono', path: '/x' }], target: { description: 'd', stack: 's', roles: ['a'] },
  reference: { baseUrl: 'http://x' }, data: { kind: 'synthetic', note: '' }, budget: { maxAttempts: 100, maxMs: 3_600_000 }, visibleViewports: [1440] };
const okResult: AgentResult = { exitCode: 0, timedOut: false, transcriptPath: '/nonexistent', usage: { costUsd: null, turns: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, durationMs: null } };

const ctxU = (n: string): Unit => ({ id: `context:${n}`, kind: 'context', name: n, mode: 'pragmatic', sources: [], owns: [`api/${n}/**`], tables: [], tests: [], exchanges: [], dependsOn: ['foundation'] });
const routeU = (n: string, dependsOn: string[] = ['foundation']): Unit => ({ id: `route:${n}`, kind: 'route', routeId: n, route: `/${n}`, primaryRole: 'a', roles: [], states: [], contexts: [], owns: [`web/${n}/**`], dependsOn });
const catalogOf = (units: Unit[]): CatalogV2 => ({ version: 2, units: [{ id: 'foundation', kind: 'foundation', owns: [], dependsOn: [] }, ...units, { id: 'integration', kind: 'integration', dependsOn: units.map((u) => u.id) }] });

async function setup() {
  const runDir = await mkdtemp(join(tmpdir(), 'rf-drv2-'));
  await mkdir(join(runDir, 'store'), { recursive: true });
  return { runDir, store: join(runDir, 'store') };
}

interface Opts {
  verdicts?: Record<string, Verdict[]>;
  matrices?: MatrixResult[];
  merge?: Record<string, ('MERGED' | 'STALE')[]>;
  throwOn?: Record<string, number>;
  preflight?: string | null;
  forecast?: () => string | null;
  evalDelayMs?: number;
  agentDelayMs?: number;
}
/** Усе в пам'яті: копії без git, оцінка за таблицею вердиктів. */
function fake(o: Opts = {}) {
  const models: Record<string, string[]> = {}; const checkpoints: string[] = []; const order: string[] = []; const evals: string[] = []; const clusterCalls: string[] = []; const prompts: Record<string, string[]> = {};
  const active = { agent: 0, eval: 0 }; const peak = { agent: 0, eval: 0 };
  const idx: Record<string, number> = {}; const midx: Record<string, number> = {}; let mi = 0;
  const track = async <T>(k: 'agent' | 'eval', ms: number, fn: () => T): Promise<T> => {
    active[k]++; peak[k] = Math.max(peak[k], active[k]);
    await new Promise((r) => setTimeout(r, ms));
    try { return fn(); } finally { active[k]--; }
  };
  const workspace: WorkspacePort = {
    init: async () => ({ mainRef: 'm0' }), mainRef: async () => 'm0',
    open: async (id) => ({ unitId: id, dir: `/ws/${id}`, baseRef: 'b', changedFiles: async () => ['x'], diff: async () => '', commit: async () => 'h', checkpoint: async (m: string) => { checkpoints.push(m); return 'c'; } } satisfies Workspace),
    rebase: async (ws) => ({ ok: true, head: ws.baseRef }),
    isMerged: async () => false,
    merge: async (ws) => {
      const q = o.merge?.[ws.unitId]; const i = (midx[ws.unitId] ??= 0); midx[ws.unitId] = i + 1;
      return (q?.[i] ?? 'MERGED') === 'MERGED' ? { ok: true, head: 'm1' } : { ok: false, reason: 'main пішов далі' };
    },
  };
  const deps: DriverV2Deps = {
    workspace,
    agentFor: (model, dir) => ({ run: async (req) => {
      const id = dir.split('/').at(-1)!;
      const m = /unit=(\S+)/.exec(req.prompt)?.[1] ?? id;
      (models[m] ??= []).push(model);
      return track('agent', o.agentDelayMs ?? 0, () => { order.push(m); (prompts[m] ??= []).push(req.prompt); if (m.startsWith('cluster:')) clusterCalls.push(m); return okResult; });
    } }),
    promptFor: async (t) => `unit=${t.unitId}${t.cluster ? `\ncluster=${t.cluster.id}` : ''}\nfeedback=${t.feedback ?? ''}`,
    evaluate: async (id, _dir, extra) => {
      extra.onProgress({ type: 'gate_start', gate: 'G0' });
      return track('eval', o.evalDelayMs ?? 0, () => {
        evals.push(id);
        const i = (idx[id] ??= 0); idx[id] = i + 1;
        if (o.throwOn?.[id] !== undefined && i < o.throwOn[id]!) throw new Error('docker: Cannot connect to the Docker daemon');
        const verdict = o.verdicts?.[id]?.[i] ?? 'ACCEPTED';
        const status = verdict === 'ACCEPTED' ? 'PASS' : verdict === 'INFRA_ERROR' ? 'ERROR' : 'FAIL';
        const res: GateResult = status === 'ERROR' ? { gate: 'G2', status, cause: 'infra', sha: `s-${id}-${i}`, evidence: ['docker впав'] } : { gate: 'G2', status, sha: `s-${id}-${i}`, evidence: status === 'PASS' ? ['ok'] : ['збірка впала'] };
        return { verdict, sha: `s-${id}-${i}`, controlTampered: false, results: [res] };
      });
    },
    matrix: async () => o.matrices?.[mi++] ?? { verdict: 'ACCEPTED', sha: 'sm', failures: [] },
    fastCheck: async () => ({ ok: true, evidence: [] }),
    ...(o.preflight === undefined ? {} : { preflight: async () => o.preflight! }),
    ...(o.forecast === undefined ? {} : { forecast: async () => o.forecast!() }),
    ownerOf: (c) => (c === 'sidebar' ? 'route:a' : undefined),
    isApproved: async () => true,
    sleep: async () => undefined,
  };
  return { deps, order, evals, clusterCalls, prompts, peak, models, checkpoints, calibratedWith: (f: () => Promise<string | null>) => { deps.calibrated = f; } };
}
const input = (runDir: string, catalog: CatalogV2, over: Partial<DriverV2Input> = {}): DriverV2Input =>
  ({ runDir, manifest, catalog, transientPauseMs: 0, heartbeatMs: 3_600_000, ...over });
const events = async (store: string) => (await readFile(join(store, 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
const unitAgentCalls = (order: string[]) => order.filter((x) => x !== 'foundation');

test('DAG: залежності йдуть першими, прогін доходить до DONE, ланцюжок журналу цілий', async () => {
  const { runDir, store } = await setup();
  const f = fake();
  const cat = catalogOf([ctxU('a'), routeU('x', ['foundation', 'context:a'])]);
  const r = await driveRunV2(input(runDir, cat), f.deps);
  assert.equal(r.stage, 'DONE');
  assert.deepEqual(f.order, ['context:a', 'route:x', 'integration']);
  assert.equal((await verifyChain(join(store, 'events.jsonl'))).ok, true);
  const p = await readProgress(store);
  assert.equal(p?.state, 'DONE');
  assert.ok(p?.lastWorkAt !== undefined, 'пульс від реальної роботи записано');
});

const pools: { name: string; agents: number; evals: number }[] = [
  { name: 'агенти 2, оцінки 1', agents: 2, evals: 1 }, { name: 'агенти 3, оцінки 2', agents: 3, evals: 2 },
];
for (const c of pools) {
  test(`ліміти пулів не перевищуються: ${c.name}`, async () => {
    const { runDir } = await setup();
    const f = fake({ evalDelayMs: 15, agentDelayMs: 15 });
    const cat = catalogOf(['a', 'b', 'c', 'd', 'e'].map((n) => routeU(n)));
    const r = await driveRunV2(input(runDir, cat, { pools: { agents: c.agents, evals: c.evals }, preCheck: false }), f.deps);
    assert.equal(r.stage, 'DONE');
    assert.ok(f.peak.agent <= c.agents && f.peak.agent >= 1, `агенти ${f.peak.agent}`);
    assert.ok(f.peak.eval <= c.evals, `оцінки ${f.peak.eval}`);
  });
}

test('INFRA_ERROR не витрачає раунд: одиниця приймається з раунду 1, агент викликано один раз', async () => {
  const { runDir, store } = await setup();
  const f = fake({ verdicts: { 'route:a': ['INFRA_ERROR', 'INFRA_ERROR', 'ACCEPTED'] } });
  const r = await driveRunV2(input(runDir, catalogOf([routeU('a')])), f.deps);
  assert.equal(r.stage, 'DONE');
  assert.equal(f.order.filter((x) => x === 'route:a').length, 1);
  const st = JSON.parse(await readFile(join(store, STATE_FILE_V2), 'utf8')) as { units: Record<string, { state: { rounds: number }; history: unknown[] }> };
  assert.equal(st.units['route:a']!.state.rounds, 1);
  assert.equal((await events(store)).filter((e) => e.type === 'slice_void').length, 2);
});

test('три INFRA поспіль зупиняють прогін з причиною «фабрика», одиниця не blocked', async () => {
  const { runDir, store } = await setup();
  const f = fake({ verdicts: { 'route:a': ['INFRA_ERROR', 'INFRA_ERROR', 'INFRA_ERROR', 'ACCEPTED'] } });
  const r = await driveRunV2(input(runDir, catalogOf([routeU('a')])), f.deps);
  assert.equal(r.state, 'STOPPED'); assert.match(r.waitingFor ?? '', /фабрика/);
  const st = JSON.parse(await readFile(join(store, STATE_FILE_V2), 'utf8')) as { units: Record<string, { state: { status: string } }> };
  assert.notEqual(st.units['route:a']!.state.status, 'blocked');
});

test('виняток оцінки (docker) = збій фабрики, а не вина кандидата', async () => {
  const { runDir } = await setup();
  const f = fake({ throwOn: { 'route:a': 1 } });
  const r = await driveRunV2(input(runDir, catalogOf([routeU('a')])), f.deps);
  assert.equal(r.stage, 'DONE');
  assert.equal(f.order.filter((x) => x === 'route:a').length, 1);
});

test('відхилення витрачають раунди; 3 відхилення = blocked і очікування людини', async () => {
  const { runDir } = await setup();
  const f = fake({ verdicts: { 'route:a': ['REJECTED', 'REJECTED', 'REJECTED'] } });
  const r = await driveRunV2(input(runDir, catalogOf([routeU('a'), routeU('b')])), f.deps);
  assert.equal(r.stage, 'BUILD'); assert.match(r.waitingFor ?? '', /blocked.*route:a/);
  assert.equal(f.order.filter((x) => x === 'route:a').length, 3);
  assert.match(f.prompts['route:a']![1]!, /збірка впала/);
  assert.ok(f.order.includes('route:b'));
});

test('відмова за бюджетом на старті: виконавець не викликається, стадія PREFLIGHT', async () => {
  const { runDir } = await setup();
  const f = fake({ preflight: 'p90 7.0 год > залишок 2.4 год' });
  const r = await driveRunV2(input(runDir, catalogOf([routeU('a')])), f.deps);
  assert.equal(r.stage, 'PREFLIGHT'); assert.match(r.waitingFor ?? '', /відмова старту.*p90/);
  assert.deepEqual(f.order, []);
});

test('прогноз перевищує бюджет після N прийнятих: PAUSED_BUDGET, решта одиниць не стартує', async () => {
  const { runDir, store } = await setup();
  let n = 0;
  const f = fake({ forecast: () => (++n >= 1 ? 'p90 перевищує залишок' : null) });
  const cat = catalogOf(['a', 'b', 'c', 'd'].map((x) => routeU(x)));
  const r = await driveRunV2(input(runDir, cat, { forecastEvery: 2, pools: { agents: 1, evals: 1 }, preCheck: false }), f.deps);
  assert.equal(r.stage, 'BUILD'); assert.match(r.waitingFor ?? '', /PAUSED_BUDGET/);
  assert.ok(unitAgentCalls(f.order).length < 4);
  assert.ok((await events(store)).some((e) => e.type === 'paused_budget'));
});

test('preCheck: готове приймається без виклику виконавця', async () => {
  const { runDir } = await setup();
  const f = fake();
  const r = await driveRunV2(input(runDir, catalogOf([routeU('a'), routeU('b')]), { preCheck: true }), f.deps);
  assert.equal(r.stage, 'DONE');
  assert.deepEqual(unitAgentCalls(f.order).filter((x) => x.startsWith('route:')), []);
});

test('відновлення: прийняте не повторюється, gating без вердикту починається заново', async () => {
  const { runDir, store } = await setup();
  const acc = (rounds = 1) => ({ state: { status: 'ACCEPTED', rounds }, everAccepted: true, merged: true, history: [] });
  await writeFile(join(store, STATE_FILE_V2), JSON.stringify({ stage: 'BUILD', accepted: 2, lastForecastAt: 0, clusters: {}, failures: [], units: {
    foundation: acc(), 'route:done': acc(), 'route:mid': { state: { status: 'gating', rounds: 1 }, everAccepted: false, merged: false, history: [] } } }));
  const f = fake();
  const r = await driveRunV2(input(runDir, catalogOf([routeU('done'), routeU('mid')]), { preCheck: false }), f.deps);
  assert.equal(r.stage, 'DONE');
  assert.equal(f.order.includes('route:done'), false);
  assert.equal(f.order.filter((x) => x === 'route:mid').length, 1);
});

test('злиття: STALE повертає одиницю в роботу, а не в blocked', async () => {
  const { runDir } = await setup();
  const f = fake({ merge: { 'route:a': ['STALE', 'MERGED'] } });
  const r = await driveRunV2(input(runDir, catalogOf([routeU('a')]), { preCheck: false }), f.deps);
  assert.equal(r.stage, 'DONE');
  assert.equal(f.order.filter((x) => x === 'route:a').length, 2);
});

const fx = (unitId: string, gate: string, component: string): Failure => ({ unitId, gate, component, evidence: [`${gate} ${component}`] });
const red = (failures: Failure[]): MatrixResult => ({ verdict: 'REJECTED', sha: 'sm', failures });
const green: MatrixResult = { verdict: 'ACCEPTED', sha: 'sm2', failures: [] };

test('MATRIX → CLUSTERS: один виклик на кластер, власник за ownerOf, після виправлення матриця зелена', async () => {
  const { runDir, store } = await setup();
  const f = fake({ matrices: [red([fx('matrix', 'G5', 'sidebar'), fx('matrix', 'G5', 'sidebar'), fx('matrix', 'G4', 'orphan')]), green] });
  const r = await driveRunV2(input(runDir, catalogOf([routeU('a')]), { preCheck: false }), f.deps);
  assert.equal(r.stage, 'DONE');
  const rounds = (await events(store)).filter((e) => e.type === 'cluster_round');
  assert.deepEqual(rounds.map((e) => [e.data.cluster, e.data.owner]).sort(), [['G4:orphan', 'integration'], ['G5:sidebar', 'route:a']].sort());
});

test('кластер без прогресу 3 кола = blocked, прогін чекає людину', async () => {
  const { runDir } = await setup();
  const same = red([fx('matrix', 'G5', 'sidebar')]);
  const f = fake({ matrices: [same, same, same, same, same], verdicts: { 'route:a': ['ACCEPTED', 'ACCEPTED', 'ACCEPTED', 'ACCEPTED'] } });
  const r = await driveRunV2(input(runDir, catalogOf([routeU('a')]), { preCheck: false }), f.deps);
  assert.equal(r.stage, 'CLUSTERS'); assert.match(r.waitingFor ?? '', /blocked кластери.*G5:sidebar/);
});

test('матриця NOT_EARNED без збоїв не проходить мовчки в INTEGRATION', async () => {
  const { runDir } = await setup();
  const f = fake({ matrices: [{ verdict: 'NOT_EARNED', sha: 'sm', failures: [] }] });
  const r = await driveRunV2(input(runDir, catalogOf([routeU('a')]), { preCheck: false }), f.deps);
  assert.equal(r.stage, 'CLUSTERS'); assert.match(r.waitingFor ?? '', /матриця не зелена/);
});

test('--units: вибрані одиниці з залежностями, далі стоп; чужі одиниці не стартують', async () => {
  const { runDir } = await setup();
  const f = fake();
  const cat = catalogOf([ctxU('a'), routeU('x', ['foundation', 'context:a']), routeU('y')]);
  const r = await driveRunV2(input(runDir, cat, { onlyUnits: ['route:x'], preCheck: false }), f.deps);
  assert.match(r.waitingFor ?? '', /--units/);
  assert.deepEqual([...f.order].sort(), ['context:a', 'route:x']);
});

test('каталог із циклом відхиляється до старту', async () => {
  const { runDir } = await setup();
  const cat = catalogOf([{ ...ctxU('p'), dependsOn: ['context:q'] }, { ...ctxU('q'), dependsOn: ['context:p'] }]);
  await assert.rejects(driveRunV2(input(runDir, cat), fake().deps), /цикл/);
});

const MODEL_CASES: readonly { name: string; verdicts: Verdict[]; models: string[] }[] = [
  { name: 'два REJECTED поспіль -> Opus на 3-му раунді', verdicts: ['REJECTED', 'REJECTED', 'ACCEPTED'], models: ['claude-sonnet-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'] },
  { name: 'REJECTED, потім NOT_EARNED -> лишається Sonnet', verdicts: ['REJECTED', 'NOT_EARNED', 'ACCEPTED'], models: ['claude-sonnet-5-5', 'claude-sonnet-5-5', 'claude-sonnet-5-5'] },
  { name: 'прийнято з першого разу -> один раунд Sonnet', verdicts: ['ACCEPTED'], models: ['claude-sonnet-5-5'] },
];
for (const c of MODEL_CASES) {
  test(`модель виконавця: ${c.name}`, async () => {
    const { runDir } = await setup();
    const f = fake({ verdicts: { 'route:a': c.verdicts } });
    const r = await driveRunV2(input(runDir, catalogOf([routeU('a')]), { preCheck: false }), f.deps);
    assert.equal(r.stage, 'DONE');
    assert.deepEqual(f.models['route:a'], c.models);
  });
}

test('після кожної сесії агента робиться checkpoint wip <unit> r<round>', async () => {
  const { runDir } = await setup();
  const f = fake({ verdicts: { 'route:a': ['REJECTED', 'ACCEPTED'] } });
  await driveRunV2(input(runDir, catalogOf([routeU('a')]), { preCheck: false }), f.deps);
  assert.deepEqual(f.checkpoints.filter((m) => m.includes('route:a')), ['wip route:a r1', 'wip route:a r2']);
});

const CAL_CASES: readonly { name: string; cal: string | null; stage: string; agentCalled: boolean }[] = [
  { name: 'null дозволяє прогін', cal: null, stage: 'DONE', agentCalled: true },
  { name: 'причина відмови зупиняє до першої одиниці', cal: 'не калібровано', stage: 'PREFLIGHT', agentCalled: false },
];
for (const c of CAL_CASES) {
  test(`calibrated у preflight: ${c.name}`, async () => {
    const { runDir } = await setup();
    const f = fake(); f.calibratedWith(async () => c.cal);
    const r = await driveRunV2(input(runDir, catalogOf([routeU('a')])), f.deps);
    assert.equal(r.stage, c.stage);
    assert.equal(f.order.includes('route:a'), c.agentCalled);
    if (c.cal !== null) assert.match(r.waitingFor ?? '', /калібрування: не калібровано/);
  });
}
