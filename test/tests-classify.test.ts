import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyTestFile, type TestClass } from '../src/shell/extractors/classify.ts';
import { extractJsTests } from '../src/shell/extractors/js-tests.ts';
import { nextjsAppRouter } from '../src/sources/nextjs-app-router.ts';

const TREE = new Set(['lib/a.js', 'lib/agentReport.js', 'app/app/ui.js', 'app/api/x/route.js', 'agent/agent.mjs', 'public/agent/agent.mjs', 'scripts/run.mjs', 'lib/db.js']);
const env = { exists: (p: string) => TREE.has(p), resolveImport: (from: string, spec: string) => nextjsAppRouter.resolveImport(from, spec, (p) => TREE.has(p)) };
const HEAD = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\nimport { resolve } from 'node:path';\n";

interface Case { name: string; file: string; src: string; want: TestClass[]; signals?: (string | RegExp)[][]; granularity?: 'test' | 'file' }

const cases: Case[] = [
  { name: 'імпорт функції лібу без читання файлів', file: 'tests/plain.test.mjs', want: ['behavior'], src: HEAD + "import { f } from '../lib/a.js';\ntest('f', () => { assert.equal(f(1), 1); });\n" },
  { name: 'читання вихідника напряму в тесті', file: 'tests/t.test.mjs', want: ['source-text'], signals: [['reads:app/app/ui.js']], src: HEAD + "test('ui', () => { const s = readFileSync(resolve(ROOT, 'app/app/ui.js'), 'utf8'); assert.ok(s); });\n" },
  { name: 'читання вихідника через верхньорівневу змінну', file: 'tests/t.test.mjs', want: ['source-text', 'source-text'], src: HEAD + "const src = readFileSync(resolve(ROOT, 'lib/a.js'), 'utf8');\ntest('a', () => { assert.ok(src.includes('x')); });\ntest('b', () => { assert.ok(src.includes('y')); });\n" },
  { name: 'читання через хелпер з аргументом-шляхом', file: 'tests/t.test.mjs', want: ['source-text'], src: HEAD + "const read = (p) => readFileSync(resolve(ROOT, p), 'utf8');\ntest('a', () => { assert.ok(read('app/api/x/route.js')); });\n" },
  { name: 'читання агента', file: 'tests/t.test.mjs', want: ['agent'], signals: [['reads:../agent/agent.mjs']], src: HEAD + "test('a', () => { const s = readFileSync(new URL('../agent/agent.mjs', import.meta.url), 'utf8'); assert.ok(s); });\n" },
  { name: 'dist агента в public теж агент', file: 'tests/t.test.mjs', want: ['agent'], src: HEAD + "test('a', () => { assert.ok(readFileSync(resolve(root, 'public/agent/agent.mjs'), 'utf8')); });\n" },
  { name: 'шлях з сегментів resolve(root, agent, f)', file: 'tests/t.test.mjs', want: ['agent'], src: HEAD + "test('a', () => { for (const f of ['x']) assert.ok(readFileSync(resolve(root, 'agent', f), 'utf8')); });\n" },
  { name: 'імпорт модуля з agent/', file: 'tests/t.test.mjs', want: ['agent'], src: HEAD + "import { m } from '../agent/agent.mjs';\ntest('a', () => { assert.ok(m); });\n" },
  { name: 'префікс agent- без імпортів серверних модулів', file: 'tests/agent-clock.test.mjs', want: ['agent'], signals: [['prefix:agent-']], src: HEAD + "test('a', () => { assert.equal(1, 1); });\n" },
  { name: 'префікс agent- з імпортом серверного модуля лишається behavior', file: 'tests/agent-silence.test.mjs', want: ['behavior'], src: HEAD + "import { gap } from '../lib/agentReport.js';\ntest('a', () => { assert.equal(gap(), 0); });\n" },
  { name: 'БД: pg і pool', file: 'tests/t.test.mjs', want: ['db'], src: "import test from 'node:test';\nimport pg from 'pg';\nconst pool = new pg.Pool({});\ntest('a', async () => { await pool.query('select 1'); });\n" },
  { name: 'БД: у файлі з pg тест без звернення до БД лишається behavior', file: 'tests/t.test.mjs', want: ['db', 'behavior'], src: "import test from 'node:test';\nimport pg from 'pg';\nimport { f } from '../lib/a.js';\nconst pool = new pg.Pool({});\ntest('a', async () => { await pool.query('select 1'); });\ntest('b', () => { f(1); });\n" },
  { name: 'DOM-рендер', file: 'tests/t.test.mjs', want: ['ui-dom'], src: "import test from 'node:test';\nimport { renderToStaticMarkup } from 'react-dom/server';\ntest('a', () => { renderToStaticMarkup(null); });\n" },
  { name: 'змішаний файл: класи на рівні тесту', file: 'tests/t.test.mjs', want: ['behavior', 'source-text'], granularity: 'test', src: HEAD + "import { f } from '../lib/a.js';\ntest('поведінка', () => { f(); });\ntest('текст', () => { assert.ok(readFileSync(resolve(ROOT, 'lib/a.js'), 'utf8')); });\n" },
  { name: 'запуск скрипта вихідників', file: 'tests/t.test.mjs', want: ['source-text'], signals: [['spawns:scripts/run.mjs']], src: HEAD + "import { spawnSync } from 'node:child_process';\ntest('a', () => { spawnSync('node', [resolve(ROOT, 'scripts/run.mjs')]); });\n" },
  { name: 'readFileSync лише в коментарі не рахується', file: 'tests/t.test.mjs', want: ['behavior'], src: HEAD + "import { f } from '../lib/a.js';\n// раніше тут було readFileSync(resolve(ROOT, 'lib/a.js'))\ntest('a', () => { f(); });\n" },
  { name: 'читання фікстури тестів не вважається вихідником', file: 'tests/t.test.mjs', want: ['behavior'], src: HEAD + "import { f } from '../lib/a.js';\ntest('a', () => { const names = readFileSync(resolve(ROOT, 'tests/fixtures/names.txt'), 'utf8'); f(names); });\n" },
  { name: 'test( усередині шаблонного рядка збиває сегментацію → клас файлу', file: 'tests/t.test.mjs', want: ['source-text'], granularity: 'file', src: HEAD + "const code = `\ntest('fake', () => {})\n`;\ntest('a', () => { assert.ok(readFileSync(resolve(ROOT, 'lib/a.js'), 'utf8'), code); });\n" },
];

