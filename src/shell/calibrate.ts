import { spawn, type ChildProcess } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashTree } from '../adapters/fs-tree.ts';
import { launch } from '../adapters/browser.ts';
import { loginState, storageState } from '../adapters/login.ts';
import { sha256Hex } from '../core/hash.ts';

export const CALIBRATION_FILE = 'calibration.json';
const FIXTURE = 'test/fixtures/calibration';
const ADMIN = { role: 'admin', kind: 'user', login: 'admin@example.test', password: 'secret' } as const;
const SKIP = new Set(['node_modules', '.git', '.DS_Store']);
const FAKE_MS = 5 * 60_000;
const REAL_MS = 30 * 60_000;

export interface CalibrationRecord { readonly factorySha: string; readonly passedAt: string; readonly mode: 'fake' | 'real'; readonly durationMs: number; readonly units: readonly string[] }

/** Відбиток коду фабрики: будь-яка правка src/ або prompts/ робить попереднє калібрування недійсним. */
export async function factorySha(root: string): Promise<string> {
  return sha256Hex(`${await hashTree(join(root, 'src'), SKIP)}\n${await hashTree(join(root, 'prompts'), SKIP)}`);
}

/** null = калібрування чинне для поточного коду; інакше причина відмови старту. */
export async function calibrationOk(root: string): Promise<string | null> {
  const raw = await readFile(join(root, CALIBRATION_FILE), 'utf8').catch(() => undefined);
  if (raw === undefined) return `немає ${CALIBRATION_FILE}: спершу \`factory calibrate\` (потім \`--real\`)`;
  let rec: Partial<CalibrationRecord>;
  try { rec = JSON.parse(raw) as Partial<CalibrationRecord>; } catch { return `${CALIBRATION_FILE} зіпсований: перезапусти \`factory calibrate\``; }
  const now = await factorySha(root);
  return rec.factorySha === now ? null : `код фабрики змінився після калібрування (було ${String(rec.factorySha).slice(0, 12)}, зараз ${now.slice(0, 12)}): перезапусти \`factory calibrate\``;
}

const freePort = (): Promise<number> => new Promise((ok, fail) => {
  const s = createServer();
  s.once('error', fail);
  s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)); });
});

function startProc(cmd: string, args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv }, ready: RegExp | number): Promise<{ proc: ChildProcess; out: () => string }> {
  return new Promise((ok, fail) => {
    const proc = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const t = setTimeout(() => { proc.kill('SIGKILL'); fail(new Error(`процес ${args.join(' ')} не став готовим за 15 с: ${out}`)); }, 15_000);
    proc.stdout!.on('data', (d: Buffer) => { out += d; if (ready instanceof RegExp && ready.test(out)) { clearTimeout(t); ok({ proc, out: () => out }); } });
    proc.stderr!.on('data', (d: Buffer) => { out += d; });
    proc.once('exit', (code) => { clearTimeout(t); fail(new Error(`процес вийшов (${code}): ${out}`)); });
    if (typeof ready === 'number') setTimeout(() => { clearTimeout(t); ok({ proc, out: () => out }); }, ready);
  });
}

export interface CookieProbe { readonly ok: boolean; readonly evidence: readonly string[] }

/**
 * Логін в еталон через проксі web на http://127.0.0.1: cookie еталона має `Secure` (там NODE_ENV=production), а ціль слухає http.
 * Дві перевірки: (1) вхід фабрики (loginState + storageState) дає залогінену сторінку; (2) Chrome сам приймає Secure-cookie з http://127.0.0.1.
 */
