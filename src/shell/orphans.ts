import { execFile } from 'node:child_process';
import { sep } from 'node:path';
import { ORPHAN, realProcs, type Proc } from './gc.ts';

export interface OrphanDeps {
  listProcs(): Promise<readonly Proc[]>;
  kill(pid: number): void;
  /** Імена всіх контейнерів; null = Docker недоступний. */
  dockerList(): Promise<readonly string[] | null>;
  dockerRm(name: string): Promise<void>;
}

export interface OrphanReport { readonly killed: readonly { pid: number; cmd: string }[]; readonly containers: readonly string[]; readonly dockerAvailable: boolean }

const EVAL_PREFIX = 'rf-eval-';

const docker = (args: readonly string[]): Promise<{ ok: boolean; out: string }> =>
  new Promise((res) => execFile('docker', [...args], (e, out, err) => res({ ok: e === null, out: out + err })));

const defaultDeps: OrphanDeps = {
  listProcs: realProcs,
  kill: (pid) => { process.kill(pid, 'SIGTERM'); },
  async dockerList() {
    const r = await docker(['ps', '-a', '--format', '{{.Names}}']);
    return r.ok ? r.out.split('\n').map((s) => s.trim()).filter(Boolean) : null;
  },
  async dockerRm(name) { const r = await docker(['rm', '-f', name]); if (!r.ok) throw new Error(`docker rm ${name}: ${r.out.trim()}`); },
};

/**
 * Прибирає залишки попередніх запусків: процеси без батька (ppid = 1) з cwd у теці прогону за шаблонами gc і контейнери rf-eval-*.
 * Викликається до першої оцінки поточного запуску, коли власних контейнерів ще немає.
 */
export async function reapOrphans(runDir: string, over: Partial<OrphanDeps> = {}): Promise<OrphanReport> {
  const deps = { ...defaultDeps, ...over };
  const killed: { pid: number; cmd: string }[] = [];
  for (const p of await deps.listProcs()) {
    const inside = p.cwd === runDir || p.cwd.startsWith(runDir + sep);
    if (p.ppid !== 1 || !inside || !ORPHAN.some((re) => re.test(p.cmd))) continue;
    try { deps.kill(p.pid); killed.push({ pid: p.pid, cmd: p.cmd.slice(0, 80) }); } catch { /* процес уже завершився */ }
  }
  const names = await deps.dockerList();
  const containers: string[] = [];
  for (const n of (names ?? []).filter((x) => x.startsWith(EVAL_PREFIX))) { await deps.dockerRm(n); containers.push(n); }
  return { killed, containers, dockerAvailable: names !== null };
}
