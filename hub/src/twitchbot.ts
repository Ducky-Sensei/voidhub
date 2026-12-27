import { getBotConfig, type EventKind, type Level } from './botconfig.js';
import { answer, render, uptime, type Vars } from './botengine.js';
import { judge, permit } from './moderation.js';
import { recordEvent } from './events.js';
import { onHighlight, type Highlight } from './highlights.js';
import { rankFor, rankOf } from './ranks.js';
import { deleteSecret, getSecret, setSecret } from './secrets.js';
import { API_URL, getApp, helix, ID_URL, sendChat, setBotHooks, twitchStatus, type StreamInfo, type Token } from './twitch.js';

/**
 * The Twitch chat bot: its own Twitch account, connected with a second login. Reading chat uses your
 * own connection (twitch.ts); this account only sends messages and moderates, so it needs /mod.
 * Without a bot account, answers come from your own account and moderation stays off.
 */
const SCOPES = ['user:write:chat', 'user:bot', 'user:read:moderated_channels', 'moderator:manage:chat_messages',
  'moderator:manage:banned_users', 'moderator:manage:shoutouts'];

export const twitchBotStatus = {
  connected: false, login: null as string | null, userId: null as string | null, moderator: false, error: null as string | null,
  /** why the last chat message was not sent; null once one goes through */
  sendError: null as string | null,
  pendingLogin: null as null | { userCode: string; uri: string },
};
let token: Token | null = null;
let notify: () => void = () => {};
let log: (m: string) => void = () => {};

