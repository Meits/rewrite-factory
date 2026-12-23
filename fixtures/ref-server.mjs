// Сервер «оригіналу» для фікстур: статика + /api/items. Лише читання.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
const root = process.argv[2];
const port = Number(process.argv[3]);
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png' };
const items = [{ id: 1001, client: 'Іваненко', status: 'paid', total: 1200 }, { id: 1002, client: 'Петренко', status: 'pending', total: 830 }, { id: 1003, client: 'Шевченко', status: 'cancelled', total: 450 }];
createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  if (url.pathname === '/api/items') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ items: items.map((i) => ({ ...i, requestedAt: Date.now() })) })); return; }
  const p = normalize(url.pathname === '/' ? '/index.html' : url.pathname);
  try { const b = await readFile(join(root, p)); res.setHeader('content-type', types[extname(p)] ?? 'application/octet-stream'); res.end(b); }
  catch { res.statusCode = 404; res.end('not found'); }
}).listen(port, '127.0.0.1');
