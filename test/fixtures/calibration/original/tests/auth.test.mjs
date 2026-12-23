import { test } from 'node:test';
import assert from 'node:assert/strict';
import { login, withServer } from './helper.mjs';

test('вхід видає cookie сесії з Secure і HttpOnly', () => withServer(async (b) => {
  const { r } = await login(b);
  assert.equal(r.status, 200);
  assert.match(r.headers.getSetCookie()[0], /HttpOnly; SameSite=Lax; Secure/);
}));
test('неправильний пароль = 401 без cookie', () => withServer(async (b) => {
  const r = await fetch(`${b}/api/auth/login`, { method: 'POST', body: JSON.stringify({ email: 'x', password: 'y' }) });
  assert.equal(r.status, 401); assert.equal(r.headers.getSetCookie().length, 0);
}));
