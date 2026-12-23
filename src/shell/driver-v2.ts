import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ChainedLog } from '../adapters/chain-log.ts';
import { checkBudget, newBudgetState, recordAttempt, stopBudget, type BudgetState } from '../core/budget.ts';
import { clusterFailures, MAX_CLUSTERS_PER_ROUND, type Cluster, type Failure } from '../core/cluster.ts';
import { DEFAULT_MODEL_POLICY, modelFor, type ModelPolicy } from '../core/escalation.ts';
import { DEFAULT_INTEGRATION_RESERVE_MS, type RunManifest } from '../core/manifest.ts';
import type { PipelineProgress } from '../core/pipeline.ts';
import { createPool } from '../core/resource-pool.ts';
import { dependentsOf, pickFair, progressStateOf, readyUnits, stageOfUnit, transitionStage, validateDag, type StageV2 } from '../core/run-machine-v2.ts';
import { withWork, type RunProgress, type SliceProgress } from '../core/run-progress.ts';
import { isFactoryFault, MAX_INFRA_STREAK, MAX_ROUNDS_PAGE_V4, newSlice, transitionSlice, transitionSliceWith, type SliceState, type TransitionOpts } from '../core/slice-machine.ts';
import { appendDebts, classOfIntegrationGate, debtsFromResults, readDebts, redDebt, type Debt } from '../core/debts.ts';
import { formatParseErrors, groupByOwner, parseRequestFile, transition, type ParsedRequestFile, type Request, type RequestStatus } from '../core/requests.ts';
import { classifyThrown } from '../core/failure-class.ts';
import type { CatalogV2, RouteUnit, Unit } from '../core/units.ts';
import type { GateResult, Verdict } from '../core/verdict.ts';
import type { CodeAgent } from '../ports/code-agent.ts';
import type { EventLog } from '../ports/event-log.ts';
import type { Workspace, WorkspacePort } from '../ports/workspace.ts';
import { defaultClassifier, feedbackFrom, type AgentClassifier } from './driver.ts';
import type { Evaluation } from './evaluate.ts';
import { MergeQueue, type FastCheck } from './merge-queue.ts';
import { readProgress, writeProgress } from './progress.ts';
import { appendMetric } from './v4-metrics.ts';
import { applyDeviationDecisions, blockersEmpty, blockersOf, countRequests, describeBlockers, describeRequests, fileRequests, isOpenAsk, isWorkableAsk, MAX_WAVES, prepareRegistry, readRegistry, requestPromptLine, updateRegistry, writeDeviationsReview, type DeviationEntry } from './requests-stage.ts';

export const STATE_FILE_V2 = 'driver-state.v2.json';
export const FOUNDATION_ID = 'foundation';
export const INTEGRATION_ID = 'integration';
export const MAX_CLUSTER_ROUNDS = 3;

/** Завдання виконавцю: одиниця каталогу або кластер збоїв. */
export interface UnitTask {
  readonly unitId: string;
  readonly kind: Unit['kind'] | 'cluster-fix' | 'fulfil';
  readonly owns: readonly string[];
  readonly spec: string;
  readonly workspaceDir: string;
  readonly feedback?: string;
  readonly cluster?: Cluster;
  /** v4: рядки боргу, який сесія виправляє (коло після INTEGRATION). */
  readonly debt?: readonly string[];
  /** fulfil: одиниця-власник, чиї ворота й owns діють; `unitId` тоді має вигляд `fulfil:<власник>`. */
  readonly ownerId?: string;
  /** fulfil: запити до власника, готові до друку в промпті. */
  readonly requests?: readonly string[];
}

export interface MatrixResult { readonly verdict: Verdict; readonly sha: string; readonly failures: readonly Failure[]; readonly results?: readonly GateResult[] }
export interface EvalExtraV2 { readonly changedFiles: () => Promise<readonly string[]>; readonly onProgress: (e: PipelineProgress) => void }

export interface DriverV2Deps {
  /** `dir` — робоча копія, у якій працює агент: пісочниця й стан агента прив'язуються до неї. */
  agentFor(model: string, dir: string): CodeAgent;
  workspace: WorkspacePort;
  evaluate(unitId: string, dir: string, extra: EvalExtraV2): Promise<Evaluation>;
  /** Одна збірка, усі маршрути × ролі × ширини на main. `only` лишає уражені одиниці. */
  matrix(only: readonly string[] | undefined, onProgress: (e: PipelineProgress) => void): Promise<MatrixResult>;
  fastCheck: FastCheck;
  promptFor(task: UnitTask): Promise<string>;
  /** Механічне перенесення (генератори): наповнює копію foundation без LLM. */
  foundation?(dir: string): Promise<void>;
  /** Перед стартом: хеші Control і вартість. Рядок = причина відмови. */
  preflight?(): Promise<string | null>;
  /** Калібрування апарату на еталонному проєкті: рядок = причина відмови бойового прогону, null = дозволено. */
  calibrated?(): Promise<string | null>;
  /** Прогноз після кожних N прийнятих одиниць; рядок = перевищення бюджету, прогін стає PAUSED_BUDGET. */
  forecast?(): Promise<string | null>;
  ownerOf?(component: string, gate: string): string | undefined;
  componentOf?(r: { readonly gate: string; readonly unitId: string; readonly hostTag?: string; readonly file?: string }): string | undefined;
  isApproved(sha: string | undefined): Promise<boolean>;
  /** Коміт, на який людина видала дозвіл (approvals: release.gitSha); не задано в файлі = дозвіл лише за SHA оцінки. */
  approvedGitSha?(): Promise<string | undefined>;
  /** Записи `control/approvals.json` → deviations: рішення людини щодо відхилень від оригіналу (прийнято або відхилено). */
  approvedDeviations?(): Promise<readonly DeviationEntry[]>;
  /** Знімає main у теку призначення; не задано = у manifest немає export.dir, стадія пропускається. */
  exportRelease?(gitSha: string): Promise<{ readonly ok: boolean; readonly dir: string; readonly files: number; readonly reportPath: string; readonly failures: readonly string[] }>;
  /** Тека призначення порожня або відсутня: лише тоді повтор невдалого експорту має сенс. */
  exportDirFree?(): Promise<boolean>;
  classifyAgent?: AgentClassifier;
  /** Одиниця завершила роботу (злита або запаркована після виконавця): прибрати її scratch і залежності робочої копії, код і гілка лишаються. */
  releaseUnit?(unitId: string): Promise<void>;
  /** На старті: прибрати процеси-сироти й контейнери попередніх запусків. */
  reapOrphans?(): Promise<{ readonly killed: readonly { pid: number; cmd: string }[]; readonly containers: readonly string[] }>;
  stopRequested?: () => Promise<boolean>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: EventLog;
}

export interface DriverV2Input {
  readonly runDir: string;
  readonly manifest: RunManifest;
  readonly catalog: CatalogV2;
  readonly policy?: ModelPolicy;
  readonly pools?: { readonly agents: number; readonly evals: number };
  readonly agentTimeoutMs?: number;
  readonly transientPauseMs?: number;
  readonly maxTransientRetries?: number;
  readonly heartbeatMs?: number;
  readonly proceedWithBlocked?: boolean;
  /** Перед першим раундом одиниці спершу ворота: готове приймається без виклику виконавця. */
  readonly preCheck?: boolean;
  /** Після скількох прийнятих одиниць перераховувати прогноз. */
  readonly forecastEvery?: number;
  /** Лише ці одиниці (з їхніми залежностями); стадії після BUILD не виконуються. */
  readonly onlyUnits?: readonly string[];
  /** Каталоги залежностей і збірки, які git не відстежує (node_modules, vendor, dist). */
  readonly workspaceExclude?: readonly string[];
  /** Режим v4: сторінки як вертикальні зрізи, борги замість блокування, стіна по часу, INTEGRATION без MATRIX і CLUSTERS. */
  readonly v4?: boolean;
  /** Жорсткий дедлайн прогону (мс від епохи); від нього рахується стіна. */
  readonly deadlineMs?: number;
  /** За скільки до дедлайну нові сторінки не запускаються. */
  readonly wallBeforeMs?: number;
  /** Скільки активні сесії доробляють після стіни. */
  readonly wallGraceMs?: number;
  /** Запас на INTEGRATION, HOLDOUT і EXPORT; перекриває manifest.budget.integrationReserveMs (типово 15 хв). */
  readonly integrationReserveMs?: number;
  /** v4: скільки сторінок іде першими (найменша, медіанна, найбільша); 0 або не задано = без пілота. */
  readonly pilot?: number;
  /** Мінімум часу до дедлайну, щоб запускати сесію кола виправлень. */
  readonly fixMinRemainingMs?: number;
}

export interface DriveResultV2 { readonly stage: StageV2; readonly state: string; readonly waitingFor?: string }

