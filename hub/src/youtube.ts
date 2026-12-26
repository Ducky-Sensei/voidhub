import { getBotConfig } from './botconfig.js';
import { getState, setState } from './secrets.js';

/**
 * New YouTube videos → Discord. Uses the public feed every channel has, so there is no login and no API key.
 * The feed is sometimes unavailable for a while; the hub simply tries again, nothing gets lost.
 */
const BASE = process.env.YOUTUBE_URL ?? 'https://www.youtube.com';   // other addresses are only used by tests
const EVERY = 5 * 60_000, MAX_AGE = 14 * 86_400_000;
export type Video = { id: string; title: string; description: string; published: string; short: boolean; url: string };
type Saved = { handle: string; channelId: string; name: string; since: string; seen: string[]; started: boolean };

export const youtubeStatus = { channel: null as string | null, channelUrl: null as string | null, waiting: false, held: null as string | null, error: null as string | null, lastVideo: null as string | null };
let saved: Saved | null = null;
let notify: () => void = () => {};
let log: (m: string) => void = () => {};
let post: (v: Video, channel: string) => Promise<boolean> = async () => false;

const get = async (path: string) => {
  // the cookie skips YouTube's consent page, which is shown to visitors from the EU
  const r = await fetch(BASE + path, { headers: { cookie: 'SOCS=CAI', 'user-agent': 'Mozilla/5.0 void-hub', 'accept-language': 'en' }, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw Object.assign(new Error(`YouTube answered ${r.status}`), { status: r.status });
  return r.text();
};
const unescape = (s: string) => s.replace(/&(?:lt|gt|quot|apos|amp|#(\d+)|#x([\da-f]+));/gi, (m, d, h) =>
  d ? String.fromCodePoint(Number(d)) : h ? String.fromCodePoint(parseInt(h, 16)) : ({ '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&amp;': '&' } as Record<string, string>)[m.toLowerCase()] ?? m);

function parse(xml: string): { name: string; videos: Video[] } {
  const tag = (s: string, t: string) => unescape(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`).exec(s)?.[1]?.trim() ?? '');
  const videos = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]) => {
    const id = tag(e, 'yt:videoId'), short = /<link[^>]+href="[^"]*\/shorts\//.test(e);
    return { id, title: tag(e, 'title'), description: tag(e, 'media:description'), published: tag(e, 'published'), short, url: '' };
  }).filter(v => /^[\w-]{11}$/.test(v.id));
  return { name: tag(xml.split('<entry>')[0], 'title'), videos };
}
async function feed(channelId: string): Promise<{ name: string; videos: Video[] }> {
  const list = (prefix: string) => get(`/feeds/videos.xml?playlist_id=${prefix}${channelId.slice(2)}`).then(parse);
  const [main, long, shorts] = await Promise.allSettled([get(`/feeds/videos.xml?channel_id=${channelId}`).then(parse), list('UULF'), list('UUSH')]);
  const parts = [main, long, shorts].flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
  if (!parts.length) throw (main as PromiseRejectedResult).reason;
  const shortIds = new Set(shorts.status === 'fulfilled' ? shorts.value.videos.map(v => v.id) : []);
  const all = new Map<string, Video>();
  for (const v of parts.flatMap(p => p.videos)) if (!all.has(v.id)) {
    const short = v.short || shortIds.has(v.id);
    all.set(v.id, { ...v, short, url: short ? `https://www.youtube.com/shorts/${v.id}` : `https://www.youtube.com/watch?v=${v.id}` });
  }
  return { name: main.status === 'fulfilled' ? main.value.name : '', videos: [...all.values()].sort((a, b) => Date.parse(a.published) - Date.parse(b.published)) };
}

/**
 * Only public videos may ever be posted. The feed should hold nothing else, but this looks at the video's own page
 * right before posting. Anything other than a clear "public" (private, unlisted, removed, page unreadable) means no.
 */
async function isPublic(id: string): Promise<boolean> {
  try {
    const html = await get(`/watch?v=${id}`);
    return /"isUnlisted"\s*:\s*false/.test(html) && !/"isUnlisted"\s*:\s*true/.test(html) && !/"isPrivate"\s*:\s*true/.test(html)
      && !/itemprop="unlisted"\s+content="true"/i.test(html) && new RegExp(`"videoId"\\s*:\\s*"${id}"`).test(html);
  } catch (err) { log(`YouTube: could not check ${id}: ${(err as Error).message}`); return false; }
}

/** Accepts @handle, a channel link or a channel ID. */
async function resolve(input: string): Promise<{ channelId: string; name: string }> {
  const direct = /(UC[\w-]{22})/.exec(input)?.[1];
  if (direct) return { channelId: direct, name: '' };
  const handle = /@([\w.\-·]{3,30})/.exec(input)?.[1] ?? /^([\w.-]{3,30})$/.exec(input.trim())?.[1];
  if (!handle) throw new Error('that does not look like a YouTube channel. Use your handle, for example @grumpyvoid');
  let html: string;
  try { html = await get(`/@${encodeURIComponent(handle)}`); }
  catch (err) { throw new Error((err as any).status === 404 ? `YouTube has no channel called @${handle}` : `YouTube did not answer (${(err as Error).message}). Trying again soon`); }
  const channelId = /<link rel="canonical" href="[^"]*\/channel\/(UC[\w-]{22})"/.exec(html)?.[1] ?? /channel_id=(UC[\w-]{22})/.exec(html)?.[1] ?? /"externalId":"(UC[\w-]{22})"/.exec(html)?.[1];
  if (!channelId) throw new Error('could not read the channel. Paste the channel ID instead (YouTube → Settings → Advanced settings, starts with UC)');
  return { channelId, name: unescape(/<meta property="og:title" content="([^"]*)"/.exec(html)?.[1] ?? '') };
}

const show = () => { Object.assign(youtubeStatus, { channel: saved ? saved.name || saved.handle : null, channelUrl: saved ? `https://www.youtube.com/channel/${saved.channelId}` : null }); notify(); };

let busy = false;
/** Looks for new videos. Everything that was online before the channel was linked counts as already known. */
export async function checkYoutube(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const handle = getBotConfig().discord.youtube;
    if (!handle) { if (saved) { saved = null; await setState('youtube', null); } Object.assign(youtubeStatus, { error: null, waiting: false, held: null, lastVideo: null }); show(); return; }
    if (saved?.handle !== handle) {
      const c = await resolve(handle);
      saved = { handle, ...c, since: new Date().toISOString(), seen: [], started: false };
      await setState('youtube', saved);
    }
    const s = saved!, f = await feed(s.channelId);
    if (f.name) s.name = f.name;
    if (!s.started) { s.seen = f.videos.filter(v => Date.parse(v.published) <= Date.parse(s.since)).map(v => v.id); s.started = true; }
    youtubeStatus.lastVideo = f.videos.at(-1)?.title ?? null;
    await setState('youtube', s);
    youtubeStatus.held = null;
    for (const v of f.videos) {
      if (s.seen.includes(v.id)) continue;
      const cfg = getBotConfig().discord, wanted = cfg.videos && (!v.short || cfg.shorts) && Date.now() - Date.parse(v.published) < MAX_AGE;
      if (wanted && !await isPublic(v.id)) { youtubeStatus.held = v.title; log(`YouTube: ${v.id} not posted, it is not confirmed public`); continue; }   // looked at again next round
      if (wanted && !await post(v, s.name)) continue;   // Discord not ready: keep it for the next round
      s.seen = [...s.seen, v.id].slice(-300);
      await setState('youtube', s);
    }
    Object.assign(youtubeStatus, { error: null, waiting: false });
  } catch (err) {
    const m = (err as Error).message;
    log(`YouTube: ${m}`);
    if (saved && saved.handle === getBotConfig().discord.youtube) youtubeStatus.waiting = true;   // linked, but the feed is taking a break
    else { youtubeStatus.error = m; saved = null; }
  } finally { busy = false; show(); }
}

/** Button on the Bots page: announce the newest video now, even if it is an old one. */
export async function postLatest(): Promise<string> {
  if (!saved) throw new Error('link your YouTube channel first');
  const v = (await feed(saved.channelId)).videos.at(-1);
  if (!v) throw new Error('there are no public videos on the channel yet');
  if (!await isPublic(v.id)) throw new Error(`"${v.title}" is not confirmed as public, so it was not posted`);
  if (!await post(v, saved.name)) throw new Error('Discord is not ready: connect the bot and build the server first');
  if (!saved.seen.includes(v.id)) { saved.seen.push(v.id); await setState('youtube', saved); }
  return v.title;
}

export async function startYoutube(send: typeof post, onChange: () => void, logger: (m: string) => void): Promise<void> {
  post = send; notify = onChange; log = logger;
  saved = await getState<Saved>('youtube');
  show();
  setTimeout(() => { void checkYoutube(); }, 8000).unref();
  setInterval(() => { void checkYoutube(); }, EVERY).unref();
}

/** The first lines of a video description without links, hashtags and chapter lists. */
export function shorten(description: string, max = 220): string {
  const lines = description.split(/\r?\n/).map(l => l.replace(/https?:\/\/\S+|www\.\S+/g, '').replace(/(^|\s)#[\p{L}\p{N}_]+/gu, '').replace(/\s+/g, ' ').trim());
  const out: string[] = [];
  for (const l of lines) {
    if (/^\(?\d{1,2}:\d{2}/.test(l)) break;                       // chapters start here
    if (!l || /[:\-–|]$/.test(l) || !/\p{L}/u.test(l)) { if (out.length) break; continue; }   // first paragraph only
    out.push(l);
  }
  const text = out.join(' ');
  return text.length <= max ? text : text.slice(0, max).replace(/\s+\S*$/, '').replace(/[.,;:!?]+$/, '') + '…';
}
