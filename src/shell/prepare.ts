import { mkdir, readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { RunManifest } from '../core/manifest.ts';
import type { RunProgress } from '../core/run-progress.ts';
import { run } from '../adapters/exec.ts';
import { PROGRESS_FILE, writeProgress } from './progress.ts';

const GIT_MS = 120_000;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await run('git', args, cwd, GIT_MS);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.out.trim() || 'код ' + r.code}`);
  return r.out.trim();
}

export interface Prepared { readonly runDir: string; readonly references: readonly { readonly role: string; readonly dir: string; readonly sha: string }[] }

/** Теки прогону і чиста копія оригіналу на закріпленому SHA. Робоча тека оригіналу не змінюється: клонуємо, а не перемикаємо гілку. Повторний виклик нічого не ламає. */
export async function prepareRun(runDir: string, m: RunManifest): Promise<Prepared> {
  if (m.reference.commit === undefined) throw new Error('reference.commit обовʼязковий: еталон має бути закріплений на SHA');
  const root = resolve(runDir);
  for (const d of ['dump', 'control', 'store', 'target', 'reference-src']) await mkdir(join(root, d), { recursive: true });

  const references: { role: string; dir: string; sha: string }[] = [];
  for (const s of m.sources) {
    const dest = resolve(root, 'reference-src', basename(s.path));
    if (!dest.startsWith(root + sep)) throw new Error(`шлях виходить за межі прогону: ${dest}`);
    const exists = await readFile(join(dest, '.git', 'HEAD'), 'utf8').then(() => true, () => false);
    if (!exists) {
      await git(dirname(dest), 'clone', '--quiet', '--no-checkout', s.path, dest);
      await git(dest, 'remote', 'remove', 'origin'); // з цієї копії не можна випадково запушити в оригінал
    }
    await git(dest, 'checkout', '--quiet', '--detach', m.reference.commit);
    const sha = await git(dest, 'rev-parse', 'HEAD');
    if (sha !== m.reference.commit) throw new Error(`${dest}: HEAD ${sha} не дорівнює закріпленому ${m.reference.commit}`);
    const dirty = await git(dest, 'status', '--porcelain');
    if (dirty !== '') throw new Error(`${dest}: копія еталона змінена:\n${dirty.slice(0, 400)}`);
    references.push({ role: s.role, dir: dest, sha });
  }

  const store = join(root, 'store');
  const hasProgress = await readFile(join(store, PROGRESS_FILE), 'utf8').then(() => true, () => false);
  if (!hasProgress) {
    const now = new Date().toISOString();
    const p: RunProgress = { runId: m.id, state: 'INIT', startedAt: now, updatedAt: now, waitingFor: 'дамп БД і логіни (кроки підготовки)',
      budget: { maxMs: m.budget.maxMs, usedMs: 0, maxAttempts: m.budget.maxAttempts, usedAttempts: 0 }, slices: [] };
    await writeProgress(store, p);
  }
  return { runDir: root, references };
}
