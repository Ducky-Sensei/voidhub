import { createHash } from 'node:crypto';
import { pool } from './db.js';

export type HubEvent = { id: number; ts: string; source: string; type: string; payload: unknown };

/** One-way hash used for opt-outs and the deletion log, so no plain usernames are kept for them. */
export function hashKey(kind: 'id' | 'login', value: string): string {
  return createHash('sha256').update(`void:${kind}:${value.toLowerCase()}`).digest('hex');
}

const optOuts = new Set<string>();
export async function loadOptOuts(): Promise<void> {
  const r = await pool.query<{ key_hash: string }>('select key_hash from opt_outs');
  for (const row of r.rows) optOuts.add(row.key_hash);
}
export const addOptOut = (h: string) => { optOuts.add(h); };
export const isOptedOut = (userId?: string | null, login?: string | null) =>
  (!!userId && optOuts.has(hashKey('id', userId))) || (!!login && optOuts.has(hashKey('login', login)));

/** Collect every *_user_id and *_user_login anywhere in a payload (Twitch nests them in many shapes). */
function collectUsers(value: unknown, ids: Set<string>, logins: Set<string>): void {
  if (Array.isArray(value)) { for (const v of value) collectUsers(v, ids, logins); return; }
  if (!value || typeof value !== 'object') return;
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string' && v) {
      if (k === 'user_id' || k.endsWith('_user_id')) ids.add(v);
      else if (k === 'user_login' || k.endsWith('_user_login')) logins.add(v.toLowerCase());
    } else collectUsers(v, ids, logins);
  }
}

const listeners: ((e: HubEvent) => void)[] = [];
export const onEvent = (fn: (e: HubEvent) => void) => { listeners.push(fn); };

/**
 * Store one raw event. Returns null when the event involves a viewer who opted out of recording.
 */
export async function recordEvent(source: string, type: string, payload: unknown, streamId?: number): Promise<HubEvent | null> {
  const ids = new Set<string>(), logins = new Set<string>();
  collectUsers(payload, ids, logins);
  for (const id of ids) if (optOuts.has(hashKey('id', id))) return null;
  for (const l of logins) if (optOuts.has(hashKey('login', l))) return null;
  const r = await pool.query<{ id: string; ts: Date }>(
    `insert into events (source, type, stream_id, user_ids, user_logins, payload)
     values ($1, $2, $3, $4::text[], $5::text[], $6) returning id, ts`,
    [source, type, streamId ?? null, [...ids], [...logins], JSON.stringify(payload)]);
  const ev: HubEvent = { id: Number(r.rows[0].id), ts: r.rows[0].ts.toISOString(), source, type, payload };
  for (const fn of listeners) fn(ev);
  return ev;
}
