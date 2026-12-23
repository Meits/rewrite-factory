import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ChainedLog } from '../adapters/chain-log.ts';
import { checkBudget, newBudgetState, recordAttempt, stopBudget, type BudgetState } from '../core/budget.ts';
import { DEFAULT_MODEL_POLICY, modelFor, type ModelPolicy } from '../core/escalation.ts';
import type { RunManifest } from '../core/manifest.ts';
import { transitionRun, type RunState } from '../core/run-machine.ts';
import type { RunProgress, SliceProgress } from '../core/run-progress.ts';
import { MAX_ROUNDS, newSlice, transitionSlice, type SliceState } from '../core/slice-machine.ts';
import type { GateResult, Verdict } from '../core/verdict.ts';
import type { AgentResult, CodeAgent } from '../ports/code-agent.ts';
import type { EventLog } from '../ports/event-log.ts';
import type { Evaluation } from './evaluate.ts';
import { readProgress, writeProgress } from './progress.ts';

export interface DriverSlice {
  readonly id: string;
  readonly title: string;
  readonly routes: readonly string[];
  readonly spec: string;
  /** Без поля залежності невідомі: зріз виконується сам, без сусідів. З полем (навіть порожнім) може йти паралельно. */
  readonly dependsOn?: readonly string[];
}

/** Форма збігається з SliceTask з prompts.ts; звʼязок робить composition-root. */
export interface DriverTask { readonly sliceId: string; readonly title: string; readonly routes: readonly string[]; readonly spec: string; readonly feedback?: string }
export type PromptBuilder = (task: DriverTask) => Promise<string>;

export type AgentOutcome = 'ok' | 'rate-limit' | 'timeout';
export type AgentClassifier = (r: AgentResult) => Promise<AgentOutcome>;

const RATE_LIMIT = /rate.?limit|usage limit|limit reached|too many requests|overloaded|\b429\b|\b529\b/i;

/** Таймаут і ліміт підписки не є вадою зрізу: раунд не витрачається. */
export const defaultClassifier: AgentClassifier = async (r) => {
  if (r.timedOut) return 'timeout';
  if (r.exitCode === 0) return 'ok';
  const tail = (await readFile(r.transcriptPath, 'utf8').catch(() => '')).slice(-20_000);
  return RATE_LIMIT.test(tail) ? 'rate-limit' : 'ok';
};

export type HumanState = 'CATALOG_REVIEW' | 'RELEASE_REVIEW';

export interface DriverDeps {
  agentFor(model: string): CodeAgent;
  evaluate(candidateDir: string, sliceId: string): Promise<Evaluation>;
  promptFor: PromptBuilder;
  /** Перед першим раундом слайса: знімок цілі, щоб рев'ю оцінювало лише зміни цього слайса. */
  beforeSlice?(sliceId: string): Promise<void>;
  /** Підтвердження людини; для релізу sha = кандидат, який людина бачила. */
  isApproved(state: HumanState, sha: string | undefined): Promise<boolean>;
  classifyAgent?: AgentClassifier;
  stopRequested?: () => Promise<boolean>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: EventLog;
}

export interface DriverInput {
  readonly runDir: string;
  readonly manifest: RunManifest;
  readonly slices: readonly DriverSlice[];
  readonly policy?: ModelPolicy;
  readonly concurrency?: number;
  readonly agentTimeoutMs?: number;
  readonly transientPauseMs?: number;
  readonly maxTransientRetries?: number;
  readonly heartbeatMs?: number;
  /** Зрізи, що змінилися ззовні: їхні залежні стають STALE. */
  readonly changed?: readonly string[];
  /** Зрізи blocked не зупиняють перехід до INTEGRATION (за замовчуванням зупиняють: потрібна людина). */
  readonly proceedWithBlocked?: boolean;
  /** Перед першим раундом слайса спершу гейти: якщо вже прийнято, виконавця не кличемо. */
  readonly preCheck?: boolean;
}

export interface DriveResult { readonly state: RunState; readonly waitingFor?: string }

interface RoundRecord { readonly round: number; readonly model: string; readonly verdict: Verdict; readonly firstFail: string | null; readonly ts: string }
interface SliceRecord { state: SliceState; model?: string; feedback?: string; lastGate?: string; everAccepted: boolean; history: RoundRecord[] }
interface DriverState { slices: Record<string, SliceRecord>; lastSha?: string }

