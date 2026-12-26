import { getBotConfig, type Command, type Keyword, type Level } from './botconfig.js';
import { getState, setState } from './secrets.js';

/** Matching and text for commands and keyword replies, shared by the Twitch and Discord bots. */
export type Platform = 'twitch' | 'discord';
export type Speaker = { id: string; name: string; login: string; level: Level };
export type Vars = Record<string, string | undefined>;

const ORDER: Record<Level, number> = { everyone: 0, sub: 1, vip: 2, mod: 3 };
export const allowed = (have: Level, need: Level) => ORDER[have] >= ORDER[need];

const lastUsed = new Map<string, number>();
function offCooldown(key: string, seconds: number): boolean {
  const now = Date.now();
  if (now - (lastUsed.get(key) ?? 0) < seconds * 1000) return false;
  lastUsed.set(key, now);
  return true;
}

let counts: Record<string, number> = {};
export async function loadCounts(): Promise<void> { counts = (await getState<Record<string, number>>('bot.counts')) ?? {}; }

/** Text typed by viewers must not be able to start a Twitch chat command such as /ban. */
const safe = (s: string) => s.replace(/^[/.\s]+/, '').slice(0, 200);

/** Fill in {placeholders}. Returns null when one of them has no value right now (then nothing is sent). */
export function render(template: string, vars: Vars): string | null {
  let missing = false;
  const text = template.replace(/\{(\w+)(?::(\d+)-(\d+))?\}/g, (whole, name: string, lo?: string, hi?: string) => {
    if (name === 'random') { const a = Number(lo ?? 1), b = Number(hi ?? 100); return String(Math.min(a, b) + Math.floor(Math.random() * (Math.abs(b - a) + 1))); }
    if (!(name in vars)) return whole;
    const v = vars[name];
    if (v == null || v === '') { missing = true; return ''; }
    return v;
  });
  return missing ? null : text.trim();
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Whole word or phrase, for any alphabet (so "ass" doesn't match "class"). * at an end matches the rest of a word. */
export function hasWord(text: string, phrase: string): boolean {
  const start = phrase.startsWith('*'), end = phrase.endsWith('*'), core = escape(phrase.replace(/^\*+|\*+$/g, '')).replace(/\s+/g, '\\s+');
  if (!core) return false;
  return new RegExp(`${start ? '' : '(?<![\\p{L}\\p{N}_])'}${core}${end ? '' : '(?![\\p{L}\\p{N}_])'}`, 'iu').test(text);
}

export function findCommand(platform: Platform, text: string): { command: Command; args: string } | null {
  const m = /^!(\S+)\s*([\s\S]*)$/.exec(text.trim());
  if (!m) return null;
  const name = m[1].toLowerCase();
  const command = getBotConfig().commands.find(c => c.enabled && c[platform] && (c.name === name || c.aliases.includes(name)));
  return command ? { command, args: m[2].trim() } : null;
}
function findKeyword(platform: Platform, text: string): Keyword | null {
  const t = text.trim().toLowerCase();
  return getBotConfig().keywords.find(k => k.enabled && k[platform] && k.phrases.some(p =>
    k.match === 'exact' ? t === p : k.match === 'contains' ? t.includes(p) : hasWord(t, p))) ?? null;
}

/** The bot's answer to a chat message, or null. dry: only for the Bots page test box (no cooldown, no counting). */
export async function answer(platform: Platform, who: Speaker, text: string, vars: () => Promise<Vars>, dry = false): Promise<string | null> {
  if (!getBotConfig().enabled) return null;
  const hit = findCommand(platform, text);
  if (hit) {
    const { command, args } = hit;
    if (!allowed(who.level, command.level)) return null;
    const target = safe(args.split(/\s+/)[0]?.replace(/^@/, '') ?? '');
    const usesCount = command.response.includes('{count}');
    const reply = render(command.response, { ...await vars(), discord: getBotConfig().discordInvite, user: who.name, target: target || who.name, args: safe(args) || who.name, count: String((counts[command.name] ?? 0) + 1) });
    if (dry) return reply;
    // cooldown is only spent on an answer that is really sent; mods skip it
    if (!reply || !(who.level === 'mod' || offCooldown(`${platform}:c:${command.name}`, command.cooldown))) return null;
    if (usesCount) { counts[command.name] = (counts[command.name] ?? 0) + 1; await setState('bot.counts', counts); }
    return reply;
  }
  if (text.trim().startsWith('!')) return null;
  const k = findKeyword(platform, text);
  if (!k) return null;
  const reply = render(k.response, { ...await vars(), discord: getBotConfig().discordInvite, user: who.name });
  if (dry) return reply;
  return reply && offCooldown(`${platform}:k:${k.phrases[0]}`, k.cooldown) ? reply : null;
}

export const commandNames = (platform: Platform) => getBotConfig().commands.filter(c => c.enabled && c[platform] && c.level === 'everyone').map(c => '!' + c.name);

export function uptime(startedAt: string | null): string | undefined {
  if (!startedAt) return undefined;
  const min = Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 60_000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}
