import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bodyMismatchSummary, compareExchanges, exchangeFileKey, firstDifference } from '../src/core/contract.ts';
import { buildGates } from '../src/gates/gates.ts';
import { compactReport } from '../src/core/report-compact.ts';
import { readExchangeBodies } from '../src/shell/check-cli.ts';
import type { GateCtx, TargetProfile } from '../src/gates/context.ts';
import type { GateResult } from '../src/core/verdict.ts';

const here = dirname(fileURLToPath(import.meta.url));
const g4 = buildGates().find((g) => g.id === 'G4')!;

const CASES: readonly (readonly [string, unknown, unknown, string | undefined])[] = [
  ['вкладений об\'єкт', { a: { b: { c: 1 } } }, { a: { b: { c: 2 } } }, '$.a.b.c: 1 → 2'],
  ['елемент масиву', { items: [{ n: 1 }, { n: 2 }] }, { items: [{ n: 1 }, { n: 3 }] }, '$.items[1].n: 2 → 3'],
  ['довжина масиву: бракує', { l: [1, 2, 3] }, { l: [1, 2] }, '$.l[2]: 3 → <немає>'],
  ['довжина масиву: зайве', { l: [1] }, { l: [1, 2] }, '$.l[1]: <немає> → 2'],
  ['різні типи', { v: 1 }, { v: '1' }, '$.v: 1 → "1" (тип number → string)'],
  ['null проти об\'єкта', { v: null }, { v: {} }, '$.v: null → {} (тип null → object)'],
  ['відсутній ключ у цілі', { a: 1, b: 2 }, { a: 1 }, '$.b: 2 → <ключа немає>'],
  ['зайвий ключ у цілі', { a: 1 }, { a: 1, z: 'x' }, '$.z: <ключа немає> → "x"'],
  ['корінь: примітив', 'a', 'b', '$: "a" → "b"'],
  ['однакові', { a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }, undefined],
  ['текст: перший різний рядок', 'a\nb\nc', 'a\nB\nc', '$ рядок 2: "b" → "B"'],
  ['текст: коротший', 'a\nb', 'a', '$ рядок 2: "b" → <немає>'],
];

for (const [name, e, g, want] of CASES) {
  test(`firstDifference: ${name}`, () => assert.equal(firstDifference(e, g), want));
}

test('bodyMismatchSummary: до 200 символів, одним рядком', () => {
  const s = bodyMismatchSummary(JSON.stringify({ t: 'x'.repeat(500) }), JSON.stringify({ t: 'y'.repeat(500) }));
  assert.equal(s.length, 200); assert.ok(!s.includes('\n')); assert.match(s, /^\$\.t: /);
});

test('compareExchanges: без хука вердикт незмінний (G4w його теж використовує)', () => {
  const v = compareExchanges([{ id: 'x', status: 200, body: { a: 1 } }], [{ id: 'x', status: 200, body: { a: 2 } }]);
  assert.deepEqual(v, ['x: тіло відповіді відрізняється']);
});

test('compareExchanges: адреса сервера у тілі не є розбіжністю, решта тексту порівнюється', () => {
  const ref = [{ id: 's', status: 200, body: 'curl http://localhost:5310/a\nx' }];
  const same = [{ id: 's', status: 200, body: 'curl http://127.0.0.1:60418/a\nx' }];
  const other = [{ id: 's', status: 200, body: 'curl http://127.0.0.1:60418/b\nx' }];
  const origins = { expected: ['http://localhost:5310'], got: ['http://127.0.0.1:60418'] };
  assert.deepEqual(compareExchanges(ref, same, {}, { origins }), []);
  assert.deepEqual(compareExchanges(ref, other, {}, { origins }), ['s: тіло відповіді відрізняється']);
  assert.deepEqual(compareExchanges(ref, same), ['s: тіло відповіді відрізняється']);
});

test('exchangeFileKey: id з `/` та пробілами безпечний для імені файлу', () => assert.equal(exchangeFileKey('GET /a/b c'), 'GET__a_b_c'));

async function setup(exchanges: unknown[]): Promise<GateCtx> {
  const root = await mkdtemp(join(tmpdir(), 'rf-g4d-'));
  const control = join(root, 'control'); const built = join(root, 'built'); const scratch = join(root, 'scratch');
  await mkdir(control, { recursive: true }); await mkdir(built, { recursive: true }); await mkdir(scratch, { recursive: true });
  await cp(join(here, 'fixtures', 'role-server.mjs'), join(built, 'server.mjs'));
  await writeFile(join(control, 'exchanges.json'), JSON.stringify({ exchanges, normalizer: { ignorePaths: [], sortArrays: [] } }));
  const profile = { name: 't', startArgs: ['server.mjs'], provenance: { requiredGlobs: [], forbiddenGlobs: [], maxBase64Run: 400, maxLineOverlap: 0.8 }, protectedGlobs: [], structureRules: [] } as unknown as TargetProfile;
  return { control: { dir: control } as never, candidateDir: built, sourceDirs: [], profile, controlHashBefore: '', scratchDir: scratch, state: { captures: new Map(), builtDir: built } } as GateCtx;
}
const pub = (body: string) => ({ id: 'pub', path: '/api/public', role: 'anon', status: 200, body });

