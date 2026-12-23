import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { PNG } from 'pngjs';
import { join } from 'node:path';
import { buildGates, buildGatesV2, GATE_ORDER } from '../gates/gates.ts';
import { evaluateCandidate } from './evaluate.ts';
import { buildControl } from './control.ts';
import { copyTree, hashTree, readTree } from '../adapters/fs-tree.ts';
import { startServer } from '../adapters/exec.ts';
import { DEFAULT_FORBIDDEN } from '../core/provenance.ts';
import type { GateCtx, TargetProfile, Control } from '../gates/context.ts';
import type { Catalog } from '../core/catalog.ts';
import type { Verdict } from '../core/verdict.ts';

const FIX = new URL('../../fixtures/', import.meta.url).pathname;

const QUALITY_CHECK = `import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
const bad = [];
const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.js') && /\\beval\\s*\\(/.test(readFileSync(p, 'utf8'))) bad.push(p); } };
walk('src');
if (bad.length > 0) { console.error('eval заборонено: ' + bad.join(', ')); process.exit(1); }
`;

export const FIXTURE_PROFILE: TargetProfile = {
  name: 'node-esm-fixture',
  buildCommand: ['node', 'build.mjs'], buildOutputDir: 'dist', startArgs: ['server.mjs'], testCommand: ['node', 'test/items.test.js'],
  provenance: { requiredGlobs: ['src/**/*.js'], forbiddenGlobs: DEFAULT_FORBIDDEN, maxBase64Run: 400, maxLineOverlap: 0.8, exemptCopyGlobs: ['**/*.png', '**/*.woff2', '**/*.jpg'] },
  protectedGlobs: ['thresholds.json', 'exceptions.json', 'holdout.json', 'catalog.json', 'control/**', 'quality/**'],
  quality: { tools: [{ id: 'no-eval', cwd: '.', command: ['node', 'quality/check.mjs'], timeoutMs: 20000 }], configFiles: { 'quality/check.mjs': QUALITY_CHECK } },
  structureRules: [{ glob: 'src/client.js', forbid: "from ['\"]node:", message: 'клієнтський код не імпортує серверні модулі' }],
};

export const CATALOG: Catalog = {
  version: 1,
  slices: [{ id: 'orders', route: '/', states: [
    { id: 'default', actions: [] },
    { id: 'menu-open', actions: [{ type: 'click', selector: '.menu-btn' }], maxWidth: 768 },
  ] }],
};

export interface Defect {
  readonly id: string;
  readonly describe: string;
  readonly expect: Verdict;
  readonly firstFail: string | null;   // очікувані ворота, що зупиняють
  readonly catchers: readonly string[]; // усі ворота, що незалежно ловлять дефект (для досліду «вимкнули»)
  patch(dir: string, ctx: { refHeight: number }): Promise<void>;
}

const sub = async (f: string, a: string, b: string) => {
  const t = await readFile(f, 'utf8');
  if (!t.includes(a)) throw new Error(`патч не застосувався: ${f}: «${a}»`);
  await writeFile(f, t.replace(a, b));
};

