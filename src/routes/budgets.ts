import { and, asc, eq, gte, lt, sql } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { budgets, categories, monthPlans, transactions } from '../db/schema.js';
import { currentMonth, MonthSchema, monthRange } from '../lib/dates.js';
import { notFound, parse } from '../lib/http.js';
import { round2 } from '../lib/money.js';
import { enforceLedgerWriteRole, lid, uid } from '../middleware/auth.js';
import { recordAudit, type Tx } from '../services/audit.js';
import { assertCategory, IdParam } from './categories.js';

const UpsertSchema = z.object({
  categoryId: z.string().uuid(),
  month: MonthSchema.default(() => currentMonth()),
  limitAmount: z.coerce.number().positive().max(999_999_999_999).transform(round2),
});

/**
 * Legacy budget writes bump month_plans.version (upserting the row at version 1 when
 * missing) so a plan editor holding a stale version gets a 409 on save.
 */
async function bumpMonthPlanVersion(tx: Tx, ledgerId: string, month: string): Promise<void> {
  await tx
    .insert(monthPlans)
    .values({ ledgerId, month, version: 1 })
    .onConflictDoUpdate({
      target: [monthPlans.ledgerId, monthPlans.month],
      set: { version: sql`${monthPlans.version} + 1`, updatedAt: new Date() },
    });
}

export type BudgetStatus = 'on_track' | 'warning' | 'over';

/** Budgets for a month with live spend from all members' expense transactions in the ledger. */
export async function budgetsWithSpend(ledgerId: string, month: string, tx: Tx = getDb()) {
  const { start, end } = monthRange(month);
  const spent = sql<number>`coalesce(sum(${transactions.amount}), 0)`.mapWith(Number);
  const rows = await tx
    .select({
      id: budgets.id,
      categoryId: budgets.categoryId,
      month: budgets.month,
      limitAmount: budgets.limitAmount,
      createdAt: budgets.createdAt,
      categoryName: categories.name,
      categoryIcon: categories.icon,
      categoryColor: categories.color,
      spentAmount: spent,
    })
    .from(budgets)
    .innerJoin(categories, eq(categories.id, budgets.categoryId))
    .leftJoin(
      transactions,
      and(
        eq(transactions.categoryId, budgets.categoryId),
        eq(transactions.ledgerId, budgets.ledgerId),
        eq(transactions.type, 'expense'),
        gte(transactions.date, start),
        lt(transactions.date, end),
      ),
    )
    .where(and(eq(budgets.ledgerId, ledgerId), eq(budgets.month, month)))
    .groupBy(budgets.id, categories.id)
    .orderBy(asc(categories.name));

  return rows.map((r) => {
    const spentAmount = round2(r.spentAmount);
    const percentUsed = r.limitAmount > 0 ? round2((spentAmount / r.limitAmount) * 100) : 0;
    const status: BudgetStatus = percentUsed > 95 ? 'over' : percentUsed >= 75 ? 'warning' : 'on_track';
    return { ...r, spentAmount, remainingAmount: round2(r.limitAmount - spentAmount), percentUsed, status };
  });
}

export const budgetsRouter = Router();
budgetsRouter.use(enforceLedgerWriteRole);

budgetsRouter.get('/', async (req, res) => {
  const { month } = parse(z.object({ month: MonthSchema.default(() => currentMonth()) }), req.query);
  const items = await budgetsWithSpend(lid(req), month);
  const totalLimit = round2(items.reduce((a, b) => a + b.limitAmount, 0));
  const totalSpent = round2(items.reduce((a, b) => a + b.spentAmount, 0));
  res.json({
    month,
    items,
    totalLimit,
    totalSpent,
    percentUsed: totalLimit > 0 ? round2((totalSpent / totalLimit) * 100) : 0,
  });
});

budgetsRouter.put('/', async (req, res) => {
  const body = parse(UpsertSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  const full = await getDb().transaction(async (tx) => {
    const cat = await assertCategory(ledgerId, body.categoryId, 'expense', tx);
    // Lock the month header before budget rows (same order as PUT /month-plans) to avoid deadlocks.
    await bumpMonthPlanVersion(tx, ledgerId, body.month);
    const [existing] = await tx
      .select()
      .from(budgets)
      .where(and(eq(budgets.ledgerId, ledgerId), eq(budgets.categoryId, body.categoryId), eq(budgets.month, body.month)))
      .limit(1);

    const [row] = await tx
      .insert(budgets)
      .values({ ...body, ledgerId, userId })
      .onConflictDoUpdate({
        target: [budgets.ledgerId, budgets.categoryId, budgets.month],
        set: { limitAmount: body.limitAmount },
      })
      .returning({ id: budgets.id });

    await recordAudit(tx, {
      ledgerId,
      actorUserId: userId,
      action: existing ? 'budget.update' : 'budget.create',
      entityType: 'budget',
      entityId: row!.id,
      summary: existing
        ? `Updated ${cat.name} budget (${body.month})`
        : `Set ${cat.name} budget (${body.month})`,
      changes: existing
        ? { limitAmount: [existing.limitAmount, body.limitAmount], month: body.month }
        : { category: cat.name, month: body.month, limitAmount: body.limitAmount },
    });

    return (await budgetsWithSpend(ledgerId, body.month, tx)).find((b) => b.id === row!.id);
  });
  res.json(full);
});

budgetsRouter.delete('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const ledgerId = lid(req);
  const userId = uid(req);
  await getDb().transaction(async (tx) => {
    const [target] = await tx
      .select({ month: budgets.month })
      .from(budgets)
      .where(and(eq(budgets.id, id), eq(budgets.ledgerId, ledgerId)))
      .limit(1);
    if (!target) throw notFound('Budget');
    // Lock the month header before the budget row (same order as PUT /month-plans).
    await bumpMonthPlanVersion(tx, ledgerId, target.month);
    const [row] = await tx
      .delete(budgets)
      .where(and(eq(budgets.id, id), eq(budgets.ledgerId, ledgerId)))
      .returning();
    if (!row) throw notFound('Budget');
    await recordAudit(tx, {
      ledgerId,
      actorUserId: userId,
      action: 'budget.delete',
      entityType: 'budget',
      entityId: id,
      summary: `Deleted budget (${row.month})`,
      changes: { month: row.month, limitAmount: row.limitAmount },
    });
  });
  res.status(204).end();
});
