import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runExport, ExportRefused, scanSecrets } from '../src/shell/export.ts';
import { LARAVEL_ANGULAR } from '../src/profiles/laravel-angular.ts';
import type { TargetProfile } from '../src/gates/context.ts';

const profile: TargetProfile = { ...LARAVEL_ANGULAR };
const sh = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const put = (root: string, rel: string, text: string, mode?: number): void => {
  mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text);
  if (mode !== undefined) chmodSync(join(root, rel), mode);
};

interface Fx { readonly base: string; readonly runDir: string; readonly target: string; readonly sha: string }

function fixture(extra: (t: string) => void = () => undefined): Fx {
  const base = mkdtempSync(join(tmpdir(), 'exp-test-'));
  const runDir = join(base, 'rd'); const target = join(runDir, 'target');
  mkdirSync(target, { recursive: true });
  sh(target, 'init', '-q', '-b', 'main');
  sh(target, 'config', 'user.email', 't@t'); sh(target, 'config', 'user.name', 't');
  put(target, 'api/artisan', '#!/usr/bin/env php\n', 0o755);
  put(target, 'api/app/A.php', "<?php\n$x = env('KEEP_ME');\n$y = env('HAS_DEF', 'd');\n");
  put(target, 'api/.env.example', 'APP_NAME=x\nDB_CONNECTION=sqlite\n');
  put(target, 'api/.gitignore', '/vendor\n');
  put(target, 'api/.gitattributes', 'CHANGELOG.md export-ignore\n');
  put(target, 'api/CHANGELOG.md', 'log\n');
  put(target, 'web/src/main.ts', 'export {};\n');
  put(target, '.factory/mapping/a.json', '{}');
  put(target, '.factory/requests/u.md', '- щось не зроблено\n');
  put(target, 'docs/tasks/x.agent-metrics.tsv', 'a\tb\n');
  put(target, 'docs/architecture.md', '# a\n');
  extra(target);
  sh(target, 'add', '-A'); sh(target, 'commit', '-q', '-m', 'init');
  put(target, 'api/.env', 'SECRET_THING=1\n');
  put(runDir, 'manifest.json', JSON.stringify({ id: 'fx', reference: { baseUrl: 'http://x', commit: 'abc' } }));
  put(runDir, 'control/approvals.json', JSON.stringify({ release: { sha: 'evalsha', gitSha: sh(target, 'rev-parse', 'HEAD') } }));
  put(runDir, 'store/debts.json', JSON.stringify([{ unit: 'u1', gate: 'GV', class: 'red', evidence: ['FAIL', 'text_recall=0.5'], at: 'now' }]));
  return { base, runDir, target, sha: sh(target, 'rev-parse', 'HEAD') };
}

const go = (f: Fx, name = 'out', extra: Partial<Parameters<typeof runExport>[0]> = {}) =>
  runExport({ runDir: f.runDir, to: join(f.base, name), profile, skipBuild: true, ...extra });

test('повнота, хеші, виконуваний біт; export-ignore не викидає файл; .env немає, .env.example доповнено', async () => {
  const f = fixture();
  const r = await go(f);
  assert.deepEqual(r.failures.filter((x) => !x.startsWith('2.3')), []);
  const tracked = sh(f.target, 'ls-tree', '-r', '--name-only', f.sha).split('\n').filter((p) => !p.startsWith('.factory/') && !p.startsWith('docs/tasks/'));
  assert.equal(r.files, tracked.length);
  const changed = new Set(['api/.env.example', 'api/.gitignore']);
  for (const p of tracked.filter((x) => !changed.has(x))) assert.equal(sh(f.target, 'hash-object', '--no-filters', join(r.dir, p)), sh(f.target, 'rev-parse', `${f.sha}:${p}`), p);
  assert.ok(existsSync(join(r.dir, 'api/CHANGELOG.md')));
  assert.ok((statSync(join(r.dir, 'api/artisan')).mode & 0o111) !== 0);
  assert.ok(!existsSync(join(r.dir, 'api/.env')));
  const env = readFileSync(join(r.dir, 'api/.env.example'), 'utf8');
  assert.match(env, /^KEEP_ME=$/m);
  assert.doesNotMatch(env, /HAS_DEF/);
  assert.match(readFileSync(r.reportPath, 'utf8'), /DB_CONNECTION=sqlite/);
  assert.match(readFileSync(join(r.dir, 'docs/KNOWN-GAPS.md'), 'utf8'), /u1/);
  assert.ok(existsSync(join(r.dir, 'README.md')));
});

