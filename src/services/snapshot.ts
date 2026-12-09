import { and, asc, count, desc, eq, gte, isNull, lt, sql } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import { assetsInvestments, categories, ledgers, loans, savingsGoals, transactions } from '../db/schema.js';
import { monthRange, resolvePeriod, shiftMonth, type PeriodKey } from '../lib/dates.js';
import { notFound } from '../lib/http.js';
import { pctChange, round2 } from '../lib/money.js';
import { portfolioSummary } from '../routes/assets.js';
import { budgetsWithSpend } from '../routes/budgets.js';
import { goalProgress } from '../routes/goals.js';
import { amountSum, monthlySeries } from './analytics.js';
import { netWorthSeries } from './valuations.js';

const TOP_CATEGORIES = 8;
const OTHER_COLOR = '#8C939C';
const UNCATEGORIZED_COLOR = '#9AA4B2';
const pct = (part: number, whole: number) => (whole > 0 ? round2((part / whole) * 100) : 0);

/** Read-only report data for the on-device PDF snapshot. Empty ledgers yield zeros / empty arrays. */
export async function buildSnapshot(ledgerId: string, key: PeriodKey, now = new Date()) {
  const db = getDb();
  const period = resolvePeriod(key, now);
  const inPeriod = and(
    eq(transactions.ledgerId, ledgerId),
    eq(transactions.type, 'expense'),
    gte(transactions.date, monthRange(period.startMonth).start),
    lt(transactions.date, monthRange(period.endMonth).end),
  );

  const [ledgerRows, series, worth, cats, budgetRows, assetRows, activeLoans, goals, topTx] = await Promise.all([
    db.select({ id: ledgers.id, name: ledgers.name, currency: ledgers.currency }).from(ledgers).where(eq(ledgers.id, ledgerId)).limit(1),
    monthlySeries(ledgerId, period.months),
    netWorthSeries(ledgerId, [shiftMonth(period.startMonth, -1), ...period.months]),
    db
      .select({
        categoryId: transactions.categoryId,
        name: sql<string>`coalesce(${categories.name}, 'Uncategorized')`,
        color: categories.color,
        amount: amountSum,
        txCount: count(),
      })
      .from(transactions)
      .leftJoin(categories, eq(categories.id, transactions.categoryId))
      .where(inPeriod)
      .groupBy(transactions.categoryId, categories.name, categories.color),
    budgetsWithSpend(ledgerId, period.endMonth),
    db.select().from(assetsInvestments).where(and(eq(assetsInvestments.ledgerId, ledgerId), isNull(assetsInvestments.disposedAt))),
    db.select().from(loans).where(and(eq(loans.ledgerId, ledgerId), eq(loans.status, 'active'))).orderBy(asc(loans.nextDueDate)),
    db.select().from(savingsGoals).where(eq(savingsGoals.ledgerId, ledgerId)).orderBy(asc(savingsGoals.createdAt)),
    db
      .select({ date: transactions.date, title: transactions.title, categoryName: categories.name, type: transactions.type, amount: transactions.amount })
      .from(transactions)
      .leftJoin(categories, eq(categories.id, transactions.categoryId))
      .where(inPeriod)
      .orderBy(desc(transactions.amount), desc(transactions.date))
      .limit(15),
  ]);
  const ledger = ledgerRows[0];
  if (!ledger) throw notFound('Ledger');

  const [startPoint, ...points] = worth;
  const end = points[points.length - 1]!;
  const delta = round2(end.netWorth - startPoint!.netWorth);

  const totalIncome = round2(series.reduce((s, p) => s + p.income, 0));
  const totalExpense = round2(series.reduce((s, p) => s + p.expense, 0));
  const netSavings = round2(totalIncome - totalExpense);

  const sortedCats = cats.map((c) => ({ ...c, amount: round2(c.amount) })).sort((a, b) => b.amount - a.amount);
  const topCategories = sortedCats.slice(0, TOP_CATEGORIES).map((c) => ({
    categoryId: c.categoryId,
    name: c.name,
    color: c.color ?? UNCATEGORIZED_COLOR,
    amount: c.amount,
    percent: pct(c.amount, totalExpense),
    txCount: c.txCount,
  }));
  const rest = sortedCats.slice(TOP_CATEGORIES);
  if (rest.length > 0) {
    const amount = round2(rest.reduce((s, c) => s + c.amount, 0));
    topCategories.push({
      categoryId: null,
      name: 'Other',
      color: OTHER_COLOR,
      amount,
      percent: pct(amount, totalExpense),
      txCount: rest.reduce((s, c) => s + c.txCount, 0),
    });
  }

  const { totalValue, totalCostBasis, totalGain, roiPercent, allocationByClass } = portfolioSummary(assetRows);

  return {
    generatedAt: now.toISOString(),
    ledger,
    period,
    netWorth: {
      current: end.netWorth,
      startOfPeriod: startPoint!.netWorth,
      delta,
      deltaPercent: startPoint!.netWorth === 0 ? null : pctChange(startPoint!.netWorth, end.netWorth),
      totalAssets: end.totalAssets,
      totalLiabilities: end.totalLiabilities,
      liquidAssets: end.liquidAssets,
    },
    cashflow: {
      totalIncome,
      totalExpense,
      netSavings,
      savingsRate: pct(netSavings, totalIncome),
      monthly: series.map((p, i) => ({
        ...p,
        netWorth: points[i]!.netWorth,
        totalAssets: points[i]!.totalAssets,
        totalLiabilities: points[i]!.totalLiabilities,
      })),
    },
    topCategories,
    budgets: {
      month: period.endMonth,
      totalLimit: round2(budgetRows.reduce((s, b) => s + b.limitAmount, 0)),
      totalSpent: round2(budgetRows.reduce((s, b) => s + b.spentAmount, 0)),
      items: budgetRows.map((b) => ({
        categoryName: b.categoryName,
        limitAmount: b.limitAmount,
        spentAmount: b.spentAmount,
        remainingAmount: b.remainingAmount,
        percentUsed: b.percentUsed,
        status: b.status === 'on_track' ? 'ok' : b.status,
      })),
    },
    portfolio: {
      totalValue,
      totalCostBasis,
      totalGain,
      roiPercent,
      allocationByClass,
      topHoldings: [...assetRows]
        .sort((a, b) => b.currentValue - a.currentValue)
        .slice(0, 10)
        .map((a) => {
          const gain = round2(a.currentValue - a.costBasis);
          return {
            name: a.name,
            symbol: a.symbol,
            assetClass: a.assetClass,
            currentValue: a.currentValue,
            costBasis: a.costBasis,
            gain,
            roiPercent: pct(gain, a.costBasis),
          };
        }),
    },
    loans: {
      totalRemaining: round2(activeLoans.reduce((s, l) => s + l.remainingBalance, 0)),
      totalMonthlyPayment: round2(activeLoans.reduce((s, l) => s + l.monthlyPayment, 0)),
      items: activeLoans.map((l) => ({
        name: l.name,
        lender: l.lender,
        loanType: l.loanType,
        remainingBalance: l.remainingBalance,
        principalAmount: l.principalAmount,
        interestRate: l.interestRate,
        monthlyPayment: l.monthlyPayment,
        payoffPercent: pct(l.principalAmount - l.remainingBalance, l.principalAmount),
        nextDueDate: l.nextDueDate,
      })),
    },
    goals: {
      totalTarget: round2(goals.reduce((s, g) => s + g.targetAmount, 0)),
      totalSaved: round2(goals.reduce((s, g) => s + g.currentAmount, 0)),
      items: goals.map((g) => ({
        name: g.name,
        currentAmount: g.currentAmount,
        targetAmount: g.targetAmount,
        progressPercent: goalProgress(g, now).progressPercent,
        deadline: g.deadline,
      })),
    },
    topTransactions: topTx,
  };
}
