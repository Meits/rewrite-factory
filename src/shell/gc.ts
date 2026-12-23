import { execFile } from 'node:child_process';
import { appendFile, copyFile, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { GitWorkspacePort } from '../adapters/git-workspace.ts';

export interface Proc { readonly pid: number; readonly ppid: number; readonly cmd: string; readonly cwd: string }

/** Зовнішній світ gc: Docker, процеси, git і tar винесені, щоб тести не торкались справжніх контейнерів. */
export interface GcDeps {
  /** Імена всіх контейнерів; null = Docker недоступний. */
  dockerList(): Promise<readonly string[] | null>;
  dockerRm(name: string): Promise<void>;
  listProcs(): Promise<readonly Proc[]>;
  kill(pid: number): void;
  isMerged(runDir: string, unitId: string): Promise<boolean>;
  /** Пакує відносні шляхи з `cwd` у архів; кидає при помилці або якщо архів не читається. */
  archive(cwd: string, relPaths: readonly string[], archivePath: string): Promise<void>;
  /** Кількість записів архіву, що не є теками. */
  archiveEntries(archivePath: string): Promise<number>;
  log(line: string): void;
  now(): number;
}

export interface GcOptions {
  readonly siblings?: boolean;
  /** Лише для dry-run: не вимагати зеленого звіту експорту. */
  readonly noExportCheck?: boolean;
  /** Скласти незамінне в один архів поруч з експортом, статистику лишити у фабриці, теку прогону спорожнити. */
  readonly archive?: boolean;
  /** Ліміт часу на підрахунок однієї теки, мс. */
  readonly countTimeoutMs?: number;
  readonly deps?: Partial<GcDeps>;
}

export interface PlanItem {
  readonly what: string;
  readonly action: string;
  readonly files: number | null;
  readonly bytes: number | null;
  /** Підрахунок обірвано за лімітом: числа — нижня межа. */
  readonly truncated: boolean;
  readonly cond: string;
  /** Немає run = лише інформація (лишається як є). */
  readonly run?: () => Promise<void>;
}

export interface ArchivePlan {
  readonly archivePath: string;
  readonly statsDir: string;
  readonly exportDir: string;
  /** Шляхи відносно теки прогону, що йдуть в архів. */
  readonly paths: readonly string[];
  /** Шляхи, які не архівуються і не видаляються. */
  readonly kept: readonly string[];
  /** Файли оточення всередині архівованих тек: перед пакуванням переносяться в kept-secrets/. */
  readonly envFiles: readonly string[];
}

export interface GcPlan {
  readonly runDir: string;
  readonly archive?: ArchivePlan;
  readonly refused?: string;
  readonly noExportCheck: boolean;
  readonly items: readonly PlanItem[];
  readonly notes: readonly string[];
}

export interface GcResult { readonly done: readonly string[]; readonly failed: readonly string[]; readonly reportPath: string }

const REBUILDABLE = new Set(['scratch', 'work', 'cache', 'target']);
// Облікові записи еталона й прихований набір перевірок: рішення про них лишається за людиною.
const SECRET_CONTROL = /^(private$|holdout)/;
const STATS_FILES = ['store/v4-metrics.tsv', 'store/events.jsonl', 'store/debts.json', 'store/run-progress.json', 'store/driver-state.v2.json', 'store/gc-report.md', 'manifest.json', 'control/approvals.json'] as const;
const FULL_COUNT_MS = 30 * 60_000;
const ENV_FILE = /^\.env(\..+)?$/;
const ENV_TEMPLATE = /\.(example|sample|dist|template)$/;
const KEPT_SECRETS = 'kept-secrets';

async function findEnvFiles(runDir: string, paths: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  const stack = [...paths];
  for (let rel = stack.pop(); rel !== undefined; rel = stack.pop()) {
    for (const e of await readdir(join(runDir, rel), { withFileTypes: true }).catch(() => [])) {
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== 'vendor') stack.push(r); }
      else if (ENV_FILE.test(e.name) && !ENV_TEMPLATE.test(e.name)) found.push(r);
    }
  }
  return found.sort();
}
const HEX_DIR = /^[0-9a-f]{7,64}$/;
const DOCKER_PREFIXES = ['rf-eval-', 'rf-schema-'] as const;
export const ORPHAN = [/\bphp\b.*\s-S\s/, /static-server\.mjs/, /--rf-track/];

