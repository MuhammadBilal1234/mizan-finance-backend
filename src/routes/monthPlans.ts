import { and, asc, desc, eq, gte, isNotNull, lt, notInArray, sql } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { budgets, monthPlans, transactions, users } from '../db/schema.js';
import { currentMonth, lastMonths, monthIndex, monthRange, MonthSchema, shiftMonth } from '../lib/dates.js';
import { HttpError, parse } from '../lib/http.js';
import { round2 } from '../lib/money.js';
import { enforceLedgerWriteRole, lid, uid } from '../middleware/auth.js';
import { amountSum, categoryAmounts } from '../services/analytics.js';
import { recordAudit, type Tx } from '../services/audit.js';
import { assertCategory } from './categories.js';

const MonthParam = z.object({ month: MonthSchema });

/** Amounts are numeric(14,2): >= 0, <= 999999999999, at most 2 decimals. */
const PlanAmount = z
  .number()
  .min(0)
  .max(999_999_999_999)
  .refine((n) => round2(n) === n, 'Max 2 decimals');

const SaveSchema = z
  .object({
    version: z.number().int().min(0),
    expectedIncome: PlanAmount.nullable(),
    amounts: z
      .array(
        z
          .object({ categoryId: z.string().uuid().transform((id) => id.toLowerCase()), amount: PlanAmount })
          .strict(),
      )
      .refine((arr) => new Set(arr.map((a) => a.categoryId)).size === arr.length, 'Duplicate categoryId'),
  })
  .strict();

async function plannedAmounts(ledgerId: string, month: string, tx: Tx) {
  return tx
    .select({ categoryId: budgets.categoryId, amount: budgets.limitAmount })
    .from(budgets)
    .where(and(eq(budgets.ledgerId, ledgerId), eq(budgets.month, month)))
    .orderBy(asc(budgets.categoryId));
}

/** Expense spending history for suggestions: month-1 plus the last completed months. */
async function planHistory(ledgerId: string, month: string, tx: Tx) {
  const cur = currentMonth();
  // Completed months end just before both the current UTC month and `month`.
  const end = shiftMonth(month < cur ? month : cur, -1);
  const [firstRow] = await tx
    .select({ first: sql<string | null>`to_char(min(${transactions.date}) at time zone 'UTC', 'YYYY-MM')` })
    .from(transactions)
    .where(and(eq(transactions.ledgerId, ledgerId), eq(transactions.type, 'expense')));
  const first = firstRow?.first ?? null;
  let monthsUsed = 0;
  if (first && monthIndex(end) >= monthIndex(first)) {
    monthsUsed = Math.min(3, monthIndex(end) - monthIndex(first) + 1);
  }
  const window = lastMonths(end, monthsUsed);

  const [lastRows, windowRows] = await Promise.all([
    categoryAmounts(ledgerId, shiftMonth(month, -1), tx),
    window.length === 0
      ? []
      : await tx
          .select({ categoryId: transactions.categoryId, total: amountSum })
          .from(transactions)
          .where(
            and(
              eq(transactions.ledgerId, ledgerId),
              eq(transactions.type, 'expense'),
              isNotNull(transactions.categoryId),
              gte(transactions.date, monthRange(window[0]!).start),
              lt(transactions.date, monthRange(window[window.length - 1]!).end),
            ),
          )
          .groupBy(transactions.categoryId),
  ]);

  const lastByKey = new Map<string, number>();
  for (const r of lastRows) {
    if (r.categoryId && r.type === 'expense') lastByKey.set(r.categoryId, r.amount);
  }
  const sumByKey = new Map<string, number>();
  for (const r of windowRows) {
    if (r.categoryId) sumByKey.set(r.categoryId, round2(r.total));
  }

  return {
    monthsUsed,
    categories: [...new Set([...lastByKey.keys(), ...sumByKey.keys()])]
      .sort()
      .map((categoryId) => ({
        categoryId,
        lastMonthActual: lastByKey.get(categoryId) ?? 0,
        // Divide in integer cents so 4.27 over 2 months is 2.14, not 2.13.
        averageActual:
          monthsUsed > 0 ? Math.round(Math.round((sumByKey.get(categoryId) ?? 0) * 100) / monthsUsed) / 100 : null,
      })),
  };
}

