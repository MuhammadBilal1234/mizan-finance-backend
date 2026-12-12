import { createHash, randomBytes } from 'node:crypto';
import { and, asc, count, desc, eq, gt, isNull, lt, max, sql } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { auditEvents, INVITABLE_ROLES, ledgerInvites, ledgerMembers, ledgers, users } from '../db/schema.js';
import { HttpError, notFound, parse } from '../lib/http.js';
import { round2 } from '../lib/money.js';
import { lid, lrole, requireLedger, requireRole, uid } from '../middleware/auth.js';
import { diffFields, recordAudit } from '../services/audit.js';
import { accountsRouter } from './accounts.js';
import { analyticsRouter } from './analytics.js';
import { assetsRouter } from './assets.js';
import { billsRouter } from './bills.js';
import { budgetsRouter } from './budgets.js';
import { categoriesRouter } from './categories.js';
import { goalsRouter } from './goals.js';
import { importsRouter } from './imports.js';
import { loansRouter } from './loans.js';
import { loadUserMemberships } from './me.js';
import { monthPlansRouter } from './monthPlans.js';
import { netWorthRouter } from './netWorth.js';
import { transactionsRouter } from './transactions.js';
import { transfersRouter } from './transfers.js';

const UpdateLedgerSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    currency: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{3}$/, 'Expected ISO-4217 code')
      .transform((s) => s.toUpperCase()),
    monthlyIncomeGoal: z.coerce.number().nonnegative().max(999_999_999_999).transform(round2).nullable(),
  })
  .partial()
  .refine((o) => Object.keys(o).length > 0, 'No fields to update');

const CreateInviteSchema = z.object({
  email: z.string().trim().email().max(254).transform((s) => s.toLowerCase()),
  role: z.enum(INVITABLE_ROLES).default('editor'),
  expiresInHours: z.coerce.number().int().min(1).max(168).default(48),
});

const UpdateMemberRoleSchema = z.object({
  role: z.enum(INVITABLE_ROLES),
});

const MemberIdParam = z.object({ memberUserId: z.string().uuid() });
const InviteIdParam = z.object({ inviteId: z.string().uuid() });

const ActivityQuery = z.object({
  before: z.coerce.number().int().positive().optional(),
  entityType: z.string().trim().min(1).max(40).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(40),
});

const MAX_PENDING_INVITES = 10;

export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export const ledgersRouter = Router();

ledgersRouter.get('/', async (req, res) => {
  res.json({ items: await loadUserMemberships(uid(req)) });
});

const scoped = Router({ mergeParams: true });
scoped.use(requireLedger);

scoped.get('/', async (req, res) => {
  const ledgerId = lid(req);
  const db = getDb();
  const [[ledger], [membersRow]] = await Promise.all([
    db.select().from(ledgers).where(eq(ledgers.id, ledgerId)).limit(1),
    db.select({ n: count() }).from(ledgerMembers).where(eq(ledgerMembers.ledgerId, ledgerId)),
  ]);
  if (!ledger) throw notFound('Ledger');
  res.json({
    id: ledger.id,
    name: ledger.name,
    currency: ledger.currency,
    monthlyIncomeGoal: ledger.monthlyIncomeGoal,
    role: lrole(req),
    isPersonal: ledger.ownerUserId === uid(req),
    memberCount: membersRow?.n ?? 1,
    createdAt: ledger.createdAt,
  });
});

