import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGates } from '../src/gates/gates.ts';
import { startStack } from '../src/adapters/stack-runner.ts';
import { startTarget } from '../src/gates/target.ts';
import type { GateCtx, StackComponent, TargetProfile, DatabaseSpec } from '../src/gates/context.ts';
import type { DatabaseProvider } from '../src/ports/database.ts';
import type { GateResult } from '../src/core/verdict.ts';

const g2 = buildGates().find((g) => g.id === 'G2')!;
const node = (code: string) => ({ cmd: process.execPath, args: ['-e', code], timeoutMs: 20000 });
const SERVER = `const p=Number(process.argv[1]);require('http').createServer((q,r)=>{r.end(JSON.stringify({db:process.env.DB_HOST||null,api:process.env.API_URL||null}))}).listen(p,'127.0.0.1')`;
const buildInto = (dir: string, file = 'out.txt') => node(`require('fs').mkdirSync('${dir}',{recursive:true});require('fs').writeFileSync('${dir}/${file}','x')`);
const start = (extra: Record<string, string> = {}, args: string[] = ['-e', SERVER, '{port}']) =>
  ({ cmd: process.execPath, args, env: extra, readyPath: '/', readyTimeoutMs: 5000 });

const comps = (over: { apiBuild?: StackComponent['build']; webOut?: string; apiStart?: StackComponent['start'] } = {}): StackComponent[] => [
  { name: 'api', dir: 'api', build: over.apiBuild ?? buildInto('out'), outputDir: 'out', start: over.apiStart ?? start({ DB_X: '{db:DB_HOST}' }) },
  { name: 'web', dir: 'web', build: buildInto(over.webOut ?? 'out'), outputDir: 'out', start: start({ API_URL: '{url:api}' }) },
];
const spec: DatabaseSpec = { engine: 'postgres', dumpPath: 'dump/test.dump', freshPerEvaluation: true, envForComponents: { host: 'DB_HOST', port: 'DB_PORT', database: 'DB_DATABASE', user: 'DB_USERNAME', password: 'DB_PASSWORD' } };

async function ctxFor(profile: Partial<TargetProfile>, provider?: DatabaseProvider): Promise<GateCtx> {
  const root = await mkdtemp(join(tmpdir(), 'rf-stack-'));
  const cand = join(root, 'cand'); const scratch = join(root, 'scratch');
  for (const d of ['api', 'web']) await mkdir(join(cand, d), { recursive: true });
  await mkdir(scratch, { recursive: true });
  await writeFile(join(cand, 'api', 'a.txt'), 'a');
  return { control: { dir: join(root, 'control') } as never, candidateDir: cand, sourceDirs: [], controlHashBefore: '', scratchDir: scratch,
    profile: { name: 't', provenance: { requiredGlobs: [], forbiddenGlobs: [], maxBase64Run: 400, maxLineOverlap: 0.8 }, protectedGlobs: [], structureRules: [], ...profile } as TargetProfile,
    state: { captures: new Map() }, ...(provider ? { databaseProvider: provider } : {}) };
}
const fakeDb = (log: string[], failProvision = false): DatabaseProvider => ({
  async provision(s) {
    if (failProvision) throw new Error('provision впав');
    log.push('provision ' + s.dumpPath);
    return { env: { DB_HOST: '10.0.0.7' }, dispose: async () => { log.push('dispose'); } };
  },
});
const runG2 = async (ctx: GateCtx) => (await g2.run(ctx, 'sha')) as GateResult;

test('G2 multi: усі компоненти збираються → PASS, builtDir і список компонентів у state', async () => {
  const ctx = await ctxFor({ components: comps() });
  const r = await runG2(ctx);
  assert.equal(r.status, 'PASS', r.evidence.join('; '));
  assert.deepEqual(ctx.state.builtComponents, ['api', 'web']);
  assert.equal(ctx.state.builtDir, join(ctx.scratchDir, 'build'));
});

test('G2 multi: збірка одного падає → FAIL з назвою компонента', async () => {
  const r = await runG2(await ctxFor({ components: comps({ apiBuild: node("console.error('boom');process.exit(3)") }) }));
  assert.equal(r.status, 'FAIL');
  assert.match(r.evidence[0]!, /^api: build: код 3/); assert.match(r.evidence[1]!, /boom/);
});

