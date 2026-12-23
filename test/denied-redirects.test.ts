import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContextUnit, RouteUnit, Unit } from '../src/core/units.ts';
import { ROLE_NOT_PROVIDED, roleGuardSource, routerFromCatalog, sessionOwnerOf } from '../src/profiles/pairs/nextjs__laravel-angular/routes.ts';
import { redirectTargetOf, runDeniedRedirects, type ProbeResult } from '../src/shell/denied-redirects.ts';

const O = 'http://127.0.0.1:5310';
const route = (id: string, r: string, roles: RouteUnit['roles'], extra: Partial<RouteUnit> = {}): RouteUnit => ({
  id: `route:${id}`, kind: 'route', routeId: id, route: r, primaryRole: 'admin', roles, states: [{ id: 'load', actions: [] }], contexts: [], owns: [], dependsOn: ['foundation'], ...extra,
});
const ctx = (name: string, owns: string[]): ContextUnit => ({ id: `context:${name}`, kind: 'context', name, mode: 'pragmatic', sources: [], owns, tables: [], tests: [], exchanges: [], dependsOn: [] });

test('адреса перенаправлення: однозначна, без query, із next=, і причини «не визначено»', () => {
  const t = (final: string, status = 200) => redirectTargetOf('/app/employee/1', O, { status, finalUrl: final });
  assert.deepEqual(t(`${O}/login`), { target: '/login' });
  assert.deepEqual(t(`${O}/login?next=%2Fapp%2Femployee%2F1`), { target: '/login', note: 'query ?next=%2Fapp%2Femployee%2F1 відкинуто: у ньому лише адреса запиту' });
  assert.match((t(`${O}/login?a=1`) as { reason: string }).reason, /query, що не зводиться/);
  assert.match((t(`${O}/app/employee/1`, 403) as { reason: string }).reason, /тому самому шляху.*403/);
  assert.match((t(`${O}/app/employee/1/forbidden`) as { reason: string }).reason, /залежить від конкретного маршруту/);
  assert.match((t('http://sso.example/login') as { reason: string }).reason, /інше джерело/);
  assert.match((t('not a url') as { reason: string }).reason, /не розбирається/);
});

async function runWith(results: Record<string, ProbeResult>, catalogUnits: Unit[] = []) {
  const dir = await mkdtemp(join(tmpdir(), 'rf-denied-t-'));
  await writeFile(join(dir, 'inventory.json'), JSON.stringify({ files: [{ path: 'app/app/employee/[id]/page.tsx', route: '/app/employee/[id]' }] }));
  await writeFile(join(dir, 'catalog.json'), JSON.stringify({ version: 2, units: [
    { id: 'foundation', kind: 'foundation', owns: [], dependsOn: [] },
    route('app-employee-1', '/app/employee/1', [{ role: 'admin', expect: 'render' }, { role: 'guest', expect: 'denied' }]),
    route('app-employee-2', '/app/employee/2', [{ role: 'admin', expect: 'render' }, { role: 'hr', expect: 'denied' }]),
    route('app-reports', '/app/reports', [{ role: 'admin', expect: 'render' }, { role: 'guest', expect: 'denied' }]),
    ...catalogUnits,
  ] }));
  return { dir, run: () => runDeniedRedirects({ runDir: dir, controlDir: dir, baseUrl: O, probe: async () => new Map(Object.entries(results)) }) };
}

test('denied-redirects: формат файла, код у details, приклад шаблону дає ключ першої одиниці', async () => {
  const { dir, run } = await runWith({
    'guest.app-employee-1': { probe: { status: 200, finalUrl: `${O}/login` } },
    'hr.app-employee-1': { probe: { status: 200, finalUrl: `${O}/login` } },
    'guest.app-reports': { probe: { status: 403, finalUrl: `${O}/app/reports` } },
  });
  const r = await run();
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'denied-redirects.json'), 'utf8')), { 'guest.app-employee-1': '/login', 'hr.app-employee-1': '/login' });
  const d = JSON.parse(await readFile(join(dir, 'denied-redirects.details.json'), 'utf8'));
  assert.equal(d.details['guest.app-employee-1'].status, 200);
  assert.match(d.undetermined['guest.app-reports'], /тому самому шляху/);
  assert.equal(r.cells, 3);
});

test('denied-redirects: еталон не дав жодного результату — помилка з причиною, файла немає', async () => {
  const { dir, run } = await runWith({ 'guest.app-employee-1': { error: 'знімання не вдалось: TIMEOUT' } });
  await assert.rejects(run(), /не дав жодного результату доступу: знімання не вдалось: TIMEOUT/);
  await assert.rejects(access(join(dir, 'denied-redirects.json')));
});

