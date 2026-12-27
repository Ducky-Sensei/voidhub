import { randomInt } from 'node:crypto';
import { pool } from './db.js';

/**
 * Connects a Discord member with a Twitch viewer. The member gets a one-time code in Discord and types
 * "!link CODE" in Twitch chat: Twitch vouches for who wrote the message, so nobody can claim someone else's account.
 */
export type Link = { discord_id: string; discord_name: string; twitch_id: string; sub_tier: string | null; login: string | null; display_name: string | null; mass: string | null };
type Pending = { discordId: string; name: string; until: number; done: (l: Link) => void };
export const CODE_MINUTES = 10;
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // nothing that looks alike
const pending = new Map<string, Pending>();

export type Ended = { discord_id: string; sub_tier: string | null };
let removed: (links: Ended[]) => void = () => {};
/** Called when a connection ends, so the roles can be taken away. */
export const onUnlinked = (fn: typeof removed) => { removed = fn; };
export const unlinked = (links: Ended[]) => { if (links.length) removed(links); };

export function newCode(discordId: string, name: string, done: Pending['done']): string {
  for (const [c, p] of pending) if (p.discordId === discordId || p.until < Date.now()) pending.delete(c);
  let code = ''; do code = Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join(''); while (pending.has(code));
  pending.set(code, { discordId, name, until: Date.now() + CODE_MINUTES * 60_000, done });
  return code;
}

const SELECT = `select l.discord_id, l.discord_name, l.twitch_id, l.sub_tier, v.login, v.display_name, v.mass from discord_links l left join viewers v on v.user_id = l.twitch_id`;
export const allLinks = async (): Promise<Link[]> => (await pool.query<Link>(SELECT)).rows;
export const linkOf = async (discordId: string): Promise<Link | null> => (await pool.query<Link>(`${SELECT} where l.discord_id = $1`, [discordId])).rows[0] ?? null;
export const linkOfLogin = async (login: string): Promise<Link | null> => (await pool.query<Link>(`${SELECT} where lower(v.login) = lower($1)`, [login])).rows[0] ?? null;
export const saveSubTier = (discordId: string, tier: string | null) => pool.query('update discord_links set sub_tier = $2 where discord_id = $1', [discordId, tier]);

/** "!link CODE" from Twitch chat. Returns the Discord name, or null when the code is unknown or too old. */
export async function useCode(raw: string, twitchId: string): Promise<string | null> {
  const code = raw.trim().toUpperCase(), p = pending.get(code);
  if (!p || p.until < Date.now()) return null;
  pending.delete(code);
  // one Twitch account belongs to one Discord member: a new connection replaces the old one
  const old = await pool.query<Ended>('delete from discord_links where discord_id = $1 or twitch_id = $2 returning discord_id, sub_tier', [p.discordId, twitchId]);
  await pool.query('insert into discord_links (discord_id, discord_name, twitch_id) values ($1, $2, $3)', [p.discordId, p.name, twitchId]);
  unlinked(old.rows.filter(r => r.discord_id !== p.discordId));
  const link = await linkOf(p.discordId); if (link) p.done(link);
  return p.name;
}
export async function unlink(by: { discordId: string } | { twitchId: string }): Promise<boolean> {
  const [col, id] = 'discordId' in by ? ['discord_id', by.discordId] : ['twitch_id', by.twitchId];
  const r = await pool.query<Ended>(`delete from discord_links where ${col} = $1 returning discord_id, sub_tier`, [id]);
  unlinked(r.rows);
  return r.rows.length > 0;
}
