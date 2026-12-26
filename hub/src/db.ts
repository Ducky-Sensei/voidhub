import pg from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });

// SQL migrations live in src/migrations (also copied into the image) and run once each, in name order.
const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/migrations');

export async function waitForDb(log: (m: string) => void, tries = 30): Promise<void> {
  for (let i = 1; ; i++) {
    try { await pool.query('select 1'); return; }
    catch (err) {
      if (i >= tries) throw err;
      log(`database not ready (${(err as Error).message}), retrying…`);
      await new Promise(r => setTimeout(r, 1000));
    }
  }
}

export async function migrate(log: (m: string) => void): Promise<void> {
  await pool.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
  const done = new Set((await pool.query<{ name: string }>('select name from schema_migrations')).rows.map(r => r.name));
  const files = (await readdir(MIGRATIONS_DIR)).filter(f => f.endsWith('.sql')).sort();
  for (const file of files) {
    if (done.has(file)) continue;
    const sql = await readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(sql);
      await client.query('insert into schema_migrations (name) values ($1)', [file]);
      await client.query('commit');
      log(`migration ${file} applied`);
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
  }
}
