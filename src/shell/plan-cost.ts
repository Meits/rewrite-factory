import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunManifest } from '../core/manifest.ts';
import { costVerdict, historyFromEvents, projectCost, type BudgetOverride, type CostProjection, type CostVerdict } from '../core/throughput.ts';
import type { CatalogV2 } from '../core/units.ts';
import { readProgress } from './progress.ts';

export interface PlanCost { readonly projection: CostProjection; readonly verdict: CostVerdict; readonly remainingMs: number; readonly lines: string[] }

const h = (ms: number): string => (ms / 3_600_000).toFixed(2);

/**
 * Прогноз за історією events.jsonl (кеш епох не змішується: бюджет v2 рахується з нуля, якщо run-progress уже v2).
 * `usedMs` береться з run-progress; без нього весь бюджет.
 */
export async function planCost(runDir: string, manifest: RunManifest, catalog: CatalogV2): Promise<PlanCost> {
  const storeDir = join(runDir, 'store');
  const events = (await readFile(join(storeDir, 'events.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean)
    .map((l) => JSON.parse(l) as { ts: string; type: string; runId?: string; data?: Record<string, unknown> });
  const progress = await readProgress(storeDir);
  const approvals = JSON.parse(await readFile(join(runDir, 'control', 'approvals.json'), 'utf8').catch(() => '{}')) as { budgetOverride?: BudgetOverride };
  const remainingMs = Math.max(0, manifest.budget.maxMs - (progress?.budget.usedMs ?? 0));
  const pools = manifest.concurrency ?? { agents: 4, evals: 2 };
  const projection = projectCost(historyFromEvents(events), catalog, pools);
  const verdict = costVerdict(projection, remainingMs, approvals.budgetOverride);
  const lines = [
    `пули: агенти ${pools.agents}, оцінки ${pools.evals}; залишок бюджету ${h(remainingMs)} год`,
    'вид          N   e,хв   g,хв  r50 r90  T50,год T90,год  джерело',
    ...projection.rows.map((r) => `${r.kind.padEnd(11)} ${String(r.n).padStart(3)} ${(r.eMs / 60_000).toFixed(1).padStart(6)} ${(r.gMs / 60_000).toFixed(1).padStart(6)} ${String(r.r50).padStart(4)} ${String(r.r90).padStart(3)} ${h(r.t50).padStart(8)} ${h(r.t90).padStart(7)}  ${r.source}`),
    `разом: p50 ${h(projection.p50)} год, p90 ${h(projection.p90)} год`,
    `verdict: ${verdict.verdict} (${verdict.reason})`,
  ];
  return { projection, verdict, remainingMs, lines };
}
