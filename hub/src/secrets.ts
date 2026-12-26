import { pool } from './db.js';

/** Logins and tokens, kept only in the hub's own database. Never sent to the browser. */
export async function getSecret<T>(key: string): Promise<T | null> {
  const r = await pool.query<{ value: T }>('select value from secrets where key = $1', [key]);
  return r.rows[0]?.value ?? null;
}
export async function setSecret(key: string, value: unknown): Promise<void> {
  await pool.query(
    `insert into secrets (key, value, updated_at) values ($1, $2, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()`, [key, JSON.stringify(value)]);
}
export const deleteSecret = (key: string) => pool.query('delete from secrets where key = $1', [key]);

/** Small pieces of saved state that aren't secret (settings table). */
export async function getState<T>(key: string): Promise<T | null> {
  const r = await pool.query<{ value: T }>('select value from settings where key = $1', [key]);
  return r.rows[0]?.value ?? null;
}
export async function setState(key: string, value: unknown): Promise<void> {
  await pool.query(
    `insert into settings (key, value, updated_at) values ($1, $2, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()`, [key, JSON.stringify(value)]);
}
