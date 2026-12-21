import fs from 'node:fs/promises';
import pg from 'pg';
import { config } from './config.js';

export const pool = new pg.Pool({ connectionString: config.databaseUrl });
pool.on('error', (e) => console.error('[pg] idle client error', e));

/** รันงานใน transaction เดียว: สำเร็จ = COMMIT, throw = ROLLBACK */
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const result = await fn(c);
    await c.query('COMMIT');
    return result;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

/** apply ไฟล์ migrations/*.sql ที่ยังไม่เคยรัน (เรียงตามชื่อ) */
export async function migrate(): Promise<void> {
  await pool.query(
    `create table if not exists schema_migrations (
       name text primary key,
       applied_at timestamptz not null default now()
     )`,
  );
  const dir = new URL('../migrations/', import.meta.url);
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) {
    const done = await pool.query('select 1 from schema_migrations where name = $1', [f]);
    if (done.rowCount) continue;
    const sql = await fs.readFile(new URL(f, dir), 'utf8');
    await tx(async (c) => {
      await c.query(sql);
      await c.query('insert into schema_migrations (name) values ($1)', [f]);
    });
    console.log('[db] applied migration', f);
  }
}
