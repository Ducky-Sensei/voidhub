import { getState, setState } from './secrets.js';

/**
 * Everything the bots say and do, edited on the Bots page. The same commands and keywords work on
 * Twitch and Discord; each one has a switch per platform.
 */
export const LEVELS = ['everyone', 'sub', 'vip', 'mod'] as const;
export type Level = typeof LEVELS[number];
export const MATCHES = ['word', 'contains', 'exact'] as const;
export type Match = typeof MATCHES[number];
export const EVENT_KINDS = ['first_chat', 'follow', 'sub', 'resub', 'gift', 'bits', 'raid', 'donation'] as const;
export type EventKind = typeof EVENT_KINDS[number];

export type Command = { name: string; aliases: string[]; response: string; level: Level; cooldown: number; twitch: boolean; discord: boolean; enabled: boolean };
export type Keyword = { phrases: string[]; match: Match; response: string; cooldown: number; twitch: boolean; discord: boolean; enabled: boolean };
export type Timer = { message: string; everyMinutes: number; minMessages: number; enabled: boolean };
export type BotConfig = {
  enabled: boolean;
  discordInvite: string;
  commands: Command[];
  keywords: Keyword[];
  timers: Timer[];
  events: Record<EventKind, { enabled: boolean; message: string }>;
  moderation: {
    enabled: boolean;
    exemptSubs: boolean;
    blockedWords: string[];
    blockedAction: 'delete' | 'timeout';
    timeoutSeconds: number;
    links: { enabled: boolean; allow: string[]; permitSeconds: number };
    caps: { enabled: boolean; minLength: number; percent: number };
  };
  discord: { guildId: string | null; goLive: boolean; goLiveMessage: string; welcome: boolean; welcomeMessage: string;
    /** YouTube handle, link or channel ID; empty = off */
    youtube: string; videos: boolean; shorts: boolean; videoMessage: string };
};

const cmd = (name: string, response: string, extra: Partial<Command> = {}): Command =>
  ({ name, aliases: [], response, level: 'everyone', cooldown: 15, twitch: true, discord: true, enabled: true, ...extra });

export const DEFAULTS: BotConfig = {
  enabled: true,
  discordInvite: '',
  commands: [
    cmd('discord', 'Join the Void between streams: {discord}', { aliases: ['dc'] }),
    cmd('uptime', 'The Void has been awake for {uptime}.'),
    cmd('team', 'Void plays competitive Wardogs in the GWL league with Widowmaker, a unit of ARACHNE [RCNE].', { aliases: ['gwl', 'arachne'] }),
    cmd('lurk', '{user} drifts into the dark. The Void appreciates a quiet orbit.', { discord: false }),
  ],
  keywords: [
    { phrases: ['is there a discord', 'have a discord', 'discord link'], match: 'contains', response: 'There is! {discord}', cooldown: 60, twitch: true, discord: false, enabled: true },
  ],
  timers: [
    { message: 'Hang out between streams: {discord}', everyMinutes: 30, minMessages: 10, enabled: true },
  ],
  events: {
    first_chat: { enabled: false, message: 'Welcome to the Void, {user}.' },
    follow: { enabled: false, message: '{user} is now in orbit. Thanks for the follow!' },
    sub: { enabled: true, message: '{user} fed the Void with a sub. Thank you!' },
    resub: { enabled: true, message: '{user} is back for {amount} months. The Void remembers. Thank you!' },
    gift: { enabled: true, message: '{user} gifted {amount} sub(s). The Void grows. Thank you!' },
    bits: { enabled: true, message: '{user} threw in {amount} bits. Delicious. Thank you!' },
    raid: { enabled: true, message: '{user} raids with {amount} viewers! Welcome in. Go follow them: twitch.tv/{login}' },
    donation: { enabled: true, message: '{user} fed the Void {amount} {currency}. Thank you!' },
  },
  moderation: {
    enabled: true, exemptSubs: false, blockedWords: [], blockedAction: 'delete', timeoutSeconds: 60,
    links: { enabled: true, allow: ['twitch.tv', 'youtube.com', 'youtu.be'], permitSeconds: 60 },
    caps: { enabled: false, minLength: 20, percent: 80 },
  },
  discord: {
    guildId: null, goLive: true, goLiveMessage: 'The Void is awake. {channel} is live!',
    welcome: true, welcomeMessage: 'Welcome to the Void, {user}. Pick your roles in {roles} and say hi.',
    youtube: '@grumpyvoid', videos: true, shorts: true, videoMessage: 'New {kind} from the Void: **{title}**',
  },
};

let config: BotConfig = structuredClone(DEFAULTS);
export const getBotConfig = (): BotConfig => config;

const str = (v: unknown, max: number, fallback = '') => typeof v === 'string' ? v.replace(/\s*\n\s*/g, ' ').trim().slice(0, max) : fallback;
const num = (v: unknown, min: number, max: number, fallback: number) => { const n = Math.round(Number(v)); return v !== '' && v != null && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback; };
const bool = (v: unknown, fallback: boolean) => typeof v === 'boolean' ? v : fallback;
const list = (v: unknown, max: number, len: number) => [...new Set((Array.isArray(v) ? v : []).map(x => str(x, len)).filter(Boolean))].slice(0, max);
const oneOf = <T extends string>(v: unknown, all: readonly T[], fallback: T): T => all.includes(v as T) ? v as T : fallback;
const commandName = (v: unknown) => str(v, 40).toLowerCase().replace(/^!+/, '').replace(/\s.*$/, '');
/** Names the hub answers itself; a custom command can't take them over. */
export const BUILTIN = ['rank', 'commands', 'link', 'unlink', 'permit', 'so'];

