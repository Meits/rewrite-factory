import { appendFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { serialize } from '../adapters/chain-log.ts';
import { parseEvidence } from '../core/debts.ts';
import type { GateResult } from '../core/verdict.ts';

export const METRICS_FILE = 'v4-metrics.tsv';
export const METRICS_HEADER = 'unit\tround\tmodel\tagent_sec\teval_sec\tverdict\tfirst_fail\ttext_recall\tdiff_px';

export interface MetricRow {
  readonly unit: string; readonly round: number; readonly model: string; readonly agentSec: number; readonly evalSec: number;
  readonly verdict: string; readonly firstFail: string | null; readonly results: readonly GateResult[];
}

/** text_recall і diff_px беруться з evidence воріт GV і G5; порожньо, якщо воріт не було. */
export function metricLine(r: MetricRow): string {
  const ev = parseEvidence(r.results.flatMap((g) => g.evidence));
  return [r.unit, r.round, r.model, r.agentSec.toFixed(0), r.evalSec.toFixed(0), r.verdict, r.firstFail ?? '', ev.textRecall ?? '', ev.diffPx ?? ''].join('\t');
}

export function appendMetric(storeDir: string, r: MetricRow): Promise<void> {
  const f = join(storeDir, METRICS_FILE);
  return serialize(`metrics:${f}`, async () => {
    await mkdir(storeDir, { recursive: true });
    if (!(await stat(f).then(() => true, () => false))) await writeFile(f, METRICS_HEADER + '\n');
    await appendFile(f, metricLine(r) + '\n');
  });
}