const sh = (cmd: string, args: readonly string[], cwd?: string): Promise<{ code: number; out: string }> =>
  new Promise((res) => execFile(cmd, [...args], { cwd, maxBuffer: 64 * 1024 * 1024 }, (e, out, err) => res({ code: e === null ? 0 : typeof (e as { code?: unknown }).code === 'number' ? (e as { code: number }).code : 1, out: out + err })));

export async function realProcs(): Promise<Proc[]> {
  const ps = await sh('ps', ['-axo', 'pid=,ppid=,command=']);
  const rows = ps.out.split('\n').flatMap((l) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3]! }] : [];
  }).filter((p) => p.pid !== process.pid && ORPHAN.some((re) => re.test(p.cmd)));
  if (rows.length === 0) return [];
  const l = await sh('lsof', ['-a', '-d', 'cwd', '-Fpn', '-p', rows.map((r) => r.pid).join(',')]);
  const cwds = new Map<number, string>();
  let cur = 0;
  for (const line of l.out.split('\n')) { if (line.startsWith('p')) cur = Number(line.slice(1)); else if (line.startsWith('n') && cur) cwds.set(cur, line.slice(1)); }
  return rows.map((r) => ({ ...r, cwd: cwds.get(r.pid) ?? '' }));
}

const defaultDeps: GcDeps = {
  async dockerList() {
    const r = await sh('docker', ['ps', '-a', '--format', '{{.Names}}']);
    return r.code === 0 ? r.out.split('\n').map((s) => s.trim()).filter(Boolean) : null;
  },
  async dockerRm(name) { const r = await sh('docker', ['rm', '-f', name]); if (r.code !== 0) throw new Error(`docker rm ${name}: ${r.out.trim()}`); },
  listProcs: realProcs,
  kill: (pid) => { process.kill(pid, 'SIGTERM'); },
  async isMerged(runDir, unitId) { return new GitWorkspacePort(join(runDir, 'target'), join(runDir, 'work')).isMerged(unitId); },
  async archive(cwd, relPaths, archivePath) {
    const list = `${archivePath}.list`;
    await writeFile(list, relPaths.join('\n') + '\n');
    try {
      const c = await sh('tar', ['-czf', archivePath, '-C', cwd, '-T', list]);
      if (c.code !== 0) throw new Error(`tar -c: ${c.out.trim().slice(-300)}`);
      const t = await sh('tar', ['-tzf', archivePath]);
      if (t.code !== 0) throw new Error(`tar -t: ${t.out.trim().slice(-300)}`);
    } finally { await rm(list, { force: true }); }
  },
  async archiveEntries(archivePath) {
    const t = await sh('tar', ['-tzf', archivePath]);
    if (t.code !== 0) throw new Error(`tar -t: ${t.out.trim().slice(-300)}`);
    return t.out.split('\n').filter((l) => l !== '' && !l.endsWith('/')).length;
  },
  log: (l) => console.log(l),
  now: () => Date.now(),
};

interface Count { files: number; bytes: number; truncated: boolean }

/** Обхід без рекурсії в пам'яті на мільйони файлів: на ліміті часу повертає, що встиг, із ознакою обриву. */
export async function countTree(path: string, timeoutMs: number, now: () => number = Date.now): Promise<Count> {
  const out: Count = { files: 0, bytes: 0, truncated: false };
  const deadline = now() + timeoutMs;
  const st = await lstat(path).catch(() => null);
  if (st === null) return out;
  if (!st.isDirectory()) return { files: 1, bytes: st.size, truncated: false };
  const stack = [path];
  while (stack.length > 0) {
    if (now() > deadline) { out.truncated = true; return out; }
    const dir = stack.pop()!;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { stack.push(p); continue; }
      out.files++;
      out.bytes += (await lstat(p).catch(() => null))?.size ?? 0;
    }
  }
  return out;
}

const exists = (p: string): Promise<boolean> => lstat(p).then(() => true, () => false);

async function lastExportDir(runDir: string): Promise<string | null> {
  const raw = await readFile(join(runDir, 'store', 'events.jsonl'), 'utf8').catch(() => '');
  let dir: string | null = null;
  for (const line of raw.split('\n')) {
    if (!line.includes('"exported"')) continue;
    try { const ev = JSON.parse(line) as { type?: string; data?: { dir?: unknown } }; if (ev.type === 'exported' && typeof ev.data?.dir === 'string') dir = ev.data.dir; } catch { /* битий рядок журналу */ }
  }
  return dir;
}

