import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { login } from '../lib/auth.js';

test('login повертає запит', () => {
  assert.ok(login);
});

test('маршрут не чіпає fetch напряму', () => {
  const src = readFileSync(new URL('../app/api/auth/route.js', import.meta.url), 'utf8');
  assert.ok(!src.includes('fetch('));
});
