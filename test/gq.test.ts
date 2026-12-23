import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGates, GATE_ORDER } from '../src/gates/gates.ts';
import { LARAVEL_ANGULAR } from '../src/profiles/laravel-angular.ts';
import type { GateResult } from '../src/core/verdict.ts';
import type { GateCtx, QualityProfile, TargetProfile } from '../src/gates/context.ts';

const gate = buildGates().find((g) => g.id === 'GQ')!;
const gq = { run: async (ctx: GateCtx, sha: string): Promise<GateResult> => (await gate.run(ctx, sha)) as GateResult };
const base: Omit<TargetProfile, 'quality'> = { name: 't', buildCommand: ['true'], buildOutputDir: '.', startArgs: [], testCommand: ['true'],
  provenance: { requiredGlobs: [], forbiddenGlobs: [], maxBase64Run: 400, maxLineOverlap: 0.8 }, protectedGlobs: [], structureRules: [] };

async function ctxWith(quality: QualityProfile | undefined, built = true): Promise<{ ctx: GateCtx; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'rf-gq-'));
  const ctx = { control: {} as never, candidateDir: root, sourceDirs: [], profile: { ...base, quality } as TargetProfile, controlHashBefore: '', scratchDir: root,
    state: { captures: new Map(), ...(built ? { builtDir: root } : {}) } } as GateCtx;
  return { ctx, root };
}
const node = (code: string, id = 't', timeoutMs = 20000) => ({ id, cwd: '.', command: [process.execPath, '-e', code], timeoutMs });

test('GQ стоїть одразу після збірки і до дорогих воріт', () => {
  const i = (g: string) => GATE_ORDER.indexOf(g as never);
  assert.ok(i('G2') < i('GQ') && i('GQ') < i('G3'));
});

test('GQ: відсутній опис якості, відсутня збірка = FAIL, а не PASS', async () => {
  assert.equal((await gq.run((await ctxWith(undefined)).ctx, 'sha')).status, 'FAIL');
  assert.equal((await gq.run((await ctxWith({ tools: [], configFiles: {} })).ctx, 'sha')).status, 'FAIL');
  const noBuild = await gq.run((await ctxWith({ tools: [node('0')], configFiles: {} }, false)).ctx, 'sha');
  assert.equal(noBuild.status, 'FAIL'); assert.match(noBuild.evidence[0]!, /збірки немає/);
});

test('GQ: усі інструменти код 0 = PASS; будь-який ненульовий = FAIL з назвою інструмента і хвостом виводу', async () => {
  const ok = await gq.run((await ctxWith({ tools: [node('0', 'a'), node('0', 'b')], configFiles: {} })).ctx, 'sha');
  assert.equal(ok.status, 'PASS'); assert.match(ok.evidence[0]!, /a, b/);
  const bad = await gq.run((await ctxWith({ tools: [node('0', 'a'), node("console.error('Method foo has no return type'); process.exit(2)", 'phpstan')], configFiles: {} })).ctx, 'sha');
  assert.equal(bad.status, 'FAIL'); assert.match(bad.evidence[0]!, /phpstan: код 2: .*no return type/);
});

test('GQ: завислий інструмент = FAIL з таймаутом', { timeout: 30000 }, async () => {
  const r = await gq.run((await ctxWith({ tools: [node('setInterval(()=>{},1000)', 'hang', 800)], configFiles: {} })).ctx, 'sha');
  assert.equal(r.status, 'FAIL'); assert.match(r.evidence[0]!, /hang: таймаут/);
});

test('GQ: конфіг пише контролер ПОВЕРХ кандидатового: послаблений конфіг не діє', async () => {
  const { ctx, root } = await ctxWith({ tools: [{ id: 'cfg', cwd: '.', command: [process.execPath, 'rules.cjs'], timeoutMs: 20000 }], configFiles: { 'rules.cjs': 'process.exit(7)' } });
  await mkdir(root, { recursive: true }); await writeFile(join(root, 'rules.cjs'), 'process.exit(0)'); // кандидат «послабив» правила
  const r = await gq.run(ctx, 'sha');
  assert.equal(r.status, 'FAIL'); assert.match(r.evidence[0]!, /cfg: код 7/);
  assert.equal(await readFile(join(root, 'rules.cjs'), 'utf8'), 'process.exit(7)');
});

test('профіль Laravel+Angular: цілісний, PHP за повним шляхом, правила з angular.md присутні, конфіги захищені', () => {
  const p = LARAVEL_ANGULAR; const cfg = p.quality.configFiles;
  assert.ok(p.quality.tools.length >= 5);
  for (const t of p.quality.tools) assert.ok(!t.command.includes('php85'), `${t.id}: alias не працює без оболонки`);
  assert.ok(p.quality.tools.filter((t) => t.id.startsWith('phpstan') || t.id === 'pint' || t.id === 'deptrac').every((t) => t.command[0]!.startsWith('/')));
  for (const rule of ['no-explicit-any', 'prefer-standalone', 'prefer-inject', 'prefer-on-push-component-change-detection', 'prefer-signals', 'prefer-output-readonly', 'member-ordering', 'prefer-control-flow', 'no-call-expression', 'template/no-any'])
    assert.match(cfg['web/eslint.config.js']!, new RegExp(rule));
  assert.match(cfg['api/phpstan.neon']!, /level: max/);
  assert.doesNotMatch(cfg['api/phpstan.neon']!, /checkMissingIterableValueType/, 'опцію прибрано в PHPStan 2.x');
  for (const t of p.quality.tools.filter((x) => x.cwd === 'api')) assert.ok(t.command.includes('error_reporting=24575'), `${t.id}: тихий режим PHP`);
  assert.match(cfg['api/deptrac.yaml']!, /Domain: \[\]/);
  for (const f of Object.keys(cfg)) assert.ok(p.protectedGlobs.includes(f), `${f} має бути захищений (G0)`);
  assert.ok(p.provenance.exemptCopyGlobs!.includes('**/*.css'));
  assert.deepEqual(p.components!.map((c) => c.name), ['api', 'web']);
  assert.ok(p.components!.every((c) => c.name === 'api' || c.name === 'web') && p.database?.engine === 'postgres');
});
