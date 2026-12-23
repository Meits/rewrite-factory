import { writeCatalogReview } from './catalog-report.ts';
import { readFile } from 'node:fs/promises';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { validateManifest } from '../core/manifest.ts';
import { runSelfCheck } from './selfcheck.ts';
import { startViewer } from './viewer-server.ts';
import { statusCli } from './status-cli.ts';
import { prepareRun } from './prepare.ts';
import { runCaptureStage } from './capture-stage.ts';
import { runFreezeStage, DEFAULT_SWEEP } from './freeze-stage.ts';
import { supervise, TERMINAL_STOP } from './supervisor.ts';
import { driveRun, fileApprovals, type DriverSlice } from './driver.ts';
import { buildExecutorPrompt } from './prompts.ts';
import { ClaudeCliAgent } from '../adapters/claude-cli.ts';
import { resolveModelPolicy } from '../core/escalation.ts';
import type { Catalog } from '../core/catalog.ts';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { makeEvaluator, loadSecrets, profileByName, withQualityConfigs, type EvidenceSink } from './compose.ts';
import { ClaudeReviewer } from '../adapters/claude-reviewer.ts';
import { ChainedLog } from '../adapters/chain-log.ts';
import { dirname } from 'node:path';
import { skipDirsOf } from '../gates/context.ts';
import { writeBaselineOnce, changedSince } from './baseline.ts';

const [cmd, arg] = process.argv.slice(2);