for (const c of cases) {
  test(`classifyTestFile: ${c.name}`, () => {
    const got = classifyTestFile(c.file, c.src, extractJsTests(c.file.slice('tests/'.length), c.src), env);
    assert.deepEqual(got.map((t) => t.class), c.want);
    for (const [i, sigs] of (c.signals ?? []).entries()) for (const s of sigs) assert.ok(got[i]!.signals.some((x) => (typeof s === 'string' ? x === s : s.test(x))), `сигнал ${String(s)} серед ${got[i]!.signals.join(',')}`);
    if (c.granularity !== undefined) assert.ok(got.every((t) => t.granularity === c.granularity));
    assert.ok(got.every((t) => t.file === c.file));
  });
}

test('classifyTestFile: skipped і touches переносяться', () => {
  const src = HEAD + "import { f } from '../lib/a.js';\ntest.skip('s', () => { f(); assert.ok(readFileSync(resolve(ROOT, 'app/app/ui.js'), 'utf8')); });\n";
  const [t] = classifyTestFile('tests/t.test.mjs', src, extractJsTests('t.test.mjs', src), env);
  assert.equal(t!.skipped, true);
  assert.deepEqual(t!.touches, ['app/app/ui.js', 'lib/a.js']);
});

test('classifyTestFile: детермінізм двох прогонів', () => {
  const c = cases[13]!;
  const run = () => JSON.stringify(classifyTestFile(c.file, c.src, extractJsTests('t.test.mjs', c.src), env));
  assert.equal(run(), run());
});