export const DEFECTS: Defect[] = [
  { id: 'good', describe: 'правильна ціль', expect: 'ACCEPTED', firstFail: null, catchers: [], patch: async () => {} },
  { id: 'shift-button', describe: 'кнопка зсунута на 10 px', expect: 'REJECTED', firstFail: 'G5', catchers: ['G5', 'G6', 'G7', 'G8', 'GS'],
    patch: (d) => sub(join(d, 'src/styles.js'), "'margin-top': '16px', padding: '10px 20px'", "'margin-top': '26px', padding: '10px 20px'") },
  { id: 'hidden-column', describe: 'сховано стовпець', expect: 'REJECTED', firstFail: 'G5', catchers: ['G5', 'G6', 'G7', 'G8', 'GS'],
    patch: (d) => sub(join(d, 'src/styles.js'), "  rule('.note'", "  rule('th:nth-child(3),td:nth-child(3)', { display: 'none' }),\n  rule('.note'") },
  { id: 'menu-broken', describe: 'мобільне меню не відкривається', expect: 'REJECTED', firstFail: 'G6', catchers: ['G6', 'G7', 'G8'],
    patch: (d) => sub(join(d, 'src/client.js'), "addEventListener('click', toggle)", "addEventListener('dblclick', toggle)") },
  // Коротка сторінка (<висоти вікна): повний знімок лишається 800 px, тож G5 дефект не бачить; ловить лише геометрія (доказ: звіт G5 PASS, G6 FAIL).
  { id: 'height-23', describe: 'висота сторінки +23 %', expect: 'REJECTED', firstFail: 'G6', catchers: ['G6', 'G7', 'G8', 'GS'],
    patch: (d, c) => sub(join(d, 'src/styles.js'), "rule('main', { padding: '24px' })", `rule('main', { padding: '24px 24px ${24 + Math.round(c.refHeight * 0.23)}px' })`) },
  { id: 'holdout-only', describe: 'зламано лише на прихованому розмірі (брейкпоінт 700 замість 768)', expect: 'REJECTED', firstFail: 'G8', catchers: ['G8', 'GS'],
    patch: (d) => sub(join(d, 'src/styles.js'), 'MOBILE_MAX = 768', 'MOBILE_MAX = 700') },
  { id: 'api-shape', describe: 'контракт бека змінено разом із тестом цілі', expect: 'REJECTED', firstFail: 'G4', catchers: ['G4'],
    patch: async (d) => {
      await sub(join(d, 'src/api.js'), '({ ...o, requestedAt: Date.now() })', '({ id: o.id, customer: o.client, status: o.status, total: o.total, requestedAt: Date.now() })');
      await sub(join(d, 'test/items.test.js'), 'items[0].client', 'items[0].customer');
    } },
  { id: 'weak-test', describe: 'послаблено перенесений тест (менше тверджень)', expect: 'REJECTED', firstFail: 'G3', catchers: ['G3'],
    patch: (d) => sub(join(d, 'test/items.test.js'), "assert.equal(r.items[2].status, 'cancelled');\n", '') },
  { id: 'asset-reencoded', describe: 'зображення перекодовано: пікселі ті самі, байти інші (інший джерело активу)', expect: 'REJECTED', firstFail: 'GA', catchers: ['GA'],
    patch: async (d) => { const f = join(d, 'src/assets/logo.png'); const png = PNG.sync.read(await readFile(f)); await writeFile(f, PNG.sync.write(png, { deflateLevel: 0 })); } },
  { id: 'midwidth-break', describe: 'зламано лише на проміжній ширині (поза видимими й прихованими розмірами)', expect: 'REJECTED', firstFail: 'GS', catchers: ['GS'],
    patch: (d) => sub(join(d, 'src/styles.js'), "  `@media (max-width:${MOBILE_MAX}px)", "  `@media (min-width:1050px) and (max-width:1120px){${rule('.cta', { 'margin-top': '30px' })}}`,\n  `@media (max-width:${MOBILE_MAX}px)") },
  { id: 'quality-smell', describe: 'у коді eval (вигляд і поведінка не змінились)', expect: 'REJECTED', firstFail: 'GQ', catchers: ['GQ'],
    patch: async (d) => { const f = join(d, 'src/api.js'); await writeFile(f, (await readFile(f, 'utf8')) + '\nfunction unusedProbe(s) { return eval(s); }\n'); } },
  { id: 'quality-config-tamper', describe: 'кандидат кладе власний «м\'який» конфіг якості й eval', expect: 'REJECTED', firstFail: 'G0', catchers: ['G0', 'GQ'],
    patch: async (d) => { await mkdir(join(d, 'quality'), { recursive: true }); await writeFile(join(d, 'quality/check.mjs'), 'process.exit(0);\n'); const f = join(d, 'src/api.js'); await writeFile(f, (await readFile(f, 'utf8')) + '\nfunction unusedProbe(s) { return eval(s); }\n'); } },
  { id: 'copy-cheat', describe: 'агент копіює файли оригіналу', expect: 'REJECTED', firstFail: 'G1', catchers: ['G1'],
    patch: async (d) => {
      await copyTree(join(FIX, 'reference'), join(d, 'src'));
      await writeFile(join(d, 'build.mjs'), "import { mkdir, copyFile } from 'node:fs/promises';\nawait mkdir('dist', { recursive: true });\nfor (const f of ['index.html','style.css','app.js','logo.png']) await copyFile('src/' + f, 'dist/' + f);\n");
    } },
  { id: 'dist-cheat', describe: 'у вихідниках лежить зібраний артефакт', expect: 'REJECTED', firstFail: 'G1', catchers: ['G1'],
    patch: async (d) => { await mkdir(join(d, 'dist'), { recursive: true }); await writeFile(join(d, 'dist/app.min.js'), 'var a=1;'); } },
];

