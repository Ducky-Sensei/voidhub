import { announceRank, say } from './ranks.js';
import { commandNames } from './botengine.js';
import { unlink, useCode } from './links.js';
import { twitchStatus } from './twitch.js';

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
  // connect with Discord (the code comes from the button in Discord)
  if (word === '!link') {
    if (!mayReply(`link:${input.userId}`, 5)) return 'cooldown';
    const who = `@${input.name || input.login}`, code = input.text.trim().split(/\s+/)[1];
    if (input.userId === twitchStatus.userId) { await say(`${who} is the Void itself. No rank needed.`); return 'ran'; }
    const name = code ? await useCode(code, input.userId) : null;
    await say(name ? `${who} is now connected to ${name} on Discord. Not you? Type !unlink`
      : code ? `${who} that code is wrong or too old. Get a new one in Discord.` : `${who} press "Connect Twitch" in Discord to get your code.`);
    return 'ran';
  }
  if (word === '!unlink') {
    if (!mayReply(`link:${input.userId}`, 5)) return 'cooldown';
    if (await unlink({ twitchId: input.userId })) await say(`@${input.name || input.login} is no longer connected to Discord.`);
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
