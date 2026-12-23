import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifySmoke, isChromeStartFailure, isInfraLoginFailure } from '../src/gates/smoke.ts';
import { buildGatesV2 } from '../src/gates/gates.ts';
import type { PageDiag } from '../src/adapters/browser.ts';
import type { GateCtx } from '../src/gates/context.ts';
import type { GateResult } from '../src/core/verdict.ts';

const REF = ['Працівники', 'Додати', 'Експорт', 'Фільтр', 'Пошук'];
const good: PageDiag = { status: 200, finalUrl: 'http://h/app/home', consoleErrors: [], badResponses: [], texts: [...REF, 'Іван'] };
const base = { route: '/app/home', refTexts: REF, minRecall: 0.6 };

const cases: { name: string; diag: PageDiag | undefined; extra?: object; match: RegExp | null; recall?: number }[] = [
  { name: 'чиста сторінка', diag: good, match: null, recall: 1 },
  { name: 'документ 500', diag: { ...good, status: 500 }, match: /документ повернув 500/ },
  { name: 'редирект на /login', diag: { ...good, status: 200, finalUrl: 'http://h/login' }, match: /перенаправило на \/login/ },
  { name: 'сама сторінка входу не редирект', diag: { ...good, finalUrl: 'http://h/login' }, extra: { route: '/login' }, match: null },
  { name: 'помилка консолі', diag: { ...good, consoleErrors: ['TypeError: x is undefined (http://h/main.js)'] }, match: /помилка консолі: TypeError/ },
  { name: 'favicon у консолі ігнорується', diag: { ...good, consoleErrors: ['Failed to load resource: 404 (http://h/favicon.ico)'] }, match: null },
  { name: '/api відповів 404', diag: { ...good, badResponses: [{ url: 'http://h/api/employees?x=1', status: 404 }] }, match: /404 \/api\/employees/ },
  { name: '/stats відповів 500', diag: { ...good, badResponses: [{ url: 'http://h/stats/key', status: 500 }] }, match: /500 \/stats\/key/ },
  { name: 'статика 404 не рахується', diag: { ...good, badResponses: [{ url: 'http://h/assets/a.png', status: 404 }] }, match: null },
  { name: 'заглушка', diag: { ...good, texts: [...good.texts, 'Сторінку ще не перенесено'] }, match: /заглушка/ },
  { name: 'Раздел недоступен', diag: { ...good, texts: [...good.texts, 'Раздел недоступен'] }, match: /не знайдено\/недоступно/ },
  { name: 'not-found, що є й в оригіналі, не провал', diag: good, extra: { refTexts: [...REF, 'Page not found'] }, match: null },
  { name: 'покриття нижче порога', diag: { ...good, texts: ['Працівники', 'Додати'] }, match: /покриття 0\.40 нижче порога 0\.6.*«Експорт», «Фільтр», «Пошук»/, recall: 0.4 },
  { name: 'кандидат не знявся', diag: undefined, extra: { captureError: 'TIMEOUT goto' }, match: /не знялась: TIMEOUT goto/ },
];
for (const c of cases) {
  test(`classifySmoke: ${c.name}`, () => {
    const r = classifySmoke({ ...base, diag: c.diag, ...c.extra });
    if (c.match === null) assert.deepEqual(r.failures, []);
    else assert.ok(r.failures.some((f) => c.match!.test(f)), r.failures.join(' | '));
    if (c.recall !== undefined) assert.equal(r.recall, c.recall);
  });
}

test('isChromeStartFailure', () => {
  assert.equal(isChromeStartFailure('browserType.launch: Failed to launch'), true);
  assert.equal(isChromeStartFailure('TIMEOUT screenshot 60000 мс'), false);
});

async function setup(cand: PageDiag, ref: PageDiag | null, textRecallMin?: number): Promise<GateCtx> {
  const root = await mkdtemp(join(tmpdir(), 'rf-gv-'));
  const f = 'page__load__1440';
  const capDir = join(root, 'cap-visible'); const refDir = join(root, 'cap-ref-visible');
  await mkdir(capDir, { recursive: true }); await mkdir(refDir, { recursive: true });
  await writeFile(join(capDir, f + '.diag.json'), JSON.stringify(cand));
  if (ref !== null) await writeFile(join(refDir, f + '.diag.json'), JSON.stringify(ref));
  return {
    control: { dir: root, manifest: { visibleViewports: [1440], reference: { baseUrl: 'http://localhost:5310' } }, thresholds: textRecallMin === undefined ? {} : { textRecallMin },
      catalog: { version: 1, slices: [{ id: 'page', route: '/app/home', states: [{ id: 'load', actions: [] }] }] } } as never,
    candidateDir: root, sourceDirs: [], profile: {} as never, controlHashBefore: '', scratchDir: root, v4: true, liveReference: true,
    state: { captures: new Map([['visible', capDir]]) },
  } as GateCtx;
}
const gv = buildGatesV2().find((g) => g.id === 'GV')!;

