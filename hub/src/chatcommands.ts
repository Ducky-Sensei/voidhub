import { announceRank, say } from './ranks.js';
import { commandNames } from './botengine.js';

/**
 * Chat commands viewers can type. Answers go to Twitch chat, sent as your account
 * (if chat replies are switched on in Setup). Each viewer/question is answered at most every 30 s.
 */
const lastReply = new Map<string, number>();
function mayReply(key: string, seconds = 30): boolean {
  const now = Date.now();
  if (now - (lastReply.get(key) ?? 0) < seconds * 1000) return false;
  lastReply.set(key, now);
  return true;
}

export type ChatCommandInput = { userId: string; login: string; name?: string | null; text: string; privileged?: boolean; viaReward?: boolean };

/** Returns what happened, for logging. */
export async function handleChatCommand(input: ChatCommandInput): Promise<'ran' | 'cooldown' | 'unknown'> {
  const word = input.text.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  if (word === '!rank') {
    if (!mayReply(`rank:${input.userId}`)) return 'cooldown';
    await announceRank(input.userId, input.login, input.name ?? null);
    return 'ran';
  }
  if (word === '!commands') {
    if (!mayReply('commands', 20)) return 'cooldown';
    await say(`Commands: ${['!rank', ...commandNames('twitch')].join(' ')}`.slice(0, 450));
    return 'ran';
  }
  return 'unknown';
}

export const CHAT_COMMANDS = ['!rank', '!commands'];
