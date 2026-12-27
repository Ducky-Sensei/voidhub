import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { setObsHost } from './obs.js';
import { getState, setState } from './secrets.js';

/**
 * Who may open the hub. On your PC it only listens to the PC itself, so there is nothing to check.
 * On the Raspberry Pi (HUB_KEY is set) the whole home network could reach it, and it can control your bots and chat.
 * So only your PC gets in: "Start Void" introduces it with the key, also after your PC got a new address.
 * More devices: ALLOWED_IPS=192.168.1.50,192.168.1.51 in .env on the Pi.
 */
const KEY = process.env.HUB_KEY ?? '';
const EXTRA = (process.env.ALLOWED_IPS ?? '').split(',').map(s => s.trim()).filter(Boolean);
const OPEN = ['/api/health', '/api/pc/hello'];
let pc: string | null = null;

/** On the Pi every visit comes through the front door (pi/door), which passes on the real address and proves itself with the key. */
const address = (req: FastifyRequest) => (KEY && req.headers['x-void-door'] === KEY ? String(req.headers['x-forwarded-for'] ?? '') : req.ip).replace(/^::ffff:/i, '');
const local = (ip: string) => ip === '::1' || ip.startsWith('127.');
/** Docker's own address on its network. If visitors show up as this, their real address is hidden and must not be trusted. */
function gateway(): string | null {
  try {
    const hex = readFileSync('/proc/net/route', 'utf8').split('\n').map(l => l.split('\t')).find(f => f[1] === '00000000')?.[2];
    return hex ? hex.match(/../g)!.reverse().map(h => parseInt(h, 16)).join('.') : null;
  } catch { return null; }
}
const page = (ip: string) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Void hub</title>
<body style="background:#08070f;color:#e9e4ff;font:16px system-ui;display:grid;place-items:center;min-height:90vh"><div style="max-width:28em">
<h1>This device can't open the hub</h1><p>Only the streaming PC is allowed. On that PC, run <b>Start Void</b> and reload this page.</p><p style="color:#9a90c0">Your address: ${ip.replace(/[^\w.:]/g, '')}</p></div>`;

export async function setupAccess(app: FastifyInstance, log: (m: string) => void): Promise<void> {
  pc = (await getState<{ ip: string }>('pc'))?.ip ?? null;
  if (KEY && pc) setObsHost(pc);
  app.addHook('onRequest', async (req, reply) => {
    // other websites open in your browser must not be able to use the hub
    const origin = req.headers.origin;
    if (origin && (req.method !== 'GET' || req.headers.upgrade) && URL.parse(origin)?.host !== req.headers.host) return reply.code(403).send({ error: 'request from another website refused' });
    if (!KEY || OPEN.includes(req.url.split('?')[0])) return;
    const ip = address(req);
    if ((local(ip) && !req.headers['x-void-door']) || ip === pc || EXTRA.includes(ip)) return;
    return reply.code(403).type('text/html').send(page(ip));
  });
  app.post('/api/pc/hello', async (req, reply) => {
    if (!KEY) return { ok: true, ip: null };
    const given = Buffer.from(String((req.body as { key?: unknown } | null)?.key ?? '')), want = Buffer.from(KEY);
    if (given.length !== want.length || !timingSafeEqual(given, want)) {
      await new Promise(r => setTimeout(r, 1000));
      return reply.code(403).send({ error: 'wrong key' });
    }
    const ip = address(req);
    if (local(ip) || ip === gateway()) return reply.code(409).send({ error: 'Docker hides the address of your PC (rootless Docker or a proxy in front of the hub)' });
    if (ip !== pc) { log(`PC is now ${ip}`); pc = ip; await setState('pc', { ip }); }
    setObsHost(ip);
    return { ok: true, ip };
  });
}
