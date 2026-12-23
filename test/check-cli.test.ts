import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bodyDiff, compactReport, keyWidth, parsePhpstan } from '../src/core/report-compact.ts';
import { parseCheckArgs, runDirFromCwd } from '../src/shell/check-cli.ts';
import type { GateResult } from '../src/core/verdict.ts';

const r = (gate: string, status: GateResult['status'], evidence: string[]): GateResult => ({ gate, status, sha: 's', evidence });

const TABLE = ' ------ ---------------------------\n  Line   app/Http/A.php\n ------ ---------------------------\n  12     Call to undefined method X::y().\n  40     Property $z has no type.\n ------ ---------------------------';
const JSON_OUT = JSON.stringify({ totals: { file_errors: 2 }, files: { 'app/B.php': { errors: 2, messages: [{ message: 'Bad "thing"', line: 7, ignorable: true }, { message: 'Other', line: 9, ignorable: true }] } } }, null, 4);
const FLAT = 'app/C.php:3:Missing return\napp/C.php:8:Unused';

const phpstanCases: ReadonlyArray<[string, string, PhpstanExpect]> = [
  ['табличний', TABLE, [['app/Http/A.php', 12, 'Call to undefined method X::y().'], ['app/Http/A.php', 40, 'Property $z has no type.']]],
  ['табличний, зліплений через |', TABLE.split('\n').join(' | '), [['app/Http/A.php', 12, 'Call to undefined method X::y().'], ['app/Http/A.php', 40, 'Property $z has no type.']]],
  ['json', JSON_OUT, [['app/B.php', 7, 'Bad "thing"'], ['app/B.php', 9, 'Other']]],
  ['json, зліплений через |', JSON_OUT.split('\n').join(' | '), [['app/B.php', 7, 'Bad "thing"'], ['app/B.php', 9, 'Other']]],
  ['json обірваний', JSON_OUT.slice(0, JSON_OUT.indexOf('"Other"') + 8), [['app/B.php', 7, 'Bad "thing"']]],
  ['плоский', FLAT, [['app/C.php', 3, 'Missing return'], ['app/C.php', 8, 'Unused']]],
];
type PhpstanExpect = ReadonlyArray<[string, number, string]>;

for (const [name, input, expected] of phpstanCases) {
  test(`parsePhpstan: ${name}`, () => {
    const got = parsePhpstan(input).map((m) => [m.file, m.line, m.message]);
    assert.deepEqual(got.slice(0, expected.length), expected);
  });
}

test('GQ: до 60 рядків phpstan і підсумок', () => {
  const many = Array.from({ length: 100 }, (_, i) => `app/F.php:${i + 1}:err ${i}`).join('\n');
  const rep = compactReport('u', [r('GQ', 'FAIL', [`phpstan: код 1: ${many}`])]);
  const lines = rep.text.split('\n').filter((l) => l.startsWith('  app/F.php:'));
  assert.equal(lines.length, 60);
  assert.match(rep.text, /phpstan: 100 повідомлень, показано 60/);
  assert.equal(rep.allPass, false);
});

test('PASS ворота друкуються без деталей, усе PASS = allPass', () => {
  const rep = compactReport('u', [r('G0', 'PASS', ['ok']), r('G2', 'PASS', ['секрет'])]);
  assert.equal(rep.allPass, true);
  assert.equal(rep.text, 'factory check u: усе PASS\nG0 PASS\nG2 PASS\n');
});

test('дорадчі ворота не впливають на підсумок', () => {
  const rep = compactReport('u', [r('G2', 'PASS', ['x']), r('GM', 'FAIL', ['a.js: без запису'])], { advisory: new Set(['GM']) });
  assert.equal(rep.allPass, true);
  assert.match(rep.text, /GM FAIL \(дорадчо\)/);
});

test('G4: обміни групуються, diff до 40 рядків', () => {
  const exp = JSON.stringify({ a: Array.from({ length: 80 }, (_, i) => i) });
  const got = JSON.stringify({ a: Array.from({ length: 80 }, (_, i) => i + 1) });
  const rep = compactReport('u', [r('G4', 'FAIL', ['api.list: статус 500 ≠ 200', 'api.list: тіло відповіді відрізняється'])], { exchangeBodies: { 'api.list': { expected: exp, got } } });
  assert.match(rep.text, /обмін api\.list: статус 500 ≠ 200; тіло відповіді відрізняється/);
  const diff = rep.text.split('\n').filter((l) => /^ {4}[-+…] ?/.test(l));
  assert.ok(diff.length > 0 && diff.length <= 41, String(diff.length));
});

test('bodyDiff: порядок ключів не важить, однакові тіла дають порожній diff', () => {
  assert.deepEqual(bodyDiff('{"a":1,"b":2}', '{"b":2,"a":1}'), []);
  assert.deepEqual(bodyDiff('{"a":1}', '{"a":2}'), ['-  "a": 1', '+  "a": 2']);
});

const widthCases: ReadonlyArray<[string, number | undefined]> = [['home:load:1440: 12 px', 1440], ['home__load__375', 375], ['текст без ключа', undefined]];
for (const [line, w] of widthCases) test(`keyWidth: ${line}`, () => assert.equal(keyWidth(line), w));

test('пікселі: закриті ширини, holdout і PNG на закритих ширинах не друкуються', () => {
  const rep = compactReport('u', [r('G5', 'FAIL', ['home:load:1440: 900 px відрізняється (поріг 10); скупчення: x 0–10, y 0–10 (50 px)', 'home:load:777: 5 px відрізняється'])], {
    hiddenWidths: [777], images: ['/s/images/home__load__1440.png', '/s/images/home__load__777.png'],
  });
  assert.match(rep.text, /1440: 900 px/);
  assert.match(rep.text, /скупчення/);
  assert.match(rep.text, /PNG diff: \/s\/images\/home__load__1440\.png/);
  assert.doesNotMatch(rep.text, /777/);
});

const leaks = ['holdout.json: 3 ключі', 'потрібен control/private/accounts.json', 'роль admin: accounts.json', 'control/private/seed-roles.sql'];
for (const gate of ['G3', 'G4', 'G5', 'GQ', 'GO', 'GM']) {
  test(`${gate}: ні holdout, ні private, ні акаунтів у виводі`, () => {
    const rep = compactReport('u', [r(gate, 'FAIL', leaks.map((l) => (gate === 'G4' ? `ex1: ${l}` : gate === 'GQ' ? `phpstan: код 1: app/A.php:1:${l}` : l)))], { images: ['/x/holdout__1.png'] });
    assert.doesNotMatch(rep.text, /holdout|private|accounts|seed-/i, rep.text);
  });
}

test('parseCheckArgs і runDirFromCwd', () => {
  assert.deepEqual(parseCheckArgs(['--unit', 'context:a']), { unit: 'context:a', fake: false });
  assert.equal(parseCheckArgs(['--unit', 'u', '--run', '/r']).runDir, '/r');
  assert.throws(() => parseCheckArgs([]), /--unit/);
  assert.throws(() => parseCheckArgs(['--unit', 'u', '--x']), /невідомий/);
  assert.equal(runDirFromCwd('/runs/p/work/context_a'), '/runs/p');
  assert.equal(runDirFromCwd('/somewhere/else'), undefined);
});
