import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { listItems } from './src/api.js';
const port = Number(process.argv[2]);
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png' };
createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  if (url.pathname === '/api/items') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(listItems())); return; }
  const p = normalize(url.pathname === '/' ? '/index.html' : url.pathname);
  try { const b = await readFile(join('dist', p)); res.setHeader('content-type', types[extname(p)] ?? 'application/octet-stream'); res.end(b); }
  catch { res.statusCode = 404; res.end('not found'); }
}).listen(port, '127.0.0.1');