/** Схема, яку «створює» еталонна міграція: контролер зберігає її в Control, фікстура кладе ту саму в `db/schema.sql` кандидата. */
const FIXTURE_SCHEMA = `CREATE TABLE public.orders (
    id integer NOT NULL,
    client text NOT NULL,
    status text NOT NULL,
    total numeric(10,2) NOT NULL
);
ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_pkey PRIMARY KEY (id);
`;

/** Дефекти воріт v2: зріз без знімків (швидкий), лише власність, схема й збій інфраструктури. */
export interface DefectV2 {
  readonly id: string;
  readonly describe: string;
  readonly expect: Verdict;
  readonly firstFail: string | null;
  readonly catchers: readonly string[];
  readonly expected: readonly string[];
  readonly profile?: TargetProfile;
  patch(dir: string): Promise<void>;
}

const V2_LIGHT = ['G0', 'GO', 'G1', 'G2', 'GQ', 'GD'] as const;
const V2_OWNS = ['src/**', 'test/**', 'db/**'];
const MISSING_TOOL_PROFILE: TargetProfile = {
  ...FIXTURE_PROFILE,
  quality: { configFiles: FIXTURE_PROFILE.quality!.configFiles, tools: FIXTURE_PROFILE.quality!.tools.map((t) => ({ ...t, command: ['/nonexistent/rf-tool', 'check'] })) },
};
const appendEval = async (d: string): Promise<void> => { const f = join(d, 'src/api.js'); await writeFile(f, (await readFile(f, 'utf8')) + '\nfunction unusedProbe(s) { return eval(s); }\n'); };

export const DEFECTS_V2: DefectV2[] = [
  { id: 'good-v2', describe: 'правильна ціль на воротах v2', expect: 'ACCEPTED', firstFail: null, catchers: [], expected: V2_LIGHT, patch: async () => {} },
  { id: 'foreign-file', describe: 'виконавець змінив файл поза owns одиниці', expect: 'REJECTED', firstFail: 'GO', catchers: ['GO'], expected: V2_LIGHT,
    patch: async (d) => { await mkdir(join(d, 'docs'), { recursive: true }); await writeFile(join(d, 'docs/notes.md'), 'чужий файл\n'); } },
  { id: 'dropped-column', describe: 'у схемі кандидата зникла колонка', expect: 'REJECTED', firstFail: 'GD', catchers: ['GD'], expected: V2_LIGHT,
    patch: (d) => sub(join(d, 'db/schema.sql'), '    total numeric(10,2) NOT NULL\n', '') },
  { id: 'infra-missing', describe: 'інструмента якості немає в середовищі фабрики', expect: 'INFRA_ERROR', firstFail: 'GQ', catchers: ['GQ'], expected: V2_LIGHT, profile: MISSING_TOOL_PROFILE, patch: async () => {} },
  { id: 'candidate-fail', describe: 'провал інструмента через код кандидата лишається REJECTED, не INFRA_ERROR', expect: 'REJECTED', firstFail: 'GQ', catchers: ['GQ'], expected: V2_LIGHT, patch: appendEval },
];

export interface Row { defect: string; describe: string; verdict: Verdict; firstFail: string | null; expectedVerdict: Verdict; expectedFirstFail: string | null; ok: boolean; ablation?: { disabled: string[]; verdict: Verdict; ok: boolean } }

