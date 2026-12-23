export interface SkelEl {
  readonly key: string; // тег + стабільний шлях (nth-of-type), однаковий у еталоні й цілі, якщо розмітка структурно ізоморфна
  readonly tag: string;
  readonly text: string;
  readonly x: number; readonly y: number; readonly w: number; readonly h: number;
  readonly styles: Readonly<Record<string, string>>;
}

export interface Skeleton { readonly pageHeight: number; readonly els: readonly SkelEl[] }

/** Ключ елемента виключений із порівняння тексту, якщо збігається з записом volatile або лежить під ним. */
export const isVolatileKey = (key: string, volatile: readonly string[]): boolean => volatile.some((v) => key === v || key.startsWith(v + '>'));


export interface SkeletonPairs { readonly pairs: ReadonlyArray<readonly [SkelEl, SkelEl]>; readonly missing: readonly SkelEl[]; readonly extra: readonly SkelEl[] }

const PAIR_RADIUS_PX = 48;
const isHostTag = (tag: string): boolean => tag.includes('-');
const rectDistance = (a: SkelEl, b: SkelEl): number => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.w - b.w), Math.abs(a.h - b.h));

/**
 * Позиційний шлях не переноситься між фреймворками (обгортки-хости, службові елементи), тому спершу пари за однаковим
 * ключем, решту зіставляємо за тегом, текстом і найближчим прямокутником. Хости з дефісом у теґу не є зайвими елементами.
 */
export function pairSkeletons(ref: Skeleton, got: Skeleton): SkeletonPairs {
  const gm = new Map(got.els.map((e) => [e.key, e]));
  const used = new Set<SkelEl>(); const pairs: Array<readonly [SkelEl, SkelEl]> = []; const left: SkelEl[] = [];
  for (const r of ref.els) {
    const g = gm.get(r.key);
    if (g !== undefined && g.tag === r.tag) { pairs.push([r, g]); used.add(g); } else left.push(r);
  }
  const free = new Map<string, SkelEl[]>();
  for (const g of got.els) if (!used.has(g)) free.set(g.tag, [...(free.get(g.tag) ?? []), g]);
  const missing: SkelEl[] = [];
  for (const r of left) {
    const pool = free.get(r.tag) ?? [];
    let best = -1; let bestScore = Infinity;
    pool.forEach((g, i) => {
      const d = rectDistance(r, g);
      if (d > PAIR_RADIUS_PX) return;
      const score = d + (g.text === r.text ? 0 : 1000);
      if (score < bestScore) { bestScore = score; best = i; }
    });
    if (best < 0) { missing.push(r); continue; }
    const g = pool.splice(best, 1)[0]!;
    pairs.push([r, g]); used.add(g);
  }
  const extra = got.els.filter((g) => !used.has(g) && !isHostTag(g.tag));
  return { pairs, missing, extra };
}

export interface SkeletonCompare { readonly diffs: string[]; readonly volatileExcluded: number; readonly total: number }

/** Геометрія й стилі порівнюються завжди; текст пропускається лише в elements із volatile. */
export function compareSkeletonsPolicy(ref: Skeleton, got: Skeleton, tolPx: number, heightTolPx: number, volatile: readonly string[] = []): SkeletonCompare {
  const v: string[] = [];
  let excluded = 0;
  if (Math.abs(ref.pageHeight - got.pageHeight) > heightTolPx) v.push(`висота сторінки ${got.pageHeight} ≠ ${ref.pageHeight}`);
  const { pairs, missing, extra } = pairSkeletons(ref, got);
  for (const r of missing) v.push(`MISSING ${r.key} «${r.text.slice(0, 30)}»`);
  for (const [r, g] of pairs) {
    if (isVolatileKey(r.key, volatile)) excluded++;
    else if (g.text !== r.text) v.push(`ТЕКСТ ${r.key}`);
    for (const f of ['x', 'y', 'w', 'h'] as const) {
      if (Math.abs(g[f] - r[f]) > tolPx) v.push(`ГЕОМЕТРІЯ ${r.key}.${f}: ${g[f]} ≠ ${r[f]}`);
    }
    for (const [k, val] of Object.entries(r.styles)) if (g.styles[k] !== val) v.push(`СТИЛЬ ${r.key}.${k}: ${g.styles[k]} ≠ ${val}`);
  }
  for (const g of extra) v.push(`EXTRA ${g.key}`);
  return { diffs: v, volatileExcluded: excluded, total: ref.els.length };
}

