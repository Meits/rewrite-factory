import { query } from './db.js';

const COLUMNS = 'id, title, description, status, priority, due_date, created_at';
const MAX_ID = 2147483647;

export const parseId = (value) => (/^[1-9]\d*$/.test(value) && Number(value) <= MAX_ID ? Number(value) : null);

export const listTasks = () => query(`SELECT ${COLUMNS} FROM tasks ORDER BY id`);

export async function findTask(id) {
  const [task] = await query(`SELECT ${COLUMNS} FROM tasks WHERE id = $1`, [id]);
  return task ?? null;
}

export async function createTask({ title, description, status, priority, due_date }) {
  const [task] = await query(
    `INSERT INTO tasks (title, description, status, priority, due_date)
     VALUES ($1, $2, $3, $4, $5) RETURNING ${COLUMNS}`,
    [title, description, status, priority, due_date],
  );
  return task;
}

/** data — лише поля, що пройшли validateTask, тому імена колонок безпечні. */
export async function updateTask(id, data) {
  const fields = Object.keys(data);
  if (!fields.length) return findTask(id);
  const assignments = fields.map((field, i) => `${field} = $${i + 2}`).join(', ');
  const [task] = await query(
    `UPDATE tasks SET ${assignments} WHERE id = $1 RETURNING ${COLUMNS}`,
    [id, ...fields.map((field) => data[field])],
  );
  return task ?? null;
}
