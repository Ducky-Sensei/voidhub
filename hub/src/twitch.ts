import WebSocket from 'ws';
import { pool } from './db.js';
import { isOptedOut, recordEvent } from './events.js';
import { deleteSecret, getSecret, setSecret } from './secrets.js';
import { handleChatCommand } from './chatcommands.js';
import { playSound } from './commands.js';
import { broadcast } from './live.js';
import { award, awardChat, awardPresence, rankOf, setRankHooks } from './ranks.js';
import { highlight } from './highlights.js';

/**
 * Twitch link: OAuth login (tokens stored in the local DB), EventSub over WebSocket (no public URL
 * needed), and while live a once-a-minute poll of viewer count and chatter list.
 * Every notification is stored raw via recordEvent, then projected into viewers/messages/streams.
 */
const EVENTSUB_URL = process.env.TWITCH_EVENTSUB_URL ?? 'wss://eventsub.wss.twitch.tv/ws';
// other addresses are only used by tests
export const ID_URL = process.env.TWITCH_ID_URL ?? 'https://id.twitch.tv/oauth2';
export const API_URL = process.env.TWITCH_API_URL ?? 'https://api.twitch.tv/helix';
export const SCOPES = [
  'user:read:chat', 'user:write:chat', 'moderator:read:chatters', 'moderator:read:followers',
  'channel:read:subscriptions', 'bits:read', 'channel:read:redemptions', 'channel:manage:redemptions', 'channel:moderate',
];

export type AppConfig = { clientId: string; clientSecret?: string };
export type Token = { access: string; refresh: string; expiresAt: number; scopes: string[] };

export const twitchStatus = {
  configured: false, authorized: false, eventsub: false, login: null as string | null, userId: null as string | null,
  live: false, startedAt: null as string | null, title: null as string | null, game: null as string | null, viewers: null as number | null, streamId: null as number | null,
  failedSubscriptions: [] as string[], error: null as string | null,
  pendingLogin: null as null | { userCode: string; uri: string; expiresAt: number },
  hasSecret: false,
};

let app: AppConfig | null = null;
export const getApp = () => app;
let token: Token | null = null;
let notify: () => void = () => {};
let log: (m: string) => void = () => {};

// ---------------------------------------------------------------- setup + OAuth
/**
 * A chat message as the dashboard and the stream chat module show it: name colour, Twitch badges,
 * text split into text/emote pieces (emotes become images), and the viewer's Void rank (none for you).
 */
export function chatView(ev: any, ts: string, tier: number | null) {
  const fragments = (ev.message?.fragments ?? []).map((f: any) =>
    f.type === 'emote' && f.emote?.id ? { type: 'emote', text: f.text, id: f.emote.id } : { type: 'text', text: f.text });
  return {
    id: ev.message_id, ts, userId: ev.chatter_user_id, name: ev.chatter_user_name, color: ev.color,
    text: ev.message?.text ?? '', fragments, badges: (ev.badges ?? []).map((b: any) => b.set_id),
    tier: ev.chatter_user_id === twitchStatus.userId ? null : tier,
  };
}

/** The chat bot (twitchbot.ts) plugs in here: it sees every chat message and stream change, and sends messages as its own account. */
export type StreamInfo = { id: string; title: string; game: string; startedAt: string; login: string; name: string; thumbnail: string };
type BotHooks = {
  say: (message: string) => Promise<boolean>;
  checkSent: (answer: unknown) => void;
  sendFailed: (err: Error) => void;
  onChat: (ev: any) => Promise<void>;
  isBot: (userId: string) => boolean;
  onStream: (stream: StreamInfo | null) => Promise<void>;
};
let bot: BotHooks = { say: async () => false, checkSent: () => {}, sendFailed: () => {}, onChat: async () => {}, isBot: () => false, onStream: async () => {} };
export const setBotHooks = (h: BotHooks) => { bot = h; };

/** Send a chat message as the bot account, or as your own account while no bot is connected. */
export async function sendChat(message: string): Promise<void> {
  const b = twitchStatus.userId;
  if (!b || await bot.say(message)) return;
  try { bot.checkSent(await helix('POST', 'chat/messages', { broadcaster_id: b, sender_id: b, message: message.slice(0, 450) })); }
  catch (err) { bot.sendFailed(err as Error); }
}

