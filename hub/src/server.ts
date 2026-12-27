import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate, pool, waitForDb } from './db.js';
import { loadOptOuts, onEvent } from './events.js';
import { attach, broadcast, broadcastStatus, status, openInObs } from './live.js';
import { playSound } from './commands.js';
import { deleteViewer } from './privacy.js';
import { AWAY_MODES, awayView, endAway, extendAway, setMuteMic, startAway, startAwayScreen } from './away.js';
import { addModuleToCurrentScene, ensureBreakScene, MODULES, startObs, type ModuleKind } from './obs.js';
import { chatView, disconnectTwitch, saveAppConfig, startDeviceLogin, startTwitch, twitchStatus } from './twitch.js';
import { CHAT_COMMANDS } from './chatcommands.js';
import { BUILTIN_SOUNDS, EARN_KEYS, getSettings, loadSettings, RANK_NAMES, SOUND_EVENTS, soundFiles, updateSettings, type SoundEvent } from './settings.js';
import { adjustMass, rankFor } from './ranks.js';
import { simulate, SIMULATIONS, type Simulation } from './simulate.js';
import { saveStreamElementsToken, startStreamElements } from './streamelements.js';
import { registerStats } from './stats.js';
import { setupAccess } from './access.js';
import { BUILTIN, DEFAULTS as BOT_DEFAULTS, EVENT_KINDS, getBotConfig, LEVELS, loadBotConfig, MATCHES, saveBotConfig } from './botconfig.js';
import { answer, loadCounts } from './botengine.js';
import { judge } from './moderation.js';
import { disconnectBot, onStreamChange, startBotLogin, startTwitchBot, twitchBotStatus } from './twitchbot.js';
import { checkYoutube, postLatest, startYoutube } from './youtube.js';
import { buildServer, createInvite, disconnectDiscord, onStream, postVideo, refresh as refreshDiscord, saveDiscordToken, startDiscord } from './discord.js';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
const PORT = Number(process.env.PORT ?? 8620);

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' } });
const log = (m: string) => app.log.info(m);

await waitForDb(log);
await migrate(log);
await loadOptOuts();
await loadSettings();
await loadBotConfig();
await loadCounts();

await setupAccess(app, log);
await app.register(websocket);
await app.register(fastifyStatic, { root: PUBLIC_DIR, prefix: '/' });

// ---- pages ----
for (const page of ['dashboard', 'viewers', 'viewer', 'stats', 'events', 'bots', 'setup', 'overlay']) app.get(`/${page}`, (_req, reply) => reply.sendFile(`${page}.html`));
// old or bookmarked addresses
// stream modules for OBS browser sources
app.get('/widgets/chat', (_req, reply) => reply.sendFile('widget-chat.html'));
app.get('/widgets/alerts', (_req, reply) => reply.sendFile('widget-alerts.html'));
app.get('/widgets/away', (_req, reply) => reply.sendFile('widget-away.html'));
// the extraction counter was removed (2026-12): an OBS source that still points here shows nothing instead of an error
app.get('/widgets/extracts', (_req, reply) => reply.type('text/html').send('<!doctype html><title>removed</title>'));
app.get('/', (_req, reply) => reply.redirect('/dashboard'));
app.get('/control', (_req, reply) => reply.redirect('/dashboard'));
app.get('/auth/twitch/start', (_req, reply) => reply.redirect('/setup'));

// ---- live channel ----
app.get('/live', { websocket: true }, (socket, req) => attach(socket, (req.query as Record<string, unknown>).role, log, (req.query as Record<string, unknown>).page));
onEvent(event => broadcast({ t: 'event', event }, ['control']));
setInterval(broadcastStatus, 5000).unref();
await startAwayScreen(log);
startObs(broadcastStatus, log, openInObs);
onStreamChange(onStream);
await startDiscord(broadcastStatus, log);
await startTwitchBot(broadcastStatus, log);
await startYoutube(postVideo, broadcastStatus, log);
void startTwitch(broadcastStatus, log);
void startStreamElements(broadcastStatus, log);

// ---- API ----
registerStats(app);
app.get('/api/health', async () => { await pool.query('select 1'); return { ok: true }; });
// which pages are connected right now (used by arrange-windows.ps1 to avoid opening a second dashboard)
app.get('/api/live/clients', async () => status().clients);

