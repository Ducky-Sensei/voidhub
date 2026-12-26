import { recordEvent } from './events.js';
import { broadcast } from './live.js';
import { playSound } from './commands.js';
import { getSettings, type SoundEvent } from './settings.js';

/**
 * Highlights: the moments worth noticing (first-time chat, follows, subs, gifts, bits, raids,
 * donations, rank-ups). Each one goes to:
 *   - your dashboard's Activity box, with a sound for you
 *   - the alerts module on stream (everything except first-time chat)
 *   - the stream sound, per the Sounds settings
 *   - the event log (as hub.highlight), so the Activity box has history
 */
export type HighlightKind = 'first_chat' | 'follow' | 'sub' | 'resub' | 'gift' | 'bits' | 'raid' | 'donation' | 'rankup';
export type Highlight = {
  kind: HighlightKind;
  user: string;            // display name
  login?: string;          // for deletion requests and links
  amount?: number;         // bits, gifted subs, raid viewers, months, donation amount
  tierName?: string;       // sub tier ("Tier 1") or Void rank name
  tier?: number | null;    // Void rank index (rank-ups, chat badges)
  prime?: boolean;
  currency?: string;
  message?: string;        // the viewer's own text (resub, bits, donation)
};

const SOUND_FOR: Record<HighlightKind, SoundEvent> = {
  first_chat: 'firstchat', follow: 'follow', sub: 'sub', resub: 'sub', gift: 'gift',
  bits: 'cheer', raid: 'raid', donation: 'donation', rankup: 'rankup',
};
type Listener = (h: Highlight) => Promise<void>;
const listeners: Listener[] = [];
/** Called for every real highlight (not for tests from the Setup page). */
export const onHighlight = (fn: Listener) => { listeners.push(fn); };

const ON_STREAM: HighlightKind[] = ['follow', 'sub', 'resub', 'gift', 'bits', 'raid', 'donation', 'rankup'];

export async function highlight(h: Highlight, opts: { test?: boolean } = {}): Promise<void> {
  const s = getSettings();
  const key = SOUND_FOR[h.kind];
  const snd = s.sounds[key];
  // the dashboard always gets a sound to play for you, even if the stream sound is off
  const msg = { ...h, sound: snd ? { name: snd.sound, volume: snd.volume * s.masterVolume } : null, test: !!opts.test };
  broadcast({ t: 'highlight', ...msg }, ['control']);
  const alertOn = h.kind !== 'rankup' || s.ranks.toasts.rankUp;
  if (ON_STREAM.includes(h.kind) && alertOn) broadcast({ t: 'alert', ...msg }, ['widget']);
  playSound(key);
  if (!opts.test) await recordEvent('hub', 'highlight', { ...h, ...(h.login ? { user_login: h.login } : {}) });
  if (!opts.test) for (const fn of listeners) await fn(h).catch(() => {});
}
