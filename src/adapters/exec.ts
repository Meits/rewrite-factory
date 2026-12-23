import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';

export interface ExecResult { readonly code: number | null; readonly out: string; readonly timedOut: boolean }

export function run(cmd: string, args: readonly string[], cwd: string, timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<ExecResult> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env } });
    let out = ''; let timedOut = false;
    const t = setTimeout(() => { timedOut = true; p.kill('SIGKILL'); }, timeoutMs);
    p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => { clearTimeout(t); resolve({ code, out: out.slice(-20000), timedOut }); });
    p.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out: String(e), timedOut }); });
  });
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => { const port = (s.address() as { port: number }).port; s.close(() => resolve(port)); });
    s.on('error', reject);
  });
}

export interface RunningServer { readonly baseUrl: string; stop(): Promise<void>; /** Керування БД цієї цілі (якщо профіль її описує). */ readonly dbAdmin?: import('../ports/database.ts').DbAdmin }

/** Запускає процес-сервер (команда отримує порт аргументом), чекає на відповідь, повертає stop(). Зупиняє лише те, що запустив. */
export async function startServer(args: readonly string[], cwd: string, timeoutMs = 10000): Promise<RunningServer> {
  const port = await freePort();
  const child: ChildProcess = spawn(process.execPath, [...args, String(port)], { cwd, stdio: 'ignore' });
  const baseUrl = `http://127.0.0.1:${port}`;
  const start = Date.now();
  for (;;) {
    try { const r = await fetch(baseUrl + '/'); if (r.status < 500) break; } catch { /* ще не піднявся */ }
    if (Date.now() - start > timeoutMs) { child.kill('SIGKILL'); throw new Error(`сервер не піднявся за ${timeoutMs} мс`); }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { baseUrl, stop: async () => { child.kill('SIGTERM'); } };
}