// Raw events, newest first. Filters: source, type (prefix), types (comma list, exact), before (id, for paging).
app.get('/api/events', async req => {
  const q = req.query as Record<string, string | undefined>;
  const where: string[] = [], params: unknown[] = [];
  const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  if (q.source) add('source = ?', q.source);
  if (q.type) add('type like ?', q.type.replace(/[%_]/g, '') + '%');
  if (q.types) add('type = any(?::text[])', q.types.split(','));
  if (q.before) add('id < ?', Number(q.before));
  params.push(Math.min(500, Math.max(1, Number(q.limit) || 50)));
  const r = await pool.query(
    `select id, ts, source, type, payload from events ${where.length ? 'where ' + where.join(' and ') : ''}
     order by id desc limit $${params.length}`, params);
  return r.rows.map(row => ({ ...row, id: Number(row.id) }));
});

// Latest chat messages for the dashboard, newest first.
app.get('/api/messages/recent', async req => {
  const limit = Math.min(300, Math.max(1, Number((req.query as any).limit) || 100));
  // ?recent=1: same age limit as the stream chat module (Setup → Sounds & timers)
  const maxAge = (req.query as any).recent === '1' ? getSettings().chatModule.maxAgeMinutes : 0;
  const r = await pool.query(
    `select m.id, m.ts, m.user_id, m.login, v.display_name, m.text, m.deleted, coalesce(v.mass, 0) as mass
     from messages m left join viewers v on v.user_id = m.user_id
     where ($2::int = 0 or m.ts > now() - make_interval(mins => $2::int)) order by m.ts desc limit $1`, [limit, maxAge]);
  return r.rows.map(({ mass, user_id, ...m }) => ({ ...m, tier: user_id === twitchStatus.userId || user_id === twitchBotStatus.userId ? null : rankFor(Number(mass)).tier }));
});

// Last N chat messages for the stream chat module (survives OBS reloads and scene switches).
app.get('/api/widgets/chat', async req => {
  const n = Math.min(50, Math.max(1, Number((req.query as any).n) || 12));
  // only messages from the recent past, like the real Twitch chat window (setting, 0 = no limit; ?maxAge= overrides)
  const q = req.query as any;
  const maxAgeMinutes = q.maxAge != null && q.maxAge !== '' ? Math.max(0, Number(q.maxAge) || 0) : getSettings().chatModule.maxAgeMinutes;
  const r = await pool.query(
    `select e.ts, e.payload, coalesce(v.mass, 0) as mass from events e
     left join messages m on m.id = e.payload->>'message_id'
     left join viewers v on v.user_id = e.payload->>'chatter_user_id'
     where e.type = 'channel.chat.message' and coalesce(m.deleted, false) = false
       and ($2::int = 0 or e.ts > now() - make_interval(mins => $2::int))
     order by e.id desc limit $1`, [n, Math.round(maxAgeMinutes)]);
  return { maxAgeMinutes, messages: r.rows.reverse().map(row => chatView(row.payload, new Date(row.ts).toISOString(), row.payload.chatter_user_id === twitchBotStatus.userId ? null : rankFor(Number(row.mass)).tier)) };
});

// Leaderboard + rank overview for the Viewers page.
app.get('/api/viewers/leaderboard', async req => {
  const q = String((req.query as any).q ?? '').trim();
  const s = getSettings().ranks;
  const notMe = twitchStatus.userId ?? '';
  const r = q
    ? await pool.query(`select * from viewers where user_id <> $2 and (login ilike $1 or display_name ilike $1) order by mass desc limit 200`, [`%${q}%`, notMe])
    : await pool.query(`select * from viewers where user_id <> $1 order by mass desc, last_seen desc limit 200`, [notMe]);
  const all = await pool.query<{ mass: string }>('select mass from viewers where user_id <> $1', [notMe]);
  const counts = RANK_NAMES.map(() => 0);
  for (const row of all.rows) counts[rankFor(Number(row.mass)).tier]++;
  return {
    ranks: RANK_NAMES, thresholds: s.thresholds, earn: s.earn, chatEvery: s.chatEvery, counts,
    viewers: r.rows.map(v => { const k = rankFor(Number(v.mass)); return { login: v.login, display_name: v.display_name, mass: Number(v.mass),
      watch_minutes: v.watch_minutes, message_count: v.message_count, first_seen: v.first_seen, last_seen: v.last_seen, tier: k.tier, next: k.next }; }),
  };
});

