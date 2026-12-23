import { execFile } from 'node:child_process';
import { access, appendFile, mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { MergeResult, RebaseResult, Workspace, WorkspacePort } from '../ports/workspace.ts';

const IDENTITY = ['-c', 'user.name=rewrite-factory', '-c', 'user.email=factory@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];

interface GitOut { readonly code: number; readonly out: string; readonly err: string }

const LOCK_BUSY = /\.lock'?: File exists|Unable to create '.*\.lock'|cannot lock ref/;

/** Чужий git (редактор, що сканує worktree) тримає index.lock секунди: повтор замість падіння всього прогону. */
async function git(cwd: string, args: readonly string[]): Promise<GitOut> {
  for (let n = 0; ; n++) {
    const r = await gitOnce(cwd, args);
    if (r.code === 0 || n >= 8 || !LOCK_BUSY.test(r.err)) return r;
    await new Promise((res) => setTimeout(res, 500 * (n + 1)));
  }
}

function gitOnce(cwd: string, args: readonly string[]): Promise<GitOut> {
  return new Promise((resolve) => {
    execFile('git', [...IDENTITY, ...args], { cwd, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (e, stdout, stderr) => {
      const code = e === null ? 0 : typeof (e as { code?: unknown }).code === 'number' ? (e as { code: number }).code : 1;
      resolve({ code, out: stdout, err: stderr });
    });
  });
}

async function must(cwd: string, args: readonly string[]): Promise<string> {
  const r = await git(cwd, args);
  if (r.code !== 0) throw new Error(`git ${args[0]}: код ${r.code}: ${(r.err || r.out).trim().slice(-300)}`);
  return r.out;
}

const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false);
const safe = (s: string): string => s.replace(/[^\w.-]/g, '_');
const lines = (s: string): string[] => s.split('\n').filter(Boolean);

/** Службові файли виконавців і кеші, що ніколи не мають потрапляти в коміт; `.factory/` — єдиний дозволений службовий каталог. */
const BASE_EXCLUDE = ['/.*/', '!/.factory/', '*.link', '.phpstan-tmp/'] as const;

/** Прибирає з індексу відстежувані файли з переліку шляхів (кеші не повинні лежати в гілці й ламати rebase/ff). */
async function untrack(cwd: string, paths: readonly string[]): Promise<boolean> {
  if (paths.length === 0) return false;
  const tracked = lines((await must(cwd, ['ls-files', '-z', '--', ...paths])).replace(/\0/g, '\n'));
  if (tracked.length === 0) return false;
  await must(cwd, ['rm', '--cached', '-q', '--ignore-unmatch', '--', ...paths]);
  return true;
}

/** Шлях `file` покрито записом кешу: точний збіг або каталог із кінцевим `/`. */
const coveredBy = (file: string, entries: readonly string[]): boolean =>
  entries.some((e) => !/[*?[]/.test(e) && (e.endsWith('/') ? file.startsWith(e) : file === e));

class GitWorkspace implements Workspace {
  readonly unitId: string; readonly dir: string; readonly branch: string;
  #base: string; readonly #caches: () => readonly string[];
  constructor(unitId: string, dir: string, branch: string, base: string, caches: () => readonly string[] = () => []) { this.unitId = unitId; this.dir = dir; this.branch = branch; this.#base = base; this.#caches = caches; }
  async #stage(): Promise<void> {
    await untrack(this.dir, this.#caches());
    await must(this.dir, ['add', '-A']);
  }
  get baseRef(): string { return this.#base; }
  rebased(base: string): void { this.#base = base; }

  async changedFiles(): Promise<string[]> {
    await this.#stage();
    return lines(await must(this.dir, ['diff', '--cached', '--name-only', '--no-renames', this.#base])).sort();
  }
  async diff(): Promise<string> {
    await this.#stage();
    return must(this.dir, ['diff', '--cached', '--no-color', '--no-renames', this.#base]);
  }
  async commit(message: string): Promise<string> {
    await this.#stage();
    if ((await git(this.dir, ['diff', '--cached', '--quiet'])).code !== 0) await must(this.dir, ['commit', '-q', '-m', message]);
    return (await must(this.dir, ['rev-parse', 'HEAD'])).trim();
  }
  /** Контрольна точка роботи: коміт навіть без змін, щоб після падіння драйвера журнал гілки показував кожну сесію агента. */
  async checkpoint(message: string): Promise<string> {
    await this.#stage();
    await must(this.dir, ['commit', '-q', '--allow-empty', '-m', message]);
    return (await must(this.dir, ['rev-parse', 'HEAD'])).trim();
  }
}

/**
 * Worktree на одиницю від main цілі. Каталоги копій не видаляються, node_modules/vendor з exclude переживають між раундами
 * (info/exclude спільний для всіх worktree, тож wip-коміти їх не чіпають).
 */
export class GitWorkspacePort implements WorkspacePort {
  readonly #target: string; readonly #root: string; readonly #open = new Map<string, GitWorkspace>(); #caches: readonly string[] = [];
  readonly #afterOpen: ((dir: string) => Promise<void>) | undefined;
  /** `afterOpen`: наповнити відкриту копію залежностями (клон кешу); викликається на кожне відкриття, тож має бути ідемпотентним. */
  constructor(targetDir: string, workRoot: string, hooks: { readonly afterOpen?: (dir: string) => Promise<void> } = {}) { this.#target = targetDir; this.#root = workRoot; this.#afterOpen = hooks.afterOpen; }

  async init(opts: { readonly tag: string; readonly exclude?: readonly string[]; readonly toolCaches?: readonly string[] }): Promise<{ readonly mainRef: string }> {
    if (!(await exists(join(this.#target, '.git')))) await must(this.#target, ['init', '-q', '-b', 'main']);
    const excl = join(this.#target, '.git', 'info', 'exclude');
    await mkdir(join(this.#target, '.git', 'info'), { recursive: true });
    const have = new Set(lines(await readFile(excl, 'utf8').catch(() => '')));
    const wanted = [...BASE_EXCLUDE, ...(opts.exclude ?? []), ...(opts.toolCaches ?? [])];
    const add = [...new Set(wanted)].filter((e) => !have.has(e));
    if (add.length > 0) await appendFile(excl, add.join('\n') + '\n');
    this.#caches = [...new Set([...(opts.exclude ?? []), ...(opts.toolCaches ?? [])])];
    if ((await git(this.#target, ['rev-parse', '--verify', '-q', 'HEAD'])).code !== 0) {
      await must(this.#target, ['add', '-A']);
      await must(this.#target, ['commit', '-q', '--allow-empty', '-m', `база ${opts.tag}`]);
    }
    if ((await git(this.#target, ['rev-parse', '--verify', '-q', `refs/tags/${opts.tag}`])).code !== 0) await must(this.#target, ['tag', opts.tag, 'HEAD']);
    if (await untrack(this.#target, this.#caches)) await must(this.#target, ['commit', '-q', '-m', 'кеші інструментів поза git']);
    return { mainRef: await this.mainRef() };
  }

  async mainRef(): Promise<string> { return (await must(this.#target, ['rev-parse', 'main'])).trim(); }

  /**
   * Гілка `unit/<id>` вже є = продовжуємо її: незакомічене комітиться як wip (не `checkout -f`), потім гілка переноситься на поточний main.
   * Конфлікт перенесення не скасовує роботу: гілка лишається як є, а база diff = спільний предок з main, тож у diff потрапляють лише власні зміни одиниці.
   * `fresh: true` для службових копій (матриця, holdout, кластер): вони завжди мають бути рівно main, без залишків попереднього прогону.
   */
  async open(unitId: string, opts: { readonly fresh?: boolean } = {}): Promise<Workspace> {
    const dir = join(this.#root, safe(unitId)); const branch = `unit/${safe(unitId)}`;
    const main = await this.mainRef();
    const hasDir = await exists(join(dir, '.git'));
    const hasBranch = (await git(this.#target, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`])).code === 0;
    let base = main;
    if (opts.fresh === true || !hasBranch) {
      if (hasDir) {
        await must(dir, ['checkout', '-q', '-f', '-B', branch, 'main']);
        for (const f of lines(await must(dir, ['ls-files', '--others', '--exclude-standard']))) await rm(join(dir, f), { force: true });
      } else {
        await mkdir(this.#root, { recursive: true });
        await must(this.#target, ['worktree', 'add', '-q', '-f', '-B', branch, dir, 'main']);
      }
    } else {
      if (hasDir) {
        const cur = (await must(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
        if (cur !== branch) {
          await must(dir, ['add', '-A']);
          if ((await git(dir, ['diff', '--cached', '--quiet'])).code !== 0) await must(dir, ['commit', '-q', '-m', `wip перед відновленням ${unitId}`]);
          await must(dir, ['checkout', '-q', branch]);
        }
      } else {
        await mkdir(this.#root, { recursive: true });
        await git(this.#target, ['worktree', 'prune']);
        await must(this.#target, ['worktree', 'add', '-q', '-f', dir, branch]);
      }
      await must(dir, ['add', '-A']);
      if ((await git(dir, ['diff', '--cached', '--quiet'])).code !== 0) await must(dir, ['commit', '-q', '-m', `wip відновлення ${unitId}`]);
      const r = await git(dir, ['rebase', 'main']);
      if (r.code !== 0) {
        await git(dir, ['rebase', '--abort']);
        base = (await must(dir, ['merge-base', 'main', 'HEAD'])).trim();
      }
    }
    const ws = new GitWorkspace(unitId, dir, branch, base, () => this.#caches);
    this.#open.set(unitId, ws);
    await this.#afterOpen?.(dir);
    return ws;
  }

  #own(ws: Workspace): GitWorkspace {
    const own = this.#open.get(ws.unitId);
    if (own === undefined || own.dir !== ws.dir) throw new Error(`копія ${ws.unitId} відкрита не цим портом`);
    return own;
  }

  async rebase(ws: Workspace): Promise<RebaseResult> {
    const own = this.#own(ws);
    await own.commit(`одиниця ${own.unitId}`);
    // wip-коміти сесій зводяться в один: у main йде одна зміна на одиницю, а rebase не повторює конфлікт на кожному wip.
    const fork = (await must(own.dir, ['merge-base', 'main', 'HEAD'])).trim();
    if (Number((await must(own.dir, ['rev-list', '--count', `${fork}..HEAD`])).trim()) > 1) {
      await must(own.dir, ['reset', '-q', '--soft', fork]);
      if ((await git(own.dir, ['diff', '--cached', '--quiet'])).code !== 0) await must(own.dir, ['commit', '-q', '-m', `одиниця ${own.unitId}`]);
    }
    const r = await git(own.dir, ['rebase', 'main']);
    if (r.code === 0) { own.rebased(await this.mainRef()); return { ok: true, head: (await must(own.dir, ['rev-parse', 'HEAD'])).trim() }; }
    const conflictFiles = lines((await git(own.dir, ['diff', '--name-only', '--diff-filter=U'])).out);
    await git(own.dir, ['rebase', '--abort']);
    if (conflictFiles.length === 0) throw new Error(`git rebase: ${(r.err || r.out).trim().slice(-300)}`);
    return { ok: false, conflictFiles };
  }

  async merge(ws: Workspace): Promise<MergeResult> {
    const own = this.#own(ws);
    // Кеш інструмента в головній копії змінюється сам (фоновий запуск); він не робота людини, тож скидається, щоб не блокувати fast-forward.
    const dirty = lines((await git(this.#target, ['diff', '--name-only', 'HEAD'])).out);
    if (dirty.length > 0 && dirty.every((f) => coveredBy(f, this.#caches))) await must(this.#target, ['checkout', '-q', 'HEAD', '--', ...dirty]);
    const r = await git(this.#target, ['merge', '--ff-only', '-q', own.branch]);
    if (r.code !== 0) return { ok: false, reason: (r.err || r.out).trim().slice(-300) };
    return { ok: true, head: await this.mainRef() };
  }

  /** Гілка одиниці вже влита в main: гілки немає, вона предок main або не має власних змін відносно main. */
  async isMerged(unitId: string): Promise<boolean> {
    const branch = `unit/${safe(unitId)}`;
    if ((await git(this.#target, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`])).code !== 0) return false;
    if ((await git(this.#target, ['merge-base', '--is-ancestor', branch, 'main'])).code === 0) return true;
    return (await git(this.#target, ['diff', '--quiet', `main...${branch}`])).code === 0;
  }
}
