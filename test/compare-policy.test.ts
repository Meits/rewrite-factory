import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { compareSkeletonsPolicy, type Skeleton, type SkelEl } from '../src/core/skeleton.ts';
import { POLICY, STRICT, type ThresholdSet } from '../src/core/threshold.ts';
import { buildGates } from '../src/gates/gates.ts';
import type { Catalog } from '../src/core/catalog.ts';
import type { GateCtx } from '../src/gates/context.ts';

const el = (i: number, over: Partial<SkelEl> = {}): SkelEl => ({ key: `div>p:${i}`, tag: 'p', text: `t${i}`, x: 0, y: i * 20, w: 100, h: 18, styles: { color: 'red' }, ...over });
const skel = (n: number, over: (i: number) => Partial<SkelEl> = () => ({})): Skeleton => ({ pageHeight: 500, els: Array.from({ length: n }, (_, i) => el(i, over(i))) });
const png = (shade: number): Buffer => { const p = new PNG({ width: 16, height: 16 }); p.data.fill(shade); return PNG.sync.write(p); };

interface KeyCase { id: string; ref: Skeleton; got: Skeleton; refPng: number; aaPng?: number; gotPng: number }

async function setup(cases: KeyCase[], thresholds: ThresholdSet, volatile: Record<string, string[]> = {}): Promise<{ ctx: GateCtx }> {
  const root = await mkdtemp(join(tmpdir(), 'cmp-policy-'));
  const dirs = { ref: join(root, 'control/visible/ref'), aa: join(root, 'control/aa'), cap: join(root, 'cap') };
  for (const d of Object.values(dirs)) await mkdir(d, { recursive: true });
  const save = (dir: string, c: KeyCase, sk: Skeleton, shade: number | undefined) => Promise.all([
    writeFile(join(dir, `s__${c.id}__800.json`), JSON.stringify([{ step: 'load', skeleton: sk }])),
    shade === undefined ? Promise.resolve() : writeFile(join(dir, `s__${c.id}__800.png`), png(shade)),
  ]);
  for (const c of cases) { await save(dirs.ref, c, c.ref, c.refPng); await save(dirs.cap, c, c.got, c.gotPng); if (c.aaPng !== undefined) await save(dirs.aa, c, c.ref, c.aaPng); }
  const catalog: Catalog = { version: 1, slices: [{ id: 's', route: '/', states: cases.map((c) => ({ id: c.id, actions: [], ...(volatile[c.id] ? { volatile: volatile[c.id]! } : {}) })) }] };
  const control = { dir: join(root, 'control'), manifest: { visibleViewports: [800] }, catalog, thresholds, exceptions: [], holdoutViewports: [], today: '2026-12-21' };
  const ctx = { control, state: { captures: new Map([['visible', dirs.cap]]) }, scratchDir: root } as unknown as GateCtx;
  return { ctx };
}

type Res = { status: string; evidence: string[] };
const gate = (id: string) => { const g = buildGates().find((x) => x.id === id)!; return { run: (ctx: GateCtx, sha: string) => g.run(ctx, sha) as Promise<Res> }; };
const same = (id: string, over: Partial<KeyCase> = {}): KeyCase => ({ id, ref: skel(3), got: skel(3), refPng: 10, aaPng: 10, gotPng: 10, ...over });

test('допуск 0.5 px: 0.4 px проходить, 0.6 px ні', () => {
  const ref = skel(2);
  assert.deepEqual(compareSkeletonsPolicy(ref, skel(2, (i) => (i === 1 ? { x: 0.4 } : {})), 0.5, 1).diffs, []);
  assert.equal(compareSkeletonsPolicy(ref, skel(2, (i) => (i === 1 ? { x: 0.6 } : {})), 0.5, 1).diffs.length, 1);
  assert.equal(compareSkeletonsPolicy(ref, { ...ref, pageHeight: 502 }, 0.5, 1).diffs.length, 1);
  assert.deepEqual(compareSkeletonsPolicy(ref, { ...ref, pageHeight: 501 }, 0.5, 1).diffs, []);
});

test('G7: 0.4 px PASS, 0.6 px FAIL; набір порогів без нових полів лишається суворим', async () => {
  const mk = (dx: number) => same('a', { got: skel(3, (i) => (i === 1 ? { w: 100 + dx } : {})) });
  assert.equal((await gate('G7').run((await setup([mk(0.4)], POLICY)).ctx, 'x')).status, 'PASS');
  assert.equal((await gate('G7').run((await setup([mk(0.6)], POLICY)).ctx, 'x')).status, 'FAIL');
  assert.equal((await gate('G7').run((await setup([mk(0.4)], STRICT)).ctx, 'x')).status, 'FAIL');
});