// ---------------------------------------------------------------- the bot's own login
async function store(j: { access_token: string; refresh_token: string; expires_in: number; scope?: string[] }) {
  token = { access: j.access_token, refresh: j.refresh_token, expiresAt: Date.now() + j.expires_in * 1000, scopes: j.scope ?? [] };
  await setSecret('twitch.bot', token);
}
let refreshing: Promise<void> | null = null;
const refresh = () => refreshing ??= doRefresh().finally(() => { refreshing = null; });   // a refresh token works only once
async function doRefresh(): Promise<void> {
  const app = getApp();
  if (!app || !token) throw new Error('bot is not connected');
  const form = new URLSearchParams({ client_id: app.clientId, grant_type: 'refresh_token', refresh_token: token.refresh });
  if (app.clientSecret) form.set('client_secret', app.clientSecret);
  const r = await fetch(`${ID_URL}/token`, { method: 'POST', body: form });
  if (r.ok) { await store(await r.json() as any); return; }
  if (r.status === 400 || r.status === 401) {
    await disconnectBot();
    twitchBotStatus.error = 'The bot login ended. Connect it again.'; notify();
  }
  throw new Error(`bot login refresh failed (${r.status})`);
}
async function api<T = any>(method: string, path: string, body?: unknown, retried = false): Promise<T> {
  const app = getApp();
  if (!app || !token) throw new Error('bot is not connected');
  if (token.expiresAt - 60_000 < Date.now()) await refresh();
  const r = await fetch(`${API_URL}/${path}`, { method, headers: { 'Client-Id': app.clientId, Authorization: `Bearer ${token!.access}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  if (r.status === 401 && !retried) { await refresh(); return api<T>(method, path, body, true); }
  if (!r.ok) throw new Error(`${method} ${path.split('?')[0]}: ${r.status} ${await r.text()}`);
  const text = await r.text();
  return (text ? JSON.parse(text) : null) as T;
}

let run = 0;
export async function startBotLogin(): Promise<{ userCode: string; uri: string }> {
  const app = getApp();
  if (!app || !twitchStatus.userId) throw new Error('connect your own Twitch account on the Setup page first');
  const r = await fetch(`${ID_URL}/device`, { method: 'POST', body: new URLSearchParams({ client_id: app.clientId, scopes: SCOPES.join(' ') }) });
  if (!r.ok) throw new Error(`Twitch refused the login request (${r.status})`);
  const d = await r.json() as { device_code: string; user_code: string; verification_uri: string; expires_in: number; interval: number };
  const mine = ++run, until = Date.now() + d.expires_in * 1000;
  twitchBotStatus.pendingLogin = { userCode: d.user_code, uri: d.verification_uri }; twitchBotStatus.error = null; notify();
  const end = (error: string | null) => { twitchBotStatus.pendingLogin = null; twitchBotStatus.error = error; notify(); };
  void (async () => {
    let wait = Math.max(d.interval, Number(process.env.TEST_LOGIN_INTERVAL ?? 2)) * 1000;
    while (mine === run && Date.now() < until) {
      await new Promise(res => setTimeout(res, wait));
      if (mine !== run) return;
      const t = await fetch(`${ID_URL}/token`, { method: 'POST', body: new URLSearchParams({ client_id: app.clientId, scopes: SCOPES.join(' '),
        device_code: d.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }) }).catch(() => null);
      if (!t) continue;
      if (t.ok) {
        await store(await t.json() as any);
        end(null);
        await identify().catch(err => end((err as Error).message));
        return;
      }
      const msg = (await t.json().catch(() => ({}))) as { message?: string };
      if (msg.message === 'authorization_pending') continue;
      if (msg.message === 'slow_down') { wait += 2000; continue; }
      return end(`Bot login failed: ${msg.message ?? t.status}`);
    }
    if (mine === run) end('The code expired. Try again.');
  })();
  return { userCode: d.user_code, uri: d.verification_uri };
}

async function identify(): Promise<void> {
  const me = (await api<{ data: { id: string; login: string; display_name: string }[] }>('GET', 'users')).data[0];
  if (me.id === twitchStatus.userId) {
    await disconnectBot();
    throw new Error('That was your own account. Open the link in a private window, log in as the bot there and try again.');
  }
  Object.assign(twitchBotStatus, { connected: true, login: me.login, userId: me.id, error: null });
  log(`Twitch bot connected as ${me.login}`);
  await checkModerator();
}
async function checkModerator(): Promise<void> {
  if (!twitchBotStatus.userId || !twitchStatus.userId) return;
  let cursor = '', found = false;
  do {
    const r = await api<{ data: { broadcaster_id: string }[]; pagination?: { cursor?: string } }>('GET', `moderation/channels?user_id=${twitchBotStatus.userId}&first=100${cursor ? `&after=${cursor}` : ''}`);
    found = r.data.some(c => c.broadcaster_id === twitchStatus.userId); cursor = r.pagination?.cursor ?? '';
  } while (!found && cursor);
  if (found !== twitchBotStatus.moderator) { twitchBotStatus.moderator = found; }
  notify();
}
export async function disconnectBot(): Promise<void> {
  run++; token = null; await deleteSecret('twitch.bot');
  Object.assign(twitchBotStatus, { connected: false, login: null, userId: null, moderator: false, pendingLogin: null, error: null });
  notify();
}

// ---------------------------------------------------------------- talking
const ownLines = new Map<string, number>();   // texts sent from your own account, so the bot never answers itself
async function say(message: string): Promise<boolean> {
  const text = message.slice(0, 450);
  if (!twitchBotStatus.connected) { ownLines.set(text, Date.now()); return false; }
  try { checkSent(await api('POST', 'chat/messages', { broadcaster_id: twitchStatus.userId, sender_id: twitchBotStatus.userId, message: text })); }
  catch (err) { sendFailed(err as Error); }
  return true;   // never repeat it from your account
}
/** Twitch can accept a message and still not show it; then it says why. */
function checkSent(r: any): void {
  const d = r?.data?.[0];
  if (d && d.is_sent === false) throw new Error(d.drop_reason?.message ?? 'Twitch did not show the message');
  if (twitchBotStatus.sendError) { twitchBotStatus.sendError = null; notify(); }
}
function sendFailed(err: Error): void {
  log(`bot message failed: ${err.message}`);
  twitchBotStatus.sendError = err.message.slice(0, 300); notify();
}
function isOwnLine(text: string): boolean {
  for (const [t, at] of ownLines) if (Date.now() - at > 30_000) ownLines.delete(t);
  return ownLines.delete(text);
}

const levelOf = (ev: any): Level => {
  const b = new Set((ev.badges ?? []).map((x: any) => x.set_id));
  return b.has('broadcaster') || b.has('moderator') || b.has('lead_moderator') || ev.chatter_user_id === twitchStatus.userId ? 'mod' : b.has('vip') ? 'vip' : b.has('subscriber') || b.has('founder') ? 'sub' : 'everyone';
};
async function vars(userId?: string): Promise<Vars> {
  return { channel: twitchStatus.login ?? undefined, uptime: uptime(twitchStatus.startedAt) ?? 'exactly 0 minutes, the stream is offline', title: twitchStatus.title ?? 'nothing, offline right now',
    game: twitchStatus.game ?? 'nothing, offline right now', viewers: String(twitchStatus.viewers ?? 0), rank: userId ? (await rankOf(userId)).name : rankFor(0).name };
}

let messagesSeen = 0;
const warned = new Map<string, number>();
async function onChat(ev: any): Promise<void> {
  // "Stream Together" shows other channels' chat too: leave those messages alone
  if (ev.source_broadcaster_user_id && ev.source_broadcaster_user_id !== twitchStatus.userId) return;
  const text: string = ev.message?.text ?? '', level = levelOf(ev);
  if (ev.chatter_user_id === twitchStatus.userId && isOwnLine(text)) return;
  messagesSeen++;
  const verdict = judge({ login: ev.chatter_user_login, level }, text);
  if (verdict && twitchBotStatus.moderator) { await enforce(ev, verdict); return; }
  if (level === 'mod' && await modCommand(text)) return;
  const reply = await answer('twitch', { id: ev.chatter_user_id, name: ev.chatter_user_name, login: ev.chatter_user_login, level }, text, () => vars(ev.chatter_user_id));
  if (reply) await sendChat(reply);
}

async function enforce(ev: any, v: NonNullable<ReturnType<typeof judge>>): Promise<void> {
  const q = `broadcaster_id=${twitchStatus.userId}&moderator_id=${twitchBotStatus.userId}`;
  try {
    if (v.action === 'timeout') await api('POST', `moderation/bans?${q}`, { data: { user_id: ev.chatter_user_id, duration: v.seconds, reason: v.reason } });
    else await api('DELETE', `moderation/chat?${q}&message_id=${encodeURIComponent(ev.message_id)}`);
  } catch (err) { log(`moderation failed: ${(err as Error).message}`); void checkModerator().catch(() => {}); return; }
  await recordEvent('hub', 'bot_moderation', { user_id: ev.chatter_user_id, user_login: ev.chatter_user_login, action: v.action, reason: v.reason });
  if (Date.now() - (warned.get(ev.chatter_user_id) ?? 0) > 60_000) { warned.set(ev.chatter_user_id, Date.now()); await sendChat(`@${ev.chatter_user_name} ${v.warning}`); }
}

/** Commands only you and your mods can use: !permit <name>, !so <name>. */
async function modCommand(text: string): Promise<boolean> {
  const m = /^!(permit|so)\s+@?([a-z0-9_]{2,25})\s*$/i.exec(text.trim());
  if (!m || !getBotConfig().enabled) return false;
  const name = m[2].toLowerCase();
  if (m[1].toLowerCase() === 'permit') {
    const s = getBotConfig().moderation.links.permitSeconds;
    permit(name, s); await sendChat(`@${name} may post one link in the next ${s} seconds.`);
    return true;
  }
  const u = (await helix<{ data: { id: string; display_name: string }[] }>('GET', `users?login=${name}`)).data[0];
  if (!u) return true;
  const c = (await helix<{ data: { game_name?: string }[] }>('GET', `channels?broadcaster_id=${u.id}`)).data[0];
  await sendChat(`Go follow ${u.display_name}: twitch.tv/${name}${c?.game_name ? ` · last seen playing ${c.game_name}` : ''}`);
  if (twitchBotStatus.moderator && twitchStatus.live)
    await api('POST', `chat/shoutouts?from_broadcaster_id=${twitchStatus.userId}&to_broadcaster_id=${u.id}&moderator_id=${twitchBotStatus.userId}`).catch(err => log(`shoutout failed: ${(err as Error).message}`));
  return true;
}

async function thank(h: Highlight): Promise<void> {
  const cfg = getBotConfig(), e = cfg.events[h.kind as EventKind];
  if (!cfg.enabled || !e?.enabled) return;
  const text = render(e.message, { ...await vars(), discord: cfg.discordInvite, user: h.user, login: h.login ?? h.user.toLowerCase(), amount: h.amount != null ? String(h.amount) : '1', currency: h.currency ?? 'EUR', tier: h.tierName ?? 'Tier 1' });
  if (text) await sendChat(text);
}

// ---------------------------------------------------------------- timed messages (only while live)
const timerState = new Map<string, { at: number; seen: number }>();
export async function runTimers(now = Date.now()): Promise<void> {
  const cfg = getBotConfig();
  if (!twitchStatus.live || !cfg.enabled) { timerState.clear(); return; }
  for (const t of cfg.timers) {
    if (!t.enabled) continue;
    const st = timerState.get(t.message);
    if (!st) { timerState.set(t.message, { at: now, seen: messagesSeen }); continue; }   // first one after a full interval
    if (now - st.at < t.everyMinutes * 60_000 || messagesSeen - st.seen < t.minMessages) continue;
    timerState.set(t.message, { at: now, seen: messagesSeen });
    const text = render(t.message, { ...await vars(), discord: cfg.discordInvite });
    if (text) { await sendChat(text); return; }   // never two at once
  }
}

const streamListeners: ((s: StreamInfo | null) => Promise<void>)[] = [];
export const onStreamChange = (fn: (s: StreamInfo | null) => Promise<void>) => { streamListeners.push(fn); };

/** Call before startTwitch, so nothing from the first seconds is missed. */
export async function startTwitchBot(onChange: () => void, logger: (m: string) => void): Promise<void> {
  notify = onChange; log = logger;
  setBotHooks({ say, checkSent, sendFailed, onChat: ev => onChat(ev).catch(err => log(`bot error: ${(err as Error).message}`)), isBot: id => !!twitchBotStatus.userId && id === twitchBotStatus.userId,
    onStream: async s => { for (const fn of streamListeners) await fn(s); } });
  onHighlight(thank);
  token = await getSecret<Token>('twitch.bot');
  const tick = async () => {
    if (token && twitchStatus.userId) try { if (!twitchBotStatus.connected) await identify(); else await checkModerator(); } catch (err) { twitchBotStatus.error ??= (err as Error).message; log(`Twitch bot: ${(err as Error).message}`); }
  };
  setInterval(() => { void tick(); }, 60_000).unref();
  setTimeout(() => { void tick(); }, 4000).unref();
  setInterval(() => { void runTimers().catch(err => log(`timer failed: ${(err as Error).message}`)); }, 15_000).unref();
}
