import { query } from './db.js';
export const login = (r) => query('SELECT id FROM api_tokens WHERE v = $1');
