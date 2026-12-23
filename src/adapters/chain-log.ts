import { appendFile, mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { maskSecrets } from '../core/secrets.ts';
import type { EventLog, FactoryEvent } from '../ports/event-log.ts';

const sha = (t: string) => createHash('sha256').update(t).digest('hex');

const tails = new Map<string, Promise<unknown>>();

/** Виконує fn після всіх попередніх викликів з тим самим ключем: один писач на ресурс у межах процесу, помилка одного не зупиняє наступні. */
export function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = tails.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => undefined);
  tails.set(key, tail);
  void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  return next;
}
const SUFFIX = /,"hash":"([0-9a-f]{64})"\}$/;

/** Журнал із ланцюжком хешів: кожна подія містить prev (хеш попередньої) і власний hash. Дописати/підмінити посеред = ланцюжок рветься. */
export class ChainedLog implements EventLog {
  readonly #path: string; readonly #secrets: readonly string[];
  constructor(path: string, secrets: readonly string[] = []) { this.#path = path; this.#secrets = secrets; }

  async #lastHash(): Promise<string> {
    try {
      const lines = (await readFile(this.#path, 'utf8')).split('\n').filter(Boolean);
      return SUFFIX.exec(lines.at(-1) ?? '')?.[1] ?? 'GENESIS';
    } catch { return 'GENESIS'; }
  }

  append(event: FactoryEvent): Promise<void> {
    return serialize(this.#path, () => this.#write(event));
  }

  async #write(event: FactoryEvent): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true });
    const body = maskSecrets(JSON.stringify({ ts: new Date().toISOString(), ...event, prev: await this.#lastHash() }), this.#secrets);
    await appendFile(this.#path, body.slice(0, -1) + `,"hash":"${sha(body)}"}\n`, 'utf8');
  }
}

export type ChainCheck = { readonly ok: true; readonly events: number } | { readonly ok: false; readonly events: number; readonly brokenAt: number; readonly reason: string };

export async function verifyChain(path: string): Promise<ChainCheck> {
  let lines: string[];
  try { lines = (await readFile(path, 'utf8')).split('\n').filter(Boolean); } catch { return { ok: true, events: 0 }; }
  let prev = 'GENESIS';
  for (let i = 0; i < lines.length; i++) {
    const m = SUFFIX.exec(lines[i]!);
    if (!m) return { ok: false, events: lines.length, brokenAt: i + 1, reason: 'немає hash' };
    const body = lines[i]!.replace(SUFFIX, '}');
    if (sha(body) !== m[1]) return { ok: false, events: lines.length, brokenAt: i + 1, reason: 'вміст не збігається з hash' };
    if (JSON.parse(body).prev !== prev) return { ok: false, events: lines.length, brokenAt: i + 1, reason: 'prev не збігається (рядок вилучено/вставлено)' };
    prev = m[1]!;
  }
  return { ok: true, events: lines.length };
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };

/** Один контролер на Store: lock.json з pid. Живий власник = відмова; мертвий = замок знімається, подія про це йде в журнал. */
export async function acquireStoreLock(storeDir: string, log?: EventLog, runId = 'store'): Promise<() => Promise<void>> {
  await mkdir(storeDir, { recursive: true });
  const p = join(storeDir, 'lock.json');
  for (let attempt = 0; attempt < 2; attempt++) {
    try { await writeFile(p, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' }); return async () => { await unlink(p).catch(() => undefined); }; }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const owner = JSON.parse(await readFile(p, 'utf8').catch(() => '{}')) as { pid?: number };
      if (typeof owner.pid === 'number' && alive(owner.pid)) throw new Error(`Store зайнятий контролером pid ${owner.pid}`);
      await unlink(p).catch(() => undefined);
      await log?.append({ runId, type: 'lock_recovered', data: { deadPid: owner.pid ?? null } });
    }
  }
  throw new Error('не вдалося взяти замок Store');
}

/**
 * Короткий запис у Store: спершу черга в процесі (паралельні оцінки одного драйвера), потім замок для іншого процесу з очікуванням.
 * Замок не тримається на час оцінки, інакше дві оцінки не могли б іти одночасно.
 */
export async function withStoreWrite<T>(storeDir: string, log: EventLog | undefined, runId: string, fn: () => Promise<T>, waitMs = 30_000): Promise<T> {
  return serialize(`store:${storeDir}`, async () => {
    const t0 = Date.now();
    for (;;) {
      let release: (() => Promise<void>) | undefined;
      try { release = await acquireStoreLock(storeDir, log, runId); }
      catch (e) {
        if (!/зайнятий/.test((e as Error).message) || Date.now() - t0 > waitMs) throw e;
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      try { return await fn(); } finally { await release(); }
    }
  });
}
