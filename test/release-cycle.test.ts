import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { main as exportMain } from '../src/shell/export-cli.ts';
import { main as gcMain } from '../src/shell/gc-cli.ts';
import type { GcDeps } from '../src/shell/gc.ts';
import { verifyChain } from '../src/adapters/chain-log.ts';

const sh = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const put = (root: string, rel: string, text: string): void => {
  mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text);
};
const snapshot = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).sort();

interface Fx { readonly base: string; readonly run: string; readonly target: string; readonly out: string; readonly arc: string; readonly stats: string; readonly deps: Partial<GcDeps> }

/** Прогін у стадії DONE: ціль із двома комітами, store, control з private/holdout, reference-src з .env.local. Усе під mkdtemp, Docker і процеси підмінено. */
function fixture(): Fx {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'rel-cycle-')));
  const run = join(base, 'runs', 'proj'); const target = join(run, 'target');
  mkdirSync(target, { recursive: true });
  sh(target, 'init', '-q', '-b', 'main');
  sh(target, 'config', 'user.email', 't@t'); sh(target, 'config', 'user.name', 't');
  put(target, 'api/artisan', '#!/usr/bin/env php\n');
  put(target, 'api/app/A.php', "<?php\n$x = env('KEEP_ME');\n");
  put(target, 'api/.env.example', 'APP_NAME=x\n');
  put(target, 'api/.gitignore', '/vendor\n');
  put(target, 'web/src/main.ts', 'export {};\n');
  put(target, '.factory/requests/u.md', '- щось не зроблено\n');
  sh(target, 'add', '-A'); sh(target, 'commit', '-q', '-m', 'перший');
  put(target, 'web/src/second.ts', 'export const b = 1;\n');
  sh(target, 'add', '-A'); sh(target, 'commit', '-q', '-m', 'другий');
  const gitSha = sh(target, 'rev-parse', 'HEAD');
  put(run, 'manifest.json', JSON.stringify({ id: 'proj', reference: { baseUrl: 'http://x', commit: 'abc' } }));
  put(run, 'control/approvals.json', JSON.stringify({ release: { sha: 'evalsha', gitSha } }));
  put(run, 'control/c.json', '{}');
  put(run, 'control/private/accounts.json', 'secret');
  put(run, 'control/holdout/h.json', 'secret');
  put(run, 'control/holdout.json', 'secret');
  put(run, 'store/debts.json', '[]');
  put(run, 'store/v4-metrics.tsv', 'unit\tms\n');
  put(run, 'store/driver-state.v2.json', JSON.stringify({ stage: 'DONE' }));
  put(run, 'reference-src/r.php', '<?php\n');
  put(run, 'reference-src/.env.local', 'DB_PASSWORD=x');
  put(run, 'scratch/x/f.txt', 'data');
  const out = join(base, 'exported');
  const deps: Partial<GcDeps> = {
    dockerList: async () => ['rf-eval-a', 'unrelated'], dockerRm: async () => {}, listProcs: async () => [], kill: () => {}, log: () => {},
  };
  return { base, run, target, out, arc: `${out}.factory-run.tar.gz`, stats: join(base, 'runs-archive', 'proj'), deps };
}

/** Мовчазні консольні виводи CLI; повертає код виходу і зібраний текст. */
async function quiet<T>(fn: () => Promise<T>): Promise<{ r: T; text: string }> {
  const lines: string[] = [];
  const { log, error } = console;
  console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { lines.push(a.join(' ')); };
  try { return { r: await fn(), text: lines.join('\n') }; } finally { console.log = log; console.error = error; }
}

const doExport = (f: Fx) => quiet(() => exportMain([f.run, '--to', f.out, '--skip-build']));

