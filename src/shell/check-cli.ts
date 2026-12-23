import { access, mkdir, readdir, readFile, symlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FAKE_PROFILE } from '../adapters/fake-agent.ts';
import { dockerSchemaSnapshotter } from '../adapters/pg-schema.ts';
import { validateManifest } from '../core/manifest.ts';
import { withFileLock } from '../core/resource-pool.ts';
import { exchangeFileKey } from '../core/contract.ts';
import { compactReport, type CompactOptions } from '../core/report-compact.ts';
import type { GateResult } from '../core/verdict.ts';
import { GATE_ORDER_V2, GATE_ORDER_V4, buildGates, buildGatesV2 } from '../gates/gates.ts';
import { buildGM } from '../gates/mapping.ts';
import { buildGO, changedFilesFromGit } from '../gates/ownership.ts';
import type { Gate } from '../core/pipeline.ts';
import type { GateCtx, TargetProfile } from '../gates/context.ts';
import { LARAVEL_ANGULAR, withApprovedExemptions } from '../profiles/laravel-angular.ts';
import { makeEvaluator, profileByName } from './compose.ts';
import { loadControlV2 } from './control-v2.ts';
import { evaluatorV2 } from './unit-eval.ts';

export const CHECK_TIMEOUT_MS = 6 * 60_000;
export const MAX_CONCURRENT_CHECKS = 2;
const BASE_REF = 'main';

const slug = (s: string): string => s.replace(/[^\w.-]/g, '_');
const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false);

export interface CheckArgs { readonly unit: string; readonly runDir?: string; readonly fake: boolean; readonly profile?: string; readonly v4?: boolean }

export function parseCheckArgs(argv: readonly string[]): CheckArgs {
  let unit: string | undefined; let runDir: string | undefined; let fake = false; let profile: string | undefined; let v4 = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--unit') unit = argv[++i];
    else if (a === '--run') runDir = argv[++i];
    else if (a === '--fake') fake = true;
    else if (a === '--profile') profile = argv[++i];
    else if (a === '--v4') v4 = true;
    else throw new Error(`невідомий аргумент: ${a}`);
  }
  if (unit === undefined || unit === '') throw new Error('потрібен --unit <id>');
  return { unit, fake, ...(v4 ? { v4 } : {}), ...(runDir === undefined ? {} : { runDir }), ...(profile === undefined ? {} : { profile }) };
}

/** Workspace одиниці лежить у `<runDir>/work/<slug>`: звідси й береться тека прогону, якщо її не вказано. */
export function runDirFromCwd(cwd: string): string | undefined {
  const parent = dirname(cwd);
  return basename(parent) === 'work' ? dirname(parent) : undefined;
}

/**
 * Оцінка без запису в журнал прогону: makeEvaluator пише store відносно runDir, тож даємо йому тіньову теку зі спільним кешем,
 * еталоном і дампом (символічні посилання) та власним порожнім store.
 */
async function shadowRun(runDir: string, scratch: string): Promise<string> {
  const shadow = join(scratch, 'shadow');
  await mkdir(join(shadow, 'store'), { recursive: true });
  for (const name of ['cache', 'reference-src', 'dump']) {
    const src = join(runDir, name);
    const dst = join(shadow, name);
    if (await exists(src) && !(await exists(dst))) await symlink(src, dst);
  }
  return shadow;
}

/** Не більше MAX_CONCURRENT_CHECKS одночасно: слоти-замки в cache/check-locks. */
async function withCheckSlot<T>(runDir: string, fn: () => Promise<T>, waitMs: number): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    for (let slot = 0; slot < MAX_CONCURRENT_CHECKS; slot++) {
      let entered = false;
      try { return await withFileLock(join(runDir, 'cache', 'check-locks', `slot-${slot}`), () => { entered = true; return fn(); }, 0); }
      catch (e) { if (entered) throw e; if (!/замок/.test((e as Error).message)) throw e; }
    }
    if (Date.now() - t0 > waitMs) throw new Error('усі слоти самоперевірки зайняті довше за очікування');
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** Тіла розбіжних обмінів, які G4 поклала в `<scratch>/g4`; зчитуються лише для id із evidence FAIL. */
export async function readExchangeBodies(g4Dir: string, results: readonly GateResult[]): Promise<NonNullable<CompactOptions['exchangeBodies']>> {
  const bodies: Record<string, { expected: string; got: string }> = {};
  const g4 = results.find((r) => r.gate === 'G4');
  if (g4 === undefined || g4.status !== 'FAIL') return bodies;
  for (const e of g4.evidence) {
    const id = /^(\S+?): тіло відповіді відрізняється/.exec(e)?.[1];
    if (id === undefined || id in bodies) continue;
    const key = join(g4Dir, exchangeFileKey(id));
    const expected = await readFile(`${key}.expected.json`, 'utf8').catch(() => undefined);
    const got = await readFile(`${key}.actual.json`, 'utf8').catch(() => undefined);
    if (expected !== undefined && got !== undefined) bodies[id] = { expected, got };
  }
  return bodies;
}

