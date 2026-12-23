// Запускний «оригінал» без залежностей: 2 сторінки, GET/POST API, cookie сесії як у продакшні (HttpOnly; SameSite=Lax; Secure).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { addEmployee, listEmployees } from './lib/store.mjs';

export const COOKIE_ATTRS = 'Path=/; HttpOnly; SameSite=Lax; Secure';
const USER = { login: 'admin@example.test', password: 'secret' };
const sessions = new Set();
const page = (n) => readFile(new URL(`./pages/${n}.html`, import.meta.url), 'utf8');
const sidOf = (req) => /(?:^|; )sid=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
const json = (res, code, body, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
const body = (req) => new Promise((ok) => { let s = ''; req.on('data', (c) => { s += c; }); req.on('end', () => ok(s === '' ? {} : JSON.parse(s))); });

export function createOriginal() {
  return createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    const authed = sessions.has(sidOf(req));
    if (req.method === 'POST' && path === '/api/auth/login') {
      const b = await body(req);
      if (b.email !== USER.login || b.password !== USER.password) return json(res, 401, { error: 'bad credentials' });
      const sid = randomBytes(12).toString('hex'); sessions.add(sid);
      return json(res, 200, { ok: true }, { 'set-cookie': `sid=${sid}; ${COOKIE_ATTRS}` });
    }
    if (path === '/api/me') return authed ? json(res, 200, { login: USER.login }) : json(res, 401, { error: 'unauthorized' });
    if (path === '/api/employees' && req.method === 'GET') return authed ? json(res, 200, await listEmployees()) : json(res, 401, { error: 'unauthorized' });
    if (path === '/api/employees' && req.method === 'POST') {
      if (!authed) return json(res, 401, { error: 'unauthorized' });
      const b = await body(req);
      return json(res, 201, await addEmployee(String(b.name), String(b.dept)));
    }
    if (path === '/login') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(await page('login')); }
    if (path === '/') {
      if (!authed) { res.writeHead(302, { location: '/login' }); return res.end(); }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(await page('home'));
    }
    json(res, 404, { error: 'not found' });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) createOriginal().listen(Number(process.env.PORT ?? 0), '127.0.0.1', function () { console.log(`listening ${this.address().port}`); });
