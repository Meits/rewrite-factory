import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { access, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { run, freePort } from './exec.ts';
import { readTree } from './fs-tree.ts';
import { withFileLock } from '../core/resource-pool.ts';
import type { StackComponent } from '../gates/context.ts';

export interface BuildReport {
  readonly ok: boolean;
  readonly evidence: string[];
  readonly built: readonly { readonly name: string; readonly files: number }[];
  /** Тривалість кроків (залежності, збірка) для доказів G2. */
  readonly steps?: readonly string[];
}

const tail = (s: string): string => s.trim().split('\n').slice(-3).join(' | ').slice(0, 300);

const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false);
const CLONE_FLAGS: readonly string[] = process.platform === 'darwin' ? ['-cR'] : ['-a', '--reflink=auto'];

/** Мітка в каталозі залежностей: ключ кешу, за яким вони встановлені; збіг дозволяє не чіпати їх між оцінками. */
const DEPS_MARK = '.factory-deps-key';
const CACHE_KEY_LEN = 24;

type Install = { ok: boolean; fromCache: boolean; reused: boolean; out: string; code: number | null; timedOut: boolean };
const installed = (r: { code: number | null; out: string; timedOut: boolean }, fromCache: boolean): Install => ({ ok: r.code === 0, fromCache, reused: false, out: r.out, code: r.code, timedOut: r.timedOut });
const ready = (fromCache: boolean, reused: boolean): Install => ({ ok: true, fromCache, reused, out: '', code: 0, timedOut: false });

/** Ключ кешу залежностей компонента: хеш lock-файла й команди встановлення; undefined, якщо кешувати нема за чим. */
async function depsKey(cwd: string, c: StackComponent): Promise<string | undefined> {
  if (c.deps === undefined || c.install === undefined) return undefined;
  const lock = await readFile(join(cwd, c.deps.lockFile), 'utf8').catch(() => undefined);
  if (lock === undefined) return undefined;
  return createHash('sha256').update(lock).update('\0' + c.install.cmd + '\0' + c.install.args.join('\0')).digest('hex').slice(0, CACHE_KEY_LEN);
}