export interface CheckOutcome { readonly text: string; readonly allPass: boolean; readonly results: readonly GateResult[] }

export async function runCheck(args: CheckArgs, cwd: string): Promise<CheckOutcome> {
  const runDir = resolve(args.runDir ?? runDirFromCwd(cwd) ?? '');
  if (args.runDir === undefined && runDirFromCwd(cwd) === undefined) throw new Error('cwd не є workspace одиниці (<runDir>/work/<slug>): вкажи --run <runDir>');
  const raw = JSON.parse(await readFile(join(runDir, 'manifest.json'), 'utf8')) as unknown;
  const v = validateManifest(raw);
  if (!v.ok) throw new Error('manifest помилки: ' + v.errors.join('; '));
  const controlDir = join(runDir, 'control');
  const v4 = args.v4 === true;
  const cv = await loadControlV2(controlDir, { v4 });
  // Драйвер бере профіль з командного рядка, тому маніфест його може не мати: виконавцю він передається тим самим прапорцем.
  const profileName = args.profile ?? (v.value as { profile?: string }).profile;
  const generators = v.value.generators ?? 'nextjs__laravel-angular';
  const profile: TargetProfile = args.fake ? FAKE_PROFILE : (() => {
    if (profileName === undefined) throw new Error('у manifest немає поля profile');
    const p = profileByName(profileName);
    return p.name === LARAVEL_ANGULAR.name && generators === 'nextjs__laravel-angular' ? withApprovedExemptions(LARAVEL_ANGULAR, { d6SqlCopy: true }) : p;
  })();
  const gates: Gate<GateCtx>[] = args.fake ? [buildGates().find((g) => g.id === 'G0')!, buildGO(), buildGM()] : buildGatesV2();
  const expected = args.fake ? ['G0', 'GO', 'GM'] : [...(v4 ? GATE_ORDER_V4 : GATE_ORDER_V2)];

  const scratch = join(runDir, 'scratch', `check-${slug(args.unit)}`);
  await mkdir(scratch, { recursive: true });
  const shadow = await shadowRun(runDir, scratch);
  let snap: ReturnType<typeof dockerSchemaSnapshotter> | undefined;
  const schemaOf = async (ctx: GateCtx): Promise<string> => {
    const dir = join(ctx.candidateDir, 'api', 'database', 'sql');
    const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith('.sql')).sort();
    snap ??= dockerSchemaSnapshotter();
    return snap.snapshot(await Promise.all(names.map(async (n) => ({ name: n, sql: await readFile(join(dir, n), 'utf8') }))));
  };
  const evaluator = makeEvaluator({ runDir: shadow, controlDir, profile, gates, expected, v2: evaluatorV2(cv, { ...(args.fake ? {} : { schemaOf }), v4 }) });
  try {
    const ev = await withCheckSlot(runDir, () => evaluator(args.unit, cwd, { scratchDir: join(scratch, 'out'), changedFiles: () => changedFilesFromGit(cwd, BASE_REF) }), CHECK_TIMEOUT_MS);
    const imagesDir = join(shadow, 'store', ev.sha, `${v.value.id}-${args.unit.replace(/[^\w.-]/g, '_')}`, 'images');
    const images = (await readdir(imagesDir).catch(() => [] as string[])).filter((f) => f.endsWith('.png')).sort().map((f) => join(imagesDir, f));
    const holdout = JSON.parse(await readFile(join(controlDir, 'holdout.json'), 'utf8').catch(() => '{}')) as { viewports?: number[] };
    const rep = compactReport(args.unit, ev.results, { images, hiddenWidths: holdout.viewports ?? [], exchangeBodies: await readExchangeBodies(join(scratch, 'out', 'g4'), ev.results) });
    return { text: rep.text, allPass: rep.allPass, results: ev.results };
  } finally { await snap?.close(); }
}

export async function main(argv: readonly string[]): Promise<number> {
  let args: CheckArgs;
  try { args = parseCheckArgs(argv); } catch (e) { console.log((e as Error).message); return 2; }
  const timer = new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`самоперевірка перевищила ${CHECK_TIMEOUT_MS / 60_000} хв`)), CHECK_TIMEOUT_MS + 5_000).unref());
  try {
    const out = await Promise.race([runCheck(args, process.cwd()), timer]);
    process.stdout.write(out.text);
    return out.allPass ? 0 : 1;
  } catch (e) { console.log(`factory check ${args.unit}: помилка самоперевірки: ${(e as Error).message}`); return 2; }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await main(process.argv.slice(2)));
}
