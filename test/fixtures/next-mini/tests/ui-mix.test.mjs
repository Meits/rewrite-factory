import test from 'node:test';
import assert from 'node:assert/strict';
import { Ui } from '../app/app/ui.js';

test('Ui повертає аргумент', () => {
  assert.equal(Ui(1), 1);
});

test.skip('відкладений', () => {
  assert.ok(true);
});
