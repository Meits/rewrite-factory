import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeReviewer, parseVerdict } from '../src/adapters/claude-reviewer.ts';
import { runPipeline } from '../src/core/pipeline.ts';
import { g9Review } from '../src/gates/review.ts';
import { run } from '../src/adapters/exec.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fake = join(root, 'test/fixtures/fake-claude.mjs');

async function candidate(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'rf-cr-'));
  await mkdir(join(dir, 'api'));
  await writeFile(join(dir, 'api/Ctl.php'), '<?php\nclass Ctl {\n  public function x() { try { f(); } catch (\\Throwable $e) {} }\n}\n');
  return dir;
}
function reviewer(env: Record<string, string>, timeoutMs = 20000): ClaudeReviewer {
  Object.assign(process.env, { FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_TEXT: '' }, env);
  return new ClaudeReviewer({ root, claudeBin: process.execPath, claudeBinArgs: [fake], timeoutMs });
}
const finding = { claim: 'ковтання помилки', file: 'api/Ctl.php', line: 3, quote: 'catch (\\Throwable $e) {}', rg: 'catch \\(' };
const verdict = (findings: unknown[]): string => JSON.stringify({ verdict: findings.length ? 'FAIL' : 'PASS', findings });

test('невалідний JSON, порожня відповідь, збій процесу = помилка, не PASS', async () => {
  const dir = await candidate();
  const input = { sha: 's', candidateDir: dir, builtDir: dir };
  await assert.rejects(reviewer({ FAKE_CLAUDE_TEXT: 'все добре' }).review(input), /не є JSON/);
  await assert.rejects(reviewer({ FAKE_CLAUDE_TEXT: '{"findings":[]}' }).review(input), /verdict/);
  await assert.rejects(reviewer({ FAKE_CLAUDE_MODE: 'empty' }).review(input), /порожня/);
  await assert.rejects(reviewer({ FAKE_CLAUDE_MODE: 'crash' }).review(input), /збій/);
  const g = await runPipeline(['G9'], [g9Review(reviewer({ FAKE_CLAUDE_TEXT: 'сміття' }))], { control: {} as never, candidateDir: dir, sourceDirs: [], profile: {} as never, controlHashBefore: '', scratchDir: dir, state: { builtDir: dir, captures: new Map() } }, 's');
  assert.notEqual(g.verdict, 'ACCEPTED');
});

test('таймаут = помилка', async () => {
  const dir = await candidate();
  await assert.rejects(reviewer({ FAKE_CLAUDE_MODE: 'hang' }, 300).review({ sha: 's', candidateDir: dir, builtDir: dir }), /таймаут/);
});

test('знахідки без file:line, з вигаданим шляхом чи поза каталогом відкидаються', async () => {
  const dir = await candidate();
  const bad = [{ claim: 'a', file: 'api/Ctl.php', quote: 'catch' }, { claim: 'b', file: '../etc/passwd', line: 1, quote: 'root' },
    { claim: 'c', line: 3, quote: 'catch' }, { claim: 'd', file: 'api/Ctl.php', line: 0, quote: 'catch' }, { claim: 'e', file: 'api/Ctl.php', line: 3 }];
  const r = await reviewer({ FAKE_CLAUDE_TEXT: verdict([...bad, finding]) }).review({ sha: 's', candidateDir: dir, builtDir: dir });
  assert.equal(r.length, 1);
  assert.ok(r[0]!.claim.includes('api/Ctl.php:3'));
});

test('вердикт у markdown-огорожі приймається; команда відтворює справжню знахідку і не відтворює хибну', async () => {
  const dir = await candidate();
  const text = '```json\n' + verdict([finding, { ...finding, line: 2, claim: 'хибний рядок' }]) + '\n```';
  const r = await reviewer({ FAKE_CLAUDE_TEXT: text }).review({ sha: 's', candidateDir: dir, builtDir: dir });
  assert.equal(r.length, 2);
  const [exe, ...args] = r[0]!.command;
  assert.equal(exe, 'node');
  assert.equal((await run(exe!, args, dir, 10000)).code, 3);
  const [e2, ...a2] = r[1]!.command;
  assert.equal((await run(e2!, a2, dir, 10000)).code, 0);
});

test('PASS без знахідок = порожній перелік', async () => {
  const dir = await candidate();
  const r = await reviewer({ FAKE_CLAUDE_TEXT: verdict([]) }).review({ sha: 's', candidateDir: dir, builtDir: dir });
  assert.deepEqual(r, []);
});

test('G9 з реальною знахідкою = REJECTED', async () => {
  const dir = await candidate();
  const ctx = { control: {} as never, candidateDir: dir, sourceDirs: [], profile: {} as never, controlHashBefore: '', scratchDir: dir, state: { builtDir: dir, captures: new Map() } };
  const g = await runPipeline(['G9'], [g9Review(reviewer({ FAKE_CLAUDE_TEXT: verdict([finding]) }))], ctx, 's');
  assert.equal(g.verdict, 'REJECTED');
});

test('verdict FAIL без жодної перевірної знахідки = помилка, а не тихий PASS', () => {
  const bad = JSON.stringify({ verdict: 'FAIL', findings: [{ claim: 'погано', file: 'a.php' }] });
  assert.throws(() => parseVerdict(bad, '/tmp/x'), /жодна знахідка не перевірна/);
});

test('обсяг рев\'ю: знахідка поза змінюваними файлами відкидається, у межах обсягу лишається', async () => {
  const dir = await candidate();
  const text = JSON.stringify({ verdict: 'FAIL', findings: [finding] });
  assert.equal(parseVerdict(text, dir).length, 1);
  assert.equal(parseVerdict(text, dir, ['api/Ctl.php']).length, 1);
  assert.deepEqual(parseVerdict(text, dir, ['web/other.ts']), []);
  assert.deepEqual(parseVerdict(text, dir, []), []);
});
