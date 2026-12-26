import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './db.js';

/** Things that can make a sound. */
export const SOUND_EVENTS = ['follow', 'sub', 'gift', 'cheer', 'raid', 'redeem', 'rankup', 'donation', 'firstchat'] as const;
export type SoundEvent = typeof SOUND_EVENTS[number];
/** Sounds synthesized in the overlay itself (public/js/sounds.js); custom files are "file:<name>". */
export const BUILTIN_SOUNDS = ['pop', 'whoosh', 'chime', 'fanfare', 'coins', 'warp', 'blip', 'ascend'];

/** Rank names, lowest first. Thresholds (mass needed) live in settings so they can be tuned. */
export const RANK_NAMES = ['Speck', 'Shade', 'Void', 'Abyss', 'Event Horizon', 'Singularity', 'Supermassive'] as const;
/**
 * Default thresholds, paced for a very active viewer earning ~5,000 mass a month
 * (about 3 streams a week watched with chat open, chatting regularly):
 * Shade ~2-3 weeks, Void ~2 months, Abyss ~4.5, Event Horizon ~8, Singularity ~12.5, Supermassive ~2 years.
 */
const DEFAULT_THRESHOLDS = [0, 2_500, 10_000, 22_000, 40_000, 62_000, 125_000];
const OLD_DEFAULT_THRESHOLDS = [0, 100, 500, 1500, 4000, 10000, 25000];
export const EARN_KEYS = ['watchMinute', 'chat', 'follow', 'sub', 'giftPerSub', 'bitsPer100', 'raid', 'redeem', 'tipPerEuro'] as const;
export type EarnKey = typeof EARN_KEYS[number];

export type SoundSetting = { sound: string; volume: number; enabled: boolean };
export type Settings = {
  /** stream chat module: hide messages older than this many minutes (0 = never) */
  chatModule: { maxAgeMinutes: number };
  masterVolume: number;
  sounds: Record<SoundEvent, SoundSetting>;
  ranks: {
    /** mass needed for each rank in RANK_NAMES (first is always 0) */
    thresholds: number[];
    /** mass per action */
    earn: Record<EarnKey, number>;
    /** seconds between chat messages that earn mass (anti-spam) */
    chatEvery: number;
    /** rankUp: pop-ups in the alerts module; commands: no longer used (answers go to chat) */
    toasts: { rankUp: boolean; commands: boolean };
    /** answer in Twitch chat (as your account): !rank, !commands, rank-ups */
    chatReplies: boolean;
  };
};

const DEFAULTS: Settings = {
  chatModule: { maxAgeMinutes: 10 },
  masterVolume: 0.8,
  ranks: {
    thresholds: DEFAULT_THRESHOLDS,
    earn: { watchMinute: 1, chat: 2, follow: 50, sub: 200, giftPerSub: 100, bitsPer100: 100, raid: 100, redeem: 10, tipPerEuro: 100 },
    chatEvery: 30,
    toasts: { rankUp: true, commands: true },
    chatReplies: true,
  },
  sounds: {
    rankup: { sound: 'ascend', volume: 0.8, enabled: true },
    donation: { sound: 'fanfare', volume: 0.9, enabled: true },
    // first-time chat: off on stream by default; your dashboard still plays it for you
    firstchat: { sound: 'blip', volume: 0.6, enabled: false },
    follow: { sound: 'chime', volume: 0.8, enabled: true },
    sub: { sound: 'fanfare', volume: 0.9, enabled: true },
    gift: { sound: 'fanfare', volume: 0.9, enabled: true },
    cheer: { sound: 'coins', volume: 0.8, enabled: true },
    raid: { sound: 'warp', volume: 1, enabled: true },
    redeem: { sound: 'blip', volume: 0.7, enabled: true },
  },
};

export const SOUNDS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/sounds');
const AUDIO_EXT = /\.(mp3|wav|ogg|m4a|webm)$/i;

/** Custom sound files the user dropped into the sounds folder. */
export async function soundFiles(): Promise<string[]> {
  try { return (await readdir(SOUNDS_DIR)).filter(f => AUDIO_EXT.test(f)).sort(); } catch { return []; }
}

let settings: Settings = structuredClone(DEFAULTS);
export const getSettings = (): Settings => settings;

export async function loadSettings(): Promise<Settings> {
  const r = await pool.query<{ value: Partial<Settings> }>(`select value from settings where key = 'hub'`);
  settings = merge(structuredClone(DEFAULTS), r.rows[0]?.value ?? {});
  // saved before the long-journey pacing existed: move to the new defaults
  if (JSON.stringify(settings.ranks.thresholds) === JSON.stringify(OLD_DEFAULT_THRESHOLDS)) {
    settings.ranks.thresholds = [...DEFAULT_THRESHOLDS];
    await updateSettings({});
  }
  return settings;
}

/** Validate and store a (partial) settings update from the Setup page. */
export async function updateSettings(input: unknown): Promise<Settings> {
  const files = new Set(await soundFiles());
  const next = merge(structuredClone(settings), (input ?? {}) as Partial<Settings>);
  const num = (v: unknown, min: number, max: number, fallback: number) => {
    const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  next.chatModule = { maxAgeMinutes: Math.round(num(next.chatModule?.maxAgeMinutes, 0, 1440, DEFAULTS.chatModule.maxAgeMinutes)) };
  // ranks: thresholds must start at 0 and never go down
  const r = next.ranks, d = DEFAULTS.ranks;
  r.thresholds = RANK_NAMES.map((_, i) => i === 0 ? 0 : num(r.thresholds?.[i], 1, 10_000_000, d.thresholds[i]));
  for (let i = 1; i < r.thresholds.length; i++) r.thresholds[i] = Math.max(r.thresholds[i], r.thresholds[i - 1] + 1);
  for (const k of EARN_KEYS) r.earn[k] = Math.round(num(r.earn[k], 0, 100_000, d.earn[k]));
  r.chatEvery = num(r.chatEvery, 0, 3600, d.chatEvery);
  r.toasts = { rankUp: !!r.toasts?.rankUp, commands: !!r.toasts?.commands };
  r.chatReplies = !!r.chatReplies;
  next.masterVolume = num(next.masterVolume, 0, 1, DEFAULTS.masterVolume);
  for (const ev of SOUND_EVENTS) {
    const s = next.sounds[ev];
    const valid = BUILTIN_SOUNDS.includes(s.sound) || (s.sound.startsWith('file:') && files.has(s.sound.slice(5)));
    next.sounds[ev] = { sound: valid ? s.sound : DEFAULTS.sounds[ev].sound, volume: num(s.volume, 0, 1, 0.8), enabled: !!s.enabled };
  }
  settings = next;
  await pool.query(
    `insert into settings (key, value, updated_at) values ('hub', $1, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()`, [JSON.stringify(settings)]);
  return settings;
}

function merge<T>(base: T, patch: any): T {
  if (!patch || typeof patch !== 'object') return base;
  for (const [k, v] of Object.entries(patch)) {
    const cur = (base as any)[k];
    if (cur && typeof cur === 'object' && !Array.isArray(cur) && v && typeof v === 'object') merge(cur, v);
    else if (k in (base as any)) (base as any)[k] = v;
  }
  return base;
}
