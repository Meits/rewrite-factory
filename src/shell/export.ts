import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, statfs, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { run } from '../adapters/exec.ts';
import { buildComponents } from '../adapters/stack-runner.ts';
import { countByClass, readDebts, type Debt } from '../core/debts.ts';
import type { StackComponent, TargetProfile } from '../gates/context.ts';

export interface ExportOpts {
  readonly runDir: string;
  readonly to: string;
  readonly gitSha?: string;
  readonly profile: TargetProfile;
  readonly skipBuild?: boolean;
  readonly now?: () => Date;
}

export interface ExportResult {
  readonly ok: boolean;
  readonly dir: string;
  readonly gitSha: string;
  readonly files: number;
  readonly reportPath: string;
  readonly failures: readonly string[];
}

/** Відмова ще до будь-якого запису: теку призначення не створено, нічого не змінено. */
export class ExportRefused extends Error {}

export const DEFAULT_EXPORT_EXCLUDE: readonly string[] = ['.factory/**', 'docs/tasks/**', '**/*.agent-metrics.tsv'];
/** Теки з крапкою в корені, які є частиною коду (правило C1); усі інші кореневі теки з крапкою не експортуються. */
const ROOT_DOT_KEEP: ReadonlySet<string> = new Set(['.gitignore', '.editorconfig', '.gitattributes']);
const TREE_DIR = 'target';
const MIN_FREE_EXTRA = 100 * 1024 * 1024;
const MAX_SCAN_BYTES = 1024 * 1024;

const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false);

// ───────────────────────── git

interface GitOut { readonly code: number | null; readonly out: Buffer; readonly err: string }

