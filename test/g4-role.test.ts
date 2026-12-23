import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGates } from '../src/gates/gates.ts';
import type { GateCtx, TargetProfile } from '../src/gates/context.ts';
import type { GateResult } from '../src/core/verdict.ts';

const here = dirname(fileURLToPath(import.meta.url));
const g4 = buildGates().find((g) => g.id === 'G4')!;

async function setup(opts: { exchanges: unknown[]; accounts?: unknown[]; broken?: boolean }): Promise<GateCtx> {
  const root = await mkdtemp(join(tmpdir(), 'rf-g4-'));
  const control = join(root, 'control'); const built = join(root, 'built');
  await mkdir(join(control, 'private'), { recursive: true }); await mkdir(built, { recursive: true });
  await cp(join(here, 'fixtures', 'role-server.mjs'), join(built, 'server.mjs'));
  await writeFile(join(control, 'exchanges.json'), JSON.stringify({ exchanges: opts.exchanges, normalizer: { ignorePaths: [], sortArrays: [] } }));
  if (opts.accounts) await writeFile(join(control, 'private', 'accounts.json'), JSON.stringify(opts.accounts));
  const profile = { name: 't', startArgs: opts.broken ? ['server.mjs', '--broken-login'] : ['server.mjs'], provenance: { requiredGlobs: [], forbiddenGlobs: [], maxBase64Run: 400, maxLineOverlap: 0.8 }, protectedGlobs: [], structureRules: [] } as unknown as TargetProfile;
  return { control: { dir: control } as never, candidateDir: built, sourceDirs: [], profile, controlHashBefore: '', scratchDir: root, state: { captures: new Map(), builtDir: built } } as GateCtx;
}
const run = async (ctx: GateCtx) => (await g4.run(ctx, 'sha')) as GateResult;
const ex = (id: string, path: string, role: string, status: number, body: string) => ({ id, path, role, status, body });
const admin = { role: 'admin', kind: 'user', login: 'admin@x.test', password: 'pw' };

test('G4: обмін під роллю відтворюється після входу в кандидаті', async () => {
  const r = await run(await setup({ exchanges: [ex('me', '/api/me', 'admin', 200, '{"role":"admin"}'), ex('pub', '/api/public', 'anon', 200, '{"v":1}')], accounts: [admin] }));
  assert.equal(r.status, 'PASS'); assert.match(r.evidence[0]!, /ролей 2/);
});

test('G4: той самий обмін без сесії дав би 401; роль у записі не ігнорується', async () => {
  const r = await run(await setup({ exchanges: [ex('me', '/api/me', 'anon', 200, '{"role":"admin"}')] }));
  assert.equal(r.status, 'FAIL'); assert.match(r.evidence.join(' '), /статус 401/);
});

test('G4: вхід у кандидаті не вдався = FAIL з поясненням, а не пропуск', async () => {
  const r = await run(await setup({ exchanges: [ex('me', '/api/me', 'admin', 200, '{"role":"admin"}')], accounts: [{ ...admin, password: 'wrong' }] }));
  assert.equal(r.status, 'FAIL'); assert.match(r.evidence[0]!, /вхід під роллю admin у кандидаті не вдався/);
});

test('G4: ролі потрібні, а accounts.json немає, або немає такої ролі = FAIL', async () => {
  const noFile = await run(await setup({ exchanges: [ex('me', '/api/me', 'admin', 200, '{}')] }));
  assert.equal(noFile.status, 'FAIL'); assert.match(noFile.evidence[0]!, /accounts\.json немає/);
  const noRole = await run(await setup({ exchanges: [ex('me', '/api/me', 'manager', 200, '{}')], accounts: [admin] }));
  assert.equal(noRole.status, 'FAIL'); assert.match(noRole.evidence[0]!, /роль manager/);
});

test('G4: розбіжність тіла під роллю ловиться', async () => {
  const r = await run(await setup({ exchanges: [ex('me', '/api/me', 'admin', 200, '{"role":"owner"}')], accounts: [admin] }));
  assert.equal(r.status, 'FAIL'); assert.match(r.evidence.join(' '), /тіло відповіді відрізняється/);
});

const g7 = buildGates().find((g) => g.id === 'G7')!;
async function visualCtx(requireAllTests: boolean): Promise<GateCtx> {
  const ctx = await setup({ exchanges: [], accounts: [{ ...admin, password: 'wrong' }] });
  const catalog = { version: 1, slices: [{ id: 'admin.page', route: '/page', states: [{ id: 'load' }] }] };
  return { ...ctx, requireAllTests, control: { ...ctx.control, catalog, manifest: { visibleViewports: [1440] }, thresholds: {} } } as unknown as GateCtx;
}

test('G7 одиниці: роль без входу в кандидаті відкладається до INTEGRATION явним рядком, а не раундом виконавця', async () => {
  const ctx = await visualCtx(false);
  try {
    const r = (await g7.run(ctx, 'sha')) as GateResult;
    assert.equal(r.status, 'PASS');
    assert.match(r.evidence[0]!, /відкладено до INTEGRATION ролі без входу в кандидаті: admin/);
  } finally { await ctx.state.target?.stop(); }
});

test('G7 INTEGRATION: роль без входу лишається провалом', async () => {
  const ctx = await visualCtx(true);
  try {
    await assert.rejects(g7.run(ctx, 'sha'), /вхід під роллю admin у кандидаті не вдався/);
  } finally { await ctx.state.target?.stop(); }
});
