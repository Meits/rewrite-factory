import { test } from 'node:test';
import assert from 'node:assert/strict';
import { login, withServer } from './helper.mjs';

test('список працівників потребує сесії і повертає рядки таблиці', () => withServer(async (b) => {
  assert.equal((await fetch(`${b}/api/employees`)).status, 401);
  const { cookie } = await login(b);
  const rows = await (await fetch(`${b}/api/employees`, { headers: { cookie } })).json();
  assert.ok(rows.length >= 2); assert.equal(rows[0].name, 'Олена');
}));
