import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffDb, dbDiffText, compareDbDiffs, unstableColumns, type DbSnapshot } from '../src/core/db-diff.ts';

const cases: { name: string; before: DbSnapshot; after: DbSnapshot; ignore?: RegExp[]; expect: Record<string, { ins: number; del: number; upd: number }> }[] = [
  { name: 'вставка рядка', before: { t: [{ id: 1, a: 'x' }] }, after: { t: [{ id: 1, a: 'x' }, { id: 2, a: 'y' }] }, expect: { t: { ins: 1, del: 0, upd: 0 } } },
  { name: 'видалення рядка', before: { t: [{ id: 1 }, { id: 2 }] }, after: { t: [{ id: 2 }] }, expect: { t: { ins: 0, del: 1, upd: 0 } } },
  { name: 'зміна поля', before: { t: [{ id: 1, a: 'x' }] }, after: { t: [{ id: 1, a: 'z' }] }, expect: { t: { ins: 0, del: 0, upd: 1 } } },
  { name: 'без змін = порожня різниця', before: { t: [{ id: 1, a: 'x' }] }, after: { t: [{ id: 1, a: 'x' }] }, expect: {} },
  { name: 'ігнорована колонка не дає зміни', before: { t: [{ id: 1, at: 'a' }] }, after: { t: [{ id: 1, at: 'b' }] }, ignore: [/^t\.at$/], expect: {} },
  { name: 'порядок рядків не важить', before: { t: [{ id: 1 }, { id: 2 }] }, after: { t: [{ id: 2 }, { id: 1 }] }, expect: {} },
  { name: 'таблиця без id: мультимножина', before: { t: [{ a: 1 }, { a: 1 }] }, after: { t: [{ a: 1 }, { a: 1 }, { a: 2 }] }, expect: { t: { ins: 1, del: 0, upd: 0 } } },
  { name: 'нова таблиця', before: {}, after: { t: [{ id: 1 }] }, expect: { t: { ins: 1, del: 0, upd: 0 } } },
];
for (const c of cases) {
  test(`diffDb: ${c.name}`, () => {
    const d = diffDb(c.before, c.after, { ignoreColumns: c.ignore });
    const got = Object.fromEntries(Object.entries(d).map(([t, x]) => [t, { ins: x.inserted.length, del: x.deleted.length, upd: x.updated.length }]));
    assert.deepEqual(got, c.expect);
  });
}

test('dbDiffText: порядок ключів у рядках не впливає', () => {
  const a = diffDb({ t: [] }, { t: [{ id: 1, a: 1, b: 2 }] });
  const b = diffDb({ t: [] }, { t: [{ b: 2, id: 1, a: 1 }] });
  assert.equal(dbDiffText(a), dbDiffText(b));
});

const cmp: { name: string; ref: [DbSnapshot, DbSnapshot]; got: [DbSnapshot, DbSnapshot]; violations: number }[] = [
  { name: 'однакові', ref: [{ t: [] }, { t: [{ id: 1 }] }], got: [{ t: [] }, { t: [{ id: 1 }] }], violations: 0 },
  { name: 'ціль не записала', ref: [{ t: [] }, { t: [{ id: 1 }] }], got: [{ t: [] }, { t: [] }], violations: 1 },
  { name: 'ціль записала зайве', ref: [{ t: [] }, { t: [] }], got: [{ t: [] }, { t: [{ id: 1 }] }], violations: 1 },
  { name: 'інше значення', ref: [{ t: [] }, { t: [{ id: 1, a: 1 }] }], got: [{ t: [] }, { t: [{ id: 1, a: 2 }] }], violations: 1 },
];
for (const c of cmp) {
  test(`compareDbDiffs: ${c.name}`, () => {
    assert.equal(compareDbDiffs(diffDb(...c.ref), diffDb(...c.got)).length, c.violations);
  });
}

test('unstableColumns: колонка, що відрізняється між A/A, потрапляє в пропозицію', () => {
  const a = diffDb({ t: [] }, { t: [{ id: 1, at: 'a', v: 1 }] });
  const b = diffDb({ t: [] }, { t: [{ id: 1, at: 'b', v: 1 }] });
  assert.deepEqual(unstableColumns(a, b), ['t.at']);
  assert.deepEqual(unstableColumns(a, a), []);
});