export function compareSkeletons(ref: Skeleton, got: Skeleton, tolPx: number, heightTolPx: number): string[] {
  return compareSkeletonsPolicy(ref, got, tolPx, heightTolPx).diffs;
}

export interface TraceStep { readonly step: string; readonly skeleton: Skeleton }

export interface TraceCompare { readonly diffs: string[]; readonly volatileExcluded: number; readonly total: number; readonly maxVolatileShare: number }

export function compareTracesPolicy(ref: readonly TraceStep[], got: readonly TraceStep[], tolPx: number, heightTolPx: number, volatile: readonly string[] = []): TraceCompare {
  if (ref.length !== got.length) return { diffs: [`кроків ${got.length} ≠ ${ref.length}`], volatileExcluded: 0, total: 0, maxVolatileShare: 0 };
  const diffs: string[] = [];
  let excluded = 0; let total = 0; let maxShare = 0;
  ref.forEach((r, i) => {
    const c = compareSkeletonsPolicy(r.skeleton, got[i]!.skeleton, tolPx, heightTolPx, volatile);
    for (const d of c.diffs) diffs.push(`крок «${r.step}»: ${d}`);
    const share = c.total === 0 ? 0 : c.volatileExcluded / c.total;
    if (share >= maxShare && c.volatileExcluded >= excluded) { maxShare = share; excluded = c.volatileExcluded; total = c.total; }
  });
  return { diffs, volatileExcluded: excluded, total, maxVolatileShare: maxShare };
}

/** Поведінка: після кожної дії сценарію стан (геометрія+текст видимих елементів) цілі = еталон. */
export function compareTraces(ref: readonly TraceStep[], got: readonly TraceStep[], tolPx: number, heightTolPx: number): string[] {
  return compareTracesPolicy(ref, got, tolPx, heightTolPx).diffs;
}

export const blockOf = (key: string): string => { const seg = key.split('>'); return seg[1] ?? seg[0]!; };

export interface BlockDod { unpaired: number; geometry: number; paint: number; text: number }

/**
 * Приймання за блоками (block-conquest): блок (верхній рівень під body) готовий лише коли unpaired=0, geometry=0, paint=0
 * і текст збігається. Середнє по сторінці не є критерієм: один зламаний блок не розчиняється в середньому.
 */
export function diffByBlock(ref: Skeleton, got: Skeleton, tolPx: number, volatile: readonly string[] = []): Record<string, BlockDod> {
  const out: Record<string, BlockDod> = {};
  const at = (b: string) => (out[b] ??= { unpaired: 0, geometry: 0, paint: 0, text: 0 });
  const { pairs, missing, extra } = pairSkeletons(ref, got);
  for (const r of missing) at(blockOf(r.key)).unpaired++;
  for (const [r, g] of pairs) {
    const d = at(blockOf(r.key));
    if (g.text !== r.text && !isVolatileKey(r.key, volatile)) d.text++;
    if (['x', 'y', 'w', 'h'].some((f) => Math.abs((g as any)[f] - (r as any)[f]) > tolPx)) d.geometry++;
    if (Object.entries(r.styles).some(([k, v]) => g.styles[k] !== v)) d.paint++;
  }
  for (const g of extra) at(blockOf(g.key.split('>').filter((seg) => !isHostTag(seg.split(':')[0]!)).join('>'))).unpaired++;
  return out;
}

export const blockDone = (d: BlockDod): boolean => d.unpaired === 0 && d.geometry === 0 && d.paint === 0 && d.text === 0;
