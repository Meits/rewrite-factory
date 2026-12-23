import type { RunState } from './run-machine.ts';
import type { SliceStatus } from './slice-machine.ts';
import type { Unit } from './units.ts';

export type StageV2 =
  | 'PREFLIGHT' | 'FOUNDATION' | 'BUILD' | 'MATRIX' | 'CLUSTERS' | 'REQUESTS' | 'INTEGRATION' | 'HOLDOUT' | 'RELEASE_REVIEW' | 'EXPORT' | 'DONE' | 'STOPPED';

const NEXT: Readonly<Record<string, StageV2>> = {
  PREFLIGHT: 'FOUNDATION', FOUNDATION: 'BUILD', BUILD: 'MATRIX', MATRIX: 'CLUSTERS', CLUSTERS: 'INTEGRATION',
  REQUESTS: 'INTEGRATION', INTEGRATION: 'HOLDOUT', HOLDOUT: 'RELEASE_REVIEW', RELEASE_REVIEW: 'EXPORT', EXPORT: 'DONE',
};

export type StageEvent =
  /** `requestsReady: false` блокує RELEASE_REVIEW → EXPORT: у реєстрі запитів лишились відкриті ask або непідписані deviation. */
  | { readonly type: 'advance'; readonly humanApproved?: boolean; readonly requestsReady?: boolean }
  /** v4: MATRIX пропускається, шлях іде через виконання запитів. */
  | { readonly type: 'to_requests' }
  /** Матриця зелена з першого прогону: кластерів немає. */
  | { readonly type: 'matrix_green' }
  | { readonly type: 'stop' };

/** Єдине місце зміни стадії v2. Реліз рухається лише з підтвердженням людини. */
export function transitionStage(s: StageV2, e: StageEvent): StageV2 {
  if (e.type === 'stop') {
    if (s === 'DONE' || s === 'STOPPED') throw new Error(`stop неможливий зі стадії ${s}`);
    return 'STOPPED';
  }
  if (e.type === 'matrix_green') {
    if (s !== 'MATRIX') throw new Error(`matrix_green лише зі стадії MATRIX, а не ${s}`);
    return 'INTEGRATION';
  }
  if (e.type === 'to_requests') {
    if (s !== 'MATRIX') throw new Error(`to_requests лише зі стадії MATRIX, а не ${s}`);
    return 'REQUESTS';
  }
  const next = NEXT[s];
  if (next === undefined) throw new Error(`незаконний перехід стадії: ${s} + advance`);
  if (s === 'RELEASE_REVIEW' && e.humanApproved !== true) throw new Error('RELEASE_REVIEW: потрібне підтвердження людини');
  if (s === 'RELEASE_REVIEW' && e.requestsReady === false) throw new Error('RELEASE_REVIEW: є відкриті запити або непідписані відхилення');
  return next;
}

/** Стан для run-progress.json: переглядач і наглядач знають лише стани v1, тож стадії v2 проєктуються на них. */
export function progressStateOf(s: StageV2): RunState {
  switch (s) {
    case 'PREFLIGHT': return 'SPEC_FROZEN';
    case 'FOUNDATION': return 'SCAFFOLD';
    case 'BUILD': case 'MATRIX': case 'CLUSTERS': case 'REQUESTS': return 'SLICES';
    // Експорт іде після дозволу людини, але для переглядача лишається частиною релізної стадії.
    case 'EXPORT': return 'RELEASE_REVIEW';
    default: return s;
  }
}

/** Стадія, у якій одиниця виконується: BUILD-одиниці йдуть DAG-ом, foundation і integration окремими стадіями. */
export function stageOfUnit(u: Unit): 'FOUNDATION' | 'BUILD' | 'INTEGRATION' {
  return u.kind === 'foundation' ? 'FOUNDATION' : u.kind === 'integration' ? 'INTEGRATION' : 'BUILD';
}