test('.factory і docs/tasks не в дереві, архів поряд', async () => {
  const f = fixture();
  const r = await go(f);
  assert.ok(!existsSync(join(r.dir, '.factory')));
  assert.ok(!existsSync(join(r.dir, 'docs/tasks')));
  const arc = join(f.base, 'out.factory-provenance.tar.gz');
  assert.ok(existsSync(arc));
  assert.match(execFileSync('tar', ['-tzf', arc], { encoding: 'utf8' }), /\.factory\/requests\/u\.md/);
  assert.match(readFileSync(r.reportPath, 'utf8'), /\.factory\/requests\/u\.md/);
});

test('кореневі ignore-правила дописано й перелічено у звіті', async () => {
  const f = fixture();
  const r = await go(f);
  assert.match(readFileSync(join(r.dir, 'api/.gitignore'), 'utf8'), /\.phpstan-tmp\//);
  assert.match(readFileSync(join(r.dir, '.gitignore'), 'utf8'), /^\.phpstan-tmp\/$/m);
  assert.match(readFileSync(r.reportPath, 'utf8'), /Змінено експортом[\s\S]*api\/\.gitignore/);
});

test('непорожня тека призначення і тека в runs/ → відмова', async () => {
  const f = fixture();
  const full = join(f.base, 'full'); put(full, 'a.txt', 'x');
  await assert.rejects(go(f, 'full'), ExportRefused);
  mkdirSync(join(f.base, 'runs'));
  const runs = join(f.base, 'runs', 'rd'); mkdirSync(runs);
  execFileSync('cp', ['-R', f.runDir + '/.', runs]);
  await assert.rejects(runExport({ runDir: runs, to: join(f.base, 'runs', 'out'), profile, skipBuild: true }), /runs/);
  await assert.rejects(runExport({ runDir: f.runDir, to: 'relative/out', profile, skipBuild: true }), ExportRefused);
});

test('невідстежений файл у target → ok=false з переліком; теку не видалено', async () => {
  const f = fixture();
  put(f.target, 'api/app/Loose.php', '<?php\n');
  const r = await go(f);
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((x) => x.includes('Loose.php')));
  assert.ok(existsSync(r.dir));
});

test('секрет у відстеженому файлі → failure без значення', async () => {
  const f = fixture((t) => put(t, 'api/app/Seed.php', "<?php\n$u = ['password' => 'Sup3rS3cretPw'];\n"));
  const r = await go(f);
  assert.equal(r.ok, false);
  const s = r.failures.find((x) => x.startsWith('8.8'));
  assert.ok(s?.includes('api/app/Seed.php:2'));
  assert.ok(!s?.includes('Sup3rS3cretPw'));
});

test('без release.gitSha і без --sha → помилка з поясненням', async () => {
  const f = fixture();
  put(f.runDir, 'control/approvals.json', '{}');
  await assert.rejects(go(f), /release\.gitSha/);
});

test('scanSecrets: ідентифікатори й правила валідації не спрацьовують', () => {
  assert.deepEqual(scanSecrets('a.php', "'password' => 'required|min:8',\n'token' => 'password_confirmation',\n$password = $request->input('p');"), []);
  assert.equal(scanSecrets('a.ts', "const password = 'hunter2hunter2';").length, 1);
});
