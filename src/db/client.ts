import { drizzle } from 'drizzle-orm/node-postgres';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { env } from '../config/env.js';
import * as schema from './schema.js';

/** Driver-agnostic Drizzle handle (node-postgres in prod, PGlite in tests). */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

let instance: Db | undefined;
let pool: pg.Pool | undefined;

function sslFor(url: string): pg.PoolConfig['ssl'] {
  const wantsSsl = env.DATABASE_SSL ?? /sslmode=(require|verify-full|verify-ca)|neon\.tech|supabase\.co/.test(url);
  return wantsSsl ? { rejectUnauthorized: true } : undefined;
}

export function getDb(): Db {
  if (instance) return instance;
  const url = env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not configured');
  // Strip sslmode from the URL so our explicit `ssl` option is authoritative.
  const connectionString = url.replace(/([?&])sslmode=[^&]*&?/, '$1').replace(/[?&]$/, '');
  pool = new pg.Pool({ connectionString, ssl: sslFor(url), max: 10, idleTimeoutMillis: 30_000 });
  instance = drizzle(pool, { schema }) as unknown as Db;
  return instance;
}

/** Inject a database (used by tests with PGlite). */
export function setDb(db: Db): void {
  instance = db;
}

export async function closeDb(): Promise<void> {
  await pool?.end();
  pool = undefined;
  instance = undefined;
}

export { schema };