scoped.patch('/', requireRole('owner'), async (req, res) => {
  const body = parse(UpdateLedgerSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  const updated = await getDb().transaction(async (tx) => {
    const [before] = await tx.select().from(ledgers).where(eq(ledgers.id, ledgerId)).for('update');
    if (!before) throw notFound('Ledger');
    const [after] = await tx
      .update(ledgers)
      .set({ ...body, updatedAt: new Date() })
      .where(eq(ledgers.id, ledgerId))
      .returning();
    const changes = diffFields(before, after!, ['name', 'currency', 'monthlyIncomeGoal']);
    if (changes) {
      await recordAudit(tx, {
        ledgerId,
        actorUserId: userId,
        action: 'ledger.updated',
        entityType: 'ledger',
        entityId: ledgerId,
        summary: `Updated ledger settings`,
        changes,
      });
    }
    return after!;
  });
  res.json({
    id: updated.id,
    name: updated.name,
    currency: updated.currency,
    monthlyIncomeGoal: updated.monthlyIncomeGoal,
    role: lrole(req),
    isPersonal: updated.ownerUserId === userId,
    createdAt: updated.createdAt,
  });
});

scoped.get('/version', async (req, res) => {
  const [row] = await getDb()
    .select({ latestEventId: max(auditEvents.id) })
    .from(auditEvents)
    .where(eq(auditEvents.ledgerId, lid(req)));
  res.json({ latestEventId: row?.latestEventId ?? 0 });
});

// ---------- Members ----------
scoped.get('/members', async (req, res) => {
  const ledgerId = lid(req);
  const currentUserId = uid(req);
  const rows = await getDb()
    .select({
      userId: ledgerMembers.userId,
      role: ledgerMembers.role,
      joinedAt: ledgerMembers.joinedAt,
      fullName: users.fullName,
      email: users.email,
    })
    .from(ledgerMembers)
    .innerJoin(users, eq(users.id, ledgerMembers.userId))
    .where(eq(ledgerMembers.ledgerId, ledgerId))
    .orderBy(asc(ledgerMembers.joinedAt));

  res.json({
    items: rows.map((r) => ({
      userId: r.userId,
      fullName: r.fullName,
      displayName: r.fullName?.trim() || r.email?.split('@')[0] || 'Member',
      email: r.email,
      role: r.role,
      joinedAt: r.joinedAt,
      isCurrentUser: r.userId === currentUserId,
    })),
  });
});

scoped.patch('/members/:memberUserId', requireRole('owner'), async (req, res) => {
  const { memberUserId } = parse(MemberIdParam, req.params);
  const { role } = parse(UpdateMemberRoleSchema, req.body);
  const ledgerId = lid(req);
  const actorUserId = uid(req);

  if (memberUserId === actorUserId) {
    throw new HttpError(400, 'Cannot change your own owner role');
  }

  const result = await getDb().transaction(async (tx) => {
    const [existing] = await tx
      .select({
        userId: ledgerMembers.userId,
        role: ledgerMembers.role,
        fullName: users.fullName,
        email: users.email,
      })
      .from(ledgerMembers)
      .innerJoin(users, eq(users.id, ledgerMembers.userId))
      .where(and(eq(ledgerMembers.ledgerId, ledgerId), eq(ledgerMembers.userId, memberUserId)))
      .for('update', { of: ledgerMembers })
      .limit(1);
    if (!existing) throw notFound('Member');
    if (existing.role === 'owner') throw new HttpError(400, 'Cannot change the owner role');

    await tx
      .update(ledgerMembers)
      .set({ role })
      .where(and(eq(ledgerMembers.ledgerId, ledgerId), eq(ledgerMembers.userId, memberUserId)));

    const targetName = existing.fullName?.trim() || existing.email?.split('@')[0] || 'Member';
    if (existing.role !== role) {
      await recordAudit(tx, {
        ledgerId,
        actorUserId,
        action: 'member.role_changed',
        entityType: 'member',
        entityId: memberUserId,
        summary: `Changed ${targetName}'s role to ${role}`,
        changes: { member: targetName, role: [existing.role, role] },
      });
    }
    return { userId: memberUserId, role };
  });
  res.json(result);
});

scoped.delete('/members/:memberUserId', requireRole('owner'), async (req, res) => {
  const { memberUserId } = parse(MemberIdParam, req.params);
  const ledgerId = lid(req);
  const actorUserId = uid(req);

  if (memberUserId === actorUserId) {
    throw new HttpError(400, 'Owner cannot remove themselves from their personal ledger');
  }

  await getDb().transaction(async (tx) => {
    const [existing] = await tx
      .select({
        userId: ledgerMembers.userId,
        role: ledgerMembers.role,
        fullName: users.fullName,
        email: users.email,
      })
      .from(ledgerMembers)
      .innerJoin(users, eq(users.id, ledgerMembers.userId))
      .where(and(eq(ledgerMembers.ledgerId, ledgerId), eq(ledgerMembers.userId, memberUserId)))
      .for('update', { of: ledgerMembers })
      .limit(1);
    if (!existing) throw notFound('Member');
    if (existing.role === 'owner') throw new HttpError(400, 'Cannot remove the ledger owner');

    await tx
      .delete(ledgerMembers)
      .where(and(eq(ledgerMembers.ledgerId, ledgerId), eq(ledgerMembers.userId, memberUserId)));

    // Revoke any pending invites for this user's email so an old link can't restore access.
    if (existing.email) {
      await tx
        .update(ledgerInvites)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(ledgerInvites.ledgerId, ledgerId),
            eq(ledgerInvites.email, existing.email.trim().toLowerCase()),
            isNull(ledgerInvites.acceptedAt),
            isNull(ledgerInvites.revokedAt),
          ),
        );
    }

    const targetName = existing.fullName?.trim() || existing.email?.split('@')[0] || 'Member';
    await recordAudit(tx, {
      ledgerId,
      actorUserId,
      action: 'member.removed',
      entityType: 'member',
      entityId: memberUserId,
      summary: `Removed ${targetName} from the ledger`,
      changes: { member: targetName, previousRole: existing.role },
    });
  });
  res.status(204).end();
});

