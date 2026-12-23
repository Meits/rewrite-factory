import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildUnitPrompt, pageCheckCommands, pageFactsV4, VARIABLE_SEPARATOR, type UnitTask } from '../src/shell/prompts.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const prefix = (p: string): string => p.slice(0, p.indexOf(VARIABLE_SEPARATOR));

const cases: ReadonlyArray<{ routeId: string; entryFile: string; entryClass: string; owns: string[] }> = [
  { routeId: 'app-employee-1-stats', entryFile: 'web/src/app/routes/app-employee-id-stats/app-employee-id-stats.page.ts', entryClass: 'AppEmployeeIdStatsPage',
    owns: ['web/src/app/pages/app-employee-1-stats/**', 'web/src/app/routes/app-employee-id-stats/**', 'api/app/Pages/AppEmployee1Stats/**', 'api/routes/pages/app-employee-1-stats.php', 'api/tests/Feature/Pages/AppEmployee1Stats/**'] },
  { routeId: 'login', entryFile: 'web/src/app/routes/login/login.page.ts', entryClass: 'LoginPage',
    owns: ['web/src/app/pages/login/**', 'api/app/Pages/Login/**'] },
];

for (const c of cases) {
  const commands = pageCheckCommands(c.owns);
  const task = (): UnitTask => ({
    unitId: `route:${c.routeId}`, title: c.routeId, owns: c.owns, spec: 'спек',
    facts: pageFactsV4({ routeId: c.routeId, entryFile: c.entryFile, entryClass: c.entryClass, checkCommands: commands, contextEndpoints: ['GET api/employees'], owns: c.owns }),
  });

  test(`page ${c.routeId}: промпт містить файл входу, клас і кожну команду`, async () => {
    const p = await buildUnitPrompt(root, 'page', 'laravel-angular', task());
    for (const s of [c.entryFile, c.entryClass, 'Команди перевірки:', 'Теки сторінки:', 'GET api/employees', ...commands]) assert.ok(p.includes(s), s);
  });

  test(`page ${c.routeId}: префікс байт у байт як у route`, async () => {
    const page = await buildUnitPrompt(root, 'page', 'laravel-angular', task());
    const route = await buildUnitPrompt(root, 'route', 'laravel-angular', task());
    assert.equal(prefix(page), prefix(route));
    assert.notEqual(page, route);
  });

  test(`page ${c.routeId}: команди з кореня копії, без control`, () => {
    assert.ok(commands.length >= 3);
    assert.ok(commands.every((x) => !x.includes('control')));
    assert.ok(commands.some((x) => x.startsWith('cd web && npx tsc --noEmit')));
    assert.ok(commands.some((x) => x.includes('php85 artisan test --filter=Pages')));
    assert.ok(commands.some((x) => x.includes('vendor/bin/phpstan') && x.includes('Pages')));
    assert.ok(commands.some((x) => x.includes('vendor/bin/pint --test') && x.includes('Pages')));
    assert.ok(commands.some((x) => x.includes('npx eslint') && x.includes(`pages/${c.routeId}`)));
  });
}

test('pageFactsV4: українські ключі й значення', () => {
  const f = pageFactsV4({ routeId: 'r', entryFile: 'e.ts', entryClass: 'RPage', checkCommands: ['a'], contextEndpoints: [], owns: ['web/src/app/pages/r/**'] });
  assert.deepEqual(Object.keys(f).sort(), ['Ендпоінти контекстів (уже є в api)', 'Команди перевірки', 'Клас сторінки', 'Теки сторінки', 'Файл входу сторінки'].sort());
  assert.equal(f['Файл входу сторінки'], 'e.ts');
});

test('page.md без дат і номерів задач; route.md не змінений', async () => {
  const page = await readFile(join(root, 'prompts/units/page.md'), 'utf8');
  assert.ok(!/\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}|\b[A-Z]{2,6}-\d+\b|#\d+/.test(page));
  const route = await readFile(join(root, 'prompts/units/route.md'), 'utf8');
  assert.ok(route.includes('`factory check`'));
});

test('реєстр містить рядки page з 4 клітинками', async () => {
  const s = await readFile(join(root, 'docs/prompts/executor-registry.md'), 'utf8');
  const rows = s.split('\n').filter((l) => l.startsWith('| Одиниця page:'));
  assert.ok(rows.length >= 5);
  for (const r of rows) assert.equal(r.split(/(?<!\\)\|/).length - 2, 4, r.slice(0, 60));
});
