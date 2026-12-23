import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTexts, textRecall } from '../src/core/text-recall.ts';

const cases: { name: string; ref: string[]; cand: string[]; recall: number; missing: string[] }[] = [
  { name: 'повний збіг', ref: ['Головна', 'Вийти'], cand: ['Вийти', 'Головна', 'Зайве'], recall: 1, missing: [] },
  { name: 'половина відсутня', ref: ['Головна', 'Вийти', 'Звіти', 'Налаштування'], cand: ['Головна', 'Вийти'], recall: 0.5, missing: ['Звіти', 'Налаштування'] },
  { name: 'пробіли обрізаються й стискаються', ref: ['  Всі   працівники '], cand: ['Всі працівники'], recall: 1, missing: [] },
  { name: 'числові вузли не рахуються', ref: ['12', '1 234,5', '12:30', '45%', 'Звіт'], cand: ['Звіт'], recall: 1, missing: [] },
  { name: 'порожній еталон = 1', ref: ['', '   ', '42'], cand: [], recall: 1, missing: [] },
  { name: 'дублі в еталоні рахуються один раз', ref: ['А', 'А', 'Б'], cand: ['А'], recall: 0.5, missing: ['Б'] },
  { name: 'регістр значущий', ref: ['Вийти'], cand: ['вийти'], recall: 0, missing: ['Вийти'] },
  { name: 'порожній кандидат', ref: ['А', 'Б'], cand: [], recall: 0, missing: ['А', 'Б'] },
];
for (const c of cases) {
  test(`textRecall: ${c.name}`, () => {
    const r = textRecall(c.ref, c.cand);
    assert.equal(r.recall, c.recall);
    assert.deepEqual(r.missing, c.missing);
  });
}

test('normalizeTexts: унікальні, у порядку появи', () => {
  assert.deepEqual(normalizeTexts(['б', 'а', 'б', '7']), ['б', 'а']);
});
