import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildExecutorPrompt, buildUnitPrompt, UNIT_PROMPT_KINDS, VARIABLE_SEPARATOR, type UnitPromptKind, type UnitTask } from '../src/shell/prompts.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const prefix = (p: string): string => p.slice(0, p.indexOf(VARIABLE_SEPARATOR));
const task = (n: number, feedback?: string): UnitTask => ({
  unitId: `u${n}`, title: `Одиниця ${n}`, owns: [`api/app/C${n}/**`], spec: `спек ${n}`,
  facts: { джерела: [`a${n}.js`, `b${n}.js`], режим: 'rich' }, ...(feedback === undefined ? {} : { feedback }),
});

test('префікс однаковий байт у байт для всіх типів і збігається з префіксом виконавця', async () => {
  const exec = prefix(await buildExecutorPrompt(root, 'laravel-angular', { sliceId: 's', title: 't', routes: [], spec: '' }));
  for (const [i, kind] of UNIT_PROMPT_KINDS.entries()) {
    const p = await buildUnitPrompt(root, kind, 'laravel-angular', task(i));
    assert.ok(p.includes(VARIABLE_SEPARATOR), kind);
    assert.equal(prefix(p), exec, kind);
    assert.ok(prefix(p).includes('# Одиниці роботи'), kind);
  }
});

test('змінна частина після роздільника: текст типу, одиниця, owns, факти, спек; фідбек лише коли є', async () => {
  const cases: ReadonlyArray<[UnitPromptKind, string, string | undefined]> = [
    ['context', '# Одиниця: контекст', undefined],
    ['route', '# Одиниця: маршрут', 'G5: зсув 3px'],
    ['shared-ui', '# Одиниця: спільний компонент', undefined],
    ['cluster-fix', '# Одиниця: виправлення кластера', 'G7: клас'],
    ['integration-area', '# Одиниця: зона інтеграції', ''],
  ];
  for (const [kind, heading, fb] of cases) {
    const p = await buildUnitPrompt(root, kind, undefined, task(7, fb));
    const v = p.slice(p.indexOf(VARIABLE_SEPARATOR) + VARIABLE_SEPARATOR.length);
    assert.ok(v.startsWith(heading), kind);
    for (const s of ['Одиниця: u7: Одиниця 7', '- api/app/C7/**', 'джерела: a7.js, b7.js', 'режим: rich', 'спек 7']) assert.ok(v.includes(s), `${kind}: ${s}`);
    assert.equal(v.includes('Фідбек воріт:'), fb !== undefined && fb !== '', kind);
    for (const s of ['u7', 'спек 7', 'api/app/C7']) assert.ok(!prefix(p).includes(s), `${kind}: змінне в префіксі`);
  }
});

test('текст типу не потрапляє в префікс; різні типи дають різну змінну частину', async () => {
  const bodies = new Set<string>();
  for (const kind of UNIT_PROMPT_KINDS) {
    const p = await buildUnitPrompt(root, kind, undefined, task(1));
    assert.ok(!prefix(p).includes('# Одиниця:'), kind);
    bodies.add(p.slice(p.indexOf(VARIABLE_SEPARATOR)));
  }
  assert.equal(bodies.size, UNIT_PROMPT_KINDS.length);
});

test('невідомий тип і відсутній стековий блок = помилка', async () => {
  const cases: ReadonlyArray<[string, string | undefined, RegExp]> = [
    ['../executor', undefined, /невідомий тип/], ['nope', undefined, /невідомий тип/], ['route', 'nope', /стековий блок nope/],
  ];
  for (const [kind, stack, re] of cases) await assert.rejects(buildUnitPrompt(root, kind as UnitPromptKind, stack, task(1)), re);
});

test('у файлах промптів немає дат, uuid, шляхів машини і номерів задач', async () => {
  const files = ['executor', 'reviewer', ...UNIT_PROMPT_KINDS.map((k) => `units/${k}`)].map((f) => join(root, 'prompts', `${f}.md`));
  for (const f of files) {
    const s = await readFile(f, 'utf8');
    assert.ok(!/\b20\d\d-\d\d-\d\d\b|[0-9a-f]{8}-[0-9a-f]{4}-|\/Users\/|\bT\d\b|STEP-\d|CRM-\d/.test(s), f);
  }
});

test('нові правила лише в кінці: стара частина промптів лишилась (початок і формат звіту)', async () => {
  const ex = await readFile(join(root, 'prompts/executor.md'), 'utf8');
  assert.ok(ex.indexOf('# Формат звіту раунду') < ex.indexOf('# Одиниці роботи'));
  const rv = await readFile(join(root, 'prompts/reviewer.md'), 'utf8');
  assert.ok(rv.indexOf('# Формат відповіді') < rv.indexOf("# Зона рев'ю"));
});

test('реєстри мають рядки для нових правил', async () => {
  const cases: ReadonlyArray<[string, readonly string[]]> = [
    ['executor', ['owns', '.factory/requests', '.factory/mapping', 'контекст', 'маршрут', 'спільний компонент', 'кластер', 'зона інтеграції']],
    ['reviewer', ['Згенерований код', 'лише файли зони']],
  ];
  for (const [name, needles] of cases) {
    const s = await readFile(join(root, `docs/prompts/${name}-registry.md`), 'utf8');
    for (const n of needles) assert.ok(s.toLowerCase().includes(n.toLowerCase()), `${name}: ${n}`);
  }
});
