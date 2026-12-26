import { createHmac, timingSafeEqual } from 'node:crypto';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { query } from './db.js';
import { verifyPassword } from './password.js';

export const SESSION_COOKIE = 'tb_session';
export const SESSION_TTL = 60 * 60 * 24 * 7;

const secret = () => process.env.SESSION_SECRET || 'dev-only-session-secret';
const sign = (payload) => createHmac('sha256', secret()).update(payload).digest('hex');

export function createToken(userId) {
  const payload = `${userId}.${Math.floor(Date.now() / 1000) + SESSION_TTL}`;
  return `${payload}.${sign(payload)}`;
}

function userIdFromToken(token) {
  const [userId, expires, signature] = String(token ?? '').split('.');
  if (!signature) return null;
  const expected = Buffer.from(sign(`${userId}.${expires}`));
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  return Number(expires) > Date.now() / 1000 ? Number(userId) : null;
}

export async function authenticate(email, password) {
  const [user] = await query('SELECT id, email, name, password_hash FROM users WHERE email = $1', [email]);
  if (!user || !verifyPassword(password, user.password_hash)) return null;
  return { id: user.id, email: user.email, name: user.name };
}

export async function currentUser() {
  const store = await cookies();
  const userId = userIdFromToken(store.get(SESSION_COOKIE)?.value);
  if (!userId) return null;
  const [user] = await query('SELECT id, email, name FROM users WHERE id = $1', [userId]);
  return user ?? null;
}

/** Для сторінок: без сесії — redirect на /login. */
export async function requireUser() {
  const user = await currentUser();
  if (!user) redirect('/login');
  return user;
}
