import { extractImports } from '../../core/import-graph.ts';
import type { ClassifiedTest, TestClass } from '../../sources/types.ts';
import type { ExtractedTest } from './types.ts';

export type { ClassifiedTest, TestClass } from '../../sources/types.ts';

export interface ClassifyEnv {
  /** Шлях файлу в дереві оригіналу існує. */
  exists(rel: string): boolean;
  /** Специфікатор імпорту з тестового файлу → шлях у дереві або null. */
  resolveImport(fromRel: string, spec: string): string | null;
}

const TEST_START = /(^|[^\w.$])(test|it)(?:\.(?:skip|todo|only))?\s*\(\s*['"`]/g;
const DECL = /^(?:export\s+)?(?:async\s+)?(?:const|let|var|function\*?)\s+(\w+)/gm;
const READ = /\b(?:readFileSync|readFile|readdirSync|readdir|createReadStream)\s*\(/;
const SPAWN = /\b(?:spawnSync|spawn|execFileSync|execFile|execSync|exec|fork)\s*\(/;
const DB_FILE = /from\s+['"]pg['"]|\bDATABASE_URL\b|new\s+Pool\s*\(|\bgetPool\b|(?:@|\.\.)\/lib\/db(?:\.js)?['"]/;
const DB_USE = /\b(?:pool|client|getPool|withTx|withClient|query|pg|tx|dbOk)\b|\bq\s*\(|\bsql`/;
const DOM_FILE = /react-dom|jsdom|renderToStaticMarkup|renderToString|happy-dom/;
const DOM_USE = /\brender\w*\s*\(|\bJSDOM\b|\bdocument\./;
/** Шлях до вихідників, що зустрічається рядковим літералом: `'app/app/ui.js'`, `'../lib/x.js'`, `'public/agent/a.mjs'`. */
const PATH_LITERAL = /(['"`])((?:\.{1,2}\/)*(?:(?:app|lib|scripts|db|public|docs|agent)\/[^'"`\s${}]*|(?:middleware\.js|server\.mjs|instrumentation\.js|next\.config\.mjs|package\.json|deploy\.json)))\1/g;
/** `resolve(root, 'agent', f)`: шлях зібраний із сегментів, цілого літерала немає. */
const SEGMENT_CALL = /\b(?:resolve|join)\s*\([^)]*?(['"`])(agent|app|lib|scripts|public)\1/g;
const AGENT_PATH = /^(?:\.{1,2}\/)*(?:public\/)?agent(?:\/|$)/;

const stripComments = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');

function pathsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(PATH_LITERAL)) out.add(m[2]!);
  for (const m of text.matchAll(SEGMENT_CALL)) out.add(m[2]!);
  return [...out];
}

interface Binding { readonly name: string; readonly text: string; readonly isFn: boolean }

/** Верхньорівневі оголошення файлу: у них зазвичай читається вихідник один раз, а тести лише користуються результатом. */
function topBindings(src: string, testStarts: readonly number[]): Binding[] {
  const decls = [...src.matchAll(DECL)].map((m) => ({ name: m[1]!, at: m.index!, isFn: /function/.test(m[0]) }));
  const out: Binding[] = [];
  for (let i = 0; i < decls.length; i++) {
    const d = decls[i]!;
    const nextDecl = decls[i + 1]?.at ?? src.length;
    const nextTest = testStarts.find((s) => s > d.at) ?? src.length;
    out.push({ name: d.name, text: stripComments(src.slice(d.at, Math.min(nextDecl, nextTest))), isFn: d.isFn });
  }
  return out;
}

/** Оголошення, що прямо чи через інші оголошення читає файли. */
function readerNames(bindings: readonly Binding[]): Set<string> {
  const readers = new Set(bindings.filter((b) => READ.test(b.text)).map((b) => b.name));
  for (let pass = 0; pass < 3; pass++) {
    for (const b of bindings) {
      if (readers.has(b.name)) continue;
      const body = b.text.slice(b.text.indexOf(b.name) + b.name.length);
      for (const r of readers) if (new RegExp(`\\b${r}\\b`).test(body)) { readers.add(b.name); break; }
    }
  }
  return readers;
}

const uniqSorted = (xs: Iterable<string>): string[] => [...new Set(xs)].sort();

export function classifyTestFile(rel: string, src: string, tests: readonly ExtractedTest[], env: ClassifyEnv): ClassifiedTest[] {
  const code = stripComments(src);
  const specs = extractImports(code);
  const imported = specs.map((s) => env.resolveImport(rel, s)).filter((p): p is string => p !== null);
  const importsAgent = imported.some((p) => AGENT_PATH.test(p));
  const prefixAgent = rel.split('/').pop()!.startsWith('agent-');
  const dbFile = DB_FILE.test(code); const domFile = DOM_FILE.test(code);

  const starts = [...src.matchAll(TEST_START)].map((m) => m.index! + m[1]!.length);
  const perTest = starts.length === tests.length && tests.length > 0;
  const blocks = perTest ? starts.map((s, i) => stripComments(src.slice(s, starts[i + 1] ?? src.length))) : tests.map(() => code);
  const bindings = topBindings(src, starts);
  const readers = readerNames(bindings);
  const fileWidePaths = pathsIn(code.split('\n').filter((l) => !/^\s*(?:import|export)\b.*\bfrom\b/.test(l)).join('\n'));

  return tests.map((t, i): ClassifiedTest => {
    const block = blocks[i]!;
    const used = bindings.filter((b) => (b.isFn ? new RegExp(`\\b${b.name}\\s*\\(`) : new RegExp(`\\b${b.name}\\b`)).test(block) && (readers.has(b.name) || SPAWN.test(b.text)));
    const material = [block, ...used.map((b) => b.text)].join('\n');
    const reads = READ.test(material) || used.some((b) => readers.has(b.name));
    const spawns = SPAWN.test(material);
    let paths = pathsIn(block.split('\n').filter((l) => !/^\s*(?:import|export)\b.*\bfrom\b/.test(l)).join('\n'));
    for (const b of used) paths.push(...pathsIn(b.text));
    if (paths.length === 0 && (reads || spawns)) paths = fileWidePaths;
    paths = uniqSorted(paths);
    const agentPaths = paths.filter((p) => AGENT_PATH.test(p));
    const srcPaths = paths.filter((p) => !AGENT_PATH.test(p));

    const signals: string[] = [];
    let cls: TestClass = 'behavior';
    if ((reads || spawns) && agentPaths.length > 0) { cls = 'agent'; signals.push(...agentPaths.slice(0, 3).map((p) => `${reads ? 'reads' : 'spawns'}:${p}`)); }
    else if (importsAgent) { cls = 'agent'; signals.push('imports:agent/'); }
    else if (prefixAgent && imported.length === 0) { cls = 'agent'; signals.push('prefix:agent-'); }
    else if ((reads || spawns) && srcPaths.length > 0) { cls = 'source-text'; signals.push(...srcPaths.slice(0, 3).map((p) => `${reads ? 'reads' : 'spawns'}:${p}`)); }
    else if (domFile && DOM_USE.test(block)) { cls = 'ui-dom'; signals.push('dom'); }
    else if (dbFile && DB_USE.test(block)) { cls = 'db'; signals.push('pg'); }

    const touched = new Set(imported);
    for (const p of paths) { const bare = p.replace(/^(?:\.{1,2}\/)+/, ''); if (env.exists(bare)) touched.add(bare); }
    return { id: t.id, file: rel, class: cls, assertions: t.assertions, skipped: t.skipped, signals, touches: [...touched].sort(), granularity: perTest ? 'test' : 'file' };
  });
}
