import { NextResponse } from 'next/server';
import { invalid, readBody } from '@/lib/api.js';
import { authenticate, createToken, SESSION_COOKIE, SESSION_TTL } from '@/lib/auth.js';

export async function POST(request) {
  const { email, password } = await readBody(request);
  const errors = {};
  if (typeof email !== 'string' || !email) errors.email = 'Вкажіть пошту';
  if (typeof password !== 'string' || !password) errors.password = 'Вкажіть пароль';
  if (Object.keys(errors).length) return invalid(errors);

  const user = await authenticate(email, password);
  if (!user) return Response.json({ error: 'Невірна пошта або пароль' }, { status: 401 });

  const response = NextResponse.json({ user });
  response.cookies.set(SESSION_COOKIE, createToken(user.id), {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_TTL,
  });
  return response;
}
