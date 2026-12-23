export type Action =
  | { readonly type: 'click'; readonly selector: string }
  | { readonly type: 'hover'; readonly selector: string }
  | { readonly type: 'press'; readonly key: string };

export interface CatalogState {
  readonly id: string;
  readonly actions: readonly Action[];
  /** Стан застосовний лише для розмірів ≤ maxWidth (мобільне меню); без поля = усі розміри. */
  readonly maxWidth?: number;
  /** Ключі елементів (з підлеглими), текст яких не порівнюється; геометрія й стилі порівнюються. */
  readonly volatile?: readonly string[];
}

export interface CatalogSlice { readonly id: string; readonly route: string; readonly states: readonly CatalogState[]; readonly volatile?: readonly string[] }
export interface Catalog { readonly version: number; readonly slices: readonly CatalogSlice[] }

export const stateKey = (slice: string, state: string, viewport: number): string => `${slice}:${state}:${viewport}`;

/** Усі очікувані ключі «зріз:стан:розмір» для набору розмірів: те, що мусить бути порівняно (ворота не можуть мовчки порожніти). */
export function expectedKeys(c: Catalog, viewports: readonly number[]): string[] {
  const keys: string[] = [];
  for (const s of c.slices) for (const st of s.states) for (const vp of viewports) {
    if (st.maxWidth === undefined || vp <= st.maxWidth) keys.push(stateKey(s.id, st.id, vp));
  }
  return keys;
}

/** Метрика повноти каталогу: частка виявлених інтерактивних елементів, що мають дію в каталозі. */
export function catalogCompleteness(discovered: readonly string[], c: Catalog): { covered: number; total: number; missing: string[] } {
  const used = new Set<string>();
  for (const s of c.slices) for (const st of s.states) for (const a of st.actions) if ('selector' in a) used.add(a.selector);
  const missing = discovered.filter((d) => !used.has(d));
  return { covered: discovered.length - missing.length, total: discovered.length, missing };
}

/** Суцільний прохід може бути звужений до ролей: сторінки, спільні для кількох ролей, не знімаються по кілька разів. */
export function sweepScope(c: Catalog, roles?: readonly string[]): Catalog {
  if (roles === undefined) return c;
  return { version: c.version, slices: c.slices.filter((s) => roles.some((r) => s.id.startsWith(`${r}.`))) };
}

export interface Holdout { readonly viewports: readonly number[] }

export function sweepWidths(c: { readonly from: number; readonly to: number; readonly step: number }): number[] {
  const w: number[] = [];
  for (let x = c.from; x <= c.to; x += c.step) w.push(x);
  return w;
}

export function volatileFor(c: Catalog, sliceId: string, stateId: string): string[] {
  const s = c.slices.find((x) => x.id === sliceId);
  const st = s?.states.find((x) => x.id === stateId);
  return [...(s?.volatile ?? []), ...(st?.volatile ?? [])];
}

/** Дії v2: до кліків і натискань додається введення в поля; виконує їх браузерний адаптер, коли підтримає. */
export type ActionV2 =
  | Action
  | { readonly type: 'fill'; readonly selector: string; readonly value: string }
  | { readonly type: 'select'; readonly selector: string; readonly value: string };

export interface CatalogStateV2 extends Omit<CatalogState, 'actions'> { readonly actions: readonly ActionV2[] }

/** Чи виконується стан v1-воротами без змін: лише click/hover/press. */
export const isV1State = (s: CatalogStateV2): s is CatalogState => s.actions.every((a) => a.type === 'click' || a.type === 'hover' || a.type === 'press');
