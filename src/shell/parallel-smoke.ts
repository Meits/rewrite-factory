// Паралельні оцінки на справжніх ресурсах: git worktree, пул, Docker-postgres, Chrome, кеш залежностей. Пише рядок-критерій і замір пам'яті.
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitWorkspacePort } from '../adapters/git-workspace.ts';
import { dockerPostgres } from '../adapters/docker-postgres.ts';
import { launch } from '../adapters/browser.ts';
import { verifyChain } from '../adapters/chain-log.ts';
import { buildGates } from '../gates/gates.ts';
import { acquireTarget } from '../gates/target.ts';
import { createPool } from '../core/resource-pool.ts';
import { makeEvaluator } from './compose.ts';
import type { Gate } from '../core/pipeline.ts';
import type { GateCtx, TargetProfile } from '../gates/context.ts';
import type { DatabaseProvider } from '../ports/database.ts';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const docker = (...a: string[]): string => execFileSync('docker', a, { encoding: 'utf8' }).trim();
const dockerAsync = (...a: string[]): Promise<string> => new Promise((res) => execFile('docker', a, { encoding: 'utf8' }, (_e, out) => res(String(out).trim())));

const INSTALL_JS = `const fs=require('fs');fs.appendFileSync(process.env.INSTALL_LOG,process.pid+'\\n');setTimeout(()=>{fs.mkdirSync('node_modules/dep',{recursive:true});fs.writeFileSync('node_modules/dep/index.js','1');},1500)`;
const BUILD_JS = `const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/index.html','<!doctype html><title>t</title><body><h1>smoke</h1>'+'<p>x</p>'.repeat(300))`;
const SERVER_JS = `const fs=require('fs');require('http').createServer((q,r)=>{if(q.url==='/info'){r.end(JSON.stringify({dbPort:process.env.DB_PORT}));return}r.setHeader('content-type','text/html');r.end(fs.readFileSync('dist/index.html'))}).listen(Number(process.argv[1]),'127.0.0.1')`;
const node = (code: string, extra: Record<string, string> = {}) => ({ cmd: process.execPath, args: ['-e', code, '{port}'], timeoutMs: 60_000, env: extra });

interface Sample { treeRssMb: number; containersMb: number; freeMb: number }
interface Phase { readonly name: string; readonly wallMs: number; readonly spans: Record<string, { start: number; end: number }>; readonly peak: Sample; readonly dbNames: string[]; readonly installs: number; readonly chainOk: boolean; readonly chainEvents: number; readonly leftoverTmp: number; readonly verdicts: string[]; readonly poolPeak: number; readonly failures: string[] }

function treeRssMb(): number {
  const ps = spawnSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8' }).stdout.split('\n').map((l) => l.trim().split(/\s+/).map(Number)).filter((a) => a.length === 3 && a.every((n) => !Number.isNaN(n)));
  const kids = new Map<number, number[]>(); const rss = new Map<number, number>();
  for (const [pid, ppid, r] of ps) { kids.set(ppid!, [...(kids.get(ppid!) ?? []), pid!]); rss.set(pid!, r!); }
  let total = 0; const q = [process.pid];
  for (let p = q.shift(); p !== undefined; p = q.shift()) { total += rss.get(p) ?? 0; q.push(...(kids.get(p) ?? [])); }
  return total / 1024;
}

function freeMb(): number {
  const o = spawnSync('vm_stat', { encoding: 'utf8' }).stdout;
  const page = Number(/page size of (\d+) bytes/.exec(o)?.[1] ?? 16384);
  const get = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(o)?.[1] ?? 0);
  return ((get('Pages free') + get('Pages inactive') + get('Pages speculative')) * page) / 1048576;
}

const toMb = (s: string): number => { const m = /^([\d.]+)\s*(B|KiB|MiB|GiB)/.exec(s.trim()); if (!m) return 0; return Number(m[1]) * ({ B: 1 / 1048576, KiB: 1 / 1024, MiB: 1, GiB: 1024 })[m[2] as 'B'];};

async function containersMb(names: readonly string[]): Promise<number> {
  if (names.length === 0) return 0;
  const out = await dockerAsync('stats', '--no-stream', '--format', '{{.MemUsage}}', ...names);
  return out.split('\n').filter(Boolean).reduce((a, l) => a + toMb(l.split('/')[0]!), 0);
}

async function makeDump(file: string): Promise<void> {
  const name = `rf-smoke-src-${Math.random().toString(16).slice(2, 8)}`;
  try {
    docker('run', '-d', '--name', name, '-e', 'POSTGRES_PASSWORD=x', '-e', 'POSTGRES_USER=app', '-e', 'POSTGRES_DB=app', 'postgres:17');
    for (let i = 0; i < 120; i++) { try { docker('exec', name, 'pg_isready', '-U', 'app', '-d', 'app', '-h', '127.0.0.1'); break; } catch { await sleep(500); } }
    docker('exec', name, 'psql', '-U', 'app', '-d', 'app', '-c', 'create table marker(unit text); insert into marker select md5(i::text) from generate_series(1,20000) i;');
    docker('exec', name, 'pg_dump', '-U', 'app', '-d', 'app', '-Fc', '-f', '/tmp/d.dump');
    docker('cp', `${name}:/tmp/d.dump`, file);
  } finally { try { docker('rm', '-f', '-v', name); } catch { /* контейнера немає */ } }
}