interface RoundRecord { readonly round: number; readonly model: string; readonly verdict: Verdict; readonly firstFail: string | null; readonly ts: string }
interface UnitRecord { /** Одиниці немає в каталозі: лише для відображення, у DAG не бере участі. */ dropped?: boolean; state: SliceState; model?: string; feedback?: string; lastGate?: string; everAccepted: boolean; merged: boolean; history: RoundRecord[] }
interface ClusterRecord { rounds: number; status: 'open' | 'fixed' | 'blocked' }
interface StateV2 { deadline?: string; v4?: { pilot?: { ids: string[]; passed: boolean }; integrationEvaluated?: boolean; fixDone?: boolean; requests?: { wave: number; legacyReported?: boolean }; integrationHead?: string; exportFailed?: string }; stage: StageV2; units: Record<string, UnitRecord>; clusters: Record<string, ClusterRecord>; failures: Failure[]; matrixVerdict?: Verdict; accepted: number; lastForecastAt: number; pausedBudget?: string; lastSha?: string }

class StopRun extends Error {}

const slug = (s: string): string => s.replace(/[^\w.-]/g, '_');

/** Opus лише після двох поспіль раундів з REJECTED: вердикт рахується лише по hard-воротах, тож порада рецензента чи збій інфраструктури не ескалюють. */
const rejectedStreak = (history: readonly RoundRecord[], alsoNotEarned = false): number => {
  let n = 0;
  for (let i = history.length - 1; i >= 0 && (history[i]!.verdict === 'REJECTED' || (alsoNotEarned && history[i]!.verdict === 'NOT_EARNED')); i--) n++;
  return n;
};

const MIN = 60_000;

