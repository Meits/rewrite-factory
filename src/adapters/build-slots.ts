import { execFile } from 'node:child_process';
import { access, copyFile, lstat, mkdir, readdir, rm, utimes } from 'node:fs/promises';
import { dirname, join, normalize, relative } from 'node:path';

/**
 * Постійні слоти збірки: каталог `scratch/slot-<k>` є git worktree цілі без checkout (індекс порожній), тож `git ls-files -o`
 * показує все, що в ньому лежить. Залежності живуть у слоті між оцінками, а вихідники синхронізуються з кандидатом.
 */
export interface BuildSlot { readonly name: string; readonly dir: string }

/** Оренда слота однією оцінкою: слот береться при першому `slot()` і повертається в `release()`. */
export interface SlotLease {
  slot(): Promise<BuildSlot>;
  release(): Promise<void>;
}

export interface BuildSlotsOptions {
  /** Репозиторій цілі (`<runDir>/target`): у ньому створюються worktree слотів. */
  readonly repo: string;
  /** Тека слотів (`<runDir>/scratch`). */
  readonly root: string;
  /** Слотів для звичайних оцінок: кількість паралельних оцінок. */
  readonly evals: number;
  /** Ідентифікатори оцінок черги злиття й службових прогонів main: вони мають окремий слот. */
  readonly mainIds?: readonly string[];
}

interface Pool { readonly free: string[]; readonly waiters: ((name: string) => void)[] }

const gitOut = (cwd: string, args: readonly string[]): Promise<{ code: number; out: string; err: string }> => new Promise((resolve) => {
  execFile('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, maxBuffer: 256 * 1024 * 1024, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (e, out, err) => {
    resolve({ code: e === null ? 0 : typeof (e as { code?: unknown }).code === 'number' ? (e as { code: number }).code : 1, out, err });
  });
});

const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false);

export class BuildSlots {
  readonly #o: BuildSlotsOptions;
  readonly #mainIds: ReadonlySet<string>;
  readonly #pools: Record<'eval' | 'main', Pool>;
  readonly #created = new Map<string, Promise<void>>();

  constructor(o: BuildSlotsOptions) {
    if (o.evals < 1) throw new Error('слотів оцінки має бути щонайменше 1');
    this.#o = o;
    this.#mainIds = new Set(o.mainIds ?? []);
    this.#pools = {
      eval: { free: Array.from({ length: o.evals }, (_, i) => `slot-${i}`), waiters: [] },
      main: { free: ['slot-main'], waiters: [] },
    };
  }

  /** Кількість слотів загалом: k оцінок + 1 для main. */
  get size(): number { return this.#o.evals + 1; }

  lease(unitId: string): SlotLease {
    const pool = this.#pools[this.#mainIds.has(unitId) ? 'main' : 'eval'];
    let held: Promise<BuildSlot> | undefined;
    let name: string | undefined;
    return {
      slot: () => held ??= this.#take(pool).then(async (n) => {
        name = n;
        const dir = join(this.#o.root, n);
        await this.#ensure(dir);
        return { name: n, dir };
      }),
      release: async () => {
        if (held === undefined) return;
        const h = held; held = undefined;
        await h.catch(() => undefined);
        if (name === undefined) return;
        const n = name; name = undefined;
        const next = pool.waiters.shift();
        if (next !== undefined) next(n); else pool.free.push(n);
      },
    };
  }

  #take(pool: Pool): Promise<string> {
    const n = pool.free.shift();
    return n !== undefined ? Promise.resolve(n) : new Promise((r) => pool.waiters.push(r));
  }

  #ensure(dir: string): Promise<void> {
    let p = this.#created.get(dir);
    if (p === undefined) {
      p = (async () => {
        if (await exists(join(dir, '.git'))) return;
        await mkdir(dirname(dir), { recursive: true });
        await gitOut(this.#o.repo, ['worktree', 'prune']);
        for (let n = 0; ; n++) {
          const r = await gitOut(this.#o.repo, ['worktree', 'add', '-q', '-f', '--detach', '--no-checkout', dir, 'HEAD']);
          if (r.code === 0) return;
          if (n >= 8 || !/\.lock|cannot lock/.test(r.err)) throw new Error(`git worktree add ${dir}: код ${r.code}: ${r.err.trim().slice(-300)}`);
          await new Promise((res) => setTimeout(res, 500 * (n + 1)));
        }
      })();
      this.#created.set(dir, p);
      p.catch(() => this.#created.delete(dir));
    }
    return p;
  }
}

export interface PrepareReport { readonly copied: number; readonly unchanged: number; readonly removed: number }

interface Entry { readonly size: number; readonly mtimeMs: number }

async function candidateFiles(root: string, skip: ReadonlySet<string>): Promise<Map<string, Entry>> {
  const out = new Map<string, Entry>();
  async function walk(dir: string): Promise<void> {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (skip.has(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) { const st = await lstat(p); out.set(relative(root, p), { size: st.size, mtimeMs: st.mtimeMs }); }
    }
  }
  await walk(root);
  return out;
}

/**
 * Приводить слот до стану «рівно вихідники кандидата + збережені каталоги залежностей».
 * Перелік зайвого береться з `git ls-files -o` слота (разом з ігнорованим), а не з `git clean`: видалення йде лише через fs.rm по цьому переліку.
 * `keep`: шляхи каталогів залежностей відносно кореня слота; їх не читають і не видаляють.
 */
export async function prepareSlot(slotDir: string, candidateDir: string, skip: ReadonlySet<string>, keep: readonly string[]): Promise<PrepareReport> {
  const files = await candidateFiles(candidateDir, skip);
  const keepNorm = keep.map((k) => normalize(k).replace(/\/+$/, ''));
  const listed = await gitOut(slotDir, ['ls-files', '-z', '-c', '-o', '--', '.', ...keepNorm.map((k) => `:(exclude)${k}`)]);
  if (listed.code !== 0) throw new Error(`git ls-files у слоті ${slotDir}: код ${listed.code}: ${listed.err.trim().slice(-300)}`);
  let removed = 0;
  for (const rel of listed.out.split('\0').filter(Boolean)) {
    if (files.has(rel)) continue;
    await rm(join(slotDir, rel), { force: true });
    removed++;
  }
  let copied = 0; let unchanged = 0;
  for (const [rel, src] of files) {
    const dst = join(slotDir, rel);
    const cur = await lstat(dst).catch(() => undefined);
    if (cur !== undefined && cur.isFile() && cur.size === src.size && Math.abs(cur.mtimeMs - src.mtimeMs) < 1) { unchanged++; continue; }
    await mkdir(dirname(dst), { recursive: true });
    if (cur !== undefined && !cur.isFile()) await rm(dst, { recursive: true, force: true });
    await copyFile(join(candidateDir, rel), dst);
    await utimes(dst, new Date(), new Date(src.mtimeMs));
    copied++;
  }
  return { copied, unchanged, removed };
}
