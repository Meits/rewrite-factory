import { test } from 'node:test';
import assert from 'node:assert/strict';
import { draftStates, selectorOf, slug, toElements, type RawElement } from '../src/shell/discover-interactive.ts';

const raw = (o: Partial<RawElement>): RawElement => ({ tag: 'button', role: null, type: 'button', testid: null, aria: null, text: '', name: null, placeholder: null, id: null, inForm: false, hasPopup: false, options: [], selectedOption: null, ...o });

const sel: { name: string; el: Partial<RawElement>; selector: string | null }[] = [
  { name: 'data-testid має пріоритет', el: { testid: 't1', aria: 'a', text: 'T' }, selector: '[data-testid="t1"]' },
  { name: 'aria-label перед текстом', el: { aria: 'Меню', text: 'M' }, selector: 'button[aria-label="Меню"]' },
  { name: 'текст кнопки', el: { text: 'Фільтри' }, selector: 'button:text-is("Фільтри")' },
  { name: 'поле за name', el: { tag: 'input', type: 'text', name: 'q' }, selector: 'input[name="q"]' },
  { name: 'поле за placeholder', el: { tag: 'input', type: 'text', placeholder: 'Пошук' }, selector: 'input[placeholder="Пошук"]' },
  { name: 'нічого стабільного = null', el: { tag: 'input', type: 'text' }, selector: null },
  { name: 'лапки екрануються', el: { text: 'a"b' }, selector: 'button:text-is("a\\"b")' },
];
for (const c of sel) test(`selectorOf: ${c.name}`, () => assert.equal(selectorOf(raw(c.el))?.selector ?? null, c.selector));

test('toElements: submit-кнопка і слово збереження йдуть у submit, дублікати зливаються', () => {
  const els = toElements([
    raw({ text: 'Зберегти', type: 'submit', inForm: true }), raw({ text: 'Видалити' }), raw({ text: 'Фільтри' }), raw({ text: 'Фільтри' }),
    raw({ tag: 'input', type: 'password', name: 'p' }), raw({ tag: 'div', role: 'tab', text: 'Огляд' }),
  ]);
  assert.deepEqual(els.map((e) => [e.label, e.kind, e.submit]), [['Зберегти', 'button', true], ['Видалити', 'button', true], ['Фільтри', 'button', false], ['Огляд', 'tab', false]]);
});

const draft: { name: string; els: Partial<RawElement>[]; max?: number; ids: string[]; writes: number }[] = [
  { name: 'вкладка, select, поле, меню у порядку пріоритету', els: [{ text: 'Меню' }, { tag: 'input', type: 'text', placeholder: 'Пошук' }, { tag: 'select', type: null, name: 'p', options: ['a', 'b'], selectedOption: 'a' }, { tag: 'div', role: 'tab', text: 'Огляд' }],
    ids: ['tab-огляд', 'filter-p', 'filter-пошук', 'open-меню'], writes: 0 },
  { name: 'ліміт станів', els: [{ text: 'A' }, { text: 'B' }, { text: 'C' }], max: 2, ids: ['open-a', 'open-b'], writes: 0 },
  { name: 'select без іншого значення пропускається', els: [{ tag: 'select', type: null, name: 'p', options: ['a'], selectedOption: 'a' }], ids: [], writes: 0 },
  { name: 'submit у план запису, не в стани', els: [{ text: 'Зберегти', type: 'submit', inForm: true }], ids: [], writes: 1 },
  { name: 'однакові підписи отримують суфікс', els: [{ text: 'X', id: 'a1' }, { text: 'X', testid: 'x2' }], ids: ['open-x', 'open-x-2'], writes: 0 },
];
for (const c of draft) {
  test(`draftStates: ${c.name}`, () => {
    const d = draftStates(toElements(c.els.map(raw)), { maxStates: c.max });
    assert.deepEqual(d.states.map((s) => s.id), c.ids);
    assert.equal(d.writes.length, c.writes);
    assert.ok(d.states.every((s) => !s.id.includes(':')));
  });
}

test('draftStates: fill і select несуть значення', () => {
  const d = draftStates(toElements([raw({ tag: 'input', type: 'text', name: 'q' }), raw({ tag: 'select', type: null, name: 's', options: ['', 'a', 'b'], selectedOption: '' })]), { fillValue: 'Тест' });
  assert.deepEqual(d.states.map((s) => s.actions[0]), [{ type: 'select', selector: 'select[name="s"]', value: 'a' }, { type: 'fill', selector: 'input[name="q"]', value: 'Тест' }]);
});

test('slug: кирилиця зберігається, службові символи згортаються', () => assert.equal(slug(' Екс-порт (CSV) '), 'екс-порт-csv'));
