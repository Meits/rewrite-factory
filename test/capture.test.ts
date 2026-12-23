import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capture } from '../src/adapters/browser.ts';
import { diffPngs } from '../src/adapters/png-diff.ts';
import type { Catalog } from '../src/core/catalog.ts';

const LOGO = new URL('../fixtures/reference/logo.png', import.meta.url).pathname;
const PAGE = `<!doctype html><meta charset=utf-8><body style="margin:0">
<div id=car style="height:200px;background:#888"></div>
<div style="height:2500px"></div><img loading=lazy src="/logo.png" width=48 height=48>
<script>setInterval(()=>{document.getElementById('car').style.background='hsl('+Math.floor(Math.random()*360)+',70%,50%)'},15)</script>`;
const CAT: Catalog = { version: 1, slices: [{ id: 'c', route: '/', states: [{ id: 'default', actions: [] }] }] };

async function withServer<T>(fn: (url: string) => Promise<T>): Promise<T> {
  const logo = await readFile(LOGO);
  const srv = createServer((req, res) => { if (req.url === '/logo.png') { res.setHeader('content-type', 'image/png'); res.end(logo); } else { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(PAGE); } });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try { return await fn(`http://127.0.0.1:${(srv.address() as { port: number }).port}`); } finally { srv.close(); srv.closeAllConnections(); }
}

test('ledger детермінізму: карусель з таймером знімається стабільно лише із заморозкою', { timeout: 120000 }, async () => {
  await withServer(async (url) => {
    const dir = await mkdtemp(join(tmpdir(), 'rf-cap-'));
    const shoot = async (name: string, freeze: boolean) => { await capture({ baseUrl: url, catalog: CAT, viewports: [400], outDir: join(dir, name), readOnly: false, freezeTimers: freeze }); return join(dir, name, 'c__default__400.png'); };
    const a = await shoot('a', true); const b = await shoot('b', true);
    assert.equal((await diffPngs('k', a, b, 0)).diffPixels, 0, 'із заморозкою два знімки збігаються');
    const c = await shoot('c', false); const d = await shoot('d', false);
    assert.ok((await diffPngs('k', c, d, 0)).diffPixels > 0, 'без заморозки карусель розходиться (доводить, що тест чутливий)');
  });
});

test('lazy-зображення нижче першого екрана підвантажується й потрапляє в список активів', { timeout: 60000 }, async () => {
  await withServer(async (url) => {
    const dir = await mkdtemp(join(tmpdir(), 'rf-cap-'));
    await capture({ baseUrl: url, catalog: CAT, viewports: [400], outDir: dir, readOnly: false });
    const assets = JSON.parse(await readFile(join(dir, 'c__default__400.assets.json'), 'utf8')) as { kind: string; bytes: number }[];
    assert.equal(assets.filter((a) => a.kind === 'image').length, 1);
  });
});

test('захист від порожнього проходу: лишився плейсхолдер завантаження = знімок не приймається; rAF не заморожується за замовчуванням', { timeout: 120000 }, async () => {
  const pages: Record<string, string> = {
    '/stuck': '<!doctype html><meta charset=utf-8><div class="app-skeleton" style="height:50px;background:#ddd"></div>',
    '/ok': '<!doctype html><meta charset=utf-8><div id=x class="app-skeleton">...</div><script>requestAnimationFrame(()=>{document.getElementById("x").remove();document.body.append("готово")})</script>',
  };
  const srv = createServer((req, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(pages[req.url ?? ''] ?? ''); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const cat = (route: string): Catalog => ({ version: 1, slices: [{ id: 's', route, states: [{ id: 'load', actions: [] }] }] });
    const opts = { baseUrl: url, viewports: [400], readOnly: true, tolerateFailures: true, loadingSelector: '.app-skeleton', loadingTimeoutMs: 1500 } as const;
    const d1 = await mkdtemp(join(tmpdir(), 'rf-cap-'));
    assert.deepEqual(await capture({ ...opts, catalog: cat('/stuck'), outDir: d1 }), []);
    assert.match(JSON.parse(await readFile(join(d1, 's__load__400.error.json'), 'utf8')).message, /не догрузилась/);
    const d2 = await mkdtemp(join(tmpdir(), 'rf-cap-'));
    assert.deepEqual(await capture({ ...opts, catalog: cat('/ok'), outDir: d2 }), ['s:load:400']); // rAF працює, плейсхолдер зник
  } finally { srv.close(); srv.closeAllConnections(); }
});
