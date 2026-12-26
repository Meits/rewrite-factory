import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { getPool, query } from '../lib/db.js';
import { call, login } from './helper.mjs';

let cookie;
const created = [];

before(async () => {
  ({ cookie } = await login());
});

// Видалення немає в API, тож тестові записи прибираються напряму з бази.
after(async () => {
  await query('DELETE FROM tasks WHERE id = ANY($1::int[])', [created]);
  await getPool().end();
});

const create = async (body) => {
  const res = await call('/api/tasks', { method: 'POST', body, cookie });
  if (res.status === 201) created.push(res.json.task.id);
  return res;
};

test('список задач містить засіяні дані', async () => {
  const res = await call('/api/tasks', { cookie });
  assert.equal(res.status, 200);
  assert.ok(res.json.tasks.length >= 9);
  assert.equal(res.json.tasks[0].due_date, '2026-01-09');
});

test('створення без назви або з хибною датою — 422 з errors', async () => {
  const res = await create({ title: '   ', due_date: '2026-02-30' });
  assert.equal(res.status, 422);
  assert.ok(res.json.errors.title);
  assert.ok(res.json.errors.due_date);
});

test('створення, перегляд, PATCH статусу', async () => {
  const res = await create({ title: 'Тестова задача', priority: 'high' });
  assert.equal(res.status, 201);
  const { id } = res.json.task;
  assert.equal(res.json.task.status, 'open');

  const patched = await call(`/api/tasks/${id}`, { method: 'PATCH', body: { status: 'done' }, cookie });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.task.status, 'done');
  assert.equal(patched.json.task.priority, 'high');

  const read = await call(`/api/tasks/${id}`, { cookie });
  assert.equal(read.json.task.title, 'Тестова задача');
});

test('PATCH з невідомим статусом — 422, неіснуючий id — 404', async () => {
  assert.equal((await call('/api/tasks/1', { method: 'PATCH', body: { status: 'x' }, cookie })).status, 422);
  assert.equal((await call('/api/tasks/999999', { cookie })).status, 404);
  assert.equal((await call('/api/tasks/abc', { cookie })).status, 404);
});