async function readExportGate(runDir: string): Promise<string | null> {
  const dir = await lastExportDir(runDir);
  if (dir === null) return 'у store/events.jsonl немає події exported: спершу експорт';
  const report = await readFile(join(dir, 'EXPORT-REPORT.md'), 'utf8').catch(() => null);
  if (report === null) return `немає звіту експорту ${join(dir, 'EXPORT-REPORT.md')}`;
  if (!report.split('\n').some((l) => l.startsWith('EXPORT: OK'))) return `звіт експорту ${join(dir, 'EXPORT-REPORT.md')} не зелений (немає рядка «EXPORT: OK»)`;
  return null;
}

/** Видаляє лише всередині дозволених коренів; охоронна перевірка на випадок помилки в побудові плану. */
function guardInside(path: string, root: string): string {
  const p = resolve(path); const r = resolve(root);
  if (p === r || !p.startsWith(r + sep)) throw new Error(`gc: шлях поза дозволеною текою: ${p}`);
  return p;
}

/** Видаляє вміст теки по одному елементу верхнього рівня з рядком прогресу; саму теку лишає. */
async function wipeChildren(dir: string, log: (l: string) => void, label: string): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  let i = 0;
  for (const n of names) {
    await rm(guardInside(join(dir, n), dir), { recursive: true, force: true });
    log(`  ${label}: видалено ${n} (${++i}/${names.length})`);
  }
}

async function topLevelCount(dir: string, timeoutMs: number, now: () => number): Promise<Count> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const total: Count = { files: 0, bytes: 0, truncated: false };
  for (const n of names) {
    const c = await countTree(join(dir, n), timeoutMs, now);
    total.files += c.files; total.bytes += c.bytes; total.truncated ||= c.truncated;
  }
  return total;
}

async function findImageDirs(store: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (!e.isDirectory()) continue;
      const r = `${rel}/${e.name}`;
      if (e.name === 'images') found.push(r); else await walk(join(dir, e.name), r);
    }
  };
  for (const e of await readdir(store, { withFileTypes: true }).catch(() => [])) if (e.isDirectory() && HEX_DIR.test(e.name)) await walk(join(store, e.name), `store/${e.name}`);
  return found;
}

