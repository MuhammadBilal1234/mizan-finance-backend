import { randomUUID } from 'node:crypto';
import { and, count, eq, gte, sql } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import { idempotencyKeys } from '../db/schema.js';
import { HttpError } from '../lib/http.js';

/**
 * Scans are counted with `idempotency_keys` rows (endpoint `expense-scan`, key =
 * random uuid) under the user's personal ledger, so no migration is needed.
 * Nothing about the photo or its result is stored: requestHash is '' and
 * responseBody is {}.
 */
export const SCAN_ENDPOINT = 'expense-scan';
export const USER_DAILY_LIMIT = 10;
export const APP_DAILY_LIMIT = 1500;

export interface ScanQuota {
  limit: number;
  remaining: number;
  resetsAt: string;
}

/** Both the app-wide free AI allowance and this quota reset at 00:00 UTC. */
function utcDay(now = new Date()): { start: Date; next: Date } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return { start, next: new Date(start.getTime() + 86_400_000) };
}

export const quotaOf = (used: number, now = new Date()): ScanQuota => ({
  limit: USER_DAILY_LIMIT,
  remaining: Math.max(0, USER_DAILY_LIMIT - used),
  resetsAt: utcDay(now).next.toISOString(),
});

const sinceToday = (start: Date) =>
  and(eq(idempotencyKeys.endpoint, SCAN_ENDPOINT), gte(idempotencyKeys.createdAt, start));

async function usedToday(userId: string, ledgerId: string, start: Date): Promise<number> {
  const [row] = await getDb()
    .select({ n: count() })
    .from(idempotencyKeys)
    .where(
      and(
        sinceToday(start),
        eq(idempotencyKeys.ledgerId, ledgerId),
        eq(idempotencyKeys.actorUserId, userId),
      ),
    );
  return row?.n ?? 0;
}

export async function currentQuota(userId: string, ledgerId: string): Promise<ScanQuota> {
  const now = new Date();
  return quotaOf(await usedToday(userId, ledgerId, utcDay(now).start), now);
}

export interface Reservation {
  key: string;
  quota: ScanQuota;
}

/**
 * Takes one scan from the user's quota. The advisory lock serializes concurrent
 * requests so the count-then-insert can never exceed the caps; the transaction
 * ends before the slow AI call.
 */
export async function reserveScan(userId: string, ledgerId: string): Promise<Reservation> {
  const now = new Date();
  const { start } = utcDay(now);
  const key = randomUUID();
  const used = await getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('expense-scan'))`);
    const [mine] = await tx
      .select({ n: count() })
      .from(idempotencyKeys)
      .where(
        and(sinceToday(start), eq(idempotencyKeys.ledgerId, ledgerId), eq(idempotencyKeys.actorUserId, userId)),
      );
    const usedByUser = mine?.n ?? 0;
    if (usedByUser >= USER_DAILY_LIMIT) {
      throw new HttpError(429, "You've used today's scans", {
        code: 'SCAN_LIMIT_REACHED',
        quota: quotaOf(usedByUser, now),
      });
    }
    const [all] = await tx.select({ n: count() }).from(idempotencyKeys).where(sinceToday(start));
    if ((all?.n ?? 0) >= APP_DAILY_LIMIT) {
      throw new HttpError(429, 'Scanning is busy right now', { code: 'SCAN_BUSY' });
    }
    await tx.insert(idempotencyKeys).values({
      ledgerId,
      actorUserId: userId,
      endpoint: SCAN_ENDPOINT,
      key,
      requestHash: '',
      statusCode: 200,
      responseBody: {},
    });
    return usedByUser + 1;
  });
  return { key, quota: quotaOf(used, now) };
}

/** Gives the scan back after an upstream failure. Never throws. */
export async function refundScan(userId: string, ledgerId: string, key: string): Promise<void> {
  try {
    await getDb()
      .delete(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.ledgerId, ledgerId),
          eq(idempotencyKeys.actorUserId, userId),
          eq(idempotencyKeys.endpoint, SCAN_ENDPOINT),
          eq(idempotencyKeys.key, key),
        ),
      );
  } catch {
    console.error('Could not refund an expense scan');
  }
}
