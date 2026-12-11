import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getDb } from '../../src/db/client.js';
import { auditEvents, idempotencyKeys } from '../../src/db/schema.js';
import { CHECK_IN_ENDPOINT } from '../../src/services/checkIns.js';
import { setupDb, app, supertest, teardownDb, userClient } from '../helpers.js';

beforeAll(setupDb);
afterAll(teardownDb);

/** UTC day `offsetDays` from today, as `YYYY-MM-DD`. */
const day = (offsetDays: number) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offsetDays))
    .toISOString()
    .slice(0, 10);
};

describe('habit check-ins (GET/PUT /me/check-ins)', () => {
  const u = userClient('checkins', { email: 'checkins@example.com', fullName: 'Check In' });
  const other = userClient('checkins-other', { email: 'checkins-other@example.com', fullName: 'Other' });
  let personalLedgerId = '';
  let userId = '';

  it('starts empty for a new user', async () => {
    const res = await u.get('/api/v1/me/check-ins');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ days: [] });
    const me = await u.get('/api/v1/me');
    personalLedgerId = me.body.personalLedgerId;
    userId = me.body.id;
  });

  it('PUT inserts days and returns the full list sorted ascending', async () => {
    const res = await u.put('/api/v1/me/check-ins', {
      days: [day(0), day(-5), day(-1)],
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ days: [day(-5), day(-1), day(0)] });
  });

  it('PUT is idempotent: repeated and overlapping days never duplicate', async () => {
    const again = await u.put('/api/v1/me/check-ins', { days: [day(-1), day(0), day(0)] });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ days: [day(-5), day(-1), day(0)] });

    const rows = await getDb()
      .select()
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.ledgerId, personalLedgerId),
          eq(idempotencyKeys.endpoint, CHECK_IN_ENDPOINT),
        ),
      );
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.actorUserId).toBe(userId);
      expect(row.requestHash).toBe('');
      expect(row.statusCode).toBe(200);
      expect(row.responseBody).toEqual({});
    }
    expect(new Set(rows.map((r) => r.key))).toEqual(new Set([day(-5), day(-1), day(0)]));
  });

  it('isolates days between users', async () => {
    expect((await other.get('/api/v1/me/check-ins')).body).toEqual({ days: [] });

    const res = await other.put('/api/v1/me/check-ins', { days: [day(-2)] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ days: [day(-2)] });

    // Each user still sees only their own days.
    expect((await u.get('/api/v1/me/check-ins')).body).toEqual({
      days: [day(-5), day(-1), day(0)],
    });
    expect((await other.get('/api/v1/me/check-ins')).body).toEqual({ days: [day(-2)] });
  });

  it('validates the request body', async () => {
    const cases: [string, unknown][] = [
      ['empty days', { days: [] }],
      ['missing days', {}],
      ['days not an array', { days: '2026-01-01' }],
      ['malformed day', { days: [day(0), '2026-1-1'] }],
      ['not a day', { days: ['nope'] }],
      ['impossible calendar day', { days: ['2026-02-30'] }],
      ['too many days', { days: Array.from({ length: 401 }, () => day(0)) }],
    ];
    for (const [name, body] of cases) {
      const res = await u.put('/api/v1/me/check-ins', body as Record<string, unknown>);
      expect(res.status, name).toBe(400);
      expect(res.body.error.message, name).toBeTruthy();
    }
  });

  it('accepts up to tomorrow UTC and old days, rejects anything later', async () => {
    const future = await u.put('/api/v1/me/check-ins', { days: [day(2)] });
    expect(future.status).toBe(400);

    const ok = await u.put('/api/v1/me/check-ins', { days: [day(1), day(-800)] });
    expect(ok.status).toBe(200);
    expect(ok.body.days).toContain(day(1));
    expect(ok.body.days).toContain(day(-800));
  });

  it('never appears in the ledger activity feed', async () => {
    const events = await getDb()
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.ledgerId, personalLedgerId));
    expect(events).toHaveLength(0);
  });

  it('ignores x-ledger headers and shared-ledger membership: days stay personal', async () => {
    // u invites other to a shared ledger; other accepts.
    const invite = await u.post(`/api/v1/ledgers/${personalLedgerId}/invites`, {
      email: 'checkins-other@example.com',
      role: 'editor',
    });
    expect(invite.status).toBe(201);
    const accepted = await other.post('/api/v1/invites/accept', { token: invite.body.token });
    expect(accepted.status).toBe(200);

    // other is now a member of u's shared ledger and sends x-ledger + a
    // ledgerId query param pointing at it; the check-in must still land in
    // other's personal ledger.
    const otherLedgerId = (await other.get('/api/v1/me')).body.personalLedgerId;
    const res = await supertest(app)
      .put(`/api/v1/me/check-ins?ledgerId=${personalLedgerId}`)
      .set({
        'x-dev-user-id': other.id,
        'x-dev-user-email': 'checkins-other@example.com',
        'x-ledger': personalLedgerId,
      })
      .send({ days: [day(-3)] });
    expect(res.status).toBe(200);
    // other's day(-2) from the isolation test is still there; day(-3) joins it.
    expect(res.body).toEqual({ days: [day(-3), day(-2)] });

    const rows = await getDb()
      .select({ ledgerId: idempotencyKeys.ledgerId, key: idempotencyKeys.key })
      .from(idempotencyKeys)
      .where(eq(idempotencyKeys.endpoint, CHECK_IN_ENDPOINT));
    const ledgerOf = new Map(rows.map((r) => [r.key, r.ledgerId]));
    expect(ledgerOf.get(day(-3))).toBe(otherLedgerId);
    expect(ledgerOf.get(day(-3))).not.toBe(personalLedgerId);
    // And GET (with the header too) still returns only other's days.
    const list = await supertest(app)
      .get('/api/v1/me/check-ins')
      .set({
        'x-dev-user-id': other.id,
        'x-dev-user-email': 'checkins-other@example.com',
        'x-ledger': personalLedgerId,
      });
    expect(list.body).toEqual({ days: [day(-3), day(-2)] });
  });
});
