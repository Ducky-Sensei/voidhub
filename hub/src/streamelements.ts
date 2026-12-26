import WebSocket from 'ws';
import { randomBytes } from 'node:crypto';
import { pool } from './db.js';
import { recordEvent } from './events.js';
import { highlight } from './highlights.js';
import { award } from './ranks.js';
import { findViewerByLogin } from './twitch.js';

/**
 * StreamElements tips → our own donation highlight (alert, sounds, Activity, event log).
 * Uses StreamElements' realtime "Astro" WebSocket with your account's JWT token
 * (StreamElements dashboard → Account → Channels → Show secrets → JWT token).
 * Switch off StreamElements' own tip alert, so tips aren't announced twice.
 */
const ASTRO_URL = 'wss://astro.streamelements.com';
const TOPICS = ['channel.tips'];

export const seStatus = { configured: false, connected: false, subscribed: false, error: null as string | null, lastTipAt: null as string | null };

let token: string | null = null;
let socket: WebSocket | null = null;
let notify: () => void = () => {};
let log: (m: string) => void = () => {};
let retry: NodeJS.Timeout | null = null;
let backoff = 5000;
const seen = new Set<string>();

export async function startStreamElements(onChange: () => void, logger: (m: string) => void): Promise<void> {
  notify = onChange; log = logger;
  const r = await pool.query<{ value: { jwt: string } }>(`select value from secrets where key = 'streamelements'`);
  token = r.rows[0]?.value?.jwt ?? null;
  seStatus.configured = !!token;
  if (token) connect();
  notify();
}

export async function saveStreamElementsToken(jwt: string): Promise<void> {
  const t = jwt.trim().replace(/^Bearer\s+/i, '');
  if (t.split('.').length !== 3 || t.length < 100) throw new Error('that does not look like a StreamElements JWT token');
  await pool.query(
    `insert into secrets (key, value, updated_at) values ('streamelements', $1, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()`, [JSON.stringify({ jwt: t })]);
  token = t; seStatus.configured = true; seStatus.error = null;
  socket?.close();
  connect();
  notify();
}

function schedule() {
  if (retry || !token) return;
  retry = setTimeout(() => { retry = null; connect(); }, backoff);
  backoff = Math.min(backoff * 2, 60_000);
}

function connect() {
  if (!token) return;
  const ws = new WebSocket(ASTRO_URL);
  socket = ws;
  ws.on('open', () => {
    seStatus.connected = true; notify();
    for (const topic of TOPICS) ws.send(JSON.stringify({ type: 'subscribe', nonce: randomBytes(8).toString('hex'), data: { topic, token, token_type: 'jwt' } }));
  });
  ws.on('message', raw => {
    let m: any; try { m = JSON.parse(raw.toString()); } catch { return; }
    if (m.type === 'response') {
      if (m.error) { seStatus.error = `StreamElements refused: ${m.error}${m.data?.message ? ` (${m.data.message})` : ''}`; log(seStatus.error); }
      else { seStatus.subscribed = true; seStatus.error = null; backoff = 5000; log('StreamElements tips connected'); }
      notify();
    } else if (m.type === 'message' && m.topic === 'channel.tips') {
      void onTip(m.data ?? {});
    } else if (m.type === 'reconnect') {
      ws.close();
    }
  });
  ws.on('close', () => {
    if (socket !== ws) return;
    socket = null; Object.assign(seStatus, { connected: false, subscribed: false }); notify(); schedule();
  });
  ws.on('error', err => { seStatus.error = err.message; log(`StreamElements socket error: ${err.message}`); });
}

/** Tip payloads have changed shape over the years; read the fields defensively. */
async function onTip(d: any): Promise<void> {
  const don = d.donation ?? d.data?.donation ?? d;
  const id = String(d._id ?? d.id ?? d.data?._id ?? don._id ?? `${don.user?.username}-${don.amount}-${d.createdAt ?? Date.now()}`);
  if (seen.has(id)) return;
  seen.add(id); if (seen.size > 500) seen.delete(seen.values().next().value as string);
  const user = String(don.user?.username ?? don.username ?? d.username ?? 'Anonymous');
  const amount = Number(don.amount ?? d.amount ?? 0);
  const currency = String(don.currency ?? d.currency ?? 'EUR').toUpperCase();
  const message = String(don.message ?? d.message ?? '').trim().slice(0, 300) || undefined;
  seStatus.lastTipAt = new Date().toISOString(); notify();
  await recordEvent('streamelements', 'tip', { ...d, user_login: user.toLowerCase() });
  await highlight({ kind: 'donation', user, login: user.toLowerCase(), amount, currency, message });
  // Void mass: tippers log in with Twitch, so the tip name is their Twitch login
  if (amount > 0 && user !== 'Anonymous') {
    const v = await findViewerByLogin(user);
    if (v) await award(v.user_id, v.login, v.display_name, 'tipPerEuro', amount);
    else log(`tip from "${user}" earned no mass (no matching Twitch viewer)`);
  }
}
