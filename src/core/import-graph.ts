export interface Edge { readonly from: string; readonly to: string }

const STATIC_IMPORT = /^[ \t]*import\s+(?:[^'"`;]*?\s+from\s+)?['"]([^'"\n]+)['"]/gm;
const REEXPORT = /^[ \t]*export\s+(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s*from\s*['"]([^'"\n]+)['"]/gm;
const DYNAMIC_IMPORT = /\bimport\(\s*(['"`])([^'"`$\n]+)\1\s*\)/g;
const REQUIRE = /\brequire\(\s*(['"])([^'"\n]+)\1\s*\)/g;

/** Специфікатори імпортів у порядку появи, без повторів. Коментарі вирізаються, щоб закоментований імпорт не давав ребра. */
export function extractImports(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
  const found = new Set<string>();
  for (const m of code.matchAll(STATIC_IMPORT)) found.add(m[1]!);
  for (const m of code.matchAll(REEXPORT)) found.add(m[1]!);
  for (const m of code.matchAll(DYNAMIC_IMPORT)) found.add(m[2]!);
  for (const m of code.matchAll(REQUIRE)) found.add(m[2]!);
  return [...found];
}

export interface LabelVote { readonly context: string; readonly votes: number }

export interface Label {
  readonly context: string;
  readonly via: 'seed' | 'propagated' | 'fallback';
  /** Чому модуль потрапив у fallback: нічия голосів або жодного зв'язку з розміченими модулями. */
  readonly reason?: 'tie' | 'isolated';
  /** Голоси сусідів на момент остаточного рішення (для розповсюдженої мітки або нічиєї). */
  readonly votes?: Readonly<Record<string, number>>;
}

/** Вага неорієнтованого ребра = кількість імпортів у будь-який бік. */
export function edgeWeights(edges: readonly Edge[]): Map<string, Map<string, number>> {
  const w = new Map<string, Map<string, number>>();
  const bump = (a: string, b: string): void => {
    const row = w.get(a) ?? new Map<string, number>();
    row.set(b, (row.get(b) ?? 0) + 1);
    w.set(a, row);
  };
  for (const e of edges) if (e.from !== e.to) { bump(e.from, e.to); bump(e.to, e.from); }
  return w;
}

/**
 * Розповсюдження міток: модуль без мітки отримує контекст, з яким у нього найбільше ребер. Раунди синхронні
 * (всі рішення раунду беруться зі стану на його початку), тож результат не залежить від порядку обходу.
 * Нічия не розв'язується вгадуванням: після нерухомої точки такі модулі, як і ізольовані, йдуть у fallback і потрапляють у звіт.
 */
export function propagateLabels(nodes: readonly string[], edges: readonly Edge[], seeds: ReadonlyMap<string, string>, fallback: string): Map<string, Label> {
  const sorted = [...nodes].sort();
  const inSet = new Set(nodes);
  const weights = edgeWeights(edges.filter((e) => inSet.has(e.from) && inSet.has(e.to)));
  const labels = new Map<string, Label>();
  for (const n of sorted) { const c = seeds.get(n); if (c !== undefined) labels.set(n, { context: c, via: 'seed' }); }
  const tally = (n: string): Record<string, number> => {
    const votes: Record<string, number> = {};
    for (const [m, w] of weights.get(n) ?? []) { const l = labels.get(m); if (l !== undefined) votes[l.context] = (votes[l.context] ?? 0) + w; }
    return votes;
  };
  for (;;) {
    const round: [string, Label][] = [];
    for (const n of sorted) {
      if (labels.has(n)) continue;
      const votes = tally(n);
      const top = Object.entries(votes).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      if (top.length > 0 && (top.length === 1 || top[0]![1] > top[1]![1])) round.push([n, { context: top[0]![0], via: 'propagated', votes }]);
    }
    if (round.length === 0) break;
    for (const [n, l] of round) labels.set(n, l);
  }
  const rest = sorted.filter((n) => !labels.has(n));
  const verdicts = rest.map((n) => [n, tally(n)] as const);
  for (const [n, votes] of verdicts) labels.set(n, { context: fallback, via: 'fallback', reason: Object.keys(votes).length > 0 ? 'tie' : 'isolated', ...(Object.keys(votes).length > 0 ? { votes } : {}) });
  return labels;
}
