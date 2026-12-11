import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { idempotencyKeys } from '../db/schema.js';
import { HttpError } from '../lib/http.js';

/**
 * Habit check-in days are stored as `idempotency_keys` rows (endpoint
 * `habit.check-in`, key = `YYYY-MM-DD`) under the user's PERSONAL ledger, so no
 * migration is needed: the table's primary key (ledgerId, actorUserId,
 * endpoint, key) already guarantees exactly one row per user per day and
 * per-user isolation. `requestHash` is '' (the request carries no payload
 * worth hashing) and `responseBody` is {} because the day list is recomputed
 * by GET instead of replayed. No `audit_events` row is ever written, so
 * check-ins stay invisible in every ledger activity feed, and the rows ignore
 * any active/shared ledger: they always belong to the caller's personal
 * ledger.
 */
export const CHECK_IN_ENDPOINT = 'habit.check-in';

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Body of `PUT /me/check-ins`: 1–400 valid calendar days. */
export const CheckInDaysSchema = z.object({
  days: z
    .array(z.string().regex(DAY_PATTERN, 'Expected YYYY-MM-DD'))
    .min(1, 'At least one day is required')
    .max(400, 'At most 400 days per request'),
});

/** Strict calendar validation: `2026-02-30` is not a real day. */
export function isValidCheckInDay(day: string): boolean {
  if (!DAY_PATTERN.test(day)) return false;
  const [y, m, d] = day.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
}

function assertValidDays(days: string[]): void {
  for (const day of days) {
    if (!isValidCheckInDay(day)) {
      throw new HttpError(400, `Invalid check-in day: ${day}`);
    }
  }
  // Clock/timezone tolerance: allow up to 1 day ahead of the UTC date, so a
  // phone slightly ahead of server time (or just past local midnight) can
  // still check in. Old days are accepted for late offline uploads.
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  for (const day of days) {
    if (day > tomorrow) {
      throw new HttpError(400, `Check-in day is too far in the future: ${day}`);
    }
  }
}

/** All check-in days of one user, ascending (ISO days sort lexicographically). */
export async function listCheckInDays(
  userId: string,
  personalLedgerId: string,
): Promise<string[]> {
  const rows = await getDb()
    .select({ day: idempotencyKeys.key })
    .from(idempotencyKeys)
    .where(
      and(
        eq(idempotencyKeys.ledgerId, personalLedgerId),
        eq(idempotencyKeys.actorUserId, userId),
        eq(idempotencyKeys.endpoint, CHECK_IN_ENDPOINT),
      ),
    )
    .orderBy(asc(idempotencyKeys.key));
  return rows.map((r) => r.day);
}

/** Inserts the days idempotently and returns the full list like [listCheckInDays]. */
export async function recordCheckInDays(
  userId: string,
  personalLedgerId: string,
  days: string[],
): Promise<string[]> {
  const unique = [...new Set(days)];
  assertValidDays(unique);

  await getDb()
    .insert(idempotencyKeys)
    .values(
      unique.map((day) => ({
        ledgerId: personalLedgerId,
        actorUserId: userId,
        endpoint: CHECK_IN_ENDPOINT,
        key: day,
        requestHash: '',
        statusCode: 200,
        responseBody: {},
      })),
    )
    .onConflictDoNothing();

  return listCheckInDays(userId, personalLedgerId);
}
