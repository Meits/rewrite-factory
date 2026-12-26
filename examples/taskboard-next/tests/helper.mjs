// Тести йдуть проти вже запущеного сервера (npm start) і засіяної бази.
export const BASE_URL = process.env.BASE_URL || `http://localhost:${process.env.PORT || 5410}`;

export async function call(path, { method = 'GET', body, cookie } = {}) {
  const response = await fetch(BASE_URL + path, {
    method,
    redirect: 'manual',
    headers: {
      ...(body && { 'content-type': 'application/json' }),
      ...(cookie && { cookie }),
    },
    body: body && JSON.stringify(body),
  });
  const json = response.headers.get('content-type')?.includes('application/json') ? await response.json() : null;
  return { status: response.status, headers: response.headers, json };
}

export async function login(password = 'secret') {
  const response = await call('/api/auth/login', { method: 'POST', body: { email: 'admin@example.test', password } });
  return { ...response, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}
