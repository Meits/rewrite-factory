import { isExcepted } from './threshold.ts';
import type { ExceptionEntry, ThresholdSet } from './threshold.ts';

export interface PixelResult {
  readonly key: string; readonly diffPixels: number; readonly sizeMismatch: boolean; readonly note?: string;
  /** Охоплююча область розбіжних пікселів [x0, y0, x1, y1] у координатах знімка. */
  readonly region?: readonly [number, number, number, number];
  /** Найщільніші скупчення розбіжних пікселів: рамка [x0, y0, x1, y1] і кількість пікселів. */
  readonly clusters?: readonly { readonly box: readonly [number, number, number, number]; readonly px: number }[];
}

export type PixelEval =
  | { readonly status: 'PASS'; readonly evidence: string[] }
  | { readonly status: 'FAIL'; readonly evidence: string[] }
  | { readonly status: 'NEVER_RAN'; readonly evidence: string[] };

/**
 * Урок 1: «0 перевірених» ≠ успіх. Очікувані ключі (з каталогу × розміри) мають бути всі покриті;
 * недобір = NEVER_RAN (NOT_EARNED), а не PASS. Результати не з переліку ігноруються й попереджають.
 */
export function evaluatePixel(
  gate: string,
  expectedKeys: readonly string[],
  results: readonly PixelResult[],
  t: ThresholdSet,
  exceptions: readonly ExceptionEntry[],
  today: string,
): PixelEval {
  if (expectedKeys.length === 0) return { status: 'NEVER_RAN', evidence: ['очікуваний перелік порожній: нема що перевіряти'] };
  const got = new Map(results.map((r) => [r.key, r]));
  const missing = expectedKeys.filter((k) => !got.has(k));
  if (missing.length > 0) return { status: 'NEVER_RAN', evidence: [`покриття ${expectedKeys.length - missing.length}/${expectedKeys.length}`, ...missing.slice(0, 5).map((m) => `немає порівняння: ${m}`)] };
  const bad: string[] = [];
  for (const k of expectedKeys) {
    const r = got.get(k)!;
    if (isExcepted(exceptions, `${gate}:${k}`, today)) continue;
    if (r.sizeMismatch) bad.push(`${k}: ${r.note ?? 'розмір знімка не збігається'}`);
    else if (r.diffPixels > t.maxDiffPixels) bad.push(`${k}: ${r.diffPixels} px відрізняється (поріг ${t.maxDiffPixels})${r.region !== undefined && (gate === 'G5' || gate === 'G6') ? `; ${regionText(r)}` : ''}`);
  }
  if (bad.length > 0) return { status: 'FAIL', evidence: bad };
  return { status: 'PASS', evidence: [`покриття ${expectedKeys.length}/${expectedKeys.length}, відхилень 0`] };
}

const box = (b: readonly [number, number, number, number]): string => `x ${b[0]}–${b[2]}, y ${b[1]}–${b[3]}`;

function regionText(r: PixelResult): string {
  if (r.clusters === undefined || r.clusters.length === 0) return `область ${box(r.region!)}`;
  return `скупчення: ${r.clusters.map((c) => `${box(c.box)} (${c.px} px)`).join('; ')}`;
}
