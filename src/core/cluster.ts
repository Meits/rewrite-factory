import type { GateResult } from './verdict.ts';

/** Один збій воріт, прив'язаний до компонента, який за нього відповідає. */
export interface Failure {
  readonly unitId: string;
  readonly gate: string;
  /** Компонент за профілем (хост-тег, файл, контекст); `undefined`, коли профіль не знає. */
  readonly component?: string;
  readonly evidence: readonly string[];
}

export interface Cluster {
  readonly id: string;
  readonly gate: string;
  readonly component: string;
  /** Одиниця, яка виправляє кластер. */
  readonly owner: string;
  readonly failures: readonly Failure[];
  /** Одиниці, чиї ключі треба переоцінити після виправлення. */
  readonly affected: readonly string[];
}

export const UNKNOWN_COMPONENT = 'unknown';
/** Без власника кластер іде на спільні компоненти: хибний власник не повинен губити збій. */
export const FALLBACK_OWNER = 'shared-ui';
export const MAX_CLUSTERS_PER_ROUND = 3;

/** Групує за (ворота, компонент): один виклик виконавця на групу, а не на кожен ключ. Порядок детермінований: більші групи першими. */
export function clusterFailures(fs: readonly Failure[], ownerOf: (component: string, gate: string) => string | undefined): Cluster[] {
  const groups = new Map<string, Failure[]>();
  for (const f of fs) {
    const key = `${f.gate}|${f.component ?? UNKNOWN_COMPONENT}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(f);
  }
  return [...groups].map(([key, failures]): Cluster => {
    const [gate, component] = key.split('|') as [string, string];
    return {
      id: `${gate}:${component}`, gate, component, owner: ownerOf(component, gate) ?? FALLBACK_OWNER, failures,
      affected: [...new Set(failures.map((f) => f.unitId))].sort(),
    };
  }).sort((a, b) => b.failures.length - a.failures.length || (a.id < b.id ? -1 : 1));
}

const HOST_TAG = /<([a-z][\w-]*-[\w-]*)[\s>/]/i;
const FILE_REF = /((?:[\w.@-]+\/)+[\w.@-]+\.(?:ts|html|scss|php|js))/;

/** Посилання на компонент з рядка доказу: спершу хост-тег, потім файл (порядок з плану). */
export function refOfEvidence(line: string): { readonly hostTag?: string; readonly file?: string } {
  const tag = HOST_TAG.exec(line)?.[1];
  if (tag !== undefined) return { hostTag: tag };
  const file = FILE_REF.exec(line)?.[1];
  return file === undefined ? {} : { file };
}

/**
 * Збої одиниці з результатів воріт. Для кожного неуспішного результату береться один збій на рядок доказу з посиланням,
 * а якщо посилань немає, один збій на ворота. `componentOf` — профіль (`componentOf`) або контекст одиниці.
 */
export function failuresFromResults(
  unitId: string, results: readonly GateResult[],
  componentOf: (r: { readonly gate: string; readonly unitId: string; readonly hostTag?: string; readonly file?: string }) => string | undefined,
): Failure[] {
  const out: Failure[] = [];
  for (const r of results) {
    if (r.status === 'PASS' || r.status === 'NEVER_RAN') continue;
    const refs = r.evidence.map((line) => ({ line, ref: refOfEvidence(line) })).filter((x) => x.ref.hostTag !== undefined || x.ref.file !== undefined);
    if (refs.length === 0) { const c = componentOf({ gate: r.gate, unitId }); out.push({ unitId, gate: r.gate, ...(c === undefined ? {} : { component: c }), evidence: r.evidence }); continue; }
    for (const { line, ref } of refs) {
      const c = componentOf({ gate: r.gate, unitId, ...ref });
      out.push({ unitId, gate: r.gate, ...(c === undefined ? {} : { component: c }), evidence: [line] });
    }
  }
  return out;
}
