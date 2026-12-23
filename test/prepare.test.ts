import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../src/adapters/exec.ts';
import { prepareRun } from '../src/shell/prepare.ts';
import { readProgress } from '../src/shell/progress.ts';
import type { RunManifest } from '../src/core/manifest.ts';

const g = async (cwd: string, ...a: string[]) => (await run('git', a, cwd, 30000)).out.trim();

async function fixtureRepo(): Promise<{ repo: string; first: string; second: string }> {
  const repo = await mkdtemp(join(tmpdir(), 'rf-orig-'));
  await g(repo, 'init', '-q'); await g(repo, 'config', 'user.email', 't@t'); await g(repo, 'config', 'user.name', 't');
  await writeFile(join(repo, 'a.txt'), 'one'); await g(repo, 'add', '.'); await g(repo, 'commit', '-qm', 'one');
  const first = await g(repo, 'rev-parse', 'HEAD');
  await writeFile(join(repo, 'a.txt'), 'two'); await g(repo, 'commit', '-qam', 'two');
  const second = await g(repo, 'rev-parse', 'HEAD');
  await writeFile(join(repo, 'dirty.txt'), 'не закомічено'); // робоча тека оригіналу брудна
  return { repo, first, second };
}
const manifest = (path: string, commit?: string): RunManifest => ({
  id: 'x', sources: [{ role: 'mono', path }], target: { description: 'd', stack: 's', roles: ['back'] },
  reference: { baseUrl: 'http://x', ...(commit ? { commit } : {}) }, data: { kind: 'synthetic', note: '' },
  budget: { maxAttempts: 3, maxMs: 1000 }, visibleViewports: [1],
});

test('prepare: копія на закріпленому SHA, оригінал не змінений, повтор безпечний, прогрес INIT записано', async () => {
  const { repo, first } = await fixtureRepo();
  const runDir = await mkdtemp(join(tmpdir(), 'rf-run-'));
  const r = await prepareRun(runDir, manifest(repo, first));
  assert.equal(r.references[0]!.sha, first);
  assert.equal(await readFile(join(r.references[0]!.dir, 'a.txt'), 'utf8'), 'one'); // не 'two' і без dirty.txt
  assert.equal(await run('git', ['remote'], r.references[0]!.dir, 5000).then((x) => x.out.trim()), ''); // origin прибрано
  assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'two'); // оригінал не перемкнуто
  assert.match(await g(repo, 'status', '--porcelain'), /dirty\.txt/);
  const p = await readProgress(join(runDir, 'store'));
  assert.equal(p?.state, 'INIT'); assert.equal(p?.budget.maxMs, 1000);
  await prepareRun(runDir, manifest(repo, first)); // повторно
});

test('prepare: без commit або з неіснуючим SHA = помилка, а не тиха заміна на HEAD', async () => {
  const { repo } = await fixtureRepo();
  const runDir = await mkdtemp(join(tmpdir(), 'rf-run-'));
  await assert.rejects(() => prepareRun(runDir, manifest(repo)), /reference\.commit обовʼязковий/);
  await assert.rejects(() => prepareRun(runDir, manifest(repo, 'f'.repeat(40))), /git checkout/);
});