test('стилі не мають допуску: розбіжність кольору = FAIL у G7', async () => {
  const c = same('a', { got: skel(3, (i) => (i === 0 ? { styles: { color: 'blue' } } : {})) });
  assert.equal((await gate('G7').run((await setup([c], POLICY)).ctx, 'x')).status, 'FAIL');
});

test('A/A-нестабільний ключ не дає піксельного FAIL, але структурний FAIL лишається', async () => {
  const stable = same('a');
  const unstable = same('b', { aaPng: 99, gotPng: 50, got: skel(3, (i) => (i === 1 ? { y: 20 + 5 } : {})) });
  const { ctx } = await setup([stable, unstable], POLICY);
  const g5 = await gate('G5').run(ctx, 'x');
  assert.equal(g5.status, 'PASS');
  assert.ok(g5.evidence.some((e) => e.includes('лише структура (A/A-нестабільні): 1')), g5.evidence.join('|'));
  assert.equal((await gate('G7').run(ctx, 'x')).status, 'FAIL');
});

test('усі ключі нестабільні в A/A → FAIL «піксельних перевірок немає»', async () => {
  const { ctx } = await setup([same('a', { aaPng: 99 }), same('b', { aaPng: 77 })], POLICY);
  const r = await gate('G5').run(ctx, 'x');
  assert.equal(r.status, 'FAIL');
  assert.match(r.evidence[0]!, /піксельних перевірок немає/);
});

test('піксель по A/A-стабільному ключу все ще ловить помітну розбіжність', async () => {
  const { ctx } = await setup([same('a', { gotPng: 40 })], POLICY);
  assert.equal((await gate('G5').run(ctx, 'x')).status, 'FAIL');
});

test('піксель: різниця в один рівень (растеризація тіні) допуском 0.01 не вважається розбіжністю', async () => {
  const { ctx } = await setup([same('a', { gotPng: 11 })], POLICY);
  assert.equal((await gate('G5').run(ctx, 'x')).status, 'PASS');
});

test('без A/A: ключ стабільний, у evidence явна позначка', async () => {
  const { ctx } = await setup([same('a', { aaPng: undefined })], POLICY);
  const r = await gate('G5').run(ctx, 'x');
  assert.equal(r.status, 'PASS');
  assert.ok(r.evidence.some((e) => e.includes('A/A відсутній для 1')), r.evidence.join('|'));
});

test('volatile: текст виключається, геометрія й стилі ні; частка понад поріг = FAIL', async () => {
  const txt = (n: number) => skel(10, (i) => (i < n ? { text: 'інший' } : {}));
  const ok = await setup([same('a', { ref: skel(10), got: txt(1) })], POLICY, { a: ['div>p:0'] });
  const r = await gate('G7').run(ok.ctx, 'x');
  assert.equal(r.status, 'PASS');
  assert.ok(r.evidence.some((e) => e.includes('volatile: виключено текст у 1 елементах з 10')), r.evidence.join('|'));

  const over = await setup([same('a', { ref: skel(10), got: txt(2) })], POLICY, { a: ['div>p:0', 'div>p:1'] });
  const r2 = await gate('G7').run(over.ctx, 'x');
  assert.equal(r2.status, 'FAIL');
  assert.match(r2.evidence.join('|'), /volatile виключає 2 з 10/);

  const geo = await setup([same('a', { ref: skel(10), got: skel(10, (i) => (i === 0 ? { x: 5 } : {})) })], POLICY, { a: ['div>p:0'] });
  assert.equal((await gate('G7').run(geo.ctx, 'x')).status, 'FAIL');
});

test('G6: каталог без станів з діями → PASS з явним N/A; порожній каталог лишається NEVER_RAN', async () => {
  const { ctx } = await setup([same('a')], POLICY);
  const r = await gate('G6').run(ctx, 'x');
  assert.equal(r.status, 'PASS');
  assert.match(r.evidence.join('|'), /^N\/A/);
  const empty = { ...ctx, control: { ...ctx.control, catalog: { version: 1, slices: [] } } } as unknown as GateCtx;
  assert.equal((await gate('G6').run(empty, 'x')).status, 'NEVER_RAN');
});