/** Установлення залежностей з кешем за хешем lock-файлу й команди: мітка в каталозі збігається = нічого не робимо, кеш = клон, інакше install. */
async function installWithCache(cwd: string, c: StackComponent, cacheDir: string | undefined): Promise<Install> {
  const cmd = c.install!;
  const key = await depsKey(cwd, c);
  if (c.deps === undefined || cacheDir === undefined || key === undefined) return installed(await run(cmd.cmd, cmd.args, cwd, cmd.timeoutMs, cmd.env), false);
  const cached = join(cacheDir, `${c.name}-${key}`); const target = join(cwd, c.deps.dir); const mark = join(target, DEPS_MARK);
  if ((await readFile(mark, 'utf8').catch(() => undefined)) === key) return ready(false, true);
  // Мітки немає або ключ інший: залежності вважаються недостовірними, поки не встановлені заново.
  await rm(mark, { force: true });
  const fromCache = async (): Promise<boolean> => {
    if (!(await exists(cached))) return false;
    await rm(target, { recursive: true, force: true });
    if ((await run('cp', [...CLONE_FLAGS, cached, target], cwd, 120_000)).code !== 0) return false;
    await writeFile(mark, key);
    return true;
  };
  if (await fromCache()) return ready(true, false);
  // Під замком заповнення кешу: друга одночасна збірка чекає й бере готове, а не ставить залежності вдруге; суфікс tmp унікальний, бо pid однаковий у межах процесу.
  return withFileLock(`${cached}.lock`, async () => {
    if (await fromCache()) return ready(true, false);
    const r = await run(cmd.cmd, cmd.args, cwd, cmd.timeoutMs, cmd.env);
    if (r.code === 0 && await exists(target)) {
      const tmp = `${cached}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
      if ((await run('cp', [...CLONE_FLAGS, target, tmp], cwd, 120_000)).code === 0) await rename(tmp, cached).catch(() => rm(tmp, { recursive: true, force: true }));
      await writeFile(mark, key);
    }
    return installed(r, false);
  }, cmd.timeoutMs + 120_000);
}

/**
 * Клонує готові залежності з кешу в `root`, лише де каталогу ще немає й кеш для ключа існує; install не запускається.
 * Для робочих копій виконавців: один клон при відкритті замість симлінка на чужий vendor (PHP розвʼязує симлінк і шукає класи в чужій копії).
 */
export async function cloneCachedDeps(root: string, components: readonly StackComponent[], cacheDir: string): Promise<readonly string[]> {
  const cloned: string[] = [];
  for (const c of components) {
    const cwd = join(root, c.dir);
    const key = await depsKey(cwd, c);
    if (key === undefined || c.deps === undefined) continue;
    const target = join(cwd, c.deps.dir); const cached = join(cacheDir, `${c.name}-${key}`);
    if (await exists(target) || !(await exists(cached))) continue;
    if ((await run('cp', [...CLONE_FLAGS, cached, target], cwd, 120_000)).code !== 0) { await rm(target, { recursive: true, force: true }); continue; }
    await writeFile(join(target, DEPS_MARK), key);
    cloned.push(c.name);
  }
  return cloned;
}

/** Збирає компоненти по черзі у `root` (чиста копія кандидата); перша відмова зупиняє і називає компонент. */
export async function buildComponents(root: string, components: readonly StackComponent[], depCacheDir?: string): Promise<BuildReport> {
  const built: { name: string; files: number }[] = [];
  const steps: string[] = [];
  const timed = async <T>(label: string, fn: () => Promise<T>, note?: (r: T) => string): Promise<T> => {
    const t0 = Date.now(); const r = await fn();
    steps.push(`${label} ${Date.now() - t0} мс${note === undefined ? '' : ` (${note(r)})`}`);
    return r;
  };
  for (const c of components) {
    const cwd = join(root, c.dir);
    if (c.install !== undefined) {
      const i = await timed(`${c.name}: залежності`, () => installWithCache(cwd, c, depCacheDir), (r) => (r.reused ? 'мітка збігається, збережені' : r.fromCache ? 'клон з кешу' : 'install'));
      if (!i.ok) return { ok: false, built, steps, evidence: [`${c.name}: install: код ${i.code}${i.timedOut ? ' (таймаут)' : ''}`, tail(i.out)] };
    }
    if (c.build !== undefined) {
      const r = await timed(`${c.name}: збірка`, () => run(c.build.cmd, c.build.args, cwd, c.build.timeoutMs, c.build.env));
      if (r.code !== 0) return { ok: false, built, steps, evidence: [`${c.name}: build: код ${r.code}${r.timedOut ? ' (таймаут)' : ''}`, tail(r.out)] };
    }
    let files = 0;
    if (c.outputDir !== undefined) {
      files = Object.keys(await readTree(join(cwd, c.outputDir)).catch(() => ({}))).length;
      if (files === 0) return { ok: false, built, steps, evidence: [`${c.name}: збірка не створила вихідних файлів у ${c.outputDir}`] };
    }
    built.push({ name: c.name, files });
  }
  return { ok: true, built, steps, evidence: built.map((b) => `${b.name}: збірка ок${b.files > 0 ? `, файлів ${b.files}` : ''}`) };
}

export interface RunningStack { readonly baseUrl: string; readonly urls: Readonly<Record<string, string>>; stop(): Promise<void> }

interface Started { readonly name: string; readonly child: ChildProcess; readonly exited: Promise<void> }

function killGroup(child: ChildProcess, sig: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try { process.kill(-child.pid, sig); } catch { /* група вже завершилась */ }
}

function descendants(root: number): number[] {
  const r = spawnSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' });
  const kids = new Map<number, number[]>();
  for (const line of r.stdout.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid === undefined || ppid === undefined || Number.isNaN(pid) || Number.isNaN(ppid)) continue;
    kids.set(ppid, [...(kids.get(ppid) ?? []), pid]);
  }
  const out: number[] = []; const queue = [root];
  for (let p = queue.shift(); p !== undefined; p = queue.shift()) for (const k of kids.get(p) ?? []) { out.push(k); queue.push(k); }
  return out;
}

const signalPid = (pid: number, sig: NodeJS.Signals): void => {
  try { process.kill(pid, sig); } catch { /* процес уже завершився */ }
};

const settles = async (p: Promise<unknown>, ms: number): Promise<boolean> =>
  (await Promise.race([p.then(() => true), new Promise<false>((r) => setTimeout(() => r(false), ms))]));

async function stopOne(s: Started, graceMs: number): Promise<void> {
  const pid = s.child.pid;
  const kin = pid === undefined ? [] : descendants(pid);
  killGroup(s.child, 'SIGTERM');
  for (const k of kin) signalPid(k, 'SIGTERM');
  if (await settles(s.exited, graceMs)) return;
  killGroup(s.child, 'SIGKILL');
  for (const k of kin) signalPid(k, 'SIGKILL');
  s.child.stdout?.destroy(); s.child.stderr?.destroy();
  await settles(s.exited, graceMs);
}

function substitute(text: string, port: number, urls: Readonly<Record<string, string>>, db: Readonly<Record<string, string>>): string {
  return text.replace(/\{port\}|\{url:([\w-]+)\}|\{db:(\w+)\}/g, (m, url: string | undefined, dbKey: string | undefined) => {
    if (m === '{port}') return String(port);
    const v = url !== undefined ? urls[url] : db[dbKey!];
    if (v === undefined) throw new Error(`невідомий плейсхолдер ${m}`);
    return v;
  });
}

/**
 * Піднімає компоненти зі `start` по черзі на вільних портах, чекає готовності (readyPath < 500).
 * Процеси стартують власною групою, тож stop() прибирає й нащадків. Збій будь-якого компонента зупиняє вже запущені.
 * baseUrl = адреса останнього піднятого компонента (точка входу).
 */
export async function startStack(root: string, components: readonly StackComponent[], dbEnv: Readonly<Record<string, string>> = {}, graceMs = 2000, presetUrls: Readonly<Record<string, string>> = {}): Promise<RunningStack> {
  const started: Started[] = [];
  // Заздалегідь відомі адреси (еталон замість api) доступні як `{url:<name>}`, хоча компонент не стартує.
  const urls: Record<string, string> = { ...presetUrls };
  const stop = async (): Promise<void> => { for (const s of [...started].reverse()) await stopOne(s, graceMs); };
  let last = '';
  try {
    for (const c of components) {
      if (c.start === undefined) continue;
      const spec = c.start;
      const port = await freePort();
      const sub = (t: string) => substitute(t, port, urls, dbEnv);
      const env = { ...process.env, ...dbEnv, ...Object.fromEntries(Object.entries(spec.env ?? {}).map(([k, v]) => [k, sub(v)])) };
      const child = spawn(spec.cmd, spec.args.map(sub), { cwd: join(root, c.dir), env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = ''; let spawnError = '';
      child.stdout!.on('data', (d) => (output = (output + d).slice(-2000)));
      child.stderr!.on('data', (d) => (output = (output + d).slice(-2000)));
      child.on('error', (e) => { spawnError = String(e); });
      const exited = new Promise<void>((r) => { child.on('close', () => r()); child.on('error', () => r()); });
      started.push({ name: c.name, child, exited });
      let dead = false; void exited.then(() => { dead = true; });
      const url = `http://127.0.0.1:${port}`;
      const t0 = Date.now();
      for (;;) {
        if (dead) throw new Error(`${c.name}: процес завершився до готовності: ${spawnError || tail(output)}`);
        try { const r = await fetch(url + spec.readyPath, { signal: AbortSignal.timeout(2000) }); if (r.status < 500) break; } catch { /* ще не піднявся */ }
        if (Date.now() - t0 > spec.readyTimeoutMs) throw new Error(`${c.name}: не готовий за ${spec.readyTimeoutMs} мс: ${tail(output)}`);
        await new Promise((r) => setTimeout(r, 100));
      }
      urls[c.name] = url; last = url;
    }
  } catch (e) { await stop(); throw e; }
  if (last === '') throw new Error('жоден компонент не має start');
  return { baseUrl: last, urls, stop };
}
