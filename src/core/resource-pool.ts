import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Пул обмежує кількість одночасних робіт кожного виду (агенти, оцінки); черга FIFO, виняток однієї роботи не зачіпає інші. */
export interface Pool<K extends string = string> {
  run<T>(kind: K, fn: () => Promise<T>): Promise<T>;
  /** Найбільше одночасних робіт кожного виду за життя пулу: доказ, що ліміт не перевищено. */
  peak(): Readonly<Record<string, number>>;
}

export function createPool<K extends string>(limits: Readonly<Record<K, number>>): Pool<K> {
  for (const [k, n] of Object.entries<number>(limits)) if (!Number.isInteger(n) || n < 1) throw new Error(`ліміт пулу «${k}» має бути цілим ≥ 1, отримано ${n}`);
  const active: Record<string, number> = {}; const peaks: Record<string, number> = {};
  const waiting: Record<string, (() => void)[]> = {};
  return {
    async run(kind, fn) {
      const limit = (limits as Record<string, number | undefined>)[kind];
      if (limit === undefined) throw new Error(`невідомий вид ресурсу «${kind}»; відомі: ${Object.keys(limits).join(', ')}`);
      if ((active[kind] ?? 0) >= limit) await new Promise<void>((res) => (waiting[kind] ??= []).push(res));
      else active[kind] = (active[kind] ?? 0) + 1;
      peaks[kind] = Math.max(peaks[kind] ?? 0, active[kind] ?? 0);
      try { return await fn(); }
      finally {
        const next = waiting[kind]?.shift();
        if (next !== undefined) next(); else active[kind] = (active[kind] ?? 1) - 1;
      }
    },
    peak: () => ({ ...peaks }),
  };
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };

/**
 * Файловий замок між процесами і в межах одного: mkdir атомарний, власник пишеться в pid. Замок мертвого процесу знімається.
 * Усередині одного процесу pid збігається, тому живий замок чекає, а не відбирається.
 */
export async function withFileLock<T>(lockDir: string, fn: () => Promise<T>, waitMs = 120_000): Promise<T> {
  const t0 = Date.now();
  await mkdir(dirname(lockDir), { recursive: true });
  for (;;) {
    try { await mkdir(lockDir); break; }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const pid = Number(await readFile(join(lockDir, 'pid'), 'utf8').catch(() => ''));
      if (Number.isInteger(pid) && pid > 0 && !alive(pid)) { await rm(lockDir, { recursive: true, force: true }); continue; }
      if (Date.now() - t0 > waitMs) throw new Error(`замок ${lockDir} не звільнився за ${waitMs} мс`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  try { await writeFile(join(lockDir, 'pid'), String(process.pid)); return await fn(); }
  finally { await rm(lockDir, { recursive: true, force: true }); }
}