const SCAFFOLD_ID = 'scaffold';
const INTEGRATION_ID = 'integration';
const HOLDOUT_ID = 'holdout';
const STATE_FILE = 'driver-state.json';
const FEEDBACK_LINES = 40;
const FEEDBACK_CHARS = 4000;
const MAX_CONCURRENCY = 4;

class StopRun extends Error {}

class Serial {
  #tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.#tail.then(() => fn());
    this.#tail = p.catch(() => undefined);
    return p;
  }
}

/** Докази першого невдалого воріт; рядки вже редаговані воротами, тут нічого не додається. */
const ADVISORY_LINES = 20;
export function feedbackFrom(results: readonly GateResult[]): string | undefined {
  const bad = results.find((r) => r.advisory !== true && r.status !== 'PASS');
  if (bad === undefined) return undefined;
  const text = `ворота ${bad.gate} (${bad.status}):\n${bad.evidence.slice(0, FEEDBACK_LINES).join('\n')}`;
  const advisory = results.filter((r) => r.advisory === true && r.status !== 'PASS').flatMap((r) => [`${r.gate} (${r.status})`, ...r.evidence.slice(0, 3)]).slice(0, ADVISORY_LINES);
  const full = advisory.length === 0 ? text : `${text}\n\nдорадчі ворота (не блокують, але виправ, якщо можна):\n${advisory.join('\n')}`;
  return full.length > FEEDBACK_CHARS ? full.slice(0, FEEDBACK_CHARS) : full;
}

/** Файл `control/approvals.json`: `{ "catalogReview": {...}, "release": { "sha": "..." } }`. Пише людина, виконавець до Control не має доступу. */
export function fileApprovals(runDir: string): DriverDeps['isApproved'] {
  return async (state, sha) => {
    const a = JSON.parse(await readFile(join(runDir, 'control', 'approvals.json'), 'utf8').catch(() => '{}')) as
      { catalogReview?: unknown; release?: { sha?: string } };
    if (state === 'CATALOG_REVIEW') return a.catalogReview !== undefined && a.catalogReview !== null;
    return sha !== undefined && a.release?.sha === sha;
  };
}

