import { pool } from './db.js';
import { addOptOut, hashKey } from './events.js';
import { unlinked, type Ended } from './links.js';

export type DeletionResult = { deleted: Record<string, number>; optedOut: boolean };

/**
 * Delete everything stored about one viewer, on request. `who` is a Twitch login or numeric user id.
 * Runs in one transaction; the deletion log keeps only a hash of who was deleted plus row counts.
 */
export async function deleteViewer(who: string, optOut: boolean, requestedBy: string): Promise<DeletionResult> {
  const subject = who.trim().replace(/^@/, '');
  if (!subject) throw new Error('empty name');
  const isId = /^\d+$/.test(subject);
  const client = await pool.connect();
  try {
    await client.query('begin');
    const known = await client.query<{ user_id: string; login: string }>(
      'select user_id, login from viewers where user_id = $1 or lower(login) = lower($1)', [subject]);
    const ids = new Set(known.rows.map(r => r.user_id));
    const logins = new Set(known.rows.map(r => r.login.toLowerCase()));
    if (isId) ids.add(subject); else logins.add(subject.toLowerCase());
    const idArr = [...ids], loginArr = [...logins];

    const del = async (sql: string, params: unknown[]) => (await client.query(sql, params)).rowCount ?? 0;
    const links = (await client.query<Ended>('delete from discord_links where twitch_id = any($1::text[]) returning discord_id, sub_tier', [idArr])).rows;
    const deleted = {
      discordLinks: links.length,
      messages: await del('delete from messages where user_id = any($1::text[]) or lower(login) = any($2::text[])', [idArr, loginArr]),
      presence: await del('delete from presence_samples where user_id = any($1::text[])', [idArr]),
      mass: await del('delete from mass_ledger where user_id = any($1::text[])', [idArr]),
      events: await del('delete from events where user_ids && $1::text[] or user_logins && $2::text[]', [idArr, loginArr]),
      viewers: await del('delete from viewers where user_id = any($1::text[]) or lower(login) = any($2::text[])', [idArr, loginArr]),
    };

    const keys = [...idArr.map(i => hashKey('id', i)), ...loginArr.map(l => hashKey('login', l))];
    if (optOut) for (const k of keys) await client.query('insert into opt_outs (key_hash) values ($1) on conflict do nothing', [k]);
    await client.query(
      'insert into deletion_log (subject_hash, rows_deleted, opted_out, requested_by) values ($1, $2, $3, $4)',
      [hashKey(isId ? 'id' : 'login', subject), JSON.stringify(deleted), optOut, requestedBy]);
    await client.query('commit');
    if (optOut) keys.forEach(addOptOut);
    unlinked(links);
    return { deleted, optedOut: optOut };
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}
