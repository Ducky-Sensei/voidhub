// The front door of the Pi: http://pi-status.local shows the status page, http://voidhub.local goes to the hub.
// Its own small container, so the status page still works when the hub does not. It has no access to Docker:
// it only reads the file that pi-status.py writes.
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';

// When another web server has port 80 (Caddy), it passes visitors on and proves itself with this key (install.sh)
const FRONT = process.env.FRONT_KEY ?? '';
const HUB = { host: process.env.HUB_HOST ?? 'hub', port: 8620 }, KEY = process.env.HUB_KEY ?? '';
const FILE = process.env.PI_STATUS_FILE ?? '/status/status.json';
const PAGE = new URL('./status.html', import.meta.url);
const clean = ip => (ip ?? '').replace(/^::ffff:/i, '');
const isPi = req => /^pi(-status)?(\.local|\.fritz\.box)?$/i.test((req.headers.host ?? '').replace(/:\d+$/, ''));

// tells the hub who is really visiting; the key proves that it comes from here
const fronted = req => FRONT.length >= 32 && req.headers['x-void-front'] === FRONT;
const visitor = req => clean(fronted(req) ? String(req.headers['x-forwarded-for'] ?? '') : req.socket.remoteAddress);
const headers = req => { const h = { ...req.headers, 'x-void-door': KEY, 'x-forwarded-for': visitor(req) }; delete h['x-void-front']; return h; };
// the web server in front must know the real address; an address of Docker itself could be anyone
const hidden = req => fronted(req) && !/^\/api\/health(\?|$)/.test(req.url) && !/^(?!127\.|172\.(1[6-9]|2\d|3[01])\.)\d+(\.\d+){3}$/.test(visitor(req));
const send = (res, code, type, body) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' }); res.end(body); };

async function status(req, res) {
  const path = req.url.split('?')[0];
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'text/plain', 'read only');
  if (path === '/status.json') {
    try { return send(res, 200, 'application/json', await readFile(FILE)); }
    catch { return send(res, 200, 'application/json', '{"time":0}'); }
  }
  if (path === '/favicon.ico') return send(res, 204, 'image/x-icon', '');
  if (path !== '/') { res.writeHead(302, { location: '/' }); return res.end(); }
  return send(res, 200, 'text/html; charset=utf-8', await readFile(PAGE));
}
const down = host => `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="5"><title>Void hub</title><body style="background:#08070f;color:#e9e4ff;font:16px system-ui;display:grid;place-items:center;min-height:90vh"><div>
<h1>The hub is not answering</h1><p>It may just be starting. This page tries again every 5 seconds.</p><p><a style="color:#ff8a3d" href="http://pi-status.local${/:\d+$/.exec(host ?? '')?.[0] ?? ''}/">Look at the Pi</a></p></div>`;

const server = http.createServer((req, res) => {
  if (isPi(req)) return void status(req, res).catch(() => send(res, 500, 'text/plain', 'error'));
  if (hidden(req)) return send(res, 421, 'text/plain', 'The web server in front of the hub hides who is visiting. Use the address with :8620.');
  const up = http.request({ ...HUB, method: req.method, path: req.url, headers: headers(req) }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  up.on('error', () => { if (res.headersSent) res.destroy(); else send(res, 502, 'text/html; charset=utf-8', down(req.headers.host)); });
  res.on('close', () => up.destroy());
  req.pipe(up);
});
// live connections (dashboard, OBS sources)
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  if (isPi(req) || hidden(req)) return socket.destroy();
  const up = http.request({ ...HUB, method: 'GET', path: req.url, headers: headers(req) });
  up.on('upgrade', (r, hub, first) => {
    const lines = []; for (let i = 0; i < r.rawHeaders.length; i += 2) lines.push(`${r.rawHeaders[i]}: ${r.rawHeaders[i + 1]}`);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join('\r\n')}\r\n\r\n`);
    if (first.length) socket.write(first); if (head.length) hub.write(head);
    hub.on('error', () => socket.destroy()); hub.on('close', () => socket.destroy()); socket.on('close', () => hub.destroy());
    for (const s of [socket, hub]) { s.setTimeout(0); s.setKeepAlive(true, 30_000); }
    socket.pipe(hub).pipe(socket);
  });
  up.on('response', r => { socket.end(`HTTP/1.1 ${r.statusCode} ${r.statusMessage}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`); r.resume(); });
  up.on('error', () => socket.destroy());
  up.end();
});
server.requestTimeout = 0;
server.listen(8080, () => console.log('door open'));
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => process.exit(0));
await stat(FILE).catch(() => console.log('no status yet'));
