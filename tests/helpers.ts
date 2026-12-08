import { randomUUID } from 'node:crypto';
import { like } from 'drizzle-orm';
import supertest from 'supertest';
import { createApp } from '../src/app.js';
import { closeDb, getDb, setDb, type Db } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { clearUserCache } from '../src/services/users.js';

/** Live mode runs against DATABASE_URL (after `npm run db:push`); default is in-memory PGlite. */
export const LIVE = process.env.TEST_LIVE_DB === 'true';
const RUN = randomUUID().slice(0, 8);

let pglite: { close: () => Promise<void> } | undefined;

export async function setupDb(): Promise<void> {
  clearUserCache();
  if (LIVE) {
    getDb();
    return;
  }
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const { migrate } = await import('drizzle-orm/pglite/migrator');
  const client = new PGlite();
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: 'drizzle' });
  setDb(db as unknown as Db);
  pglite = client;
}

export async function teardownDb(): Promise<void> {
  if (LIVE) {
    // Remove only users created by this run (everything else cascades).
    await getDb().delete(schema.users).where(like(schema.users.clerkId, `dev_test-${RUN}-%`));
    await closeDb();
  } else {
    await pglite?.close();
  }
  clearUserCache();
}

export const app = createApp();

/** A per-run unique dev user so live runs never collide with real data. */
export function userClient(name: string) {
  const id = `test-${RUN}-${name}`;
  const h = { 'x-dev-user-id': id };
  const r = supertest(app);
  return {
    id,
    get: (url: string) => r.get(url).set(h),
    post: (url: string, body?: object) => r.post(url).set(h).send(body),
    put: (url: string, body?: object) => r.put(url).set(h).send(body),
    patch: (url: string, body?: object) => r.patch(url).set(h).send(body),
    delete: (url: string) => r.delete(url).set(h),
  };
}

export { supertest };