/** Помилки графа: невідома залежність і цикл. Порожній список = DAG коректний. */
export function validateDag(units: readonly Unit[]): string[] {
  const ids = new Set(units.map((u) => u.id));
  const errors: string[] = [];
  for (const u of units) for (const d of u.dependsOn) if (!ids.has(d)) errors.push(`${u.id}: залежність «${d}» не існує`);
  const color = new Map<string, 1 | 2>();
  const byId = new Map(units.map((u) => [u.id, u]));
  const visit = (id: string, path: string[]): void => {
    if (color.get(id) === 2) return;
    if (color.get(id) === 1) { errors.push(`цикл: ${[...path.slice(path.indexOf(id)), id].join(' → ')}`); return; }
    color.set(id, 1);
    for (const d of byId.get(id)?.dependsOn ?? []) if (ids.has(d)) visit(d, [...path, id]);
    color.set(id, 2);
  };
  for (const u of units) visit(u.id, []);
  return errors;
}

/** Одиниці, яким можна братись за роботу: ще не завершені й усі залежності прийняті. */
export function readyUnits(units: readonly Unit[], status: (id: string) => SliceStatus): Unit[] {
  return units.filter((u) => {
    const st = status(u.id);
    return st !== 'ACCEPTED' && st !== 'blocked' && st !== 'parked' && u.dependsOn.every((d) => status(d) === 'ACCEPTED');
  });
}

/**
 * Черга без монополії виду: вільний слот дістає той вид, у якого зараз найменше запущених.
 * Інакше вид, що стоїть першим у каталозі й ходить по кілька раундів, займав би всі слоти, а решта чекала.
 */
export function pickFair(ready: readonly Unit[], running: readonly Unit[], slots: number): Unit[] {
  const busy = new Set(running.map((u) => u.id));
  const queue = new Map<string, Unit[]>();
  for (const u of ready) if (!busy.has(u.id)) queue.set(u.kind, [...(queue.get(u.kind) ?? []), u]);
  const load = new Map<string, number>();
  for (const u of running) load.set(u.kind, (load.get(u.kind) ?? 0) + 1);
  const out: Unit[] = [];
  for (let free = slots - running.length; free > 0; free--) {
    const kinds = [...queue.keys()].filter((k) => queue.get(k)!.length > 0);
    if (kinds.length === 0) break;
    const k = kinds.reduce((best, x) => ((load.get(x) ?? 0) < (load.get(best) ?? 0) ? x : best));
    out.push(queue.get(k)!.shift()!);
    load.set(k, (load.get(k) ?? 0) + 1);
  }
  return out;
}

/** Усі, хто транзитивно залежить від `id`: їх треба переоцінити, коли `id` змінився. */
export function dependentsOf(units: readonly Unit[], id: string): string[] {
  const out = new Set<string>(); const queue = [id];
  for (let cur = queue.shift(); cur !== undefined; cur = queue.shift()) {
    for (const u of units) if (!out.has(u.id) && u.dependsOn.includes(cur)) { out.add(u.id); queue.push(u.id); }
  }
  return [...out];
}

/** Рівень = довжина найдовшого ланцюга залежностей усередині того самого виду; з нього береться ширина паралелізму. */
export function dagWidth(units: readonly Unit[]): number {
  const kindOf = new Map(units.map((u) => [u.id, u.kind]));
  const byId = new Map(units.map((u) => [u.id, u]));
  const level = new Map<string, number>();
  const lv = (id: string, seen: ReadonlySet<string>): number => {
    const known = level.get(id);
    if (known !== undefined) return known;
    if (seen.has(id)) return 0;
    const u = byId.get(id);
    const l = u === undefined ? 0 : Math.max(0, ...u.dependsOn.filter((d) => kindOf.get(d) === u.kind).map((d) => lv(d, new Set([...seen, id])) + 1));
    level.set(id, l);
    return l;
  };
  const counts = new Map<number, number>();
  for (const u of units) { const l = lv(u.id, new Set()); counts.set(l, (counts.get(l) ?? 0) + 1); }
  return Math.max(1, ...counts.values());
}
