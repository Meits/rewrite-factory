import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { verifyChain } from '../adapters/chain-log.ts';
import { readEventsTail, readProgress } from './progress.ts';
import { collectStatus } from './status-cli.ts';
import { dirname } from 'node:path';
import { progressHealth } from '../core/run-progress.ts';

/** Зображення боргів лежать у Store: абсолютний шлях стає посиланням `/data/...`, чужі шляхи лишаються текстом. */
function withImageLinks(v: Awaited<ReturnType<typeof collectStatus>>, store: string): unknown {
  if (v === null) return v;
  const link = (p: string): string => (p.startsWith(store + sep) ? '/data/' + p.slice(store.length + 1).split(sep).map(encodeURIComponent).join('/') : p);
  return { ...v, debts: { ...v.debts, items: v.debts.items.map((d) => (d.images === undefined ? d : { ...d, images: d.images.map(link) })) } };
}

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.json': 'application/json; charset=utf-8', '.jsonl': 'text/plain; charset=utf-8', '.png': 'image/png', '.js': 'text/javascript' };

/** Лише читання: /data/* віддає тільки Store (звіти воріт уже без holdout-розмірів), решта = статичний переглядач. */
export function startViewer(storeDir: string, viewerDir: string, port: number): Promise<{ url: string; stop(): void }> {
  const store = resolve(storeDir); const view = resolve(viewerDir);
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'GET') { res.statusCode = 405; res.end('read-only'); return; }
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname === '/api/verify') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(await verifyChain(join(store, 'events.jsonl')))); return; }
      if (url.pathname === '/api/v2') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(withImageLinks(await collectStatus(dirname(store)), store))); return; }
      if (url.pathname === '/api/run') {
        const progress = await readProgress(store); const now = Date.now();
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ now: new Date(now).toISOString(), progress, health: progress ? progressHealth(progress, now) : null, events: await readEventsTail(store, 40) }));
        return;
      }
      const isData = url.pathname.startsWith('/data/');
      const root = isData ? store : view;
      const rel = normalize(decodeURIComponent(isData ? url.pathname.slice(6) : url.pathname === '/' ? '/index.html' : url.pathname));
      const abs = resolve(join(root, rel));
      if (abs !== root && !abs.startsWith(root + sep)) { res.statusCode = 403; res.end('forbidden'); return; }
      res.setHeader('content-type', TYPES[extname(abs)] ?? 'application/octet-stream');
      res.end(await readFile(abs));
    } catch { res.statusCode = 404; res.end('not found'); }
  });
  return new Promise((ok) => server.listen(port, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, stop: () => server.close() })));
}
