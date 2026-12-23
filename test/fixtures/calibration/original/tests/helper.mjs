import { createOriginal } from '../server.mjs';

export async function withServer(fn) {
  const s = createOriginal();
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  try { return await fn(`http://127.0.0.1:${s.address().port}`); } finally { s.close(); }
}
export const login = async (base) => {
  const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'admin@example.test', password: 'secret' }) });
  return { r, cookie: r.headers.getSetCookie()[0]?.split(';')[0] ?? '' };
};
