import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { startTarget } from '../src/gates/target.ts';
import { freePort } from '../src/adapters/exec.ts';
import { loginState } from '../src/adapters/login.ts';
import { localReferenceUrl, validateManifest } from '../src/core/manifest.ts';
import type { GateCtx, StackComponent, TargetProfile } from '../src/gates/context.ts';
import type { DatabaseProvider } from '../src/ports/database.ts';

const ROLE_SERVER = join(import.meta.dirname, 'fixtures', 'role-server.mjs');
const STATIC_SERVER = join(import.meta.dirname, '..', 'src', 'profiles', 'static-server.mjs');

/** Профіль з двома компонентами за формою laravel-angular: api має маркер запуску, web = справжній static-server. */
function profileWith(apiScript: string): TargetProfile {
  const noop = { cmd: process.execPath, args: ['-e', '0'], timeoutMs: 5000 };
  const components: StackComponent[] = [
    { name: 'api', dir: 'api', build: noop, start: { cmd: process.execPath, args: ['-e', apiScript, '{port}'], readyPath: '/', readyTimeoutMs: 5000 } },
    { name: 'web', dir: 'web', build: noop, start: { cmd: process.execPath, args: [STATIC_SERVER, '{port}'], env: { API_URL: '{url:api}' }, readyPath: '/', readyTimeoutMs: 5000 } },
  ];
  return { name: 't', components, database: { engine: 'postgres', dumpPath: 'd', freshPerEvaluation: true, envForComponents: { host: 'H', port: 'P', database: 'D', user: 'U', password: 'W' } } } as unknown as TargetProfile;
}

async function setup(refUrl: string, apiFrom: GateCtx['apiFrom'], log: string[], apiScript: string): Promise<GateCtx> {
  const root = await mkdtemp(join(tmpdir(), 'rf-refapi-'));
  await mkdir(join(root, 'cand', 'api'), { recursive: true });
  await mkdir(join(root, 'cand', 'web', 'dist'), { recursive: true });
  await writeFile(join(root, 'cand', 'web', 'dist', 'index.html'), '<html>candidate-web</html>');
  const db: DatabaseProvider = { async provision() { log.push('provision'); return { env: {}, dispose: async () => { log.push('dispose'); } }; } };
  return { control: { dir: join(root, 'control'), manifest: { reference: { baseUrl: refUrl } }, holdoutViewports: [] } as never, candidateDir: join(root, 'cand'), sourceDirs: [],
    profile: profileWith(apiScript), controlHashBefore: '', scratchDir: root, databaseProvider: db, ...(apiFrom === undefined ? {} : { apiFrom }),
    state: { captures: new Map(), builtDir: join(root, 'cand') } };
}

async function fakeReference(): Promise<{ url: string; stop: () => void }> {
  const port = await freePort();
  const child = spawn(process.execPath, [ROLE_SERVER, String(port)], { stdio: 'ignore' });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) { try { if ((await fetch(url + '/', { signal: AbortSignal.timeout(500) })).ok) break; } catch { /* ще не піднявся */ } await new Promise((r) => setTimeout(r, 100)); }
  return { url, stop: () => { child.kill('SIGTERM'); } };
}

// Відповідь, за якою видно, що запит дійшов до кандидатового api, а не до еталона.
const CANDIDATE_API = `require('http').createServer((q,r)=>r.end('{"from":"candidate-api"}')).listen(Number(process.argv[1]),'127.0.0.1')`;

test('apiFrom=reference: web проксує /api на еталон, api не стартує, БД не провіжиниться', async () => {
  const ref = await fakeReference(); const log: string[] = [];
  const ctx = await setup(ref.url, 'reference', log, CANDIDATE_API);
  const t = await startTarget(ctx);
  try {
    const pub = await (await fetch(t.baseUrl + '/api/public')).text();
    assert.equal(pub, '{"v":1}');
    assert.equal(await (await fetch(t.baseUrl + '/')).text(), '<html>candidate-web</html>');
    assert.deepEqual(log, []);
    assert.equal(t.dbAdmin, undefined);
  } finally { await t.stop(); ref.stop(); }
});

test('apiFrom=reference: вхід через проксі web дає cookie еталона, яка працює через той самий хост', async () => {
  const ref = await fakeReference(); const log: string[] = [];
  const ctx = await setup(ref.url, 'reference', log, CANDIDATE_API);
  const t = await startTarget(ctx);
  try {
    const jar = await loginState(t.baseUrl, { role: 'admin', kind: 'user', login: 'admin@x.test', password: 'pw' });
    assert.deepEqual(jar, ['sid=sid-admin']);
    const me = await fetch(t.baseUrl + '/api/me', { headers: { cookie: jar.join('; ') } });
    assert.equal(await me.text(), '{"role":"admin"}');
  } finally { await t.stop(); ref.stop(); }
});

test('без apiFrom (кандидат): стартує api, БД провіжиниться, /api іде на кандидатів api', async () => {
  const log: string[] = [];
  const ctx = await setup('http://127.0.0.1:1', undefined, log, CANDIDATE_API);
  const t = await startTarget(ctx);
  try {
    assert.equal(await (await fetch(t.baseUrl + '/api/x')).text(), '{"from":"candidate-api"}');
    assert.deepEqual(log, ['provision']);
  } finally { await t.stop(); }
  assert.deepEqual(log, ['provision', 'dispose']);
});

test('apiFrom=reference з нелокальним еталоном: помилка до старту процесів і БД', async () => {
  const log: string[] = [];
  const ctx = await setup('http://example.com', 'reference', log, CANDIDATE_API);
  await assert.rejects(startTarget(ctx), /локальним/);
  assert.deepEqual(log, []);
});

test('manifest.reference.baseUrl: лише http/https; localReferenceUrl пропускає тільки петлю', () => {
  const base = { id: 'x', sources: [{ role: 'mono', path: '/a' }], target: { stack: 's', description: 'd', roles: ['front'] }, data: { kind: 'synthetic', note: '' }, budget: { maxAttempts: 1, maxMs: 1 }, visibleViewports: [1] };
  assert.equal(validateManifest({ ...base, reference: { baseUrl: 'ftp://127.0.0.1' } }).ok, false);
  const ok = validateManifest({ ...base, reference: { baseUrl: 'http://127.0.0.1:5310/' } });
  assert.ok(ok.ok);
  if (ok.ok) assert.equal(localReferenceUrl(ok.value), 'http://127.0.0.1:5310');
  const remote = validateManifest({ ...base, reference: { baseUrl: 'https://crm.example.com' } });
  assert.ok(remote.ok);
  if (remote.ok) assert.throws(() => localReferenceUrl(remote.value), /локальним/);
});
