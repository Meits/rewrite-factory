export interface AssetRec { readonly kind: 'image' | 'font'; readonly hash: string; readonly bytes: number }

/**
 * asset=0: набір шрифтів і зображень цілі збігається з еталоном за вмістом (хеш), а не за шляхом чи назвою.
 * Перекодоване/підмінене зображення дає пару «відсутній + зайвий», навіть якщо піксельно воно схоже.
 */
const FONT_SIZE_TOLERANCE = 0.02;

/**
 * Шрифт у кандидата приходить з іншого джерела (npm-пакет проти підмножини Google), тож байти не збігаються навіть для того
 * самого гарнітура; шрифти зіставляються за розміром у межах FONT_SIZE_TOLERANCE, відмальовування перевіряє піксельна пара.
 */
export function compareAssets(ref: readonly AssetRec[], got: readonly AssetRec[]): string[] {
  const count = (list: readonly AssetRec[]) => { const m = new Map<string, { n: number; r: AssetRec }>(); for (const a of list) { const k = a.kind + ':' + a.hash; const e = m.get(k); if (e === undefined) m.set(k, { n: 1, r: a }); else e.n++; } return m; };
  const exact = (list: readonly AssetRec[]) => list.filter((a) => a.kind !== 'font');
  const r = count(exact(ref)); const g = count(exact(got)); const v: string[] = [];
  for (const [k, e] of r) { const have = g.get(k)?.n ?? 0; if (have < e.n) v.push(`немає ресурсу ${e.r.kind} ${e.r.hash.slice(0, 8)} (${e.r.bytes} Б)`); }
  for (const [k, e] of g) { const want = r.get(k)?.n ?? 0; if (e.n > want) v.push(`зайвий/інший ресурс ${e.r.kind} ${e.r.hash.slice(0, 8)} (${e.r.bytes} Б)`); }
  const fonts = (list: readonly AssetRec[]) => list.filter((a) => a.kind === 'font');
  const free = [...fonts(got)];
  for (const f of fonts(ref)) {
    const i = free.findIndex((x) => x.hash === f.hash);
    const j = i >= 0 ? i : free.reduce((best, x, idx) => (Math.abs(x.bytes - f.bytes) < Math.abs((free[best]?.bytes ?? Infinity) - f.bytes) ? idx : best), -1);
    const near = j >= 0 && Math.abs(free[j]!.bytes - f.bytes) <= f.bytes * FONT_SIZE_TOLERANCE;
    if (!near) { v.push(`немає ресурсу font ${f.hash.slice(0, 8)} (${f.bytes} Б)`); continue; }
    free.splice(j, 1);
  }
  for (const x of free) v.push(`зайвий/інший ресурс font ${x.hash.slice(0, 8)} (${x.bytes} Б)`);
  return v;
}