/** Turns whatever the page sent into a valid config. Throws a readable message for real mistakes. */
export function clean(input: unknown): BotConfig {
  const c = (input ?? {}) as any, d = DEFAULTS;
  const taken = new Set<string>(BUILTIN);
  const commands = (Array.isArray(c.commands) ? c.commands : d.commands).slice(0, 200).map((x: any): Command => {
    const name = commandName(x?.name), response = str(x?.response, 450);
    if (!name) throw new Error('every command needs a name');
    if (!response) throw new Error(`!${name} needs a response`);
    const aliases = [...new Set((Array.isArray(x.aliases) ? x.aliases : []).map(commandName).filter(Boolean))].filter(a => a !== name).slice(0, 10) as string[];
    for (const n of [name, ...aliases]) {
      if (BUILTIN.includes(n)) throw new Error(`!${n} is built in, please pick another name`);
      if (taken.has(n)) throw new Error(`!${n} is used twice`);
      taken.add(n);
    }
    return { name, aliases, response, level: oneOf(x.level, LEVELS, 'everyone'), cooldown: num(x.cooldown, 0, 3600, 15), twitch: bool(x.twitch, true), discord: bool(x.discord, true), enabled: bool(x.enabled, true) };
  });
  const keywords = (Array.isArray(c.keywords) ? c.keywords : d.keywords).slice(0, 200).map((x: any): Keyword => {
    const phrases = list(x?.phrases, 20, 80).map(p => p.toLowerCase()), response = str(x?.response, 450);
    if (!phrases.length) throw new Error('every keyword reply needs at least one word or phrase');
    if (!response) throw new Error(`the keyword "${phrases[0]}" needs a reply`);
    return { phrases, response, match: oneOf(x.match, MATCHES, 'word'), cooldown: num(x.cooldown, 0, 3600, 60), twitch: bool(x.twitch, true), discord: bool(x.discord, true), enabled: bool(x.enabled, true) };
  });
  const timers = (Array.isArray(c.timers) ? c.timers : d.timers).slice(0, 50).map((x: any): Timer => {
    const message = str(x?.message, 450);
    if (!message) throw new Error('every timed message needs a text');
    return { message, everyMinutes: num(x.everyMinutes, 5, 600, 30), minMessages: num(x.minMessages, 0, 500, 10), enabled: bool(x.enabled, true) };
  });
  const events = Object.fromEntries(EVENT_KINDS.map(k => [k, {
    enabled: bool(c.events?.[k]?.enabled, d.events[k].enabled), message: str(c.events?.[k]?.message, 450) || d.events[k].message }])) as BotConfig['events'];
  const m = c.moderation ?? {}, dm = d.moderation, g = c.discord ?? {}, dg = d.discord;
  const invite = str(c.discordInvite, 200);
  if (invite && !/^https:\/\/(discord\.gg|discord\.com\/invite)\/[\w-]+$/i.test(invite)) throw new Error('the Discord invite should look like https://discord.gg/abc123');
  return {
    enabled: bool(c.enabled, true), discordInvite: invite, commands, keywords, timers, events,
    moderation: {
      enabled: bool(m.enabled, dm.enabled), exemptSubs: bool(m.exemptSubs, dm.exemptSubs),
      blockedWords: list(m.blockedWords, 500, 80).map(w => w.toLowerCase()), blockedAction: oneOf(m.blockedAction, ['delete', 'timeout'] as const, 'delete'),
      timeoutSeconds: num(m.timeoutSeconds, 1, 1_209_600, dm.timeoutSeconds),
      links: { enabled: bool(m.links?.enabled, dm.links.enabled), permitSeconds: num(m.links?.permitSeconds, 10, 600, dm.links.permitSeconds),
        allow: Array.isArray(m.links?.allow) ? list(m.links.allow, 100, 100).map(a => a.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '')) : dm.links.allow },
      caps: { enabled: bool(m.caps?.enabled, dm.caps.enabled), minLength: num(m.caps?.minLength, 5, 200, dm.caps.minLength), percent: num(m.caps?.percent, 30, 100, dm.caps.percent) },
    },
    discord: { guildId: /^\d{15,22}$/.test(g.guildId ?? '') ? g.guildId : null, goLive: bool(g.goLive, true), goLiveMessage: str(g.goLiveMessage, 300) || dg.goLiveMessage,
      welcome: bool(g.welcome, true), welcomeMessage: str(g.welcomeMessage, 300) || dg.welcomeMessage,
      youtube: str(g.youtube, 200, dg.youtube), videos: bool(g.videos, true), shorts: bool(g.shorts, true), videoMessage: str(g.videoMessage, 300) || dg.videoMessage },
  };
}

export async function loadBotConfig(): Promise<void> {
  const saved = await getState<unknown>('bot');
  config = saved ? clean(saved) : structuredClone(DEFAULTS);
  // once: !discord used to be off in Discord by default
  if (!await getState('bot.discordCommandOn')) {
    const c = config.commands.find(x => x.name === 'discord');
    if (saved && c && !c.discord) { c.discord = true; await setState('bot', config); }
    await setState('bot.discordCommandOn', true);
  }
}
export async function saveBotConfig(input: unknown): Promise<BotConfig> {
  config = clean(input);
  await setState('bot', config);
  return config;
}