export async function driveRunV2(input: DriverV2Input, deps: DriverV2Deps): Promise<DriveResultV2> {
  const { runDir, manifest, catalog } = input;
  const storeDir = join(runDir, 'store');
  const policy = input.policy ?? DEFAULT_MODEL_POLICY;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const classify = deps.classifyAgent ?? defaultClassifier;
  const pools = input.pools ?? manifest.concurrency ?? { agents: 4, evals: 2 };
  const pool = createPool({ agent: pools.agents, eval: pools.evals });
  // Виконавець ітерує із самоперевіркою до ~25 хв, тож контекст (збірка + тести API) отримує більший запас, ніж сторінка.
  const v4 = input.v4 === true;
  const DEFAULT_TIMEOUT_MIN: Partial<Record<UnitTask['kind'], number>> = { context: 40, route: v4 ? 15 : 25, fulfil: 15 };
  const timeoutFor = (kind: UnitTask['kind']): number => input.agentTimeoutMs ?? (DEFAULT_TIMEOUT_MIN[kind] ?? 30) * MIN;
  const reserveMs = input.integrationReserveMs ?? manifest.budget.integrationReserveMs ?? DEFAULT_INTEGRATION_RESERVE_MS;
  const wallAt = v4 && input.deadlineMs !== undefined ? input.deadlineMs - (input.wallBeforeMs ?? 55 * MIN) - reserveMs : undefined;
  const wallGraceMs = input.wallGraceMs ?? 10 * MIN;
  const wallPassed = (): boolean => wallAt !== undefined && now() >= wallAt;
  /** Сесія, розпочата до стіни, закінчується не пізніше стіни плюс запас, навіть якщо її власний таймаут довший. */
  const sessionTimeout = (kind: UnitTask['kind']): number => (wallAt === undefined ? timeoutFor(kind) : Math.max(1000, Math.min(timeoutFor(kind), wallAt + wallGraceMs - now())));
  const wallApplies = (u: Unit): boolean => v4 && wallAt !== undefined && u.kind !== 'foundation' && u.kind !== 'integration';
  const isPageV4 = (u: Unit): boolean => v4 && u.kind === 'route';
  const sliceOpts = (u: Unit): TransitionOpts => (isPageV4(u) ? { maxRounds: MAX_ROUNDS_PAGE_V4, parkInsteadOfBlock: true } : {});
  /** У v4 другий раунд сторінки на Opus: раундів лише два, тож ескалація після першої відмови. */
  const executorModel = (u: Unit, history: readonly RoundRecord[]): string => (isPageV4(u) ? modelFor({ ...policy, escalateAfterFailures: 1 }, 'executor', rejectedStreak(history, true)) : modelFor(policy, 'executor', rejectedStreak(history)));
  const pauseMs = input.transientPauseMs ?? 60_000;
  const maxTransient = input.maxTransientRetries ?? 8;
  const forecastEvery = input.forecastEvery ?? 5;
  const log = deps.log ?? new ChainedLog(join(storeDir, 'events.jsonl'));
  const emit = (type: string, data: Record<string, unknown>) => log.append({ runId: manifest.id, type, data });

  const dagErrors = validateDag(catalog.units);
  if (dagErrors.length > 0) throw new Error('каталог v2: ' + dagErrors.join('; '));
  const wanted = (() => {
    if (input.onlyUnits === undefined) return undefined;
    const set = new Set<string>(); const byId = new Map(catalog.units.map((u) => [u.id, u]));
    const stack = [...input.onlyUnits];
    for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
      if (set.has(id)) continue;
      const u = byId.get(id); if (u === undefined) throw new Error(`--units: одиниці ${id} немає в каталозі`);
      set.add(id); stack.push(...u.dependsOn);
    }
    return set;
  })();
  const units = catalog.units.filter((u) => wanted === undefined || wanted.has(u.id));
  const unitOf = new Map(units.map((u) => [u.id, u]));

  const prev = await readProgress(storeDir);
  const state: StateV2 = await readFile(join(storeDir, STATE_FILE_V2), 'utf8').then((t) => JSON.parse(t) as StateV2,
    () => ({ stage: 'PREFLIGHT' as StageV2, units: {}, clusters: {}, failures: [], accepted: 0, lastForecastAt: 0 }));
  if (input.deadlineMs !== undefined) state.deadline = new Date(input.deadlineMs).toISOString();
  // Прогноз зі старого прогону не повинен зупиняти v4: там його замінює стіна.
  if (v4 && state.pausedBudget !== undefined) { await emit('paused_budget_ignored', { why: state.pausedBudget, note: 'знято при старті v4' }); state.pausedBudget = undefined; }
  const rec = (id: string): UnitRecord => (state.units[id] ??= { state: newSlice(), everAccepted: false, merged: false, history: [] });
  for (const u of units) { const r = rec(u.id); if (r.dropped) delete r.dropped; }
  // Приклад того ж шаблону маршруту не є окремою одиницею, але й не зник із каталогу.
  const inCatalog = new Set([...catalog.units.map((u) => u.id), ...catalog.units.flatMap((u) => (u.kind === 'route' ? (u.samples ?? []).map((x) => x.id) : []))]);
  const droppedNow: string[] = [];
  for (const [id, r] of Object.entries(state.units)) if (!inCatalog.has(id) && r.dropped !== true) { r.dropped = true; droppedNow.push(id); }
  const startedAt = prev?.startedAt ?? new Date(now()).toISOString();
  let bstate: BudgetState = { ...newBudgetState(now() - (prev?.budget.usedMs ?? 0)), attempts: prev?.budget.usedAttempts ?? 0 };
  let waitingFor: string | undefined;
  let lastWork = now();
  const touch = (): void => { lastWork = now(); };
  /** Сесія виконавця й оцінка (знімання еталона десятків сторінок) можуть довго не писати подій; обидві обмежені таймаутами, тож поки вони живі, пульс іде з таймера. */
  let activeSessions = 0;
  const session = <T>(fn: () => Promise<T>): Promise<T> => pool.run('agent', async () => { activeSessions++; touch(); try { return await fn(); } finally { activeSessions--; } });
  const onProgress = (_e: PipelineProgress): void => touch();

  const rows = (): SliceProgress[] => units.map((u) => { const r = rec(u.id); return { id: u.id, status: r.state.status, rounds: r.state.rounds, ...(r.model ? { model: r.model } : {}), ...(r.lastGate ? { lastGate: r.lastGate } : {}) }; });
  let writing: Promise<unknown> = Promise.resolve();
  const tick = (): Promise<void> => {
    const p = writing.then(async () => {
      const progress: RunProgress = {
        runId: manifest.id, state: progressStateOf(state.stage), startedAt, updatedAt: new Date(now()).toISOString(), ...(waitingFor ? { waitingFor } : {}),
        budget: { maxMs: manifest.budget.maxMs, usedMs: now() - bstate.startedAt, maxAttempts: manifest.budget.maxAttempts, usedAttempts: bstate.attempts }, slices: rows(),
      };
      await writeProgress(storeDir, withWork(progress, new Date(lastWork).toISOString()));
      const f = join(storeDir, STATE_FILE_V2);
      await writeFile(f + '.tmp', JSON.stringify(state, null, 2));
      await rename(f + '.tmp', f);
    });
    writing = p.catch(() => undefined);
    return p;
  };
  const pulse = setInterval(() => { if (activeSessions > 0) touch(); void tick().catch(() => undefined); }, input.heartbeatMs ?? 20_000);
  pulse.unref();

  const setStage = async (ev: Parameters<typeof transitionStage>[1]): Promise<void> => {
    const from = state.stage; state.stage = transitionStage(from, ev); waitingFor = undefined; touch();
    await emit('stage', { from, to: state.stage }); await tick();
  };
  const wait = async (reason: string): Promise<DriveResultV2> => { waitingFor = reason; await tick(); return { stage: state.stage, state: progressStateOf(state.stage), waitingFor: reason }; };
  const halt = async (reason: string): Promise<DriveResultV2> => {
    if (state.stage !== 'DONE' && state.stage !== 'STOPPED') state.stage = transitionStage(state.stage, { type: 'stop' });
    waitingFor = reason; await emit('run_stopped', { why: reason }); await tick();
    return { stage: state.stage, state: 'STOPPED', waitingFor: reason };
  };

  const budgetGuard = async (): Promise<void> => {
    if (!bstate.stopped && deps.stopRequested !== undefined && (await deps.stopRequested())) bstate = stopBudget(bstate);
    const c = checkBudget(manifest.budget, bstate, now());
    if (!c.ok) throw new StopRun(c.reason === 'stopped' ? 'зупинено за запитом' : `бюджет вичерпано: ${c.reason === 'attempts' ? 'спроби' : 'час'}`);
  };

  /** Будь-який виняток оцінки не з вини кандидата: це збій фабрики, раунд не витрачається. */
  const evalMs = new Map<string, number>();
  const agentMs = new Map<string, number>();
  const evaluate = async (id: string, ws: Workspace): Promise<Evaluation> => {
    try { return await pool.run('eval', async () => { const t0 = now(); activeSessions++; touch(); try { return await deps.evaluate(id, ws.dir, { changedFiles: () => ws.changedFiles(), onProgress }); } finally { activeSessions--; evalMs.set(id, now() - t0); } }); }
    catch (e) {
      const c = classifyThrown(e);
      return { verdict: 'INFRA_ERROR', sha: 'none', controlTampered: false, results: [{ gate: 'EVAL', status: 'ERROR', cause: 'infra', sha: 'none', evidence: [`${c?.signal ?? 'exception'}: ${(e as Error).message}`] }] };
    }
  };

  const metric = async (id: string, round: number, model: string, ev: Evaluation, firstFail: string | null): Promise<void> => {
    if (!v4) return;
    await appendMetric(storeDir, { unit: id, round, model, agentSec: (agentMs.get(id) ?? 0) / 1000, evalSec: (evalMs.get(id) ?? 0) / 1000, verdict: ev.verdict, firstFail, results: ev.results });
  };
  const nowIso = (): string => new Date(now()).toISOString();

  const mq = new MergeQueue(deps.workspace, deps.fastCheck);
  const wsOf = new Map<string, Workspace>();
  const invalidateDependents = async (id: string): Promise<void> => {
    for (const d of dependentsOf(units, id)) {
      const r = rec(d);
      if (r.state.status === 'ACCEPTED') { r.state = transitionSlice(r.state, { type: 'invalidate' }); r.merged = false; await emit('slice_invalidated', { sliceId: d, because: id }); }
    }
  };
  const accepted = async (id: string): Promise<void> => {
    state.accepted++;
    if (deps.forecast !== undefined && state.accepted - state.lastForecastAt >= forecastEvery) {
      state.lastForecastAt = state.accepted;
      const over = await deps.forecast();
      // У v4 прогноз лише записується: прогін обмежує стіна, а жорсткий manifest.budget.maxMs лишається.
      if (over !== null && v4) await emit('paused_budget_ignored', { after: id, why: over });
      else if (over !== null) { state.pausedBudget = over; await emit('paused_budget', { after: id, why: over }); }
    }
  };

  /** Одиниці, що на старті процесу були на оцінці: після стіни їм потрібна лише оцінка, без сесії виконавця. */
  const resumeEval = new Set(units.filter((u) => { const t = rec(u.id).state.status; return t === 'gating' || t === 'candidate'; }).map((u) => u.id));
  const wallBlocks = (u: Unit): boolean => wallApplies(u) && wallPassed() && !resumeEval.has(u.id);

  const specOf = (u: Unit): string => JSON.stringify(u, null, 2);
  const ownsOf = (u: Unit): readonly string[] => ('owns' in u ? u.owns : []);

  async function releaseUnit(id: string): Promise<void> {
    if (deps.releaseUnit === undefined) return;
    try { await deps.releaseUnit(id); } catch (e) { await emit('release_failed', { unitId: id, error: (e as Error).message }); }
  }

  /** Одиниця не встигла до стіни: код лишається в копії, у main не йде, причина йде в борг red. */
  async function parkByWall(u: Unit, r: UnitRecord): Promise<void> {
    r.state = transitionSlice(r.state, { type: 'park' });
    r.lastGate = 'не встигла до стіни';
    await appendDebts(storeDir, [redDebt(u.id, 'WALL', ['не встигла до стіни', ...(r.feedback === undefined ? [] : r.feedback.split('\n').slice(0, 10))], nowIso())]);
    await emit('slice_parked', { sliceId: u.id, why: 'wall', rounds: r.state.rounds });
    await tick();
  }

  async function work(u: Unit): Promise<void> {
    const r = rec(u.id);
    if (r.state.status === 'gating') r.state = { status: 'candidate', rounds: r.state.rounds - 1, ...(r.state.infraStreak === undefined ? {} : { infraStreak: r.state.infraStreak }) };
    if (r.state.status === 'candidate' && !wsOf.has(u.id)) {
      if (resumeEval.has(u.id) && wallApplies(u) && wallPassed()) wsOf.set(u.id, await deps.workspace.open(u.id));
      else r.state = { status: 'in-progress', rounds: r.state.rounds };
    }
    for (;;) {
      const st = r.state;
      if (st.status === 'ACCEPTED' || st.status === 'blocked' || st.status === 'parked') return;
      if (wallBlocks(u) && st.status !== 'in-progress' && st.status !== 'candidate' && st.status !== 'gating') { await parkByWall(u, r); return; }
      if (st.status === 'todo' || st.status === 'STALE') { wsOf.delete(u.id); r.merged = false; r.state = transitionSlice(st, { type: 'start' }); continue; }
      if (st.status === 'REJECTED' || st.status === 'NOT_EARNED') { r.state = transitionSlice(st, { type: 'retry' }); continue; }
      if (st.status === 'in-progress') {
        const round = st.rounds + 1;
        const model = executorModel(u, r.history);
        r.model = model;
        let ws = wsOf.get(u.id);
        if (ws === undefined) { ws = await deps.workspace.open(u.id); wsOf.set(u.id, ws); }
        let skipAgent = u.kind === 'foundation';
        if (st.rounds === 0 && input.preCheck === true && u.kind !== 'foundation' && u.kind !== 'integration') {
          await tick();
          let pre = await evaluate(u.id, ws);
          for (let n = 1; pre.verdict === 'INFRA_ERROR' && n < MAX_INFRA_STREAK; n++) pre = await evaluate(u.id, ws);
          if (pre.verdict === 'INFRA_ERROR') throw new StopRun(`фабрика: ${MAX_INFRA_STREAK} збої інфраструктури поспіль на одиниці ${u.id}: ${pre.results.find((x) => x.status === 'ERROR')?.evidence[0] ?? '?'}`);
          // Виконавця пропускаємо лише коли пройшли й дорадчі: інакше мапінг і тести лишаються незробленими до INTEGRATION.
          if (pre.verdict === 'ACCEPTED' && pre.results.every((x) => x.status === 'PASS')) skipAgent = true;
          else r.feedback = feedbackFrom(pre.results);
          if (skipAgent) {
            r.state = transitionSlice(transitionSlice(transitionSlice(r.state, { type: 'submit' }), { type: 'gate_start' }), { type: 'verdict', verdict: 'ACCEPTED' });
            r.lastGate = 'усі PASS'; r.feedback = undefined;
            r.history.push({ round: r.state.rounds, model: 'pre-check', verdict: 'ACCEPTED', firstFail: null, ts: new Date(now()).toISOString() });
            await emit('slice_verdict', { sliceId: u.id, round: r.state.rounds, model: 'pre-check', verdict: 'ACCEPTED', firstFail: null, status: 'ACCEPTED', sha: pre.sha });
            await finishAccepted(u, r, ws, pre.sha); continue;
          }
        }
        await emit('slice_round', { sliceId: u.id, round, model });
        await tick();
        if (u.kind === 'foundation') { await deps.foundation?.(ws.dir); await ws.checkpoint?.(`wip ${u.id} r${round}`); }
        else {
          agentMs.set(u.id, 0);
          for (let transient = 0; ; transient++) {
            await budgetGuard();
            const prompt = await deps.promptFor({ unitId: u.id, kind: u.kind, owns: ownsOf(u), spec: specOf(u), workspaceDir: ws.dir, ...(r.feedback ? { feedback: r.feedback } : {}) });
            const res = await session(async () => {
              const t0 = now();
              try { return await deps.agentFor(model, ws.dir).run({ prompt, cwd: ws.dir, timeoutMs: sessionTimeout(u.kind), onActivity: touch }); }
              finally { agentMs.set(u.id, (agentMs.get(u.id) ?? 0) + now() - t0); }
            });
            touch();
            // Робота сесії фіксується до будь-якої класифікації: падіння драйвера чи відмова агента її не стирають.
            await ws.checkpoint?.(`wip ${u.id} r${round}`);
            const outcome = await classify(res);
            if (outcome === 'ok') { bstate = recordAttempt(bstate); break; }
            // v4: таймаут сесії або стіна не повторюють сесію, а віддають на оцінку те, що є.
            if (v4 && (outcome === 'timeout' || (wallApplies(u) && wallPassed()))) { bstate = recordAttempt(bstate); await emit('session_cut', { sliceId: u.id, round, outcome }); break; }
            await emit('agent_transient', { sliceId: u.id, round, model, outcome, retry: transient + 1 });
            if (transient + 1 > maxTransient) throw new StopRun(`агент недоступний (${outcome}) ${maxTransient} разів поспіль на одиниці ${u.id}`);
            await sleep(Math.min(10 * 60_000, pauseMs * (transient + 1)));
          }
        }
        r.state = transitionSlice(r.state, { type: 'submit' });
        await tick(); continue;
      }
      if (st.status === 'candidate') {
        const ws = wsOf.get(u.id)!;
        r.state = transitionSlice(st, { type: 'gate_start' });
        const round = r.state.rounds; const model = r.model ?? executorModel(u, r.history);
        await tick();
        const ev = await withRequestErrors(u, ws, await evaluate(u.id, ws));
        if (ev.verdict !== 'INFRA_ERROR') resumeEval.delete(u.id);
        const bad = ev.results.find((g) => g.advisory !== true && g.status !== 'PASS');
        r.state = transitionSliceWith(r.state, { type: 'verdict', verdict: ev.verdict, reviewOnly: bad?.gate === 'G9' }, sliceOpts(u));
        if (ev.verdict === 'INFRA_ERROR') {
          await emit('slice_void', { sliceId: u.id, round, cause: 'infra', gate: bad?.gate ?? null, evidence: bad?.evidence.slice(0, 3) ?? [], streak: r.state.infraStreak ?? 0 });
          if (isFactoryFault(r.state)) throw new StopRun(`фабрика: ${MAX_INFRA_STREAK} збої інфраструктури поспіль на одиниці ${u.id} (${bad?.gate ?? '?'}: ${bad?.evidence[0] ?? '?'}); одиницю не заблоковано`);
          await tick(); await sleep(Math.min(60_000, pauseMs)); continue;
        }
        r.lastGate = bad ? `${bad.gate} ${bad.status}` : 'усі PASS';
        r.history.push({ round, model, verdict: ev.verdict, firstFail: bad?.gate ?? null, ts: new Date(now()).toISOString() });
        r.feedback = ev.verdict === 'ACCEPTED' ? undefined : feedbackFrom(ev.results);
        await emit('slice_verdict', { sliceId: u.id, round, model, verdict: ev.verdict, firstFail: bad?.gate ?? null, status: r.state.status, sha: ev.sha });
        await metric(u.id, round, model, ev, bad?.gate ?? null);
        if (r.state.status === 'parked') {
          const first = bad ?? ev.results.find((g) => g.status !== 'PASS');
          await appendDebts(storeDir, [redDebt(u.id, first?.gate ?? '?', first?.evidence ?? ['ворота не виконано'], nowIso())]);
          await emit('slice_parked', { sliceId: u.id, why: 'rounds', rounds: r.state.rounds, gate: first?.gate ?? null });
          await releaseUnit(u.id);
        }
        if (ev.verdict === 'ACCEPTED') await finishAccepted(u, r, ws, ev.sha, ev.results);
        await tick(); continue;
      }
      throw new Error(`одиниця ${u.id}: неочікуваний стан ${st.status}`);
    }
  }

  /** Прийняту одиницю комітить і ставить у чергу злиття; конфлікт повертає її в роботу, а не в blocked. */
  /** Файли запитів сторінки в її копії: id із двокрапкою й slug-варіант. */
  const requestFilesOf = async (u: Unit, ws: Workspace): Promise<{ file: string; text: string }[]> => {
    const out: { file: string; text: string }[] = [];
    for (const name of new Set([`${u.id}.md`, `${slug(u.id)}.md`])) {
      const text = await readFile(join(ws.dir, '.factory', 'requests', name), 'utf8').catch(() => undefined);
      if (text !== undefined) out.push({ file: `.factory/requests/${name}`, text });
    }
    return out;
  };

  /** Помилка розбору файла запитів відхиляє кандидата як ворота REQ: виконавець бачить її у фідбеку наступного раунду. */
  const withRequestErrors = async (u: Unit, ws: Workspace, ev: Evaluation): Promise<Evaluation> => {
    if (!isPageV4(u) || ev.verdict !== 'ACCEPTED') return ev;
    const bad = (await requestFilesOf(u, ws)).flatMap((f) => formatParseErrors(f.file, parseRequestFile(u.id, f.text, 0).errors).split('\n')).filter((l) => l !== '');
    if (bad.length === 0) return ev;
    const req: GateResult = { gate: 'REQ', status: 'FAIL', sha: ev.sha, evidence: ['файл запитів не розібрано; виправ формат (блоки «### запит» з ключами вид, шлях, власник, блокує, суть, оригінал):', ...bad] };
    return { ...ev, verdict: 'REJECTED', results: [...ev.results, req] };
  };

  /** Борги прийнятої сторінки: дорадчі ворота не-PASS. Запити (ask, deviation) йдуть у реєстр store/requests.json, а не в борги. */
  async function acceptedDebts(u: Unit, ws: Workspace, results: readonly GateResult[], round: number): Promise<void> {
    const at = nowIso();
    const debts: Debt[] = debtsFromResults(u.id, results, at, { onlyAdvisory: true });
    const files = await requestFilesOf(u, ws);
    if (files.length > 0) {
      const parsed = files.map((f) => ({ f, p: parseRequestFile(u.id, f.text, round) }));
      for (const { f, p } of parsed) if (p.errors.length > 0) debts.push(redDebt(u.id, 'REQ', formatParseErrors(f.file, p.errors).split('\n'), at));
      const all: ParsedRequestFile = { requests: parsed.flatMap((x) => x.p.requests), notes: parsed.flatMap((x) => x.p.notes), errors: parsed.flatMap((x) => x.p.errors), legacy: parsed.some((x) => x.p.legacy) };
      await fileRequests(storeDir, u.id, all, at);
      await emit('requests_filed', { unit: u.id, asks: all.requests.filter((r) => r.kind === 'ask').length, deviations: all.requests.filter((r) => r.kind === 'deviation').length, notes: all.legacy ? 0 : all.notes.length, unparsed: all.legacy ? all.notes.length : 0, errors: all.errors.length });
    }
    await appendDebts(storeDir, debts);
  }

  async function finishAccepted(u: Unit, r: UnitRecord, ws: Workspace, sha: string, results: readonly GateResult[] = []): Promise<boolean> {
    if (u.kind === 'integration') state.lastSha = sha;
    await ws.commit(`одиниця ${u.id}`);
    const changed = await ws.changedFiles();
    const out = changed.length === 0 ? { status: 'MERGED' as const, head: await deps.workspace.mainRef() } : await mq.enqueue(ws);
    await emit('merge', { unitId: u.id, status: out.status, ...(out.status === 'MERGED' ? { head: out.head } : out.status === 'CHECK_FAILED' ? { evidence: out.evidence.slice(0, 20) } : { reason: out.reason }) });
    if (out.status === 'MERGED') {
      r.merged = true;
      if (r.everAccepted) await invalidateDependents(u.id);
      r.everAccepted = true;
      if (isPageV4(u)) await acceptedDebts(u, ws, results, r.state.rounds);
      wsOf.delete(u.id);
      await accepted(u.id);
      await releaseUnit(u.id);
      return true;
    }
    if (out.status === 'BLOCKED') {
      r.lastGate = `merge: ${out.reason}`;
      if (isPageV4(u)) { r.state = { status: 'parked', rounds: r.state.rounds }; await appendDebts(storeDir, [redDebt(u.id, 'MERGE', [out.reason], nowIso())]); await emit('slice_parked', { sliceId: u.id, why: 'merge', rounds: r.state.rounds }); await releaseUnit(u.id); }
      else r.state = { status: 'blocked', rounds: r.state.rounds };
      return false;
    }
    r.feedback = out.status === 'CHECK_FAILED' ? `швидка перевірка main після rebase впала:\n${out.evidence.slice(0, 20).join('\n')}` : `конфлікт злиття: ${out.reason}`;
    r.state = transitionSlice(r.state, { type: 'invalidate' });
    r.lastGate = `merge ${out.status}`;
    return false;
  }

  const needsWork = (id: string): boolean => { const t = rec(id).state.status; return t !== 'ACCEPTED' && t !== 'blocked' && t !== 'parked'; };

  /** DAG: готові одиниці йдуть паралельно, ліміт одночасних виконавців = пул агентів; оцінки стоять у власній черзі пулу. */
  async function runDag(stageUnits: readonly Unit[]): Promise<void> {
    const running = new Map<string, Promise<void>>();
    let fatal: unknown;
    while (fatal === undefined && state.pausedBudget === undefined) {
      const ready = readyUnits(stageUnits, (id) => (unitOf.has(id) ? (input.proceedWithBlocked === true && rec(id).state.status === 'blocked' ? 'ACCEPTED' : rec(id).state.status) : 'ACCEPTED'))
        .filter((u) => !wallBlocks(u));
      for (const u of pickFair(ready, stageUnits.filter((x) => running.has(x.id)), pools.agents)) {
        const p: Promise<void> = work(u).catch((e: unknown) => { fatal ??= e; }).finally(() => { running.delete(u.id); });
        running.set(u.id, p);
      }
      if (running.size === 0) break;
      await Promise.race(running.values());
    }
    await Promise.all(running.values());
    if (fatal !== undefined) throw fatal;
  }

  const stageBlocked = (stageUnits: readonly Unit[]): string | undefined => {
    const blocked = stageUnits.filter((u) => rec(u.id).state.status === 'blocked').map((u) => u.id);
    const waiting = stageUnits.filter((u) => needsWork(u.id)).map((u) => u.id);
    if (blocked.length > 0 && input.proceedWithBlocked !== true) return `blocked одиниці (${blocked.length}): ${blocked.join(', ')}; потрібне рішення людини`;
    if (waiting.length > 0 && blocked.length === 0) return `одиниці не виконано через залежності: ${waiting.join(', ')}`;
    return undefined;
  };

  /** Один виклик виконавця на кластер; виправлення чіпає лише файли власника, ворота власника перевіряють межі. */
  async function fixCluster(c: Cluster, cr: ClusterRecord): Promise<void> {
    const owner = unitOf.get(c.owner) ?? units.find((u) => u.kind === 'shared-ui') ?? units.find((u) => u.kind === 'integration');
    if (owner === undefined) { cr.status = 'blocked'; return; }
    cr.rounds++;
    const model = modelFor(policy, 'executor', cr.rounds - 1);
    const ws = await deps.workspace.open(`cluster-${slug(c.id)}`, { fresh: true });
    await emit('cluster_round', { cluster: c.id, owner: owner.id, round: cr.rounds, model, failures: c.failures.length });
    await budgetGuard();
    const feedback = c.failures.flatMap((f) => f.evidence).slice(0, 40).join('\n');
    const prompt = await deps.promptFor({ unitId: owner.id, kind: 'cluster-fix', owns: ownsOf(owner), spec: specOf(owner), workspaceDir: ws.dir, feedback, cluster: c });
    const res = await session(() => deps.agentFor(model, ws.dir).run({ prompt, cwd: ws.dir, timeoutMs: timeoutFor('cluster-fix'), onActivity: touch }));
    touch();
    if ((await classify(res)) !== 'ok') return;
    bstate = recordAttempt(bstate);
    const ev = await evaluate(owner.id, ws);
    await emit('cluster_verdict', { cluster: c.id, verdict: ev.verdict, firstFail: ev.results.find((g) => g.status !== 'PASS')?.gate ?? null });
    if (ev.verdict !== 'ACCEPTED') return;
    await ws.commit(`кластер ${c.id}`);
    const out = (await ws.changedFiles()).length === 0 ? undefined : await mq.enqueue(ws);
    if (out === undefined || out.status === 'MERGED') cr.status = 'fixed';
  }

  /** Після стіни все, що не прийнято й не запарковано, паркується з боргом red: далі йде INTEGRATION. */
  async function parkLeftovers(stageUnits: readonly Unit[]): Promise<void> {
    if (!wallPassed()) return;
    for (const u of stageUnits) {
      const t = rec(u.id).state.status;
      if (wallBlocks(u) && t !== 'ACCEPTED' && t !== 'blocked' && t !== 'parked') await parkByWall(u, rec(u.id));
    }
  }

  const retryInfra = async (id: string, ws: Workspace): Promise<Evaluation> => {
    let ev = await evaluate(id, ws);
    for (let n = 1; ev.verdict === 'INFRA_ERROR' && n < MAX_INFRA_STREAK; n++) ev = await evaluate(id, ws);
    if (ev.verdict === 'INFRA_ERROR') throw new StopRun(`фабрика: ${MAX_INFRA_STREAK} збої інфраструктури поспіль на ${id}: ${ev.results.find((x) => x.status === 'ERROR')?.evidence[0] ?? '?'}`);
    return ev;
  };

  /** Одне коло виправлень запаркованої сторінки: сесія з боргом у фактах, повторна оцінка, мерж при ACCEPTED. true = влито в main. */
  async function fixParked(u: Unit, evidence: readonly string[]): Promise<boolean> {
    const r = rec(u.id);
    const minLeft = input.fixMinRemainingMs ?? 15 * MIN;
    if (input.deadlineMs !== undefined && input.deadlineMs - now() < minLeft) { await emit('fix_skipped', { sliceId: u.id, why: 'до дедлайну менше запасу' }); return false; }
    await budgetGuard();
    r.state = transitionSlice(r.state, { type: 'revive' });
    const model = modelFor(policy, 'executor', policy.escalateAfterFailures);
    r.model = model;
    let ws = wsOf.get(u.id);
    if (ws === undefined) { ws = await deps.workspace.open(u.id); wsOf.set(u.id, ws); }
    const round = r.state.rounds + 1;
    await emit('fix_round', { sliceId: u.id, round, model });
    const feedback = evidence.slice(0, 40).join('\n');
    const prompt = await deps.promptFor({ unitId: u.id, kind: u.kind, owns: ownsOf(u), spec: specOf(u), workspaceDir: ws.dir, feedback, debt: evidence.slice(0, 40) });
    agentMs.set(u.id, 0);
    const res = await session(async () => {
      const t0 = now();
      try { return await deps.agentFor(model, ws!.dir).run({ prompt, cwd: ws!.dir, timeoutMs: 10 * MIN, onActivity: touch }); }
      finally { agentMs.set(u.id, now() - t0); }
    });
    touch();
    await ws.checkpoint?.(`wip ${u.id} fix`);
    const outcome = await classify(res);
    if (outcome !== 'ok' && outcome !== 'timeout') { r.state = transitionSlice(r.state, { type: 'park' }); await emit('fix_failed', { sliceId: u.id, outcome }); return false; }
    r.state = transitionSlice(transitionSlice(r.state, { type: 'submit' }), { type: 'gate_start' });
    const ev = await evaluate(u.id, ws);
    const bad = ev.results.find((g) => g.advisory !== true && g.status !== 'PASS');
    r.state = transitionSliceWith(r.state, { type: 'verdict', verdict: ev.verdict }, sliceOpts(u));
    if (ev.verdict === 'INFRA_ERROR') { r.state = { status: 'parked', rounds: r.state.rounds }; await emit('fix_failed', { sliceId: u.id, outcome: 'infra' }); return false; }
    r.history.push({ round, model, verdict: ev.verdict, firstFail: bad?.gate ?? null, ts: nowIso() });
    await metric(u.id, round, model, ev, bad?.gate ?? null);
    await emit('slice_verdict', { sliceId: u.id, round, model, verdict: ev.verdict, firstFail: bad?.gate ?? null, status: r.state.status, sha: ev.sha, fix: true });
    if (ev.verdict !== 'ACCEPTED') { r.state = { status: 'parked', rounds: r.state.rounds }; return false; }
    const merged = await finishAccepted(u, r, ws, ev.sha, ev.results);
    if (!merged && r.state.status !== 'parked') r.state = { status: 'parked', rounds: r.state.rounds };
    return merged;
  }

  /** INTEGRATION v4: одна оцінка main, провали в борги, одне коло виправлень red-боргів сторінок, повторна оцінка для SHA релізу. */
  async function integrationV4(): Promise<void> {
    const st = (state.v4 ??= {});
    const seen = new Set<string>((await readDebts(storeDir)).filter((d) => d.unit === INTEGRATION_ID).map((d) => d.gate));
    const evalMain = async (): Promise<Evaluation> => {
      await budgetGuard();
      st.integrationHead = await deps.workspace.mainRef();
      const ws = await deps.workspace.open(INTEGRATION_ID, { fresh: true });
      const ev = await retryInfra(INTEGRATION_ID, ws);
      state.lastSha = ev.sha;
      const bad = ev.results.find((g) => g.advisory !== true && g.status !== 'PASS');
      await metric(INTEGRATION_ID, 1, 'none', ev, bad?.gate ?? null);
      const fresh = debtsFromResults(INTEGRATION_ID, ev.results, nowIso(), { classOf: classOfIntegrationGate }).filter((d) => !seen.has(d.gate));
      for (const d of fresh) seen.add(d.gate);
      await appendDebts(storeDir, fresh);
      await emit('integration_verdict', { verdict: ev.verdict, firstFail: bad?.gate ?? null, debts: fresh.length, sha: ev.sha });
      const ir = rec(INTEGRATION_ID);
      ir.state = { status: ev.verdict === 'ACCEPTED' ? 'ACCEPTED' : 'parked', rounds: 1 };
      ir.lastGate = bad ? `${bad.gate} ${bad.status}` : 'усі PASS';
      return ev;
    };
    if (st.integrationEvaluated !== true) { await evalMain(); st.integrationEvaluated = true; await tick(); }
    if (st.fixDone !== true) {
      const debts = await readDebts(storeDir);
      const todo = units.filter((u) => u.kind === 'route' && rec(u.id).state.status === 'parked' && debts.some((d) => d.unit === u.id && d.class === 'red'));
      const results = await Promise.all(todo.map((u) => fixParked(u, debts.filter((d) => d.unit === u.id && d.class === 'red').flatMap((d) => [`${d.gate}:`, ...d.evidence])).catch(async (e: unknown) => {
        if (e instanceof StopRun) throw e;
        await emit('fix_error', { sliceId: u.id, error: (e as Error).message });
        rec(u.id).state = { status: 'parked', rounds: rec(u.id).state.rounds };
        return false;
      })));
      st.fixDone = true; await tick();
      if (results.some(Boolean)) { for (const d of debts.filter((x) => x.unit === INTEGRATION_ID)) seen.add(d.gate); await evalMain(); await tick(); }
    }
  }

  /** Найменша, медіанна й найбільша сторінки за станами й ролями каталогу; для n>3 рівномірно між ними. */
  const pickPilot = (n: number): string[] => {
    const pages = units.filter((u): u is RouteUnit => u.kind === 'route' && stageOfUnit(u) === 'BUILD')
      .sort((a, b) => (a.states.length + a.roles.length) - (b.states.length + b.roles.length) || a.id.localeCompare(b.id));
    if (pages.length === 0) return [];
    const idx = n >= pages.length ? pages.map((_, i) => i) : n === 1 ? [Math.round((pages.length - 1) / 2)] : Array.from({ length: n }, (_, i) => Math.round((i * (pages.length - 1)) / (n - 1)));
    return [...new Set(idx)].map((i) => pages[i]!.id);
  };

  /** Пілот: спершу лише обрані сторінки (з їхніми залежностями в BUILD); масова роздача стартує після прийняття й злиття всіх. */
  async function runPilot(buildUnits: readonly Unit[]): Promise<DriveResultV2 | undefined> {
    const st = (state.v4 ??= {});
    if (st.pilot === undefined) {
      st.pilot = { ids: pickPilot(input.pilot ?? 0), passed: false };
      await emit('pilot_start', { units: st.pilot.ids, requested: input.pilot });
      await tick();
    }
    if (st.pilot.passed) return undefined;
    if (st.pilot.ids.length === 0) { st.pilot.passed = true; return undefined; }
    const byId = new Map(buildUnits.map((u) => [u.id, u]));
    const closure = new Set<string>();
    const stack = [...st.pilot.ids];
    for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
      const u = byId.get(id);
      if (u === undefined || closure.has(id)) continue;
      closure.add(id); stack.push(...u.dependsOn);
    }
    const part = buildUnits.filter((u) => closure.has(u.id));
    await runDag(part);
    if (wallPassed()) { await emit('pilot_failed', { unit: null, gate: null, why: 'стіна часу настала під час пілота' }); return undefined; }
    const blocked = stageBlocked(part.filter((u) => !st.pilot!.ids.includes(u.id)));
    if (blocked !== undefined) return await wait(blocked);
    for (const id of st.pilot.ids) {
      const r = rec(id);
      if (r.state.status === 'ACCEPTED' && r.merged) continue;
      const gate = r.history.at(-1)?.firstFail ?? r.lastGate ?? '?';
      await emit('pilot_failed', { unit: id, gate, status: r.state.status, rounds: r.state.rounds });
      return await halt(`пілот не пройшов: ${id}, ${gate}`);
    }
    st.pilot.passed = true;
    await emit('pilot_passed', { units: st.pilot.ids });
    await tick();
    return undefined;
  }

  /** Одиниці з `owns` (крім integration): кандидати на власника файла, про який просять. */
  const ownedUnits = (): { id: string; owns: readonly string[] }[] => units.filter((u) => u.kind !== 'integration').map((u) => ({ id: u.id, owns: ownsOf(u) })).filter((u) => u.owns.length > 0);

  const stepAsk = (r: Request, to: RequestStatus): Request => {
    if (r.status === to) return r;
    if (to === 'grouped' && (r.status === 'in_fulfil')) return r;
    if (r.status === 'triaged' && to === 'in_fulfil') return transition(transition(r, 'grouped'), 'in_fulfil');
    return transition(r, to);
  };
  const setAskStatus = (ids: readonly string[], to: RequestStatus, feedback?: { id: string; text: string | null }): Promise<unknown> =>
    updateRegistry(storeDir, (reg) => {
      const fb = { ...reg.feedback };
      if (feedback !== undefined) { if (feedback.text === null) delete fb[feedback.id]; else fb[feedback.id] = feedback.text; }
      return { ...reg, feedback: fb, requests: reg.requests.map((r) => (ids.includes(r.id) ? stepAsk(r, to) : r)) };
    });

  /** Група одного власника: запити виконуються послідовно, кожен окремою сесією у свіжій копії main; ворота власника ті самі, що й у сторінки. */
  async function fulfilGroup(owner: Unit, group: readonly Request[], wave: number, touched: Set<string>): Promise<void> {
    await setAskStatus(group.map((r) => r.id), 'grouped');
    for (const [i, req] of group.entries()) {
      if (input.deadlineMs !== undefined && input.deadlineMs - now() < (input.fixMinRemainingMs ?? 15 * MIN)) { await emit('fulfil_skipped', { owner: owner.id, request: req.id, why: 'до дедлайну менше запасу' }); continue; }
      await budgetGuard();
      await setAskStatus([req.id], 'in_fulfil');
      const model = modelFor(policy, 'executor', wave > 1 ? policy.escalateAfterFailures : 0);
      const ws = await deps.workspace.open(`fulfil-${slug(owner.id)}-w${wave}-${i}`, { fresh: true });
      const feedback = (await readRegistry(storeDir)).feedback[req.id];
      await emit('fulfil_round', { owner: owner.id, request: req.id, wave, model });
      const prompt = await deps.promptFor({ unitId: `fulfil:${owner.id}`, ownerId: owner.id, kind: 'fulfil', owns: ownsOf(owner), spec: specOf(owner), workspaceDir: ws.dir, requests: [requestPromptLine(req)], ...(feedback === undefined ? {} : { feedback }) });
      const res = await session(() => deps.agentFor(model, ws.dir).run({ prompt, cwd: ws.dir, timeoutMs: timeoutFor('fulfil'), onActivity: touch }));
      touch();
      await ws.checkpoint?.(`wip fulfil ${owner.id} ${req.id}`);
      const outcome = await classify(res);
      if (outcome !== 'ok' && outcome !== 'timeout') { await emit('fulfil_failed', { owner: owner.id, request: req.id, outcome }); continue; }
      bstate = recordAttempt(bstate);
      const ev = await evaluate(owner.id, ws);
      const bad = ev.results.find((g) => g.advisory !== true && g.status !== 'PASS');
      await emit('fulfil_verdict', { owner: owner.id, request: req.id, wave, verdict: ev.verdict, firstFail: bad?.gate ?? null, sha: ev.sha });
      const fail = async (text: string): Promise<void> => { await setAskStatus([req.id], 'in_fulfil', { id: req.id, text }); };
      if (ev.verdict !== 'ACCEPTED') { await fail(feedbackFrom(ev.results) ?? `вердикт ${ev.verdict}`); continue; }
      await ws.commit(`запит ${req.id} до ${owner.id}`);
      if ((await ws.changedFiles()).length === 0) { await emit('fulfil_noop', { owner: owner.id, request: req.id }); await fail('виконавець нічого не змінив: запит не виконано'); continue; }
      const out = await mq.enqueue(ws);
      await emit('merge', { unitId: `fulfil:${owner.id}`, status: out.status, ...(out.status === 'MERGED' ? { head: out.head } : out.status === 'CHECK_FAILED' ? { evidence: out.evidence.slice(0, 20) } : { reason: out.reason }) });
      if (out.status !== 'MERGED') { await fail(out.status === 'CHECK_FAILED' ? `швидка перевірка main впала:\n${out.evidence.slice(0, 20).join('\n')}` : `злиття не вдалось: ${out.reason}`); continue; }
      touched.add(owner.id);
      await setAskStatus([req.id], 'verified', { id: req.id, text: null });
      await emit('request_verified', { request: req.id, owner: owner.id, wave });
    }
  }

  /** Сторінки, залежні від змінених власників, переоцінюються своїми жорсткими воротами на main; провал стає боргом red. */
  async function recheckDependents(owners: ReadonlySet<string>, wave: number): Promise<void> {
    const pages = new Map<string, string>();
    for (const o of owners) for (const d of dependentsOf(units, o)) { const u = unitOf.get(d); if (u?.kind === 'route' && rec(d).state.status === 'ACCEPTED' && !pages.has(d)) pages.set(d, o); }
    await Promise.all([...pages].map(async ([id, owner]) => {
      await budgetGuard();
      const ws = await deps.workspace.open(`recheck-${slug(id)}-w${wave}`, { fresh: true });
      const ev = await evaluate(id, ws);
      const bad = ev.results.find((g) => g.advisory !== true && g.status !== 'PASS');
      await emit('requests_dependent_evaluated', { unit: id, because: owner, wave, verdict: ev.verdict, firstFail: bad?.gate ?? null });
      if (ev.verdict === 'REJECTED' || ev.verdict === 'NOT_EARNED') await appendDebts(storeDir, [redDebt(id, bad?.gate ?? '?', [`після виконання запитів до ${owner}`, ...(bad?.evidence ?? ['ворота не виконано'])], nowIso())]);
    }));
  }

  /** Стадія REQUESTS: сортування, хвилі виконання запитів власниками, формування списку відхилень для людини. */
  async function requestsStage(): Promise<DriveResultV2 | undefined> {
    const st = (state.v4 ??= {});
    const rs = (st.requests ??= { wave: 0 });
    if (rs.legacyReported !== true) {
      rs.legacyReported = true;
      const legacy = (await readDebts(storeDir)).filter((d) => d.gate === 'REQ' && d.class === 'request').length;
      if (legacy > 0) await emit('requests_legacy_skipped', { count: legacy });
    }
    let reg = await readRegistry(storeDir);
    if (reg.unparsed.length > 0) {
      const who = [...new Set(reg.unparsed.map((u) => u.unit))];
      return await wait(`запити: файли старого вільного формату не розібрано (${reg.unparsed.length} пунктів, одиниці: ${who.join(', ')}); перепишіть їх у форматі «### запит» або приберіть записи з unparsed у store/requests.json`);
    }
    const prep = prepareRegistry(reg, ownedUnits());
    if (reg.requests.length > 0) reg = await updateRegistry(storeDir, () => prep.registry);
    await emit('requests_triaged', { total: reg.requests.length, triaged: prep.triaged, merged: prep.merged, orphans: prep.orphans.length, deviationsProposed: prep.proposed });
    if (prep.orphans.length > 0) return await wait(`запити без власника (orphan, ${prep.orphans.length}): ${describeRequests(prep.orphans)}; виправте шлях у store/requests.json або поставте status rejected`);
    while (rs.wave < MAX_WAVES) {
      const groups = groupByOwner(reg.requests.filter(isWorkableAsk));
      if (groups.size === 0) break;
      const wave = ++rs.wave;
      await emit('requests_wave_start', { wave, groups: Object.fromEntries([...groups].map(([o, g]) => [o, g.map((r) => r.id)])) });
      await tick();
      const touched = new Set<string>();
      let fatal: unknown;
      await Promise.all([...groups].map(async ([ownerId, group]) => {
        const owner = unitOf.get(ownerId);
        if (owner === undefined) { await emit('fulfil_skipped', { owner: ownerId, why: 'одиниці немає в каталозі' }); return; }
        await fulfilGroup(owner, group, wave, touched).catch((e: unknown) => { fatal ??= e; });
      }));
      if (fatal !== undefined) throw fatal;
      await recheckDependents(touched, wave);
      reg = await readRegistry(storeDir);
      await emit('requests_wave_end', { wave, counts: countRequests(reg) });
      await tick();
    }
    const open = reg.requests.filter(isOpenAsk);
    if (open.length > 0) return await halt(`після ${MAX_WAVES} хвиль лишились відкриті ask (${open.length}): ${describeRequests(open)}`);
    if (reg.requests.some((r) => r.kind === 'deviation')) {
      const file = await writeDeviationsReview(runDir, reg, (await deps.approvedDeviations?.()) ?? []);
      await emit('deviations_review', { file, pending: reg.requests.filter((r) => r.kind === 'deviation' && r.status === 'proposed_accept').length });
    }
    return undefined;
  }

  /**
   * Умова RELEASE_REVIEW → EXPORT: рішення людини з approvals.json застосовуються до відхилень; нові або відхилені запити повертають прогін у REQUESTS.
   * 'reopened' = стадію змінено, цикл драйвера починається знову.
   */
  async function requestsReleaseGate(): Promise<DriveResultV2 | 'reopened' | undefined> {
    let reg = await readRegistry(storeDir);
    if (reg.requests.length === 0 && reg.unparsed.length === 0) return undefined;
    const entries = (await deps.approvedDeviations?.()) ?? [];
    const out = applyDeviationDecisions(reg, entries, (id) => { const u = unitOf.get(id); return u === undefined ? [] : ownsOf(u); });
    if (out.accepted.length + out.rejected.length > 0) { reg = await updateRegistry(storeDir, () => out.registry); await emit('deviations_decided', { accepted: out.accepted, rejected: out.rejected }); }
    if (out.invalid.length > 0) {
      await writeDeviationsReview(runDir, reg, entries);
      return await wait(`approvals.json → deviations: недійсні записи: ${out.invalid.map((x) => `${x.id} (${x.why})`).join('; ')}`);
    }
    if (reg.unparsed.length > 0 || reg.requests.some((r) => r.status === 'filed' || r.status === 'orphan' || isWorkableAsk(r))) {
      const st = (state.v4 ??= {});
      st.requests = { wave: 0, legacyReported: true };
      await emit('requests_reopened', { open: reg.requests.filter((r) => r.status === 'filed' || r.status === 'orphan' || isWorkableAsk(r)).map((r) => r.id), unparsed: reg.unparsed.length });
      state.stage = 'REQUESTS'; waitingFor = undefined; await tick();
      return 'reopened';
    }
    const b = blockersOf(reg, entries);
    if (!blockersEmpty(b)) {
      await writeDeviationsReview(runDir, reg, entries);
      return await wait(`релізне ревʼю: ${describeBlockers(b)}; рішення людини: control/deviations-review.md`);
    }
    return undefined;
  }

  const failuresOf = async (m: MatrixResult): Promise<Failure[]> => [...m.failures];

  try {
    if (deps.reapOrphans !== undefined) {
      try { const o = await deps.reapOrphans(); await emit('orphans_reaped', { processes: o.killed, containers: o.containers }); }
      catch (e) { await emit('orphans_reap_failed', { error: (e as Error).message }); }
    }
    if (wallAt !== undefined && input.deadlineMs !== undefined) await emit('integration_reserve', { deadline: new Date(input.deadlineMs).toISOString(), wallAt: new Date(wallAt).toISOString(), reserveMs, wallBeforeMs: input.wallBeforeMs ?? 55 * MIN });
    for (const u of units) {
      const r = rec(u.id);
      if (r.state.status !== 'parked' || !(await deps.workspace.isMerged(u.id))) continue;
      r.state = { status: 'ACCEPTED', rounds: r.state.rounds }; r.merged = true; r.everAccepted = true;
      await emit('merged_externally', { unitId: u.id });
    }
    for (const id of droppedNow) await emit('unit_dropped', { unitId: id, reason: 'немає в каталозі' });
    // Прийнята, але не злита одиниця (драйвер зупинили між вердиктом і злиттям) доводиться до main без повторної оцінки.
    for (const u of units) {
      const r = rec(u.id);
      if (r.state.status !== 'ACCEPTED' || r.merged || u.kind === 'integration') continue;
      if (await deps.workspace.isMerged(u.id)) { r.merged = true; r.everAccepted = true; await emit('merged_externally', { unitId: u.id }); continue; }
      const ws = await deps.workspace.open(u.id); wsOf.set(u.id, ws);
      await emit('resume_merge', { unitId: u.id });
      await finishAccepted(u, r, ws, state.lastSha ?? 'resume');
    }
    await tick();
    for (;;) {
      await budgetGuard().catch((e: unknown) => { if (state.stage === 'DONE' || state.stage === 'STOPPED') return; throw e; });
      // Вердикт INTEGRATION чинний лише для того main, який оцінювали: після нових злиттів ReleasePermit для старого SHA марний.
      if (v4 && (state.stage === 'HOLDOUT' || state.stage === 'RELEASE_REVIEW' || state.stage === 'EXPORT')) {
        const head = await deps.workspace.mainRef(); const st = (state.v4 ??= {});
        if (st.integrationHead !== head) {
          await emit('integration_stale', { evaluated: st.integrationHead ?? null, head });
          st.integrationEvaluated = false; st.fixDone = false; state.stage = 'INTEGRATION'; waitingFor = undefined; await tick(); continue;
        }
      }
      switch (state.stage) {
        case 'PREFLIGHT': {
          const why = await deps.preflight?.();
          if (why !== undefined && why !== null) return await wait(`відмова старту: ${why}`);
          const notCalibrated = await deps.calibrated?.();
          if (notCalibrated !== undefined && notCalibrated !== null) return await wait(`відмова старту: калібрування: ${notCalibrated}`);
          await deps.workspace.init({ tag: 'v1-base', ...(input.workspaceExclude === undefined ? {} : { exclude: input.workspaceExclude }) });
          await setStage({ type: 'advance' }); break;
        }
        case 'FOUNDATION': {
          const f = units.filter((u) => stageOfUnit(u) === 'FOUNDATION');
          await runDag(f);
          const why = stageBlocked(f); if (why !== undefined) return await wait(why);
          await setStage({ type: 'advance' }); break;
        }
        case 'BUILD': {
          if (state.pausedBudget !== undefined) {
            const still = await deps.forecast?.();
            if (still !== undefined && still !== null) return await wait(`PAUSED_BUDGET: ${still}`);
            state.pausedBudget = undefined; await emit('resumed_budget', {});
          }
          const b = units.filter((u) => stageOfUnit(u) === 'BUILD');
          if (v4 && (input.pilot ?? 0) > 0) { const halted = await runPilot(b); if (halted !== undefined) return halted; }
          await runDag(b);
          await parkLeftovers(b);
          if (state.pausedBudget !== undefined) return await wait(`PAUSED_BUDGET: ${state.pausedBudget}`);
          const why = stageBlocked(b); if (why !== undefined) return await wait(why);
          if (wanted !== undefined) return await wait('--units: прогін обмежено вибраними одиницями, стадії після BUILD не виконуються');
          await setStage({ type: 'advance' }); break;
        }
        case 'MATRIX': {
          if (v4) { await emit('matrix_skipped', { why: 'v4: димовий тест і ворота йдуть на INTEGRATION' }); await setStage({ type: 'to_requests' }); break; }
          let m = await deps.matrix(undefined, onProgress);
          for (let n = 1; m.verdict === 'INFRA_ERROR' && n < MAX_INFRA_STREAK; n++) m = await deps.matrix(undefined, onProgress);
          if (m.verdict === 'INFRA_ERROR') throw new StopRun(`фабрика: ${MAX_INFRA_STREAK} збої інфраструктури поспіль у MATRIX`);
          state.lastSha = m.sha;
          await emit('matrix', { verdict: m.verdict, failures: m.failures.length, sha: m.sha });
          if (m.verdict === 'ACCEPTED') { await setStage({ type: 'matrix_green' }); break; }
          state.failures = await failuresOf(m); state.matrixVerdict = m.verdict;
          await setStage({ type: 'advance' }); break;
        }
        case 'CLUSTERS': {
          for (;;) {
            const clusters = clusterFailures(state.failures, (c, g) => deps.ownerOf?.(c, g));
            // Кластер, що знову у збоях, вважається невиправленим; без прогресу за MAX_CLUSTER_ROUNDS кіл він blocked.
            for (const c of clusters) {
              const cr = (state.clusters[c.id] ??= { rounds: 0, status: 'open' });
              if (cr.status === 'fixed') cr.status = 'open';
              if (cr.rounds >= MAX_CLUSTER_ROUNDS) cr.status = 'blocked';
            }
            const todo = clusters.filter((c) => state.clusters[c.id]!.status === 'open').slice(0, MAX_CLUSTERS_PER_ROUND);
            if (todo.length === 0) break;
            await Promise.all(todo.map((c) => fixCluster(c, state.clusters[c.id]!)));
            await tick();
            const m = await deps.matrix(undefined, onProgress);
            if (m.verdict === 'INFRA_ERROR') throw new StopRun('фабрика: збій інфраструктури під час переоцінки кластерів');
            await emit('matrix', { verdict: m.verdict, failures: m.failures.length, sha: m.sha, after: 'clusters' });
            state.lastSha = m.sha;
            state.failures = await failuresOf(m); state.matrixVerdict = m.verdict;
            if (m.verdict === 'ACCEPTED') break;
          }
          if (state.matrixVerdict !== 'ACCEPTED' && state.failures.length === 0) return await wait(`матриця не зелена (${state.matrixVerdict ?? '?'}), але збоїв для кластерів немає: ворота не виконано, потрібна людина`);
          const stuck = Object.entries(state.clusters).filter(([, c]) => c.status === 'blocked').map(([id]) => id);
          if (state.failures.length > 0 && stuck.length > 0 && input.proceedWithBlocked !== true) return await wait(`blocked кластери (${stuck.length}): ${stuck.join(', ')}; потрібне рішення людини`);
          await setStage({ type: 'advance' }); break;
        }
        case 'REQUESTS': {
          const halted = await requestsStage(); if (halted !== undefined) return halted;
          await setStage({ type: 'advance' }); break;
        }
        case 'INTEGRATION': {
          const i = units.filter((u) => stageOfUnit(u) === 'INTEGRATION');
          if (v4) { await integrationV4(); await setStage({ type: 'advance' }); break; }
          await runDag(i);
          const why = stageBlocked(i); if (why !== undefined) return await wait(why);
          await setStage({ type: 'advance' }); break;
        }
        case 'HOLDOUT': {
          await budgetGuard();
          const ws = await deps.workspace.open('holdout', { fresh: true });
          const ev = await evaluate('holdout', ws);
          state.lastSha = ev.sha;
          const bad = ev.results.find((g) => g.advisory !== true && g.status !== 'PASS');
          await emit('holdout_verdict', { verdict: ev.verdict, firstFail: bad?.gate ?? null, sha: ev.sha });
          if (ev.verdict === 'INFRA_ERROR') throw new StopRun(`фабрика: збій інфраструктури на holdout (${bad?.gate ?? '?'})`);
          if (v4 && ev.verdict !== 'ACCEPTED') {
            // Деталі holdout людині й виконавцю не розкриваються: у борг іде лише факт провалу.
            await appendDebts(storeDir, [redDebt('holdout', bad?.gate ?? '?', [`holdout не пройдено: ${ev.verdict}, ворота ${bad?.gate ?? '?'}`], nowIso())]);
          } else if (ev.verdict !== 'ACCEPTED') return await halt(`holdout не пройдено: ${ev.verdict}, ворота ${bad?.gate ?? '?'}; виконавцю відхилення не передається`);
          await setStage({ type: 'advance' }); break;
        }
        case 'RELEASE_REVIEW': {
          const gated = await requestsReleaseGate();
          if (gated === 'reopened') break;
          if (gated !== undefined) return gated;
          const head = state.v4?.integrationHead;
          if (!(await deps.isApproved(state.lastSha))) return await wait(`релізне ревʼю: потрібен ReleasePermit для SHA ${state.lastSha ?? '?'}${v4 ? `, коміт ${head ?? '?'}` : ''} (control/approvals.json: release.sha${v4 ? ', release.gitSha' : ''})`);
          const permitted = v4 ? await deps.approvedGitSha?.() : undefined;
          if (permitted !== undefined && head !== undefined && permitted !== head) return await wait(`релізне ревʼю: дозвіл видано на коміт ${permitted}, а готовий до релізу ${head}; оновіть release.gitSha в control/approvals.json`);
          await setStage({ type: 'advance', humanApproved: true, requestsReady: true }); break;
        }
        case 'EXPORT': {
          const head = state.v4?.integrationHead;
          if (!v4 || deps.exportRelease === undefined || head === undefined) {
            await emit('export_skipped', { why: !v4 ? 'не v4' : deps.exportRelease === undefined ? 'у manifest немає export.dir' : 'немає коміту релізу' });
            await setStage({ type: 'advance' }); break;
          }
          const st = (state.v4 ??= {});
          if (st.exportFailed !== undefined && deps.exportDirFree !== undefined && !(await deps.exportDirFree())) return await wait(st.exportFailed);
          activeSessions++; touch();
          let res: Awaited<ReturnType<NonNullable<DriverV2Deps['exportRelease']>>>;
          try { res = await deps.exportRelease(head); }
          // Відмова ще до запису (зайнята тека, мало місця) приходить винятком: це причина для людини, а не падіння прогону.
          catch (e) { res = { ok: false, dir: '', files: 0, reportPath: '(звіту немає)', failures: [(e as Error).message] }; }
          finally { activeSessions--; touch(); }
          if (!res.ok) {
            st.exportFailed = `експорт не пройшов: ${res.failures.slice(0, 3).join('; ')}; звіт: ${res.reportPath}`;
            await emit('export_failed', { dir: res.dir, sha: head, failures: res.failures.slice(0, 20), reportPath: res.reportPath });
            return await wait(st.exportFailed);
          }
          st.exportFailed = undefined;
          await emit('exported', { dir: res.dir, sha: head, files: res.files, reportPath: res.reportPath });
          await setStage({ type: 'advance' }); break;
        }
        case 'DONE': case 'STOPPED':
          await tick();
          return { stage: state.stage, state: progressStateOf(state.stage), ...(waitingFor ? { waitingFor } : {}) };
      }
    }
  } catch (e) {
    if (e instanceof StopRun) return await halt(e.message);
    throw e;
  } finally {
    clearInterval(pulse);
  }
}
