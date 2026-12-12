import { alias } from 'drizzle-orm/pg-core';
import { and, asc, desc, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import {
  accountMovements,
  accounts,
  assetValuations,
  assetsInvestments,
  budgets,
  categories,
  ledgers,
  loanPayments,
  loans,
  savingsGoals,
  transactions,
  users,
} from '../db/schema.js';
import { currentMonth, lastMonths, monthRange, resolvePeriod, shiftMonth, type PeriodKey } from '../lib/dates.js';
import { HttpError, notFound } from '../lib/http.js';
import { round2 } from '../lib/money.js';
import { portfolioSummary } from '../routes/assets.js';
import { budgetsWithSpend } from '../routes/budgets.js';
import { txColumns } from '../routes/transactions.js';
import { type Tx } from '../services/audit.js';
import type { CategoryAmount, MonthTotals } from './compare.js';
import { computeHealthScore } from './healthScore.js';
import { buildInsights } from './insights.js';
import { safeText } from './excelExport.js';
import { accountJson, accountsWithBalances, liveAccountFigures, liveCutoff } from './accounts.js';
import { netWorthSeries } from './valuations.js';

const monthExpr = sql<string>`to_char(${transactions.date} at time zone 'UTC', 'YYYY-MM')`;
export const amountSum = sql<number>`coalesce(sum(${transactions.amount}), 0)`.mapWith(Number);

export interface MonthPoint {
  month: string;
  income: number;
  expense: number;
  netSavings: number;
  savingsRate: number;
}

/** Income/expense per month for an inclusive month range (zero-filled). */
export async function monthlySeries(ledgerId: string, months: string[]): Promise<MonthPoint[]> {
  if (months.length === 0) return [];
  const start = monthRange(months[0]!).start;
  const end = monthRange(months[months.length - 1]!).end;
  const rows = await getDb()
    .select({ month: monthExpr, type: transactions.type, total: amountSum })
    .from(transactions)
    .where(and(eq(transactions.ledgerId, ledgerId), gte(transactions.date, start), lt(transactions.date, end)))
    .groupBy(monthExpr, transactions.type);
  const byMonth = new Map<string, MonthTotals>(months.map((m) => [m, { income: 0, expense: 0 }]));
  for (const r of rows) {
    const t = byMonth.get(r.month);
    if (t) t[r.type] = round2(r.total);
  }
  return months.map((month) => {
    const { income, expense } = byMonth.get(month)!;
    const netSavings = round2(income - expense);
    return { month, income, expense, netSavings, savingsRate: income > 0 ? round2((netSavings / income) * 100) : 0 };
  });
}

export async function monthTotals(ledgerId: string, month: string): Promise<MonthTotals> {
  const [p] = await monthlySeries(ledgerId, [month]);
  return { income: p!.income, expense: p!.expense };
}

export async function categoryAmounts(ledgerId: string, month: string, tx: Tx = getDb()): Promise<CategoryAmount[]> {
  const { start, end } = monthRange(month);
  const rows = await tx
    .select({
      categoryId: transactions.categoryId,
      name: sql<string>`coalesce(${categories.name}, 'Uncategorized')`,
      type: transactions.type,
      icon: categories.icon,
      color: categories.color,
      amount: amountSum,
    })
    .from(transactions)
    .leftJoin(categories, eq(categories.id, transactions.categoryId))
    .where(and(eq(transactions.ledgerId, ledgerId), gte(transactions.date, start), lt(transactions.date, end)))
    .groupBy(transactions.categoryId, categories.name, transactions.type, categories.icon, categories.color);
  return rows.map((r) => ({ ...r, amount: round2(r.amount) }));
}

const DAY = 24 * 60 * 60 * 1000;
const daysBetween = (from: Date, to: Date) => Math.ceil((to.getTime() - from.getTime()) / DAY);

export async function overview(ledgerId: string, month: string, now = new Date()) {
  const db = getDb();
  const window = lastMonths(month, 6);

  const [series, worth, acct, assetRows, activeLoans, budgetRows, goals, cats, prevCats, recent] = await Promise.all([
    monthlySeries(ledgerId, window),
    netWorthSeries(ledgerId, window, now),
    liveAccountFigures(ledgerId, now),
    db.select().from(assetsInvestments).where(and(eq(assetsInvestments.ledgerId, ledgerId), isNull(assetsInvestments.disposedAt))),
    db.select().from(loans).where(and(eq(loans.ledgerId, ledgerId), eq(loans.status, 'active'))).orderBy(asc(loans.nextDueDate)),
    budgetsWithSpend(ledgerId, month),
    db.select().from(savingsGoals).where(eq(savingsGoals.ledgerId, ledgerId)),
    categoryAmounts(ledgerId, month),
    categoryAmounts(ledgerId, shiftMonth(month, -1)),
    db
      .select(txColumns)
      .from(transactions)
      .leftJoin(categories, eq(categories.id, transactions.categoryId))
      .leftJoin(users, eq(users.id, transactions.userId))
      .where(and(eq(transactions.ledgerId, ledgerId), lt(transactions.date, monthRange(month).end)))
      .orderBy(desc(transactions.date), desc(transactions.createdAt))
      .limit(6),
  ]);

  const portfolio = portfolioSummary(assetRows);
  const totalAssets = round2(portfolio.totalValue + acct.assets);
  const totalLiabilities = round2(activeLoans.reduce((s, l) => s + l.remainingBalance, 0) + acct.liabilities);
  const netWorth = round2(totalAssets - totalLiabilities);
  const liquidAssets = round2(assetRows.filter((a) => a.assetClass === 'cash').reduce((s, a) => s + a.currentValue, 0) + acct.assets);
  const monthlyDebtPayments = round2(activeLoans.reduce((s, l) => s + l.monthlyPayment, 0));

  const point = (m: string) => series.find((p) => p.month === m)!;
  const current = point(month);
  const previous = series.find((p) => p.month === shiftMonth(month, -1));

  const netWorthTrend = worth.map((p) => ({ month: p.month, netWorth: p.netWorth }));

  const windowPoints = window.map(point);
  const active = windowPoints.filter((p) => p.expense > 0);
  const avgMonthlyExpense = active.length ? round2(active.reduce((s, p) => s + p.expense, 0) / active.length) : 0;

  const health = computeHealthScore({
    monthlyIncome: current.income,
    monthlyExpense: current.expense,
    monthlyDebtPayments,
    liquidAssets,
    avgMonthlyExpense,
    budgetsTotal: budgetRows.length,
    budgetsWithinLimit: budgetRows.filter((b) => b.spentAmount <= b.limitAmount).length,
    netWorthTrend: netWorthTrend.map((p) => p.netWorth),
  });

  const upcomingEmis = activeLoans
    .filter((l) => l.nextDueDate)
    .slice(0, 5)
    .map((l) => ({
      loanId: l.id,
      name: l.name,
      lender: l.lender,
      loanType: l.loanType,
      amount: l.monthlyPayment,
      dueDate: l.nextDueDate,
      daysUntilDue: daysBetween(now, l.nextDueDate!),
      remainingBalance: l.remainingBalance,
    }));

  const prevByKey = new Map(prevCats.filter((c) => c.type === 'expense').map((c) => [c.categoryId, c.amount]));
  const topChange = cats
    .filter((c) => c.type === 'expense')
    .map((c) => ({ name: c.name, current: c.amount, previous: prevByKey.get(c.categoryId) ?? 0 }))
    .sort((a, b) => b.current - b.previous - (a.current - a.previous))[0];
  const highestApr = [...activeLoans].sort((a, b) => b.interestRate - a.interestRate)[0];

  const insights = buildInsights({
    income: current.income,
    expense: current.expense,
    prevExpense: previous?.expense ?? 0,
    savingsRate: current.savingsRate,
    overBudget: budgetRows
      .filter((b) => b.spentAmount > b.limitAmount)
      .map((b) => ({ name: b.categoryName, spent: b.spentAmount, limit: b.limitAmount })),
    nearBudget: budgetRows
      .filter((b) => b.spentAmount <= b.limitAmount && b.percentUsed >= 80)
      .map((b) => ({ name: b.categoryName, percent: b.percentUsed })),
    topCategoryChange: topChange,
    dueSoonLoans: upcomingEmis
      .filter((e) => e.daysUntilDue <= 7 && e.daysUntilDue >= 0)
      .map((e) => ({ name: e.name, amount: e.amount, daysUntilDue: e.daysUntilDue })),
    highestAprLoan: highestApr ? { name: highestApr.name, interestRate: highestApr.interestRate } : undefined,
    goalsNearDeadline: goals
      .filter((g) => g.deadline && g.currentAmount < g.targetAmount)
      .map((g) => ({ name: g.name, remaining: round2(g.targetAmount - g.currentAmount), daysLeft: daysBetween(now, g.deadline!) }))
      .filter((g) => g.daysLeft >= 0 && g.daysLeft <= 60),
  });

  const spendingByCategory = cats
    .filter((c) => c.type === 'expense')
    .sort((a, b) => b.amount - a.amount)
    .map((c) => ({ ...c, percent: current.expense > 0 ? round2((c.amount / current.expense) * 100) : 0 }));

  return {
    month,
    netWorth,
    totalAssets,
    totalLiabilities,
    liquidAssets,
    monthly: {
      income: current.income,
      expense: current.expense,
      savings: current.netSavings,
      savingsRate: current.savingsRate,
    },
    previousMonth: previous
      ? { income: previous.income, expense: previous.expense, savings: previous.netSavings, savingsRate: previous.savingsRate }
      : null,
    healthScore: health,
    insights,
    upcomingEmis,
    netWorthTrend,
    cashflowTrend: windowPoints,
    spendingByCategory,
    budgets: {
      count: budgetRows.length,
      totalLimit: round2(budgetRows.reduce((s, b) => s + b.limitAmount, 0)),
      totalSpent: round2(budgetRows.reduce((s, b) => s + b.spentAmount, 0)),
    },
    goals: {
      count: goals.length,
      totalTarget: round2(goals.reduce((s, g) => s + g.targetAmount, 0)),
      totalSaved: round2(goals.reduce((s, g) => s + g.currentAmount, 0)),
    },
    accounts: acct.summary,
    recentTransactions: recent,
  };
}

export async function trends(ledgerId: string, months: number, endMonth = currentMonth()) {
  const series = await monthlySeries(ledgerId, lastMonths(endMonth, months));
  const totalIncome = round2(series.reduce((s, p) => s + p.income, 0));
  const totalExpense = round2(series.reduce((s, p) => s + p.expense, 0));
  return {
    months: series,
    totals: {
      income: totalIncome,
      expense: totalExpense,
      netSavings: round2(totalIncome - totalExpense),
      savingsRate: totalIncome > 0 ? round2(((totalIncome - totalExpense) / totalIncome) * 100) : 0,
    },
    averages: {
      income: round2(totalIncome / months),
      expense: round2(totalExpense / months),
      netSavings: round2((totalIncome - totalExpense) / months),
    },
  };
}

/** Mutable only so tests can lower the caps. maxBytes keeps responses under Vercel's 4.5 MB limit. */
export const EXPORT_LIMITS = { maxRows: 25_000, maxBytes: 4_000_000 };
export type ExportPeriod = PeriodKey | 'all';

/**
 * Strictly ledger-scoped export: never exposes member user rows or Clerk IDs.
 * A period limits transactions, budgets, loan payments and valuations; other entities are full current state.
 */
export async function exportAll(ledgerId: string, periodKey: ExportPeriod = 'all', now = new Date()) {
  const db = getDb();
  const period = periodKey === 'all' ? null : resolvePeriod(periodKey, now);
  const range = period
    ? { start: monthRange(period.startMonth).start, end: monthRange(period.endMonth).end, months: period.months }
    : null;
  const from = alias(accounts, 'from_account');
  const to = alias(accounts, 'to_account');
  const [ledgerRows, cats, txs, buds, lns, pays, assets, valuations, goals, accountViews, movements] = await Promise.all([
    db
      .select({
        id: ledgers.id,
        name: ledgers.name,
        currency: ledgers.currency,
        monthlyIncomeGoal: ledgers.monthlyIncomeGoal,
        createdAt: ledgers.createdAt,
      })
      .from(ledgers)
      .where(eq(ledgers.id, ledgerId))
      .limit(1),
    db.select().from(categories).where(eq(categories.ledgerId, ledgerId)).orderBy(asc(categories.name)),
    db
      .select(txColumns)
      .from(transactions)
      .leftJoin(categories, eq(categories.id, transactions.categoryId))
      .leftJoin(users, eq(users.id, transactions.userId))
      .where(
        and(
          eq(transactions.ledgerId, ledgerId),
          range ? and(gte(transactions.date, range.start), lt(transactions.date, range.end)) : undefined,
        ),
      )
      .orderBy(desc(transactions.date))
      .limit(EXPORT_LIMITS.maxRows + 1),
    db
      .select()
      .from(budgets)
      .where(and(eq(budgets.ledgerId, ledgerId), range ? inArray(budgets.month, range.months) : undefined))
      .orderBy(desc(budgets.month)),
    db.select().from(loans).where(eq(loans.ledgerId, ledgerId)),
    db
      .select()
      .from(loanPayments)
      .where(
        and(
          eq(loanPayments.ledgerId, ledgerId),
          range ? and(gte(loanPayments.paymentDate, range.start), lt(loanPayments.paymentDate, range.end)) : undefined,
        ),
      )
      .orderBy(desc(loanPayments.paymentDate)),
    db.select().from(assetsInvestments).where(eq(assetsInvestments.ledgerId, ledgerId)),
    db
      .select({
        id: assetValuations.id,
        assetId: assetValuations.assetId,
        month: assetValuations.month,
        value: assetValuations.value,
        quantity: assetValuations.quantity,
        costBasis: assetValuations.costBasis,
        recordedAt: assetValuations.recordedAt,
        assetName: assetsInvestments.name,
        symbol: assetsInvestments.symbol,
        assetClass: assetsInvestments.assetClass,
        disposedAt: assetsInvestments.disposedAt,
      })
      .from(assetValuations)
      .innerJoin(assetsInvestments, eq(assetsInvestments.id, assetValuations.assetId))
      .where(and(eq(assetValuations.ledgerId, ledgerId), range ? inArray(assetValuations.month, range.months) : undefined))
      .orderBy(desc(assetValuations.month), asc(assetsInvestments.name)),
    db.select().from(savingsGoals).where(eq(savingsGoals.ledgerId, ledgerId)),
    accountsWithBalances(getDb(), ledgerId, liveCutoff(now)),
    db
      .select({
        id: accountMovements.id,
        kind: accountMovements.kind,
        amount: accountMovements.amount,
        note: accountMovements.note,
        date: accountMovements.date,
        fromAccountId: accountMovements.fromAccountId,
        fromAccountName: from.name,
        toAccountId: accountMovements.toAccountId,
        toAccountName: to.name,
      })
      .from(accountMovements)
      .leftJoin(from, eq(from.id, accountMovements.fromAccountId))
      .leftJoin(to, eq(to.id, accountMovements.toAccountId))
      .where(
        and(
          eq(accountMovements.ledgerId, ledgerId),
          range ? and(gte(accountMovements.date, range.start), lt(accountMovements.date, range.end)) : undefined,
        ),
      )
      .orderBy(desc(accountMovements.date)),
  ]);
  const ledger = ledgerRows[0];
  if (!ledger) throw notFound('Ledger');
  if (txs.length > EXPORT_LIMITS.maxRows) {
    throw new HttpError(413, `Export exceeds ${EXPORT_LIMITS.maxRows.toLocaleString('en-US')} rows; choose a shorter period`);
  }
  return {
    exportedAt: new Date().toISOString(),
    ledger,
    categories: cats,
    transactions: txs,
    budgets: buds,
    loans: lns,
    loanPayments: pays,
    assets,
    assetValuations: valuations,
    savingsGoals: goals,
    accounts: accountViews.map(accountJson),
    accountMovements: movements,
  };
}

/** CSV cell escaping incl. spreadsheet formula-injection guard. */
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = v instanceof Date ? v.toISOString() : String(v);
  if (typeof v === 'string') s = safeText(s);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function transactionsCsv(
  txs: Awaited<ReturnType<typeof exportAll>>['transactions'],
  accountRows: Awaited<ReturnType<typeof exportAll>>['accounts'],
): string {
  const header = ['id', 'date', 'type', 'amount', 'title', 'category', 'paymentMethod', 'note', 'isRecurring', 'recurringInterval', 'addedBy', 'account'];
  const names = new Map(accountRows.map((a) => [a.id, a.name]));
  const defaultName = accountRows.find((a) => a.isDefault)?.name ?? '';
  const lines = txs.map((t) =>
    [
      t.id,
      t.date,
      t.type,
      t.amount.toFixed(2),
      t.title,
      t.categoryName,
      t.paymentMethod,
      t.note,
      t.isRecurring,
      t.recurringInterval,
      t.createdByName,
      // NULL account_id means the ledger's default account.
      t.accountId ? (names.get(t.accountId) ?? '') : defaultName,
    ]
      .map(csvCell)
      .join(','),
  );
  return [header.join(','), ...lines].join('\n') + '\n';
}
