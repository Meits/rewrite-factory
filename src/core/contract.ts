export interface RecordedExchange {
  readonly id: string;
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export interface Normalizer {
  readonly ignorePaths?: readonly RegExp[]; // шляхи до недетермінованих полів: $.items[0].id
  readonly sortArrays?: readonly RegExp[];  // масиви без гарантованого порядку
  readonly compareHeaders?: readonly string[]; // лише ці заголовки (нижній регістр)
}

function walk(v: unknown, path: string, n: Normalizer): unknown {
  if (n.ignorePaths?.some((r) => r.test(path))) return '<ignored>';
  if (Array.isArray(v)) {
    const items = v.map((x, i) => walk(x, `${path}[${i}]`, n));
    if (n.sortArrays?.some((r) => r.test(path))) return items.map((x) => JSON.stringify(x)).sort().map((s) => JSON.parse(s));
    return items;
  }
  if (v !== null && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort()) o[k] = walk((v as Record<string, unknown>)[k], `${path}.${k}`, n);
    return o;
  }
  return v;
}

/** Тіло порівнюється після розбору JSON, тож `\u0414` і `Д` збігаються (рішення про кодування), порядок ключів не важить. */
export function normalizeBody(body: unknown, n: Normalizer): string {
  let b = body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { /* залишаємо рядком */ } }
  return JSON.stringify(walk(b, '$', n));
}

const clipTo = (s: string, max: number): string => (s.length > max ? s.slice(0, max - 1) + '…' : s);
const show = (v: unknown): string => (v === undefined ? '<немає>' : JSON.stringify(v));
const kind = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/** Перша розбіжність двох розібраних тіл: шлях, очікуване → отримане. Без розбіжності `undefined`. */
export function firstDifference(expected: unknown, got: unknown, path = '$'): string | undefined {
  if (Array.isArray(expected) && Array.isArray(got)) {
    for (let i = 0; i < Math.max(expected.length, got.length); i++) {
      if (i >= expected.length || i >= got.length) return `${path}[${i}]: ${show(expected[i])} → ${show(got[i])}`;
      const d = firstDifference(expected[i], got[i], `${path}[${i}]`);
      if (d !== undefined) return d;
    }
    return undefined;
  }
  if (kind(expected) !== kind(got)) return `${path}: ${show(expected)} → ${show(got)} (тип ${kind(expected)} → ${kind(got)})`;
  if (expected !== null && typeof expected === 'object') {
    const e = expected as Record<string, unknown>; const g = got as Record<string, unknown>;
    for (const k of [...new Set([...Object.keys(e), ...Object.keys(g)])].sort()) {
      if (!(k in g)) return `${path}.${k}: ${show(e[k])} → <ключа немає>`;
      if (!(k in e)) return `${path}.${k}: <ключа немає> → ${show(g[k])}`;
      const d = firstDifference(e[k], g[k], `${path}.${k}`);
      if (d !== undefined) return d;
    }
    return undefined;
  }
  if (typeof expected === 'string' && typeof got === 'string' && expected !== got && (expected.includes('\n') || got.includes('\n'))) {
    const e = expected.split('\n'); const g = got.split('\n');
    let i = 0;
    while (i < e.length && i < g.length && e[i] === g[i]) i++;
    return `${path} рядок ${i + 1}: ${show(e[i])} → ${show(g[i])}`;
  }
  return expected === got ? undefined : `${path}: ${show(expected)} → ${show(got)}`;
}

const loopbackAliases = (origin: string): string[] => {
  let u: URL;
  try { u = new URL(origin); } catch { return []; }
  const port = u.port === '' ? '' : `:${u.port}`;
  const loopback = ['localhost', '127.0.0.1', '[::1]'];
  return loopback.includes(u.hostname) ? loopback.map((h) => `${u.protocol}//${h}${port}`) : [u.origin];
};

/** Адреса сервера, вшита у відповідь (посилання в скриптах, листах), залежить від порту запуску, а не від поведінки. */
export function maskOrigins(normalized: string, origins: readonly string[]): string {
  let s = normalized;
  for (const o of [...new Set(origins.flatMap(loopbackAliases))].sort((a, b) => b.length - a.length)) s = s.split(o).join('<origin>');
  return s;
}

/** Однорядковий підсумок розбіжності двох нормалізованих тіл (рядки JSON з normalizeBody); тіло в підсумок не потрапляє повністю. */
export function bodyMismatchSummary(expectedNorm: string, gotNorm: string, max = 200): string {
  let d: string | undefined;
  try { d = firstDifference(JSON.parse(expectedNorm), JSON.parse(gotNorm)); } catch { d = undefined; }
  return clipTo(d ?? `${show(expectedNorm)} → ${show(gotNorm)}`, max);
}

/** Ім'я файлу для обміну: id містить `/` та пробіли (`GET /a`). */
export const exchangeFileKey = (id: string): string => id.replace(/[^\w.-]/g, '_');

export interface CompareHooks {
  /** Викликається при розбіжності тіла з нормалізованими тілами; повернений рядок дописується до вердикту. */
  readonly onBodyMismatch?: (id: string, expectedNorm: string, gotNorm: string) => string | undefined;
  readonly origins?: { readonly expected: readonly string[]; readonly got: readonly string[] };
}

export function compareExchanges(ref: readonly RecordedExchange[], got: readonly RecordedExchange[], n: Normalizer = {}, hooks: CompareHooks = {}): string[] {
  const v: string[] = [];
  const gm = new Map(got.map((g) => [g.id, g]));
  for (const r of ref) {
    const g = gm.get(r.id);
    if (g === undefined) { v.push(`${r.id}: відповіді цілі немає`); continue; }
    if (g.status !== r.status) v.push(`${r.id}: статус ${g.status} ≠ ${r.status}`);
    for (const h of n.compareHeaders ?? []) {
      if ((r.headers?.[h] ?? '') !== (g.headers?.[h] ?? '')) v.push(`${r.id}: заголовок ${h}`);
    }
    const gn = maskOrigins(normalizeBody(g.body, n), hooks.origins?.got ?? []);
    const rn = maskOrigins(normalizeBody(r.body, n), hooks.origins?.expected ?? []);
    if (gn !== rn) { const note = hooks.onBodyMismatch?.(r.id, rn, gn); v.push(`${r.id}: тіло відповіді відрізняється${note === undefined ? '' : ` (${note})`}`); }
  }
  const rm = new Set(ref.map((r) => r.id));
  for (const g of got) if (!rm.has(g.id)) v.push(`${g.id}: зайвий ендпоінт у цілі`);
  return v;
}
