import { dagWidth } from './run-machine-v2.ts';
import type { CatalogV2, Unit } from './units.ts';

export type CostKind = Unit['kind'];
const MIN = 60_000;

/** Апріорні значення з facts.md, коли спостережень менше порога. e, g у мс на раунд; r = раунди до вердикту. */
export const PRIORS: Readonly<Record<CostKind, { readonly e: number; readonly g: number; readonly r50: number; readonly r90: number }>> = {
  foundation: { e: 0, g: 1.5 * MIN, r50: 1, r90: 1 },
  context: { e: 29.5 * MIN, g: 3 * MIN, r50: 2, r90: 3 },
  'shared-ui': { e: 3.8 * MIN, g: 1.5 * MIN, r50: 2, r90: 3 },
  route: { e: 3.8 * MIN, g: 1.5 * MIN, r50: 2, r90: 3 },
  integration: { e: 3.8 * MIN, g: 3 * MIN, r50: 2, r90: 3 },
};
/** Фіксовані стадії (гіпотеза з плану §8), мс. */
export const FIXED_MS = { foundation: 30 * MIN, matrix: 15 * MIN, clusters: 45 * MIN, integration: 30 * MIN, holdout: 30 * MIN } as const;
export const MIN_OBSERVATIONS = 5;

/** Спостереження одного раунду одиниці з events.jsonl. */
export interface RoundObs { readonly unitId: string; readonly eMs: number; readonly gMs: number }
/** Скільки раундів знадобилось одиниці до вердикту (blocked = 3). */
export interface UnitRounds { readonly unitId: string; readonly rounds: number }
export interface History { readonly rounds: readonly RoundObs[]; readonly units: readonly UnitRounds[] }

export interface Pools { readonly agents: number; readonly evals: number }

export interface CostRow {
  readonly kind: CostKind; readonly n: number; readonly eMs: number; readonly gMs: number; readonly r50: number; readonly r90: number;
  readonly source: 'history' | 'mixed' | 'prior'; readonly t50: number; readonly t90: number;
}
export interface CostProjection { readonly p50: number; readonly p90: number; readonly rows: readonly CostRow[] }

/** Вид одиниці з id: v1-зрізи мають вигляд `роль.маршрут`, v2 — `route:…`, `context:…`. */
export function kindOfId(id: string): CostKind {
  if (id.startsWith('route:')) return 'route';
  // v1-каркас не є контекстом: його час лишається апріором контексту (29,5 хв), а не історією.
  if (id.startsWith('context:')) return 'context';
  if (id === 'scaffold') return 'foundation';
  if (id === 'shared-ui' || id.startsWith('ui:')) return 'shared-ui';
  if (id === 'integration') return 'integration';
  if (id === 'foundation') return 'foundation';
  return id.includes('.') ? 'route' : 'context';
}

const percentile = (xs: readonly number[], q: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
};
const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * `T = T_foundation + Σ_k max(N_k·c_k / min(P_agents, ширина_k), N_k·r_k·g_k / P_evals) + T_matrix + T_clusters + T_integration + T_holdout`,
 * `c_k = r_k·(e_k + g_k)`. p50 бере r50, p90 бере r90. Інтеграція, foundation, матриця й кластери — фіксовані.
 */
