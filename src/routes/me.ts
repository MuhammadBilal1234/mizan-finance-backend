import { and, asc, count, eq, inArray, isNull, type SQL } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import {
  assetsInvestments,
  budgets,
  categories,
  ledgerMembers,
  ledgers,
  loans,
  savingsGoals,
  transactions,
  users,
} from '../db/schema.js';
import { notFound, parse } from '../lib/http.js';
import { round2 } from '../lib/money.js';
import { uid } from '../middleware/auth.js';
import { diffFields, recordAudit } from '../services/audit.js';
import { CheckInDaysSchema, listCheckInDays, recordCheckInDays } from '../services/checkIns.js';

const UpdateSchema = z
  .object({
    fullName: z.string().trim().min(1).max(120).nullable(),
    currency: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{3}$/, 'Expected ISO-4217 code')
      .transform((s) => s.toUpperCase()),
    monthlyIncomeGoal: z.coerce.number().nonnegative().max(999_999_999_999).transform(round2).nullable(),
  })
  .partial()
  .refine((o) => Object.keys(o).length > 0, 'No fields to update');

export async function loadUserMemberships(userId: string) {
  const db = getDb();
  const rows = await db
    .select({
      ledgerId: ledgers.id,
      name: ledgers.name,
      currency: ledgers.currency,
      monthlyIncomeGoal: ledgers.monthlyIncomeGoal,
      ownerUserId: ledgers.ownerUserId,
      role: ledgerMembers.role,
      joinedAt: ledgerMembers.joinedAt,
      ownerFullName: users.fullName,
      ownerEmail: users.email,
    })
    .from(ledgerMembers)
    .innerJoin(ledgers, eq(ledgers.id, ledgerMembers.ledgerId))
    .innerJoin(users, eq(users.id, ledgers.ownerUserId))
    .where(eq(ledgerMembers.userId, userId))
    .orderBy(asc(ledgerMembers.joinedAt));

  if (rows.length === 0) return [];
  const ledgerIds = rows.map((r) => r.ledgerId);
  const memberCounts = await db
    .select({ ledgerId: ledgerMembers.ledgerId, n: count() })
    .from(ledgerMembers)
    .where(inArray(ledgerMembers.ledgerId, ledgerIds))
    .groupBy(ledgerMembers.ledgerId);
  const countMap = new Map(memberCounts.map((c) => [c.ledgerId, c.n]));

  return rows.map((r) => ({
    ledgerId: r.ledgerId,
    name: r.name,
    currency: r.currency,
    monthlyIncomeGoal: r.monthlyIncomeGoal,
    role: r.role,
    isPersonal: r.ownerUserId === userId,
    memberCount: countMap.get(r.ledgerId) ?? 1,
    ownerName: r.ownerFullName?.trim() || r.ownerEmail?.split('@')[0] || 'Owner',
    joinedAt: r.joinedAt,
  }));
}

async function profile(userId: string, personalLedgerId: string) {
  const db = getDb();
  const countOf = async (
    table:
      | typeof transactions
      | typeof categories
      | typeof budgets
      | typeof loans
      | typeof assetsInvestments
      | typeof savingsGoals,
    extra?: SQL,
  ) => (await db.select({ n: count() }).from(table).where(and(eq(table.ledgerId, personalLedgerId), extra)))[0]?.n ?? 0;

  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user) throw notFound('User');
  const [tx, cat, bud, ln, as, gl, memberships] = await Promise.all([
    countOf(transactions),
    countOf(categories),
    countOf(budgets),
    countOf(loans),
    countOf(assetsInvestments, isNull(assetsInvestments.disposedAt)),
    countOf(savingsGoals),
    loadUserMemberships(userId),
  ]);
  const personal = memberships.find((m) => m.ledgerId === personalLedgerId);
  const { clerkId: _omit, ...safe } = user;
  return {
    ...safe,
    currency: personal?.currency ?? safe.currency,
    monthlyIncomeGoal: personal?.monthlyIncomeGoal ?? safe.monthlyIncomeGoal,
    personalLedgerId,
    memberships,
    counts: { transactions: tx, categories: cat, budgets: bud, loans: ln, assets: as, goals: gl },
  };
}

export const meRouter = Router();

// Habit check-ins are personal (the user's own ledger), never the active one.
meRouter.get('/check-ins', async (req, res) => {
  res.json({ days: await listCheckInDays(uid(req), req.auth!.personalLedgerId) });
});

meRouter.put('/check-ins', async (req, res) => {
  const body = parse(CheckInDaysSchema, req.body);
  res.json({
    days: await recordCheckInDays(uid(req), req.auth!.personalLedgerId, body.days),
  });
});

meRouter.get('/', async (req, res) => {
  res.json(await profile(uid(req), req.auth!.personalLedgerId));
});

meRouter.patch('/', async (req, res) => {
  const body = parse(UpdateSchema, req.body);
  const userId = uid(req);
  const personalLedgerId = req.auth!.personalLedgerId;
  await getDb().transaction(async (tx) => {
    await tx
      .update(users)
      .set({ ...body, updatedAt: new Date() })
      .where(eq(users.id, userId));
    if (body.currency !== undefined || body.monthlyIncomeGoal !== undefined) {
      const [before] = await tx.select().from(ledgers).where(eq(ledgers.id, personalLedgerId)).for('update');
      const [after] = await tx
        .update(ledgers)
        .set({
          ...(body.currency !== undefined ? { currency: body.currency } : {}),
          ...(body.monthlyIncomeGoal !== undefined ? { monthlyIncomeGoal: body.monthlyIncomeGoal } : {}),
          updatedAt: new Date(),
        })
        .where(eq(ledgers.id, personalLedgerId))
        .returning();
      if (before && after) {
        const changes = diffFields(before, after, ['currency', 'monthlyIncomeGoal']);
        if (changes) {
          await recordAudit(tx, {
            ledgerId: personalLedgerId,
            actorUserId: userId,
            action: 'ledger.updated',
            entityType: 'ledger',
            entityId: personalLedgerId,
            summary: 'Updated ledger settings',
            changes,
          });
        }
      }
    }
  });
  res.json(await profile(userId, personalLedgerId));
});
