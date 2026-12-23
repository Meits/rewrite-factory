import { mkdir, writeFile, readFile, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { runPipeline, type PipelineOutcome, type PipelineProgress } from '../core/pipeline.ts';
import { maskSecrets } from '../core/secrets.ts';
import { hashTree, hashTreeMemo } from '../adapters/fs-tree.ts';
import { ChainedLog, withStoreWrite } from '../adapters/chain-log.ts';
import type { Gate } from '../core/pipeline.ts';
import { evaluationDeadlineMs, skipDirsOf, type GateCtx } from '../gates/context.ts';
import { releaseTarget } from '../gates/target.ts';
import type { Verdict } from '../core/verdict.ts';

export interface IndexEntry { readonly runId: string; readonly sha: string; readonly ts: string; readonly verdict: Verdict; readonly firstStop: string | null; readonly controlTampered: boolean }

async function updateIndex(storeDir: string, e: IndexEntry): Promise<void> {
  const p = join(storeDir, 'index.json');
  let list: IndexEntry[] = [];
  try { list = JSON.parse(await readFile(p, 'utf8')); } catch { /* перший запис */ }
  const next = [...list.filter((x) => !(x.runId === e.runId && x.sha === e.sha)), e];
  await writeFile(p + '.tmp', JSON.stringify(next, null, 2));
  await rename(p + '.tmp', p);
}

/** Режим v2: збої фабрики стають ERROR infra, оцінка має стелю часу, а реальна робота воріт іде в пульс. Без нього діє поведінка v1. */
export interface EvaluateOptions {
  readonly v2?: boolean;
  /** Стеля на оцінку; за замовчуванням із профілю (`evaluationDeadlineMs`). */
  readonly deadlineMs?: number;
  /** Дорадчі ворота одиниці (яруси воріт): запускаються після hard, пишуться у звіт з `advisory: true`, вердикт не міняють. */
  readonly advisory?: readonly string[];
  readonly onProgress?: (e: PipelineProgress) => void;
}

export interface Evaluation extends PipelineOutcome { readonly sha: string; readonly controlTampered: boolean }

/** Що саме перевірено вибірково: розмірності вибірки й шлях ескалації (sampling-blindness). Закриті значення не розкриваються. */
function coverageOf(ctx: GateCtx, expected: readonly string[]) {
  return {
    kind: 'sampled',
    dimension: 'ширина вікна',
    visibleWidths: ctx.control.manifest.visibleViewports,
    hiddenWidthsCount: ctx.control.holdoutViewports.length,
    continuumSweep: expected.includes('GS') && ctx.control.sweep !== undefined,
    note: 'вибірка не є суцільним покриттям; ескалація = ворота GS перед релізом',
  };
}

/**
 * Контролер: SHA = хеш вихідників кандидата. Звіти воріт пишуться в Store за `<sha>/<runId>`, журнал із ланцюжком хешів.
 * Замок Store береться лише на час запису в журнал і index.json, тож кілька оцінок із різними runId йдуть паралельно. Після прогону хеш Control перевіряється ще раз: зміна = NOT_EARNED незалежно від воріт.
 */
export async function evaluateCandidate(
  expected: readonly string[], gates: readonly Gate<GateCtx>[], ctx: GateCtx, storeDir: string, runId: string, secrets: readonly string[] = [], opts: EvaluateOptions = {},
): Promise<Evaluation> {
  const log = new ChainedLog(join(storeDir, 'events.jsonl'), secrets);
  const write = <T>(fn: () => Promise<T>): Promise<T> => withStoreWrite(storeDir, log, runId, fn);
  const sha = await hashTree(ctx.candidateDir, skipDirsOf(ctx.profile));
  const dir = join(storeDir, sha, runId);
  await mkdir(dir, { recursive: true });
  const gctx: GateCtx = { ...ctx, artifactsDir: join(dir, 'images'), ...(opts.v2 === true ? { classifyFailures: true } : {}), ...(opts.onProgress === undefined ? {} : { onProgress: opts.onProgress }) };
  await write(() => log.append({ runId, type: 'candidate', data: { sha } }));
  let outcome: PipelineOutcome;
  try {
    outcome = await runPipeline(expected, gates, gctx, sha, opts.v2 === true
      ? { classify: true, ...(opts.advisory === undefined ? {} : { advisory: opts.advisory }), deadlineMs: opts.deadlineMs ?? evaluationDeadlineMs(ctx.profile), onDeadline: () => releaseTarget(gctx), ...(opts.onProgress === undefined ? {} : { onProgress: opts.onProgress }) }
      : {});
  } finally { await releaseTarget(gctx); }
  for (const r of outcome.results) await writeFile(join(dir, `${r.gate}.json`), maskSecrets(JSON.stringify(r, null, 2), secrets));
  await write(async () => {
    for (const r of outcome.results) {
      await log.append({ runId, type: 'gate', data: { gate: r.gate, status: r.status, sha, ...(r.advisory === true ? { advisory: true } : {}), ...(outcome.timingsMs?.[r.gate] === undefined ? {} : { durationMs: outcome.timingsMs[r.gate] }) } });
    }
  });
  const after = await hashTreeMemo(ctx.control.dir);
  const tampered = after !== ctx.controlHashBefore;
  const verdict: Verdict = tampered ? 'NOT_EARNED' : outcome.verdict;
  const images = (await readdir(join(dir, 'images')).catch(() => [])).filter((f) => f.endsWith('.png')).sort();
  const firstStop = outcome.results.find((r) => r.advisory !== true && r.status !== 'PASS')?.gate ?? null;
  const ts = new Date().toISOString();
  await writeFile(join(dir, 'report.json'), maskSecrets(JSON.stringify({ runId, sha, ts, verdict, controlTampered: tampered, expectedGates: expected, ...(opts.advisory === undefined || opts.advisory.length === 0 ? {} : { advisoryGates: opts.advisory }), coverage: coverageOf(ctx, expected), artifacts: images.map((f) => `images/${f}`), gates: outcome.results }, null, 2), secrets));
  await write(async () => {
    await log.append({ runId, type: 'verdict', data: { sha, verdict, tampered } });
    await updateIndex(storeDir, { runId, sha, ts, verdict, firstStop, controlTampered: tampered });
  });
  return { verdict, results: outcome.results, sha, controlTampered: tampered };
}
