import { getPool } from '../lib/db.js';
import { hashPassword } from '../lib/password.js';

// [title, description, status, priority, due_date, created_at]
const TASKS = [
  ['Підготувати план спринту', 'Зібрати список робіт на два тижні та оцінити обсяг.', 'done', 'high', '2026-01-09', '2026-01-02T09:00:00Z'],
  ['Описати структуру бази даних', 'Таблиці, звʼязки та обмеження.', 'done', 'normal', '2026-01-12', '2026-01-03T09:00:00Z'],
  ['Зверстати сторінку входу', 'Форма з полями пошти й пароля.', 'done', 'normal', null, '2026-01-04T09:00:00Z'],
  ['Додати перевірку форм', 'Помилки показуються під полями без перезавантаження.', 'open', 'high', '2026-01-19', '2026-01-05T09:00:00Z'],
  ['Написати тести API', 'Вхід, список задач, створення та редагування.', 'open', 'high', '2026-01-21', '2026-01-06T09:00:00Z'],
  ['Оновити інструкцію запуску', 'Кроки від порожньої бази до працюючого застосунку.', 'open', 'low', '2026-01-23', '2026-01-07T09:00:00Z'],
  ['Перевірити відображення на телефоні', '', 'open', 'normal', null, '2026-01-08T09:00:00Z'],
  ['Прибрати зайві стилі', 'Лишити тільки те, що використовується.', 'done', 'low', '2026-01-26', '2026-01-09T09:00:00Z'],
  ['Провести огляд коду', 'Пройти зміни перед випуском.', 'open', 'normal', '2026-01-30', '2026-01-10T09:00:00Z'],
];

const pool = getPool();
const client = await pool.connect();
try {
  await client.query('BEGIN');
  await client.query('TRUNCATE tasks, users RESTART IDENTITY');
  await client.query('INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3)', [
    'admin@example.test',
    'Admin',
    hashPassword('secret'),
  ]);
  for (const task of TASKS) {
    await client.query(
      'INSERT INTO tasks (title, description, status, priority, due_date, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      task,
    );
  }
  await client.query('COMMIT');
  console.log(`seed: 1 user, ${TASKS.length} tasks`);
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  client.release();
  await pool.end();
}
