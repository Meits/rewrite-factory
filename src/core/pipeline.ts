import { classifyThrown } from './failure-class.ts';
import { parseGateResult } from './gate-result.ts';
import { ADVISORY_AFTER_HARD_PASS } from './gate-tiers.ts';
import { decide } from './verdict.ts';
import type { GateResult, Verdict } from './verdict.ts';

export interface Gate<Ctx> {
  readonly id: string;
  /** Повертає «сирий» результат; пайплайн сам перевіряє схему. */
  run(ctx: Ctx, sha: string): Promise<unknown>;
}

export interface PipelineOutcome {
  readonly verdict: Verdict;
  readonly results: readonly GateResult[];
  /** Тривалість виконаних воріт у мс; для NEVER_RAN без запуску запису немає. */
  readonly timingsMs?: Readonly<Record<string, number>>;
}

/** Ознака реальної роботи: за нею наглядач відрізняє «довго» від «завис». */
export type PipelineProgress =
  | { readonly type: 'gate_start'; readonly gate: string }
  | { readonly type: 'gate_end'; readonly gate: string; readonly status: string }
  | { readonly type: 'key'; readonly gate: string; readonly key: string };

export interface PipelineOptions {
  /** Стеля на всю оцінку. Після неї поточні ворота = ERROR infra, решта NEVER_RAN. */
  readonly deadlineMs?: number;
  readonly onProgress?: (e: PipelineProgress) => void;
  /** Викликається один раз при дедлайні, до повернення результату: тут вбивається дерево процесів. */
  readonly onDeadline?: () => Promise<void>;
  /** Виняток воріт, який таблиця збоїв знає, стає ERROR; без прапорця діє поведінка v1 (будь-який виняток = NEVER_RAN). */
  readonly classify?: boolean;
  /** Дорадчі ворота: проганяються після `expected`, у результатах мають `advisory: true`, у вердикті не беруть участі. */
  readonly advisory?: readonly string[];
}

const DEADLINE = Symbol('deadline');

/**
 * Ворота за вартістю (3.2): перша відмова зупиняє, решта = NEVER_RAN, ніколи не PASS.
 * Невалідна схема або виняток воріт = NEVER_RAN (доказу немає), не FAIL і не PASS.
 * `expected` = воріти профілю; відсутній у `gates` ворота = NEVER_RAN → NOT_EARNED.
 */
export async function runPipeline<Ctx>(
  expected: readonly string[],
  gates: readonly Gate<Ctx>[],
  ctx: Ctx,
  sha: string,
  opts: PipelineOptions = {},
): Promise<PipelineOutcome> {
  const results: GateResult[] = [];
  const timingsMs: Record<string, number> = {};
  const startedAt = Date.now();
  const emit = (e: PipelineProgress): void => { try { opts.onProgress?.(e); } catch { /* пульс не має ламати оцінку */ } };
  /** Виконує одні ворота; повертає результат, не зупиняючи решту: рішення «зупинитись» належить викликачу. */
  const runOne = async (id: string, gate: Gate<Ctx>): Promise<GateResult> => {
    const started = Date.now();
    emit({ type: 'gate_start', gate: id });
    let timer: NodeJS.Timeout | undefined;
    const done = (r: GateResult): GateResult => { emit({ type: 'gate_end', gate: id, status: r.status }); return r; };
    try {
      const running = gate.run(ctx, sha);
      let raw: unknown;
      if (opts.deadlineMs === undefined) raw = await running;
      else {
        running.catch(() => undefined); // після дедлайну результат нікому не потрібен, відхилення не повинно стати unhandled
        const left = Math.max(0, opts.deadlineMs - (started - startedAt));
        const expiry = new Promise<typeof DEADLINE>((res) => { timer = setTimeout(() => res(DEADLINE), left); });
        const r = await Promise.race([running, expiry]);
        if (r === DEADLINE) {
          timingsMs[id] = Date.now() - started;
          try { await opts.onDeadline?.(); } catch { /* дерево могло зникнути саме */ }
          return done({ gate: id, status: 'ERROR', cause: 'infra', sha, evidence: [`дедлайн оцінки ${opts.deadlineMs} мс вичерпано на воротах ${id}: процеси зупинено`] });
        }
        raw = r;
      }
      const parsed = parseGateResult(raw, id, sha);
      timingsMs[id] = Date.now() - started;
      return done(parsed.ok ? parsed.value : { gate: id, status: 'NEVER_RAN', sha, evidence: [`невалідний звіт: ${parsed.reason}`] });
    } catch (e) {
      timingsMs[id] = Date.now() - started;
      const c = opts.classify === true || (e as { name?: string }).name === 'InfraError' ? classifyThrown(e) : undefined;
      return done(c === undefined
        ? { gate: id, status: 'NEVER_RAN', sha, evidence: [`виняток: ${(e as Error).message}`] }
        : { gate: id, status: 'ERROR', cause: c.cause, sha, evidence: [`${c.signal}: ${(e as Error).message}`] });
    } finally { if (timer !== undefined) clearTimeout(timer); }
  };
  let stopped = false;
  for (const id of expected) {
    const gate = gates.find((g) => g.id === id);
    if (stopped || gate === undefined) {
      results.push({ gate: id, status: 'NEVER_RAN', sha, evidence: [stopped ? 'не виконано: попередні ворота зупинили' : 'ворота відсутні'] });
      continue;
    }
    const r = await runOne(id, gate);
    results.push(r);
    if (r.status !== 'PASS') stopped = true;
  }
  // Дорадчі ворота йдуть після hard і вердикт не міняють. Зламана збірка чи збій фабрики робить їх безглуздими, тож тоді їх немає.
  const hardPassed = results.every((r) => r.status === 'PASS');
  const hardBroken = results.some((r) => r.status === 'ERROR' || ((r.gate === 'G0' || r.gate === 'G1') && r.status !== 'PASS'));
  if (!hardBroken) {
    for (const id of opts.advisory ?? []) {
      const gate = gates.find((g) => g.id === id);
      if (gate === undefined || (ADVISORY_AFTER_HARD_PASS.has(id) && !hardPassed)) continue;
      const r = await runOne(id, gate);
      results.push({ ...r, advisory: true });
      if (r.status === 'ERROR' && r.cause === 'infra') break; // дедлайн або збій: далі нічого не запускати
    }
  }
  const hard = results.filter((r) => r.advisory !== true);
  return { verdict: decide(expected, hard, sha), results, timingsMs };
}