test('повний цикл: експорт → звіт зелений → подія exported → gc --archive --apply', async () => {
  const f = fixture();
  const e = await doExport(f);
  assert.equal(e.r, 0, e.text);
  const report = readFileSync(join(f.out, 'EXPORT-REPORT.md'), 'utf8');
  assert.ok(report.split('\n').some((l) => l.startsWith('EXPORT: OK')), report.slice(0, 300));
  const events = readFileSync(join(f.run, 'store', 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string; data: { dir: string } });
  assert.equal(events.filter((x) => x.type === 'exported').at(-1)?.data.dir, f.out);
  assert.equal((await verifyChain(join(f.run, 'store', 'events.jsonl'))).ok, true);

  const dry = await quiet(() => gcMain([f.run, '--archive'], f.deps));
  assert.equal(dry.r, 0, dry.text);
  assert.ok(!existsSync(f.arc));

  const g = await quiet(() => gcMain([f.run, '--archive', '--apply'], f.deps));
  assert.equal(g.r, 0, g.text);
  assert.ok(existsSync(f.arc));

  const unpacked = mkdtempSync(join(tmpdir(), 'rel-cycle-un-'));
  execFileSync('tar', ['-xzf', f.arc, '-C', unpacked]);
  const list = execFileSync('tar', ['-tzf', f.arc], { encoding: 'utf8' });
  assert.ok(existsSync(join(unpacked, 'target', '.git', 'HEAD')));
  assert.equal(sh(unpacked, '--git-dir', join(unpacked, 'target', '.git'), 'log', '--oneline', 'main').split('\n').length, 2);
  assert.ok(existsSync(join(unpacked, 'store', 'events.jsonl')));
  assert.ok(existsSync(join(unpacked, 'control', 'approvals.json')));
  assert.ok(!/control\/(private|holdout)/.test(list));
  assert.ok(!list.includes('.env.local'));

  assert.deepEqual(snapshot(f.run), ['ARCHIVED.md', 'control', 'control/holdout', 'control/holdout.json', 'control/holdout/h.json', 'control/private', 'control/private/accounts.json', 'kept-secrets', 'kept-secrets/reference-src', 'kept-secrets/reference-src/.env.local']);
  for (const n of ['events.jsonl', 'v4-metrics.tsv', 'driver-state.v2.json', 'manifest.json', 'EXPORT-REPORT.md', 'gc-report.md']) assert.ok(existsSync(join(f.stats, n)), n);
  assert.ok(existsSync(join(f.out, 'EXPORT-REPORT.md')), 'тека експорту не зачеплена');
});

test('повторний export у непорожню теку і gc --archive при наявному архіві: зрозуміла відмова, нічого не видалено', async () => {
  const f = fixture();
  assert.equal((await doExport(f)).r, 0);
  const again = await doExport(f);
  assert.equal(again.r, 1);
  assert.match(again.text, /відмова: .*(не порожн|порожн)/i);
  assert.ok(existsSync(join(f.out, 'EXPORT-REPORT.md')));

  put(f.base, 'exported.factory-run.tar.gz', 'вже є');
  const before = snapshot(f.run);
  const dry = await quiet(() => gcMain([f.run, '--archive'], f.deps));
  assert.equal(dry.r, 1);
  assert.match(dry.text, /архів уже існує/);
  const apply = await quiet(() => gcMain([f.run, '--archive', '--apply'], f.deps));
  assert.equal(apply.r, 1);
  assert.match(apply.text, /архів уже існує/);
  assert.deepEqual(snapshot(f.run), before);
  assert.equal(readFileSync(f.arc, 'utf8'), 'вже є');
});

test('gc --archive без події exported відмовляє', async () => {
  const f = fixture();
  const before = snapshot(f.run);
  const g = await quiet(() => gcMain([f.run, '--archive', '--apply'], f.deps));
  assert.equal(g.r, 1);
  assert.match(g.text, /немає події exported/);
  assert.deepEqual(snapshot(f.run), before);
  const g2 = await quiet(() => gcMain([f.run, '--archive', '--no-export-check'], f.deps));
  assert.equal(g2.r, 1);
  assert.match(g2.text, /немає події exported/);
  assert.deepEqual(snapshot(f.run), before);
});
