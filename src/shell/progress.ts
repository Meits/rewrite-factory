import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isRunProgress, type RunProgress } from '../core/run-progress.ts';

export const PROGRESS_FILE = 'run-progress.json';

/** Атомарно: переглядач ніколи не побачить напівзаписаний файл. */
export async function writeProgress(storeDir: string, p: RunProgress): Promise<void> {
  await mkdir(storeDir, { recursive: true });
  const tmp = join(storeDir, PROGRESS_FILE + '.tmp');
  await writeFile(tmp, JSON.stringify(p, null, 2), 'utf8');
  await rename(tmp, join(storeDir, PROGRESS_FILE));
}

export async function readProgress(storeDir: string): Promise<RunProgress | null> {
  try {
    const raw: unknown = JSON.parse(await readFile(join(storeDir, PROGRESS_FILE), 'utf8'));
    return isRunProgress(raw) ? raw : null;
  } catch { return null; }
}

/** Хвіст журналу лише з полів ts/type/data: усе, що драйвер пише в події, уже без holdout (див. evaluate.ts). */
export async function readEventsTail(storeDir: string, n: number): Promise<{ ts: string; type: string; data?: unknown }[]> {
  try {
    const lines = (await readFile(join(storeDir, 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).slice(-n);
    return lines.map((l) => { const e = JSON.parse(l) as { ts: string; type: string; data?: unknown }; return { ts: e.ts, type: e.type, data: e.data }; });
  } catch { return []; }
}