scoped.delete('/membership', async (req, res) => {
  const ledgerId = lid(req);
  const userId = uid(req);
  if (lrole(req) === 'owner') {
    throw new HttpError(400, 'Ledger owner cannot leave their personal ledger');
  }

  await getDb().transaction(async (tx) => {
    const [deleted] = await tx
      .delete(ledgerMembers)
      .where(and(eq(ledgerMembers.ledgerId, ledgerId), eq(ledgerMembers.userId, userId)))
      .returning();
    if (!deleted) throw notFound('Membership');

    await recordAudit(tx, {
      ledgerId,
      actorUserId: userId,
      action: 'member.left',
      entityType: 'member',
      entityId: userId,
      summary: `Left the ledger`,
      changes: { previousRole: deleted.role },
    });
  });
  res.status(204).end();
});

// ---------- Invites (owner-only) ----------
scoped.get('/invites', requireRole('owner'), async (req, res) => {
  const ledgerId = lid(req);
  const now = new Date();
  const rows = await getDb()
    .select({
      id: ledgerInvites.id,
      email: ledgerInvites.email,
      role: ledgerInvites.role,
      expiresAt: ledgerInvites.expiresAt,
      createdAt: ledgerInvites.createdAt,
    })
    .from(ledgerInvites)
    .where(
      and(
        eq(ledgerInvites.ledgerId, ledgerId),
        isNull(ledgerInvites.acceptedAt),
        isNull(ledgerInvites.revokedAt),
        gt(ledgerInvites.expiresAt, now),
      ),
    )
    .orderBy(desc(ledgerInvites.createdAt));
  res.json({ items: rows });
});