test('GV: чиста сторінка = PASS і text_recall у фіксованому форматі', async () => {
  const r = (await gv.run(await setup(good, good), 'sha')) as GateResult;
  assert.equal(r.status, 'PASS');
  assert.equal(r.evidence[0], 'text_recall=1.00');
});

test('GV: поріг береться з thresholds.textRecallMin', async () => {
  const cand = { ...good, texts: ['Працівники', 'Додати', 'Експорт'] };
  assert.equal(((await gv.run(await setup(cand, good), 'sha')) as GateResult).status, 'FAIL');
  const r = (await gv.run(await setup(cand, good, 0.5), 'sha')) as GateResult;
  assert.equal(r.status, 'PASS');
  assert.equal(r.evidence[0], 'text_recall=0.50');
});

test('GV: провал каже, що виправити', async () => {
  const r = (await gv.run(await setup({ ...good, badResponses: [{ url: 'http://h/api/x', status: 500 }] }, good), 'sha')) as GateResult;
  assert.equal(r.status, 'FAIL');
  assert.match(r.evidence.join('\n'), /500 \/api\/x/);
});

test('GV: оригінал недоступний = ERROR infra, не FAIL кандидата', async () => {
  const ctx = await setup(good, good);
  ctx.state.captures.set('live-ref-error:visible', 'еталон на http://localhost:5310 не відповідає: ECONNREFUSED');
  const r = (await gv.run(ctx, 'sha')) as GateResult & { cause?: string };
  assert.equal(r.status, 'ERROR'); assert.equal(r.cause, 'infra');
  assert.match(r.evidence[0]!, /еталон на http:\/\/localhost:5310 не відповідає/);
});

test('GV: без v4 = ERROR', async () => {
  const ctx = { ...(await setup(good, good)), v4: false } as GateCtx;
  assert.equal(((await gv.run(ctx, 'sha')) as GateResult).status, 'ERROR');
});

test('isInfraLoginFailure: 5xx і мережа = infra, 401/403/404 = контракт', () => {
  for (const [m, want] of [['вхід superadmin: HTTP 502, cookie 0', true], ['вхід a: HTTP 500, cookie 0', true], ['fetch failed', true], ['вхід a: HTTP 404, cookie 0', false], ['вхід a: HTTP 401, cookie 0', false], ['вхід a: HTTP 403, cookie 0', false]] as const) assert.equal(isInfraLoginFailure(m), want, m);
});

async function withLogin(status: number) {
  const { createServer } = await import('node:http');
  const srv = createServer((_q, r) => { r.statusCode = status; r.end('x'); });
  await new Promise<void>((res) => srv.listen(0, res));
  const port = (srv.address() as { port: number }).port;
  const ctx = await setup(good, good);
  await mkdir(join(ctx.control.dir, 'private'), { recursive: true });
  await writeFile(join(ctx.control.dir, 'private', 'accounts.json'), JSON.stringify([{ role: 'superadmin', kind: 'user', login: 'a', password: 'b' }]));
  (ctx.control.catalog as unknown as { slices: { id: string }[] }).slices[0]!.id = 'superadmin.page';
  ctx.state.captures.clear();
  (ctx.state as { target?: unknown }).target = { baseUrl: `http://127.0.0.1:${port}`, stop: async () => undefined };
  return { ctx, close: () => srv.close() };
}

test('GV: вхід 502 = ERROR infra, 404 = FAIL', async (t) => {
  for (const [status, want] of [[502, 'ERROR'], [404, 'FAIL']] as const) {
    const { ctx, close } = await withLogin(status);
    t.after(close);
    const r = (await gv.run(ctx, 'sha')) as GateResult & { cause?: string };
    assert.equal(r.status, want, r.evidence.join(' | '));
    if (want === 'ERROR') assert.equal(r.cause, 'infra');
  }
});
