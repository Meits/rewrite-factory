import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { ChainedLog } from '../adapters/chain-log.ts';
import { readProgress, writeProgress } from './progress.ts';
import { pulseAt } from '../core/run-progress.ts';

export interface SuperviseOptions {
  readonly cmd: string; readonly args: readonly string[]; readonly cwd: string; readonly storeDir: string;
  /** Скільки без ознак роботи (lastWorkAt) вважається зависанням. */
  readonly staleMs: number; readonly pollMs: number; readonly maxRestarts: number;
  readonly runId: string; readonly env?: NodeJS.ProcessEnv;
  /** Підкоманда робочого процесу (capture, drive): лише для журналу. */
  readonly stage?: string;
  /** Пауза перед перезапуском зростає: N-й перезапуск чекає N × restartDelayMs (аварійний цикл не спалює ліміт за секунди). */
  readonly restartDelayMs?: number;
  /** Додаткові коди виходу, після яких перезапуск не допоможе (поряд із TERMINAL_STOP). */
  readonly terminalCodes?: readonly number[];
  /** Скільки чекати після SIGTERM групі, перш ніж SIGKILL: виконавці в окремих групах гаситься обробником сигналу воркера. */
  readonly killGraceMs?: number;
}
/** Код виходу воркера «зупинка за станом»: перезапуск нічого не змінить, супервізор не перезапускає. */
export const TERMINAL_STOP = 3;
export type SuperviseResult = { readonly ok: true; readonly restarts: number } | { readonly ok: false; readonly restarts: number; readonly reason: string };

const sleep = (ms: number) => new Promise<'poll'>((r) => setTimeout(() => r('poll'), ms));

/**
 * Наглядач: сам запускає робочий процес, стежить за пульсом (lastWorkAt, а без нього updatedAt у run-progress.json), при простої вбиває ВСЮ групу
 * процесів (worker + його Chrome) і перезапускає. Робочий етап відновлюється з місця зупинки. Після maxRestarts: STOPPED з причиною.
 * Людина чи сесія Claude для цього не потрібні.
 */
export async function supervise(o: SuperviseOptions): Promise<SuperviseResult> {
  mkdirSync(o.storeDir, { recursive: true });
  const log = new ChainedLog(join(o.storeDir, 'events.jsonl'));
  let restarts = 0;
  // Сигнал супервізору мусить дійти до драйвера: інакше його група лишається сиротою після кожної зупинки.
  let stopSig: NodeJS.Signals | undefined;
  let wake!: (v: 'stop') => void;
  const stopped = new Promise<'stop'>((r) => { wake = r; });
  const onSignal = (sig: NodeJS.Signals): void => { stopSig ??= sig; wake('stop'); };
  const sigs = ['SIGTERM', 'SIGINT'] as const;
  for (const sg of sigs) process.on(sg, onSignal);
  try { return await superviseLoop(); } finally { for (const sg of sigs) process.off(sg, onSignal); }

  async function superviseLoop(): Promise<SuperviseResult> {
  for (;;) {
    const started = Date.now();
    const out = openSync(join(o.storeDir, 'worker.log'), 'a');
    const child = spawn(o.cmd, [...o.args], { cwd: o.cwd, env: { ...process.env, ...o.env }, detached: true, stdio: ['ignore', out, out] });
    closeSync(out);
    await log.append({ runId: o.runId, type: 'worker_start', data: { pid: child.pid ?? null, restarts, stage: o.stage ?? 'capture' } });
    const exit = new Promise<number | null>((res) => { child.on('exit', (c) => res(c)); child.on('error', () => res(-1)); });
    let reason: string | undefined; let code: number | null = null;
    // Спершу SIGTERM: воркер гасить власних виконавців, що сидять в окремих групах; SIGKILL лише якщо не вийшов.
    const terminate = async (): Promise<void> => {
      try { process.kill(-(child.pid as number), 'SIGTERM'); } catch { /* група вже зникла */ }
      const gone = await Promise.race([exit.then(() => true), sleep(o.killGraceMs ?? 10_000).then(() => false)]);
      if (!gone) { try { process.kill(-(child.pid as number), 'SIGKILL'); } catch { /* група вже зникла */ } await exit; }
    };
    for (;;) {
      const r = await Promise.race([exit, sleep(o.pollMs), stopped]);
      if (r === 'stop') {
        await terminate();
        await log.append({ runId: o.runId, type: 'supervisor_signal', data: { signal: stopSig ?? null, restarts } });
        return { ok: false, restarts, reason: `супервізор отримав ${stopSig ?? 'сигнал'}: драйвер зупинено` };
      }
      if (r !== 'poll') { code = r; break; }
      const p = await readProgress(o.storeDir);
      const quiet = Date.now() - Math.max(started, p ? pulseAt(p) : 0);
      if (quiet > o.staleMs) {
        reason = `немає пульсу ${Math.round(quiet / 1000)} с`;
        await terminate();
        code = null; break;
      }
    }
    if (reason === undefined && code !== null && (code === TERMINAL_STOP || (o.terminalCodes?.includes(code) ?? false))) {
      await log.append({ runId: o.runId, type: 'worker_done', data: { restarts, terminalStop: true } });
      return { ok: false, restarts, reason: `воркер зупинився за станом (STOPPED, код ${code}): перезапуск не допоможе` };
    }
    if (reason === undefined && code === 0) { await log.append({ runId: o.runId, type: 'worker_done', data: { restarts } }); return { ok: true, restarts }; }
    reason ??= `код виходу ${code}`;
    restarts++;
    await log.append({ runId: o.runId, type: 'worker_restart', data: { reason, restarts, max: o.maxRestarts } });
    if (restarts <= o.maxRestarts) await Promise.race([sleep(Math.min(60_000, (o.restartDelayMs ?? 5000) * restarts)), stopped]);
    if (stopSig !== undefined) {
      await log.append({ runId: o.runId, type: 'supervisor_signal', data: { signal: stopSig, restarts } });
      return { ok: false, restarts, reason: `супервізор отримав ${stopSig}: перезапуск скасовано` };
    }
    if (restarts > o.maxRestarts) {
      const why = `ліміт перезапусків ${o.maxRestarts} вичерпано; остання причина: ${reason}`;
      const p = await readProgress(o.storeDir);
      if (p) await writeProgress(o.storeDir, { ...p, state: 'STOPPED', updatedAt: new Date().toISOString(), waitingFor: why });
      await log.append({ runId: o.runId, type: 'run_stopped', data: { why } });
      return { ok: false, restarts: restarts - 1, reason: why };
    }
  }
  }
}
