import { and, asc, eq, gte, lt, sql } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { budgets, categories, transactions } from '../db/schema.js';
import { currentMonth, MonthSchema, monthRange } from '../lib/dates.js';
import { notFound, parse } from '../lib/http.js';
import { round2 } from '../lib/money.js';
import { uid } from '../middleware/auth.js';
import { assertCategory, IdParam } from './categories.js';

const UpsertSchema = z.object({
  categoryId: z.string().uuid(),
  month: MonthSchema.default(() => currentMonth()),
  limitAmount: z.coerce.number().positive().max(999_999_999_999).transform(round2),
});

export type BudgetStatus = 'on_track' | 'warning' | 'over';

/** Budgets for a month with live spend from that month's expense transactions. */
export async function budgetsWithSpend(userId: string, month: string) {
  const { start, end } = monthRange(month);
  const spent = sql<number>`coalesce(sum(${transactions.amount}), 0)`.mapWith(Number);
  const rows = await getDb()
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
        eq(transactions.userId, budgets.userId),
        eq(transactions.type, 'expense'),
        gte(transactions.date, start),
        lt(transactions.date, end),
      ),
    )
    .where(and(eq(budgets.userId, userId), eq(budgets.month, month)))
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

budgetsRouter.get('/', async (req, res) => {
  const { month } = parse(z.object({ month: MonthSchema.default(() => currentMonth()) }), req.query);
  const items = await budgetsWithSpend(uid(req), month);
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
  const userId = uid(req);
  await assertCategory(userId, body.categoryId, 'expense');
  const [row] = await getDb()
    .insert(budgets)
    .values({ ...body, userId })
    .onConflictDoUpdate({
      target: [budgets.userId, budgets.categoryId, budgets.month],
      set: { limitAmount: body.limitAmount },
    })
    .returning({ id: budgets.id });
  const full = (await budgetsWithSpend(userId, body.month)).find((b) => b.id === row!.id);
  res.json(full);
});

budgetsRouter.delete('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const [row] = await getDb()
    .delete(budgets)
    .where(and(eq(budgets.id, id), eq(budgets.userId, uid(req))))
    .returning({ id: budgets.id });
  if (!row) throw notFound('Budget');
  res.status(204).end();
});