export async function driveRun(input: DriverInput, deps: DriverDeps): Promise<DriveResult> {
  const { runDir, manifest } = input;
  const storeDir = join(runDir, 'store');
  const candidateDir = join(runDir, 'target');
  const policy = input.policy ?? DEFAULT_MODEL_POLICY;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const classify = deps.classifyAgent ?? defaultClassifier;
  const concurrency = Math.max(1, Math.min(MAX_CONCURRENCY, input.concurrency ?? 1));
  const agentTimeoutMs = input.agentTimeoutMs ?? 30 * 60_000;
  const pauseMs = input.transientPauseMs ?? 60_000;
  const maxTransient = input.maxTransientRetries ?? 8;
  const log = deps.log ?? new ChainedLog(join(storeDir, 'events.jsonl'));

  // evaluate і журнал ділять один ланцюжок хешів і замок Store: лише по черзі
  const io = new Serial();
  const files = new Serial();
  const emit = (type: string, data: Record<string, unknown>) => io.run(() => log.append({ runId: manifest.id, type, data }));

  const prev = await readProgress(storeDir);
  const state: DriverState = await readFile(join(storeDir, STATE_FILE), 'utf8').then((t) => JSON.parse(t) as DriverState, () => ({ slices: {} }));
  let runState: RunState = prev?.state ?? 'INIT';
  const startedAt = prev?.startedAt ?? new Date(now()).toISOString();
  let bstate: BudgetState = { ...newBudgetState(now() - (prev?.budget.usedMs ?? 0)), attempts: prev?.budget.usedAttempts ?? 0 };
  const keptRows = (prev?.slices ?? []).filter((s) => s.id.startsWith('capture:'));

  const catalogIds = new Set(input.slices.map((s) => s.id));
  const pseudo: DriverSlice[] = [
    { id: SCAFFOLD_ID, title: 'Каркас і горизонтальні шари', routes: [], spec: 'Каркас цілі: структура проєкту, авторизація, токени дизайну, спільні компоненти, схема БД.', dependsOn: [] },
    { id: INTEGRATION_ID, title: 'Інтеграція', routes: [], spec: 'Звести зрізи в цілісний застосунок: виправити стики між зрізами, не змінюючи їхню поведінку.', dependsOn: [] },
  ];
  const sliceOf = new Map<string, DriverSlice>([...pseudo, ...input.slices].map((s) => [s.id, s]));
  const depsOf = (s: DriverSlice): readonly string[] => (catalogIds.has(s.id) ? [SCAFFOLD_ID, ...(s.dependsOn ?? [])] : (s.dependsOn ?? []));
  const rec = (id: string): SliceRecord => (state.slices[id] ??= { state: newSlice(), everAccepted: false, history: [] });
  for (const id of sliceOf.keys()) rec(id);

  const rows = (): SliceProgress[] => [
    ...keptRows,
    ...[...sliceOf.keys()].filter((id) => id !== HOLDOUT_ID).map((id) => {
      const r = rec(id);
      return { id, status: r.state.status, rounds: r.state.rounds, ...(r.model ? { model: r.model } : {}), ...(r.lastGate ? { lastGate: r.lastGate } : {}) };
    }),
  ];

  let waitingFor: string | undefined = runState === 'STOPPED' ? prev?.waitingFor : undefined;
  const tick = () => files.run(async () => {
    const used = now() - bstate.startedAt;
    await writeProgress(storeDir, {
      runId: manifest.id, state: runState, startedAt, updatedAt: new Date(now()).toISOString(), ...(waitingFor ? { waitingFor } : {}),
      budget: { maxMs: manifest.budget.maxMs, usedMs: used, maxAttempts: manifest.budget.maxAttempts, usedAttempts: bstate.attempts }, slices: rows(),
    } satisfies RunProgress);
    const p = join(storeDir, STATE_FILE);
    await writeFile(p + '.tmp', JSON.stringify(state, null, 2));
    await rename(p + '.tmp', p);
  });

  const pulse = setInterval(() => { void tick().catch(() => undefined); }, input.heartbeatMs ?? 20_000);
  pulse.unref();

  const advance = async (approved?: boolean): Promise<void> => {
    const from = runState;
    runState = transitionRun(runState, approved === undefined ? { type: 'advance' } : { type: 'advance', humanApproved: approved });
    waitingFor = undefined;
    await emit('run_state', { from, to: runState });
    await tick();
  };
  const wait = async (reason: string): Promise<DriveResult> => { waitingFor = reason; await tick(); return { state: runState, waitingFor: reason }; };
  const halt = async (reason: string): Promise<DriveResult> => {
    if (runState !== 'DONE' && runState !== 'STOPPED') runState = transitionRun(runState, { type: 'stop' });
    waitingFor = reason;
    await emit('run_stopped', { why: reason });
    await tick();
    return { state: runState, waitingFor: reason };
  };

  const invalidateDependents = async (changedId: string): Promise<void> => {
    const queue = [changedId]; const seen = new Set<string>();
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const s of sliceOf.values()) {
        if (seen.has(s.id) || !depsOf(s).includes(cur)) continue;
        seen.add(s.id);
        const r = rec(s.id);
        if (r.state.status === 'ACCEPTED') {
          r.state = transitionSlice(r.state, { type: 'invalidate' });
          await emit('slice_invalidated', { sliceId: s.id, because: cur });
        }
        queue.push(s.id);
      }
    }
  };

  const budgetGuard = async (): Promise<void> => {
    if (bstate.stopped === false && deps.stopRequested !== undefined && (await deps.stopRequested())) bstate = stopBudget(bstate);
    const c = checkBudget(manifest.budget, bstate, now());
    if (!c.ok) throw new StopRun(c.reason === 'stopped' ? 'зупинено за запитом' : `бюджет вичерпано: ${c.reason === 'attempts' ? 'спроби' : 'час'}`);
  };

  const evaluateSerial = (id: string): Promise<Evaluation> => io.run(() => deps.evaluate(candidateDir, id));

  async function work(s: DriverSlice): Promise<void> {
    const r = rec(s.id);
    // Незавершений раунд з минулого запуску: gating без вердикту повторюється з початку гейтингу
    if (r.state.status === 'gating') r.state = { status: 'candidate', rounds: r.state.rounds - 1 };
    for (;;) {
      const st = r.state;
      if (st.status === 'ACCEPTED' || st.status === 'blocked') return;
      if (st.status === 'todo' || st.status === 'STALE') { r.state = transitionSlice(st, { type: 'start' }); continue; }
      if (st.status === 'REJECTED' || st.status === 'NOT_EARNED') { r.state = transitionSlice(st, { type: 'retry' }); continue; }
      if (st.status === 'in-progress') {
        const round = st.rounds + 1;
        const model = modelFor(policy, 'executor', st.rounds);
        r.model = model;
        if (st.rounds === 0) {
          await deps.beforeSlice?.(s.id);
          if (input.preCheck === true && s.id !== SCAFFOLD_ID && s.id !== INTEGRATION_ID) {
            await tick();
            const pre = await evaluateSerial(s.id);
            if (pre.verdict === 'ACCEPTED') {
              r.state = transitionSlice(r.state, { type: 'submit' });
              r.state = transitionSlice(r.state, { type: 'gate_start' });
              r.state = transitionSlice(r.state, { type: 'verdict', verdict: pre.verdict });
              r.lastGate = 'усі PASS';
              r.history.push({ round: r.state.rounds, model: 'pre-check', verdict: pre.verdict, firstFail: null, ts: new Date(now()).toISOString() });
              r.feedback = undefined; r.everAccepted = true;
              await emit('slice_verdict', { sliceId: s.id, round: r.state.rounds, model: 'pre-check', verdict: pre.verdict, firstFail: null, status: r.state.status, sha: pre.sha });
              await tick();
              continue;
            }
            r.feedback = feedbackFrom(pre.results);
          }
        }
        await emit('slice_round', { sliceId: s.id, round, model });
        await tick();
        for (let transient = 0; ; transient++) {
          await budgetGuard();
          const prompt = await deps.promptFor({ sliceId: s.id, title: s.title, routes: s.routes, spec: s.spec, ...(r.feedback ? { feedback: r.feedback } : {}) });
          const res = await deps.agentFor(model).run({ prompt, cwd: candidateDir, timeoutMs: agentTimeoutMs });
          const outcome = await classify(res);
          if (outcome === 'ok') { bstate = recordAttempt(bstate); break; }
          await emit('agent_transient', { sliceId: s.id, round, model, outcome, retry: transient + 1 });
          if (transient + 1 > maxTransient) throw new StopRun(`агент недоступний (${outcome}) ${maxTransient} разів поспіль на зрізі ${s.id}`);
          await sleep(Math.min(10 * 60_000, pauseMs * (transient + 1)));
        }
        r.state = transitionSlice(r.state, { type: 'submit' });
        await tick();
        continue;
      }
      if (st.status === 'candidate') {
        r.state = transitionSlice(st, { type: 'gate_start' });
        const round = r.state.rounds; const model = r.model ?? modelFor(policy, 'executor', round - 1);
        await tick();
        const ev = await evaluateSerial(s.id);
        r.state = transitionSlice(r.state, { type: 'verdict', verdict: ev.verdict });
        const bad = ev.results.find((g) => g.status !== 'PASS');
        r.lastGate = bad ? `${bad.gate} ${bad.status}` : 'усі PASS';
        r.history.push({ round, model, verdict: ev.verdict, firstFail: bad?.gate ?? null, ts: new Date(now()).toISOString() });
        r.feedback = ev.verdict === 'ACCEPTED' ? undefined : feedbackFrom(ev.results);
        if (s.id === INTEGRATION_ID) state.lastSha = ev.sha;
        await emit('slice_verdict', { sliceId: s.id, round, model, verdict: ev.verdict, firstFail: bad?.gate ?? null, status: r.state.status, sha: ev.sha });
        if (ev.verdict === 'ACCEPTED') {
          if (r.everAccepted) await invalidateDependents(s.id);
          r.everAccepted = true;
        }
        await tick();
        continue;
      }
      throw new Error(`зріз ${s.id}: неочікуваний стан ${st.status}`);
    }
  }

  const needsWork = (id: string) => { const t = rec(id).state.status; return t !== 'ACCEPTED' && t !== 'blocked'; };
  const depsOk = (s: DriverSlice) => depsOf(s).every((d) => rec(d).state.status === 'ACCEPTED');

  async function runBatch(tasks: readonly DriverSlice[]): Promise<void> {
    const running = new Map<string, Promise<void>>();
    let fatal: unknown;
    while (fatal === undefined) {
      for (const t of tasks.filter((x) => !running.has(x.id) && needsWork(x.id) && depsOk(x))) {
        if (running.size >= concurrency) break;
        const soloRunning = [...running.keys()].some((id) => sliceOf.get(id)!.dependsOn === undefined);
        if (soloRunning || (t.dependsOn === undefined && running.size > 0)) break;
        const p: Promise<void> = work(t).catch((e: unknown) => { fatal ??= e; }).finally(() => { running.delete(t.id); });
        running.set(t.id, p);
      }
      if (running.size === 0) break;
      await Promise.race(running.values());
    }
    await Promise.all(running.values());
    if (fatal !== undefined) throw fatal;
  }

  const stageBlocked = (ids: readonly string[]): string | undefined => {
    const blocked = ids.filter((id) => rec(id).state.status === 'blocked');
    const waiting = ids.filter((id) => needsWork(id));
    if (blocked.length > 0 && input.proceedWithBlocked !== true) return `blocked зрізи (${blocked.length}): ${blocked.join(', ')}; потрібне рішення людини`;
    if (waiting.length > 0 && blocked.length === 0) return `зрізи не виконано через залежності: ${waiting.join(', ')}`;
    return undefined;
  };

  try {
    for (const id of input.changed ?? []) await invalidateDependents(id);
    await tick();
    for (;;) {
      switch (runState) {
        case 'INIT': case 'CAPTURING':
          return await wait('знімок еталона ще не завершено (команда capture)');
        case 'CATALOG_REVIEW':
          if (!(await deps.isApproved('CATALOG_REVIEW', undefined))) return await wait('ревʼю каталогу: потрібне підтвердження людини (control/approvals.json: catalogReview)');
          await advance(true); break;
        case 'SPEC_FROZEN': await advance(); break;
        case 'SCAFFOLD': {
          await runBatch([sliceOf.get(SCAFFOLD_ID)!]);
          const why = stageBlocked([SCAFFOLD_ID]);
          if (why !== undefined) return await wait(why);
          await advance(); break;
        }
        case 'SLICES': {
          await runBatch(input.slices);
          const why = stageBlocked(input.slices.map((s) => s.id));
          if (why !== undefined) return await wait(why);
          await advance(); break;
        }
        case 'INTEGRATION': {
          await runBatch([sliceOf.get(INTEGRATION_ID)!]);
          const why = stageBlocked([INTEGRATION_ID]);
          if (why !== undefined) return await wait(why);
          await advance(); break;
        }
        case 'HOLDOUT': {
          await budgetGuard();
          const ev = await evaluateSerial(HOLDOUT_ID);
          state.lastSha = ev.sha;
          const bad = ev.results.find((g) => g.status !== 'PASS');
          await emit('holdout_verdict', { verdict: ev.verdict, firstFail: bad?.gate ?? null, sha: ev.sha });
          if (ev.verdict !== 'ACCEPTED') return await halt(`holdout не пройдено: ${ev.verdict}, ворота ${bad?.gate ?? '?'}; виконавцю відхилення не передається`);
          await advance(); break;
        }
        case 'RELEASE_REVIEW':
          if (!(await deps.isApproved('RELEASE_REVIEW', state.lastSha))) return await wait(`релізне ревʼю: потрібен ReleasePermit для SHA ${state.lastSha ?? '?'} (control/approvals.json: release.sha)`);
          await advance(true); break;
        case 'DONE': case 'STOPPED':
          await tick();
          return { state: runState, ...(waitingFor ? { waitingFor } : {}) };
      }
    }
  } catch (e) {
    if (e instanceof StopRun) return await halt(e.message);
    throw e;
  } finally {
    clearInterval(pulse);
  }
}