// Give or take mass by hand (Viewers page → viewer). body: { login, amount (negative = take), announce? }
app.post('/api/viewers/mass', async (req, reply) => {
  const b = (req.body ?? {}) as { login?: unknown; amount?: unknown; announce?: unknown };
  try { return await adjustMass(String(b.login ?? ''), Number(b.amount), b.announce === true); }
  catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
});

// Who is in chat now: the latest chatter sample, if it is fresh (taken while live).
app.get('/api/viewers/present', async () => {
  const r = await pool.query(
    `with latest as (select max(ts) as ts from presence_samples where ts > now() - interval '3 minutes')
     select v.user_id, v.login, v.display_name, v.mass from presence_samples p join latest l on p.ts = l.ts
     join viewers v on v.user_id = p.user_id order by v.mass desc, lower(v.login)`);
  return { live: twitchStatus.live, chatters: r.rows.map(c => ({ login: c.login, display_name: c.display_name,
    tier: c.user_id === twitchStatus.userId ? null : rankFor(Number(c.mass)).tier })) };
});

// Full-text chat search, e.g. /api/messages/search?q=clutch
app.get('/api/messages/search', async req => {
  const q = String((req.query as any).q ?? '').trim();
  if (!q) return [];
  const r = await pool.query(
    `select id, ts, login, text from messages
     where search @@ websearch_to_tsquery('simple', $1) order by ts desc limit 100`, [q]);
  return r.rows;
});

// Fuzzy viewer lookup, e.g. /api/viewers?q=goblin
app.get('/api/viewers', async req => {
  const q = String((req.query as any).q ?? '').trim();
  const r = q
    ? await pool.query('select * from viewers where login % $1 or login ilike $2 order by similarity(login, $1) desc limit 50', [q, `%${q}%`])
    : await pool.query('select * from viewers order by last_seen desc limit 50');
  return r.rows;
});

app.post('/api/privacy/delete', async (req, reply) => {
  const body = (req.body ?? {}) as { who?: unknown; optOut?: unknown };
  if (typeof body.who !== 'string' || !body.who.trim()) return reply.code(400).send({ error: 'who is required' });
  const result = await deleteViewer(body.who, body.optOut === true, 'control');
  log(`viewer data deleted on request (${JSON.stringify(result.deleted)})`);
  return result;
});

// put a module (overlay | chat | alerts) into the current OBS scene; /add-overlay kept for older pages
app.post('/api/obs/add/:kind', async (req, reply) => {
  const kind = (req.params as { kind: string }).kind as ModuleKind;
  if (!(kind in MODULES)) return reply.code(400).send({ error: 'unknown module' });
  try { return await addModuleToCurrentScene(kind); }
  catch (err) { return reply.code(409).send({ error: (err as Error).message }); }
});
app.post('/api/obs/add-overlay', async (_req, reply) => {
  try { return await addModuleToCurrentScene('overlay'); }
  catch (err) { return reply.code(409).send({ error: (err as Error).message }); }
});

// ---- break screen (away.ts) ----
app.get('/api/widgets/away', async () => awayView());
app.get('/api/away/modes', async () => AWAY_MODES);
const away = (path: string, fn: (b: Record<string, unknown>) => Promise<unknown>) => app.post(path, async (req, reply) => {
  try { await fn((req.body ?? {}) as Record<string, unknown>); return { ok: true }; }
  catch (err) { return reply.code(409).send({ error: (err as Error).message }); }
});
away('/api/away/start', b => startAway(b));
away('/api/away/back', () => endAway());
away('/api/away/extend', b => extendAway(b.minutes));
away('/api/away/mute-mic', b => setMuteMic(b.on === true));
away('/api/away/scene', () => ensureBreakScene());

// ---- Twitch setup + login ----
app.get('/api/twitch/info', async () => ({ commands: CHAT_COMMANDS }));

// ---- settings: sounds, chat module, ranks ----
app.get('/api/settings', async () => ({
  settings: getSettings(), soundEvents: SOUND_EVENTS, builtinSounds: BUILTIN_SOUNDS, soundFiles: await soundFiles(),
  rankNames: RANK_NAMES, earnKeys: EARN_KEYS }));
app.put('/api/settings', async (req, reply) => {
  try { return { settings: await updateSettings(req.body) }; }
  catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
});
// StreamElements JWT token (tips → our donation alert)
app.post('/api/streamelements/token', async (req, reply) => {
  const jwt = (req.body as { jwt?: unknown } | null)?.jwt;
  if (typeof jwt !== 'string') return reply.code(400).send({ error: 'jwt is required' });
  try { await saveStreamElementsToken(jwt); return { ok: true }; }
  catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
});