export async function probeSecureCookie(root: string): Promise<CookieProbe> {
  const fx = join(root, FIXTURE, 'original');
  const tmp = await mkdtemp(join(tmpdir(), 'rf-cal-web-'));
  const procs: ChildProcess[] = [];
  const evidence: string[] = [];
  try {
    await mkdir(join(tmp, 'dist'));
    await writeFile(join(tmp, 'dist', 'index.html'), '<!doctype html><title>web</title><p id="who">anon</p><script>fetch("/api/me").then((r)=>r.ok?r.json():null).then((m)=>{document.getElementById("who").textContent=m?"user:"+m.login:"anon"})</script>');
    const orig = await startProc(process.execPath, [join(fx, 'server.mjs')], { cwd: fx, env: { PORT: '0' } }, /listening (\d+)/);
    procs.push(orig.proc);
    const origPort = /listening (\d+)/.exec(orig.out())![1]!;
    const webPort = await freePort();
    const web = await startProc(process.execPath, [join(root, 'src', 'profiles', 'static-server.mjs'), String(webPort)], { cwd: tmp, env: { WEB_DIST: 'dist', API_URL: `http://127.0.0.1:${origPort}` } }, 800);
    procs.push(web.proc);
    const base = `http://127.0.0.1:${webPort}`;
    const rawCookie = (await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: ADMIN.login, password: ADMIN.password }) })).headers.getSetCookie()[0] ?? '';
    evidence.push(`Set-Cookie від еталона через проксі: ${rawCookie.replace(/=[^;]+/, '=<sid>')}`);
    if (!/;\s*Secure/i.test(rawCookie)) evidence.push('УВАГА: еталон фікстури не видав Secure: перевірка втрачає сенс');

    const browser = await launch();
    try {
      const jar = await loginState(base, ADMIN);
      const ctx1 = await browser.newContext({ storageState: JSON.parse(storageState(base, jar)) });
      const p1 = await ctx1.newPage();
      await p1.goto(base + '/', { waitUntil: 'networkidle' });
      const viaState = (await p1.locator('#who').textContent()) ?? '';
      evidence.push(`storageState з loginState → сторінка: «${viaState}»`);
      await ctx1.close();

      const ctx2 = await browser.newContext();
      const p2 = await ctx2.newPage();
      await p2.goto(base + '/', { waitUntil: 'networkidle' });
      const status = await p2.evaluate(async (c) => {
        const r = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: c.login, password: c.password }) });
        return r.status;
      }, { login: ADMIN.login, password: ADMIN.password });
      const stored = (await ctx2.cookies(base)).find((c) => c.name === 'sid');
      await p2.reload({ waitUntil: 'networkidle' });
      const viaBrowser = (await p2.locator('#who').textContent()) ?? '';
      evidence.push(`вхід із самого Chrome: HTTP ${status}, cookie ${stored === undefined ? 'НЕ збережено' : `secure=${stored.secure} httpOnly=${stored.httpOnly} sameSite=${stored.sameSite}`}, сторінка: «${viaBrowser}»`);
      await ctx2.close();
      return { ok: viaState.startsWith('user:') && viaBrowser.startsWith('user:'), evidence };
    } finally { await browser.close(); }
  } finally {
    for (const p of procs) p.kill('SIGKILL');
    await rm(tmp, { recursive: true, force: true });
  }
}

interface Drive { readonly code: number | null; readonly out: string; readonly timedOut: boolean }

function runDrive(root: string, args: string[], ms: number): Promise<Drive> {
  return new Promise((ok) => {
    const p = spawn(process.execPath, [join(root, 'src', 'shell', 'cli.ts'), 'drive2', ...args], { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let timedOut = false;
    p.stdout.on('data', (d: Buffer) => { out += d; }); p.stderr.on('data', (d: Buffer) => { out += d; });
    const t = setTimeout(() => { timedOut = true; p.kill('SIGTERM'); }, ms);
    p.once('exit', (code) => { clearTimeout(t); ok({ code, out, timedOut }); });
  });
}

const mergedUnits = async (runDir: string): Promise<string[]> => (await readFile(join(runDir, 'store', 'events.jsonl'), 'utf8').catch(() => ''))
  .split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string; data: { unitId?: string; status?: string } })
  .filter((e) => e.type === 'merge' && e.data.status === 'MERGED').map((e) => e.data.unitId!);

export interface CalibrationResult { readonly ok: boolean; readonly lines: readonly string[]; readonly record?: CalibrationRecord }

