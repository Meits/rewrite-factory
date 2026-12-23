import type { Generator, GeneratedFile } from '../../../core/generator.ts';
import { cmp, phpFile, studly } from './emit.ts';

export interface Column { readonly name: string; readonly type: string; readonly notNull: boolean }
export interface TableDef { readonly name: string; readonly columns: readonly Column[]; readonly primaryKey: readonly string[] }

const COL = /^\s+("?[\w$]+"?)\s+(.+?)(?:,)?$/;

/** Таблиці зі `pg_dump --schema-only`: колонки з CREATE TABLE і первинні ключі з ALTER TABLE … PRIMARY KEY. */
export function parseSchema(sql: string): TableDef[] {
  const tables = new Map<string, { columns: Column[]; pk: string[] }>();
  const lines = sql.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^CREATE TABLE (?:public\.)?"?([\w$]+)"? \($/.exec(lines[i]!);
    if (m === null) continue;
    const cols: Column[] = [];
    for (i++; i < lines.length && !/^\)/.test(lines[i]!); i++) {
      const c = COL.exec(lines[i]!);
      if (c === null || /^(CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE|LIKE)\b/i.test(c[1]!)) continue;
      const rest = c[2]!;
      const type = rest.replace(/\s+(NOT NULL|NULL|DEFAULT|GENERATED|COLLATE|CONSTRAINT)\b.*$/i, '').trim();
      cols.push({ name: c[1]!.replace(/"/g, ''), type, notNull: /\bNOT NULL\b/.test(rest) });
    }
    tables.set(m[1]!, { columns: cols, pk: [] });
  }
  for (const m of sql.matchAll(/ALTER TABLE ONLY (?:public\.)?"?([\w$]+)"?\s+ADD CONSTRAINT \S+ PRIMARY KEY \(([^)]+)\)/g)) {
    const t = tables.get(m[1]!);
    if (t !== undefined) t.pk = m[2]!.split(',').map((x) => x.trim().replace(/"/g, ''));
  }
  return [...tables].map(([name, t]) => ({ name, columns: t.columns, primaryKey: t.pk })).sort((a, b) => cmp(a.name, b.name));
}

export function castOf(type: string): string | null {
  const t = type.toLowerCase();
  if (/^(smallint|integer|bigint|int2|int4|int8|serial|bigserial)$/.test(t)) return 'integer';
  if (t === 'boolean') return 'boolean';
  if (/^(real|double precision)$/.test(t)) return 'float';
  const n = /^numeric\(\d+,\s*(\d+)\)$/.exec(t); if (n !== null) return `decimal:${n[1]}`;
  if (/^(json|jsonb)$/.test(t)) return 'array';
  if (t === 'date') return 'date';
  if (/^timestamp/.test(t)) return 'datetime';
  return null;
}

/** Ключові слова PHP не можуть бути іменем класу (таблиця `break` дала б `final class Break`). */
const PHP_RESERVED = new Set(['abstract', 'and', 'array', 'as', 'break', 'callable', 'case', 'catch', 'class', 'clone', 'const', 'continue', 'declare', 'default', 'do', 'echo', 'else', 'elseif', 'empty', 'enddeclare', 'endfor', 'endforeach', 'endif', 'endswitch', 'endwhile', 'enum', 'eval', 'exit', 'extends', 'final', 'finally', 'fn', 'for', 'foreach', 'function', 'global', 'goto', 'if', 'implements', 'include', 'instanceof', 'insteadof', 'interface', 'isset', 'list', 'match', 'namespace', 'new', 'or', 'print', 'private', 'protected', 'public', 'readonly', 'require', 'return', 'static', 'switch', 'throw', 'trait', 'try', 'unset', 'use', 'var', 'while', 'xor', 'yield', 'int', 'float', 'bool', 'string', 'true', 'false', 'null', 'void', 'iterable', 'object', 'mixed', 'never', 'self', 'parent']);

/** `employees` → `Employee`, `day_rollup` → `DayRollup`, `status` → `Status`, `entries` → `Entry`. */
export function modelName(table: string): string {
  const parts = table.split('_'); const last = parts.pop()!;
  const one = /ies$/.test(last) ? last.slice(0, -3) + 'y' : /(ss|us|is)$/.test(last) ? last : /(sses|xes|ches|shes)$/.test(last) ? last.slice(0, -2) : /s$/.test(last) ? last.slice(0, -1) : last;
  const name = studly([...parts, one].join('_'));
  return PHP_RESERVED.has(name.toLowerCase()) ? `${name}Record` : name;
}

const q = (s: string): string => `'${s.replace(/'/g, "\\'")}'`;

export function modelSource(ctxDir: string, cls: string, t: TableDef): string {
  const cols = new Map(t.columns.map((c) => [c.name, c]));
  const pk = t.primaryKey.length === 1 ? t.primaryKey[0]! : null;
  const pkType = pk === null ? null : (cols.get(pk)?.type ?? '').toLowerCase();
  const intKey = pkType !== null && castOf(pkType) === 'integer';
  const casts = t.columns.flatMap((c) => { const k = castOf(c.type); return k === null || c.name === pk ? [] : [`${q(c.name)} => ${q(k)}`]; });
  const stamps = cols.has('created_at') && cols.has('updated_at');
  const body: string[] = [`    protected $table = ${q(t.name)};`];
  body.push(`    protected $primaryKey = ${pk === null ? 'null' : q(pk)};`);
  if (!intKey) body.push('    public $incrementing = false;');
  if (pk !== null && !intKey) body.push("    protected $keyType = 'string';");
  body.push(`    public $timestamps = ${stamps ? 'true' : 'false'};`);
  body.push('    /** @var list<string> */\n    protected $guarded = [];');
  if (casts.length > 0) body.push(`    /** @var array<string, string> */\n    protected $casts = [\n${casts.map((c) => `        ${c},`).join('\n')}\n    ];`);
  return phpFile(`namespace App\\${ctxDir}\\Infrastructure\\Persistence;\n\nuse Illuminate\\Database\\Eloquent\\Model;\n\nfinal class ${cls} extends Model\n{\n${body.join('\n\n')}\n}`);
}

export const models: Generator = {
  id: 'models',
  kinds: ['migration'],
  async generate(inv, _srcRoot, ctx) {
    const tables = parseSchema(ctx.schemaSql);
    const owner = new Map(ctx.contexts.tables.map((t) => [t.table, t.context]));
    const from = inv.files.filter((f) => f.kind === 'migration').map((f) => f.path).sort(cmp);
    const out: GeneratedFile[] = []; const seen = new Map<string, string>();
    for (const t of tables) {
      let c = owner.get(t.name);
      if (c === undefined) { c = ctx.contexts.fallback; ctx.note({ generator: 'models', source: t.name, message: `таблицю не віднесено до контексту, взято fallback ${c}` }); }
      const cls = modelName(t.name); const dir = studly(c);
      const path = `api/app/${dir}/Infrastructure/Persistence/${cls}.php`;
      if (seen.has(path)) { ctx.note({ generator: 'models', source: t.name, message: `ім'я моделі ${cls} збігається з таблицею ${seen.get(path)}` }); continue; }
      seen.set(path, t.name);
      if (t.primaryKey.length > 1) ctx.note({ generator: 'models', source: t.name, message: `складений ключ (${t.primaryKey.join(', ')}): Eloquent його не підтримує, $primaryKey = null` });
      out.push({ path, content: modelSource(dir, cls, t), from });
    }
    return out;
  },
};
