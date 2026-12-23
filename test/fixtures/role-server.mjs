import { createServer } from 'node:http';

const SECRET = process.argv.includes('--broken-login') ? 'nope' : 'sid-admin';
createServer((req, res) => {
  if (req.url === '/') { res.end('ok'); return; }
  if (req.url === '/api/auth/login' && req.method === 'POST') {
    let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
      const { email, password } = JSON.parse(b);
      if (email === 'admin@x.test' && password === 'pw') { res.setHeader('set-cookie', `sid=${SECRET}; HttpOnly`); res.end('{"ok":true}'); } else { res.statusCode = 401; res.end('{}'); }
    });
    return;
  }
  if (req.url === '/api/me') {
    if (req.headers.cookie !== 'sid=sid-admin') { res.statusCode = 401; res.end('{"error":"auth"}'); return; }
    res.end('{"role":"admin"}'); return;
  }
  if (req.url === '/api/public') { res.end('{"v":1}'); return; }
  res.statusCode = 404; res.end('{}');
}).listen(Number(process.argv.at(-1)), '127.0.0.1');