/**
 * Повний цикл на мініпроєкті-еталоні з поточним кодом фабрики. fake: усі одиниці до DONE з імітацією виконавця (апарат).
 * real: один справжній виконавець на 1 маршрут і 1 контекст із самоперевіркою (легкі ворота GO/GM/G0: стек фікстури не потребує збірки).
 */
export async function runCalibration(root: string, opts: { real: boolean; keep?: boolean; recordDir?: string }): Promise<CalibrationResult> {
  const t0 = Date.now();
  const recordFile = join(opts.recordDir ?? root, CALIBRATION_FILE);
  const mode = opts.real ? 'real' : 'fake';
  const lines: string[] = [];
  const say = (l: string): void => { lines.push(l); };
  const runDir = await mkdtemp(join(tmpdir(), 'rf-cal-run-'));
  for (const e of ['manifest.json', 'control', 'target']) await cp(join(root, FIXTURE, 'run', e), join(runDir, e), { recursive: true });
  say(`режим: ${mode}; тека прогону: ${runDir}`);

  const probe = await probeSecureCookie(root).catch((e: unknown) => ({ ok: false, evidence: [`помилка проби: ${(e as Error).message}`] }));
  for (const e of probe.evidence) say(`  cookie: ${e}`);
  say(`Secure-cookie через проксі: ${probe.ok ? 'OK' : 'FAIL'}`);

  const manifest = join(runDir, 'manifest.json');
  const wantUnits = opts.real ? ['foundation', 'context:employees', 'route:login'] : (JSON.parse(await readFile(join(runDir, 'control', 'catalog.json'), 'utf8')) as { units: { id: string }[] }).units.map((u) => u.id);
  const d = opts.real
    ? await runDrive(root, [manifest, '--light-gates', '--no-reviewer', '--skip-calibration', '--agents', '2', '--units', 'route:login,context:employees'], REAL_MS)
    : await runDrive(root, [manifest, '--fake-agent'], FAKE_MS);
  say(`drive2: код ${String(d.code)}${d.timedOut ? ' (таймаут)' : ''}; ${d.out.trim().split('\n').at(-1) ?? ''}`);
  const merged = await mergedUnits(runDir);
  const missing = wantUnits.filter((u) => !merged.includes(u));
  say(`злито в main: ${[...new Set(merged)].join(', ') || 'нічого'}${missing.length > 0 ? `; НЕ злито: ${missing.join(', ')}` : ''}`);
  const driveOk = d.code === 0 && !d.timedOut && missing.length === 0 && (opts.real || /стан: DONE/.test(d.out));
  if (!driveOk) say(d.out.trim().split('\n').slice(-25).join('\n'));

  const ok = probe.ok && driveOk;
  if (!ok) { say(`КАЛІБРУВАННЯ НЕ ПРОЙДЕНО (тека лишена для розбору: ${runDir})`); return { ok, lines }; }
  const record: CalibrationRecord = { factorySha: await factorySha(root), passedAt: new Date().toISOString(), mode, durationMs: Date.now() - t0, units: [...new Set(merged)] };
  // fake не затирає дійсний real для того самого коду: бойовий старт вимагає саме його.
  const prev = await readFile(recordFile, 'utf8').then((t) => JSON.parse(t) as CalibrationRecord, () => undefined);
  if (mode === 'fake' && prev?.mode === 'real' && prev.factorySha === record.factorySha) say(`${CALIBRATION_FILE}: лишено попередній запис mode=real для цього коду`);
  else { await writeFile(recordFile, JSON.stringify(record, null, 2) + '\n'); say(`записано ${CALIBRATION_FILE}: sha ${record.factorySha.slice(0, 12)}, ${record.durationMs} мс, одиниць ${record.units.length}`); }
  if (!opts.keep) await rm(runDir, { recursive: true, force: true });
  say('КАЛІБРУВАННЯ ПРОЙДЕНО');
  return { ok, lines, record };
}

export async function calibrateMain(argv: readonly string[]): Promise<number> {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const r = await runCalibration(root, { real: argv.includes('--real'), keep: argv.includes('--keep') });
  for (const l of r.lines) console.log(l);
  return r.ok ? 0 : 1;
}
