import { pctChange, round2 } from '../lib/money.js';

export interface MonthTotals {
  income: number;
  expense: number;
}

export interface CategoryAmount {
  categoryId: string | null;
  name: string;
  type: 'expense' | 'income';
  icon: string | null;
  color: string | null;
  amount: number;
}

export interface CategoryComparison {
  categoryId: string | null;
  name: string;
  type: 'expense' | 'income';
  icon: string | null;
  color: string | null;
  amountA: number;
  amountB: number;
  delta: number;
  percentChange: number | null;
}

const metric = (a: number, b: number) => ({
  a: round2(a),
  b: round2(b),
  delta: round2(b - a),
  percentChange: pctChange(a, b),
});

/** Compare month A (baseline) against month B. delta = B − A. */
export function compareMonths(
  monthA: string,
  monthB: string,
  totalsA: MonthTotals,
  totalsB: MonthTotals,
  catsA: CategoryAmount[],
  catsB: CategoryAmount[],
) {
  const savingsA = totalsA.income - totalsA.expense;
  const savingsB = totalsB.income - totalsB.expense;
  const rateA = totalsA.income > 0 ? (savingsA / totalsA.income) * 100 : 0;
  const rateB = totalsB.income > 0 ? (savingsB / totalsB.income) * 100 : 0;

  const key = (c: CategoryAmount) => `${c.type}:${c.categoryId ?? 'uncategorized'}`;
  const merged = new Map<string, CategoryComparison>();
  for (const [side, list] of [['A', catsA], ['B', catsB]] as const) {
    for (const c of list) {
      const k = key(c);
      const existing =
        merged.get(k) ??
        ({ categoryId: c.categoryId, name: c.name, type: c.type, icon: c.icon, color: c.color, amountA: 0, amountB: 0, delta: 0, percentChange: 0 } satisfies CategoryComparison);
      if (side === 'A') existing.amountA = round2(existing.amountA + c.amount);
      else existing.amountB = round2(existing.amountB + c.amount);
      merged.set(k, existing);
    }
  }
  const categories = [...merged.values()]
    .map((c) => ({ ...c, delta: round2(c.amountB - c.amountA), percentChange: pctChange(c.amountA, c.amountB) }))
    .sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta) || x.name.localeCompare(y.name));

  return {
    monthA,
    monthB,
    income: metric(totalsA.income, totalsB.income),
    expense: metric(totalsA.expense, totalsB.expense),
    savings: metric(savingsA, savingsB),
    savingsRate: { a: round2(rateA), b: round2(rateB), delta: round2(rateB - rateA) },
    categories,
  };
}