async function phase(name: string, parallel: boolean, dump: string, root: string): Promise<Phase> {
  const runDir = join(root, name);
  const control = join(runDir, 'control');
  await mkdir(join(control, 'private'), { recursive: true }); await mkdir(join(runDir, 'dump'), { recursive: true });
  const manifest = { id: 'smoke', sources: [{ role: 'mono', path: '/x/orig' }], target: { stack: 's', description: 'd', roles: ['front'] }, reference: { baseUrl: 'http://127.0.0.1:1' },
    data: { kind: 'synthetic', note: 'n' }, budget: { maxAttempts: 1, maxMs: 1000 }, visibleViewports: [375, 1440] };
  const files: Record<string, unknown> = { 'manifest.json': manifest, 'catalog.json': { version: 1, slices: [{ id: 'u1', route: '/', states: [{ id: 'default', actions: [] }] }, { id: 'u2', route: '/', states: [{ id: 'default', actions: [] }] }] },
    'thresholds.json': { maxDiffPixels: 0 }, 'exceptions.json': [], 'holdout.json': { viewports: [768] }, 'sweep.json': null };
  for (const [f, v] of Object.entries(files)) await writeFile(join(control, f), JSON.stringify(v));
  await writeFile(join(runDir, 'dump', 'test.dump'), await readFile(dump));

  const target = join(runDir, 'target');
  await mkdir(target, { recursive: true });
  await writeFile(join(target, 'package-lock.json'), '{"lock":1}'); await writeFile(join(target, 'src.txt'), 'код\n');
  const ports = new GitWorkspacePort(target, join(runDir, 'work'));
  await ports.init({ tag: 'v1-base', exclude: ['node_modules/', 'dist/'] });
  const installLog = join(runDir, 'installs.log');
  const dbEnv = { host: 'DB_HOST', port: 'DB_PORT', database: 'DB_DATABASE', user: 'DB_USERNAME', password: 'DB_PASSWORD' };
  const profile: TargetProfile = {
    name: 'smoke', provenance: { requiredGlobs: [], forbiddenGlobs: [], maxBase64Run: 400, maxLineOverlap: 0.8 }, protectedGlobs: [], structureRules: [], dependencyDirs: ['node_modules', 'dist'],
    components: [{ name: 'app', dir: '.', install: node(INSTALL_JS, { INSTALL_LOG: installLog }), deps: { lockFile: 'package-lock.json', dir: 'node_modules' },
      build: node(BUILD_JS), outputDir: 'dist', start: { cmd: process.execPath, args: ['-e', SERVER_JS, '{port}'], readyPath: '/info', readyTimeoutMs: 15_000 } }],
    database: { engine: 'postgres', dumpPath: 'x', freshPerEvaluation: true, envForComponents: dbEnv },
  };

  const real = dockerPostgres();
  const dbPorts: string[] = [];
  const provider: DatabaseProvider = { async provision(spec) { const p = await real.provision(spec); dbPorts.push(p.env.DB_PORT!); return p; } };
  const spans: Record<string, { start: number; end: number }> = {}; const dbNames: string[] = [];
  const smokeGate: Gate<GateCtx> = { id: 'GSMOKE', async run(ctx, sha) {
    const unit = ctx.candidateDir.split('/').at(-1)!;
    const start = Date.now();
    const t = await acquireTarget(ctx);
    const info = await (await fetch(`${t.baseUrl}/info`)).json() as { dbPort: string };
    const line = (await dockerAsync('ps', '--format', '{{.Names}}|{{.Ports}}')).split('\n').find((l) => l.includes(`127.0.0.1:${info.dbPort}->`));
    const name = line?.split('|')[0];
    if (name === undefined) return { gate: 'GSMOKE', status: 'FAIL', sha, evidence: [`контейнер порту ${info.dbPort} не знайдено`] };
    dbNames.push(name);
    await dockerAsync('exec', name, 'psql', '-U', 'app', '-d', 'app', '-c', `insert into marker values ('${unit}')`);
    const mine = await dockerAsync('exec', name, 'psql', '-U', 'app', '-d', 'app', '-Atc', `select count(*) from marker where unit like 'u%'`);
    const browser = await launch();
    try {
      // Перший fullPage-знімок свіжого Chrome падає з «Unable to capture screenshot» (відтворено окремим скриптом), тому спершу прогрівальний знімок вікна.
      const warm = await (await browser.newContext()).newPage();
      await warm.goto(t.baseUrl + '/'); await warm.screenshot();
      for (const w of [375, 768, 1024, 1440]) {
        const cx = await browser.newContext({ viewport: { width: w, height: 800 }, deviceScaleFactor: 1 });
        const page = await cx.newPage();
        await page.goto(t.baseUrl + '/'); await page.screenshot({ path: join(ctx.scratchDir, `shot-${w}.png`), fullPage: true, animations: 'disabled' }); await cx.close();
      }
    } finally { await browser.close(); }
    await sleep(1500);
    spans[unit] = { start, end: Date.now() };
    return { gate: 'GSMOKE', status: mine === '1' ? 'PASS' : 'FAIL', sha, evidence: [`${unit}: БД ${name}, власних маркерів ${mine}`] };
  } };
  const g2 = buildGates().find((g) => g.id === 'G2')!;
  const ev = makeEvaluator({ runDir, profile, gates: [g2, smokeGate], expected: ['G2', 'GSMOKE'], databaseProvider: provider });

  const peak: Sample = { treeRssMb: 0, containersMb: 0, freeMb: Infinity };
  let stopSampler = false;
  const sampler = (async () => {
    while (!stopSampler) {
      const names = dbNames.filter((n, i, a) => a.indexOf(n) === i);
      peak.treeRssMb = Math.max(peak.treeRssMb, treeRssMb());
      peak.freeMb = Math.min(peak.freeMb, freeMb());
      peak.containersMb = Math.max(peak.containersMb, await containersMb(names));
      await sleep(250);
    }
  })();

  const pool = createPool({ eval: parallel ? 2 : 1 });
  const units = ['u1', 'u2'];
  const wss = await Promise.all(units.map((u) => ports.open(u)));
  const t0 = Date.now();
  let evals: Awaited<ReturnType<typeof ev>>[] = [];
  try {
    evals = await Promise.all(wss.map((w) => pool.run('eval', () => ev(w.unitId, w.dir, { scratchDir: join(runDir, 'scratch', w.unitId) }))));
  } finally { stopSampler = true; await sampler; }
  const wallMs = Date.now() - t0;
  const chain = await verifyChain(join(runDir, 'store', 'events.jsonl'));
  const cache = await readdir(join(runDir, 'cache', 'deps')).catch(() => []);
  const installs = (await readFile(installLog, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
  return { name, wallMs, spans, peak, dbNames, installs, chainOk: chain.ok, chainEvents: chain.events, leftoverTmp: cache.filter((f) => f.includes('.tmp-')).length, verdicts: evals.map((e) => e.verdict), poolPeak: pool.peak().eval ?? 0,
    failures: evals.flatMap((e) => e.results.filter((r) => r.status !== 'PASS').map((r) => `${r.gate}: ${r.status}: ${r.evidence.join('; ')}`)) };
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'rf-psmoke-'));
  const baseline = { freeMb: freeMb(), load: spawnSync('sysctl', ['-n', 'vm.loadavg'], { encoding: 'utf8' }).stdout.trim() };
  console.log(`до запуску: вільно+inactive ${baseline.freeMb.toFixed(0)} МБ, loadavg ${baseline.load}`);
  try {
    const dump = join(root, 'src.dump');
    await makeDump(dump);
    const seq = await phase('seq', false, dump, root);
    const par = await phase('par', true, dump, root);
    for (const p of [seq, par]) for (const f of p.failures) console.log(`${p.name}: ${f}`);
    const [a, b] = [par.spans['u1'], par.spans['u2']];
    if (a === undefined || b === undefined) { process.exitCode = 1; return; }
    const overlapMs = Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
    const distinct = par.dbNames.length === 2 && new Set(par.dbNames).size === 2;
    const ok = par.verdicts.every((v) => v === 'ACCEPTED');
    for (const p of [seq, par]) {
      console.log(`${p.name}: wall=${(p.wallMs / 1000).toFixed(1)}с verdicts=${p.verdicts.join(',')} poolPeak=${p.poolPeak} installs=${p.installs} chain=${p.chainOk ? 'ok' : 'BROKEN'}(${p.chainEvents}) db=${p.dbNames.join(',')}`);
      console.log(`${p.name}: пік пам'яті: дерево процесів ${p.peak.treeRssMb.toFixed(0)} МБ, контейнери БД ${p.peak.containersMb.toFixed(0)} МБ, вільно+inactive мінімум ${p.peak.freeMb.toFixed(0)} МБ (було ${baseline.freeMb.toFixed(0)})`);
    }
    console.log(`evals=${par.verdicts.length} overlapMs${overlapMs > 0 ? '>0' : '=0'} (${overlapMs}) chain=${par.chainOk ? 'ok' : 'BROKEN'} dbNames=${distinct ? 'distinct' : 'SAME'} depCacheRace=${par.installs === 1 && par.leftoverTmp === 0 && ok ? 'none' : `DETECTED(installs=${par.installs},tmp=${par.leftoverTmp})`}`);
    if (!(overlapMs > 0 && par.chainOk && distinct && ok && par.installs === 1 && par.leftoverTmp === 0)) process.exitCode = 1;
  } finally { await rm(root, { recursive: true, force: true }); }
}

await main();
