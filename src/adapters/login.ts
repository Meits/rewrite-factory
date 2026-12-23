export interface Account {
  readonly role: string;
  readonly kind: 'user' | 'employee';
  readonly login?: string;
  readonly password?: string;
  readonly path?: string;
  readonly loginPath?: string;
}

const LOGIN_MS = 120_000;
const cookieJar = (res: Response): string[] => res.headers.getSetCookie().map((c) => c.split(';')[0]!);

/** Вхід за контрактом оригінального застосунку: форма (POST JSON) або посилання-ключ (GET); результат = cookie сесії. */
export async function loginState(baseUrl: string, a: Account): Promise<string[]> {
  const res = a.kind === 'user'
    ? await fetch(baseUrl + (a.loginPath ?? '/api/auth/login'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: a.login, password: a.password }), signal: AbortSignal.timeout(LOGIN_MS) })
    : await fetch(baseUrl + a.path!, { redirect: 'manual', signal: AbortSignal.timeout(LOGIN_MS) });
  const jar = cookieJar(res);
  if (jar.length === 0 || (a.kind === 'user' && !res.ok)) throw new Error(`вхід ${a.role}: HTTP ${res.status}, cookie ${jar.length}`);
  return jar;
}

export function storageState(baseUrl: string, jar: readonly string[]): string {
  const host = new URL(baseUrl).hostname;
  return JSON.stringify({ origins: [], cookies: jar.map((c) => { const i = c.indexOf('='); return { name: c.slice(0, i), value: c.slice(i + 1), domain: host, path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }; }) });
}