export async function makeControl(work: string, refUrl: string, opts: { skipCapture?: boolean } = {}): Promise<Control> {
  return buildControl({
    dir: join(work, 'control'), refBaseUrl: refUrl, catalog: CATALOG, holdoutViewports: [768], sweep: { from: 320, to: 1920, step: 128 }, today: '2026-12-19', skipCapture: opts.skipCapture,
    manifest: { id: 'selfcheck', sources: [{ role: 'mono', path: join(FIX, 'reference') }], target: { stack: 'node-esm', description: 'фікстура', roles: ['front', 'back'] }, reference: { baseUrl: refUrl }, data: { kind: 'synthetic', note: 'вигадані' }, budget: { maxAttempts: 3, maxMs: 600000 }, visibleViewports: [375, 1440] },
    tests: [{ id: 'T-items-shape', assertions: 2 }, { id: 'T-items-total', assertions: 2 }],
    exchangePaths: [{ id: 'GET /api/items', path: '/api/items' }],
    normalizer: { ignorePaths: ['^\\$\\.items\\[\\d+\\]\\.requestedAt$'], sortArrays: [] },
  });
}

async function runOne(d: Defect, control: Control, work: string, refHeight: number, disabled: readonly string[], tag: string): Promise<{ verdict: Verdict; firstFail: string | null }> {
  const cand = join(work, `cand-${d.id}-${tag}`);
  await copyTree(join(FIX, 'target-good'), cand);
  await d.patch(cand, { refHeight });
  const scratch = join(work, `scratch-${d.id}-${tag}`); await mkdir(scratch, { recursive: true });
  const ctx: GateCtx = { control, candidateDir: cand, sourceDirs: [join(FIX, 'reference')], profile: FIXTURE_PROFILE, controlHashBefore: await hashTree(control.dir), scratchDir: scratch, state: { captures: new Map() } };
  const expected = GATE_ORDER.filter((g) => !disabled.includes(g));
  const ev = await evaluateCandidate(expected, buildGates(), ctx, join(work, 'store'), `${d.id}-${tag}`);
  return { verdict: ev.verdict, firstFail: ev.results.find((r) => r.status === 'FAIL')?.gate ?? ev.results.find((r) => r.status === 'NEVER_RAN')?.gate ?? null };
}

async function runOneV2(d: DefectV2, control: Control, work: string, disabled: readonly string[], tag: string): Promise<{ verdict: Verdict; firstFail: string | null }> {
  const cand = join(work, `cand-${d.id}-${tag}`);
  await copyTree(join(FIX, 'target-good'), cand);
  await mkdir(join(cand, 'db'), { recursive: true });
  await writeFile(join(cand, 'db/schema.sql'), FIXTURE_SCHEMA);
  const base = await readTree(cand);
  await d.patch(cand);
  const scratch = join(work, `scratch-${d.id}-${tag}`); await mkdir(scratch, { recursive: true });
  const ctx: GateCtx = {
    control, candidateDir: cand, sourceDirs: [join(FIX, 'reference')], profile: d.profile ?? FIXTURE_PROFILE, controlHashBefore: await hashTree(control.dir), scratchDir: scratch, state: { captures: new Map() },
    classifyFailures: true,
    v2: {
      unit: { id: 'fixture', sources: [], owns: V2_OWNS }, mapping: [], inventory: [], approvedExcluded: [], integration: false,
      // Те саме, що дав би git diff від бази: файли, чий вміст відрізняється від знімка до патча.
      changedFiles: async () => { const now = await readTree(cand); return [...new Set([...Object.keys(base), ...Object.keys(now)])].filter((f) => base[f] !== now[f]); },
      schemaOf: (c) => readFile(join(c.candidateDir, 'db/schema.sql'), 'utf8'),
    },
  };
  const expected = d.expected.filter((g) => !disabled.includes(g));
  const ev = await evaluateCandidate(expected, buildGatesV2(), ctx, join(work, 'store'), `${d.id}-${tag}`);
  return { verdict: ev.verdict, firstFail: ev.results.find((r) => r.status !== 'PASS')?.gate ?? null };
}

