import { query } from './db.js';
export const loadEmployee = () => query('SELECT * FROM employees');
