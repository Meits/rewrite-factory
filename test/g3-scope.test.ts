import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPortedTests } from '../src/core/ported-tests.ts';

const expected = [{ id: 'a.test:one', assertions: 1 }, { id: 'a.test:two', assertions: 2 }];
const file = (body: string) => ({ 'test/x.test.ts': body });

test('слайс: відсутні тести не провал, бо слайс переносить свою частину', () => {
  assert.deepEqual(checkPortedTests(expected, {}, false), []);
});

test('слайс: перенесений тест не може бути послаблений чи пропущений', () => {
  assert.match(checkPortedTests(expected, file('// @parity a.test:two\nexpect(1).toBe(1);\n'), false).join(), /тверджень 1 < 2/);
  assert.match(checkPortedTests(expected, file('// @parity a.test:one\nit.skip("x", () => { expect(1).toBe(1); });\n'), false).join(), /skip\/todo/);
});

test('слайс: вигаданий id тесту, якого немає в оригіналі, = провал', () => {
  assert.match(checkPortedTests(expected, file('// @parity a.test:invented\nexpect(1).toBe(1);\n'), false).join(), /такого тесту немає/);
});

test('INTEGRATION (requireAll): відсутні тести = провал; за замовчуванням вимагаються всі', () => {
  assert.equal(checkPortedTests(expected, {}, true).length, 2);
  assert.equal(checkPortedTests(expected, {}).length, 2);
});

test('слайс: коректно перенесений тест проходить', () => {
  assert.deepEqual(checkPortedTests(expected, file('// @parity a.test:one\nexpect(1).toBe(1);\n'), false), []);
});

const PARITY_ID_CASES: readonly (readonly [string, string, readonly string[]])[] = [
  ['хвіст :N із списку «id:мінімум» знімається', '/** @parity permissions.test:75fbb8:2 */ expect(1); expect(2);', []],
  ['тест іншої одиниці з main не вигаданий', '/** @parity other.test:abc */ expect(1);', []],
  ['справді невідомий id лишається провалом', '/** @parity nope.test:zzz */ expect(1);', ['@parity nope.test:zzz: такого тесту немає серед тестів оригіналу']],
];
for (const [name, file, want] of PARITY_ID_CASES) {
  test(`G3 слайс: ${name}`, () => {
    const unit = [{ id: 'permissions.test:75fbb8', assertions: 2 }];
    assert.deepEqual(checkPortedTests(unit, { 't.php': file }, false, ['permissions.test:75fbb8', 'other.test:abc']), want);
  });
}
