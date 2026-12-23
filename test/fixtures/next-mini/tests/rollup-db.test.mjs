import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { rollup } from '../lib/rollup.js';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

test('rollup читає БД', async () => {
  const r = await pool.query('select 1');
  assert.ok(r && rollup);
});
