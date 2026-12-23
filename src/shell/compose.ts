import { readdirSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { validateManifest } from '../core/manifest.ts';
import { parseExceptions } from '../core/threshold.ts';
import { hashTreeMemo } from '../adapters/fs-tree.ts';
import { dockerPostgres } from '../adapters/docker-postgres.ts';
import { buildGates, GATE_ORDER } from '../gates/gates.ts';
import { g9Review } from '../gates/review.ts';
import { evaluateCandidate, type Evaluation } from './evaluate.ts';
import { LARAVEL_ANGULAR } from '../profiles/laravel-angular.ts';
import type { Gate } from '../core/pipeline.ts';
import type { Catalog } from '../core/catalog.ts';
import { evaluationDeadlineMs, type Control, type GateCtx, type TargetProfile, type V2Input } from '../gates/context.ts';
import type { PipelineProgress } from '../core/pipeline.ts';
import type { BuildSlots } from '../adapters/build-slots.ts';
import type { DatabaseProvider } from '../ports/database.ts';
import type { Reviewer } from '../ports/reviewer.ts';
import type { CodeAgent } from '../ports/code-agent.ts';

/** Новий стек = новий файл профілю і рядок тут. */
const PROFILES: Readonly<Record<string, TargetProfile>> = {
  [LARAVEL_ANGULAR.name]: LARAVEL_ANGULAR,
};

export const knownProfiles = (): readonly string[] => Object.keys(PROFILES);

export function profileByName(name: string): TargetProfile {
  const p = PROFILES[name];
  if (p === undefined) throw new Error(`невідомий профіль «${name}»; відомі: ${knownProfiles().join(', ')}`);
  return p;
}

async function readJson(dir: string, file: string): Promise<unknown> {
  let text: string;
  try { text = await readFile(join(dir, file), 'utf8'); } catch (e) { throw new Error(`control/${file}: не прочитано (${(e as Error).message})`); }
  try { return JSON.parse(text); } catch { throw new Error(`control/${file}: не валідний JSON`); }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Читає те, що записав buildControl/freeze. Відсутній чи зіпсований файл = помилка з його іменем, підстановок немає. */
export async function loadControl(controlDir: string, today: string, adaptCatalog?: (raw: unknown) => Catalog): Promise<Control> {
  const dir = resolve(controlDir);
  const m = validateManifest(await readJson(dir, 'manifest.json'));
  if (!m.ok) throw new Error('control/manifest.json: ' + m.errors.join('; '));
  const catalogRaw = await readJson(dir, 'catalog.json');
  const catalog = adaptCatalog === undefined ? catalogRaw : adaptCatalog(catalogRaw);
  if (!isObj(catalog) || !Array.isArray(catalog.slices) || typeof catalog.version !== 'number') throw new Error('control/catalog.json: очікується {version, slices[]}');
  const thresholds = await readJson(dir, 'thresholds.json');
  if (!isObj(thresholds)) throw new Error('control/thresholds.json: очікується обʼєкт');
  const ex = parseExceptions(await readJson(dir, 'exceptions.json'));
  if (!ex.ok) throw new Error('control/exceptions.json: ' + ex.errors.join('; '));
  const holdout = await readJson(dir, 'holdout.json');
  if (!isObj(holdout) || !Array.isArray(holdout.viewports) || !holdout.viewports.every((n) => typeof n === 'number')) throw new Error('control/holdout.json: очікується {viewports: number[]}');
  const sweep = await readJson(dir, 'sweep.json');
  if (sweep !== null && !(isObj(sweep) && typeof sweep.from === 'number' && typeof sweep.to === 'number' && typeof sweep.step === 'number')) throw new Error('control/sweep.json: очікується null або {from,to,step}');
  const unstableRaw = await readFile(join(dir, 'unstable-structure.json'), 'utf8').then((t) => JSON.parse(t) as unknown, () => null);
  if (unstableRaw !== null && !(isObj(unstableRaw) && Array.isArray(unstableRaw.keys) && unstableRaw.keys.every((k) => typeof k === 'string'))) throw new Error('control/unstable-structure.json: очікується {keys: string[]}');
  return {
    dir, manifest: m.value, catalog: catalog as unknown as Catalog, thresholds: thresholds as unknown as Control['thresholds'], exceptions: ex.value,
    holdoutViewports: holdout.viewports as number[], ...(unstableRaw !== null ? { structUnstable: (unstableRaw as { keys: string[] }).keys } : {}), ...(sweep === null ? {} : { sweep: sweep as unknown as NonNullable<Control['sweep']> }), today,
  };
}

/** Паролі облікових записів: лише для маскування журналів, у GateCtx не потрапляють. Файлу немає = порожньо (прогін без логінів). */
export async function loadSecrets(controlDir: string): Promise<string[]> {
  let raw: string;
  try { raw = await readFile(join(controlDir, 'private', 'accounts.json'), 'utf8'); } catch { return []; }
  let list: unknown;
  try { list = JSON.parse(raw); } catch { throw new Error('control/private/accounts.json: не валідний JSON'); }
  if (!Array.isArray(list)) throw new Error('control/private/accounts.json: очікується масив');
  return list.flatMap((a) => (isObj(a) && typeof a.password === 'string' && a.password !== '' ? [a.password] : []));
}

/** Що бачить рецензент про попередні ворота цього прогону (приховані ворота G8/GS не входять). */
export interface EvidenceSink { lines: string[] }
const HIDDEN_FROM_REVIEWER = new Set(['G8', 'GS']);

export interface EvaluatorOptions {
  readonly runDir: string;
  /** Каталог Control; за замовчуванням `<runDir>/control`. */
  readonly controlDir?: string;
  readonly profileName?: string;
  /** Для тестів і нестандартних запусків: має перевагу над реєстром. */
  readonly profile?: TargetProfile;
  readonly reviewer?: Reviewer;
  readonly databaseProvider?: DatabaseProvider;
  readonly evidence?: EvidenceSink;
  readonly today?: string;
  readonly gates?: readonly Gate<GateCtx>[];
  readonly expected?: readonly string[];
  /** Режим v2: одиниці каталогу v2, класифікація збоїв, дедлайн оцінки. */
  readonly v2?: EvaluatorV2;
  readonly onProgress?: (e: PipelineProgress) => void;
  /** Постійні слоти збірки: G2 збирає в слоті, і залежності переживають між оцінками. Без поля кожна оцінка збирає в `scratchDir/build` з нуля. */
  readonly slots?: BuildSlots;
}

/** Синтетичні акаунти ролей для воріт лежать у control/private/seed-*.sql і застосовуються після дампа. */
export function seedFiles(controlDir: string): string[] {
  try { return readdirSync(join(controlDir, 'private')).filter((f) => /^seed-.*\.sql$/.test(f)).sort().map((f) => join(controlDir, 'private', f)); } catch { return []; }
}

export interface EvalScope { readonly control: Control; readonly expected: readonly string[]; readonly requireAllTests: boolean; readonly testIds?: readonly string[]; readonly exchangeIds?: readonly string[]; readonly advisory?: readonly string[];
  /** Звідки ціль бере API: `reference` для сторінок (route/shared-ui), без поля весь стек кандидата. Значення ставить побудова області одиниці. */
  readonly apiFrom?: 'reference' | 'candidate';
  readonly liveReference?: boolean; readonly v4?: boolean }

/** Область й вхід воріт v2 для одиниці каталогу v2; будує composition-root з файлів control-v2. */
export interface UnitEvalSetup { readonly scope: EvalScope; readonly v2?: V2Input }

export interface EvaluatorV2 {
  readonly unitSetup: (unitId: string, control: Control, full: readonly string[]) => UnitEvalSetup;
  /** Каталог v2 → v1-вигляд, яким читають ворота G5/G6/G7/GA. */
  readonly adaptCatalog: (raw: unknown) => Catalog;
}

/**
 * Область оцінки за ідентифікатором: scaffold = збірка й якість; слайс = лише його зріз каталогу без контракту API
 * (контракт і повнота тестів вимагаються на INTEGRATION); INTEGRATION і HOLDOUT = повний набір.
 */
export function scopeFor(sliceId: string, control: Control, full: readonly string[]): EvalScope {
  if (sliceId === 'scaffold') return { control, expected: full.filter((g) => ['G0', 'G1', 'G2', 'GQ', 'G9'].includes(g)), requireAllTests: false };
  if (sliceId === 'integration' || sliceId === 'holdout') return { control, expected: full, requireAllTests: true };
  const slice = control.catalog.slices.find((s) => s.id === sliceId);
  if (slice === undefined) throw new Error(`невідомий слайс ${sliceId}: його немає в control/catalog.json`);
  const scoped: Control = { ...control, catalog: { ...control.catalog, slices: [slice] } };
  const inSweep = control.sweep !== undefined && (control.sweep.roles === undefined || control.sweep.roles.some((r) => sliceId.startsWith(`${r}.`)));
  return { control: scoped, expected: full.filter((g) => g !== 'G4' && (g !== 'GS' || inSweep)), requireAllTests: false };
}

/** Що можна перевизначити для однієї оцінки: уся решта береться з runDir. Без цього паралельні оцінки ділили б знімок доказів і каталог. */
export interface EvalExtra {
  readonly scratchDir?: string;
  /** Власний приймач доказів оцінки; без нього береться o.evidence, спільний для всіх викликів. */
  readonly evidence?: EvidenceSink;
  /** Файли, змінені одиницею відносно бази (для GO); без поля GO бере зміни зі списку воріт одиниці. */
  readonly changedFiles?: () => Promise<readonly string[]>;
  readonly onProgress?: (e: PipelineProgress) => void;
}

export function makeEvaluator(o: EvaluatorOptions): (unitId: string, candidateDir?: string, extra?: EvalExtra) => Promise<Evaluation> {
  const runDir = resolve(o.runDir);
  const profileBase = o.profile ?? (o.profileName !== undefined ? profileByName(o.profileName) : undefined);
  if (profileBase === undefined) throw new Error('потрібен profileName або profile');
  const controlDir = o.controlDir !== undefined ? resolve(o.controlDir) : join(runDir, 'control');
  const profile: TargetProfile = profileBase.database === undefined ? profileBase
    : { ...profileBase, database: { ...profileBase.database, dumpPath: join(runDir, 'dump', 'test.dump'), seedSql: seedFiles(controlDir) } };
  const gates: Gate<GateCtx>[] = [...(o.gates ?? buildGates())];
  if (o.reviewer !== undefined) gates.push(g9Review(o.reviewer));
  const expected = o.expected ?? (o.reviewer !== undefined ? [...GATE_ORDER, 'G9'] : [...GATE_ORDER]);
  const recordedFor = (sink: EvidenceSink | undefined): readonly Gate<GateCtx>[] => (sink === undefined ? gates : gates.map((g): Gate<GateCtx> => ({
    id: g.id,
    async run(ctx, sha) {
      const r = await g.run(ctx, sha);
      const rr = r as { status?: unknown; evidence?: unknown };
      if (!HIDDEN_FROM_REVIEWER.has(g.id) && typeof rr.status === 'string') sink.lines.push(`${g.id}: ${rr.status}${Array.isArray(rr.evidence) ? ' — ' + rr.evidence.slice(0, 5).join('; ') : ''}`);
      return r;
    },
  })));

  let base: Promise<{ control: Control; hash: string; secrets: string[] }> | undefined;
  const load = (): Promise<{ control: Control; hash: string; secrets: string[] }> => base ??= (async () => {
    const control = await loadControl(controlDir, o.today ?? new Date().toISOString().slice(0, 10), o.v2?.adaptCatalog);
    return { control, hash: await hashTreeMemo(control.dir), secrets: await loadSecrets(control.dir) };
  })();
  const dbProvider = o.databaseProvider ?? (profile.database !== undefined ? dockerPostgres() : undefined);

  return async (sliceId, candidateDir, extra = {}) => {
    const sink = extra.evidence ?? o.evidence;
    const loaded = await load();
    const { hash, secrets } = loaded;
    const setup: UnitEvalSetup = o.v2 !== undefined ? o.v2.unitSetup(sliceId, loaded.control, expected) : { scope: scopeFor(sliceId, loaded.control, expected) };
    const scope = setup.scope;
    const control = scope.control;
    if (sink !== undefined) sink.lines.length = 0;
    const scratchDir = extra.scratchDir ?? join(runDir, 'scratch', sliceId.replace(/[^\w.-]/g, '_'));
    await mkdir(scratchDir, { recursive: true });
    const lease = o.slots?.lease(sliceId);
    const ctx: GateCtx = {
      control, candidateDir: candidateDir ?? join(runDir, 'target'), sourceDirs: control.manifest.sources.map((s) => join(runDir, 'reference-src', basename(s.path))),
      profile, controlHashBefore: hash, depCacheDir: join(runDir, 'cache', 'deps'), scratchDir, ...(lease === undefined ? {} : { slotLease: lease }), state: { captures: new Map() }, requireAllTests: scope.requireAllTests, ...(scope.testIds === undefined ? {} : { testIds: scope.testIds }), ...(scope.exchangeIds === undefined ? {} : { exchangeIds: scope.exchangeIds }), ...(scope.apiFrom === undefined ? {} : { apiFrom: scope.apiFrom }), ...(scope.liveReference === true ? { liveReference: true } : {}), ...(scope.v4 === true ? { v4: true } : {}),
      ...(setup.v2 === undefined ? {} : { v2: { ...setup.v2, ...(extra.changedFiles === undefined ? {} : { changedFiles: extra.changedFiles }) } }), ...(dbProvider !== undefined ? { databaseProvider: dbProvider } : {}),
    };
    try {
      return await evaluateCandidate(scope.expected, recordedFor(sink), ctx, join(runDir, 'store'), `${control.manifest.id}-${sliceId}`, secrets,
        o.v2 === undefined ? {} : { v2: true, deadlineMs: evaluationDeadlineMs(profile), ...(scope.advisory === undefined ? {} : { advisory: scope.advisory }), ...(extra.onProgress ?? o.onProgress ? { onProgress: (extra.onProgress ?? o.onProgress)! } : {}) });
    } finally { await lease?.release(); }
  };
}

/** Конфіги воріт якості контролер кладе в target перед кожним раундом: виконавець бачить правила і запускає ті самі інструменти. G0 пропускає їх лише байт у байт. */
export function withQualityConfigs(agent: CodeAgent, profile: TargetProfile, targetDir: string): CodeAgent {
  return {
    run: async (req) => {
      for (const [rel, content] of Object.entries(profile.quality?.configFiles ?? {})) {
        const f = join(targetDir, rel);
        await mkdir(dirname(f), { recursive: true });
        await writeFile(f, content);
      }
      return agent.run(req);
    },
  };
}