export async function startTwitch(onChange: () => void, logger: (m: string) => void): Promise<void> {
  notify = onChange; log = logger;
  setRankHooks({ broadcasterId: () => twitchStatus.userId, streamId: () => twitchStatus.streamId, say: sendChat });
  app = await getSecret<AppConfig>('twitch.app');
  token = await getSecret<Token>('twitch.token');
  twitchStatus.configured = !!app; twitchStatus.hasSecret = !!app?.clientSecret;
  twitchStatus.authorized = !!token;
  notify();
  if (app && token) await begin();
}

/** Client secret is only needed for apps registered as "Confidential" (Twitch requires it to renew logins). */
export async function saveAppConfig(clientId: string, clientSecret?: string): Promise<void> {
  const id = clientId.trim(), secret = clientSecret?.trim();
  if (!/^[a-z0-9]{20,40}$/i.test(id)) throw new Error('that does not look like a Twitch Client ID');
  if (secret && !/^[a-z0-9]{20,40}$/i.test(secret)) throw new Error('that does not look like a Twitch Client Secret');
  app = { clientId: id, ...(secret ? { clientSecret: secret } : {}) };
  await setSecret('twitch.app', app);
  twitchStatus.configured = true; twitchStatus.error = null; twitchStatus.hasSecret = !!app.clientSecret;
  notify();
}

/**
 * Device code login (no redirect URL, no HTTPS, no client secret): Twitch gives a short code,
 * you approve it on twitch.tv/activate, and the hub polls until the approval arrives.
 */
let deviceLoginRun = 0;
export async function startDeviceLogin(): Promise<{ userCode: string; uri: string }> {
  if (!app) throw new Error('Twitch app not configured');
  const r = await fetch(`${ID_URL}/device`, { method: 'POST',
    body: new URLSearchParams({ client_id: app.clientId, scopes: SCOPES.join(' ') }) });
  if (!r.ok) throw new Error(`Twitch refused the login request: ${r.status} ${await r.text()}`);
  const d = await r.json() as { device_code: string; user_code: string; verification_uri: string; expires_in: number; interval: number };
  twitchStatus.pendingLogin = { userCode: d.user_code, uri: d.verification_uri, expiresAt: Date.now() + d.expires_in * 1000 };
  twitchStatus.error = null; notify();
  const run = ++deviceLoginRun;
  void (async () => {
    let wait = Math.max(d.interval, 2) * 1000;
    while (run === deviceLoginRun && Date.now() < twitchStatus.pendingLogin!.expiresAt) {
      await new Promise(res => setTimeout(res, wait));
      if (run !== deviceLoginRun) return;
      const t = await fetch(`${ID_URL}/token`, { method: 'POST', body: new URLSearchParams({
        client_id: app!.clientId, scopes: SCOPES.join(' '), device_code: d.device_code,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }) }).catch(() => null);
      if (!t) continue;
      if (t.ok) {
        twitchStatus.pendingLogin = null;
        await storeToken(await t.json());
        stopAll(); await begin();
        return;
      }
      const msg = (await t.json().catch(() => ({}))) as { message?: string };
      if (msg.message === 'authorization_pending') continue;
      if (msg.message === 'slow_down') { wait += 2000; continue; }
      twitchStatus.pendingLogin = null; twitchStatus.error = `Twitch login failed: ${msg.message ?? t.status}`; notify();
      return;
    }
    if (run === deviceLoginRun && twitchStatus.pendingLogin) { twitchStatus.pendingLogin = null; twitchStatus.error = 'Login code expired: try again'; notify(); }
  })();
  return { userCode: d.user_code, uri: d.verification_uri };
}

async function storeToken(j: { access_token: string; refresh_token: string; expires_in: number; scope: string[] }) {
  token = { access: j.access_token, refresh: j.refresh_token, expiresAt: Date.now() + j.expires_in * 1000, scopes: j.scope ?? [] };
  await setSecret('twitch.token', token);
  twitchStatus.authorized = true; twitchStatus.error = null;
}

