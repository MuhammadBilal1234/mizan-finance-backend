import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_USER_ID } from '../../src/config/env.js';
import { getDb } from '../../src/db/client.js';
import { auditEvents, ledgerInvites, users } from '../../src/db/schema.js';
import { setupDb, teardownDb, userClient } from '../helpers.js';

beforeAll(setupDb);
afterAll(teardownDb);

describe('shared ledgers, security, audit logs & idempotency', () => {
  const owner = userClient('share-owner', { email: 'bilal@example.com', fullName: 'Bilal Kazmi' });
  const partner = userClient('share-partner', { email: 'ayesha@example.com', fullName: 'Ayesha Khan' });
  const outsider = userClient('share-outsider', { email: 'stranger@example.com', fullName: 'Stranger' });
  const demo = userClient('demo', { rawId: DEMO_USER_ID, email: 'demo@example.com', fullName: 'Demo' });

  let ownerLedgerId = '';
  let partnerLedgerId = '';
  let ownerFoodCatId = '';
  let partnerFoodCatId = '';

  it('provisions distinct personal ledgers and isolates outsiders', async () => {
    const meOwner = await owner.get('/api/v1/me');
    const mePartner = await partner.get('/api/v1/me');
    expect(meOwner.status).toBe(200);
    expect(mePartner.status).toBe(200);
    ownerLedgerId = meOwner.body.personalLedgerId;
    partnerLedgerId = mePartner.body.personalLedgerId;
    expect(ownerLedgerId).not.toBe(partnerLedgerId);
    expect(meOwner.body.memberships).toHaveLength(1);
    expect(meOwner.body.memberships[0].role).toBe('owner');

    // Outsider gets 404 (not 403) so ledger existence does not leak.
    expect((await outsider.get(`/api/v1/ledgers/${ownerLedgerId}`)).status).toBe(404);
    expect((await outsider.get(`/api/v1/ledgers/${ownerLedgerId}/transactions`)).status).toBe(404);
    expect((await outsider.get(`/api/v1/ledgers/${ownerLedgerId}/activity`)).status).toBe(404);

    const ownerCats = await owner.get(`/api/v1/ledgers/${ownerLedgerId}/categories?type=expense`);
    const partnerCats = await partner.get(`/api/v1/ledgers/${partnerLedgerId}/categories?type=expense`);
    ownerFoodCatId = ownerCats.body.items[0].id;
    partnerFoodCatId = partnerCats.body.items[0].id;
  });

  it('enforces email-bound single-use invites and blocks demo account', async () => {
    // Demo user cannot create invites on its own ledger.
    const demoMe = await demo.get('/api/v1/me');
    const demoInvite = await demo.post(`/api/v1/ledgers/${demoMe.body.personalLedgerId}/invites`, {
      email: 'ayesha@example.com',
      role: 'editor',
    });
    expect(demoInvite.status).toBe(403);

    // Owner invites partner as editor.
    const created = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/invites`, {
      email: 'AYESHA@example.com',
      role: 'editor',
    });
    expect(created.status).toBe(201);
    const token: string = created.body.token;
    expect(token.length).toBeGreaterThan(20);

    // Pending invites list never exposes token or tokenHash.
    const list = await owner.get(`/api/v1/ledgers/${ownerLedgerId}/invites`);
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0].token).toBeUndefined();
    expect(list.body.items[0].tokenHash).toBeUndefined();

    // Outsider with different email cannot preview or accept.
    expect((await outsider.post('/api/v1/invites/preview', { token })).status).toBe(403);
    expect((await outsider.post('/api/v1/invites/accept', { token })).status).toBe(403);
    // Demo user cannot accept.
    expect((await demo.post('/api/v1/invites/accept', { token })).status).toBe(403);

    // Partner previews and accepts.
    const preview = await partner.post('/api/v1/invites/preview', { token });
    expect(preview.status).toBe(200);
    expect(preview.body.ledgerId).toBe(ownerLedgerId);
    expect(preview.body.role).toBe('editor');

    const accepted = await partner.post('/api/v1/invites/accept', { token });
    expect(accepted.status).toBe(200);
    expect(accepted.body.joined).toBe(true);
    expect(accepted.body.ledgerId).toBe(ownerLedgerId);

    // Token is single-use: replaying fails with 404.
    expect((await partner.post('/api/v1/invites/accept', { token })).status).toBe(404);

    // Inviting an already-joined member returns 409.
    const dup = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/invites`, {
      email: 'ayesha@example.com',
      role: 'viewer',
    });
    expect(dup.status).toBe(409);

    // Revoked invite cannot be previewed or accepted.
    const revInvite = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/invites`, {
      email: 'stranger@example.com',
      role: 'viewer',
    });
    expect(revInvite.status).toBe(201);
    expect((await owner.delete(`/api/v1/ledgers/${ownerLedgerId}/invites/${revInvite.body.invite.id}`)).status).toBe(204);
    expect((await outsider.post('/api/v1/invites/preview', { token: revInvite.body.token })).status).toBe(404);
  });

  it('shares spending, budgets, attribution, and blocks cross-ledger IDORs', async () => {
    const month = new Date().toISOString().slice(0, 7);

    // Owner sets a budget for Food.
    const bud = await owner.put(`/api/v1/ledgers/${ownerLedgerId}/budgets`, {
      categoryId: ownerFoodCatId,
      month,
      limitAmount: 500,
    });
    expect(bud.status).toBe(200);

    // Partner (editor) adds an expense in Owner's ledger.
    const txRes = await partner.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, {
      type: 'expense',
      amount: 125.5,
      title: 'Shared Groceries',
      categoryId: ownerFoodCatId,
    });
    expect(txRes.status).toBe(201);
    expect(txRes.body.createdByName).toBe('Ayesha Khan');

    // Budgets must include partner's spending!
    const budgets = await owner.get(`/api/v1/ledgers/${ownerLedgerId}/budgets?month=${month}`);
    expect(budgets.status).toBe(200);
    expect(budgets.body.items[0].spentAmount).toBe(125.5);

    // Cross-ledger IDOR: partner tries to use their OWN personal categoryId inside Owner's ledger.
    const idorTx = await partner.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, {
      type: 'expense',
      amount: 20,
      title: 'Cross-ledger probe',
      categoryId: partnerFoodCatId,
    });
    expect(idorTx.status).toBe(400);

    // Partner cannot access Owner's transaction via Partner's personal ledger.
    expect((await partner.get(`/api/v1/ledgers/${partnerLedgerId}/transactions/${txRes.body.id}`)).status).toBe(404);

    // Seed-demo is blocked on shared ledgers!
    expect((await owner.post(`/api/v1/ledgers/${ownerLedgerId}/seed-demo`)).status).toBe(403);
    expect((await owner.post('/api/v1/me/seed-demo')).status).toBe(403);
  });

  it('enforces viewer read-only restrictions and owner-only settings', async () => {
    // Editor cannot invite or change ledger settings.
    expect(
      (await partner.post(`/api/v1/ledgers/${ownerLedgerId}/invites`, { email: 'x@example.com', role: 'viewer' })).status,
    ).toBe(403);
    expect((await partner.patch(`/api/v1/ledgers/${ownerLedgerId}`, { name: 'Hacked' })).status).toBe(403);

    // Owner downgrades partner to viewer.
    const members = await owner.get(`/api/v1/ledgers/${ownerLedgerId}/members`);
    const partnerMember = members.body.items.find((m: { email: string }) => m.email === 'ayesha@example.com');
    const downgraded = await owner.patch(`/api/v1/ledgers/${ownerLedgerId}/members/${partnerMember.userId}`, {
      role: 'viewer',
    });
    expect(downgraded.status).toBe(200);
    expect(downgraded.body.role).toBe('viewer');

    // Viewer can read, but cannot write.
    expect((await partner.get(`/api/v1/ledgers/${ownerLedgerId}/transactions`)).status).toBe(200);
    expect(
      (
        await partner.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, {
          type: 'expense',
          amount: 10,
          title: 'Blocked write',
        })
      ).status,
    ).toBe(403);

    // Owner upgrades partner back to editor.
    expect(
      (await owner.patch(`/api/v1/ledgers/${ownerLedgerId}/members/${partnerMember.userId}`, { role: 'editor' })).status,
    ).toBe(200);
  });

  it('prevents double-application via Idempotency-Key on loan payments and goal contributions', async () => {
    // Loan payment idempotency
    const loan = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/loans`, {
      name: 'House Loan',
      principalAmount: 10000,
      interestRate: 6,
      termMonths: 24,
    });
    expect(loan.status).toBe(201);
    const loanId = loan.body.id;

    const p1 = await partner.post(
      `/api/v1/ledgers/${ownerLedgerId}/loans/${loanId}/payments`,
      { amount: 500, recordAsExpense: false },
      { 'Idempotency-Key': 'pay-retry-001' },
    );
    const p2 = await partner.post(
      `/api/v1/ledgers/${ownerLedgerId}/loans/${loanId}/payments`,
      { amount: 500, recordAsExpense: false },
      { 'Idempotency-Key': 'pay-retry-001' },
    );
    expect(p1.status).toBe(201);
    expect(p2.status).toBe(201);
    expect(p2.body.payment.id).toBe(p1.body.payment.id);
    expect(p2.body.loan.remainingBalance).toBe(p1.body.loan.remainingBalance);
    expect(p2.body.loan.paymentsCount).toBe(1);

    // Goal contribute idempotency
    const goal = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/goals`, {
      name: 'Vacation',
      targetAmount: 2000,
      currentAmount: 100,
    });
    expect(goal.status).toBe(201);
    const g1 = await partner.post(
      `/api/v1/ledgers/${ownerLedgerId}/goals/${goal.body.id}/contribute`,
      { amount: 250 },
      { 'Idempotency-Key': 'goal-retry-001' },
    );
    const g2 = await partner.post(
      `/api/v1/ledgers/${ownerLedgerId}/goals/${goal.body.id}/contribute`,
      { amount: 250 },
      { 'Idempotency-Key': 'goal-retry-001' },
    );
    expect(g1.status).toBe(200);
    expect(g2.status).toBe(200);
    expect(g2.body.currentAmount).toBe(350);

    // Reusing an Idempotency-Key with a different payload returns 409 Conflict.
    const gMismatch = await partner.post(
      `/api/v1/ledgers/${ownerLedgerId}/goals/${goal.body.id}/contribute`,
      { amount: 999 },
      { 'Idempotency-Key': 'goal-retry-001' },
    );
    expect(gMismatch.status).toBe(409);
  });

  it('handles expired invites, legacy route pinning, and user deletion without breaking audit history', async () => {
    // Expired invite cannot be previewed or accepted.
    const expInv = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/invites`, {
      email: 'expired@example.com',
      role: 'viewer',
    });
    expect(expInv.status).toBe(201);
    await getDb()
      .update(ledgerInvites)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(ledgerInvites.id, expInv.body.invite.id));
    const expiredUser = userClient('expired-user', { email: 'expired@example.com', fullName: 'Expired User' });
    expect((await expiredUser.post('/api/v1/invites/preview', { token: expInv.body.token })).status).toBe(404);
    expect((await expiredUser.post('/api/v1/invites/accept', { token: expInv.body.token })).status).toBe(404);

    // Partner's legacy unscoped routes stay pinned to partner's personal ledger.
    const legacyTx = await partner.post('/api/v1/transactions', {
      type: 'expense',
      amount: 42,
      title: 'Personal Only Legacy',
    });
    expect(legacyTx.status).toBe(201);
    expect((await owner.get(`/api/v1/ledgers/${ownerLedgerId}/transactions/${legacyTx.body.id}`)).status).toBe(404);

    // Invite a temporary user, let them log a transaction, then delete their user row.
    const tempUser = userClient('temp-member', { email: 'temp@example.com', fullName: 'Temp Partner' });
    await tempUser.get('/api/v1/me');
    const tempInv = await owner.post(`/api/v1/ledgers/${ownerLedgerId}/invites`, {
      email: 'temp@example.com',
      role: 'editor',
    });
    expect((await tempUser.post('/api/v1/invites/accept', { token: tempInv.body.token })).status).toBe(200);
    const tempTx = await tempUser.post(`/api/v1/ledgers/${ownerLedgerId}/transactions`, {
      type: 'expense',
      amount: 77,
      title: 'Survives Account Deletion',
    });
    expect(tempTx.status).toBe(201);

    // Deleting the user must succeed (trigger allows actor_user_id -> NULL) and preserve joint data + audit actorName.
    const [tempRow] = await getDb().select().from(users).where(eq(users.email, 'temp@example.com')).limit(1);
    await getDb().delete(users).where(eq(users.id, tempRow!.id));

    const survivingTx = await owner.get(`/api/v1/ledgers/${ownerLedgerId}/transactions/${tempTx.body.id}`);
    expect(survivingTx.status).toBe(200);
    expect(survivingTx.body.title).toBe('Survives Account Deletion');

    const feed = await owner.get(`/api/v1/ledgers/${ownerLedgerId}/activity?limit=50`);
    const tempEvent = feed.body.items.find((e: { entityId: string }) => e.entityId === tempTx.body.id);
    expect(tempEvent).toBeDefined();
    expect(tempEvent.actorName).toBe('Temp Partner');
    expect(tempEvent.actorUserId).toBeNull();
  });

  it('records append-only participant activity with cursor pagination and immediate revocation', async () => {
    const act1 = await partner.get(`/api/v1/ledgers/${ownerLedgerId}/activity?limit=3`);
    expect(act1.status).toBe(200);
    expect(act1.body.items).toHaveLength(3);
    expect(act1.body.nextCursor).toBeTruthy();

    const act2 = await partner.get(`/api/v1/ledgers/${ownerLedgerId}/activity?limit=10&before=${act1.body.nextCursor}`);
    expect(act2.status).toBe(200);
    expect(act2.body.items.length).toBeGreaterThan(0);
    expect(act2.body.items[0].id).toBeLessThan(act1.body.nextCursor);

    // Version endpoint matches latest audit event id.
    const ver = await owner.get(`/api/v1/ledgers/${ownerLedgerId}/version`);
    expect(ver.status).toBe(200);
    expect(ver.body.latestEventId).toBe(act1.body.items[0].id);

    // DB trigger enforces append-only on audit_events.
    let updateErr: unknown;
    try {
      await getDb()
        .update(auditEvents)
        .set({ summary: 'tampered' })
        .where(eq(auditEvents.id, act1.body.items[0].id));
    } catch (err) {
      updateErr = err;
    }
    expect(updateErr).toBeDefined();
    expect(String((updateErr as { cause?: Error })?.cause?.message ?? updateErr)).toMatch(/append-only/);

    // Owner cannot leave personal ledger.
    expect((await owner.delete(`/api/v1/ledgers/${ownerLedgerId}/membership`)).status).toBe(400);

    // Owner removes partner -> immediate 404 on next request!
    const members = await owner.get(`/api/v1/ledgers/${ownerLedgerId}/members`);
    const partnerMember = members.body.items.find((m: { email: string }) => m.email === 'ayesha@example.com');
    expect((await owner.delete(`/api/v1/ledgers/${ownerLedgerId}/members/${partnerMember.userId}`)).status).toBe(204);
    expect((await partner.get(`/api/v1/ledgers/${ownerLedgerId}/transactions`)).status).toBe(404);

    // Historical activity by partner remains intact with actorName.
    const afterRemove = await owner.get(`/api/v1/ledgers/${ownerLedgerId}/activity?limit=50`);
    expect(afterRemove.body.items.some((e: { action: string }) => e.action === 'member.removed')).toBe(true);
    expect(afterRemove.body.items.some((e: { actorName: string }) => e.actorName === 'Ayesha Khan')).toBe(true);
  });
});
