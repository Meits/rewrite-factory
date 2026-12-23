// Роздача зібраного фронта з SPA-fallback; /api і вхід за ключем /stats/<ключ> проксуються на API_URL.
import { createServer, request } from 'node:http';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, extname, normalize } from 'node:path';

const port = Number(process.argv[2]);
const dist = join(process.cwd(), process.env.WEB_DIST ?? 'dist');
const root = existsSync(join(dist, 'index.html')) ? dist
  : [join(dist, 'browser'), ...readdirSync(dist).map((d) => join(dist, d, 'browser')), ...readdirSync(dist).map((d) => join(dist, d))].find((d) => existsSync(join(d, 'index.html')));
if (root === undefined) { console.error('index.html не знайдено в ' + dist); process.exit(2); }
const api = process.env.API_URL ? new URL(process.env.API_URL) : undefined;
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff' };

// Рівно один сегмент: /stats і глибші шляхи малює Angular.
const KEY_LOGIN = /^\/stats\/[^/?#]+(?:[?#]|$)/;

createServer((req, res) => {
  if (api && (req.url?.startsWith('/api') || KEY_LOGIN.test(req.url ?? ''))) {
    const p = request({ host: api.hostname, port: api.port, path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
    p.on('error', () => { res.writeHead(502); res.end(); });
    req.pipe(p);
    return;
  }
  const path = normalize(decodeURIComponent((req.url ?? '/').split('?')[0])).replace(/^(\.\.[/\\])+/, '');
  let file = join(root, path);
  if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) file = join(root, 'index.html');
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
  res.end(readFileSync(file));
}).listen(port, '127.0.0.1');
