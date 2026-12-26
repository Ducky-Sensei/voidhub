import { getBotConfig, type Level } from './botconfig.js';
import { hasWord } from './botengine.js';

/** Decides whether a Twitch chat message breaks a rule. Mods, VIPs and you are never touched. */
export type Verdict = { action: 'delete' | 'timeout'; seconds: number; reason: string; warning: string };

const BARE_TLDS = 'com|net|org|tv|gg|io|co|me|ru|xyz|info|link|live|shop|store|online|site|club|app|dev|to|ly|be|de|se|uk|eu|fr|nl|cc|ws|top|pro|biz';
const LINK = new RegExp(`(?:https?:\\/\\/|www\\.)([^\\s/]+)|(?<![\\p{L}\\p{N}@.])((?:[a-z0-9-]+\\.)+(?:${BARE_TLDS}))(?![\\p{L}\\p{N}]|\\.[\\p{L}\\p{N}])`, 'giu');
export function links(text: string): string[] {
  return [...text.matchAll(LINK)].map(m => (m[1] ?? m[2]).toLowerCase().replace(/^.*@/, '').replace(/:\d+$/, '').replace(/^www\./, '').replace(/[.,!?)]+$/, ''));
}

const permits = new Map<string, number>();
export const permit = (login: string, seconds: number) => { permits.set(login.toLowerCase(), Date.now() + seconds * 1000); };

export function judge(who: { login: string; level: Level }, text: string): Verdict | null {
  const m = getBotConfig().moderation;
  if (!getBotConfig().enabled || !m.enabled || who.level === 'mod' || who.level === 'vip') return null;
  // blocked words count for subs too; links and caps can be allowed for them
  if (m.blockedWords.some(w => hasWord(text, w)))
    return { action: m.blockedAction, seconds: m.timeoutSeconds, reason: 'Blocked word', warning: 'watch the language please.' };
  if (who.level === 'sub' && m.exemptSubs) return null;
  if (m.links.enabled) {
    const bad = links(text).filter(h => !m.links.allow.some(a => h === a || h.endsWith('.' + a)));
    if (bad.length) {
      const until = permits.get(who.login.toLowerCase()) ?? 0;
      if (until > Date.now()) permits.delete(who.login.toLowerCase());   // one message per permit
      else return { action: 'delete', seconds: 0, reason: 'Link without permission', warning: 'please ask a mod before posting links.' };
    }
  }
  if (m.caps.enabled) {
    const letters = text.match(/\p{L}/gu) ?? [], upper = text.match(/\p{Lu}/gu) ?? [];
    if (letters.length >= m.caps.minLength && upper.length / letters.length * 100 >= m.caps.percent)
      return { action: 'delete', seconds: 0, reason: 'Too many capitals', warning: 'easy on the caps please.' };
  }
  return null;
}
