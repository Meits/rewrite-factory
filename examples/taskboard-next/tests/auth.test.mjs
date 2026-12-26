import test from 'node:test';
import assert from 'node:assert/strict';
import { call, login } from './helper.mjs';

test('вхід з вірним паролем видає httpOnly cookie, /api/me повертає користувача', async () => {
  const res = await login();
  assert.equal(res.status, 200);
  assert.match(res.headers.get('set-cookie'), /tb_session=.+HttpOnly/i);
  const me = await call('/api/me', { cookie: res.cookie });
  assert.equal(me.json.user.email, 'admin@example.test');
});

test('невірний пароль — 401', async () => {
  const res = await login('wrong');
  assert.equal(res.status, 401);
  assert.equal(res.cookie, undefined);
});

test('без сесії або з підробленою cookie API відповідає 401', async () => {
  assert.equal((await call('/api/tasks')).status, 401);
  assert.equal((await call('/api/tasks', { cookie: 'tb_session=1.9999999999.abc' })).status, 401);
});

test('сторінка /app без сесії перенаправляє на /login', async () => {
  const res = await call('/app');
  assert.equal(res.status, 307);
  assert.equal(res.headers.get('location'), '/login');
});
