import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { PHP_BIN } from '../profiles/laravel-angular.ts';

const run = promisify(execFile);

export const REFERENCE_TIMEOUT_MS = 10_000;

/** Оригінал має відповідати до старту v4: тихого переходу на заморожений запис немає. Рядок = причина відмови. */
export async function referenceDown(baseUrl: string, fetchFn: typeof fetch = fetch, timeoutMs = REFERENCE_TIMEOUT_MS): Promise<string | null> {
  try {
    const res = await fetchFn(baseUrl, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    // Будь-яка HTTP-відповідь (навіть 302 на логін чи 404) означає, що сервер живий.
    return res.status >= 100 ? null : `оригінал ${baseUrl} повернув статус ${res.status}`;
  } catch (e) { return `оригінал ${baseUrl} не відповідає за ${timeoutMs / 1000} с: ${(e as Error).message}`; }
}

/** Команда запуску закріпленої копії оригіналу; порт береться з baseUrl. */
export function referenceStartCommand(runDir: string, baseUrl: string, sourcePath: string | undefined): string {
  const port = new URL(baseUrl).port || '80';
  const dir = join(runDir, 'reference-src', sourcePath === undefined ? 'original' : basename(sourcePath));
  return `cd ${dir} && PORT=${port} NODE_ENV=production npm start`;
}

/** `route:list --json` → рядки `METHOD uri`; HEAD відкидається, бо він дублює GET. */
export function parseRouteList(json: string): string[] {
  const v: unknown = JSON.parse(json);
  if (!Array.isArray(v)) throw new Error('route:list --json: очікується масив');
  const out = new Set<string>();
  for (const r of v as { method?: unknown; uri?: unknown }[]) {
    if (typeof r.method !== 'string' || typeof r.uri !== 'string') continue;
    for (const m of r.method.split('|')) if (m !== 'HEAD') out.add(`${m} ${r.uri}`);
  }
  return [...out].sort();
}

export type RouteListRunner = (apiDir: string) => Promise<string>;
const defaultRunner: RouteListRunner = async (apiDir) => (await run(PHP_BIN, ['-d', 'error_reporting=24575', 'artisan', 'route:list', '--json'], { cwd: apiDir, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 })).stdout;

/** Один раз на старті прогону; збій не зупиняє прогін: порожній список і причина для логу. */
export async function contextEndpoints(apiDir: string, runner: RouteListRunner = defaultRunner): Promise<{ endpoints: string[]; error?: string }> {
  if (!existsSync(apiDir)) return { endpoints: [], error: `немає ${apiDir}` };
  try { return { endpoints: parseRouteList(await runner(apiDir)) }; }
  catch (e) { return { endpoints: [], error: `route:list не виконано: ${(e as Error).message.split('\n')[0]}` }; }
}

/** Власність, яка реально є в робочій копії: для `x/**` перевіряється тека x, для файла сам файл. */
export function existingOwns(workspaceDir: string, owns: readonly string[]): string[] {
  return owns.filter((o) => existsSync(join(workspaceDir, o.replace(/\/?\*\*$/, ''))));
}
