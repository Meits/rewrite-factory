import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readTree } from '../adapters/fs-tree.ts';

type Snapshot = Record<string, string>;

const fileOf = (storeDir: string, sliceId: string): string => join(storeDir, 'baselines', `${sliceId}.json`);

async function snapshot(dir: string, skip: ReadonlySet<string>): Promise<Snapshot> {
  const tree = await readTree(dir, skip);
  return Object.fromEntries(Object.entries(tree).map(([p, c]) => [p, createHash('sha256').update(c, 'latin1').digest('hex')]));
}

/** Знімок цілі до першого раунду слайса; повторний виклик після перезапуску його не перезаписує. */
export async function writeBaselineOnce(dir: string, storeDir: string, sliceId: string, skip: ReadonlySet<string>): Promise<void> {
  const f = fileOf(storeDir, sliceId);
  if (await readFile(f, 'utf8').then(() => true, () => false)) return;
  await mkdir(dirname(f), { recursive: true });
  await writeFile(f, JSON.stringify(await snapshot(dir, skip)));
}

/** Файли, змінені слайсом відносно знімка до нього; без знімка обсягу немає (undefined = переглядати все). */
export async function changedSince(dir: string, storeDir: string, sliceId: string, skip: ReadonlySet<string>): Promise<string[] | undefined> {
  let base: Snapshot;
  try { base = JSON.parse(await readFile(fileOf(storeDir, sliceId), 'utf8')) as Snapshot; } catch { return undefined; }
  const now = await snapshot(dir, skip);
  return Object.keys(now).filter((p) => base[p] !== now[p]).sort();
}

/** Обсяг одиниці з git-диффу її робочої копії: без знімка в Store, залежності й службові каталоги відсіяні. */
export async function changedFromWorkspace(ws: { changedFiles(): Promise<string[]> }, skip: ReadonlySet<string>): Promise<string[]> {
  return (await ws.changedFiles()).filter((f) => !f.split('/').some((seg) => skip.has(seg)));
}
