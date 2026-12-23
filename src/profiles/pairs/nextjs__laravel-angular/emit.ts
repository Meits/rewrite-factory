import type { JsLit } from '../../../sources/js-literal.ts';
import { isRef } from '../../../sources/js-literal.ts';

export const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** `identity-access` → `IdentityAccess`, `day_rollup` → `DayRollup`. */
export const studly = (s: string): string => s.split(/[^A-Za-z0-9]+/).filter((x) => x !== '').map((x) => x[0]!.toUpperCase() + x.slice(1)).join('');

const phpStr = (s: string): string => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/** Літерал PHP: масиви з відступом у 4 пробіли, ключі в порядку джерела. Значення без JSON-образу (undefined, функції) сюди не потрапляють. */
export function phpValue(v: unknown, depth = 0): string {
  const pad = '    '.repeat(depth + 1); const end = '    '.repeat(depth);
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'string') return phpStr(v);
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (Array.isArray(v)) return v.length === 0 ? '[]' : `[\n${v.map((x) => `${pad}${phpValue(x, depth + 1)},`).join('\n')}\n${end}]`;
  const e = Object.entries(v as Record<string, unknown>);
  return e.length === 0 ? '[]' : `[\n${e.map(([k, x]) => `${pad}${phpStr(k)} => ${phpValue(x, depth + 1)},`).join('\n')}\n${end}]`;
}

export const phpFile = (body: string): string => `<?php\n\ndeclare(strict_types=1);\n\n${body}\n`;

export const tsJson = (v: unknown): string => JSON.stringify(v, null, 2);

/** Ref у літералі → значення з відомих констант, інакше `{ rule }`: перевірку пише власник логіки, а не генератор. */
export function resolveLit(v: JsLit, consts: Readonly<Record<string, unknown>>): unknown {
  if (isRef(v)) { const c = consts[v.$ref]; return c !== undefined ? c : { rule: v.$ref }; }
  if (Array.isArray(v)) return v.map((x) => resolveLit(x, consts));
  if (v !== null && typeof v === 'object' && '$either' in v) {
    const both = (v.$either as JsLit[]).flatMap((x) => { const r = resolveLit(x, consts); return Array.isArray(r) ? r : [r]; });
    return [...new Set(both.map((x) => JSON.stringify(x)))].map((x) => JSON.parse(x) as unknown);
  }
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolveLit(x as JsLit, consts)]));
  return v;
}

export const hasEither = (v: JsLit | undefined): boolean => typeof v === 'object' && v !== null && (Array.isArray(v) ? v.some(hasEither) : '$either' in v || Object.values(v).some((x) => hasEither(x as JsLit)));

export const hasRule = (v: unknown): boolean => typeof v === 'object' && v !== null && (Array.isArray(v) ? v.some(hasRule) : 'rule' in v || Object.values(v).some(hasRule));

export const GENERATED_TS = '// Згенеровано фабрикою з оригіналу; змінюється лише регенерацією.\n';
