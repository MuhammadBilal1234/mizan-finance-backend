import { and, asc, desc, eq, gte, lt, sql } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import {
  assetsInvestments,
  budgets,
  categories,
  loanPayments,
  loans,
  savingsGoals,
  transactions,
  users,
} from '../db/schema.js';
import { currentMonth, lastMonths, monthRange, shiftMonth } from '../lib/dates.js';
import { round2 } from '../lib/money.js';
import { budgetsWithSpend } from '../routes/budgets.js';
import { portfolioSummary } from '../routes/assets.js';
import { txColumns } from '../routes/transactions.js';
import type { CategoryAmount, MonthTotals } from './compare.js';
import { computeHealthScore } from './healthScore.js';
import { buildInsights } from './insights.js';

const monthExpr = sql<string>`to_char(${transactions.date} at time zone 'UTC', 'YYYY-MM')`;
const amountSum = sql<number>`coalesce(sum(${transactions.amount}), 0)`.mapWith(Number);

export interface MonthPoint {
  month: string;
  income: number;
  expense: number;
  netSavings: number;
  savingsRate: number;
}

/** Income/expense per month for an inclusive month range (zero-filled). */
export async function monthlySeries(userId: string, months: string[]): Promise<MonthPoint[]> {
  if (months.length === 0) return [];
  const start = monthRange(months[0]!).start;
  const end = monthRange(months[months.length - 1]!).end;
  const rows = await getDb()
    .select({ month: monthExpr, type: transactions.type, total: amountSum })
    .from(transactions)
    .where(and(eq(transactions.userId, userId), gte(transactions.date, start), lt(transactions.date, end)))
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

export async function monthTotals(userId: string, month: string): Promise<MonthTotals> {
  const [p] = await monthlySeries(userId, [month]);
  return { income: p!.income, expense: p!.expense };
}

export async function categoryAmounts(userId: string, month: string): Promise<CategoryAmount[]> {
  const { start, end } = monthRange(month);
  const rows = await getDb()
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
    .where(and(eq(transactions.userId, userId), gte(transactions.date, start), lt(transactions.date, end)))
    .groupBy(transactions.categoryId, categories.name, transactions.type, categories.icon, categories.color);
  return rows.map((r) => ({ ...r, amount: round2(r.amount) }));
}

const DAY = 24 * 60 * 60 * 1000;
const daysBetween = (from: Date, to: Date) => Math.ceil((to.getTime() - from.getTime()) / DAY);

export async function overview(userId: string, month: string, now = new Date()) {
  const db = getDb();
  const nowMonth = currentMonth(now);
  const window = lastMonths(month, 6);
  // Net worth history is reconstructed backwards from today's balance sheet,
  // so we need cash flow from the window start through the current month.
  const seriesEnd = month > nowMonth ? month : nowMonth;
  const seriesMonths: string[] = [];
  for (let m = window[0]!; m <= seriesEnd; m = shiftMonth(m, 1)) seriesMonths.push(m);

  const [series, assetRows, activeLoans, budgetRows, goals, cats, prevCats, recent] = await Promise.all([
    monthlySeries(userId, seriesMonths),
    db.select().from(assetsInvestments).where(eq(assetsInvestments.userId, userId)),
    db.select().from(loans).where(and(eq(loans.userId, userId), eq(loans.status, 'active'))).orderBy(asc(loans.nextDueDate)),
    budgetsWithSpend(userId, month),
    db.select().from(savingsGoals).where(eq(savingsGoals.userId, userId)),
    categoryAmounts(userId, month),
    categoryAmounts(userId, shiftMonth(month, -1)),
    db
      .select(txColumns)
      .from(transactions)
      .leftJoin(categories, eq(categories.id, transactions.categoryId))
      .where(and(eq(transactions.userId, userId), lt(transactions.date, monthRange(month).end)))
      .orderBy(desc(transactions.date), desc(transactions.createdAt))
      .limit(6),
  ]);

  const portfolio = portfolioSummary(assetRows);
  const totalLiabilities = round2(activeLoans.reduce((s, l) => s + l.remainingBalance, 0));
  const netWorth = round2(portfolio.totalValue - totalLiabilities);
  const liquidAssets = round2(assetRows.filter((a) => a.assetClass === 'cash').reduce((s, a) => s + a.currentValue, 0));
  const monthlyDebtPayments = round2(activeLoans.reduce((s, l) => s + l.monthlyPayment, 0));

  const point = (m: string) => series.find((p) => p.month === m)!;
  const current = point(month);
  const previous = series.find((p) => p.month === shiftMonth(month, -1));

  const netWorthTrend = window.map((m) => {
    const after = series.filter((p) => p.month > m && p.month <= nowMonth).reduce((s, p) => s + p.netSavings, 0);
    return { month: m, netWorth: round2(netWorth - after) };
  });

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
    totalAssets: portfolio.totalValue,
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
    recentTransactions: recent,
  };
}

export async function trends(userId: string, months: number, endMonth = currentMonth()) {
  const series = await monthlySeries(userId, lastMonths(endMonth, months));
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

export async function exportAll(userId: string) {
  const db = getDb();
  const [profile, cats, txs, buds, lns, pays, assets, goals] = await Promise.all([
    db.select().from(users).where(eq(users.id, userId)),
    db.select().from(categories).where(eq(categories.userId, userId)).orderBy(asc(categories.name)),
    db
      .select(txColumns)
      .from(transactions)
      .leftJoin(categories, eq(categories.id, transactions.categoryId))
      .where(eq(transactions.userId, userId))
      .orderBy(desc(transactions.date)),
    db.select().from(budgets).where(eq(budgets.userId, userId)).orderBy(desc(budgets.month)),
    db.select().from(loans).where(eq(loans.userId, userId)),
    db.select().from(loanPayments).where(eq(loanPayments.userId, userId)).orderBy(desc(loanPayments.paymentDate)),
    db.select().from(assetsInvestments).where(eq(assetsInvestments.userId, userId)),
    db.select().from(savingsGoals).where(eq(savingsGoals.userId, userId)),
  ]);
  const { clerkId: _clerkId, ...safeProfile } = profile[0]!;
  return {
    exportedAt: new Date().toISOString(),
    profile: safeProfile,
    categories: cats,
    transactions: txs,
    budgets: buds,
    loans: lns,
    loanPayments: pays,
    assets,
    savingsGoals: goals,
  };
}

/** CSV cell escaping incl. spreadsheet formula-injection guard. */
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = v instanceof Date ? v.toISOString() : String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function transactionsCsv(txs: Awaited<ReturnType<typeof exportAll>>['transactions']): string {
  const header = ['id', 'date', 'type', 'amount', 'title', 'category', 'paymentMethod', 'note', 'isRecurring', 'recurringInterval'];
  const lines = txs.map((t) =>
    [t.id, t.date, t.type, t.amount.toFixed(2), t.title, t.categoryName, t.paymentMethod, t.note, t.isRecurring, t.recurringInterval]
      .map(csvCell)
      .join(','),
  );
  return [header.join(','), ...lines].join('\n') + '\n';
}
