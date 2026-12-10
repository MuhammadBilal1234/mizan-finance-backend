import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getDb } from '../../src/db/client.js';
import { auditEvents, transactions } from '../../src/db/schema.js';
import { setupDb, teardownDb, userClient } from '../helpers.js';

beforeAll(setupDb);
afterAll(teardownDb);

describe('offline-first transaction sync (idempotent POST, LWW PATCH, ledger 404 code)', () => {
  const owner = userClient('sync-owner', { email: 'owner@sync.test', fullName: 'Owner Sync' });
  const partner = userClient('sync-partner', { email: 'partner@sync.test', fullName: 'Partner Sync' });
  const outsider = userClient('sync-outsider', { email: 'outsider@sync.test', fullName: 'Outsider Sync' });

  let ownerLedgerId = '';
  let partnerLedgerId = '';

  beforeAll(async () => {
    const meOwner = await owner.get('/api/v1/me');
    const mePartner = await partner.get('/api/v1/me');
    const meOutsider = await outsider.get('/api/v1/me');
    expect(meOwner.status).toBe(200);
    expect(mePartner.status).toBe(200);
    expect(meOutsider.status).toBe(200);
    ownerLedgerId = meOwner.body.personalLedgerId;
    partnerLedgerId = mePartner.body.personalLedgerId;

    // Invite partner as editor on owner's ledger so we can test same-ledger other-creator conflicts.
    const invite = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/invites`, {
      email: 'partner@sync.test',
      role: 'editor',
    });
    expect(invite.status).toBe(201);
    const accept = await partner.post('/api/v1/invites/accept', { token: invite.body.token });
    expect(accept.status).toBe(200);
  });

  async function countRows(id: string) {
    return (await getDb().select().from(transactions).where(eq(transactions.id, id))).length;
  }

  async function getAudits(id: string) {
    return getDb().select().from(auditEvents).where(eq(auditEvents.entityId, id));
  }

  it('POST with client UUIDv4 creates row with that exact id and returns 201 + updatedAt', async () => {
    const clientId = randomUUID();
    const stamp = new Date(Date.now() - 10_000).toISOString();
    const res = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, {
      id: clientId,
      type: 'expense',
      amount: 19.99,
      title: 'Offline Coffee',
      updatedAt: stamp,
    });
    expect(res.status).toBe(201);
    expect(res.body.id).toBe(clientId);
    expect(res.body.title).toBe('Offline Coffee');
    expect(res.body.updatedAt).toBe(stamp);
    expect(await countRows(clientId)).toBe(1);
    expect(await getAudits(clientId)).toHaveLength(1);
  });

  it('same POST sent twice sequentially returns 201 then 200 with 1 DB row and 1 audit event', async () => {
    const clientId = randomUUID();
    const stamp = new Date(Date.now() - 20_000).toISOString();
    const payload = {
      id: clientId,
      type: 'expense',
      amount: 45,
      title: 'Groceries',
      updatedAt: stamp,
    };

    const first = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, payload);
    expect(first.status).toBe(201);
    expect(first.body.id).toBe(clientId);

    const second = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, payload);
    expect(second.status).toBe(200);
    expect(second.body.id).toBe(clientId);
    expect(second.body.title).toBe('Groceries');

    expect(await countRows(clientId)).toBe(1);
    expect(await getAudits(clientId)).toHaveLength(1);
  });

  it('same POST sent twice in parallel produces 1 DB row, 1 audit event, and no 500', async () => {
    const clientId = randomUUID();
    const stamp = new Date(Date.now() - 15_000).toISOString();
    const payload = {
      id: clientId,
      type: 'expense',
      amount: 12.5,
      title: 'Parallel Lunch',
      updatedAt: stamp,
    };

    const [a, b] = await Promise.all([
      owner.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, payload),
      owner.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, payload),
    ]);

    const statuses = [a.status, b.status].sort((x, y) => x - y);
    expect(statuses).toEqual([200, 201]);
    expect(a.body.id).toBe(clientId);
    expect(b.body.id).toBe(clientId);

    expect(await countRows(clientId)).toBe(1);
    expect(await getAudits(clientId)).toHaveLength(1);
  });

  it('replay POST with newer updatedAt updates row and records audit; older/equal is a no-op', async () => {
    const clientId = randomUUID();
    const t1 = new Date(Date.now() - 60_000).toISOString();
    const t2 = new Date(Date.now() - 30_000).toISOString();
    const t0 = new Date(Date.now() - 90_000).toISOString();

    const created = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, {
      id: clientId,
      type: 'expense',
      amount: 10,
      title: 'Initial Title',
      updatedAt: t1,
    });
    expect(created.status).toBe(201);

    // Newer replay -> 200, updates row & records update audit
    const newer = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, {
      id: clientId,
      type: 'expense',
      amount: 25,
      title: 'Edited Offline',
      updatedAt: t2,
    });
    expect(newer.status).toBe(200);
    expect(newer.body.title).toBe('Edited Offline');
    expect(newer.body.amount).toBe(25);
    expect(newer.body.updatedAt).toBe(t2);
    expect(await getAudits(clientId)).toHaveLength(2);

    // Equal updatedAt replay -> 200, no write, no extra audit
    const equal = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, {
      id: clientId,
      type: 'expense',
      amount: 999,
      title: 'Should Not Overwrite Equal',
      updatedAt: t2,
    });
    expect(equal.status).toBe(200);
    expect(equal.body.title).toBe('Edited Offline');
    expect(equal.body.amount).toBe(25);
    expect(await getAudits(clientId)).toHaveLength(2);

    // Older updatedAt replay -> 200, no write, no extra audit
    const older = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, {
      id: clientId,
      type: 'expense',
      amount: 888,
      title: 'Should Not Overwrite Older',
      updatedAt: t0,
    });
    expect(older.status).toBe(200);
    expect(older.body.title).toBe('Edited Offline');
    expect(older.body.amount).toBe(25);
    expect(await getAudits(clientId)).toHaveLength(2);
  });

  it('cross-ledger POST with another ledger transaction id returns 409 ID_CONFLICT and leaves original untouched', async () => {
    const clientId = randomUUID();
    const created = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, {
      id: clientId,
      type: 'expense',
      amount: 75,
      title: 'Owner Secret Expense',
    });
    expect(created.status).toBe(201);

    // Partner tries to POST the same UUID into partner's own ledger
    const conflict = await partner.post(`/api/v1/ledgers/${partnerLedgerId}/transactions`, {
      id: clientId,
      type: 'expense',
      amount: 1,
      title: 'Hijack Attempt',
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.details).toEqual({ code: 'ID_CONFLICT' });

    // Original row is untouched
    const fetched = await owner.get(`/api/v1/ledgers/${ownerLedgerId}/transactions/${clientId}`);
    expect(fetched.status).toBe(200);
    expect(fetched.body.title).toBe('Owner Secret Expense');
    expect(fetched.body.amount).toBe(75);
  });

  it('same shared ledger POST with another creator transaction id returns 409 ID_CONFLICT and leaves original untouched', async () => {
    const clientId = randomUUID();
    const created = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, {
      id: clientId,
      type: 'expense',
      amount: 60,
      title: 'Owner Created In Shared',
      updatedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    expect(created.status).toBe(201);

    // Partner (editor on same ledger) tries to POST with owner's transaction id and newer timestamp
    const conflict = await partner.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, {
      id: clientId,
      type: 'expense',
      amount: 999,
      title: 'Partner Collision',
      updatedAt: new Date(Date.now() - 1_000).toISOString(),
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.details).toEqual({ code: 'ID_CONFLICT' });

    // Original row is untouched
    const fetched = await owner.get(`/api/v1/ledgers/${ownerLedgerId}/transactions/${clientId}`);
    expect(fetched.status).toBe(200);
    expect(fetched.body.title).toBe('Owner Created In Shared');
    expect(fetched.body.amount).toBe(60);
  });

  it('PATCH with stale updatedAt returns 200 winning server row with no write and no audit', async () => {
    const clientId = randomUUID();
    const tServer = new Date(Date.now() - 10_000).toISOString();
    const tStale = new Date(Date.now() - 60_000).toISOString();

    const created = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, {
      id: clientId,
      type: 'expense',
      amount: 100,
      title: 'Server Winner',
      updatedAt: tServer,
    });
    expect(created.status).toBe(201);
    expect(await getAudits(clientId)).toHaveLength(1);

    const stalePatch = await owner.patch(`/api/v1/ledgers/${ownerLedgerId}/transactions/${clientId}`, {
      title: 'Stale Loser',
      amount: 5,
      updatedAt: tStale,
    });
    expect(stalePatch.status).toBe(200);
    expect(stalePatch.body.title).toBe('Server Winner');
    expect(stalePatch.body.amount).toBe(100);
    expect(stalePatch.body.updatedAt).toBe(tServer);
    expect(await getAudits(clientId)).toHaveLength(1);
  });

  it('PATCH with updatedAt >= server updatedAt applies update and rejects updatedAt-only PATCH', async () => {
    const clientId = randomUUID();
    const t1 = new Date(Date.now() - 30_000).toISOString();
    const t2 = new Date(Date.now() - 10_000).toISOString();

    const created = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, {
      id: clientId,
      type: 'expense',
      amount: 50,
      title: 'Before Patch',
      updatedAt: t1,
    });
    expect(created.status).toBe(201);

    // Reject PATCH with only updatedAt
    const emptyPatch = await owner.patch(`/api/v1/ledgers/${ownerLedgerId}/transactions/${clientId}`, {
      updatedAt: t2,
    });
    expect(emptyPatch.status).toBe(400);

    // Equal updatedAt applies update
    const eqPatch = await owner.patch(`/api/v1/ledgers/${ownerLedgerId}/transactions/${clientId}`, {
      title: 'Equal Stamp Patch',
      updatedAt: t1,
    });
    expect(eqPatch.status).toBe(200);
    expect(eqPatch.body.title).toBe('Equal Stamp Patch');
    expect(eqPatch.body.updatedAt).toBe(t1);

    // Newer updatedAt applies update
    const newerPatch = await owner.patch(`/api/v1/ledgers/${ownerLedgerId}/transactions/${clientId}`, {
      title: 'Newer Stamp Patch',
      amount: 55,
      updatedAt: t2,
    });
    expect(newerPatch.status).toBe(200);
    expect(newerPatch.body.title).toBe('Newer Stamp Patch');
    expect(newerPatch.body.amount).toBe(55);
    expect(newerPatch.body.updatedAt).toBe(t2);
  });

  it('clamps future updatedAt (+1 year) to server now on both POST and PATCH', async () => {
    const clientId = randomUUID();
    const future = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();

    const beforePost = Date.now();
    const created = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, {
      id: clientId,
      type: 'expense',
      amount: 30,
      title: 'Future Post',
      updatedAt: future,
    });
    const afterPost = Date.now();
    expect(created.status).toBe(201);
    const postStamp = new Date(created.body.updatedAt).getTime();
    expect(postStamp).toBeGreaterThanOrEqual(beforePost - 5000);
    expect(postStamp).toBeLessThanOrEqual(afterPost + 5000);

    const beforePatch = Date.now();
    const patched = await owner.patch(`/api/v1/ledgers/${ownerLedgerId}/transactions/${clientId}`, {
      title: 'Future Patch',
      updatedAt: future,
    });
    const afterPatch = Date.now();
    expect(patched.status).toBe(200);
    expect(patched.body.title).toBe('Future Patch');
    const patchStamp = new Date(patched.body.updatedAt).getTime();
    expect(patchStamp).toBeGreaterThanOrEqual(beforePatch - 5000);
    expect(patchStamp).toBeLessThanOrEqual(afterPatch + 5000);
  });

  it('maintains backward compatibility for POST without id/updatedAt and PATCH without updatedAt', async () => {
    const created = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, {
      type: 'income',
      amount: 200,
      title: 'Legacy Post',
    });
    expect(created.status).toBe(201);
    expect(created.body.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(created.body.updatedAt).toBeTruthy();

    const patched = await owner.patch(`/api/v1/ledgers/${ownerLedgerId}/transactions/${created.body.id}`, {
      title: 'Legacy Patch',
    });
    expect(patched.status).toBe(200);
    expect(patched.body.title).toBe('Legacy Patch');
    expect(patched.body.updatedAt).toBeTruthy();
  });

  it('returns 404 with details.code === LEDGER_NOT_FOUND for missing or inaccessible ledgers', async () => {
    // Non-existent ledger UUID
    const missing = await owner.get(`/api/v1/ledgers/${randomUUID()}/transactions`);
    expect(missing.status).toBe(404);
    expect(missing.body.error.details).toEqual({ code: 'LEDGER_NOT_FOUND' });

    // Inaccessible / outsider ledger
    const forbidden = await outsider.get(`/api/v1/ledgers/${ownerLedgerId}/transactions`);
    expect(forbidden.status).toBe(404);
    expect(forbidden.body.error.details).toEqual({ code: 'LEDGER_NOT_FOUND' });
  });

  it('returns 404 with details.code === TRANSACTION_NOT_FOUND when PATCHing a missing transaction', async () => {
    const res = await owner.patch(`/api/v1/transactions/${randomUUID()}`, {
      title: 'Missing Transaction',
    });
    expect(res.status).toBe(404);
    expect(res.body.error.details.code).toBe('TRANSACTION_NOT_FOUND');
  });
});
