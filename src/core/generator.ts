import { matchesAny } from './glob.ts';
import type { ContextDraft, Inventory, MappingRow } from './inventory.ts';
import type { SourceKind } from '../sources/types.ts';

export interface GeneratedFile {
  /** Шлях у цілі, відносно кореня кандидата. */
  readonly path: string;
  readonly content: string;
  /** Файли оригіналу, з яких він виведений. Порожній масив = файл не залежить від оригіналу. */
  readonly from: readonly string[];
}

/** Те, що генератор бачить у виконанні: нічого, крім переданого, він не читає. */
export interface GenCtx {
  readonly contexts: ContextDraft;
  /** `pg_dump --schema-only` після міграцій оригіналу (control/schema.sql). */
  readonly schemaSql: string;
  readText(rel: string): Promise<string>;
  /** ESM-модуль оригіналу, виконаний в ізольованому процесі; експорти, що серіалізуються в JSON. */
  evalModule(rel: string): Promise<Readonly<Record<string, unknown>>>;
  /** Місце, яке генератор не зміг перенести автоматично. Не виняток: решта файлів усе одно потрібна, а людина має побачити кожне таке місце. */
  note(n: GenNote): void;
}

export interface GenNote { readonly generator: string; readonly source?: string; readonly message: string }

export interface Generator {
  readonly id: string;
  readonly kinds: readonly SourceKind[];
  generate(inv: Inventory, srcRoot: string, ctx: GenCtx): Promise<GeneratedFile[]>;
}

/** Реєстр у профілі пари; ім'я записується в manifest.generators. */
export interface GeneratorSet { readonly name: string; readonly generators: readonly Generator[] }

export interface Conflict {
  readonly kind: 'path-collision' | 'bad-path' | 'unknown-source' | 'no-output' | 'note';
  readonly generator?: string;
  readonly source?: string;
  readonly path?: string;
  readonly message: string;
}

export interface GenerationResult {
  readonly files: readonly GeneratedFile[];
  readonly conflicts: readonly Conflict[];
  readonly perGenerator: Readonly<Record<string, number>>;
}

/** `.factory/**` належить виконавцям і контролеру: генератор туди не пише, щоб не підмінити їхній мапінг. */
const FORBIDDEN_TARGETS = ['.factory/**', 'control/**', '.git/**'];

function badPath(p: string): string | null {
  if (p === '' || p.startsWith('/') || p.includes('\\') || p.split('/').some((s) => s === '..' || s === '.' || s === '')) return 'шлях має бути відносним і нормалізованим';
  if (matchesAny(p, FORBIDDEN_TARGETS)) return 'шлях у службовій теці';
  return null;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Запускає набір у фіксованому порядку (як у `generators`), збирає файли й конфлікти.
 * Результат не залежить від порядку, у якому генератори закінчили б паралельно: файли відсортовані за шляхом.
 */
export async function runGenerators(
  set: GeneratorSet, inv: Inventory, srcRoot: string, base: Omit<GenCtx, 'note'>,
): Promise<GenerationResult> {
  const conflicts: Conflict[] = [];
  const known = new Set(inv.files.map((f) => f.path));
  const byPath = new Map<string, { file: GeneratedFile; generator: string }>();
  const perGenerator: Record<string, number> = {};
  for (const g of set.generators) {
    const ctx: GenCtx = { ...base, note: (n) => conflicts.push({ kind: 'note', generator: n.generator, ...(n.source === undefined ? {} : { source: n.source }), message: n.message }) };
    const out = await g.generate(inv, srcRoot, ctx);
    perGenerator[g.id] = out.length;
    for (const f of out) {
      const why = badPath(f.path);
      if (why !== null) { conflicts.push({ kind: 'bad-path', generator: g.id, path: f.path, message: why }); continue; }
      const missing = f.from.filter((s) => !known.has(s));
      if (missing.length > 0) conflicts.push({ kind: 'unknown-source', generator: g.id, path: f.path, message: `from вказує на файли, яких немає в інвентарі: ${missing.join(', ')}` });
      const prev = byPath.get(f.path);
      if (prev !== undefined) {
        conflicts.push({ kind: 'path-collision', generator: g.id, path: f.path, message: `шлях уже створив ${prev.generator}${prev.file.content === f.content ? ' (вміст однаковий)' : ' з іншим вмістом'}` });
        continue;
      }
      byPath.set(f.path, { file: f, generator: g.id });
    }
  }
  const files = [...byPath.values()].map((x) => x.file).sort((a, b) => cmp(a.path, b.path));
  return { files, conflicts, perGenerator };
}

export interface MappedResult { readonly rows: readonly MappingRow[]; readonly mapped: number; readonly conflicts: readonly Conflict[] }

/**
 * Проставляє `target` у рядках `generated`. Рядок `generated`, для якого жоден генератор нічого не створив, це конфлікт:
 * інакше GM вважав би файл перенесеним, а в цілі його немає.
 */
export function applyGenerated(rows: readonly MappingRow[], files: readonly GeneratedFile[]): MappedResult {
  const targets = new Map<string, string[]>();
  for (const f of files) for (const s of f.from) (targets.get(s) ?? targets.set(s, []).get(s)!).push(f.path);
  const conflicts: Conflict[] = []; let mapped = 0;
  const out = rows.map((r): MappingRow => {
    if (r.mode !== 'generated') return r;
    const t = targets.get(r.source);
    if (t === undefined) { conflicts.push({ kind: 'no-output', source: r.source, message: 'рядок generated, а жоден генератор не створив із нього файл' }); return r; }
    mapped++;
    return { ...r, target: [...new Set(t)].sort(cmp) };
  });
  return { rows: out, mapped, conflicts };
}

/** Рядок для стислого виводу стадії: числа, які читає людина. */
export const foundationSummary = (generated: number, mapped: number, conflicts: number): string => `generated=${generated} mapped=${mapped} conflicts=${conflicts}`;