test('denied-redirects: без клітинок denied — помилка', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rf-denied-e-'));
  await writeFile(join(dir, 'inventory.json'), JSON.stringify({ files: [] }));
  await writeFile(join(dir, 'catalog.json'), JSON.stringify({ version: 2, units: [{ id: 'foundation', kind: 'foundation', owns: [], dependsOn: [] }, route('a', '/a', [{ role: 'admin', expect: 'render' }])] }));
  await assert.rejects(runDeniedRedirects({ runDir: dir, controlDir: dir, baseUrl: O, probe: async () => new Map() }), /немає клітинок expect: denied/);
});

const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

test('denied-redirects: підставний сервер, справжній браузер: guest → 302 /login, admin → 200', { skip: !existsSync(CHROME) }, async () => {
  const server: Server = createServer((req, res) => {
    const role = /role=(\w+)/.exec(req.headers.cookie ?? '')?.[1];
    if (req.url === '/api/auth/login' && req.method === 'POST') {
      let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { const { email } = JSON.parse(b) as { email: string }; res.setHeader('set-cookie', `role=${email.split('@')[0]}; HttpOnly`); res.end('{}'); });
      return;
    }
    if (req.url === '/login') { res.setHeader('content-type', 'text/html'); res.end('<h1>Вхід</h1>'); return; }
    if (req.url === '/app/employee/1') {
      if (role === 'admin') { res.setHeader('content-type', 'text/html'); res.end('<h1>Картка</h1>'); return; }
      res.statusCode = 302; res.setHeader('location', '/login'); res.end(); return;
    }
    res.statusCode = 404; res.end('x');
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    const port = (server.address() as { port: number }).port;
    const dir = await mkdtemp(join(tmpdir(), 'rf-denied-live-'));
    await mkdir(join(dir, 'control', 'private'), { recursive: true });
    await writeFile(join(dir, 'control', 'private', 'accounts.json'), JSON.stringify([
      { role: 'admin', kind: 'user', login: 'admin@fake.test', password: 'x' }, { role: 'guest', kind: 'user', login: 'guest@fake.test', password: 'x' },
    ]));
    await writeFile(join(dir, 'control', 'inventory.json'), JSON.stringify({ files: [] }));
    await writeFile(join(dir, 'control', 'catalog.json'), JSON.stringify({ version: 2, units: [{ id: 'foundation', kind: 'foundation', owns: [], dependsOn: [] }, route('app-employee-1', '/app/employee/1', [{ role: 'admin', expect: 'render' }, { role: 'guest', expect: 'denied' }, { role: 'nobody', expect: 'denied' }])] }));
    const r = await runDeniedRedirects({ runDir: dir, baseUrl: `http://127.0.0.1:${port}` });
    assert.deepEqual(r.redirects, { 'guest.app-employee-1': '/login' });
    assert.equal(r.details['guest.app-employee-1']!.status, 200);
    assert.match(r.undetermined['nobody.app-employee-1']!, /немає облікових даних ролі nobody/);
  } finally { await new Promise((ok) => server.close(ok)); }
});

test('джерело ролі: фабрика токена кидає зрозумілу помилку, guard лишається', () => {
  const g = roleGuardSource();
  assert.match(g, /providedIn: 'root'/);
  assert.match(g, new RegExp(`throw new Error\\("${ROLE_NOT_PROVIDED}"\\)`));
  assert.match(g, /export function roleGuard/);
});

test('джерело ролі: адресат за owns auth, за сторінкою входу, і «не визначено»', () => {
  const login = route('login', '/login', [{ role: 'guest', expect: 'render' }], { contexts: ['identity'] });
  assert.deepEqual(sessionOwnerOf([ctx('identity', ['api/app/Identity/**']), ctx('auth', ['api/app/Auth/**'])]), { unit: 'context:auth', reason: 'у owns є каталог auth' });
  assert.equal(sessionOwnerOf([ctx('identity', ['api/app/Identity/**']), login]).unit, 'context:identity');
  const both = sessionOwnerOf([ctx('identity', []), ctx('auth', ['api/app/Auth/**']), login]);
  assert.equal(both.unit, null);
  assert.match(both.reason, /кілька кандидатів: context:auth, context:identity/);
  assert.match(sessionOwnerOf([ctx('shop', ['api/app/Shop/**'])]).reason, /немає контексту з auth/);
});

test('джерело ролі: запит у foundation.md адресований власнику сесії або «не визначено»', () => {
  const page = route('p', '/p', [{ role: 'admin', expect: 'render' }], { entryRoute: '/p' });
  const a = routerFromCatalog([page], {}, [ctx('auth', ['api/app/Auth/**']), page]).requests;
  assert.match(a, /## Джерело ролі\n\nАдресат: context:auth/);
  assert.ok(a.includes(ROLE_NOT_PROVIDED));
  assert.match(routerFromCatalog([page], {}, [page]).requests, /Адресат: не визначено \(у каталозі немає/);
});