function git(cwd: string, args: readonly string[], o: { input?: Buffer | string; env?: NodeJS.ProcessEnv } = {}): Promise<GitOut> {
  return new Promise((resolveP) => {
    const p = spawn('git', ['-c', 'core.quotepath=off', ...args], { cwd, env: { ...process.env, ...o.env } });
    const chunks: Buffer[] = []; let err = '';
    p.stdout.on('data', (d: Buffer) => chunks.push(d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => resolveP({ code: -1, out: Buffer.alloc(0), err: String(e) }));
    p.on('close', (code) => resolveP({ code, out: Buffer.concat(chunks), err }));
    p.stdin.on('error', () => { /* процес завершився раніше, ніж прочитав усе */ });
    p.stdin.end(o.input);
  });
}

async function gitOk(cwd: string, args: readonly string[], o: { input?: Buffer | string; env?: NodeJS.ProcessEnv } = {}): Promise<Buffer> {
  const r = await git(cwd, args, o);
  if (r.code !== 0) throw new Error(`git ${args[0]} завершився з кодом ${r.code}: ${r.err.trim().slice(0, 300)}`);
  return r.out;
}

interface TreeEntry { readonly mode: string; readonly type: string; readonly sha: string; readonly size: number; readonly path: string }

async function listTree(repo: string, sha: string): Promise<TreeEntry[]> {
  const out = (await gitOk(repo, ['ls-tree', '-r', '-l', '-z', '--full-tree', sha])).toString('utf8');
  const entries: TreeEntry[] = [];
  for (const rec of out.split('\0')) {
    if (rec === '') continue;
    const m = /^(\d+) (\w+) ([0-9a-f]+) +(\S+)\t([\s\S]+)$/.exec(rec);
    if (m === null) throw new Error(`не розібрано запис ls-tree: ${rec.slice(0, 80)}`);
    entries.push({ mode: m[1]!, type: m[2]!, sha: m[3]!, size: m[4] === '-' ? 0 : Number(m[4]), path: m[5]! });
  }
  return entries;
}

/** Блоби читаються сирими (cat-file), без фільтрів і без `export-ignore`, на відміну від `git archive`. */
async function extractEntries(repo: string, entries: readonly TreeEntry[], dest: string): Promise<void> {
  const BATCH = 200;
  for (let i = 0; i < entries.length; i += BATCH) {
    const slice = entries.slice(i, i + BATCH);
    const buf = await gitOk(repo, ['cat-file', '--batch'], { input: slice.map((e) => e.sha).join('\n') + '\n' });
    let pos = 0;
    for (const e of slice) {
      const nl = buf.indexOf(0x0a, pos);
      const header = buf.subarray(pos, nl).toString('utf8');
      const m = /^([0-9a-f]+) (\w+) (\d+)$/.exec(header);
      if (m === null || m[1] !== e.sha) throw new Error(`cat-file: несподіваний заголовок «${header}» для ${e.path}`);
      const size = Number(m[3]);
      const content = buf.subarray(nl + 1, nl + 1 + size);
      pos = nl + 1 + size + 1;
      const target = join(dest, e.path);
      await mkdir(dirname(target), { recursive: true });
      if (e.mode === '120000') await symlink(content.toString('utf8'), target);
      else { await writeFile(target, content); await chmod(target, e.mode === '100755' ? 0o755 : 0o644); }
    }
  }
}

// ───────────────────────── глоби й виключення

export function globToRegExp(g: string): RegExp {
  let r = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === '*') {
      if (g[i + 1] === '*') { i++; if (g[i + 1] === '/') { i++; r += '(?:.*/)?'; } else r += '.*'; } else r += '[^/]*';
    } else if (c === '?') r += '[^/]';
    else r += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${r}$`);
}

/** Правило, за яким файл виключено з експорту, або undefined. */
export function excludedBy(path: string, globs: readonly string[]): string | undefined {
  for (const g of globs) if (globToRegExp(g).test(path)) return g;
  const first = path.split('/')[0]!;
  if (path.includes('/') && first.startsWith('.') && !ROOT_DOT_KEEP.has(first)) return 'коренева тека з крапкою';
  return undefined;
}

// ───────────────────────── призначення

const inside = (child: string, parent: string): boolean => {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

async function realpathLoose(p: string): Promise<string> {
  const abs = resolve(p); const rest: string[] = []; let cur = abs;
  for (;;) {
    try { return join(await realpath(cur), ...rest.reverse()); } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      rest.push(basename(cur)); cur = parent;
    }
  }
}

async function checkDestination(to: string, runDir: string, sizeBytes: number): Promise<string> {
  if (!isAbsolute(to)) throw new ExportRefused(`--to має бути абсолютним шляхом: ${to}`);
  const dest = await realpathLoose(to);
  const run0 = await realpathLoose(runDir);
  const factoryRoot = await realpathLoose(join(import.meta.dirname, '..', '..'));
  const runsDir = dirname(run0);
  if (inside(dest, factoryRoot)) throw new ExportRefused(`тека призначення всередині теки фабрики (${factoryRoot}): ${dest}`);
  if (inside(dest, run0) || (basename(runsDir) === 'runs' && inside(dest, runsDir))) throw new ExportRefused(`тека призначення всередині runs/ або теки прогону: ${dest}`);
  if (inside(run0, dest)) throw new ExportRefused(`тека прогону лежить усередині теки призначення: ${dest}`);
  const st = await lstat(dest).catch(() => undefined);
  if (st !== undefined) {
    if (!st.isDirectory()) throw new ExportRefused(`тека призначення існує і не є текою: ${dest}`);
    const content = await readdir(dest);
    if (content.length > 0) throw new ExportRefused(`тека призначення не порожня (${content.length} записів): ${dest}`);
  }
  let anc = dest;
  while (!(await exists(anc))) anc = dirname(anc);
  const fs = await statfs(anc);
  const free = Number(fs.bavail) * Number(fs.bsize);
  const need = sizeBytes * 2 + MIN_FREE_EXTRA;
  if (free < need) throw new ExportRefused(`мало вільного місця в ${anc}: ${free} байт, потрібно щонайменше ${need}`);
  return dest;
}

// ───────────────────────── обхід, звірка

async function walkFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const ents = await readdir(root, { recursive: true, withFileTypes: true });
  for (const e of ents) if (!e.isDirectory()) out.push(relative(root, join(e.parentPath, e.name)));
  return out.sort();
}

interface Verification { readonly missing: string[]; readonly extra: string[]; readonly badHash: string[]; readonly badMode: string[]; readonly checked: number }

async function verifyTree(repo: string, dest: string, expected: readonly TreeEntry[]): Promise<Verification> {
  const have = new Set(await walkFiles(dest));
  const want = new Map(expected.map((e) => [e.path, e]));
  const missing = [...want.keys()].filter((p) => !have.has(p));
  const extra = [...have].filter((p) => !want.has(p));
  const badHash: string[] = []; const badMode: string[] = [];
  const regular = expected.filter((e) => have.has(e.path) && e.mode !== '120000');
  if (regular.length > 0) {
    const out = (await gitOk(repo, ['hash-object', '--no-filters', '--stdin-paths'], { input: regular.map((e) => join(dest, e.path)).join('\n') + '\n' })).toString('utf8').trim().split('\n');
    regular.forEach((e, i) => { if (out[i] !== e.sha) badHash.push(e.path); });
    for (const e of regular) {
      const exec = ((await lstat(join(dest, e.path))).mode & 0o111) !== 0;
      if (exec !== (e.mode === '100755')) badMode.push(e.path);
    }
  }
  for (const e of expected.filter((x) => x.mode === '120000' && have.has(x.path))) {
    const blob = (await gitOk(repo, ['cat-file', 'blob', e.sha])).toString('utf8');
    if ((await readlink(join(dest, e.path)).catch(() => undefined)) !== blob) badHash.push(e.path);
  }
  return { missing, extra, badHash, badMode, checked: expected.length };
}

// ───────────────────────── .gitignore

const normRule = (l: string): string => l.trim().replace(/^\//, '').replace(/\/$/, '');

interface Change { readonly file: string; readonly created: boolean; readonly added: readonly string[] }

async function appendLines(dest: string, rel: string, header: string, lines: readonly string[]): Promise<Change | undefined> {
  const f = join(dest, rel);
  const old = await readFile(f, 'utf8').catch(() => undefined);
  const present = new Set((old ?? '').split('\n').map(normRule).filter((l) => l !== '' && !l.startsWith('#')));
  const add = lines.filter((l) => !present.has(normRule(l)));
  if (add.length === 0) return undefined;
  const base = old === undefined ? '' : old.endsWith('\n') || old === '' ? old : old + '\n';
  await mkdir(dirname(f), { recursive: true });
  await writeFile(f, `${base}${base === '' ? '' : '\n'}${header}\n${add.join('\n')}\n`);
  return { file: rel, created: old === undefined, added: add };
}

const ROOT_IGNORE_BASE: readonly string[] = ['.DS_Store', '.idea/', '.vscode/', '*.log'];

function ignoreRulesFor(profile: TargetProfile): { readonly root: readonly string[]; readonly byDir: ReadonlyMap<string, readonly string[]> } {
  const comps = profile.components ?? [];
  const caches = profile.toolCaches ?? [];
  const byDir = new Map<string, string[]>();
  const root: string[] = [];
  for (const c of comps) {
    const rules = new Set<string>();
    if (c.deps !== undefined) rules.add(`${c.deps.dir}/`);
    if (c.outputDir !== undefined) rules.add(`${c.outputDir}/`);
    for (const d of profile.dependencyDirs ?? []) rules.add(`${d}/`);
    if (c.deps?.dir === 'vendor') {
      rules.add('.phpstan-tmp/'); rules.add('.env');
      // phpstan запускається з sys_temp_dir=../.phpstan-tmp, тож кеш лягає і в корінь репозиторію
      root.push('.phpstan-tmp/');
    }
    const prefix = `${c.dir}/`;
    for (const t of caches) if (t.startsWith(prefix)) rules.add(t.slice(prefix.length));
    byDir.set(c.dir, [...rules]);
  }
  for (const t of caches) if (!comps.some((c) => t.startsWith(`${c.dir}/`))) root.push(t);
  return { root, byDir };
}

async function ensureIgnoreRules(dest: string, profile: TargetProfile): Promise<Change[]> {
  const { root, byDir } = ignoreRulesFor(profile);
  const changes: Change[] = [];
  const header = '# Додано експортом фабрики: кеші й залежності, які не мають потрапляти в git';
  const rootExists = await exists(join(dest, '.gitignore'));
  const rootLines = rootExists ? root : [...ROOT_IGNORE_BASE, ...root];
  const r = await appendLines(dest, '.gitignore', header, rootLines);
  if (r !== undefined) changes.push(r);
  for (const [dir, rules] of byDir) {
    const c = await appendLines(dest, join(dir, '.gitignore'), header, rules);
    if (c !== undefined) changes.push(c);
  }
  return changes;
}

// ───────────────────────── .env.example

const ENV_CALL = /\benv\(\s*(['"])([A-Z][A-Z0-9_]*)\1\s*(,|\))/g;

async function envKeysWithoutDefault(dir: string): Promise<Map<string, string>> {
  const keys = new Map<string, string>();
  for (const sub of ['config', 'app']) {
    const root = join(dir, sub);
    if (!(await exists(root))) continue;
    for (const rel of await walkFiles(root)) {
      if (!rel.endsWith('.php')) continue;
      const text = await readFile(join(root, rel), 'utf8').catch(() => '');
      for (const m of text.matchAll(ENV_CALL)) if (m[3] === ')' && !keys.has(m[2]!)) keys.set(m[2]!, `${sub}/${rel}`);
    }
  }
  return keys;
}

interface EnvResult { readonly changes: Change[]; readonly notes: string[] }

async function completeEnvExample(dest: string, comps: readonly StackComponent[], dbEngine: string | undefined): Promise<EnvResult> {
  const changes: Change[] = []; const notes: string[] = [];
  for (const c of comps) {
    const dir = join(dest, c.dir);
    if (!(await exists(join(dir, 'artisan')))) continue;
    const rel = join(c.dir, '.env.example');
    const text = await readFile(join(dest, rel), 'utf8').catch(() => undefined);
    const have = new Set((text ?? '').split('\n').map((l) => /^\s*([A-Z][A-Z0-9_]*)\s*=/.exec(l)?.[1]).filter((k): k is string => k !== undefined));
    const missing = [...(await envKeysWithoutDefault(dir))].filter(([k]) => !have.has(k)).sort(([a], [b]) => a.localeCompare(b));
    if (missing.length > 0) {
      const base = text === undefined ? '' : text.endsWith('\n') ? text : text + '\n';
      await writeFile(join(dest, rel), `${base}\n# Додано експортом: ключі, які читає код без значення за замовчуванням; значення задає розробник\n${missing.map(([k]) => `${k}=`).join('\n')}\n`);
      changes.push({ file: rel, created: text === undefined, added: missing.map(([k, from]) => `${k}= (читає ${from})`) });
    }
    const db = /^\s*DB_CONNECTION\s*=\s*(\S+)/m.exec(text ?? '')?.[1];
    if (dbEngine === 'postgres' && db !== undefined && db !== 'pgsql') notes.push(`${rel}: DB_CONNECTION=${db}, а продукт працює на PostgreSQL (pgsql); значення не змінено, виправ вручну`);
  }
  return { changes, notes };
}

