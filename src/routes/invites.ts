import { and, eq, gt, isNull } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { ledgerInvites, ledgerMembers, ledgers, users } from '../db/schema.js';
import { HttpError, parse } from '../lib/http.js';
import { getVerifiedEmails, uid } from '../middleware/auth.js';
import { recordAudit } from '../services/audit.js';
import { hashInviteToken } from './ledgers.js';

const TokenSchema = z.object({
  token: z.string().trim().min(16).max(256),
});

export const invitesRouter = Router();

/**
 * Preview an invite using POST body (never query/path) so tokens stay out of access logs.
 */
invitesRouter.post('/preview', async (req, res) => {
  if (req.auth!.isDemo) throw new HttpError(403, 'Demo account cannot join shared ledgers');
  const { token } = parse(TokenSchema, req.body);
  const tokenHash = hashInviteToken(token);
  const now = new Date();

  const [row] = await getDb()
    .select({
      id: ledgerInvites.id,
      ledgerId: ledgerInvites.ledgerId,
      email: ledgerInvites.email,
      role: ledgerInvites.role,
      expiresAt: ledgerInvites.expiresAt,
      ledgerName: ledgers.name,
      currency: ledgers.currency,
      inviterFullName: users.fullName,
      inviterEmail: users.email,
    })
    .from(ledgerInvites)
    .innerJoin(ledgers, eq(ledgers.id, ledgerInvites.ledgerId))
    .leftJoin(users, eq(users.id, ledgerInvites.createdBy))
    .where(
      and(
        eq(ledgerInvites.tokenHash, tokenHash),
        isNull(ledgerInvites.acceptedAt),
        isNull(ledgerInvites.revokedAt),
        gt(ledgerInvites.expiresAt, now),
      ),
    )
    .limit(1);

  if (!row) throw new HttpError(404, 'Invite is invalid, expired, or already used');

  const verifiedEmails = await getVerifiedEmails(req);
  if (!verifiedEmails.includes(row.email.toLowerCase())) {
    throw new HttpError(403, 'This invite was sent to a different verified email address');
  }

  res.json({
    ledgerId: row.ledgerId,
    ledgerName: row.ledgerName,
    currency: row.currency,
    inviterName: row.inviterFullName?.trim() || row.inviterEmail?.split('@')[0] || 'Ledger owner',
    role: row.role,
    email: row.email,
    expiresAt: row.expiresAt,
  });
});

/**
 * Atomically consumes a single-use, email-bound invite and grants membership.
 */
invitesRouter.post('/accept', async (req, res) => {
  if (req.auth!.isDemo) throw new HttpError(403, 'Demo account cannot join shared ledgers');
  const { token } = parse(TokenSchema, req.body);
  const tokenHash = hashInviteToken(token);
  const userId = uid(req);
  const verifiedEmails = await getVerifiedEmails(req);
  if (verifiedEmails.length === 0) {
    throw new HttpError(403, 'A verified email address is required to accept an invite');
  }

  const now = new Date();
  const result = await getDb().transaction(async (tx) => {
    const [pending] = await tx
      .select({
        id: ledgerInvites.id,
        ledgerId: ledgerInvites.ledgerId,
        email: ledgerInvites.email,
        role: ledgerInvites.role,
        createdBy: ledgerInvites.createdBy,
        ledgerName: ledgers.name,
      })
      .from(ledgerInvites)
      .innerJoin(ledgers, eq(ledgers.id, ledgerInvites.ledgerId))
      .where(
        and(
          eq(ledgerInvites.tokenHash, tokenHash),
          isNull(ledgerInvites.acceptedAt),
          isNull(ledgerInvites.revokedAt),
          gt(ledgerInvites.expiresAt, now),
        ),
      )
      .for('update', { of: ledgerInvites });

    if (!pending) throw new HttpError(404, 'Invite is invalid, expired, or already used');
    if (!verifiedEmails.includes(pending.email.toLowerCase())) {
      throw new HttpError(403, 'This invite was sent to a different verified email address');
    }

    const [alreadyMember] = await tx
      .select({ role: ledgerMembers.role })
      .from(ledgerMembers)
      .where(and(eq(ledgerMembers.ledgerId, pending.ledgerId), eq(ledgerMembers.userId, userId)))
      .limit(1);
    if (alreadyMember) {
      throw new HttpError(409, 'You are already a member of this ledger');
    }

    const [consumed] = await tx
      .update(ledgerInvites)
      .set({ acceptedAt: now, acceptedBy: userId })
      .where(
        and(
          eq(ledgerInvites.id, pending.id),
          isNull(ledgerInvites.acceptedAt),
          isNull(ledgerInvites.revokedAt),
        ),
      )
      .returning();
    if (!consumed) throw new HttpError(404, 'Invite is invalid, expired, or already used');

    const inserted = await tx
      .insert(ledgerMembers)
      .values({
        ledgerId: pending.ledgerId,
        userId,
        role: pending.role,
        invitedBy: pending.createdBy,
      })
      .onConflictDoNothing()
      .returning();

    if (inserted[0]) {
      await recordAudit(tx, {
        ledgerId: pending.ledgerId,
        actorUserId: userId,
        action: 'member.joined',
        entityType: 'member',
        entityId: userId,
        summary: `Joined the ledger as ${pending.role}`,
        changes: { role: pending.role },
      });
    }

    return {
      joined: true,
      ledgerId: pending.ledgerId,
      ledgerName: pending.ledgerName,
      role: pending.role,
    };
  });

  res.status(200).json(result);
});
