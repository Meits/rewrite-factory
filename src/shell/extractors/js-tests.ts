import { createHash } from 'node:crypto';
import { countAssertions } from '../../core/ported-tests.ts';
import type { ExtractedTest, TestExtractor } from './types.ts';

const CALL = /^(test|it)(?:\.(skip|todo|only))?\s*\(/;
const REGEX_PREV = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);

/** Кінець рядкового/шаблонного літерала, що починається в i; значення першого аргументу повертається для простих рядків. */
function skipString(src: string, i: number): number {
  const q = src[i]!;
  for (let j = i + 1; j < src.length; j++) {
    const c = src[j]!;
    if (c === '\\') { j++; continue; }
    if (c === q) return j + 1;
    if (q !== '`' && c === '\n') return j;
  }
  return src.length;
}

/** Пропуск коментаря або літерала в i; повертає нову позицію або i, якщо тут не вони. `prev` = останній значущий символ (відрізняє регекс від ділення). */
function skipNonCode(src: string, i: number, prev: string): number {
  const c = src[i]!;
  if (c === '/' && src[i + 1] === '/') { const e = src.indexOf('\n', i); return e < 0 ? src.length : e; }
  if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); return e < 0 ? src.length : e + 2; }
  if (c === '"' || c === "'" || c === '`') return skipString(src, i);
  if (c === '/' && (prev === '' || REGEX_PREV.has(prev))) {
    for (let j = i + 1; j < src.length; j++) {
      const d = src[j]!;
      if (d === '\\') { j++; continue; }
      if (d === '[') { while (j < src.length && src[j] !== ']') { if (src[j] === '\\') j++; j++; } continue; }
      if (d === '/') return j + 1;
      if (d === '\n') return i;
    }
  }
  return i;
}

/** Позиція дужки, що закриває відкриту в `open` (src[open] === '('). */
function matchParen(src: string, open: number): number {
  let depth = 0; let prev = '';
  for (let i = open; i < src.length;) {
    const j = skipNonCode(src, i, prev);
    if (j !== i) { prev = 'x'; i = j; continue; }
    const c = src[i]!;
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return src.length;
}

/** Назва з першого аргументу, якщо це рядковий літерал. */
function firstArgName(src: string, open: number): string | null {
  let i = open + 1;
  while (/\s/.test(src[i] ?? '')) i++;
  const q = src[i];
  if (q !== '"' && q !== "'" && q !== '`') return null;
  const end = skipString(src, i);
  return src.slice(i + 1, end - 1).replace(/\\(.)/g, '$1');
}

const slug = (name: string): string => {
  const base = name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  // Кирилиця випадає зі слага: хеш назви тримає id унікальним і стабільним.
  const lossy = /[^\x00-\x7f]/.test(name);
  const h = createHash('sha1').update(name).digest('hex').slice(0, 6);
  return lossy || base === '' ? (base === '' ? h : `${base}-${h}`) : base;
};

export const stripExt = (rel: string): string => rel.replace(/\.[^./]+$/, '');
/** Маркер `@parity <id>` у цілі розпізнається за [\w.:-], тож шлях зводиться до цього набору. */
const fileId = (rel: string): string => stripExt(rel).replace(/\//g, '__').replace(/[^\w.-]/g, '-');

export function extractJsTests(relPath: string, src: string): ExtractedTest[] {
  const out: ExtractedTest[] = []; const seen = new Map<string, number>();
  let prev = '';
  for (let i = 0; i < src.length;) {
    const j = skipNonCode(src, i, prev);
    if (j !== i) { prev = 'x'; i = j; continue; }
    const c = src[i]!;
    if ((c === 't' || c === 'i') && !/[\w.$]/.test(src[i - 1] ?? '')) {
      const m = CALL.exec(src.slice(i, i + 24));
      if (m) {
        const open = i + m[0].length - 1;
        const name = firstArgName(src, open);
        const end = matchParen(src, open);
        if (name !== null) {
          const block = src.slice(open, end + 1);
          const base = `${fileId(relPath)}:${slug(name)}`;
          const n = (seen.get(base) ?? 0) + 1; seen.set(base, n);
          out.push({ id: n === 1 ? base : `${base}-${n}`, assertions: countAssertions(block), skipped: m[2] === 'skip' || m[2] === 'todo' || /\bskip\s*:\s*(true|['"`])|\btodo\s*:\s*(true|['"`])/.test(block.slice(0, 400)), file: relPath });
          prev = ')'; i = end + 1; continue;
        }
      }
    }
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return out;
}

export const jsTestExtractor: TestExtractor = {
  name: 'js',
  accepts: (rel) => /\.(test|spec)\.(m?[jt]s|[jt]sx|cjs)$/.test(rel),
  extract: extractJsTests,
};
