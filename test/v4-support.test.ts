import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contextEndpoints, existingOwns, parseRouteList, referenceDown, referenceStartCommand } from '../src/shell/v4-support.ts';
import { parseArgs, runDrive2 } from '../src/shell/drive2-cli.ts';

test('parseRouteList: METHOD uri, HEAD відкинуто, дублі злито, порядок стабільний', () => {
  const json = JSON.stringify([{ method: 'GET|HEAD', uri: 'api/b' }, { method: 'POST', uri: 'api/a' }, { method: 'GET|HEAD', uri: 'api/b' }, { uri: 'x' }]);
  assert.deepEqual(parseRouteList(json), ['GET api/b', 'POST api/a']);
  assert.throws(() => parseRouteList('{}'), /масив/);
});

test('contextEndpoints: збій команди = порожній список і причина, не виняток', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rf-api-'));
  assert.deepEqual(await contextEndpoints(join(dir, 'нема')), { endpoints: [], error: `немає ${join(dir, 'нема')}` });
  const bad = await contextEndpoints(dir, async () => { throw new Error('Could not open input file: artisan\nstack'); });
  assert.deepEqual(bad, { endpoints: [], error: 'route:list не виконано: Could not open input file: artisan' });
  assert.deepEqual(await contextEndpoints(dir, async () => '[{"method":"GET|HEAD","uri":"api/v1/x"}]'), { endpoints: ['GET api/v1/x'] });
});

test('existingOwns: для глобів перевіряється тека, для файла сам файл', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rf-ws-'));
  await mkdir(join(dir, 'web/src/app/pages/p'), { recursive: true });
  await mkdir(join(dir, 'api/routes/pages'), { recursive: true });
  await writeFile(join(dir, 'api/routes/pages/p.php'), '<?php');
  const owns = ['web/src/app/pages/p/**', 'web/src/app/routes/p/**', 'api/app/Pages/P/**', 'api/routes/pages/p.php', 'api/routes/pages/q.php'];
  assert.deepEqual(existingOwns(dir, owns), ['web/src/app/pages/p/**', 'api/routes/pages/p.php']);
});

test("referenceDown: відповідь будь-яким статусом = живий; відмова з'єднання = причина", async () => {
  const srv = createServer((_, res) => { res.statusCode = 302; res.setHeader('location', '/login'); res.end(); });
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  const port = (srv.address() as { port: number }).port;
  try {
    assert.equal(await referenceDown(`http://127.0.0.1:${port}/`), null);
  } finally { srv.close(); }
  assert.match((await referenceDown(`http://127.0.0.1:${port}/`, fetch, 500)) ?? '', /не відповідає/);
});

test('referenceStartCommand: закріплена копія й порт із baseUrl', () => {
  assert.equal(referenceStartCommand('/r', 'http://localhost:5310', '/x/sample-app'), 'cd /r/reference-src/sample-app && PORT=5310 NODE_ENV=production npm start');
});

test('drive2: прапорці --v4 і --deadline розпізнаються', () => {
  const a = parseArgs(['m.json', '--v4', '--deadline', '2026-12-22T21:00:00+02:00', '--agents', '8', '--evals', '3']);
  assert.equal(a.flags.get('--v4'), true);
  assert.equal(a.flags.get('--deadline'), '2026-12-22T21:00:00+02:00');
  assert.equal(a.flags.get('--agents'), '8'); assert.equal(a.flags.get('--evals'), '3');
});

const runWith = async (flags: string[], down: string | null) => {
  const dir = await mkdtemp(join(tmpdir(), 'rf-cli-'));
  const m = { id: 'r', sources: [{ role: 'mono', path: '/x/sample-app' }], target: { description: 'd', stack: 's', roles: ['a'] }, reference: { baseUrl: 'http://localhost:5310' }, data: { kind: 'synthetic', note: '' }, budget: { maxAttempts: 1, maxMs: 1 }, visibleViewports: [1440] };
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(m));
  const logs: string[] = []; const orig = console.log; console.log = (...x: unknown[]) => { logs.push(x.join(' ')); };
  try { return { code: await runDrive2(parseArgs([join(dir, 'manifest.json'), ...flags]), { referenceDown: async () => down }), out: logs.join('\n'), dir }; } finally { console.log = orig; }
};

test('v4 без відповіді оригіналу: код 2 і команда запуску, Control не читається', async () => {
  const r = await runWith(['--v4', '--profile', 'laravel13-angular19'], 'оригінал http://localhost:5310 не відповідає за 10 с: x');
  assert.equal(r.code, 2);
  assert.match(r.out, /v4 не стартує: оригінал/);
  assert.match(r.out, new RegExp(`cd ${r.dir}/reference-src/sample-app && PORT=5310 NODE_ENV=production npm start`));
});

test('--deadline: некоректний час і використання без --v4 відхиляються з кодом 1', async () => {
  assert.equal((await runWith(['--v4', '--deadline', 'завтра', '--profile', 'laravel13-angular19'], null)).code, 1);
  const r = await runWith(['--deadline', '2026-12-22T21:00:00Z', '--profile', 'laravel13-angular19'], null);
  assert.equal(r.code, 1); assert.match(r.out, /лише з --v4/);
});