if (cmd === 'validate-manifest' && arg) {
  const r = validateManifest(JSON.parse(await readFile(arg, 'utf8')));
  console.log(r.ok ? 'manifest ok' : 'manifest помилки:\n- ' + r.errors.join('\n- '));
  process.exit(r.ok ? 0 : 1);
} else if (cmd === 'prepare' && arg) {
  const v = validateManifest(JSON.parse(await readFile(arg, 'utf8')));
  if (!v.ok) { console.log('manifest помилки:\n- ' + v.errors.join('\n- ')); process.exit(1); }
  const p = await prepareRun(dirname(arg), v.value);
  for (const r of p.references) console.log(`еталон (${r.role}): ${r.dir} @ ${r.sha}`);
  console.log(`прогін підготовлено: ${p.runDir}`);
} else if (cmd === 'capture' && arg) {
  const v = validateManifest(JSON.parse(await readFile(arg, 'utf8')));
  if (!v.ok) { console.log('manifest помилки:\n- ' + v.errors.join('\n- ')); process.exit(1); }
  const pick = (f: string) => { const i = process.argv.indexOf(f); return i > 0 ? process.argv[i + 1]!.split(',') : undefined; };
  const r = await runCaptureStage({ runDir: dirname(arg), manifest: v.value, roles: pick('--roles'), routeIds: pick('--routes'), viewports: pick('--viewports')?.map(Number), force: process.argv.includes('--force') });
  console.log(`зрізів: ${r.slices}, ключів: ${r.keys}, нестабільних: ${r.unstable.length}, помилок: ${r.failed.length}, заблоковано не-GET: ${r.blockedRequests.length}`);
} else if (cmd === 'catalog-report' && arg) {
  const vp = Number(process.argv[process.argv.indexOf('--viewport') + 1]) || 1440;
  console.log(await writeCatalogReview(join(dirname(resolve(arg)), 'control'), vp));
} else if (cmd === 'freeze' && arg) {
  const v = validateManifest(JSON.parse(await readFile(arg, 'utf8')));
  if (!v.ok) { console.log('manifest помилки:\n- ' + v.errors.join('\n- ')); process.exit(1); }
  const opt = (f: string) => { const i = process.argv.indexOf(f); return i > 0 ? process.argv[i + 1] : undefined; };
  const sw = opt('--sweep')?.split(':').map(Number);
  const sweepRoles = opt('--sweep-roles')?.split(',');
  const r = await runFreezeStage({ runDir: dirname(resolve(arg)), manifest: v.value, holdout: opt('--holdout')?.split(',').map(Number), sweep: process.argv.includes('--no-sweep') ? null : sw || sweepRoles ? { ...(sw ? { from: sw[0]!, to: sw[1]!, step: sw[2]! } : DEFAULT_SWEEP), ...(sweepRoles ? { roles: sweepRoles } : {}) } : undefined, refreeze: process.argv.includes('--refreeze') });
  if (r.status === 'waiting') { console.log(`ЧЕКАЄ: ${r.reason}`); process.exit(2); }
  console.log(`SPEC_FROZEN: Control ${r.controlHash.slice(0, 12)}; ` + Object.entries(r.counts).map(([k, n]) => `${k}=${n}`).join(', '));
} else if (cmd === 'drive' && arg) {
  const v = validateManifest(JSON.parse(await readFile(arg, 'utf8')));
  if (!v.ok) { console.log('manifest помилки:\n- ' + v.errors.join('\n- ')); process.exit(1); }
  const pol = resolveModelPolicy((v.value as { models?: unknown }).models);
  if (!pol.ok) { console.log('models помилки:\n- ' + pol.errors.join('\n- ')); process.exit(1); }
  const num = (f: string, d: number) => { const i = process.argv.indexOf(f); return i > 0 ? Number(process.argv[i + 1]) : d; };
  const runDir = dirname(resolve(arg)); const root = fileURLToPath(new URL('../..', import.meta.url));
  const catalog = JSON.parse(await readFile(join(runDir, 'control', 'catalog.json'), 'utf8')) as { slices: (Catalog['slices'][number] & { dependsOn?: string[] })[] };
  const slices: DriverSlice[] = catalog.slices.map((s) => ({ id: s.id, title: s.id, routes: [s.route], spec: JSON.stringify(s, null, 2), ...(s.dependsOn ? { dependsOn: s.dependsOn } : {}) }));
  const stackBlock = process.argv.includes('--stack') ? process.argv[process.argv.indexOf('--stack') + 1] : undefined;
  const control = join(runDir, 'control'); const target = join(runDir, 'target');
  const flag = (f: string) => { const i = process.argv.indexOf(f); return i > 0 ? process.argv[i + 1] : undefined; };
  const profileName = flag('--profile') ?? (v.value as { profile?: string }).profile;
  if (profileName === undefined) { console.log('потрібен --profile <name> (у manifest поля profile немає)'); process.exit(1); }
  const noReviewer = process.argv.includes('--no-reviewer');
  const evidence: EvidenceSink = { lines: [] };
  const reviewScope: { files?: string[] } = {};
  const reviewer = noReviewer ? undefined : new ClaudeReviewer({ root, context: async () => ({
    diffSummary: reviewScope.files === undefined ? 'різниці немає (target не під git): повний код кандидата в поточній теці; зріз і результати воріт нижче' : 'змінені цим слайсом файли перелічені в обсязі рев\'ю; решта коду поза оцінкою слайса',
    gateEvidence: [...evidence.lines], ...(reviewScope.files === undefined ? {} : { scopeFiles: reviewScope.files }) }) });
  const sliceIds = new Set(slices.map((x) => x.id));
  const skipDirs = skipDirsOf(profileByName(profileName)); const storeDir = join(runDir, 'store');
  if (noReviewer) await new ChainedLog(join(runDir, 'store', 'events.jsonl'), await loadSecrets(control)).append({ runId: v.value.id, type: 'reviewer-disabled', data: { note: 'reviewer вимкнено прапором --no-reviewer: G9 не виконується' } });
  const evaluateSlice = makeEvaluator({ runDir, profileName, ...(reviewer ? { reviewer } : {}), evidence });
  const r = await driveRun({ runDir, manifest: v.value, slices, policy: pol.value, concurrency: num('--parallel', 1), proceedWithBlocked: process.argv.includes('--proceed-with-blocked'), preCheck: !process.argv.includes('--no-pre-check') }, {
    agentFor: (model) => withQualityConfigs(new ClaudeCliAgent({ model, ...(profileByName(profileName).sandbox ? { sandbox: profileByName(profileName).sandbox! } : {}), stateDir: join(runDir, 'store', 'agent'), hookScript: fileURLToPath(new URL('./guard-hook.ts', import.meta.url)),
      allowedTools: ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep'], disallowedTools: ['WebFetch', 'WebSearch'],
      guard: { workspace: target, controlDir: control, controlReadOnlyDirs: [join(control, 'visible')], allowedGlobs: ['**'], deniedGlobs: [], secretGlobs: ['**/.env*', '**/*.pem'] } }), profileByName(profileName), target),
    promptFor: (task) => buildExecutorPrompt(root, stackBlock, task),
    beforeSlice: async (sliceId) => { if (sliceIds.has(sliceId)) await writeBaselineOnce(target, storeDir, sliceId, skipDirs); },
    evaluate: async (_candidateDir, sliceId) => {
      const files = sliceIds.has(sliceId) ? await changedSince(target, storeDir, sliceId, skipDirs) : undefined;
      if (files === undefined) delete reviewScope.files; else reviewScope.files = files;
      return evaluateSlice(sliceId);
    },
    isApproved: fileApprovals(runDir),
    stopRequested: () => access(join(runDir, 'STOP')).then(() => true, () => false),
  });
  console.log(`стан: ${r.state}${r.waitingFor ? `; чекає: ${r.waitingFor}` : ''}`);
  process.exit(r.state === 'STOPPED' ? TERMINAL_STOP : 0);
} else if (cmd === 'inventory' && arg) {
  const v = validateManifest(JSON.parse(await readFile(arg, 'utf8')));
  if (!v.ok) { console.log('manifest помилки:\n- ' + v.errors.join('\n- ')); process.exit(1); }
  const flag = (f: string) => { const i = process.argv.indexOf(f); return i > 0 ? process.argv[i + 1] : undefined; };
  const seeds = flag('--seeds'); const out = flag('--out');
  if (seeds === undefined || out === undefined) { console.log('використання: inventory <manifest.json> --seeds <contexts-seeds.json> --out <тека>'); process.exit(2); }
  const { validateSeeds } = await import('../core/inventory.ts');
  const { runInventoryStage } = await import('./inventory-stage.ts');
  const r = await runInventoryStage({ runDir: dirname(resolve(arg)), manifest: v.value, seeds: validateSeeds(JSON.parse(await readFile(seeds, 'utf8'))), outDir: out });
  console.log(r.summary);
  console.log(r.controlUnchanged ? 'control hash unchanged' : 'control hash CHANGED');
  process.exit(r.controlUnchanged ? 0 : 1);
} else if (cmd === 'catalog-migrate' && arg) {
  const flag = (f: string) => { const i = process.argv.indexOf(f); return i > 0 ? process.argv[i + 1] : undefined; };
  const out = flag('--out');
  if (out === undefined) { console.log('використання: catalog-migrate <live> [--contexts <draft>] [--dep-threshold N] --out <тека>'); process.exit(2); }
  const { runCatalogMigrate, summaryLine } = await import('./catalog-migrate-cli.ts');
  const ctx = flag('--contexts'); const thr = flag('--dep-threshold');
  const r = await runCatalogMigrate(arg, resolve(out), ctx === undefined ? undefined : resolve(ctx), thr === undefined ? undefined : Number(thr));
  console.log(summaryLine(r.report) + ` contextUnits=${r.report.contextUnits}`);
} else if (cmd === 'foundation' && arg) {
  const v = validateManifest(JSON.parse(await readFile(arg, 'utf8')));
  if (!v.ok) { console.log('manifest помилки:\n- ' + v.errors.join('\n- ')); process.exit(1); }
  const flag = (f: string) => { const i = process.argv.indexOf(f); return i > 0 ? process.argv[i + 1] : undefined; };
  const cv2 = flag('--control-v2'); const out = flag('--out'); const tgt = flag('--target');
  const dry = process.argv.includes('--dry-run');
  if (cv2 === undefined || out === undefined || (dry === (tgt !== undefined))) { console.log('використання: foundation <manifest.json> --control-v2 <тека> --out <тека> (--dry-run | --target <тека>)'); process.exit(2); }
  const { runFoundationStage } = await import('./foundation-stage.ts');
  const r = await runFoundationStage({ runDir: dirname(resolve(arg)), manifest: v.value, controlV2: cv2, outDir: out, ...(tgt === undefined ? {} : { target: tgt }) });
  console.log(r.summary); console.log(r.gdLine);
  process.exit(r.gd.status === 'PASS' ? 0 : 1);
} else if (cmd === 'denied-redirects') {
  process.exit(await (await import('./denied-redirects.ts')).main(process.argv.slice(3)));
} else if (cmd === 'plan-cost' && arg) {
  const v = validateManifest(JSON.parse(await readFile(arg, 'utf8')));
  if (!v.ok) { console.log('manifest помилки:\n- ' + v.errors.join('\n- ')); process.exit(1); }
  const i = process.argv.indexOf('--catalog');
  if (i < 0) { console.log('використання: plan-cost <manifest.json> --catalog <catalog.json v2>'); process.exit(2); }
  const { validateCatalogV2 } = await import('../core/units.ts');
  const { planCost } = await import('./plan-cost.ts');
  const cat = validateCatalogV2(JSON.parse(await readFile(process.argv[i + 1]!, 'utf8')));
  if (!cat.ok) { console.log('catalog помилки:\n- ' + cat.errors.join('\n- ')); process.exit(1); }
  const c = await planCost(dirname(resolve(arg)), v.value, cat.value);
  for (const l of c.lines) console.log(l);
  process.exit(c.verdict.verdict === 'START' ? 0 : 1);
} else if (cmd === 'drive2' && (arg === '--help' || arg === '-h')) {
  console.log((await import('./drive2-cli.ts')).DRIVE2_USAGE);
} else if (cmd === 'drive2' && arg) {
  const { runDrive2, parseArgs } = await import('./drive2-cli.ts');
  process.exit(await runDrive2(parseArgs(process.argv.slice(3))));
} else if (cmd === 'calibrate') {
  process.exit(await (await import('./calibrate.ts')).calibrateMain(process.argv.slice(3)));
} else if (cmd === 'run' && arg) {
  const v = validateManifest(JSON.parse(await readFile(arg, 'utf8')));
  if (!v.ok) { console.log('manifest помилки:\n- ' + v.errors.join('\n- ')); process.exit(1); }
  const num = (f: string, d: number) => { const i = process.argv.indexOf(f); return i > 0 ? Number(process.argv[i + 1]) : d; };
  const here = fileURLToPath(import.meta.url); const manifestPath = resolve(arg);
  const stage = process.argv.includes('--stage') ? process.argv[process.argv.indexOf('--stage') + 1]! : 'capture';
  const own = new Set(['--stage', '--stale-sec', '--max-restarts']);
  const rest = process.argv.slice(process.argv.indexOf(arg) + 1).filter((a, i, all) => !own.has(a) && !own.has(all[i - 1] ?? ''));
  const r = await supervise({ stage, cmd: process.execPath, args: [here, stage, manifestPath, ...rest], cwd: dirname(here), storeDir: join(dirname(manifestPath), 'store'), runId: v.value.id,
    staleMs: num('--stale-sec', stage === 'drive2' ? 600 : 300) * 1000, terminalCodes: stage === 'drive2' ? [2] : [], pollMs: 15_000, maxRestarts: num('--max-restarts', 15), env: { CHROME_PATH: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' } });
  console.log(r.ok ? `готово, перезапусків: ${r.restarts}` : `ЗУПИНЕНО: ${r.reason}`);
  process.exit(r.ok ? 0 : 1);
} else if (cmd === 'export') {
  process.exit(await (await import('./export-cli.ts')).main(process.argv.slice(3)));
} else if (cmd === 'gc') {
  process.exit(await (await import('./gc-cli.ts')).main(process.argv.slice(3)));
} else if (cmd === 'selfcheck') {
  const rows = await runSelfCheck(await mkdtemp(join(tmpdir(), 'rf-selfcheck-')));
  for (const r of rows) console.log(`${r.ok && (r.ablation?.ok ?? true) ? 'OK  ' : 'FAIL'} ${r.defect.padEnd(15)} ${r.verdict.padEnd(11)} ${String(r.firstFail).padEnd(5)}${r.ablation ? ` вимкнули ${r.ablation.disabled.join('+')} → ${r.ablation.verdict}` : ''}`);
  process.exit(rows.every((r) => r.ok && (r.ablation?.ok ?? true)) ? 0 : 1);
} else if (cmd === 'status' && arg) {
  process.exit(await statusCli(arg));
} else if (cmd === 'viewer' && arg) {
  const v = await startViewer(arg, new URL('../../viewer', import.meta.url).pathname, Number(process.argv[4] ?? 4173));
  console.log(`переглядач: ${v.url}  (Store: ${arg}, лише читання)`);
} else {
  console.log([
    'rewrite-factory',
    '  validate-manifest <file.json>   перевірити RunManifest',
    '  prepare <manifest.json>         теки прогону + чиста копія оригіналу на закріпленому SHA',
    '  capture <manifest.json> [--roles a,b] [--routes x,y] [--viewports 1440]   вхід по ролях, знімок еталона двічі (A/A), чернетка каталогу',
    '  freeze <manifest.json> [--holdout a,b] [--sweep from:to:step | --no-sweep] [--sweep-roles r1,r2] [--refreeze]   SPEC_FROZEN: після підтвердження каталогу складає Control (закриті ширини, тести, обміни); без control/exchanges-plan.json лише чернетка плану',
    '  drive <manifest.json> [--profile name] [--no-reviewer] [--parallel N] [--stack name] [--proceed-with-blocked]   стадії SCAFFOLD..RELEASE_REVIEW: зрізи з виконавцем і ескалацією моделі; людські стани не проходить\n    (зупинка: файл STOP у теці прогону; підтвердження: control/approvals.json)\n  run <manifest.json> [--stage capture|drive|drive2] [--stale-sec 300 (drive2: 600)] [--max-restarts 15]   запуск під наглядачем: сам лікує зависання (вбиває і відновлює з місця зупинки)',
    '  inventory <manifest.json> --seeds <seeds.json> --out <тека>   інвентар оригіналу, чернетки mapping/contexts, класифікація тестів (Control не змінюється)',
    '  catalog-migrate <live> [--contexts <draft>] [--dep-threshold N] --out <тека>   каталог v1 → v2 з інваріантом ключів',
    '  foundation <manifest.json> --control-v2 <тека> --out <тека> (--dry-run | --target <тека>)   механічне перенесення без LLM і ворота схеми',
    '  denied-redirects <runDir> [--control <тека>]   куди оригінал веде роль із expect: denied: control/denied-redirects.json для foundation (потрібен живий еталон)',
    '  plan-cost <manifest.json> --catalog <catalog.json>   прогноз часу p50/p90 і verdict START|REFUSE',
    '  drive2 <manifest.json> [--profile n] [--control <тека>] [--units a,b] [--fake-agent] [--no-reviewer] [--proceed-with-blocked] [--v4 --deadline <ISO> --agents N --evals M]   драйвер v2: стадії, DAG одиниць, пули, MATRIX і кластери (drive2 --help: усі прапорці)\n    (зупинка: файл STOP у теці прогону)',
    '  status <runDir>                 стан драйвера v2 текстом: стадія, лічильники, таблиця одиниць (лише читання)',
    '  calibrate [--real] [--keep]     повний цикл на мініпроєкті-еталоні; без чинного calibration.json drive2 не стартує (--skip-calibration лише для фікстур)',
    '  viewer <storeDir> [port]        показати результати зі Store у браузері (лише читання)',
    '  selfcheck                       постійний набір самоперевірки (потрібен Chrome)',
  ].join('\n'));
}