export async function planGc(runDirIn: string, opts: GcOptions = {}): Promise<GcPlan> {
  const runDir = resolve(runDirIn);
  const deps: GcDeps = { ...defaultDeps, ...opts.deps };
  const tmo = opts.countTimeoutMs ?? 20_000;
  const noExportCheck = opts.noExportCheck === true;
  const refuse = (refused: string): GcPlan => ({ runDir, refused, noExportCheck, items: [], notes: [] });

  const state = JSON.parse(await readFile(join(runDir, 'store', 'driver-state.v2.json'), 'utf8').catch(() => 'null')) as { stage?: string } | null;
  if (state === null) return refuse('немає store/driver-state.v2.json: це не теки прогону v2');
  if (state.stage !== 'DONE') return refuse(`стадія ${String(state.stage)}, gc дозволено лише в DONE`);
  if (!noExportCheck) { const why = await readExportGate(runDir); if (why !== null) return refuse(why); }

  const items: PlanItem[] = [];
  const notes: string[] = [];
  const log = deps.log;
  const wipe = async (rel: string, what: string, cond: string): Promise<void> => {
    const dir = join(runDir, rel);
    if (!(await exists(dir))) return;
    const c = await topLevelCount(dir, tmo, deps.now);
    items.push({ what, action: 'видалити', files: c.files, bytes: c.bytes, truncated: c.truncated, cond, run: async () => {
      await wipeChildren(dir, log, rel);
      // Слоти збірки в scratch — worktree цілі: без prune у target/.git/worktrees лишаються записи про видалені теки.
      if (rel === 'scratch' && (await exists(join(runDir, 'target', '.git')))) await sh('git', ['worktree', 'prune'], join(runDir, 'target'));
    } });
  };
  await wipe('scratch', 'scratch/**', 'завжди');
  await wipe('cache/deps', 'cache/deps/**', 'завжди');

  // work/<одиниця> + гілка
  const workDir = join(runDir, 'work');
  for (const e of await readdir(workDir, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory()) continue;
    const dir = join(workDir, e.name);
    if (await deps.isMerged(runDir, e.name)) {
      const c = await countTree(dir, tmo, deps.now);
      items.push({
        what: `work/${e.name} + unit/${e.name}`, action: 'worktree remove + branch -D', files: c.files, bytes: c.bytes, truncated: c.truncated, cond: 'isMerged = true',
        run: async () => {
          const target = join(runDir, 'target');
          const w = await sh('git', ['worktree', 'remove', '--force', dir], target);
          if (w.code !== 0) throw new Error(`git worktree remove ${e.name}: ${w.out.trim().slice(-300)}`);
          const b = await sh('git', ['branch', '-D', `unit/${e.name}`], target);
          if (b.code !== 0) throw new Error(`git branch -D unit/${e.name}: ${b.out.trim().slice(-300)}`);
          log(`  work/${e.name}: worktree і гілка видалені`);
        },
      });
    } else if (opts.archive === true && (await sh('git', ['status', '--porcelain'], dir)).out.trim() === '') {
      const c = await countTree(dir, tmo, deps.now);
      items.push({
        what: `work/${e.name}`, action: 'worktree remove', files: c.files, bytes: c.bytes, truncated: c.truncated, cond: `не злито, але все закомічено: гілка unit/${e.name} іде в архів`,
        run: async () => {
          const w = await sh('git', ['worktree', 'remove', '--force', dir], join(runDir, 'target'));
          if (w.code !== 0) throw new Error(`git worktree remove ${e.name}: ${w.out.trim().slice(-300)}`);
          log(`  work/${e.name}: worktree видалено, гілка лишилась`);
        },
      });
    } else {
      items.push({ what: `work/${e.name} + unit/${e.name}`, action: 'ЛИШИТИ', files: null, bytes: null, truncated: false, cond: opts.archive === true ? 'не злито, є незакомічені зміни' : 'не злито (isMerged = false)' });
    }
  }

  // знімки воріт: images -> store-archive.tar.gz
  const imageDirs = opts.archive === true ? [] : await findImageDirs(join(runDir, 'store'));
  if (imageDirs.length > 0) {
    const total: Count = { files: 0, bytes: 0, truncated: false };
    for (const d of imageDirs) { const c = await countTree(join(runDir, d), tmo, deps.now); total.files += c.files; total.bytes += c.bytes; total.truncated ||= c.truncated; }
    items.push({
      what: `store/<sha>/**/images (${imageDirs.length} тек)`, action: 'у store-archive.tar.gz, потім видалити images', files: total.files, bytes: total.bytes, truncated: total.truncated, cond: 'після успішного архівування',
      run: async () => {
        let archive = join(runDir, 'store-archive.tar.gz');
        if (await exists(archive)) archive = join(runDir, `store-archive-${deps.now()}.tar.gz`);
        await deps.archive(runDir, imageDirs, archive);
        log(`  store: архів ${basename(archive)} готовий, видаляю images`);
        for (const d of imageDirs) await rm(guardInside(join(runDir, d), join(runDir, 'store')), { recursive: true, force: true });
      },
    });
  }

  // Docker
  const containers = await deps.dockerList();
  if (containers === null) notes.push('Docker недоступний: контейнери rf-eval-*/rf-schema-* пропущено');
  else for (const name of containers.filter((n) => DOCKER_PREFIXES.some((p) => n.startsWith(p)))) {
    items.push({ what: `docker ${name}`, action: 'docker rm -f', files: null, bytes: null, truncated: false, cond: 'префікс rf-eval-/rf-schema-', run: () => deps.dockerRm(name) });
  }

  // процеси-сироти
  for (const p of await deps.listProcs()) {
    const inside = p.cwd === runDir || p.cwd.startsWith(runDir + sep);
    if (p.ppid !== 1 || !inside || !ORPHAN.some((re) => re.test(p.cmd))) continue;
    items.push({ what: `процес ${p.pid}: ${p.cmd.slice(0, 60)}`, action: 'SIGTERM', files: null, bytes: null, truncated: false, cond: 'ppid = 1, cwd у прогоні', run: async () => { deps.kill(p.pid); } });
  }

  // сусідні теки
  const runsDir = dirname(runDir);
  const sibPaths: string[] = [join(runsDir, '_smoke'), join(runsDir, `${basename(runDir)}.v1-snapshot`)];
  const staging = join(dirname(runsDir), 'runs-staging');
  for (const e of await readdir(staging).catch(() => [] as string[])) sibPaths.push(join(staging, e));
  const sibs = [];
  for (const p of sibPaths) if (resolve(p) !== runDir && !resolve(p).startsWith(runDir + sep) && (await exists(p))) sibs.push(p);
  if (opts.siblings === true) {
    for (const p of sibs) {
      const c = await countTree(p, tmo, deps.now);
      const root = dirname(p);
      items.push({ what: p, action: 'видалити', files: c.files, bytes: c.bytes, truncated: c.truncated, cond: '--siblings', run: async () => { await rm(guardInside(p, root), { recursive: true, force: true }); log(`  видалено ${p}`); } });
    }
  } else if (sibs.length > 0) {
    let bytes = 0; let cut = false;
    for (const p of sibs) { const c = await countTree(p, tmo, deps.now); bytes += c.bytes; cut ||= c.truncated; }
    notes.push(`сусідні теки (${sibs.map((p) => basename(p)).join(', ')}): ${cut ? '≥ ' : ''}${bytes} байтів; видаляються лише з --siblings`);
  }

  if (opts.archive !== true) return { runDir, noExportCheck, items, notes };

  const exportDir = await lastExportDir(runDir);
  if (exportDir === null) return refuse('--archive: у store/events.jsonl немає події exported, архів кладеться поруч з експортом');
  const unmerged = items.filter((i) => i.action === 'ЛИШИТИ').map((i) => i.what);
  if (unmerged.length > 0) return refuse(`--archive: у незлитих одиницях є незакомічені зміни (${unmerged.join(', ')}), вони зникли б разом із target`);
  const archivePath = `${exportDir}.factory-run.tar.gz`;
  if (await exists(archivePath)) return refuse(`--archive: архів уже існує, не перезаписую: ${archivePath}`);
  const runsDir0 = dirname(runDir);
  const statsDir = join(basename(runsDir0) === 'runs' ? dirname(runsDir0) : runsDir0, 'runs-archive', basename(runDir));
  const paths: string[] = [];
  const kept: string[] = [];
  for (const name of (await readdir(runDir)).sort()) {
    if (REBUILDABLE.has(name) || name === KEPT_SECRETS) continue;
    if (name !== 'control') { paths.push(name); continue; }
    for (const c of (await readdir(join(runDir, 'control'))).sort()) (SECRET_CONTROL.test(c) ? kept : paths).push(`control/${c}`);
  }
  if (await exists(join(runDir, 'target', '.git'))) paths.push('target/.git');
  const total: Count = { files: 0, bytes: 0, truncated: false };
  for (const p of paths) { const c = await countTree(join(runDir, p), tmo, deps.now); total.files += c.files; total.bytes += c.bytes; total.truncated ||= c.truncated; }
  items.push({ what: `архів прогону: ${paths.filter((p) => !p.startsWith('control/')).join(', ')}, control/*`, action: `у ${archivePath}, звірити кількість файлів, потім видалити з прогону`, files: total.files, bytes: total.bytes, truncated: total.truncated, cond: 'усі попередні кроки без помилок' });
  items.push({ what: 'target (робоче дерево), порожні scratch, work, cache', action: 'видалити', files: null, bytes: null, truncated: false, cond: 'після звірки архіву; відновлюється з target/.git' });
  items.push({ what: `статистика: ${STATS_FILES.map((f) => basename(f)).join(', ')}, EXPORT-REPORT.md`, action: `копія в ${statsDir}`, files: null, bytes: null, truncated: false, cond: 'до видалення' });
  for (const k of kept) items.push({ what: k, action: 'ЛИШИТИ', files: null, bytes: null, truncated: false, cond: 'секрети й приховані перевірки: не архівуються' });
  const envFiles = await findEnvFiles(runDir, paths);
  for (const f of envFiles) items.push({ what: f, action: `перенести в ${KEPT_SECRETS}/, не архівувати`, files: 1, bytes: null, truncated: false, cond: 'файл оточення: може містити паролі' });
  return { runDir, noExportCheck, items, notes, archive: { archivePath, statsDir, exportDir, paths, kept, envFiles } };
}