test('G4: розбіжність пише пару тіл у scratch/g4, а в evidence лише підсумок', async () => {
  const ctx = await setup([pub('{"v":2,"secret":"ПІБ"}')]);
  const r = (await g4.run(ctx, 's')) as GateResult;
  assert.equal(r.status, 'FAIL');
  assert.match(r.evidence[0]!, /^pub: тіло відповіді відрізняється \(\$\.secret: "ПІБ" → <ключа немає>\)$/);
  assert.equal(r.evidence.length, 2);
  assert.match(r.evidence[1]!, /еталон наживо недоступний/);
  const dir = join(ctx.scratchDir, 'g4');
  assert.equal(await readFile(join(dir, 'pub.expected.json'), 'utf8'), '{"secret":"ПІБ","v":2}');
  assert.equal(await readFile(join(dir, 'pub.actual.json'), 'utf8'), '{"v":1}');
});

test('G4: PASS нічого не пише, а застарілі файли минулого прогону прибираються', async () => {
  const ctx = await setup([pub('{"v":1}')]);
  await mkdir(join(ctx.scratchDir, 'g4'), { recursive: true });
  await writeFile(join(ctx.scratchDir, 'g4', 'old.expected.json'), '{}');
  const r = (await g4.run(ctx, 's')) as GateResult;
  assert.equal(r.status, 'PASS');
  assert.deepEqual(await readdir(ctx.scratchDir), []);
});

test('G4: розбіжний статус без розбіжності тіла артефактів не пише', async () => {
  const ctx = await setup([{ ...pub('{"v":1}'), status: 500 }]);
  const r = (await g4.run(ctx, 's')) as GateResult;
  assert.equal(r.status, 'FAIL');
  assert.deepEqual(await readdir(ctx.scratchDir), []);
});

async function startRef(body: string): Promise<{ url: string; close: () => Promise<void> }> {
  const { createServer } = await import('node:http');
  const srv = createServer((req, res) => { if (req.url === '/api/public') res.end(body); else { res.statusCode = 404; res.end('{}'); } });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => srv.close(() => r())) };
}

test('G4: еталон знімається з живого оригіналу, а не з учорашнього запису', async () => {
  const ref = await startRef('{"v":1}');
  try {
    const ctx = await setup([pub('{"v":"запис учорашнього дня"}')]);
    (ctx.control as { manifest: unknown }).manifest = { reference: { baseUrl: ref.url } };
    const r = (await g4.run(ctx, 's')) as GateResult;
    assert.equal(r.status, 'PASS', r.evidence.join('\n'));
    assert.match(r.evidence.at(-1)!, /наживо/);
  } finally { await ref.close(); }
});

test('G4: живий оригінал інакший за кандидата дає FAIL', async () => {
  const ref = await startRef('{"v":2}');
  try {
    const ctx = await setup([pub('{"v":1}')]);
    (ctx.control as { manifest: unknown }).manifest = { reference: { baseUrl: ref.url } };
    const r = (await g4.run(ctx, 's')) as GateResult;
    assert.equal(r.status, 'FAIL');
    assert.match(r.evidence[0]!, /\$\.v: 2 → 1/);
  } finally { await ref.close(); }
});

test('check: readExchangeBodies + compactReport друкують diff із файлів G4', async () => {
  const ctx = await setup([pub('{"v":2,"k":[1,2]}')]);
  const res = (await g4.run(ctx, 's')) as GateResult;
  const bodies = await readExchangeBodies(join(ctx.scratchDir, 'g4'), [res]);
  assert.deepEqual(Object.keys(bodies), ['pub']);
  const rep = compactReport('u', [res], { exchangeBodies: bodies });
  assert.match(rep.text, /обмін pub: тіло відповіді відрізняється \(\$\.k: \[1,2\] → <ключа немає>\)/);
  assert.match(rep.text, /^ {4}- .*"v": 2$/m);
  assert.match(rep.text, /^ {4}\+ .*"v": 1$/m);
  console.log(rep.text);
});

test('readExchangeBodies: не G4 FAIL або немає файлів дають порожньо', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rf-g4e-'));
  const mk = (gate: string, status: GateResult['status'], evidence: string[]): GateResult => ({ gate, status, sha: 's', evidence });
  assert.deepEqual(await readExchangeBodies(dir, [mk('G4', 'PASS', ['pub: тіло відповіді відрізняється'])]), {});
  assert.deepEqual(await readExchangeBodies(dir, [mk('G4', 'FAIL', ['pub: тіло відповіді відрізняється'])]), {});
  assert.deepEqual(await readExchangeBodies(dir, []), {});
});
