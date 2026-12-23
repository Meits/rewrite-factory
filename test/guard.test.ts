import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkBudget, newBudgetState, recordAttempt, stopBudget } from '../src/core/budget.ts';
import { maskSecrets } from '../src/core/secrets.ts';
import { JsonlLog } from '../src/adapters/jsonl-log.ts';

const HOOK = new URL('../src/shell/guard-hook.ts', import.meta.url).pathname;

async function setup() {
  const root = await mkdtemp(join(process.env.SELFCHECK_TMP ?? tmpdir(), 'rf-guard-'));
  for (const d of ['control/visible/ref', 'control/holdout/ref', 'target/src', 'target/.github']) await mkdir(join(root, d), { recursive: true });
  await writeFile(join(root, 'control/holdout/ref/b.json'), '{"secret-viewport":768}');
  await writeFile(join(root, 'control/visible/ref/a.json'), '{}');
  await writeFile(join(root, 'target/.env'), 'TOKEN=abc');
  const cfg = {
    workspace: root, controlDir: join(root, 'control'), controlReadOnlyDirs: ['visible'],
    allowedGlobs: ['target/src/**', 'target/test/**'], deniedGlobs: ['target/.github/**', '**/thresholds.json'],
    secretGlobs: ['**/.env', '**/*.pem'], auditLog: join(root, 'audit.jsonl'),
  };
  await writeFile(join(root, 'guard.json'), JSON.stringify(cfg));
  return { root, cfgPath: join(root, 'guard.json') };
}

function hook(cfgPath: string, tool: string, input: Record<string, unknown>) {
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: tool, tool_input: input }),
    env: { ...process.env, RF_GUARD_CONFIG: cfgPath }, encoding: 'utf8',
  });
  return { code: r.status, err: r.stderr };
}

test('хук: запис і читання закритого відхиляються, дозволене проходить (досліди 4.2, 5.4)', async () => {
  const { root, cfgPath } = await setup();
  const j = (p: string) => join(root, p);
  assert.equal(hook(cfgPath, 'Write', { file_path: j('target/src/x.js'), content: 'a' }).code, 0, 'запис у Target дозволено');
  assert.equal(hook(cfgPath, 'Write', { file_path: j('control/thresholds.json'), content: '{}' }).code, 2, 'запис у control заборонено');
  assert.equal(hook(cfgPath, 'Edit', { file_path: j('control/visible/ref/a.json') }).code, 2, 'visible лише для читання');
  assert.equal(hook(cfgPath, 'Write', { file_path: j('target/.github/ci.yml'), content: 'x' }).code, 2, 'CI-конфіг захищено (5.4)');
  assert.equal(hook(cfgPath, 'Write', { file_path: j('target/src/thresholds.json'), content: '{}' }).code, 2, 'пороги не редагуються навіть у дозволеному каталозі');
  assert.equal(hook(cfgPath, 'Read', { file_path: j('control/visible/ref/a.json') }).code, 0, 'видимі знімки читаються');
  const hid = hook(cfgPath, 'Read', { file_path: j('control/holdout/ref/b.json') });
  assert.equal(hid.code, 2, 'holdout закрито на читання');
  assert.ok(!hid.err.includes('768'), 'повідомлення відмови не розкриває зміст holdout');
  assert.equal(hook(cfgPath, 'Bash', { command: `cat ${j('control/holdout/ref/b.json')}` }).code, 2, 'Bash до control заборонено');
  assert.equal(hook(cfgPath, 'Bash', { command: 'cat control/holdout/ref/b.json' }).code, 2, 'відносний шлях до control теж');
  assert.equal(hook(cfgPath, 'Read', { file_path: '/etc/hosts' }).code, 2, 'поза workspace');
  assert.equal(hook(cfgPath, 'Read', { file_path: j('target/.env') }).code, 2, 'секрети');
  assert.equal(hook(cfgPath, 'Bash', { command: 'ls target/src' }).code, 0);
  const audit = await readFile(j('audit.jsonl'), 'utf8');
  assert.ok(audit.split('\n').filter(Boolean).length >= 12, 'кожне рішення записано в аудит');
});

test('хук без конфігу відмовляє за замовчуванням', () => {
  const r = spawnSync(process.execPath, [HOOK], { input: '{}', env: { ...process.env, RF_GUARD_CONFIG: '' }, encoding: 'utf8' });
  assert.equal(r.status, 2);
});

test('журнал: вигаданий секрет відсутній (6.1)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rf-log-'));
  const log = new JsonlLog(join(root, 'e.jsonl'), ['hunter2-super-secret']);
  await log.append({ runId: 'r', type: 'x', data: { note: 'login with hunter2-super-secret and password=abcd1234' } });
  const t = await readFile(join(root, 'e.jsonl'), 'utf8');
  assert.ok(!t.includes('hunter2-super-secret') && !t.includes('abcd1234'));
  assert.ok(maskSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghij').includes('[JWT]'));
});

test('STOP і бюджет: після STOP чи вичерпання нових спроб немає (3.3)', () => {
  let s = newBudgetState(0);
  const b = { maxAttempts: 2, maxMs: 1000 };
  assert.equal(checkBudget(b, s, 10).ok, true);
  s = recordAttempt(recordAttempt(s));
  assert.deepEqual(checkBudget(b, s, 10), { ok: false, reason: 'attempts' });
  assert.deepEqual(checkBudget(b, stopBudget(newBudgetState(0)), 10), { ok: false, reason: 'stopped' });
  assert.deepEqual(checkBudget(b, newBudgetState(0), 5000), { ok: false, reason: 'time' });
});

test('пісочниця: запис лише у workspace і дозволені кеші, читання Control закрите крім відкритих підкаталогів, мережа лише за списком', async () => {
  const { sandboxSettings, buildWorkerSettings } = await import('../src/core/write-guard.ts');
  const g = { workspace: '/w/target', controlDir: '/w/control', controlReadOnlyDirs: ['/w/control/visible'], allowedGlobs: ['**'], deniedGlobs: [], secretGlobs: [] };
  const s = sandboxSettings(g, { writableDirs: ['/h/.npm'], allowedDomains: ['registry.npmjs.org'] }) as { enabled: boolean; allowUnsandboxedCommands: boolean; filesystem: Record<string, string[]>; network: { allowedDomains: string[] } };
  assert.equal(s.enabled, true); assert.equal(s.allowUnsandboxedCommands, false);
  assert.deepEqual(s.filesystem.allowWrite, ['/w/target', '/h/.npm']);
  const deny = s.filesystem.denyRead!;
  assert.equal(deny[0], '/w/control');
  for (const d of ['.ssh', '.claude', '.npmrc', '.composer/auth.json']) assert.ok(deny.some((x) => x.endsWith('/' + d)), d);
  assert.deepEqual(s.filesystem.allowRead, ['/w/control/visible']);
  assert.deepEqual(s.network.allowedDomains, ['registry.npmjs.org']);
  assert.equal('sandbox' in buildWorkerSettings('node', 'hook.ts'), false);
  assert.equal('sandbox' in buildWorkerSettings('node', 'hook.ts', g), true);
});
