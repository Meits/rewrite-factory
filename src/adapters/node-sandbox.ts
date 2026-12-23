import { execFile } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { extractImports } from '../core/import-graph.ts';
import type { Inventory } from '../core/inventory.ts';
import type { SourceProfile } from '../sources/types.ts';

/**
 * Виконується в дочірньому процесі під `--permission`: читання лише файлів із замикання імпортів модуля,
 * без запису, дочірніх процесів і воркерів. Розв'язання імпортів бере готову карту (її побудував інвентар),
 * а не файлову систему: розширення й аліас `@/` у модулях оригіналу Node сам не розуміє.
 */
const RUNNER = `
import { registerHooks } from 'node:module';
const map = JSON.parse(process.env.FACTORY_RESOLVE ?? '{}');
registerHooks({ resolve(spec, ctx, next) { return next(map[ctx.parentURL + '\\0' + spec] ?? spec, ctx); } });
const ns = await import(process.argv[1]);
const dropped = [];
const text = JSON.stringify(ns, function (k, v) {
  if (typeof v === 'function') { if (this !== ns) dropped.push(k); return undefined; }
  if (v instanceof Set) return [...v];
  return v;
});
process.stdout.write(JSON.stringify({ exports: JSON.parse(text), dropped }));
`;

export type EvalModule = (rel: string) => Promise<Readonly<Record<string, unknown>>>;

export interface SandboxResult { readonly exports: Readonly<Record<string, unknown>>; readonly dropped: readonly string[] }

function exec(args: readonly string[], env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, { env: { PATH: process.env.PATH ?? '', ...env }, maxBuffer: 256 * 1024 * 1024, timeout: 60_000 }, (e, out, err) => {
      if (e !== null) reject(new Error(`пісочниця: ${err.trim().split('\n').slice(0, 6).join(' | ') || e.message}`));
      else resolve(out);
    });
  });
}

export function makeEvalModule(srcRoot: string, inv: Inventory, profile: SourceProfile, onDropped?: (rel: string, names: readonly string[]) => void): EvalModule {
  const byPath = new Map(inv.files.map((f) => [f.path, f]));
  const known = new Set(byPath.keys());
  const cache = new Map<string, Promise<Readonly<Record<string, unknown>>>>();
  let real = srcRoot;
  const url = (rel: string): string => pathToFileURL(join(real, rel)).href;

  async function run(rel: string): Promise<Readonly<Record<string, unknown>>> {
    // Модель дозволів перевіряє реальні шляхи: симлінк у каталозі (macOS: /var → /private/var) інакше дає відмову ще до першого import.
    real = await realpath(srcRoot);
    if (!known.has(rel)) throw new Error(`модуля немає в інвентарі: ${rel}`);
    const closure = new Set<string>(); const stack = [rel];
    while (stack.length > 0) {
      const p = stack.pop()!;
      if (closure.has(p)) continue;
      closure.add(p);
      stack.push(...(byPath.get(p)?.imports ?? []));
    }
    const resolveMap: Record<string, string> = {};
    for (const p of [...closure].sort()) {
      for (const spec of extractImports(await readFile(join(real, p), 'utf8'))) {
        const hit = profile.resolveImport(p, spec, (x) => known.has(x));
        if (hit !== null) resolveMap[`${url(p)}\0${spec}`] = url(hit);
      }
    }
    const allow = [...closure].sort().map((p) => `--allow-fs-read=${join(real, p)}`);
    const out = await exec(['--input-type=module', '--permission', ...allow, '-e', RUNNER, url(rel)], { FACTORY_RESOLVE: JSON.stringify(resolveMap) });
    const r = JSON.parse(out) as SandboxResult;
    if (r.dropped.length > 0) onDropped?.(rel, r.dropped);
    return r.exports;
  }
  return (rel) => cache.get(rel) ?? cache.set(rel, run(rel)).get(rel)!;
}