test('парування: обгортки-хости й зсунутий індекс не дають MISSING/EXTRA, справжній дефект дає', () => {
  const el = (key: string, tag: string, over: Partial<{ x: number; y: number; w: number; h: number; text: string }> = {}) =>
    ({ key, tag, text: '', x: 0, y: 0, w: 100, h: 50, styles: {}, ...over });
  const ref = { pageHeight: 800, els: [el('body:1>div:2', 'div', { w: 1440, h: 800 }), el('body:1>div:2>form:1', 'form', { x: 530, y: 204, w: 380, h: 392 }), el('body:1>div:2>form:1>h2:1', 'h2', { x: 563, y: 283, text: 'Вхід' })] };
  const host = { pageHeight: 800, els: [el('body:1>app-root:1', 'app-root', { w: 1440, h: 800 }), el('body:1>app-root:1>app-login:1>div:1', 'div', { w: 1440, h: 800 }), el('body:1>app-root:1>app-login:1>div:1>form:1', 'form', { x: 530, y: 204, w: 380, h: 392 }), el('body:1>app-root:1>app-login:1>div:1>form:1>h2:1', 'h2', { x: 563, y: 283, text: 'Вхід' })] };
  assert.deepEqual(compareSkeletonsPolicy(ref, host, 0.5, 1).diffs, []);
  const noTitle = { pageHeight: 800, els: host.els.filter((e) => e.tag !== 'h2') };
  assert.match(compareSkeletonsPolicy(ref, noTitle, 0.5, 1).diffs.join('|'), /MISSING body:1>div:2>form:1>h2:1/);
  const moved = { pageHeight: 800, els: host.els.map((e) => (e.tag === 'h2' ? { ...e, y: 283 + 10 } : e)) };
  assert.match(compareSkeletonsPolicy(ref, moved, 0.5, 1).diffs.join('|'), /ГЕОМЕТРІЯ body:1>div:2>form:1>h2:1\.y/);
  const far = { pageHeight: 800, els: host.els.map((e) => (e.tag === 'h2' ? { ...e, y: 283 + 200 } : e)) };
  assert.match(compareSkeletonsPolicy(ref, far, 0.5, 1).diffs.join('|'), /MISSING .*h2:1.*EXTRA|EXTRA.*h2/s);
});

test('G5: у фідбеку є область розбіжності й еталонні елементи під нею; різна ширина називає найширший елемент', async () => {
  const { PNG } = await import('pngjs');
  const mk = (w: number, h: number, fill: number, patch?: [number, number, number, number]): Buffer => {
    const p = new PNG({ width: w, height: h }); p.data.fill(255);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; p.data[i] = p.data[i + 1] = p.data[i + 2] = fill; }
    if (patch) for (let y = patch[1]; y <= patch[3]; y++) for (let x = patch[0]; x <= patch[2]; x++) { const i = (y * w + x) * 4; p.data[i] = 0; p.data[i + 1] = 0; p.data[i + 2] = 0; }
    return PNG.sync.write(p);
  };
  const { ctx } = await setup([same('a', { refPng: 200, aaPng: 200, gotPng: 200 }), same('b', { refPng: 200, aaPng: 200, gotPng: 200 })], POLICY);
  const dirs = { ref: join(ctx.control.dir, 'visible/ref'), cap: (ctx.state.captures.get('visible') as string) };
  const el = { key: 'body:1>div:1>button:1', tag: 'button', text: 'Зберегти', x: 2, y: 2, w: 12, h: 6, styles: {} };
  const flat = { ...el, key: 'zero-h', tag: 'i', text: '', w: 4, h: 0 };
  await writeFile(join(dirs.ref, 's__a__800.png'), mk(40, 40, 200)); await writeFile(join(ctx.control.dir, 'aa', 's__a__800.png'), mk(40, 40, 200));
  await writeFile(join(dirs.cap, 's__a__800.png'), mk(40, 40, 200, [3, 3, 12, 8]));
  await writeFile(join(dirs.ref, 's__a__800.json'), JSON.stringify([{ step: 'load', skeleton: { pageHeight: 40, els: [flat, el] } }]));
  await writeFile(join(dirs.ref, 's__b__800.png'), mk(40, 40, 200)); await writeFile(join(ctx.control.dir, 'aa', 's__b__800.png'), mk(40, 40, 200));
  await writeFile(join(dirs.cap, 's__b__800.png'), mk(30, 40, 200));
  await writeFile(join(dirs.ref, 's__b__800.json'), JSON.stringify([{ step: 'load', skeleton: { pageHeight: 40, els: [el, { ...el, key: 'body:1>div:2', tag: 'div', text: '', x: 0, w: 40 }] } }]));
  const r = await gate('G5').run(ctx, 'x');
  assert.equal(r.status, 'FAIL');
  const text = r.evidence.join('\n');
  assert.match(text, /скупчення: x 3–12, y 3–8 \(60 px\)/);
  assert.match(text, /підказка s:a:800: еталонні елементи в скупченнях розбіжності: x 3–12, y 3–8: body:1>div:1>button:1 «Зберегти»/);
  assert.doesNotMatch(text, /zero-h/);
  assert.match(text, /підказка s:b:800: ширина документа кандидата 30, еталона 40; найширший елемент еталона body:1>div:2/);
});