scoped.post('/invites', requireRole('owner'), async (req, res) => {
  if (req.auth!.isDemo) {
    throw new HttpError(403, 'Demo account cannot share ledgers');
  }
  const body = parse(CreateInviteSchema, req.body);
  const ledgerId = lid(req);
  const actorUserId = uid(req);
  const now = new Date();

  const created = await getDb().transaction(async (tx) => {
    const [pendingRow] = await tx
      .select({ n: count() })
      .from(ledgerInvites)
      .where(
        and(
          eq(ledgerInvites.ledgerId, ledgerId),
          isNull(ledgerInvites.acceptedAt),
          isNull(ledgerInvites.revokedAt),
          gt(ledgerInvites.expiresAt, now),
        ),
      );
    if ((pendingRow?.n ?? 0) >= MAX_PENDING_INVITES) {
      throw new HttpError(429, `Maximum of ${MAX_PENDING_INVITES} pending invites reached`);
    }

    // Check if an existing member already has this email.
    const existingMember = await tx
      .select({ userId: ledgerMembers.userId })
      .from(ledgerMembers)
      .innerJoin(users, eq(users.id, ledgerMembers.userId))
      .where(and(eq(ledgerMembers.ledgerId, ledgerId), sql`lower(${users.email}) = ${body.email}`))
      .limit(1);
    if (existingMember[0]) {
      throw new HttpError(409, 'This person is already a member of the ledger');
    }

    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = hashInviteToken(rawToken);
    const expiresAt = new Date(now.getTime() + body.expiresInHours * 60 * 60 * 1000);

    const [invite] = await tx
      .insert(ledgerInvites)
      .values({
        ledgerId,
        tokenHash,
        email: body.email,
        role: body.role,
        createdBy: actorUserId,
        expiresAt,
      })
      .returning({
        id: ledgerInvites.id,
        email: ledgerInvites.email,
        role: ledgerInvites.role,
        expiresAt: ledgerInvites.expiresAt,
        createdAt: ledgerInvites.createdAt,
      });

    await recordAudit(tx, {
      ledgerId,
      actorUserId,
      action: 'member.invited',
      entityType: 'invite',
      entityId: invite!.id,
      summary: `Invited ${body.email} as ${body.role}`,
      changes: { email: body.email, role: body.role, expiresAt: expiresAt.toISOString() },
    });

    return { invite: invite!, token: rawToken };
  });

  res.status(201).json(created);
});

scoped.delete('/invites/:inviteId', requireRole('owner'), async (req, res) => {
  const { inviteId } = parse(InviteIdParam, req.params);
  const ledgerId = lid(req);
  const actorUserId = uid(req);

  await getDb().transaction(async (tx) => {
    const [revoked] = await tx
      .update(ledgerInvites)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(ledgerInvites.id, inviteId),
          eq(ledgerInvites.ledgerId, ledgerId),
          isNull(ledgerInvites.acceptedAt),
          isNull(ledgerInvites.revokedAt),
        ),
      )
      .returning();
    if (!revoked) throw notFound('Invite');

    await recordAudit(tx, {
      ledgerId,
      actorUserId,
      action: 'invite.revoked',
      entityType: 'invite',
      entityId: inviteId,
      summary: `Revoked invite for ${revoked.email}`,
      changes: { email: revoked.email, role: revoked.role },
    });
  });
  res.status(204).end();
});

// ---------- Activity Log (all members) ----------
scoped.get('/activity', async (req, res) => {
  const q = parse(ActivityQuery, req.query);
  const ledgerId = lid(req);
  const conds = [eq(auditEvents.ledgerId, ledgerId)];
  if (q.before) conds.push(lt(auditEvents.id, q.before));
  if (q.entityType) conds.push(eq(auditEvents.entityType, q.entityType));

  const rows = await getDb()
    .select({
      id: auditEvents.id,
      actorUserId: auditEvents.actorUserId,
      actorName: auditEvents.actorName,
      action: auditEvents.action,
      entityType: auditEvents.entityType,
      entityId: auditEvents.entityId,
      summary: auditEvents.summary,
      changes: auditEvents.changes,
      createdAt: auditEvents.createdAt,
    })
    .from(auditEvents)
    .where(and(...conds))
    .orderBy(desc(auditEvents.id))
    .limit(q.limit + 1);

  const hasMore = rows.length > q.limit;
  const items = hasMore ? rows.slice(0, q.limit) : rows;
  const nextCursor = hasMore ? items[items.length - 1]!.id : null;
  res.json({ items, nextCursor });
});

// ---------- Scoped Finance Resources ----------
scoped.use('/categories', categoriesRouter);
scoped.use('/accounts', accountsRouter);
scoped.use('/transfers', transfersRouter);
scoped.use('/transactions', transactionsRouter);
scoped.use('/imports', importsRouter);
scoped.use('/budgets', budgetsRouter);
scoped.use('/month-plans', monthPlansRouter);
scoped.use('/loans', loansRouter);
scoped.use('/assets', assetsRouter);
scoped.use('/goals', goalsRouter);
scoped.use('/analytics', analyticsRouter);
scoped.use('/bills', billsRouter);
scoped.use('/net-worth', netWorthRouter);

ledgersRouter.use('/:ledgerId', scoped);
