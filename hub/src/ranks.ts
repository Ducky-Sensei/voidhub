import { pool } from './db.js';
import { recordEvent } from './events.js';
import { highlight } from './highlights.js';

import { getSettings, RANK_NAMES, type EarnKey } from './settings.js';

/**
 * Void ranks. Viewers earn "mass" (the black hole grows the more they feed it); mass maps to a rank
 * via the thresholds in settings. Every award goes to mass_ledger for auditing and later stats.
 */
export type Rank = { tier: number; name: string; mass: number; next: { name: string; at: number } | null };

export function rankFor(mass: number): Rank {
  const t = getSettings().ranks.thresholds;
  let tier = 0;
  for (let i = 0; i < t.length; i++) if (mass >= t[i]) tier = i;
  const next = tier + 1 < t.length ? { name: RANK_NAMES[tier + 1], at: t[tier + 1] } : null;
  return { tier, name: RANK_NAMES[tier], mass, next };
}

/** Lookups for a single viewer, e.g. for !rank. */
export async function rankOf(userId: string): Promise<Rank> {
  const r = await pool.query<{ mass: string }>('select mass from viewers where user_id = $1', [userId]);
  return rankFor(Number(r.rows[0]?.mass ?? 0));
}

type Hooks = { broadcasterId: () => string | null; streamId: () => number | null; say: (text: string) => Promise<void> };
let hooks: Hooks = { broadcasterId: () => null, streamId: () => null, say: async () => {} };
export const setRankHooks = (h: Hooks) => { hooks = h; };

/** Reply in Twitch chat as the broadcaster account (if chat replies are switched on). */
export async function say(text: string): Promise<void> {
  if (!getSettings().ranks.chatReplies) return;
  await hooks.say(text).catch(() => {});
}

const fmt = (n: number) => n.toLocaleString('en-US');

async function onRankChange(login: string, name: string | null, before: number, after: number): Promise<void> {
  const from = rankFor(before), to = rankFor(after);
  if (to.tier <= from.tier) return;
  const who = name || login;
  await recordEvent('hub', 'rank_up', { user_login: login, from: from.name, to: to.name, mass: after });
  await highlight({ kind: 'rankup', user: who, login, tier: to.tier, tierName: to.name });   // alert + sounds + activity
  await say(`@${who} just reached ${to.name}!`);
}

const REASON: Partial<Record<EarnKey, string>> = { watchMinute: 'watch', giftPerSub: 'gift', bitsPer100: 'bits', tipPerEuro: 'tip' };

/** Give mass to one viewer for an action. The broadcaster doesn't earn. */
export async function award(userId: string, login: string, name: string | null, key: EarnKey, multiplier = 1): Promise<void> {
  if (!userId || userId === hooks.broadcasterId()) return;
  const amount = Math.round(getSettings().ranks.earn[key] * multiplier);
  if (amount <= 0) return;
  const r = await pool.query<{ mass: string }>(
    'update viewers set mass = mass + $2 where user_id = $1 returning mass', [userId, amount]);
  if (!r.rows[0]) return;   // unknown viewer (opted out or not stored)
  await pool.query('insert into mass_ledger (user_id, amount, reason, stream_id) values ($1, $2, $3, $4)',
    [userId, amount, REASON[key] ?? key, hooks.streamId()]);
  const after = Number(r.rows[0].mass);
  await onRankChange(login, name, after - amount, after);
}

let massChanged: (login: string) => void = () => {};
/** Called after mass was given or taken by hand, so the Discord rank follows. */
export const onMassChanged = (fn: typeof massChanged) => { massChanged = fn; };

/** Give (positive) or take (negative) mass by hand. Never goes below 0. announce: celebrate a rank-up in chat and on stream. */
export async function adjustMass(login: string, amount: number, announce: boolean): Promise<{ changed: number; rank: Rank }> {
  if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 10_000_000) throw new Error('enter a whole number between 1 and 10,000,000');
  const client = await pool.connect();
  let v: { user_id: string; login: string; display_name: string | null; mass: string } | undefined, before = 0, after = 0;
  try {
    await client.query('begin');
    v = (await client.query('select user_id, login, display_name, mass from viewers where lower(login) = lower($1) order by last_seen desc limit 1 for update', [login])).rows[0];
    if (!v) throw new Error('viewer not found');
    if (v.user_id === hooks.broadcasterId()) throw new Error('you are the Void itself: your account has no mass');
    before = Number(v.mass); after = Math.max(0, before + amount);
    if (after !== before) {
      await client.query('update viewers set mass = $2 where user_id = $1', [v.user_id, after]);
      await client.query(`insert into mass_ledger (user_id, amount, reason, stream_id) values ($1, $2, 'manual', $3)`, [v.user_id, after - before, hooks.streamId()]);
    }
    await client.query('commit');
  } catch (err) { await client.query('rollback'); throw err; } finally { client.release(); }
  if (after !== before) {
    if (announce) await onRankChange(v.login, v.display_name, before, after);
    massChanged(v.login);
  }
  return { changed: after - before, rank: rankFor(after) };
}

const lastChatAward = new Map<string, number>();
/** Chat earns mass at most once per `chatEvery` seconds per viewer, so spam doesn't pay. */
export async function awardChat(userId: string, login: string, name: string | null): Promise<void> {
  const now = Date.now(), every = getSettings().ranks.chatEvery * 1000;
  if (now - (lastChatAward.get(userId) ?? 0) < every) return;
  lastChatAward.set(userId, now);
  await award(userId, login, name, 'chat');
}

/** Watch time: called once a minute while live with everyone in the chatter list. */
export async function awardPresence(userIds: string[]): Promise<void> {
  const ids = userIds.filter(id => id !== hooks.broadcasterId());
  const amount = getSettings().ranks.earn.watchMinute;
  if (!ids.length) return;
  const r = await pool.query<{ user_id: string; login: string; display_name: string | null; mass: string }>(
    `update viewers set mass = mass + $2, watch_minutes = watch_minutes + 1 where user_id = any($1::text[])
     returning user_id, login, display_name, mass`, [ids, amount]);
  if (amount <= 0) return;
  await pool.query(
    `insert into mass_ledger (user_id, amount, reason, stream_id) select unnest($1::text[]), $2, 'watch', $3`,
    [r.rows.map(x => x.user_id), amount, hooks.streamId()]);
  for (const row of r.rows) { const after = Number(row.mass); await onRankChange(row.login, row.display_name, after - amount, after); }
}

/** "!rank" → answered in Twitch chat. */
export async function announceRank(userId: string, login: string, name: string | null): Promise<void> {
  const who = name || login;
  if (userId === hooks.broadcasterId()) { await say(`@${who} is the Void itself.`); return; }
  const r = await rankOf(userId);
  const rest = r.next ? ` · ${fmt(r.next.at - r.mass)} more to ${r.next.name}` : ' · the highest rank there is';
  await say(`@${who} has ${fmt(r.mass)} mass · rank ${r.name}${rest}`);
}