export function projectCost(history: History, catalog: CatalogV2, pools: Pools): CostProjection {
  const rows: CostRow[] = [];
  let p50 = FIXED_MS.foundation + FIXED_MS.matrix + FIXED_MS.clusters + FIXED_MS.integration + FIXED_MS.holdout;
  let p90 = p50;
  for (const kind of ['context', 'shared-ui', 'route'] as const) {
    const units = catalog.units.filter((u) => u.kind === kind);
    if (units.length === 0) continue;
    const obs = history.rounds.filter((o) => kindOfId(o.unitId) === kind);
    const rs = history.units.filter((u) => kindOfId(u.unitId) === kind).map((u) => u.rounds);
    const enough = obs.length >= MIN_OBSERVATIONS;
    const pr = PRIORS[kind];
    const e = enough ? mean(obs.map((o) => o.eMs)) : pr.e; const g = enough ? mean(obs.map((o) => o.gMs)) : pr.g;
    const r50 = rs.length >= MIN_OBSERVATIONS ? percentile(rs, 0.5) : pr.r50; const r90 = rs.length >= MIN_OBSERVATIONS ? percentile(rs, 0.9) : pr.r90;
    const width = Math.max(1, Math.min(pools.agents, dagWidth(units)));
    const t = (r: number): number => Math.max((units.length * r * (e + g)) / width, (units.length * r * g) / pools.evals);
    const row: CostRow = { kind, n: units.length, eMs: e, gMs: g, r50, r90, source: enough ? (rs.length >= MIN_OBSERVATIONS ? 'history' : 'mixed') : 'prior', t50: t(r50), t90: t(r90) };
    rows.push(row); p50 += row.t50; p90 += row.t90;
  }
  return { p50, p90, rows };
}

export interface BudgetOverride { readonly maxMs: number; readonly by: string; readonly at: string }
export type CostVerdict = { readonly verdict: 'START'; readonly reason: string } | { readonly verdict: 'REFUSE'; readonly reason: string };

/** Старт дозволено, якщо p90 вміщується в залишок або людина явно підняла стелю (`budgetOverride`). */
export function costVerdict(p: CostProjection, remainingMs: number, override?: BudgetOverride): CostVerdict {
  const limit = override !== undefined ? Math.max(remainingMs, override.maxMs) : remainingMs;
  const h = (ms: number): string => (ms / 3_600_000).toFixed(1);
  if (p.p90 <= limit) return { verdict: 'START', reason: `p90 ${h(p.p90)} год ≤ ${override === undefined ? 'залишок' : 'стеля'} ${h(limit)} год` };
  if (override !== undefined && p.p50 <= limit) return { verdict: 'START', reason: `p50 ${h(p.p50)} год ≤ стеля ${h(limit)} год; p90 ${h(p.p90)} год вище стелі: людина прийняла ризик, драйвер зупиниться на PAUSED_BUDGET` };
  return { verdict: 'REFUSE', reason: `p90 ${h(p.p90)} год > залишок ${h(remainingMs)} год; потрібен budgetOverride {maxMs, by, at} в approvals.json` };
}

/** Спостереження з рядків events.jsonl (поля ts, type, data). Раунд = slice_round → slice_verdict; g = сума durationMs воріт між ними. */
export function historyFromEvents(events: readonly { readonly ts: string; readonly type: string; readonly runId?: string; readonly data?: Record<string, unknown> }[]): History {
  const rounds: RoundObs[] = []; const verdictsOf = new Map<string, number>(); const done = new Map<string, number>();
  const open = new Map<string, { t0: number; g: number }>();
  for (const ev of events) {
    const t = Date.parse(ev.ts); const d = ev.data ?? {};
    if (ev.type === 'slice_round' && typeof d.sliceId === 'string') open.set(d.sliceId, { t0: t, g: 0 });
    else if (ev.type === 'gate' && typeof d.durationMs === 'number') { for (const [id, o] of open) if (ev.runId?.endsWith(`-${id}`) === true) o.g += d.durationMs; }
    else if (ev.type === 'slice_verdict' && typeof d.sliceId === 'string') {
      const o = open.get(d.sliceId); open.delete(d.sliceId);
      if (o !== undefined && d.model !== 'pre-check') rounds.push({ unitId: d.sliceId, gMs: Math.min(o.g, t - o.t0), eMs: Math.max(0, t - o.t0 - o.g) });
      verdictsOf.set(d.sliceId, (verdictsOf.get(d.sliceId) ?? 0) + 1);
      if (d.status === 'ACCEPTED' || d.status === 'blocked') done.set(d.sliceId, d.status === 'blocked' ? 3 : (verdictsOf.get(d.sliceId) ?? 1));
    }
  }
  return { rounds, units: [...done].map(([unitId, r]) => ({ unitId, rounds: r })) };
}