// ───────────────────────── скан секретів

const SKIP_SCAN = /(?:^|\/)(?:tests?|__tests__|fixtures?|node_modules|vendor)\/|\.(?:spec|test)\.[a-z]+$|(?:^|\/)(?:composer\.lock|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$|\.lock$|\.min\.(?:js|css)$|(?:^|\/)\.env(?:\.[\w.-]+)?\.example$|\.example$/i;
const KW = '(?:pass(?:word|wd)?|secret|token|api[_-]?key|private[_-]?key|auth[_-]?key|access[_-]?key)';
const QUOTED = new RegExp(`(["']?)([A-Za-z0-9_.\\-]*${KW}[A-Za-z0-9_.\\-]*)\\1\\s*(?:=>|=|:)\\s*(["'])([^"'\\s$\\{\\}()<>\\\\|]{6,})\\3`, 'i');
const ENVLINE = new RegExp(`^\\s*(?:export\\s+)?([A-Za-z0-9_]*${KW}[A-Za-z0-9_]*)\\s*[=:]\\s*([^\\s#"'$\\{<][^\\s#]{3,})`, 'i');
const PRIVATE_KEY = /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/;
const TOKEN_PREFIX = /\b(?:AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{30,}|glpat-[A-Za-z0-9_-]{20,}|xox[bp]-[A-Za-z0-9-]{20,}|sk-[A-Za-z0-9]{24,})\b/;
const PLACEHOLDER = /^(?:x+|\*+|changeme|change[-_]?me|example|your[-_]|null|none|true|false|secret|password|token|todo|dummy|test)/i;
// Секрет майже завжди має цифри або змішаний набір символів; слово, константа чи переклад (літери, не-ASCII) секретом не є.
const looksLikeIdentifier = (v: string): boolean => /^[A-Za-z_.\-]+$/.test(v) || /[^\x20-\x7e]/.test(v);

export function scanSecrets(path: string, text: string): string[] {
  const hits: string[] = [];
  const envLike = /(?:^|\/)\.env(?:\.[\w.-]+)?$/.test(path) || /\.(?:sh|ini|ya?ml)$/.test(path);
  text.split('\n').forEach((line, i) => {
    const where = `${path}:${i + 1}`;
    if (PRIVATE_KEY.test(line)) { hits.push(`${where}: приватний ключ`); return; }
    if (TOKEN_PREFIX.test(line)) { hits.push(`${where}: токен відомого формату`); return; }
    const q = QUOTED.exec(line);
    if (q !== null && !looksLikeIdentifier(q[4]!) && !PLACEHOLDER.test(q[4]!)) { hits.push(`${where}: присвоєння значення ключу «${q[2]}»`); return; }
    if (envLike) {
      const e = ENVLINE.exec(line);
      if (e !== null && !PLACEHOLDER.test(e[2]!)) hits.push(`${where}: непорожнє значення ключа «${e[1]}»`);
    }
  });
  return hits;
}

async function scanTree(dest: string, entries: readonly TreeEntry[]): Promise<string[]> {
  const hits: string[] = [];
  for (const e of entries) {
    if (e.mode === '120000' || e.size > MAX_SCAN_BYTES || SKIP_SCAN.test(e.path)) continue;
    const buf = await readFile(join(dest, e.path)).catch(() => undefined);
    if (buf === undefined || buf.subarray(0, 8000).includes(0)) continue;
    hits.push(...scanSecrets(e.path, buf.toString('utf8')));
  }
  return hits;
}

// ───────────────────────── збірка в тимчасовій копії

interface Check { readonly id: string; readonly status: 'ok' | 'fail' | 'skipped' | 'info'; readonly details: string }

const tailOf = (s: string): string => s.trim().split('\n').slice(-6).join(' | ').slice(0, 600);

function gitEnv(gitDir: string, workTree: string, xdg: string): NodeJS.ProcessEnv {
  return { GIT_DIR: gitDir, GIT_WORK_TREE: workTree, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: xdg };
}

/** Збірка і перевірки йдуть у копії: тека експорту лишається без залежностей і артефактів, а «git status чистий» міряється тимчасовим GIT_DIR поза нею. */
async function buildChecks(dest: string, profile: TargetProfile): Promise<{ checks: Check[]; failures: string[] }> {
  const checks: Check[] = []; const failures: string[] = [];
  const fail = (id: string, details: string): void => { checks.push({ id, status: 'fail', details }); failures.push(`${id}: ${details}`); };
  const comps = profile.components;
  if (comps === undefined || comps.length === 0) {
    checks.push({ id: '2.4 збірка і тести', status: 'skipped', details: 'профіль без components' });
    return { checks, failures };
  }
  const work = await mkdtemp(join(tmpdir(), 'export-build-'));
  try {
    const copy = join(work, 'tree'); const gitDir = join(work, 'gitdir'); const xdg = join(work, 'xdg');
    await mkdir(xdg, { recursive: true });
    await cp(dest, copy, { recursive: true, verbatimSymlinks: true });
    const env = gitEnv(gitDir, copy, xdg);
    await gitOk(copy, ['init', '-q'], { env });
    await gitOk(copy, ['add', '-A'], { env });
    // Базовий коміт: далі `git status` показує лише те, що зʼявилось або змінилось після збірки, а не весь експорт як «додане».
    await gitOk(copy, ['-c', 'user.name=export', '-c', 'user.email=export@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'експорт'], { env });

    for (const [rel, content] of Object.entries(profile.quality?.configFiles ?? {})) {
      const f = join(copy, rel);
      if (!(await exists(f))) { await mkdir(dirname(f), { recursive: true }); await writeFile(f, content); }
    }
    for (const c of comps) {
      const ex = join(copy, c.dir, '.env.example'); const envf = join(copy, c.dir, '.env');
      if (await exists(ex) && !(await exists(envf))) await cp(ex, envf);
    }

    const built = await buildComponents(copy, comps);
    if (!built.ok) fail('2.4 install/build', built.evidence.join(' '));
    else checks.push({ id: '2.4 install/build', status: 'ok', details: built.evidence.join('; ') });

    if (built.ok) {
      const tools = profile.quality?.tools ?? [];
      const bad: string[] = [];
      for (const t of tools) {
        const r = await run(t.command[0]!, t.command.slice(1), join(copy, t.cwd), t.timeoutMs);
        if (r.code !== 0) bad.push(`${t.id}: код ${r.code}${r.timedOut ? ' (таймаут)' : ''}: ${tailOf(r.out)}`);
      }
      if (bad.length > 0) fail('2.4 ворота якості', bad.join(' || '));
      else checks.push({ id: '2.4 ворота якості', status: tools.length === 0 ? 'skipped' : 'ok', details: tools.map((t) => t.id).join(', ') || 'у профілі немає інструментів' });

      const badTests: string[] = []; const ran: string[] = [];
      for (const c of comps) {
        if (c.test === undefined) continue;
        const r = await run(c.test.cmd, c.test.args, join(copy, c.dir), c.test.timeoutMs, c.test.env);
        ran.push(c.name);
        if (r.code !== 0) badTests.push(`${c.name}: код ${r.code}${r.timedOut ? ' (таймаут)' : ''}: ${tailOf(r.out)}`);
      }
      if (badTests.length > 0) fail('2.4 тести продукту', badTests.join(' || '));
      else checks.push({ id: '2.4 тести продукту', status: ran.length === 0 ? 'skipped' : 'ok', details: ran.join(', ') || 'тестів у профілі немає' });
    }

    const st = (await gitOk(copy, ['status', '--porcelain', '--untracked-files=all'], { env })).toString('utf8').split('\n').filter((l) => l !== '');
    if (st.length > 0) fail('8.2 git status після збірки', `${st.length} змін: ${st.slice(0, 20).join(', ')}${st.length > 20 ? ' …' : ''}`);
    else checks.push({ id: '8.2 git status після збірки', status: 'ok', details: '0 нових і змінених файлів' });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  return { checks, failures };
}

// ───────────────────────── README, борги, звіт

const fmtTok = (t: string): string => (t.startsWith('/') ? basename(t) : t);
function fmtCmd(cmd: string, args: readonly string[], port: number): string {
  const s = [cmd, ...args].map(fmtTok).join(' ').replace(/^php composer /, 'composer ').replace(/ -d [\w.]+=\S+/g, '');
  return s.replace(/\{port\}/g, String(port)).replace(/\{url:[\w-]+\}/g, 'http://127.0.0.1:8000');
}

interface ManifestInfo { readonly id: string; readonly description: string; readonly refBase: string; readonly refCommit: string }

async function readManifest(runDir: string): Promise<ManifestInfo> {
  const m = JSON.parse(await readFile(join(runDir, 'manifest.json'), 'utf8').catch(() => '{}')) as { id?: string; target?: { description?: string }; reference?: { baseUrl?: string; commit?: string } };
  return { id: m.id ?? basename(runDir), description: m.target?.description ?? '', refBase: m.reference?.baseUrl ?? '', refCommit: m.reference?.commit ?? '' };
}

async function jsonOf(file: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(file, 'utf8').catch(() => '{}')) as Record<string, unknown>;
}

async function buildReadme(dest: string, profile: TargetProfile, m: ManifestInfo): Promise<string> {
  const comps = profile.components ?? [];
  const reqs: string[] = [];
  for (const c of comps) {
    const composer = await jsonOf(join(dest, c.dir, 'composer.json'));
    const pkg = await jsonOf(join(dest, c.dir, 'package.json'));
    const php = (composer.require as Record<string, string> | undefined)?.php;
    if (php !== undefined) reqs.push(`- PHP ${php} і Composer (${c.dir}/)`);
    const node = (pkg.engines as Record<string, string> | undefined)?.node;
    if (c.deps?.dir === 'node_modules') reqs.push(`- Node.js${node === undefined ? '' : ` ${node}`} і npm (${c.dir}/)`);
  }
  if (profile.database?.engine === 'postgres') reqs.push('- PostgreSQL');
  const sqlDir = comps.map((c) => join(c.dir, 'database', 'sql')).find((d) => existsSync(join(dest, d)));
  const L: string[] = [`# ${m.id}`, ''];
  if (m.description !== '') L.push(m.description, '');
  L.push('Проєкт згенеровано фабрикою переписування. Цей файл створено експортом; запуск нижче відтворює те, що фабрика робила для перевірки.', '', '## Вимоги', '', ...(reqs.length > 0 ? reqs : ['- див. файли залежностей компонентів']), '');
  L.push('## Налаштування', '');
  for (const c of comps) if (existsSync(join(dest, c.dir, '.env.example'))) L.push(`- \`cp ${c.dir}/.env.example ${c.dir}/.env\` і заповнити значення (порожні ключі додано експортом, див. EXPORT-REPORT.md).`);
  L.push('- Файл `.env` у git не потрапляє; секрети задає той, хто розгортає.', '');
  L.push('## База даних', '');
  if (sqlDir !== undefined) L.push(`Схема лежить у \`${sqlDir}/*.sql\` (SQL-міграції оригіналу). Застосувати до порожньої бази PostgreSQL, потім \`php artisan migrate\` для міграцій Laravel.`);
  else L.push('Застосувати міграції: `php artisan migrate` (каталог компонента api).');
  L.push('');
  L.push('## Збірка і запуск', '');
  comps.forEach((c, i) => {
    L.push(`### ${c.name} (\`${c.dir}/\`)`, '', '```sh', `cd ${c.dir}`);
    if (c.install !== undefined) L.push(fmtCmd(c.install.cmd, c.install.args, 0));
    if (c.build !== undefined && c.outputDir !== undefined) L.push(fmtCmd(c.build.cmd, c.build.args, 0));
    if (c.start !== undefined) L.push(fmtCmd(c.start.cmd, c.start.args, 8000 + i));
    L.push('```', '');
  });
  L.push('## Перевірки', '');
  for (const t of profile.quality?.tools ?? []) L.push(`- \`cd ${t.cwd} && ${fmtCmd(t.command[0]!, t.command.slice(1), 0)}\``);
  for (const c of comps) if (c.test !== undefined) L.push(`- тести ${c.name}: \`cd ${c.dir} && ${fmtCmd(c.test.cmd, c.test.args, 0)}\``);
  L.push('', '## Походження', '');
  if (m.refBase !== '' || m.refCommit !== '') L.push(`Еталон (оригінал): ${m.refBase}${m.refCommit === '' ? '' : `, коміт \`${m.refCommit}\``}.`);
  L.push('Відомі розбіжності з оригіналом: `docs/KNOWN-GAPS.md`. Звіт експорту: `EXPORT-REPORT.md`.', '');
  return L.join('\n');
}

const firstLine = (d: Debt): string => (d.evidence.find((l) => l.trim() !== '' && !/^(?:FAIL|ERROR|SKIP)\b/.test(l)) ?? d.evidence[0] ?? '').replace(/\s+/g, ' ').slice(0, 200);

function latestPerUnitGate(debts: readonly Debt[]): Debt[] {
  const m = new Map<string, Debt>();
  for (const d of debts) m.set(`${d.unit}\0${d.gate}\0${d.class}`, d);
  return [...m.values()];
}

function buildKnownGaps(debts: readonly Debt[], holdoutExists: boolean, now: string): string {
  const byClass = countByClass(debts);
  const L = ['# Відомі розбіжності й борги', '', `Створено експортом ${now}. Борги фабрики лише дописуються: закритих позначок немає, тож нижче останній запис по кожній парі «одиниця, ворота».`, '',
    '## Зведення за класами', '', '| Клас | Записів |', '|---|---|', ...(['red', 'parity', 'tests', 'request'] as const).map((c) => `| ${c} | ${byClass[c]} |`), ''];
  for (const [cls, title] of [['red', 'Червоні (блокували б реліз)'], ['tests', 'Тести']] as const) {
    const list = latestPerUnitGate(debts.filter((d) => d.class === cls));
    L.push(`## ${title}: ${list.length}`, '');
    if (list.length === 0) L.push('Немає.', '');
    else L.push(...list.map((d) => `- \`${d.unit}\` ${d.gate}: ${firstLine(d)}`), '');
  }
  L.push('## Holdout', '', holdoutExists ? 'Є закрита частина перевірки (holdout G3); деталі в проєкт не експортуються.' : 'Holdout не задано.', '');
  return L.join('\n');
}

function buildReport(r: {
  readonly now: string; readonly sha: string; readonly id: string; readonly files: number; readonly checks: readonly Check[];
  readonly excluded: ReadonlyMap<string, readonly string[]>; readonly changes: readonly Change[]; readonly notes: readonly string[];
  readonly failures: readonly string[]; readonly provenance: { readonly mapping: number; readonly requests: readonly string[]; readonly archive: string | undefined };
  readonly debts: readonly Debt[]; readonly gv: string; readonly readmeFile: string;
}): string {
  const L = [`# Звіт експорту ${r.id}`, '', r.failures.length === 0 ? 'EXPORT: OK' : `EXPORT: FAIL (${r.failures.length})`, '', `- Дата: ${r.now}`, `- Джерело: коміт \`${r.sha}\``, `- Файлів у експорті: ${r.files}`, `- Підсумок: **${r.failures.length === 0 ? 'ЗЕЛЕНО' : `ПРОВАЛ (${r.failures.length})`}**`, '',
    '## Перевірки', '', '| Перевірка | Статус | Деталі |', '|---|---|---|', ...r.checks.map((c) => `| ${c.id} | ${c.status} | ${c.details.replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`), ''];
  if (r.failures.length > 0) L.push('## Провали', '', ...r.failures.map((f) => `- ${f}`), '');
  L.push('## Димовий тест GV', '', r.gv, '');
  L.push('## Виключено з експорту', '');
  if (r.excluded.size === 0) L.push('Нічого.', '');
  for (const [rule, files] of r.excluded) L.push(`### ${rule} (${files.length})`, '', ...files.map((f) => `- ${f}`), '');
  L.push('## Змінено експортом', '');
  if (r.changes.length === 0) L.push('Нічого.', '');
  for (const c of r.changes) L.push(`- ${c.created ? 'створено' : 'доповнено'} \`${c.file}\`: ${c.added.join(', ')}`);
  if (r.changes.length > 0) L.push('');
  L.push(`Згенеровані файли: \`${r.readmeFile}\`, \`docs/KNOWN-GAPS.md\`, \`EXPORT-REPORT.md\`.`, '');
  if (r.notes.length > 0) L.push('## Зауваження', '', ...r.notes.map((n) => `- ${n}`), '');
  const bc = countByClass(r.debts);
  L.push('## Борги', '', `red ${bc.red}, parity ${bc.parity}, tests ${bc.tests}, request ${bc.request}. Перелік відкритих red і tests: \`docs/KNOWN-GAPS.md\`.`, '');
  L.push('## Походження', '', `- Таблиць відповідності (\`.factory/mapping\`): ${r.provenance.mapping}`, `- Запитів виконавців (\`.factory/requests\`): ${r.provenance.requests.length}`,
    `- Архів: ${r.provenance.archive === undefined ? 'немає' : `\`${r.provenance.archive}\` (поряд із текою експорту)`}`, '');
  if (r.provenance.requests.length > 0) L.push(...r.provenance.requests.map((q) => `  - ${q}`), '');
  return L.join('\n');
}

// ───────────────────────── головна функція

export async function runExport(opts: ExportOpts): Promise<ExportResult> {
  const now = (opts.now ?? (() => new Date()))().toISOString();
  const runDir = resolve(opts.runDir);
  const repo = join(runDir, TREE_DIR);
  const profile = opts.profile;

  let sha = opts.gitSha;
  if (sha === undefined) {
    const approvals = await jsonOf(join(runDir, 'control', 'approvals.json'));
    const g = (approvals.release as { gitSha?: unknown } | undefined)?.gitSha;
    if (typeof g !== 'string' || g === '') throw new ExportRefused('не вказано --sha, а в control/approvals.json немає release.gitSha: експорт робиться лише для коміту, який людина затвердила для релізу');
    sha = g;
  }
  if (!(await exists(repo))) throw new ExportRefused(`немає репозиторію цілі: ${repo}`);
  const commit = await git(repo, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]);
  if (commit.code !== 0) throw new ExportRefused(`коміт ${sha} відсутній у ${repo}`);
  sha = commit.out.toString('utf8').trim();

  const tree = await listTree(repo, sha);
  const submodules = tree.filter((e) => e.type !== 'blob');
  const blobs = tree.filter((e) => e.type === 'blob');
  const globs = profile.exportExclude ?? DEFAULT_EXPORT_EXCLUDE;
  const kept: TreeEntry[] = []; const excluded = new Map<string, string[]>();
  for (const e of blobs) {
    const rule = excludedBy(e.path, globs);
    if (rule === undefined) kept.push(e);
    else excluded.set(rule, [...(excluded.get(rule) ?? []), e.path]);
  }
  const dest = await checkDestination(opts.to, runDir, kept.reduce((s, e) => s + e.size, 0));

  const failures: string[] = []; const checks: Check[] = []; const notes: string[] = [];
  const fail = (id: string, details: string): void => { checks.push({ id, status: 'fail', details }); failures.push(`${id}: ${details}`); };

  const refSha = (await git(repo, ['rev-parse', '--verify', '--quiet', 'main'])).out.toString('utf8').trim();
  if (refSha !== '' && refSha !== sha) notes.push(`main (${refSha}) пішов далі за коміт експорту (${sha})`);
  if (submodules.length > 0) fail('2.1 повнота', `підмодулі не підтримуються (${submodules.map((e) => e.path).join(', ')})`);

  // 2.3: нічого корисного поза git
  const st = (await gitOk(repo, ['status', '--porcelain', '--untracked-files=all'])).toString('utf8').split('\n').filter((l) => l !== '');
  if (st.length > 0) fail('2.3 нічого поза git', `у target ${st.length} відстежуваних змін або невідстежених файлів: ${st.slice(0, 30).join(', ')}${st.length > 30 ? ' …' : ''}`);
  else checks.push({ id: '2.3 нічого поза git', status: 'ok', details: 'git status порожній' });

  await mkdir(dest, { recursive: true });
  await extractEntries(repo, kept, dest);

  // 2.1, 2.2, 8.4
  const v = await verifyTree(repo, dest, kept);
  const bad = (id: string, list: readonly string[], what: string): void => { if (list.length > 0) fail(id, `${what}: ${list.length}: ${list.slice(0, 20).join(', ')}`); };
  bad('2.1 повнота', v.missing, 'бракує файлів');
  bad('2.1 повнота', v.extra, 'зайві файли');
  bad('2.2 цілісність', v.badHash, 'blob-хеш не збігається');
  bad('2.2 цілісність', v.badMode, 'режим (біт виконання) не збігається');
  if (v.missing.length + v.extra.length === 0) checks.push({ id: '2.1 повнота', status: 'ok', details: `${v.checked} файлів = ls-tree ${sha.slice(0, 12)} мінус ${blobs.length - kept.length} виключень` });
  if (v.badHash.length + v.badMode.length === 0) checks.push({ id: '2.2 цілісність', status: 'ok', details: 'blob-хеші й режими збігаються з ls-tree' });

  // 8.8
  const secrets = await scanTree(dest, kept);
  if (secrets.length > 0) fail('8.8 секрети', `${secrets.length} знахідок (значення не друкуються): ${secrets.slice(0, 20).join('; ')}`);
  else checks.push({ id: '8.8 секрети', status: 'ok', details: 'у відстежених файлах присвоєнь непорожніх паролів, токенів, ключів немає (евристика; тести, lock-файли й *.example пропущено)' });

  // Архів походження
  const requests = (excluded.get('.factory/**') ?? []).filter((p) => /^\.factory\/requests\/[^/]+\.md$/.test(p)).sort();
  const mappingCount = tree.filter((e) => /^\.factory\/mapping\/[^/]+\.json$/.test(e.path)).length;
  const provEntries = blobs.filter((e) => e.path.startsWith('.factory/') && !e.path.startsWith('.factory/tmpview/'));
  let archive: string | undefined;
  if (provEntries.length > 0) {
    archive = join(dirname(dest), `${basename(dest)}.factory-provenance.tar.gz`);
    if (await exists(archive)) { fail('архів походження', `${archive} уже існує, не перезаписую`); archive = undefined; } else {
      const tmp = await mkdtemp(join(tmpdir(), 'export-prov-'));
      try {
        await extractEntries(repo, provEntries, tmp);
        const t = await run('tar', ['-czf', archive, '-C', tmp, '.factory'], tmp, 300_000);
        if (t.code !== 0) { fail('архів походження', `tar: ${tailOf(t.out)}`); archive = undefined; } else checks.push({ id: 'архів походження', status: 'ok', details: `${provEntries.length} файлів у ${archive}` });
      } finally { await rm(tmp, { recursive: true, force: true }); }
    }
  }

  // 8.2, 8.3: правила ignore, ключі env
  const changes: Change[] = [...await ensureIgnoreRules(dest, profile)];
  const env = await completeEnvExample(dest, profile.components ?? [], profile.database?.engine);
  changes.push(...env.changes); notes.push(...env.notes);
  checks.push({ id: '8.3 .env.example', status: env.changes.length > 0 ? 'info' : 'ok', details: env.changes.length > 0 ? `дописано ключів: ${env.changes.reduce((s, c) => s + c.added.length, 0)}` : 'усі ключі env() без значення за замовчуванням є' });

  // 8.9, 8.10, звіт
  const manifest = await readManifest(runDir);
  const readmeFile = (await exists(join(dest, 'README.md'))) ? 'README.factory.md' : 'README.md';
  if (readmeFile !== 'README.md') notes.push('у репо вже є кореневий README.md; згенерований README записано як README.factory.md');
  await writeFile(join(dest, readmeFile), await buildReadme(dest, profile, manifest));
  const debts = await readDebts(join(runDir, 'store')).catch(() => []);
  await mkdir(join(dest, 'docs'), { recursive: true });
  await writeFile(join(dest, 'docs', 'KNOWN-GAPS.md'), buildKnownGaps(debts, await exists(join(runDir, 'control', 'holdout.json')), now));

  if (opts.skipBuild === true) checks.push({ id: '2.4 збірка і тести', status: 'skipped', details: '--skip-build' });
  else {
    const b = await buildChecks(dest, profile);
    checks.push(...b.checks); failures.push(...b.failures);
  }

  const rel = ((await jsonOf(join(runDir, 'control', 'approvals.json'))).release ?? {}) as { sha?: string; gitSha?: string };
  const gv = rel.sha === undefined
    ? 'GV виконано на INTEGRATION для цього коміту: даних про оцінку в approvals немає.'
    : `GV виконано на INTEGRATION для цього коміту (sha оцінки \`${rel.sha}\`, затверджений коміт \`${rel.gitSha ?? sha}\`); у експорті не повторювалось.`;

  const report = buildReport({ now, sha, id: manifest.id, files: kept.length, checks, excluded, changes, notes, failures, provenance: { mapping: mappingCount, requests, archive },
    debts, gv, readmeFile });
  const reportPath = join(dest, 'EXPORT-REPORT.md');
  await writeFile(reportPath, report);

  return { ok: failures.length === 0, dir: dest, gitSha: sha, files: kept.length, reportPath, failures };
}