/** Архів незамінного, звірка, копія статистики, і лише тоді видалення: до успішної звірки з прогону нічого не зникає. */
async function retireRun(plan: GcPlan, a: ArchivePlan, deps: GcDeps): Promise<void> {
  const { runDir } = plan;
  for (const f of a.envFiles) {
    const to = join(runDir, KEPT_SECRETS, f);
    await mkdir(dirname(to), { recursive: true });
    await rename(join(runDir, f), to);
  }
  let expected = 0;
  for (const p of a.paths) {
    const c = await countTree(join(runDir, p), FULL_COUNT_MS, deps.now);
    if (c.truncated) throw new Error(`підрахунок ${p} обірвано, звірка архіву неможлива`);
    expected += c.files;
  }
  deps.log(`  архів: пакую ${expected} файлів у ${a.archivePath}`);
  await deps.archive(runDir, a.paths, a.archivePath);
  const got = await deps.archiveEntries(a.archivePath);
  if (got !== expected) throw new Error(`в архіві ${got} файлів, у прогоні ${expected}: нічого не видалено, архів лишено для розбору`);
  deps.log(`  архів: звірено, ${got} файлів`);

  await mkdir(a.statsDir, { recursive: true });
  for (const [src, name] of [...STATS_FILES.map((f) => [join(runDir, f), basename(f)] as const), [join(a.exportDir, 'EXPORT-REPORT.md'), 'EXPORT-REPORT.md'] as const]) {
    const st = await lstat(src).catch(() => null);
    if (st === null) continue;
    await copyFile(src, join(a.statsDir, name));
    if ((await lstat(join(a.statsDir, name))).size !== st.size) throw new Error(`копія статистики ${name} не збігається за розміром`);
  }
  deps.log(`  статистика: ${a.statsDir}`);

  for (const p of [...a.paths, ...REBUILDABLE]) {
    await rm(guardInside(join(runDir, p), runDir), { recursive: true, force: true });
    deps.log(`  видалено ${p}`);
  }
  await writeFile(join(runDir, 'ARCHIVED.md'), [
    `# Прогін ${basename(runDir)} заархівовано`, '',
    `- Дата: ${new Date(deps.now()).toISOString()}`,
    `- Архів: \`${a.archivePath}\``,
    `- Експорт: \`${a.exportDir}\``,
    `- Статистика: \`${a.statsDir}\``,
    `- Лишено на місці: ${a.kept.length > 0 ? a.kept.map((k) => `\`${k}\``).join(', ') : 'нічого'}`,
    ...(a.envFiles.length > 0 ? [`- Файли оточення поза архівом: ${a.envFiles.map((f) => `\`${KEPT_SECRETS}/${f}\``).join(', ')}`] : []), '',
  ].join('\n'));
}

export async function applyGc(plan: GcPlan, opts: GcOptions = {}): Promise<GcResult> {
  if (plan.refused !== undefined) throw new Error(`gc відмовлено: ${plan.refused}`);
  if (plan.noExportCheck) throw new Error('gc --apply неможливий з --no-export-check');
  const deps: GcDeps = { ...defaultDeps, ...opts.deps };
  const done: string[] = []; const failed: string[] = [];
  for (const it of plan.items) {
    if (it.run === undefined) continue;
    deps.log(`> ${it.what}: ${it.action}`);
    try { await it.run(); done.push(it.what); } catch (e) { failed.push(`${it.what}: ${(e as Error).message}`); deps.log(`  ПОМИЛКА: ${(e as Error).message}`); }
  }
  let archived = false;
  if (plan.archive !== undefined) {
    const what = `архів прогону ${plan.archive.archivePath}`;
    if (failed.length > 0) { failed.push(`${what}: пропущено, бо попередні кроки з помилками`); deps.log('  архів пропущено: є помилки'); }
    else try { deps.log(`> ${what}`); await retireRun(plan, plan.archive, deps); done.push(what); archived = true; } catch (e) { failed.push(`${what}: ${(e as Error).message}`); deps.log(`  ПОМИЛКА: ${(e as Error).message}`); }
  }
  const store = archived ? plan.archive!.statsDir : join(plan.runDir, 'store');
  await mkdir(store, { recursive: true });
  const kept = plan.items.filter((i) => i.run === undefined).map((i) => `- лишено: ${i.what} (${i.cond})`);
  await appendFile(join(store, 'gc-report.md'), [
    `\n## gc ${new Date(deps.now()).toISOString()}`, '',
    ...done.map((d) => `- виконано: ${d}`), ...failed.map((f) => `- ПОМИЛКА: ${f}`), ...kept, ...plan.notes.map((n) => `- примітка: ${n}`), '',
  ].join('\n'));
  return { done, failed, reportPath: join(store, 'gc-report.md') };
}
