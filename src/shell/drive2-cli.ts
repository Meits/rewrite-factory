import { AsyncLocalStorage } from 'node:async_hooks';
import { access, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChainedLog } from '../adapters/chain-log.ts';
import { ClaudeCliAgent, killAllAgents } from '../adapters/claude-cli.ts';
import { ClaudeReviewer } from '../adapters/claude-reviewer.ts';
import { FakeAgent, FAKE_PROFILE } from '../adapters/fake-agent.ts';
import { GitWorkspacePort } from '../adapters/git-workspace.ts';
import { BuildSlots } from '../adapters/build-slots.ts';
import { cloneCachedDeps } from '../adapters/stack-runner.ts';
import { failuresFromResults } from '../core/cluster.ts';
import { resolveModelPolicy } from '../core/escalation.ts';
import { validateManifest } from '../core/manifest.ts';
import { GATE_ORDER_V2, GATE_ORDER_V4, buildGates, buildGatesV2 } from '../gates/gates.ts';
import { buildGM } from '../gates/mapping.ts';
import { buildGO } from '../gates/ownership.ts';
import type { Gate } from '../core/pipeline.ts';
import type { GateCtx, TargetProfile } from '../gates/context.ts';
import { skipDirsOf } from '../gates/context.ts';
import { LARAVEL_ANGULAR, withApprovedExemptions } from '../profiles/laravel-angular.ts';
import { dockerSchemaSnapshotter } from '../adapters/pg-schema.ts';
import { readdir } from 'node:fs/promises';
import { makeEvaluator, profileByName, withQualityConfigs, type EvidenceSink } from './compose.ts';
import { checkApproval, loadControlV2, unitScopeOf, type CatalogV2Approval } from './control-v2.ts';
import { TERMINAL_STOP } from './supervisor.ts';
import { driveRunV2, type DriverV2Deps, type MatrixResult, type UnitTask } from './driver-v2.ts';
import { fileApprovals } from './driver.ts';
import { runFoundationStage } from './foundation-stage.ts';
import { planCost } from './plan-cost.ts';
import { buildUnitPrompt, pageCheckCommands, pageFactsV4, selfCheckCommandFor, type UnitPromptKind } from './prompts.ts';
import { routeEntryOf } from '../profiles/pairs/nextjs__laravel-angular/routes.ts';
import { contextEndpoints, existingOwns, referenceDown, referenceStartCommand } from './v4-support.ts';
import { evaluatorV2, MATRIX_ID, MAIN_CHECK_ID, HOLDOUT_ID } from './unit-eval.ts';
import { loadControlJson } from './drive2-support.ts';
import { calibrationOk } from './calibrate.ts';
import { runExport } from './export.ts';
import { reapOrphans } from './orphans.ts';
import type { DeviationEntry } from './requests-stage.ts';

const slug = (s: string): string => s.replace(/[^\w.-]/g, '_');
const PROMPT_KIND: Readonly<Record<UnitTask['kind'], UnitPromptKind | undefined>> = {
  context: 'context', route: 'route', 'shared-ui': 'shared-ui', 'cluster-fix': 'cluster-fix', integration: 'integration-area', fulfil: 'fulfil', foundation: undefined,
};

export const DRIVE2_USAGE = [
  'drive2 <manifest.json> [прапорці]',
  '  --profile <name>           профіль цілі (laravel13-angular19)',
  '  --stack <name>             стековий блок промпта',
  '  --control <тека>           Control v2 (за замовчуванням <runDir>/control)',
  '  --units a,b                лише ці одиниці і їхні залежності; стадії після BUILD не виконуються',
  '  --agents N --evals M       паралельні виконавці й оцінки (у v4 мають перевагу над manifest.concurrency)',
  '  --v4                       режим v4: вертикальні сторінки, борги, parked, стіна, INTEGRATION без MATRIX/CLUSTERS',
  '  --deadline <ISO>           лише з --v4: за 55 хв до нього нові сторінки не стартують, далі INTEGRATION',
  '  --pilot <n>                лише з --v4: спершу n сторінок (найменша, медіанна, найбільша), типово 3; 0 вимикає. Масова роздача після прийняття всіх пілотних',
  '  --fake-agent | --light-gates   без Claude/Chrome/Docker (лише G0, GO, GM)',
  '  --no-reviewer  --no-pre-check  --proceed-with-blocked  --skip-calibration',
  '  --pre-check                лише з --v4: оцінка сторінки до першого раунду (за замовчуванням у v4 вимкнена: на заглушці це зайва оцінка)',
  '  Зупинка: файл STOP у теці прогону або SIGTERM. v4 без відповіді оригіналу завершується з кодом 2.',
].join('\n');