// fake viewers/events for testing modules, dashboard and sounds (never stored); body: { text?, tier? }
app.post('/api/simulate/:kind', async (req, reply) => {
  const kind = (req.params as { kind: string }).kind as Simulation;
  if (!SIMULATIONS.includes(kind)) return reply.code(400).send({ error: 'unknown simulation' });
  const b = (req.body ?? {}) as { text?: unknown; tier?: unknown };
  const tier = b.tier == null || b.tier === '' ? undefined : Math.min(6, Math.max(0, Number(b.tier) || 0));
  await simulate(kind, { text: typeof b.text === 'string' ? b.text.slice(0, 300) : undefined, tier });
  return { ok: true };
});

// play an event's sound in the OBS overlay (even if that sound is switched off), to check levels on stream
app.post('/api/sounds/test', async (req, reply) => {
  const event = (req.body as { event?: string } | null)?.event as SoundEvent;
  if (!SOUND_EVENTS.includes(event)) return reply.code(400).send({ error: 'unknown event' });
  playSound(event, true);
  return { ok: true };
});
app.post('/api/twitch/app', async (req, reply) => {
  const b = (req.body ?? {}) as { clientId?: unknown; clientSecret?: unknown };
  if (typeof b.clientId !== 'string') return reply.code(400).send({ error: 'clientId is required' });
  try { await saveAppConfig(b.clientId, typeof b.clientSecret === 'string' ? b.clientSecret : undefined); return { ok: true }; }
  catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
});
app.post('/api/twitch/login', async (_req, reply) => {
  try { return await startDeviceLogin(); }
  catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
});
app.post('/api/twitch/disconnect', async () => { await disconnectTwitch(); return { ok: true }; });

// ---- bots (Bots page) ----
const attempt = async (reply: any, fn: () => Promise<unknown>) => { try { return (await fn()) ?? { ok: true }; } catch (err) { return reply.code(400).send({ error: (err as Error).message }); } };
app.get('/api/bots', async () => ({ config: getBotConfig(), defaults: BOT_DEFAULTS, levels: LEVELS, matches: MATCHES, events: EVENT_KINDS, builtin: BUILTIN }));
app.put('/api/bots', async (req, reply) => attempt(reply, async () => { const config = await saveBotConfig(req.body); refreshDiscord(); void checkYoutube(); return { config }; }));
app.post('/api/bots/youtube/latest', async (_req, reply) => attempt(reply, async () => ({ title: await postLatest() })));
// what would the bot say? (nothing is sent)
app.post('/api/bots/try', async req => {
  const b = (req.body ?? {}) as { text?: string; level?: string }, text = String(b.text ?? '').slice(0, 500);
  const level = LEVELS.find(l => l === b.level) ?? 'everyone', who = { id: 'try', name: 'TestViewer', login: 'testviewer', level };
  const verdict = judge(who, text);
  const vars = async () => ({ channel: twitchStatus.login ?? 'yourchannel', uptime: '1 h 5 min', title: twitchStatus.title ?? 'Stream title', game: twitchStatus.game ?? 'Wardogs', viewers: '12', rank: 'Shade' });
  return { moderation: verdict && { action: verdict.action, reason: verdict.reason }, twitch: verdict ? null : await answer('twitch', who, text, vars, true), discord: await answer('discord', who, text, vars, true) };
});
app.post('/api/bots/twitch/login', async (_req, reply) => attempt(reply, startBotLogin));
app.post('/api/bots/twitch/disconnect', async (_req, reply) => attempt(reply, disconnectBot));
app.post('/api/bots/discord/token', async (req, reply) => attempt(reply, async () => {
  const t = (req.body as { token?: unknown } | null)?.token;
  if (typeof t !== 'string') throw new Error('token is required');
  await saveDiscordToken(t);
}));
app.post('/api/bots/discord/disconnect', async (_req, reply) => attempt(reply, disconnectDiscord));
app.post('/api/bots/discord/invite', async (_req, reply) => attempt(reply, async () => ({ url: await createInvite() })));
app.post('/api/bots/discord/build', async (_req, reply) => attempt(reply, async () => ({ did: await buildServer() })));

const shutdown = async () => { await app.close(); await pool.end(); process.exit(0); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ host: '0.0.0.0', port: PORT });
