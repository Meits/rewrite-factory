import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildExecutorPrompt, buildReviewerPrompt, VARIABLE_SEPARATOR, type SliceTask } from '../src/shell/prompts.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const t1: SliceTask = { sliceId: 's1', title: 'Вхід', routes: ['/login'], spec: 'спек 1' };
const t2: SliceTask = { sliceId: 's2', title: 'Звіти', routes: ['/a', '/b'], spec: 'спек 2', feedback: 'G5: зсув 3px' };
const prefix = (p: string): string => p.slice(0, p.indexOf(VARIABLE_SEPARATOR));

test('префікс промпту виконавця однаковий байт у байт для різних зрізів', async () => {
  const a = await buildExecutorPrompt(root, 'laravel-angular', t1);
  const b = await buildExecutorPrompt(root, 'laravel-angular', t2);
  assert.ok(a.includes(VARIABLE_SEPARATOR));
  assert.equal(prefix(a), prefix(b));
  assert.ok(prefix(a).includes('Laravel 13') && prefix(a).includes('OnPush'));
  assert.ok(!prefix(a).includes('спек 1'));
  assert.ok(b.endsWith('G5: зсув 3px\n') && !a.includes('Фідбек воріт:'));
});

test('без стекового блоку: ядро без стекових слів; відсутній або некоректний блок = помилка', async () => {
  const core = await buildExecutorPrompt(root, undefined, t1);
  assert.ok(!/Laravel|Angular/.test(prefix(core)));
  await assert.rejects(buildExecutorPrompt(root, 'nope', t1), /стековий блок nope/);
  await assert.rejects(buildExecutorPrompt(root, '../executor', t1), /некоректне ім'я/);
});

test('префікс промпту рецензента стабільний, змінне після роздільника', async () => {
  const a = await buildReviewerPrompt(root, { sha: 'aaa', diffSummary: 'd1', gateEvidence: ['G2: ok'] });
  const b = await buildReviewerPrompt(root, { sha: 'bbb', diffSummary: 'd2', gateEvidence: [] });
  assert.equal(prefix(a), prefix(b));
  assert.ok(!prefix(a).includes('aaa') && a.includes('SHA кандидата: aaa'));
});

test('у префіксах немає дат, uuid і шляхів машини', async () => {
  const files = [join(root, 'prompts/executor.md'), join(root, 'prompts/reviewer.md'), ...(await readdir(join(root, 'prompts/stacks'))).map((f) => join(root, 'prompts/stacks', f))];
  for (const f of files) {
    const s = await readFile(f, 'utf8');
    assert.ok(!/\b20\d\d-\d\d-\d\d\b|[0-9a-f]{8}-[0-9a-f]{4}-|\/Users\/(?!Shared)/.test(s), f);
  }
});

test('кожен розділ реєстрів має рядки', async () => {
  for (const name of ['executor', 'reviewer']) {
    const s = await readFile(join(root, `docs/prompts/${name}-registry.md`), 'utf8');
    const sections = s.split(/^## /m).slice(1);
    assert.ok(sections.length >= 3, name);
    for (const sec of sections) {
      const rows = sec.split('\n').filter((l) => l.startsWith('|')).slice(2);
      assert.ok(rows.length >= 1, `${name}: розділ «${sec.split('\n')[0]}» без рядків`);
      for (const r of rows) assert.ok(r.split('|').length >= 6, `${name}: неповний рядок ${r.slice(0, 40)}`);
    }
  }
});