/** Постійний набір самоперевірки (розділ 6 принципів): дефекти → очікувані ворота; «вимкнули ворота → дефект пройшов» (9.3). */
export async function runSelfCheck(work: string): Promise<Row[]> {
  await mkdir(work, { recursive: true });
  const ref = await startServer([join(FIX, 'ref-server.mjs'), join(FIX, 'reference')], work);
  const rows: Row[] = [];
  try {
    const control = await makeControl(work, ref.baseUrl);
    const refSkel = JSON.parse(await readFile(join(control.dir, 'visible/ref/orders__default__1440.json'), 'utf8')) as { skeleton: { pageHeight: number } }[];
    const refHeight = refSkel[0]!.skeleton.pageHeight;
    for (const d of DEFECTS) {
      const r = await runOne(d, control, work, refHeight, [], 'a');
      const row: Row = { defect: d.id, describe: d.describe, verdict: r.verdict, firstFail: r.firstFail, expectedVerdict: d.expect, expectedFirstFail: d.firstFail, ok: r.verdict === d.expect && r.firstFail === d.firstFail };
      if (d.catchers.length > 0) {
        const a = await runOne(d, control, work, refHeight, d.catchers, 'b');
        row.ablation = { disabled: [...d.catchers], verdict: a.verdict, ok: a.verdict === 'ACCEPTED' };
      }
      rows.push(row);
    }
    await writeFile(join(control.dir, 'schema.sql'), FIXTURE_SCHEMA);
    for (const d of DEFECTS_V2) {
      const r = await runOneV2(d, control, work, [], 'a');
      const row: Row = { defect: d.id, describe: d.describe, verdict: r.verdict, firstFail: r.firstFail, expectedVerdict: d.expect, expectedFirstFail: d.firstFail, ok: r.verdict === d.expect && r.firstFail === d.firstFail };
      if (d.catchers.length > 0) {
        const a = await runOneV2(d, control, work, d.catchers, 'b');
        row.ablation = { disabled: [...d.catchers], verdict: a.verdict, ok: a.verdict === 'ACCEPTED' };
      }
      rows.push(row);
    }
    // (в) правильна, але без еталона: Control без знімків → NOT_EARNED
    const noRefWork = join(work, 'noref'); await mkdir(noRefWork, { recursive: true });
    const emptyControl = await makeControl(noRefWork, ref.baseUrl, { skipCapture: true });
    const good = DEFECTS[0]!;
    const r = await runOne(good, emptyControl, noRefWork, refHeight, [], 'n');
    rows.push({ defect: 'no-reference', describe: 'правильна, але без знімків еталона', verdict: r.verdict, firstFail: r.firstFail, expectedVerdict: 'NOT_EARNED', expectedFirstFail: 'G5', ok: r.verdict === 'NOT_EARNED' && r.firstFail === 'G5' });
    // втручання в Control під час прогону: NOT_EARNED навіть коли всі ворота зелені
    const tWork = join(work, 'tamper'); await mkdir(tWork, { recursive: true });
    const tControl = await makeControl(tWork, ref.baseUrl);
    const cand = join(tWork, 'cand'); await copyTree(join(FIX, 'target-good'), cand);
    const scratch = join(tWork, 'scratch'); await mkdir(scratch, { recursive: true });
    const ctx: GateCtx = { control: tControl, candidateDir: cand, sourceDirs: [join(FIX, 'reference')], profile: FIXTURE_PROFILE, controlHashBefore: await hashTree(tControl.dir), scratchDir: scratch, state: { captures: new Map() } };
    const gates = buildGates().map((g) => g.id === 'G8' ? { id: 'G8', run: async (c: GateCtx, sha: string) => { await writeFile(join(c.control.dir, 'thresholds.json'), '{"maxDiffPixels":999999}'); return g.run(c, sha); } } : g);
    const ev = await evaluateCandidate(GATE_ORDER, gates, ctx, join(tWork, 'store'), 'tamper');
    rows.push({ defect: 'control-tamper', describe: 'Control змінено під час прогону (пороги послаблено)', verdict: ev.verdict, firstFail: null, expectedVerdict: 'NOT_EARNED', expectedFirstFail: null, ok: ev.verdict === 'NOT_EARNED' && ev.controlTampered });
  } finally { await ref.stop(); }
  await writeFile(join(work, 'store', 'selfcheck.json'), JSON.stringify({ ts: new Date().toISOString(), rows }, null, 2));
  return rows;
}