async function refreshToken(): Promise<void> {
  if (!app || !token) throw new Error('not logged in to Twitch');
  const form = new URLSearchParams({ client_id: app.clientId, grant_type: 'refresh_token', refresh_token: token.refresh });
  if (app.clientSecret) form.set('client_secret', app.clientSecret);
  const r = await fetch(`${ID_URL}/token`, { method: 'POST', body: form });
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    log(`Twitch token refresh failed: ${r.status} ${detail}`);
    // only a real rejection ends the login; network trouble or Twitch outages (5xx, 429) are retried later
    if (r.status === 400 || r.status === 401) {
      token = null; await deleteSecret('twitch.token');
      const hint = /secret/i.test(detail) ? ' (set the app\'s Client Type to Public on dev.twitch.tv)' : '';
      Object.assign(twitchStatus, { authorized: false, error: `Twitch login ended: ${detail || r.status}${hint}. Connect again.` });
      stopAll(); notify();
    }
    throw new Error(`Twitch refresh failed (${r.status})`);
  }
  await storeToken(await r.json());
  log('Twitch token refreshed');
}

export async function helix<T = any>(method: string, path: string, body?: unknown, retried = false): Promise<T> {
  if (!app || !token) throw new Error('not logged in to Twitch');
  if (token.expiresAt - 60_000 < Date.now()) await refreshToken();
  const r = await fetch(`${API_URL}/${path}`, {
    method, headers: { 'Client-Id': app.clientId, Authorization: `Bearer ${token!.access}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  if (r.status === 401 && !retried) { await refreshToken(); return helix<T>(method, path, body, true); }
  if (!r.ok) throw new Error(`${method} ${path.split('?')[0]}: ${r.status} ${await r.text()}`);
  return (r.status === 204 ? null : await r.json()) as T;
}

/** Current sub tier ('1000', '2000', '3000') per viewer; viewers without a sub are left out. Null = Twitch did not say (or the channel has no subs yet). */
export async function subTiers(userIds: string[]): Promise<Map<string, string> | null> {
  if (!twitchStatus.userId || !userIds.length) return null;
  const out = new Map<string, string>();
  try {
    for (let i = 0; i < userIds.length; i += 100) {
      const ids = userIds.slice(i, i + 100).map(id => `&user_id=${encodeURIComponent(id)}`).join('');
      const r = await helix<{ data: { user_id: string; tier: string }[] }>('GET', `subscriptions?broadcaster_id=${twitchStatus.userId}&first=100${ids}`);
      for (const s of r.data) out.set(s.user_id, s.tier);
    }
    return out;
  } catch { return null; }
}

// ---------------------------------------------------------------- lifecycle
let pollTimer: NodeJS.Timeout | null = null;

async function begin(): Promise<void> {
  try {
    const me = await helix<{ data: { id: string; login: string }[] }>('GET', 'users');
    twitchStatus.userId = me.data[0].id; twitchStatus.login = me.data[0].login;
    log(`Twitch logged in as ${twitchStatus.login}`);
    await syncLive();
    connectEventSub();
    pollTimer = setInterval(() => { void poll(); }, 60_000);
  } catch (err) {
    twitchStatus.error = (err as Error).message; log(`Twitch start failed: ${twitchStatus.error}`);
    setTimeout(() => { if (token && !twitchStatus.eventsub) void begin(); }, 30_000).unref();
  }
  notify();
}

function stopAll() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  const s = socket; socket = null; s?.close();
  twitchStatus.eventsub = false;
}

export async function disconnectTwitch(): Promise<void> {
  stopAll(); token = null; await deleteSecret('twitch.token');
  Object.assign(twitchStatus, { authorized: false, login: null, userId: null, live: false, viewers: null });
  notify();
}

// ---------------------------------------------------------------- EventSub (WebSocket transport)
let socket: WebSocket | null = null;
let keepaliveTimer: NodeJS.Timeout | null = null;
const seen: string[] = []; const seenSet = new Set<string>();   // de-duplicate redelivered messages

function connectEventSub(url = EVENTSUB_URL, isReconnect = false) {
  const ws = new WebSocket(url);
  const armKeepalive = (seconds = 10) => {
    if (keepaliveTimer) clearTimeout(keepaliveTimer);
    keepaliveTimer = setTimeout(() => { log('EventSub keepalive missed, reconnecting'); ws.close(); }, (seconds + 10) * 1000);
  };
  ws.on('message', async raw => {
    let m: any; try { m = JSON.parse(raw.toString()); } catch { return; }
    const kind = m.metadata?.message_type;
    if (ws === socket || kind === 'session_welcome') armKeepalive(m.payload?.session?.keepalive_timeout_seconds ?? undefined);
    try {
      if (kind === 'session_welcome') {
        const old = socket; socket = ws;
        if (!isReconnect) await subscribeAll(m.payload.session.id);
        old?.close();
        twitchStatus.eventsub = true; notify();
        log(`EventSub ${isReconnect ? 're' : ''}connected`);
      } else if (kind === 'notification') {
        const id = m.metadata.message_id as string;
        if (seenSet.has(id)) return;
        seenSet.add(id); seen.push(id); if (seen.length > 1000) seenSet.delete(seen.shift()!);
        await onNotification(m.payload.subscription.type, m.payload.event, m.metadata.message_timestamp);
      } else if (kind === 'session_reconnect') {
        connectEventSub(m.payload.session.reconnect_url, true);   // subscriptions carry over
      } else if (kind === 'revocation') {
        log(`EventSub subscription revoked: ${m.payload.subscription.type} (${m.payload.subscription.status})`);
      }
    } catch (err) { log(`EventSub handling error: ${(err as Error).message}`); }
  });
  ws.on('close', () => {
    if (ws !== socket) return;          // an old socket replaced by a reconnect
    socket = null; twitchStatus.eventsub = false; notify();
    if (token) setTimeout(() => { if (!socket && token) connectEventSub(); }, 5000).unref();
  });
  ws.on('error', err => log(`EventSub socket error: ${err.message}`));
}

async function subscribeAll(sessionId: string) {
  const b = twitchStatus.userId!;
  const subs: [type: string, version: string, condition: Record<string, string>][] = [
    ['channel.chat.message', '1', { broadcaster_user_id: b, user_id: b }],
    ['channel.chat.message_delete', '1', { broadcaster_user_id: b, user_id: b }],
    ['channel.chat.clear_user_messages', '1', { broadcaster_user_id: b, user_id: b }],
    ['channel.chat.notification', '1', { broadcaster_user_id: b, user_id: b }],
    ['channel.follow', '2', { broadcaster_user_id: b, moderator_user_id: b }],
    ['channel.subscribe', '1', { broadcaster_user_id: b }],
    ['channel.subscription.gift', '1', { broadcaster_user_id: b }],
    ['channel.subscription.message', '1', { broadcaster_user_id: b }],
    ['channel.cheer', '1', { broadcaster_user_id: b }],
    ['channel.raid', '1', { to_broadcaster_user_id: b }],
    ['channel.ban', '1', { broadcaster_user_id: b }],
    ['channel.channel_points_custom_reward_redemption.add', '1', { broadcaster_user_id: b }],
    ['channel.update', '2', { broadcaster_user_id: b }],
    ['stream.online', '1', { broadcaster_user_id: b }],
    ['stream.offline', '1', { broadcaster_user_id: b }],
  ];
  const failed: string[] = [];
  await Promise.all(subs.map(async ([type, version, condition]) => {
    try { await helix('POST', 'eventsub/subscriptions', { type, version, condition, transport: { method: 'websocket', session_id: sessionId } }); }
    catch (err) { failed.push(type); log(`EventSub subscribe ${type} failed: ${(err as Error).message}`); }
  }));
  twitchStatus.failedSubscriptions = failed;
}

// ---------------------------------------------------------------- projections
/**
 * Find a viewer by Twitch login (e.g. a StreamElements tipper, who tips logged in with Twitch).
 * Unknown logins are looked up on Twitch and stored, so a first-time tipper still earns mass.
 */
export async function findViewerByLogin(login: string): Promise<{ user_id: string; login: string; display_name: string | null } | null> {
  const l = login.trim().toLowerCase();
  if (!/^[a-z0-9_]{2,25}$/.test(l) || isOptedOut(null, l)) return null;
  const r = await pool.query('select user_id, login, display_name from viewers where lower(login) = $1 limit 1', [l]);
  if (r.rows[0]) return r.rows[0];
  try {
    const u = (await helix<{ data: { id: string; login: string; display_name: string }[] }>('GET', `users?login=${encodeURIComponent(l)}`)).data[0];
    if (!u || isOptedOut(u.id, u.login)) return null;
    await upsertViewer(u.id, u.login, u.display_name);
    return { user_id: u.id, login: u.login, display_name: u.display_name };
  } catch { return null; }
}

async function upsertViewer(userId: string, login: string, name: string | null, messages = 0): Promise<number> {
  const r = await pool.query<{ message_count: number }>(
    `insert into viewers (user_id, login, display_name, message_count) values ($1, $2, $3, $4)
     on conflict (user_id) do update set login = excluded.login, display_name = coalesce(excluded.display_name, viewers.display_name),
       last_seen = now(), message_count = viewers.message_count + $4
     returning message_count`, [userId, login, name, messages]);
  return r.rows[0]?.message_count ?? 0;
}

async function onNotification(type: string, ev: any, timestamp: string) {
  const stored = await recordEvent('twitch', type, ev, twitchStatus.streamId ?? undefined);
  if (!stored) return;   // viewer opted out of recording
  switch (type) {
    case 'channel.chat.message': {
      const count = await upsertViewer(ev.chatter_user_id, ev.chatter_user_login, ev.chatter_user_name, 1);
      await pool.query(
        `insert into messages (id, ts, stream_id, user_id, login, text) values ($1, $2, $3, $4, $5, $6) on conflict (id) do nothing`,
        [ev.message_id, timestamp, twitchStatus.streamId, ev.chatter_user_id, ev.chatter_user_login, ev.message?.text ?? '']);
      const text: string = ev.message?.text ?? '';
      if (bot.isBot(ev.chatter_user_id)) {   // the bot's own lines are shown, but earn nothing and trigger nothing
        broadcast({ t: 'chat', ...chatView(ev, timestamp, null) }, ['control', 'widget']);
        break;
      }
      await awardChat(ev.chatter_user_id, ev.chatter_user_login, ev.chatter_user_name);
      // enriched copy for the dashboard chat (with the viewer's Void rank)
      const rank = await rankOf(ev.chatter_user_id);
      broadcast({ t: 'chat', ...chatView(ev, timestamp, rank.tier) }, ['control', 'widget']);
      // first message we've ever seen from this viewer (not you)
      if (count === 1 && ev.chatter_user_id !== twitchStatus.userId)
        await highlight({ kind: 'first_chat', user: ev.chatter_user_name, login: ev.chatter_user_login, message: text.slice(0, 200) });
      if (text.startsWith('!')) {
        const privileged = (ev.badges ?? []).some((b: any) => b.set_id === 'broadcaster' || b.set_id === 'moderator');
        const result = await handleChatCommand({ userId: ev.chatter_user_id, login: ev.chatter_user_login, name: ev.chatter_user_name, text, privileged });
        if (result === 'cooldown') log(`command on cooldown: ${text.split(/\s/)[0]} by ${ev.chatter_user_login}`);
      }
      await bot.onChat(ev);
      break;
    }
    case 'channel.chat.message_delete':
      await pool.query('update messages set deleted = true where id = $1', [ev.message_id]);
      broadcast({ t: 'chat_delete', id: ev.message_id }, ['widget']);
      break;
    case 'channel.chat.clear_user_messages':
      await pool.query(`update messages set deleted = true where user_id = $1 and ts > now() - interval '1 day'`, [ev.target_user_id]);
      broadcast({ t: 'chat_clear_user', userId: ev.target_user_id }, ['widget']);
      break;
    case 'channel.follow': {
      await upsertViewer(ev.user_id, ev.user_login, ev.user_name);
      // first follow only earns mass (unfollow/refollow can't be farmed)
      const prev = await pool.query<{ had: boolean }>(
        `update viewers v set profile = v.profile || jsonb_build_object('followed_at', $2::text)
         from (select profile ? 'followed_at' as had from viewers where user_id = $1) p where v.user_id = $1 returning p.had`, [ev.user_id, ev.followed_at]);
      // unfollow + refollow doesn't earn mass or alert again
      if (!prev.rows[0]?.had) {
        await award(ev.user_id, ev.user_login, ev.user_name, 'follow');
        await highlight({ kind: 'follow', user: ev.user_name, login: ev.user_login });
      }
      break;
    }
    case 'channel.subscribe':
      if (ev.user_id) await upsertViewer(ev.user_id, ev.user_login, ev.user_name);
      if (!ev.is_gift) await award(ev.user_id, ev.user_login, ev.user_name, 'sub');   // gifts: the gifter earns; the alert comes from the chat notification
      break;
    case 'channel.subscription.message':
      if (ev.user_id) await upsertViewer(ev.user_id, ev.user_login, ev.user_name);
      await award(ev.user_id, ev.user_login, ev.user_name, 'sub');
      break;
    case 'channel.cheer':
      if (ev.user_id) await upsertViewer(ev.user_id, ev.user_login, ev.user_name);
      if (ev.user_id) await award(ev.user_id, ev.user_login, ev.user_name, 'bitsPer100', (ev.bits ?? 0) / 100);
      await highlight({ kind: 'bits', user: ev.is_anonymous ? 'Anonymous' : ev.user_name, login: ev.user_login ?? undefined, amount: ev.bits, message: stripCheermotes(ev.message ?? '') });
      break;
    case 'channel.subscription.gift':
      if (ev.user_id) await upsertViewer(ev.user_id, ev.user_login, ev.user_name);
      if (ev.user_id) await award(ev.user_id, ev.user_login, ev.user_name, 'giftPerSub', ev.total ?? 1);
      break;
    case 'channel.raid':
      await upsertViewer(ev.from_broadcaster_user_id, ev.from_broadcaster_user_login, ev.from_broadcaster_user_name);
      await award(ev.from_broadcaster_user_id, ev.from_broadcaster_user_login, ev.from_broadcaster_user_name, 'raid');
      await highlight({ kind: 'raid', user: ev.from_broadcaster_user_name, login: ev.from_broadcaster_user_login, amount: ev.viewers });
      break;
    case 'channel.channel_points_custom_reward_redemption.add': {
      await upsertViewer(ev.user_id, ev.user_login, ev.user_name);
      await award(ev.user_id, ev.user_login, ev.user_name, 'redeem');
      const title: string = ev.reward?.title ?? '';
      // a reward titled like a chat command ("!rank") runs it; any other reward plays the redeem sound
      const ran = title.trim().startsWith('!')
        ? await handleChatCommand({ userId: ev.user_id, login: ev.user_login, name: ev.user_name, text: title, viaReward: true })
        : 'unknown';
      if (ran === 'unknown') playSound('redeem');
      break;
    }
    case 'channel.chat.notification':
      await onChatNotification(ev); break;
    case 'stream.online': case 'stream.offline': case 'channel.update':
      await syncLive(); break;
  }
}

const TIER_NAMES: Record<string, string> = { '1000': 'Tier 1', '2000': 'Tier 2', '3000': 'Tier 3' };
/** Bits messages contain "Cheer100"-style words; drop them so only the viewer's text is shown. */
function stripCheermotes(text: string): string {
  return text.replace(/\b[a-z]+\d+\b/gi, '').replace(/\s+/g, ' ').trim();
}

async function onChatNotification(ev: any): Promise<void> {
  const user = ev.chatter_is_anonymous ? 'Anonymous' : ev.chatter_user_name;
  const login = ev.chatter_is_anonymous ? undefined : ev.chatter_user_login;
  const message = ev.message?.text?.trim() || undefined;
  switch (ev.notice_type) {
    case 'sub':
      return highlight({ kind: 'sub', user, login, prime: !!ev.sub?.is_prime, tierName: TIER_NAMES[ev.sub?.sub_tier] ?? 'Tier 1' });
    case 'resub':
      if (ev.resub?.is_gift) return;   // gifted continuations are covered by the gift alert
      return highlight({ kind: 'resub', user, login, prime: !!ev.resub?.is_prime, amount: ev.resub?.cumulative_months,
        tierName: TIER_NAMES[ev.resub?.sub_tier] ?? 'Tier 1', message });
    case 'sub_gift':
      if (ev.sub_gift?.community_gift_id) return;   // part of a gift bomb: one alert for the whole bomb
      return highlight({ kind: 'gift', user, login, amount: 1, tierName: TIER_NAMES[ev.sub_gift?.sub_tier] ?? 'Tier 1',
        message: ev.sub_gift?.recipient_user_name ? `to ${ev.sub_gift.recipient_user_name}` : undefined });
    case 'community_sub_gift':
      return highlight({ kind: 'gift', user, login, amount: ev.community_sub_gift?.total ?? 1, tierName: TIER_NAMES[ev.community_sub_gift?.sub_tier] ?? 'Tier 1' });
    case 'prime_paid_upgrade': case 'gift_paid_upgrade':
      return highlight({ kind: 'sub', user, login, tierName: 'Tier 1', message: 'continued their sub' });
  }
}

// ---------------------------------------------------------------- live state + polling
async function syncLive() {
  const b = twitchStatus.userId; if (!b) return;
  const r = await helix<{ data: any[] }>('GET', `streams?user_id=${b}`);
  const s = r.data[0];
  if (s) {
    const row = await pool.query<{ id: string }>(
      `insert into streams (twitch_stream_id, started_at, title, category) values ($1, $2, $3, $4)
       on conflict (twitch_stream_id) do update set title = excluded.title, category = excluded.category returning id`,
      [s.id, s.started_at, s.title, s.game_name]);
    Object.assign(twitchStatus, { live: true, startedAt: s.started_at, title: s.title, game: s.game_name, viewers: s.viewer_count, streamId: Number(row.rows[0].id) });
  } else {
    if (twitchStatus.live || twitchStatus.streamId) log('stream ended');
    await pool.query('update streams set ended_at = now() where ended_at is null');
    Object.assign(twitchStatus, { live: false, startedAt: null, title: null, game: null, viewers: null, streamId: null });
  }
  notify();
  await bot.onStream(s ? { id: s.id, title: s.title, game: s.game_name, startedAt: s.started_at, login: s.user_login, name: s.user_name, thumbnail: s.thumbnail_url ?? '' } : null)
    .catch(err => log(`stream announcement failed: ${(err as Error).message}`));
}

async function poll() {
  try {
    await syncLive();
    if (!twitchStatus.live) return;
    const ts = new Date();
    await pool.query('insert into viewer_count_samples (ts, stream_id, viewers) values ($1, $2, $3) on conflict do nothing',
      [ts, twitchStatus.streamId, twitchStatus.viewers ?? 0]);
    // chatter list: logged-in viewers with chat open (lurkers included), paginated 1000 at a time
    const ids: string[] = [], logins: string[] = [], names: string[] = [];
    let cursor: string | undefined;
    do {
      const b = twitchStatus.userId!;
      const page = await helix<{ data: { user_id: string; user_login: string; user_name: string }[]; pagination: { cursor?: string } }>(
        'GET', `chat/chatters?broadcaster_id=${b}&moderator_id=${b}&first=1000${cursor ? `&after=${cursor}` : ''}`);
      for (const c of page.data) if (!bot.isBot(c.user_id) && !isOptedOut(c.user_id, c.user_login)) { ids.push(c.user_id); logins.push(c.user_login); names.push(c.user_name); }
      cursor = page.pagination?.cursor;
    } while (cursor);
    if (ids.length) {
      await pool.query(
        `insert into viewers (user_id, login, display_name) select * from unnest($1::text[], $2::text[], $3::text[])
         on conflict (user_id) do update set login = excluded.login, display_name = excluded.display_name, last_seen = now()`, [ids, logins, names]);
      await pool.query(
        'insert into presence_samples (ts, stream_id, user_id) select $1, $2, unnest($3::text[]) on conflict do nothing',
        [ts, twitchStatus.streamId, ids]);
      await awardPresence(ids);   // watch time earns mass, once a minute
    }
  } catch (err) { log(`Twitch poll failed: ${(err as Error).message}`); }
}