test('G2 multi: порожній outputDir → FAIL з назвою компонента', async () => {
  const empty = comps(); empty[1] = { ...empty[1]!, build: node("require('fs').mkdirSync('out',{recursive:true})") };
  const r = await runG2(await ctxFor({ components: empty }));
  assert.equal(r.status, 'FAIL'); assert.match(r.evidence[0]!, /^web: збірка не створила вихідних файлів/);
});

test('G2 multi: install виконується до build і його провал називає крок', async () => {
  const c = comps(); c[0] = { ...c[0]!, install: node('process.exit(1)') };
  const r = await runG2(await ctxFor({ components: c }));
  assert.equal(r.status, 'FAIL'); assert.match(r.evidence[0]!, /^api: install: код 1/);
});

test('G2: одно-компонентний профіль працює як раніше', async () => {
  const ctx = await ctxFor({ buildCommand: [process.execPath, '-e', "require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/a','1')"], buildOutputDir: 'dist' });
  const r = await runG2(ctx);
  assert.equal(r.status, 'PASS'); assert.match(r.evidence[0]!, /файлів у dist: 1/); assert.equal(ctx.state.builtComponents, undefined);
  const bad = await runG2(await ctxFor({ buildCommand: [process.execPath, '-e', 'process.exit(1)'], buildOutputDir: 'dist' }));
  assert.equal(bad.status, 'FAIL'); assert.match(bad.evidence[0]!, /^збірка: код 1/);
  assert.equal((await runG2(await ctxFor({}))).status, 'FAIL');
});

test('startTarget multi: БД → api → web, плейсхолдери, відповідь, dispose після stop', async () => {
  const log: string[] = [];
  const ctx = await ctxFor({ components: comps(), database: spec }, fakeDb(log));
  await runG2(ctx);
  const t = await startTarget(ctx);
  const body = await (await fetch(t.baseUrl + '/')).json() as { db: string; api: string };
  assert.match(body.api, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.notEqual(body.api, t.baseUrl);
  assert.ok(log[0]!.endsWith('dump/test.dump') && log[0]!.startsWith('provision /'), log[0]);
  await t.stop();
  assert.deepEqual(log.slice(1), ['dispose']);
  await assert.rejects(fetch(t.baseUrl + '/', { signal: AbortSignal.timeout(1000) }));
});

test('startTarget multi: процес завершується до готовності → помилка, БД прибрана', async () => {
  const log: string[] = [];
  const c = comps(); c[1] = { ...c[1]!, start: start({}, ['-e', "console.error('нема порту');process.exit(5)"]) };
  const ctx = await ctxFor({ components: c, database: spec }, fakeDb(log));
  await runG2(ctx);
  await assert.rejects(startTarget(ctx), /web: процес завершився до готовності: .*нема порту/);
  assert.deepEqual(log.slice(1), ['dispose']);
});

test('startTarget multi: не готовий за таймаут → помилка і dispose', async () => {
  const log: string[] = [];
  const c = comps(); c[0] = { ...c[0]!, start: { ...start({}, ['-e', 'setInterval(()=>{},1000)']), readyTimeoutMs: 600 } };
  const ctx = await ctxFor({ components: c, database: spec }, fakeDb(log));
  await runG2(ctx);
  const t0 = Date.now();
  await assert.rejects(startTarget(ctx), /api: не готовий за 600 мс/);
  assert.ok(Date.now() - t0 < 8000);
  assert.deepEqual(log.slice(1), ['dispose']);
});

test('startTarget multi: збій provision не лишає нічого; без провайдера — явна помилка', async () => {
  const log: string[] = [];
  const ctx = await ctxFor({ components: comps(), database: spec }, fakeDb(log, true));
  await runG2(ctx);
  await assert.rejects(startTarget(ctx), /provision впав/);
  const noProv = await ctxFor({ components: comps(), database: spec });
  await runG2(noProv);
  await assert.rejects(startTarget(noProv), /провайдера бази немає/);
});

test('stack-runner: stop прибирає всю групу процесів, включно з нащадком', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rf-grp-'));
  await mkdir(join(root, 'c'));
  const code = `const {spawn}=require('child_process');const k=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('fs').writeFileSync('child.pid',String(k.pid));` + SERVER;
  const s = await startStack(root, [{ name: 'c', dir: 'c', build: node('0'), start: start({}, ['-e', code, '{port}']) }]);
  const pid = Number((await import('node:fs')).readFileSync(join(root, 'c', 'child.pid'), 'utf8'));
  process.kill(pid, 0);
  await s.stop();
  await new Promise((r) => setTimeout(r, 300));
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

test('stack-runner: stop не висне і прибирає нащадка, що пішов в іншу групу процесів', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rf-grp2-'));
  await mkdir(join(root, 'c'));
  const code = `const {spawn}=require('child_process');const k=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:['ignore','inherit','inherit']});require('fs').writeFileSync('child.pid',String(k.pid));` + SERVER;
  const s = await startStack(root, [{ name: 'c', dir: 'c', build: node('0'), start: start({}, ['-e', code, '{port}']) }]);
  const pid = Number((await import('node:fs')).readFileSync(join(root, 'c', 'child.pid'), 'utf8'));
  try {
    const verdict = await Promise.race([s.stop().then(() => 'stopped'), new Promise((r) => setTimeout(() => r('hang'), 10_000))]);
    assert.equal(verdict, 'stopped');
    await new Promise((r) => setTimeout(r, 300));
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
  } finally { try { process.kill(pid, 'SIGKILL'); } catch { /* вже немає */ } }
});

test('залежності: другий збір з тим самим lock бере кеш і не викликає install, інший lock ставить заново', async () => {
  const { buildComponents } = await import('../src/adapters/stack-runner.ts');
  const base = await mkdtemp(join(tmpdir(), 'rf-deps-'));
  const cache = join(base, 'cache'); const log = join(base, 'installs.log');
  const comp = (): StackComponent => ({
    name: 'api', dir: 'api', deps: { lockFile: 'app.lock', dir: 'vendor' }, outputDir: 'out',
    install: node(`const fs=require('fs');fs.mkdirSync('vendor',{recursive:true});fs.writeFileSync('vendor/pkg.txt','p');fs.appendFileSync(${JSON.stringify(log)},'i\\n')`),
    build: buildInto('out'),
  });
  const rootWith = async (lock: string): Promise<string> => { const r = await mkdtemp(join(base, 'root-')); await mkdir(join(r, 'api')); await writeFile(join(r, 'api', 'app.lock'), lock); return r; };
  const fs = await import('node:fs');
  const installs = (): number => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0);
  const r1 = await rootWith('v1'); assert.equal((await buildComponents(r1, [comp()], cache)).ok, true); assert.equal(installs(), 1);
  const r2 = await rootWith('v1'); assert.equal((await buildComponents(r2, [comp()], cache)).ok, true);
  assert.equal(installs(), 1);
  assert.equal(fs.readFileSync(join(r2, 'api', 'vendor', 'pkg.txt'), 'utf8'), 'p');
  const r3 = await rootWith('v2'); assert.equal((await buildComponents(r3, [comp()], cache)).ok, true); assert.equal(installs(), 2);
  const r4 = await rootWith('v1'); assert.equal((await buildComponents(r4, [comp()])).ok, true); assert.equal(installs(), 3);
});

