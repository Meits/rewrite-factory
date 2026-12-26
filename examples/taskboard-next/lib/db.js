import pg from 'pg';

// DATE лишається рядком YYYY-MM-DD: без залежності від часового поясу.
pg.types.setTypeParser(1082, (value) => value);

let pool;

export function getPool() {
  if (!pool) {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL не задано');
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  }
  return pool;
}

export async function query(sql, params = []) {
  const result = await getPool().query(sql, params);
  return result.rows;
}