/** Full plan detail for a month: stored header, budgets rows, defaults and spending history. */
export async function monthPlanDetail(ledgerId: string, month: string, userId: string, tx: Tx = getDb()) {
  const [planRow] = await tx
    .select()
    .from(monthPlans)
    .where(and(eq(monthPlans.ledgerId, ledgerId), eq(monthPlans.month, month)))
    .limit(1);
  const version = planRow?.version ?? 0;
  const expectedIncome = planRow?.expectedIncome ?? null;

  const [planned, previousMonthPlanned] = await Promise.all([
    plannedAmounts(ledgerId, month, tx),
    plannedAmounts(ledgerId, shiftMonth(month, -1), tx),
  ]);
  const hasPlan = planned.length > 0 || expectedIncome !== null;

  let defaultExpectedIncome = expectedIncome;
  if (defaultExpectedIncome === null) {
    const [earlier] = await tx
      .select({ expectedIncome: monthPlans.expectedIncome })
      .from(monthPlans)
      .where(
        and(eq(monthPlans.ledgerId, ledgerId), lt(monthPlans.month, month), isNotNull(monthPlans.expectedIncome)),
      )
      .orderBy(desc(monthPlans.month))
      .limit(1);
    defaultExpectedIncome = earlier?.expectedIncome ?? null;
  }
  if (defaultExpectedIncome === null) {
    const [user] = await tx
      .select({ goal: users.monthlyIncomeGoal })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    defaultExpectedIncome = user?.goal ?? null;
  }

  return {
    month,
    version,
    hasPlan,
    expectedIncome,
    defaultExpectedIncome,
    planned,
    previousMonthPlanned,
    history: await planHistory(ledgerId, month, tx),
  };
}

export const monthPlansRouter = Router();
monthPlansRouter.use(enforceLedgerWriteRole);

/** Months with any budget row or a non-null expected income, newest first. */
monthPlansRouter.get('/', async (req, res) => {
  const ledgerId = lid(req);
  const db = getDb();
  const [budgetMonths, planMonths] = await Promise.all([
    db.selectDistinct({ month: budgets.month }).from(budgets).where(eq(budgets.ledgerId, ledgerId)),
    db
      .select({ month: monthPlans.month })
      .from(monthPlans)
      .where(and(eq(monthPlans.ledgerId, ledgerId), isNotNull(monthPlans.expectedIncome))),
  ]);
  const months = [...new Set([...budgetMonths, ...planMonths].map((r) => r.month))].sort((a, b) =>
    b.localeCompare(a),
  );
  res.json({ months });
});

monthPlansRouter.get('/:month', async (req, res) => {
  const { month } = parse(MonthParam, req.params);
  res.json(await monthPlanDetail(lid(req), month, uid(req)));
});

monthPlansRouter.put('/:month', async (req, res) => {
  const { month } = parse(MonthParam, req.params);
  const body = parse(SaveSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  if (month < currentMonth()) {
    throw new HttpError(409, 'Past months are closed for planning', { code: 'PLAN_MONTH_CLOSED' });
  }

  const detail = await getDb().transaction(async (tx) => {
    for (const a of body.amounts) {
      await assertCategory(ledgerId, a.categoryId, 'expense', tx);
    }

    // Serialize concurrent saves on this (ledger, month), then read the stored version.
    await tx.insert(monthPlans).values({ ledgerId, month }).onConflictDoNothing();
    const [row] = await tx
      .select()
      .from(monthPlans)
      .where(and(eq(monthPlans.ledgerId, ledgerId), eq(monthPlans.month, month)))
      .for('update');
    if (body.version !== row!.version) {
      throw new HttpError(409, 'Plan was changed by someone else', {
        code: 'PLAN_VERSION_CONFLICT',
        currentVersion: row!.version,
      });
    }

    // Empty or 0 amounts mean "not planned": replace this month's rows in one pass.
    const kept = body.amounts.filter((a) => a.amount > 0);
    await tx.delete(budgets).where(
      and(
        eq(budgets.ledgerId, ledgerId),
        eq(budgets.month, month),
        kept.length ? notInArray(budgets.categoryId, kept.map((k) => k.categoryId)) : undefined,
      ),
    );
    if (kept.length) {
      await tx
        .insert(budgets)
        .values(kept.map((k) => ({ ledgerId, userId, categoryId: k.categoryId, month, limitAmount: k.amount })))
        .onConflictDoUpdate({
          target: [budgets.ledgerId, budgets.categoryId, budgets.month],
          set: { limitAmount: sql`excluded.limit_amount` },
        });
    }

    await tx
      .update(monthPlans)
      .set({ expectedIncome: body.expectedIncome, version: row!.version + 1, updatedAt: new Date() })
      .where(and(eq(monthPlans.ledgerId, ledgerId), eq(monthPlans.month, month)));

    await recordAudit(tx, {
      ledgerId,
      actorUserId: userId,
      action: 'month_plan.save',
      entityType: 'month_plan',
      summary: `Saved month plan (${month})`,
      changes: {
        month,
        expectedIncome: body.expectedIncome,
        plannedCategories: kept.length,
        plannedTotal: round2(kept.reduce((s, k) => s + k.amount, 0)),
      },
    });

    return monthPlanDetail(ledgerId, month, userId, tx);
  });
  res.json(detail);
});