test('залежності: паралельні збірки з однаковим lock ставлять один раз, tmp у кеші не лишається', async () => {
  const { buildComponents } = await import('../src/adapters/stack-runner.ts');
  const fs = await import('node:fs');
  const cases = [{ name: '2 збірки', n: 2 }, { name: '4 збірки', n: 4 }];
  for (const c of cases) {
    const base = await mkdtemp(join(tmpdir(), 'rf-race-'));
    const cache = join(base, 'cache'); const log = join(base, 'installs.log');
    const comp: StackComponent = {
      name: 'api', dir: 'api', deps: { lockFile: 'app.lock', dir: 'vendor' }, outputDir: 'out',
      install: node(`const fs=require('fs');setTimeout(()=>{fs.mkdirSync('vendor',{recursive:true});fs.writeFileSync('vendor/pkg.txt','p');fs.appendFileSync(${JSON.stringify(log)},'i\\n')},300)`),
      build: buildInto('out'),
    };
    const roots = await Promise.all(Array.from({ length: c.n }, async () => { const r = await mkdtemp(join(base, 'root-')); await mkdir(join(r, 'api')); await writeFile(join(r, 'api', 'app.lock'), 'same'); return r; }));
    const reports = await Promise.all(roots.map((r) => buildComponents(r, [comp], cache)));
    assert.deepEqual(reports.map((r) => r.ok), roots.map(() => true), c.name);
    assert.equal(fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length, 1, `${c.name}: install один раз`);
    assert.deepEqual(fs.readdirSync(cache).filter((f) => f.includes('.tmp-') || f.endsWith('.lock')), [], `${c.name}: службових файлів немає`);
    for (const r of roots) assert.equal(fs.readFileSync(join(r, 'api', 'vendor', 'pkg.txt'), 'utf8'), 'p');
  }
});
