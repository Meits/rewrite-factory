export interface ApiFile { readonly path: string; readonly route?: string }
export interface MappedRow { readonly source: string; readonly unit: string | null }
export interface ExchangeRef { readonly id: string; readonly path: string }

const esc = (t: string): string => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const routeRegex = (route: string): RegExp => new RegExp('^' + route.split('/').map((seg) => (/^\[\.\.\..+\]$/.test(seg) ? '.+' : /^\[.+\]$/.test(seg) ? '[^/]+' : esc(seg))).join('/') + '/?$');

/** Обмін належить одиниці, якій відведено файл маршруту, що його обслуговує; обмін без маршруту лишається для INTEGRATION. */
export function exchangesByUnit(files: readonly ApiFile[], rows: readonly MappedRow[], exchanges: readonly ExchangeRef[]): Map<string, string[]> {
  const unitOf = new Map(rows.map((r) => [r.source, r.unit]));
  const routes = files.filter((f) => f.route !== undefined).map((f) => ({ re: routeRegex(f.route!), unit: unitOf.get(f.path) ?? null }));
  const out = new Map<string, string[]>();
  for (const e of exchanges) {
    const path = e.path.split('?')[0]!;
    const hit = routes.find((r) => r.unit !== null && r.re.test(path));
    if (hit?.unit == null) continue;
    out.set(hit.unit, [...(out.get(hit.unit) ?? []), e.id]);
  }
  return out;
}