export interface Drive2Args { readonly manifestPath: string; readonly flags: ReadonlyMap<string, string | true> }

export function parseArgs(argv: readonly string[]): Drive2Args {
  const [manifestPath, ...rest] = argv;
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith('--')) continue;
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith('--')) { flags.set(a, next); i++; } else flags.set(a, true);
  }
  if (manifestPath === undefined) throw new Error('потрібен шлях до manifest.json');
  return { manifestPath, flags };
}

/** Складає залежності драйвера v2 з файлів прогону. `--fake-agent` = без Claude, Chrome і Docker: ворота лише GO, GM і G0. */
export async function runDrive2(args: Drive2Args, deps0: { referenceDown?: typeof referenceDown } = {}): Promise<number> {
  const flag = (f: string): string | undefined => { const v = args.flags.get(f); return typeof v === 'string' ? v : undefined; };
  const has = (f: string): boolean => args.flags.has(f);
  const v = validateManifest(JSON.parse(await readFile(args.manifestPath, 'utf8')));
  if (!v.ok) { console.log('manifest помилки:\n- ' + v.errors.join('\n- ')); return 1; }
  const manifest = v.value;
  const pol = resolveModelPolicy((manifest as { models?: unknown }).models);
  if (!pol.ok) { console.log('models помилки:\n- ' + pol.errors.join('\n- ')); return 1; }
  const runDir = dirname(resolve(args.manifestPath));
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const controlDir = flag('--control') !== undefined ? resolve(flag('--control')!) : join(runDir, 'control');
  const fake = has('--fake-agent');
  // Легкі ворота (G0/GO/GM) без Chrome і Docker: для фейкового агента і для калібрування зі справжнім виконавцем.
  const light = fake || has('--light-gates');
  const profileName = flag('--profile') ?? (manifest as { profile?: string }).profile;
  if (!light && profileName === undefined) { console.log('потрібен --profile <name> (у manifest поля profile немає)'); return 1; }
  const generators = manifest.generators ?? 'nextjs__laravel-angular';
  // D6 затверджено людиною: дослівні `**/*.sql` дозволені лише в парі з генераторами nextjs__laravel-angular.
  const profile: TargetProfile = light ? FAKE_PROFILE : (() => {
    const p = profileByName(profileName!);
    return p.name === LARAVEL_ANGULAR.name && generators === 'nextjs__laravel-angular' ? withApprovedExemptions(LARAVEL_ANGULAR, { d6SqlCopy: true }) : p;
  })();
  const v4 = has('--v4');
  const deadlineRaw = flag('--deadline');
  const deadlineMs = deadlineRaw === undefined ? undefined : Date.parse(deadlineRaw);
  if (deadlineRaw !== undefined && Number.isNaN(deadlineMs)) { console.log(`--deadline «${deadlineRaw}»: потрібен ISO-час, наприклад 2026-12-22T21:00:00+02:00`); return 1; }
  if (deadlineRaw !== undefined && !v4) { console.log('--deadline діє лише з --v4'); return 1; }
  // Оригінал перевіряється до будь-якої роботи: тихого переходу на заморожений запис у v4 немає.
  if (v4 && !light) {
    const down = await (deps0.referenceDown ?? referenceDown)(manifest.reference.baseUrl);
    if (down !== null) {
      console.log(`v4 не стартує: ${down}\nЗапусти закріплену копію оригіналу (лише читання):\n  ${referenceStartCommand(runDir, manifest.reference.baseUrl, manifest.sources[0]?.path)}`);
      return 2;
    }
  }
  const cv = await loadControlV2(controlDir, { v4 });
  const target = join(runDir, 'target'); const storeDir = join(runDir, 'store');
  const als = new AsyncLocalStorage<{ files: string[]; evidence: EvidenceSink }>();

  const noReviewer = light || has('--no-reviewer');
  const reviewer = noReviewer ? undefined : new ClaudeReviewer({ root, context: async () => {
    const s = als.getStore();
    return { diffSummary: 'змінені цією одиницею файли перелічені в обсязі рев\'ю; решта коду поза оцінкою одиниці', gateEvidence: [...(s?.evidence.lines ?? [])], scopeFiles: s?.files ?? [] };
  } });
  if (!light && noReviewer) await new ChainedLog(join(storeDir, 'events.jsonl')).append({ runId: manifest.id, type: 'reviewer-disabled', data: { note: 'reviewer вимкнено прапором --no-reviewer: G9 не виконується' } });

  const gates: Gate<GateCtx>[] = light ? [buildGates().find((g) => g.id === 'G0')!, buildGO(), buildGM()] : buildGatesV2();
  const expected = light ? ['G0', 'GO', 'GM'] : [...(v4 ? GATE_ORDER_V4 : GATE_ORDER_V2), ...(reviewer === undefined ? [] : ['G9'])];
  // GD: схема, яку кандидат створює міграціями `api/database/sql/*.sql` на порожній БД; контейнер піднімається при першому знімку.
  let snap: ReturnType<typeof dockerSchemaSnapshotter> | undefined;
  const schemaOf = async (ctx: GateCtx): Promise<string> => {
    const dir = join(ctx.candidateDir, 'api', 'database', 'sql');
    const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith('.sql')).sort();
    snap ??= dockerSchemaSnapshotter();
    return snap.snapshot(await Promise.all(names.map(async (n) => ({ name: n, sql: await readFile(join(dir, n), 'utf8') }))));
  };
  const num = (f: string, d: number): number => { const x = flag(f); return x === undefined ? d : Number(x); };
  // У v4 явні прапорці мають перевагу над manifest.concurrency: паралельність підбирається під машину.
  const pools = v4 && (has('--agents') || has('--evals')) ? { agents: num('--agents', manifest.concurrency?.agents ?? 4), evals: num('--evals', manifest.concurrency?.evals ?? 2) } : manifest.concurrency ?? { agents: num('--agents', 4), evals: num('--evals', 2) };
  const slots = light ? undefined : new BuildSlots({ repo: target, root: join(runDir, 'scratch'), evals: pools.evals, mainIds: [MAIN_CHECK_ID, MATRIX_ID, HOLDOUT_ID] });
  const depCache = join(runDir, 'cache', 'deps');
  const evaluator = makeEvaluator({ runDir, controlDir, profile, ...(slots ? { slots } : {}), ...(reviewer ? { reviewer } : {}), gates, expected, v2: evaluatorV2(cv, { ...(light ? {} : { schemaOf }), v4 }) });
  const port = new GitWorkspacePort(target, join(runDir, 'work'), light || profile.components === undefined ? {} : { afterOpen: async (dir) => { await cloneCachedDeps(dir, profile.components!, depCache); } });
  /** Завершена одиниця: scratch видаляється цілком (старі `build` теж), у робочій копії лишається код і гілка без залежностей. */
  const releaseUnit = async (unitId: string): Promise<void> => {
    await rm(join(runDir, 'scratch', slug(unitId)), { recursive: true, force: true });
    for (const c of profile.components ?? []) if (c.deps !== undefined) await rm(join(runDir, 'work', slug(unitId), c.dir, c.deps.dir), { recursive: true, force: true });
  };
  const assertionsOf = new Map((JSON.parse(await readFile(join(controlDir, 'tests.json'), 'utf8').catch(() => '[]')) as { id: string; assertions: number }[]).map((t) => [t.id, t.assertions]));
  const unitIds = new Set(cv.catalog.units.map((u) => u.id));
  const approvalsOf = async (): Promise<{ catalogV2?: CatalogV2Approval }> => loadControlJson(join(controlDir, 'approvals.json'));

  const evalAt = async (unitId: string, dir: string, extra: { changedFiles?: () => Promise<readonly string[]>; onProgress?: Parameters<typeof evaluator>[2] extends infer E ? (E extends { onProgress?: infer P } ? P : never) : never }) => {
    const evidence: EvidenceSink = { lines: [] };
    const files = extra.changedFiles === undefined ? [] : [...await extra.changedFiles()];
    return als.run({ files, evidence }, () => evaluator(unitId, dir, { scratchDir: join(runDir, 'scratch', slug(unitId)), evidence, ...extra }));
  };
  const componentOf: NonNullable<DriverV2Deps['componentOf']> = (r) => profile.componentOf?.({ ...(r.file === undefined ? {} : { file: r.file }), ...(r.hostTag === undefined ? {} : { hostTag: r.hostTag }) })
    ?? (r.unitId.startsWith('context:') ? r.unitId : r.gate === 'GR' ? 'context:identity-access' : undefined);

  // SIGTERM/SIGINT: гасимо групи виконавців і просимо драйвер зупинитися, щоб він записав стан; запасний вихід, якщо оцінка зависла.
  let stopping = false;
  const onSignal = (sig: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    console.log(`${sig}: гасимо виконавців (${killAllAgents()} груп), стан буде збережено`);
    setTimeout(() => process.exit(TERMINAL_STOP), 30_000).unref();
  };
  const sigs = ['SIGTERM', 'SIGINT'] as const;
  for (const sg of sigs) process.on(sg, onSignal);

  // Список ендпоінтів контекстів один на прогін: сторінки бачать, що вже є в api на main.
  let endpoints: string[] = [];
  if (v4 && !light) {
    const r = await contextEndpoints(join(target, 'api'));
    endpoints = r.endpoints;
    if (r.error !== undefined) { console.log(r.error); await new ChainedLog(join(storeDir, 'events.jsonl')).append({ runId: manifest.id, type: 'route_list_failed', data: { error: r.error } }); }
  }

  const costGate = async (): Promise<string | null> => { const c = await planCost(runDir, manifest, cv.catalog); return c.verdict.verdict === 'REFUSE' ? c.verdict.reason : null; };
  const deps: DriverV2Deps = {
    agentFor: (model, dir) => {
      if (fake) return new FakeAgent();
      const stateDir = join(storeDir, 'agent', slug(dir.split('/').at(-1) ?? 'unit'));
      return withQualityConfigs(new ClaudeCliAgent({ model, ...(profile.sandbox ? { sandbox: profile.sandbox } : {}), stateDir, hookScript: fileURLToPath(new URL('./guard-hook.ts', import.meta.url)),
        allowedTools: ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep'], disallowedTools: ['WebFetch', 'WebSearch'],
        guard: { workspace: dir, controlDir, controlReadOnlyDirs: [join(controlDir, 'visible')], allowedGlobs: ['**'], deniedGlobs: [], secretGlobs: ['**/.env*', '**/*.pem'] } }), profile, dir);
    },
    workspace: port,
    ...(light ? {} : { releaseUnit }),
    evaluate: (unitId, dir, extra) => evalAt(unitId, dir, extra),
    matrix: async (_only, onProgress): Promise<MatrixResult> => {
      const ws = await port.open(MATRIX_ID, { fresh: true });
      const ev = await evalAt(MATRIX_ID, ws.dir, { onProgress });
      return { verdict: ev.verdict, sha: ev.sha, results: ev.results, failures: failuresFromResults(MATRIX_ID, ev.results, componentOf) };
    },
    fastCheck: async (ws) => {
      if (light) return { ok: true, evidence: ['light: швидка перевірка main пропущена'] };
      const ev = await evalAt(MAIN_CHECK_ID, ws.dir, {});
      return { ok: ev.verdict === 'ACCEPTED', evidence: ev.results.filter((r) => r.status !== 'PASS').flatMap((r) => [`${r.gate} ${r.status}`, ...r.evidence.slice(0, 5)]) };
    },
    promptFor: async (t) => {
      const unit = cv.catalog.units.find((u) => u.id === (t.ownerId ?? t.unitId))!;
      const page = v4 && unit.kind === 'route' && t.kind === 'route';
      if (fake) return JSON.stringify({ unitId: t.unitId, owns: t.owns, sources: unitScopeOf(unit, cv.mapping).sources });
      const kind = page ? 'page' : PROMPT_KIND[t.kind];
      if (kind === undefined) throw new Error(`для одиниці виду ${t.kind} промпту немає: вона не йде до виконавця`);
      return buildUnitPrompt(root, kind, flag('--stack'), {
        unitId: t.unitId, title: t.unitId, owns: t.owns, spec: t.spec, ...(page ? {} : { selfCheckCommand: selfCheckCommandFor(root, t.ownerId ?? t.unitId, light, profileName) }), ...(t.feedback === undefined ? {} : { feedback: t.feedback }),
        facts: { sources: unitScopeOf(unit, cv.mapping).sources.slice(0, 300), ...(unit.kind === 'context' ? { 'тести для переносу (id:мінімум тверджень)': unit.tests.map((id) => `${id}:${assertionsOf.get(id) ?? 1}`) } : {}), ...(t.cluster === undefined ? {} : { кластер: t.cluster.id, збоїв: String(t.cluster.failures.length) }),
          ...(t.requests === undefined ? {} : { 'Запити до власника': [...t.requests] }),
          ...(page && unit.kind === 'route' ? { ...pageFactsV4({ routeId: unit.routeId, entryFile: routeEntryOf(unit.entryRoute ?? unit.route).file, entryClass: routeEntryOf(unit.entryRoute ?? unit.route).cls, owns: t.owns, contextEndpoints: endpoints, checkCommands: pageCheckCommands(existingOwns(t.workspaceDir, t.owns)) }), ...(t.debt === undefined ? {} : { Борг: [...t.debt] }) } : {}) },
      });
    },
    foundation: async (dir) => { if (!light) await runFoundationStage({ runDir, manifest, controlV2: cv.dir, outDir: join(runDir, 'scratch', 'foundation-out'), target: dir }); },
    preflight: async () => {
      const bad = checkApproval(cv, (await approvalsOf()).catalogV2);
      return bad ?? (light ? null : await costGate());
    },
    forecast: costGate,
    ownerOf: (c) => (unitIds.has(c) ? c : unitIds.has(`context:${c}`) ? `context:${c}` : undefined),
    componentOf,
    isApproved: (sha) => (light ? Promise.resolve(true) : fileApprovals(runDir)('RELEASE_REVIEW', sha)),
    approvedDeviations: async () => {
      const a = JSON.parse(await readFile(join(runDir, 'control', 'approvals.json'), 'utf8').catch(() => '{}')) as { deviations?: DeviationEntry[] };
      return Array.isArray(a.deviations) ? a.deviations : [];
    },
    approvedGitSha: async () => {
      const a = JSON.parse(await readFile(join(runDir, 'control', 'approvals.json'), 'utf8').catch(() => '{}')) as { release?: { gitSha?: string } };
      return a.release?.gitSha;
    },
    ...(manifest.export === undefined ? {} : {
      exportRelease: (sha: string) => runExport({ runDir, to: manifest.export!.dir, gitSha: sha, profile }),
      exportDirFree: () => readdir(manifest.export!.dir).then((l) => l.length === 0, () => true),
    }),
    ...(light ? {} : { reapOrphans: () => reapOrphans(runDir) }),
    stopRequested: () => (stopping ? Promise.resolve(true) : access(join(runDir, 'STOP')).then(() => true, () => false)),
    sleep: (ms) => (stopping ? Promise.resolve() : new Promise<void>((res) => setTimeout(res, ms))),
    // Фейковий агент токенів не витрачає; --skip-calibration лише для прогонів фікстур.
    calibrated: () => (fake || has('--skip-calibration') ? Promise.resolve(null) : calibrationOk(root)),
  };
  const only = flag('--units')?.split(',');
  const pilot = num('--pilot', 3);
  if (!Number.isInteger(pilot) || pilot < 0) { console.log(`--pilot «${flag('--pilot')}»: потрібне ціле ≥ 0`); return 1; }
  if (has('--pilot') && !v4) { console.log('--pilot діє лише з --v4'); return 1; }
  let r: Awaited<ReturnType<typeof driveRunV2>>;
  try { r = await driveRunV2({
    runDir, manifest, catalog: cv.catalog, policy: pol.value, pools,
    proceedWithBlocked: has('--proceed-with-blocked'), preCheck: v4 ? has('--pre-check') : !has('--no-pre-check'), workspaceExclude: [...[...skipDirsOf(profile)].map((d) => `${d}/`), ...(profile.toolCaches ?? [])],
    ...(v4 ? { v4: true, pilot } : {}), ...(deadlineMs === undefined ? {} : { deadlineMs }),
    ...(only === undefined ? {} : { onlyUnits: only }), ...(fake ? { transientPauseMs: 0, heartbeatMs: 3_600_000 } : {}),
  }, deps); } finally { for (const sg of sigs) process.off(sg, onSignal); await snap?.close(); }
  console.log(`стан: ${r.stage === 'DONE' ? 'DONE' : r.state}; стадія: ${r.stage}${r.waitingFor ? `; чекає: ${r.waitingFor}` : ''}`);
  return r.state === 'STOPPED' ? TERMINAL_STOP : 0;
}
