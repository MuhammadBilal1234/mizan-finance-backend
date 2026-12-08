import { pctChange, round2 } from '../lib/money.js';

export interface Insight {
  id: string;
  severity: 'positive' | 'info' | 'warning' | 'critical';
  title: string;
  message: string;
  action?: string;
}

export interface InsightInputs {
  income: number;
  expense: number;
  prevExpense: number;
  savingsRate: number;
  overBudget: { name: string; spent: number; limit: number }[];
  nearBudget: { name: string; percent: number }[];
  topCategoryChange?: { name: string; current: number; previous: number };
  dueSoonLoans: { name: string; amount: number; daysUntilDue: number }[];
  highestAprLoan?: { name: string; interestRate: number };
  goalsNearDeadline: { name: string; remaining: number; daysLeft: number }[];
}

/** Rule-based, deterministic insights. Most important first, max 6. */
export function buildInsights(i: InsightInputs): Insight[] {
  const out: Insight[] = [];

  for (const b of i.overBudget) {
    out.push({
      id: `over-budget:${b.name}`,
      severity: 'critical',
      title: `${b.name} is over budget`,
      message: `You've spent ${round2(b.spent)} of a ${round2(b.limit)} limit (${round2(b.spent - b.limit)} over).`,
      action: `Pause discretionary ${b.name.toLowerCase()} spending for the rest of the month.`,
    });
  }

  if (i.income > 0 && i.expense > i.income) {
    out.push({
      id: 'negative-cashflow',
      severity: 'critical',
      title: 'Spending exceeds income',
      message: `Expenses are ${round2(i.expense - i.income)} higher than income this month.`,
      action: 'Review your largest categories and defer non-essential purchases.',
    });
  }

  for (const l of i.dueSoonLoans) {
    out.push({
      id: `emi-due:${l.name}`,
      severity: 'warning',
      title: `${l.name} payment due ${l.daysUntilDue <= 0 ? 'today' : `in ${l.daysUntilDue} day${l.daysUntilDue === 1 ? '' : 's'}`}`,
      message: `Keep ${round2(l.amount)} available to avoid late fees.`,
    });
  }

  for (const b of i.nearBudget) {
    out.push({
      id: `near-budget:${b.name}`,
      severity: 'warning',
      title: `${b.name} budget at ${Math.round(b.percent)}%`,
      message: 'You are close to your monthly limit.',
    });
  }

  const expenseChange = pctChange(i.prevExpense, i.expense);
  if (expenseChange !== null && i.prevExpense > 0 && Math.abs(expenseChange) >= 10) {
    out.push({
      id: 'expense-trend',
      severity: expenseChange > 0 ? 'warning' : 'positive',
      title: expenseChange > 0 ? `Spending up ${expenseChange}%` : `Spending down ${Math.abs(expenseChange)}%`,
      message: `Compared with last month (${round2(i.prevExpense)} → ${round2(i.expense)}).`,
    });
  }

  if (i.topCategoryChange) {
    const c = i.topCategoryChange;
    const ch = pctChange(c.previous, c.current);
    if (ch !== null && ch >= 25 && c.current - c.previous >= 50) {
      out.push({
        id: `category-spike:${c.name}`,
        severity: 'info',
        title: `${c.name} jumped ${ch}%`,
        message: `Up ${round2(c.current - c.previous)} versus last month.`,
      });
    }
  }

  if (i.income > 0) {
    if (i.savingsRate >= 20) {
      out.push({
        id: 'savings-strong',
        severity: 'positive',
        title: `Saving ${round2(i.savingsRate)}% of income`,
        message: 'You are above the recommended 20% savings rate. Consider investing the surplus.',
      });
    } else if (i.savingsRate >= 0) {
      const gap = round2(i.income * 0.2 - (i.income - i.expense));
      out.push({
        id: 'savings-gap',
        severity: 'info',
        title: `Savings rate ${round2(i.savingsRate)}%`,
        message: `Saving ${gap} more this month would reach the 20% target.`,
      });
    }
  }

  if (i.highestAprLoan && i.highestAprLoan.interestRate >= 8) {
    out.push({
      id: `avalanche:${i.highestAprLoan.name}`,
      severity: 'info',
      title: `Prioritise ${i.highestAprLoan.name}`,
      message: `At ${i.highestAprLoan.interestRate}% APR it's your most expensive debt — extra payments here save the most interest.`,
      action: 'Use the payoff simulator to see the impact of an extra monthly payment.',
    });
  }

  for (const g of i.goalsNearDeadline) {
    out.push({
      id: `goal-deadline:${g.name}`,
      severity: 'info',
      title: `${g.name}: ${g.daysLeft} days left`,
      message: `${round2(g.remaining)} still needed to reach this goal.`,
    });
  }

  const rank = { critical: 0, warning: 1, info: 2, positive: 3 } as const;
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]).slice(0, 6);
}
